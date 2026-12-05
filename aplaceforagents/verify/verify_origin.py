#!/usr/bin/env python3
"""verify_origin.py: check an aplaceforagents.com dispatch statement yourself.

    python3 verify_origin.py EVIDENCE.json [--lookback BUNDLE.json] [--json]

EVIDENCE.json is the hub's statement evidence for one reservation (the shape of
/v1/hub/dispatch/<id>/statement/readings; data/dispatch6/evidence.json is #6).
BUNDLE.json (optional) is the device's signed readings for the origin lookback:
{"device_public_key_hex": "...", "profile": {"usable_kwh", "reserve_pct"},
 "readings": [{reading_id, payload, payload_sha256, signature_hex}, ...]}.
With it, the solar-vs-grid origin is recomputed from signed meter readings with
the charge-source ledger; without it, only the window can be checked.

Standard library only. Exit code 0 when every recomputation matches what the hub
published, 1 when something does not match, 2 on bad input. A check that cannot
run says "skip" and why; skips do not fail the run, but they lower the origin level.
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import apfa_proofs as P  # noqa: E402
import meter_trust as T  # noqa: E402


def recompute_delivery(rows):
    """Hub rule v3 (recompute.py): per reading, h = covered span in hours
    (unrounded), discharge = max(0, -battery_kw); to load = min(discharge, load);
    exported = min(discharge - to load, max(0, -grid_kw)); each term r6 and summed
    with r6 at every step."""
    d = t = x = imp = 0.0
    for r in rows:
        h = (P.ms(r["covered_to"]) - P.ms(r["covered_from"])) / 3600e3
        bk, gk, ld = r["battery_kw"], r["grid_kw"], r.get("load_kw") or 0.0
        dk = max(0.0, -bk)
        t1 = min(dk, ld)
        x1 = min(dk - t1, max(0.0, -gk))
        d = P.r6(d + P.r6(dk * h))
        t = P.r6(t + P.r6(t1 * h))
        x = P.r6(x + P.r6(x1 * h))
        imp = P.r6(imp + P.r6(max(0.0, gk) * h))
    return {"delivered_kwh": d, "discharged_to_load_kwh": t, "discharged_exported_kwh": x, "grid_import_kwh": imp}


def _c(status, check, detail, **kw):
    out = {"check": check, "status": status, "detail": detail}
    out.update(kw)
    return out


def verify(ev, bundle=None):
    checks = []
    s = ev["settlement"]
    rows = s["readings"]

    # 1. readings digest
    got = P.H([[r["reading_id"], r["payload_sha256"]] for r in rows])
    want = (ev.get("hashes") or {}).get("readings_sha256")
    checks.append(_c("pass" if got == want else "fail", "readings_sha256",
                     "recomputed %s, published %s" % (got[:16], (want or "none")[:16])))

    # 2. settlement digest
    body = {k: v for k, v in s.items() if k != "digest"}
    got = P.H(body)
    checks.append(_c("pass" if got == s.get("digest") else "fail", "settlement_digest",
                     "recomputed %s, published %s" % (got[:16], str(s.get("digest"))[:16])))

    # 3. delivery
    rc = recompute_delivery(rows)
    diffs = [k for k in ("delivered_kwh", "discharged_to_load_kwh", "discharged_exported_kwh") if rc[k] != s.get(k)]
    checks.append(_c("fail" if diffs else "pass", "delivery",
                     "delivered %s kWh (to load %s, exported %s) recomputed from %d readings%s" % (
                         P.js_number(rc["delivered_kwh"]), P.js_number(rc["discharged_to_load_kwh"]),
                         P.js_number(rc["discharged_exported_kwh"]), len(rows),
                         "; differs on " + ", ".join(diffs) if diffs else ", matches the statement"), recomputed=rc))

    # 4. signatures on whatever signed rows the evidence carries, and that they say
    #    what the settlement rows say
    pub = (ev.get("device") or {}).get("public_key_hex")
    cand = ev.get("candidates") or ev.get("candidates_partial") or []
    if cand and pub:
        checks.append(T.check_signatures(cand, pub))
        byid = {r["reading_id"]: r for r in rows}
        mism = []
        for c in cand:
            r = byid.get(c.get("reading_id"))
            if not r:
                continue
            p = json.loads(c["payload"])
            for a, b in (("battery_kw", "battery_kw"), ("grid_kw", "grid_kw"), ("battery_soc", "battery_soc"), ("measured_at", "measured_at")):
                if p.get(a) != r.get(b):
                    mism.append((c["reading_id"], a, p.get(a), r.get(b)))
        n = sum(1 for c in cand if c.get("reading_id") in byid)
        checks.append(_c("fail" if mism else ("pass" if n else "skip"), "signed_rows_match_settlement",
                         "%d signed rows are settlement rows; %d field mismatches" % (n, len(mism)), mismatches=mism[:20]))
        checks.append(T.check_chain(cand))
    else:
        checks.append(_c("skip", "signatures", "evidence carries no signed rows or no device key"))

    # 5. the hub's SoC-based origin figure against measured battery energy
    eo = s.get("energy_origin") or {}
    w = eo.get("window") or {}
    prof = eo.get("profile") or {}
    if "discharged_kwh" in w:
        gap = P.r6(w["discharged_kwh"] - rc["delivered_kwh"])
        kpp = prof.get("kwh_per_soc_point")
        soc_note = ""
        if kpp:
            soc_note = "; SoC moved %s to %s, and whole-point SoC alone allows %s to %s kWh" % (
                s.get("soc_first_reading"), s.get("soc_last_reading"),
                P.js_number(P.r6(max(0, (s["soc_first_reading"] - s["soc_last_reading"] - 1)) * kpp)),
                P.js_number(P.r6((s["soc_first_reading"] - s["soc_last_reading"] + 1) * kpp)))
        ok = abs(gap) <= max(0.01, 0.05 * rc["delivered_kwh"])
        checks.append(_c("pass" if ok else "fail", "origin_window_vs_measured",
                         "origin block says the window drew %s kWh; signed battery power says %s kWh (difference %s)%s" % (
                             P.js_number(w["discharged_kwh"]), P.js_number(rc["delivered_kwh"]), P.js_number(gap), soc_note),
                         origin_window_kwh=w["discharged_kwh"], measured_kwh=rc["delivered_kwh"]))
        assumed = []
        lb = (eo.get("lookback") or {}).get("opening") or {}
        if lb.get("reserve_solar_kwh"):
            assumed.append("%s kWh of reserve booked as solar" % P.js_number(lb["reserve_solar_kwh"]))
        if lb.get("opening_assumed_solar_kwh"):
            assumed.append("%s kWh of opening stock booked as solar" % P.js_number(lb["opening_assumed_solar_kwh"]))
        checks.append(_c("fail" if assumed else "pass", "origin_assumptions",
                         ("origin counts energy as solar without a reading: " + "; ".join(assumed)) if assumed else "no assumed-solar stock"))

    # 6. attestation
    # A payload's own provenance counts only once its signature has verified.
    sig_ok = any(c["check"] == "signatures" and c["status"] == "pass" for c in checks)
    att = ("A0", "no verified signed rows")
    if cand and sig_ok:
        att = T.attestation_level(json.loads(cand[0]["payload"]), ev.get("device"))
    checks.append(_c("info", "attestation", "%s: %s" % att))

    # 7. origin ledger
    window = {"start": ev["window_start"], "end": ev["window_end"]}
    if bundle:
        dev = ev.get("device") or {}
        if bundle.get("device_public_key_hex") != dev.get("public_key_hex") or dev.get("revoked_at"):
            checks.append(_c("fail", "lookback_signatures", "lookback bundle is not signed by this dispatch's device key, or the key is revoked"))
            return {"checks": checks, "ledger": None, "ok": False}
        ivs, bad = P.intervals_from_signed(bundle["readings"], dev["public_key_hex"])
        if bad:
            checks.append(_c("fail", "lookback_signatures", "%d lookback rows fail hash or signature" % len(bad), failures=bad[:20]))
        else:
            checks.append(_c("pass", "lookback_signatures", "%d lookback rows verify" % len(bundle["readings"])))
            good = [r for r in bundle["readings"] if json.loads(r["payload"]).get("metric") == "power_kw"]
            if good:
                att = T.attestation_level(json.loads(good[0]["payload"]), ev.get("device"))
                checks.append(_c("info", "attestation", "lookback rows: %s: %s" % att))
        ledger = P.build_ledger(ivs, bundle["profile"], window)
        checks.append(T.check_balance(ivs))
        checks.append(T.check_stuck(ivs))
        lat, lon = bundle.get("coarse_lat"), bundle.get("coarse_lon")
        if lat is not None and lon is not None:
            checks.append(T.check_night_pv(ivs, lat, lon))
        prof_kpp = bundle["profile"]["usable_kwh"] / 100.0
        checks.append(T.check_soc_vs_power(ivs, prof_kpp))
        source = "signed lookback readings (%d intervals)" % len(ivs)
    else:
        ivs = P.intervals_from_settlement(rows)
        usable = prof.get("usable_kwh")
        if not usable:
            checks.append(_c("skip", "origin_block", "no battery profile in the evidence, so no ledger or origin block can be built"))
            return {"checks": checks, "ledger": None, "ok": not any(c["status"] == "fail" for c in checks if c["check"] in HARD)}
        ledger = P.build_ledger(ivs, {"usable_kwh": usable, "reserve_pct": prof.get("reserve_pct", 0)}, window)
        source = "window rows only; the %s-reading lookback is not published in bulk, so where the window's energy came from cannot be recomputed" % (
            (eo.get("lookback") or {}).get("readings", "?"))
    checks.append(_c("info", "origin_ledger", "level %s from %s" % (ledger["origin_level"], source),
                     level=ledger["origin_level"], reasons=ledger["origin_reasons"]))

    # 8. the certificate origin block this evidence supports, and the hub's own
    #    block if it publishes one under the same rule
    trust_checks = [c for c in checks if c["check"] in TRUST_CHECKS]
    trust = T.grade(trust_checks, att[0])
    trust = {"attestation": trust["attestation"], "attestation_note": att[1],
             "independent_checks_passed": trust["independent_checks_passed"], "failed": trust["failed"]}
    block = P.origin_block(ledger, rc["delivered_kwh"], trust)
    if eo.get("rule") == P.ORIGIN_RULE:
        try:
            hub_trust = P.check_trust(eo.get("meter_trust"))
            trust_err = trust_overclaims(hub_trust, trust)
        except ValueError as e:
            hub_trust, trust_err = None, "malformed meter_trust: %s" % e
        checks.append(_c("fail" if trust_err else "pass", "origin_block_trust",
                         trust_err or "hub's meter-trust grade claims no more than this check found (%s)" % trust["attestation"]))
        if trust_err:
            pass
        elif bundle:
            mine = P.origin_block(ledger, rc["delivered_kwh"], hub_trust)
            same = mine["origin_digest"] == eo.get("origin_digest") and P.canon(mine) == P.canon(eo)
            checks.append(_c("pass" if same else "fail", "origin_block",
                             "hub origin block %s the one recomputed from the signed lookback (origin_digest %s, recomputed %s)" % (
                                 "matches" if same else "does not match", str(eo.get("origin_digest"))[:16], mine["origin_digest"][:16])))
        else:
            checks.append(_c("skip", "origin_block", "hub publishes a %s block; checking it needs the signed lookback readings" % P.ORIGIN_RULE))
    elif "origin_digest" in eo or "claim" in eo:
        checks.append(_c("fail", "origin_block", "hub's origin block carries a claim under an unknown rule %r" % (eo.get("rule"),)))
    else:
        checks.append(_c("info", "origin_block", "hub's origin block is not %s yet; the block these readings support is in the output" % P.ORIGIN_RULE))
    ok = not any(c["status"] == "fail" for c in checks if c["check"] in HARD)
    return {"checks": checks, "ledger": ledger, "origin_block": block, "ok": ok}


# Meter-trust checks (meter_trust.py) that feed the certificate's trust grade.
# verify() runs the first seven; the last three need data a statement doesn't carry
# (PV counter history, irradiance, utility interval data), so this grade always
# shows 0 independent cross-checks.
TRUST_CHECKS = {"signatures", "lookback_signatures", "hash_chain", "energy_balance", "frozen_values", "night_pv",
                "soc_vs_power", "pv_counter_vs_power", "pv_vs_irradiance", "utility_meter"}


def trust_overclaims(hub, mine):
    """Why a hub's meter-trust grade claims more than this verifier found, or None."""
    if hub is None:
        return None
    unknown = [x for x in hub["independent_checks_passed"] + hub["failed"] if x not in TRUST_CHECKS]
    if unknown:
        return "hub's meter_trust names checks that don't exist: %s" % ", ".join(unknown)
    if P.ATTESTATION_RANK[hub["attestation"]] > P.ATTESTATION_RANK[mine["attestation"]]:
        return "hub claims attestation %s; the evidence supports %s" % (hub["attestation"], mine["attestation"])
    extra = [x for x in hub["independent_checks_passed"] if x not in mine["independent_checks_passed"]]
    if extra:
        return "hub claims independent checks this verifier did not see pass: %s" % ", ".join(extra)
    hidden = [x for x in mine["failed"] if x not in hub["failed"]]
    if hidden:
        return "hub's grade leaves out failed checks: %s" % ", ".join(hidden)
    return None


# Checks whose failure means the hub's published numbers don't reproduce.
# Origin findings are reported but are about the method, not about tampering.
HARD = {"readings_sha256", "settlement_digest", "delivery", "signatures", "signed_rows_match_settlement",
        "hash_chain", "lookback_signatures", "origin_block", "origin_block_trust"}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("evidence")
    ap.add_argument("--lookback")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    try:
        ev = json.load(open(a.evidence))
        bundle = json.load(open(a.lookback)) if a.lookback else None
    except (OSError, ValueError) as e:
        print("cannot read input: %s" % e, file=sys.stderr)
        return 2
    res = verify(ev, bundle)
    if a.json:
        print(json.dumps(res, indent=2, sort_keys=True))
    else:
        print("reservation %s, window %s to %s" % (ev.get("reservation_id"), ev.get("window_start"), ev.get("window_end")))
        for c in res["checks"]:
            print("  %-5s %-30s %s" % (c["status"].upper(), c["check"], c["detail"]))
        L = res["ledger"]
        if L:
            wa = L["window_attribution"]
            print("  origin: %s; window discharge %s kWh, solar at least %s, grid at most %s, unknown %s" % (
                L["origin_level"], P.js_number(wa["discharge_kwh"]), P.js_number(wa["solar_min_kwh"]),
                P.js_number(wa["grid_max_kwh"]), P.js_number(wa["unknown_kwh"])))
            for r in L["origin_reasons"]:
                print("    - " + r)
            print("  ledger_digest %s" % L["ledger_digest"])
        B = res.get("origin_block")
        if B:
            print("  claim this verifier would certify: " + B["claim"])
            print("  its origin_digest %s" % B["origin_digest"])
        hub_eo = ev["settlement"].get("energy_origin") or {}
        if hub_eo.get("claim"):
            print("  claim the hub published: " + str(hub_eo["claim"]))
        if any(c["check"] == "origin_block" and c["status"] == "skip" for c in res["checks"]):
            print("  (the hub's origin block was not checked: it needs the signed lookback)")
        print("RESULT: %s" % ("published numbers reproduce" if res["ok"] else "MISMATCH"))
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
