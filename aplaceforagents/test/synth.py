"""Synthetic signed readings in the plant kit's payload shape (KIT 1.0.1:
power_kw with value = PV kW, battery_kw, grid_kw, battery_soc; separate
load_kw), for tests. Each step is a dict of kW values held for step_s seconds."""
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "verify"))
import apfa_proofs as P  # noqa: E402
import ed25519_sign as S  # noqa: E402

SEED = hashlib.sha256(b"apfa-proofs test device").digest()
PUB = S.public_key(SEED).hex()


def make(steps, start="2026-12-04T00:00:00.000Z", step_s=300, usable_kwh=10.0, soc0=50.0,
         device_id=99, sign=True, extra=None):
    """steps: list of {pv, bat, grid, load} kW (bat + charging, grid + importing),
    optional ac_in_kwh / ac_charge_enabled. SoC follows the battery power exactly
    (rounded to whole points, as inverters report). Returns signed rows."""
    rows, t = [], P.ms(start)
    soc = soc0
    prev = {"power_kw": None, "load_kw": None}
    seq = {"power_kw": 0, "load_kw": 0}
    rid = 1000
    for st in steps:
        t1 = t + step_s * 1000
        soc = soc + st["bat"] * step_s / 3600.0 / usable_kwh * 100.0
        common = {"device_id": device_id, "measured_at": P.iso(t1), "window_start": P.iso(t),
                  "window_end": P.iso(t1), "source": "test", "operator": "site owner",
                  "independent_agent": False, "status": "normal", "unit": "kW"}
        p1 = dict(common, metric="power_kw", value=st["pv"], battery_kw=st["bat"], grid_kw=st["grid"],
                  battery_soc=int(soc + 0.5))
        for k in ("ac_in_kwh", "ac_charge_enabled"):
            if k in st:
                p1[k] = st[k]
        if extra:
            p1.update(extra)
        p2 = dict(common, metric="load_kw", value=st["load"])
        for p in (p1, p2):
            m = p["metric"]
            seq[m] += 1
            p["seq"] = seq[m]
            if prev[m]:
                p["prev_sha256"] = prev[m]
            p["nonce"] = "%016x" % rid
            text = json.dumps(p, separators=(",", ":"))
            h = P.sha256_hex(text)
            prev[m] = h
            sig = S.sign(SEED, text.encode()).hex() if sign else "00" * 64
            rows.append({"reading_id": rid, "metric": m, "payload": text, "payload_sha256": h, "signature_hex": sig})
            rid += 1
        t = t1
    return rows


def balanced(pv, bat, load):
    """grid closes the balance: grid = load + bat - pv."""
    return {"pv": pv, "bat": bat, "load": load, "grid": round(load + bat - pv, 6)}


def make_evidence(rows, window_start, window_end, usable_kwh=10.0, reserve_pct=20, reservation_id=1):
    """A hub-shaped evidence object for a synthetic dispatch (settlement rows
    clipped to the window, delivery by rule v3, digests by the hub's rules)."""
    import verify_origin as V
    W0, W1 = P.ms(window_start), P.ms(window_end)
    pw = [r for r in rows if r["metric"] == "power_kw"]
    loads = {}
    for r in rows:
        if r["metric"] == "load_kw":
            p = json.loads(r["payload"])
            loads[p["measured_at"]] = (r, p)
    srows = []
    for r in pw:
        p = json.loads(r["payload"])
        a, z = max(P.ms(p["window_start"]), W0), min(P.ms(p["measured_at"]), W1)
        if z <= a:
            continue
        lr, lp = loads[p["measured_at"]]
        srows.append({"reading_id": r["reading_id"], "payload_sha256": r["payload_sha256"],
                      "load_reading_id": lr["reading_id"], "load_payload_sha256": lr["payload_sha256"],
                      "measured_at": p["measured_at"], "covered_from": P.iso(a), "covered_to": P.iso(z),
                      "covered_h": P.r6((z - a) / 3600e3), "battery_kw": p["battery_kw"], "grid_kw": p["grid_kw"],
                      "load_kw": lp["value"], "battery_soc": p["battery_soc"]})
    rc = V.recompute_delivery(srows)
    st = {"rule_version": 3, "mode": "discharge", "readings": srows,
          "delivered_kwh": rc["delivered_kwh"], "discharged_to_load_kwh": rc["discharged_to_load_kwh"],
          "discharged_exported_kwh": rc["discharged_exported_kwh"],
          "energy_origin": {"profile": {"usable_kwh": usable_kwh, "reserve_pct": reserve_pct,
                                        "kwh_per_soc_point": usable_kwh / 100.0}},
          "soc_first_reading": srows[0]["battery_soc"], "soc_last_reading": srows[-1]["battery_soc"]}
    st["digest"] = P.H(st)
    return {"reservation_id": reservation_id, "window_start": window_start, "window_end": window_end,
            "device": {"public_key_hex": PUB, "held_by": "test"},
            "settlement": st, "hashes": {"readings_sha256": P.H([[r["reading_id"], r["payload_sha256"]] for r in srows])},
            "candidates": [r for r in rows if P.ms(window_start) - 600000 <= P.ms(json.loads(r["payload"])["measured_at"]) <= P.ms(window_end) + 600000]}
