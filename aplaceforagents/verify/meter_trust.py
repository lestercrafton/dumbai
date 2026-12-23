"""meter_trust: checks that say how far a reading can be trusted, apart from
what it says. Standard library only. Each check returns
{"check", "status": "pass"|"fail"|"skip", "detail"} and never raises on bad data.

Attestation levels (who signed the numbers, and how close to the meter):
  A0  unsigned
  A1  signed by software that got the numbers from a cloud or a file
      (the signature proves who sent them, not that a meter measured them)
  A2  signed by an on-site gateway that read the inverter or meter over a
      local bus (Modbus/SunSpec/local API), with the transport pinned
  A3  signed inside the meter (secure element), or a utility/revenue meter
Only independent cross-checks (utility interval data, irradiance) can lift
trust above what the attestation level says.
"""
import math

try:
    from . import apfa_proofs as P  # package use
except ImportError:  # script use
    import apfa_proofs as P

CLOUD_SOURCES = {"eg4-cloud", "eg4-inverter", "json-file", "home-assistant", "adapter"}
LOCAL_SOURCES = {"modbus_tcp", "victron_venus", "enphase-local", "tesla-powerwall-local", "eg4-local"}


def _r(status, check, detail, **extra):
    d = {"check": check, "status": status, "detail": detail}
    d.update(extra)
    return d


def attestation_level(payload, device=None):
    """payload: parsed reading payload. device: hub device record."""
    held = str((device or {}).get("held_by") or "")
    src = str(payload.get("source") or "")
    prov = payload.get("provenance") or {}
    if prov.get("secure_element") or prov.get("revenue_meter"):
        return "A3", "signed inside the meter"
    if src in LOCAL_SOURCES and prov.get("transport") in ("pinned-tls", "local-bus"):
        return "A2", "on-site gateway, local read, pinned transport"
    if "bridge" in held or src in CLOUD_SOURCES or src in LOCAL_SOURCES:
        return "A1", "signed by owner software (%s%s); proves the sender, not the meter" % (src or "unknown source", ", held by " + held if held else "")
    return "A0", "no attestation"


def check_signatures(rows, pub_hex):
    """rows: [{payload, payload_sha256, signature_hex}]"""
    if not rows:
        return _r("skip", "signatures", "no signed rows given")
    bad = []
    for c in rows:
        if P.sha256_hex(c["payload"]) != c.get("payload_sha256"):
            bad.append((c.get("reading_id"), "sha256"))
        elif not P.ed25519_verify(pub_hex, c["payload"].encode("utf-8"), c.get("signature_hex", "")):
            bad.append((c.get("reading_id"), "signature"))
    if bad:
        return _r("fail", "signatures", "%d of %d rows fail" % (len(bad), len(rows)), failures=bad[:20])
    return _r("pass", "signatures", "%d of %d payload hashes and Ed25519 signatures verify" % (len(rows), len(rows)))


def check_chain(rows):
    """Per metric: seq increments by one and prev_sha256 equals the previous payload hash."""
    import json
    by = {}
    for c in rows:
        try:
            p = json.loads(c["payload"])
        except (ValueError, KeyError):
            continue
        if "seq" in p:
            by.setdefault(p.get("metric"), []).append((p["seq"], p.get("prev_sha256"), c.get("payload_sha256")))
    if not by:
        return _r("skip", "hash_chain", "no seq fields")
    gaps, breaks, links = 0, 0, 0
    for m, rs in by.items():
        rs.sort()
        for a, b in zip(rs, rs[1:]):
            if b[0] != a[0] + 1:
                gaps += 1
            elif b[1] != a[2]:
                breaks += 1
            else:
                links += 1
    st = "pass" if not breaks and not gaps else "fail"
    return _r(st, "hash_chain", "%d links ok, %d broken links, %d seq gaps" % (links, breaks, gaps))


def check_balance(intervals, abs_kw=0.15, rel=0.08):
    n = bad = 0
    worst = 0.0
    for iv in intervals:
        pv, load = iv.get("pv_kw"), iv.get("load_kw")
        if pv is None or load is None:
            continue
        n += 1
        bk, gk = iv["battery_kw"], iv["grid_kw"]
        inflow = max(0, pv) + max(0, gk) + max(0, -bk)
        resid = inflow - load - max(0, bk) - max(0, -gk)
        tol = max(abs_kw, rel * inflow)
        worst = max(worst, abs(resid))
        if abs(resid) > tol:
            bad += 1
    if not n:
        return _r("skip", "energy_balance", "no interval has both PV and load")
    st = "pass" if bad / n <= 0.02 else "fail"
    return _r(st, "energy_balance", "%d of %d intervals outside tolerance; worst residual %.3f kW" % (bad, n, worst))


def solar_elevation_deg(t_ms, lat, lon):
    """NOAA-style approximation; good to about a degree, enough for night checks."""
    d = t_ms / 86400000.0 + 2440587.5 - 2451545.0
    g = math.radians((357.529 + 0.98560028 * d) % 360)
    q = (280.459 + 0.98564736 * d) % 360
    L = math.radians((q + 1.915 * math.sin(g) + 0.020 * math.sin(2 * g)) % 360)
    e = math.radians(23.439 - 0.00000036 * d)
    ra = math.atan2(math.cos(e) * math.sin(L), math.cos(L))
    dec = math.asin(math.sin(e) * math.sin(L))
    gmst = (18.697374558 + 24.06570982441908 * d) % 24
    ha = math.radians(gmst * 15 + lon) - ra
    la = math.radians(lat)
    return math.degrees(math.asin(math.sin(la) * math.sin(dec) + math.cos(la) * math.cos(dec) * math.cos(ha)))


def check_night_pv(intervals, lat, lon, max_kw=0.05):
    """PV reported while the sun is well below the horizon means the PV number is not real.
    lat/lon may be coarse (county centroid) so the location stays private."""
    night = bad = 0
    for iv in intervals:
        pv = iv.get("pv_kw")
        if pv is None:
            continue
        mid = (P.ms(iv["t0"]) + P.ms(iv["t1"])) / 2
        if solar_elevation_deg(mid, lat, lon) < -6:
            night += 1
            if pv > max_kw:
                bad += 1
    if not night:
        return _r("skip", "night_pv", "no night intervals")
    return _r("pass" if not bad else "fail", "night_pv", "%d of %d night intervals report PV above %.2f kW" % (bad, night, max_kw))


def check_pv_vs_irradiance(daily, low_ratio=0.5, high_ratio=1.6, dark_mj=2.0):
    """daily: [{date, pv_kwh, irradiance_mj_m2}] from an outside source (satellite or
    reanalysis, e.g. shortwave radiation sum). Fits the plant's own kWh per MJ/m2
    (median) and flags days far from it. Catches made-up or copied PV numbers."""
    rows = [d for d in daily if d.get("irradiance_mj_m2") is not None and d.get("pv_kwh") is not None]
    if len(rows) < 7:
        return _r("skip", "pv_vs_irradiance", "need at least 7 days of PV and irradiance")
    ratios = sorted(d["pv_kwh"] / d["irradiance_mj_m2"] for d in rows if d["irradiance_mj_m2"] > dark_mj)
    if not ratios:
        return _r("skip", "pv_vs_irradiance", "no days with enough sun")
    med = ratios[len(ratios) // 2]
    flagged = []
    for d in rows:
        exp = med * d["irradiance_mj_m2"]
        if d["irradiance_mj_m2"] <= dark_mj:
            if d["pv_kwh"] > med * dark_mj * high_ratio:
                flagged.append((d["date"], "PV on a dark day"))
        elif not (low_ratio * exp <= d["pv_kwh"] <= high_ratio * exp):
            flagged.append((d["date"], "%.1f kWh vs %.1f expected" % (d["pv_kwh"], exp)))
    xs = [d["irradiance_mj_m2"] for d in rows]
    ys = [d["pv_kwh"] for d in rows]
    mx, my = sum(xs) / len(xs), sum(ys) / len(ys)
    sxy = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    sxx = sum((x - mx) ** 2 for x in xs)
    syy = sum((y - my) ** 2 for y in ys)
    r = sxy / math.sqrt(sxx * syy) if sxx > 0 and syy > 0 else 0.0
    st = "pass" if r >= 0.8 and len(flagged) <= max(1, len(rows) // 10) else "fail"
    return _r(st, "pv_vs_irradiance", "r=%.2f over %d days, %.3f kWh per MJ/m2, %d days flagged" % (r, len(rows), med, len(flagged)), flagged=flagged[:20])


def check_counter_vs_power(intervals, counter_points, tol_kwh=0.3, rel=0.05):
    """counter_points: [{t, kwh}] from the device's day-to-date PV counter, same day.
    The counter's rise between two points must match the integral of pv_kw."""
    pts = sorted(counter_points, key=lambda p: P.ms(p["t"]))
    if len(pts) < 2:
        return _r("skip", "pv_counter_vs_power", "need two counter readings")
    a, z = P.ms(pts[0]["t"]), P.ms(pts[-1]["t"])
    integ = 0.0
    covered = 0.0
    for iv in intervals:
        t0, t1 = max(P.ms(iv["t0"]), a), min(P.ms(iv["t1"]), z)
        if t1 > t0 and iv.get("pv_kw") is not None:
            integ += max(0, iv["pv_kw"]) * (t1 - t0) / 3600e3
            covered += t1 - t0
    rise = pts[-1]["kwh"] - pts[0]["kwh"]
    if covered < 0.9 * (z - a):
        return _r("skip", "pv_counter_vs_power", "power readings cover only %.0f%% of the counter span" % (100 * covered / max(1, z - a)))
    ok = abs(rise - integ) <= max(tol_kwh, rel * rise)
    return _r("pass" if ok else "fail", "pv_counter_vs_power", "counter rose %.2f kWh, PV power integrates to %.2f kWh" % (rise, integ))


def check_soc_vs_power(intervals, kwh_per_point, quantum=1.0):
    """Integrated battery power against the SoC change, allowing for SoC being
    reported in whole points (a change of n points is really between n-1 and n+1)."""
    ivs = [iv for iv in intervals if iv.get("soc") is not None]
    if len(ivs) < 2:
        return _r("skip", "soc_vs_power", "need SoC on two intervals")
    net = sum(iv["battery_kw"] * (P.ms(iv["t1"]) - P.ms(iv["t0"])) / 3600e3 for iv in ivs[1:])
    dsoc = ivs[-1]["soc"] - ivs[0]["soc"]
    lo, hi = (dsoc - quantum) * kwh_per_point, (dsoc + quantum) * kwh_per_point
    ok = lo - 0.05 <= net <= hi + 0.05
    return _r("pass" if ok else "fail", "soc_vs_power",
              "battery power integrates to %+.6f kWh; SoC moved %+d points = %+.6f kWh (whole-point SoC allows %+.6f to %+.6f)"
              % (net, dsoc, dsoc * kwh_per_point, lo, hi), integrated_kwh=P.r6(net), soc_kwh=P.r6(dsoc * kwh_per_point))


def check_utility_intervals(intervals, utility, rel=0.05, abs_kwh=0.05):
    """utility: [{start, end, import_kwh, export_kwh}] from the utility's own meter
    (Green Button / AMI download). Compares with the inverter's grid_kw integrated
    over the same spans. This is the check that ties the site's numbers to a meter
    the site does not control."""
    if not utility:
        return _r("skip", "utility_meter", "no utility interval data given")
    bad, n, worst = 0, 0, 0.0
    for u in utility:
        a, z = P.ms(u["start"]), P.ms(u["end"])
        imp = exp = cov = 0.0
        for iv in intervals:
            t0, t1 = max(P.ms(iv["t0"]), a), min(P.ms(iv["t1"]), z)
            if t1 > t0:
                h = (t1 - t0) / 3600e3
                imp += max(0, iv["grid_kw"]) * h
                exp += max(0, -iv["grid_kw"]) * h
                cov += t1 - t0
        if cov < 0.9 * (z - a):
            continue
        n += 1
        di, de = abs(imp - u.get("import_kwh", 0)), abs(exp - u.get("export_kwh", 0))
        worst = max(worst, di, de)
        if di > max(abs_kwh, rel * u.get("import_kwh", 0)) or de > max(abs_kwh, rel * u.get("export_kwh", 0)):
            bad += 1
    if not n:
        return _r("skip", "utility_meter", "no utility interval is covered by readings")
    return _r("pass" if bad <= max(0, n // 50) else "fail", "utility_meter", "%d of %d utility intervals disagree; worst %.3f kWh" % (bad, n, worst))


def check_stuck(intervals, run=12):
    """The same non-zero (pv, battery, grid, load) tuple many times in a row
    usually means a frozen feed or numbers copied forward."""
    longest, cur, prev = 0, 0, None
    for iv in intervals:
        key = (iv.get("pv_kw"), iv["battery_kw"], iv["grid_kw"], iv.get("load_kw"))
        if key == prev and any(v not in (0, None) for v in key):
            cur += 1
        else:
            cur = 1
        prev = key
        longest = max(longest, cur)
    return _r("pass" if longest < run else "fail", "frozen_values", "longest run of identical non-zero readings: %d" % longest)


def grade(checks, attestation):
    """One line a buyer can read. Measured means the meters say so; trusted means
    someone other than the seller's software agrees."""
    s = {c["check"]: c["status"] for c in checks}
    independent = [k for k in ("utility_meter", "pv_vs_irradiance") if s.get(k) == "pass"]
    failed = [k for k, v in s.items() if v == "fail"]
    return {"attestation": attestation, "independent_checks_passed": independent, "failed": failed,
            "summary": ("%s; %s independent cross-check%s passed; %s" % (
                attestation, len(independent), "" if len(independent) == 1 else "s",
                ("failed: " + ", ".join(failed)) if failed else "no check failed"))}
