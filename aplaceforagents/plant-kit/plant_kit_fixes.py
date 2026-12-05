"""Drop-in fixes for apfa_plant_agent.py (KIT_VERSION 1.0.1). Standard library only.

Three problems in 1.0.1, and what replaces each:

1. adapter_json_file signs whatever numbers are in the file. The device key then
   vouches for numbers nobody measured. Replacement: adapter_json_file_v2 marks
   every reading from a file as provenance "owner-logger-file", unattested
   unless the file carries an Ed25519 signature from a logger key the owner
   registered, and refuses readings that fail the energy balance, are stale,
   are frozen, or move a day counter backwards.

2. _local_https_get turns TLS checks off (check_hostname False, CERT_NONE) and
   then sends the inverter or gateway password. Anyone on the LAN who answers
   for that address gets the password. Replacement: pinned_https_get keeps
   self-signed local certificates working but checks the certificate's SHA-256
   against a pin BEFORE sending a byte of the request. `pin_certificate`
   prints the fingerprint once so the owner can confirm and save it.

3. _is_private_host resolves the name once with gethostbyname (one IPv4
   address) and the request then resolves it again, so a name can pass the
   check and connect somewhere public (DNS rebinding), and IPv6 is ignored.
   Replacement: resolve_private resolves every address once, requires all of
   them to be private, and the connection goes to that resolved address.

Also: provenance() adds transport and attestation fields so a verifier can
grade a reading (A1 cloud/file, A2 local pinned gateway), and power_fields()
carries the optional ac_in_kwh / ac_charge_enabled fields the charge-source
ledger uses to tell grid-charged from solar-charged energy.
"""
import hashlib
import ipaddress
import math
import json
import os
import socket
import ssl
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "verify"))
import apfa_proofs as P  # noqa: E402  (canon, ed25519_verify)

MAX_AGE_S = 600
REQUIRED = ("solar_kw", "load_kw", "battery_kw", "grid_kw", "battery_soc")


class ReadingRejected(ValueError):
    pass


# --------------------------------------------------------------------------
# 1. file adapter
# --------------------------------------------------------------------------
def _balance_ok(d, abs_kw=0.15, rel=0.08):
    pv, load, bk, gk = (float(d[k]) for k in ("solar_kw", "load_kw", "battery_kw", "grid_kw"))
    inflow = max(0.0, pv) + max(0.0, gk) + max(0.0, -bk)
    resid = inflow - load - max(0.0, bk) - max(0.0, -gk)
    return abs(resid) <= max(abs_kw, rel * inflow), resid


def adapter_json_file_v2(path, logger_pubkey_hex=None, now=None, state=None):
    """Read one reading from a JSON file written by the owner's own logger.

    File shape: {"reading": {solar_kw, load_kw, battery_kw, grid_kw, battery_soc,
    measured_at, [pv_kwh_today], [ac_in_kwh], [ac_charge_enabled]},
    "signature_hex": optional Ed25519 signature by the logger key over
    canon(reading)}. A bare reading object (1.0.1 format) is still accepted,
    marked unattested.

    state: a dict kept between calls (last reading, last counter) for the
    frozen-value and counter checks. Raises ReadingRejected with the reason."""
    now = time.time() if now is None else now
    with open(path, "r", encoding="utf-8") as f:
        doc = json.load(f)
    reading = doc.get("reading") if isinstance(doc, dict) and "reading" in doc else doc
    if not isinstance(reading, dict):
        raise ReadingRejected("file does not hold a reading object")
    missing = [k for k in REQUIRED + ("measured_at",) if reading.get(k) is None]
    if missing:
        raise ReadingRejected("missing " + ", ".join(missing))
    for k in REQUIRED:
        v = reading[k]
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
            raise ReadingRejected("%s is not a number" % k)
    try:
        t = P.ms(reading["measured_at"]) / 1000.0
    except (ValueError, AttributeError):
        raise ReadingRejected("measured_at is not a time")
    if now - t > MAX_AGE_S:
        raise ReadingRejected("reading is %d s old" % (now - t))
    if t - now > 60:
        raise ReadingRejected("reading is from the future")
    if not (0 <= reading["battery_soc"] <= 100):
        raise ReadingRejected("battery_soc out of range")
    ok, resid = _balance_ok(reading)
    if not ok:
        raise ReadingRejected("energy balance off by %.3f kW: PV + import + discharge must equal load + charge + export" % resid)

    st = state if state is not None else {}
    key = tuple(reading[k] for k in REQUIRED)
    if st.get("last_key") == key and any(v not in (0, 0.0) for v in key[:4]):
        st["same"] = st.get("same", 1) + 1
        if st["same"] >= 12:
            raise ReadingRejected("the same non-zero reading %d times in a row: logger looks frozen" % st["same"])
    else:
        st["same"] = 1
    st["last_key"] = key
    if st.get("last_measured_at") and t <= st["last_measured_at"]:
        raise ReadingRejected("measured_at did not move forward")
    st["last_measured_at"] = t
    ctr = reading.get("pv_kwh_today")
    if isinstance(ctr, (int, float)):
        day = reading["measured_at"][:10]
        if st.get("ctr_day") == day and ctr + 1e-9 < st.get("ctr", 0):
            raise ReadingRejected("PV day counter went backwards")
        st["ctr_day"], st["ctr"] = day, ctr

    attested = False
    sig = doc.get("signature_hex") if isinstance(doc, dict) else None
    if logger_pubkey_hex:
        if not sig:
            raise ReadingRejected("a logger key is registered but the file is unsigned")
        if not P.ed25519_verify(logger_pubkey_hex, P.canon(reading).encode("utf-8"), sig):
            raise ReadingRejected("logger signature does not verify")
        attested = True
    out = {k: reading[k] for k in REQUIRED}
    out["measured_at"] = reading["measured_at"]
    for k in ("ac_in_kwh", "ac_charge_enabled", "pv_kwh_today"):
        if k in reading:
            out[k] = reading[k]
    out["source"] = "json-file"
    out["provenance"] = provenance("file", attested=attested,
                                   logger_key_sha256=hashlib.sha256(bytes.fromhex(logger_pubkey_hex)).hexdigest() if attested else None)
    return out


# --------------------------------------------------------------------------
# 2 and 3. local HTTPS with a pinned certificate, to a resolved private address
# --------------------------------------------------------------------------
_LAN = [ipaddress.ip_network(n) for n in (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "127.0.0.0/8",  # RFC 1918, link-local, loopback
    "fc00::/7", "fe80::/10", "::1/128")]


def _is_private_ip(ip):
    """Only real LAN ranges count (not documentation, CGNAT or reserved space)."""
    a = ipaddress.ip_address(ip.split("%")[0])
    if a.version == 6 and a.ipv4_mapped:
        a = a.ipv4_mapped
    return any(a in n for n in _LAN if n.version == a.version)


def resolve_private(host, port=443, resolver=socket.getaddrinfo):
    """Resolve once; every address must be private. Returns the address to
    connect to. An IP literal is used as is (still must be private)."""
    try:
        ipaddress.ip_address(host)
        addrs = [host]
    except ValueError:
        try:
            infos = resolver(host, port, 0, socket.SOCK_STREAM)
        except OSError as e:
            raise ReadingRejected("cannot resolve %s: %s" % (host, e))
        addrs = sorted({i[4][0] for i in infos})
    if not addrs:
        raise ReadingRejected("%s has no address" % host)
    public = [a for a in addrs if not _is_private_ip(a)]
    if public:
        raise ReadingRejected("%s resolves to a public address (%s); local adapters only talk to the LAN" % (host, ", ".join(public)))
    return addrs[0]


def _context():
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE  # trust comes from the pin below, checked before any request byte
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    return ctx


def _norm_pin(pin):
    return (pin or "").replace(":", "").strip().lower()


def pin_certificate(host, port=443, timeout=5, resolver=socket.getaddrinfo):
    """Fetch the certificate fingerprint (SHA-256 of the DER certificate) for
    the owner to compare with the one shown on the device and save as the pin."""
    ip = resolve_private(host, port, resolver)
    with socket.create_connection((ip, port), timeout=timeout) as raw:
        with _context().wrap_socket(raw, server_hostname=host if not _is_ip(host) else None) as s:
            return hashlib.sha256(s.getpeercert(binary_form=True)).hexdigest()


def _is_ip(h):
    try:
        ipaddress.ip_address(h)
        return True
    except ValueError:
        return False


def pinned_https_get(host, path, pin_sha256, port=443, headers=None, timeout=8, resolver=socket.getaddrinfo, max_bytes=2_000_000):
    """GET https://host:port/path with credentials in headers, only after the
    server's certificate matches pin_sha256. Returns (status, body_bytes)."""
    pin = _norm_pin(pin_sha256)
    if len(pin) != 64:
        raise ReadingRejected("no certificate pin set: run the adapter's pin step first and save the fingerprint")
    if not str(path).startswith("/") or any(c in str(path) for c in "\r\n "):
        raise ReadingRejected("bad path")
    ip = resolve_private(host, port, resolver)
    raw = socket.create_connection((ip, port), timeout=timeout)
    try:
        s = _context().wrap_socket(raw, server_hostname=host if not _is_ip(host) else None)
    except Exception:
        raw.close()
        raise
    try:
        got = hashlib.sha256(s.getpeercert(binary_form=True)).hexdigest()
        if got != pin:
            raise ReadingRejected("certificate %s does not match the pin; nothing was sent" % got[:16])
        lines = ["GET %s HTTP/1.1" % path, "Host: %s" % host, "Connection: close", "Accept: application/json"]
        for k, v in (headers or {}).items():
            if "\r" in str(k) + str(v) or "\n" in str(k) + str(v):
                raise ReadingRejected("header contains a line break")
            lines.append("%s: %s" % (k, v))
        s.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("latin-1"))
        buf = b""
        while len(buf) < max_bytes:
            chunk = s.recv(65536)
            if not chunk:
                break
            buf += chunk
    finally:
        s.close()
    head, _, body = buf.partition(b"\r\n\r\n")
    try:
        status = int(head.split(b" ", 2)[1])
    except (IndexError, ValueError):
        raise ReadingRejected("not an HTTP response")
    if b"transfer-encoding: chunked" in head.lower():
        body = _dechunk(body)
    return status, body


def _dechunk(b):
    out, i = b"", 0
    while i < len(b):
        j = b.find(b"\r\n", i)
        if j < 0:
            break
        n = int(b[i:j].split(b";")[0], 16)
        if n == 0:
            break
        out += b[j + 2:j + 2 + n]
        i = j + 2 + n + 2
    return out


# --------------------------------------------------------------------------
# payload fields
# --------------------------------------------------------------------------
def provenance(transport, attested=False, **extra):
    """transport: "cloud" (manufacturer cloud API), "file" (owner logger file),
    "local-bus" (Modbus/RS485 on site), "pinned-tls" (local HTTPS, pinned).
    Goes into every signed payload so the grade travels with the numbers."""
    if transport not in ("cloud", "file", "local-bus", "pinned-tls"):
        raise ValueError("unknown transport")
    p = {"transport": transport, "attested": bool(attested), "kit_fix": "plant_kit_fixes-1"}
    p.update({k: v for k, v in extra.items() if v is not None})
    return p


def power_fields(normalized):
    """Extra fields for the power_kw payload. ac_in_kwh is metered AC energy
    into the battery since the previous reading (rectifier/AC-charge counter
    delta), ac_charge_enabled the inverter's AC-charge setting as read. Both
    are optional: send them only when the device really reports them."""
    out = {}
    ac = normalized.get("ac_in_kwh")
    # A negative delta is a counter reset or fault: leave the field out rather
    # than send 0, which a verifier would read as "no grid into the battery".
    if isinstance(ac, (int, float)) and not isinstance(ac, bool) and math.isfinite(ac) and ac >= 0:
        out["ac_in_kwh"] = P.r6(ac)
    if isinstance(normalized.get("ac_charge_enabled"), bool):
        out["ac_charge_enabled"] = normalized["ac_charge_enabled"]
    if isinstance(normalized.get("provenance"), dict):
        out["provenance"] = normalized["provenance"]
    return out
