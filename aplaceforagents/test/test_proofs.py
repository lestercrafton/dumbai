"""python3 -m unittest discover -s test   (from the package root)"""
import copy
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(ROOT, "verify"))
import apfa_proofs as P  # noqa: E402
import meter_trust as T  # noqa: E402
import verify_origin as V  # noqa: E402
import synth  # noqa: E402

EV6 = os.path.join(ROOT, "data", "dispatch6", "evidence.json")
PROFILE = {"usable_kwh": 10.0, "reserve_pct": 20}
H12 = 1 / 12.0  # one 5-minute step in hours


LEAD = None  # set below: a short discharge that uses up the opening stock


def ledger(steps, window_steps, soc0=21.0, lead=True, **kw):
    """Run steps, then window_steps (the dispatch window), through the signed
    path: payloads -> signatures -> intervals -> ledger."""
    steps = (list(LEAD) if lead else []) + list(steps)
    allsteps = steps + list(window_steps)
    rows = synth.make(allsteps, soc0=soc0, **kw)
    ivs, bad = P.intervals_from_signed(rows, synth.PUB)
    assert not bad, bad
    w0 = P.iso(P.ms("2026-12-04T00:00:00.000Z") + len(steps) * 300000)
    w1 = P.iso(P.ms(w0) + len(window_steps) * 300000)
    return P.build_ledger(ivs, PROFILE, {"start": w0, "end": w1}), ivs, rows


SUN = synth.balanced(3.0, 2.0, 1.0)          # PV charges the battery, no import
NIGHT_GRID = synth.balanced(0.0, 2.0, 0.5)    # AC charge from the grid at night
DISCHARGE = synth.balanced(0.0, -1.0, 0.5)    # evening: 0.5 kW to load, 0.5 kW exported
OVERLAP = synth.balanced(3.0, 2.0, 2.0)       # PV 3, load 2, charge 2, import 1: who fed what?
LEAD = [DISCHARGE] * 3  # opening stock of unknown origin is used up before the day starts


class Canon(unittest.TestCase):
    def test_js_numbers(self):
        for x, s in [(1e-6, "0.000001"), (1e-7, "1e-7"), (0.1, "0.1"), (100.0, "100"), (1e21, "1e+21"),
                     (123456789012345680000.0, "123456789012345680000"), (-0.5, "-0.5"), (0, "0"),
                     (5.90898, "5.90898"), (0.000123, "0.000123"), (1.5e-10, "1.5e-10"), (2 ** 53, "9007199254740992")]:
            self.assertEqual(P.js_number(x), s, x)

    def test_canon_sorts_and_drops_nulls(self):
        self.assertEqual(P.canon({"b": 1, "a": None, "c": [1e-6, "x", True]}), '{"b":1,"c":[0.000001,"x",true]}')

    def test_r6(self):
        self.assertEqual(P.r6(0.0000005), 0.000001)
        self.assertEqual(P.r6(-0.0000004), 0.0)


class Ed25519(unittest.TestCase):
    def test_rfc8032_vector1(self):
        pk = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
        sig = ("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46b"
               "d25bf5f0595bbe24655141438e7a100b")
        self.assertTrue(P.ed25519_verify(pk, b"", sig))
        self.assertFalse(P.ed25519_verify(pk, b"\x00", sig))
        self.assertFalse(P.ed25519_verify(pk, b"", sig[:-2] + "0c"))

    def test_dispatch6_signatures(self):
        ev = json.load(open(EV6))
        pub = ev["device"]["public_key_hex"]
        for c in ev["candidates_partial"]:
            self.assertTrue(P.ed25519_verify(pub, c["payload"].encode(), c["signature_hex"]), c["reading_id"])
            bad = c["payload"][:-1] + ',"x":1}'
            self.assertFalse(P.ed25519_verify(pub, bad.encode(), c["signature_hex"]))


class Ledger(unittest.TestCase):
    def test_solar_charge_then_discharge_is_measured_solar(self):
        L, _, _ = ledger([SUN] * 24, [DISCHARGE] * 6)
        w = L["window_attribution"]
        self.assertEqual(L["origin_level"], "measured", L["origin_reasons"])
        self.assertAlmostEqual(w["discharge_kwh"], 0.5, places=5)
        self.assertEqual(w["solar_min_kwh"], w["discharge_kwh"])
        self.assertEqual(w["grid_max_kwh"], 0.0)
        self.assertEqual(L["window_solar_share_min"], 1.0)
        self.assertAlmostEqual(L["charge_totals"]["charge_solar_min_kwh"], 4.0, places=4)

    def test_grid_charge_is_measured_grid(self):
        L, _, _ = ledger([NIGHT_GRID] * 12, [DISCHARGE] * 6)
        w = L["window_attribution"]
        self.assertEqual(L["origin_level"], "measured")
        self.assertEqual(w["solar_min_kwh"], 0.0)
        self.assertEqual(w["grid_max_kwh"], w["discharge_kwh"])
        self.assertEqual(L["grid_charge_evidence_count"], 12)
        self.assertTrue(all(e["determined"] for e in L["grid_charge_evidence"]))

    def test_fifo_grid_then_solar(self):
        # 1 kWh from the grid first, then 4 kWh of sun: the first 1 kWh out is grid
        L, _, _ = ledger([NIGHT_GRID] * 6 + [SUN] * 24, [DISCHARGE] * 18)  # 1.5 kWh out
        w = L["window_attribution"]
        self.assertAlmostEqual(w["grid_max_kwh"], 1.0, places=5)
        self.assertAlmostEqual(w["solar_min_kwh"], 0.5, places=5)
        self.assertEqual(L["origin_level"], "measured")

    def test_overlap_is_only_bounded(self):
        L, _, _ = ledger([OVERLAP] * 12, [DISCHARGE] * 6)
        self.assertEqual(L["origin_level"], "bounded")
        e = L["grid_charge_evidence"][0]
        self.assertFalse(e["determined"])
        self.assertEqual(e["grid_to_battery_kwh_min"], 0.0)
        self.assertAlmostEqual(e["grid_to_battery_kwh_max"], H12, places=5)

    def test_ac_counter_settles_the_overlap(self):
        zero = dict(OVERLAP, ac_in_kwh=0.0)
        L, _, _ = ledger([zero] * 12, [DISCHARGE] * 6)
        self.assertEqual(L["origin_level"], "measured")
        self.assertEqual(L["window_attribution"]["grid_max_kwh"], 0.0)
        full = dict(OVERLAP, ac_in_kwh=round(H12, 6))
        L2, _, _ = ledger([full] * 12, [DISCHARGE] * 6)
        self.assertEqual(L2["origin_level"], "bounded")  # AC-coupled PV could have fed the rectifier
        rows = synth.make(list(LEAD) + [full] * 12 + [DISCHARGE] * 6, soc0=21.0)
        ivs, _ = P.intervals_from_signed(rows, synth.PUB)
        L2 = P.build_ledger(ivs, dict(PROFILE, ac_coupled_generation=False), L2["window"])
        self.assertEqual(L2["origin_level"], "measured")
        self.assertGreater(L2["window_attribution"]["grid_max_kwh"], 0.2)

    def test_opening_stock_is_unknown(self):
        L, _, _ = ledger([SUN] * 2, [DISCHARGE] * 6, soc0=60.0)  # 4 kWh above floor at start
        self.assertEqual(L["origin_level"], "inferred")
        self.assertAlmostEqual(L["window_attribution"]["unknown_kwh"], 0.5, places=5)

    def test_missing_pv_is_not_solar(self):
        L, ivs, _ = ledger([SUN] * 24, [DISCHARGE] * 6)
        for iv in ivs:
            iv["pv_kw"] = None
        L2 = P.build_ledger(ivs, PROFILE, L["window"])
        self.assertEqual(L2["origin_level"], "inferred")
        self.assertEqual(L2["window_attribution"]["solar_min_kwh"], 0.0)
        self.assertGreater(L2["charge_totals"]["charge_unknown_kwh"], 3.9)

    def test_pv_below_charge_is_conflict_not_solar(self):
        L, ivs, _ = ledger([SUN] * 24, [DISCHARGE] * 6)
        for iv in ivs[3:27]:
            iv["pv_kw"] = 0.5  # claims 2 kW of charge with no import and only 0.5 kW of PV
        L2 = P.build_ledger(ivs, PROFILE, L["window"])
        self.assertEqual(L2["counts"]["meter_conflict"], 24)
        self.assertEqual(L2["origin_level"], "inferred")

    def test_gap_with_soc_rise_is_unknown(self):
        L, ivs, _ = ledger([SUN] * 24, [DISCHARGE] * 6)
        del ivs[5:12]  # 35 minutes missing while charging
        L2 = P.build_ledger(ivs, PROFILE, L["window"])
        self.assertEqual(L2["counts"]["gaps"], 1)
        self.assertGreater(L2["charge_totals"]["gap_soc_rise_kwh"], 1.0)

    def test_gap_does_not_double_count_next_charge(self):
        ivs = [{"id": 1, "t0": "2026-12-04T00:00:00.000Z", "t1": "2026-12-04T00:05:00.000Z", "pv_kw": 0, "battery_kw": 0,
                "grid_kw": 0, "load_kw": 0, "soc": 50},
               {"id": 2, "t0": "2026-12-04T01:00:00.000Z", "t1": "2026-12-04T01:05:00.000Z", "pv_kw": 3, "battery_kw": 2,
                "grid_kw": 0, "load_kw": 1, "soc": 51.666667}]
        L = P.build_ledger(ivs, PROFILE, {"start": "2026-12-04T02:00:00.000Z", "end": "2026-12-04T02:05:00.000Z"})
        self.assertEqual(L["counts"]["gaps"], 1)
        self.assertEqual(L["charge_totals"]["gap_soc_rise_kwh"], 0.0)
        self.assertEqual(L["charge_totals"]["charge_kwh"], 0.166667)

    def test_first_reading_without_soc(self):
        ivs = [{"id": 1, "t0": "2026-12-04T00:00:00.000Z", "t1": "2026-12-04T00:05:00.000Z", "pv_kw": 0, "battery_kw": 0,
                "grid_kw": 0, "load_kw": 0, "soc": None},
               {"id": 2, "t0": "2026-12-04T00:05:00.000Z", "t1": "2026-12-04T00:10:00.000Z", "pv_kw": 0, "battery_kw": 0,
                "grid_kw": 0, "load_kw": 0, "soc": 40}]
        L = P.build_ledger(ivs, PROFILE, {"start": "2026-12-04T00:00:00.000Z", "end": "2026-12-04T00:10:00.000Z"})
        self.assertEqual(L["opening"]["soc"], 40)
        with self.assertRaises(ValueError):
            P.build_ledger([dict(ivs[0])], PROFILE, L["window"])

    # Findings from the independent review (Dec 5): each must not come out "measured".
    def _rows(self, rows):
        base = P.ms("2026-12-04T00:00:00.000Z")
        out = []
        for i, (a, z, pv, bat, grid, load, soc) in enumerate(rows):
            out.append({"id": i, "t0": P.iso(base + a * 60000), "t1": P.iso(base + z * 60000), "pv_kw": pv, "battery_kw": bat,
                        "grid_kw": grid, "load_kw": load, "soc": soc})
        return out

    def _run(self, rows, w, profile=None, **kw):
        base = P.ms("2026-12-04T00:00:00.000Z")
        return P.build_ledger(self._rows(rows), profile or {"usable_kwh": 10.0, "reserve_pct": 0},
                              {"start": P.iso(base + w[0] * 60000), "end": P.iso(base + w[1] * 60000)}, kw or None)

    def test_review_hidden_charge_in_short_hole(self):
        L = self._run([(0, 60, 0, 0, .5, .5, 0), (75, 135, 3, 2, 0, 1, 45), (135, 195, 0, -2, 0, 2, 25)], (135, 195))
        self.assertNotEqual(L["origin_level"], "measured")
        self.assertLess(L["window_attribution"]["solar_min_kwh"], 2.0)

    def test_review_soc_rise_without_battery_power(self):
        L = self._run([(0, 60, 0, 0, 3, 3, 0), (60, 120, 0, 0, 3, 3, 30), (120, 180, 0, -3, 0, 3, 0)], (120, 180))
        self.assertEqual(L["origin_level"], "inferred")
        self.assertEqual(L["window_attribution"]["solar_min_kwh"], 0.0)

    def test_review_gap_without_soc_change(self):
        L = self._run([(0, 60, 3, 2, 0, 1, 20), (600, 660, 0, 0, 0, 0, 20), (660, 720, 0, -2, 0, 2, 0)], (660, 720))
        self.assertEqual(L["origin_level"], "inferred")

    def test_review_rows_before_first_soc(self):
        L = self._run([(0, 60, 0, -7, 0, 7, None), (60, 120, 2, 2, 0, 0, 50), (120, 180, 0, -2, 0, 2, 30)], (120, 180))
        self.assertEqual(L["counts"]["dropped_before_first_soc"], 1)
        self.assertNotEqual(L["origin_level"], "measured")

    def test_review_negative_counter_is_not_no_grid(self):
        rows = self._rows([(0, 60, 5, 5, 5, 5, 50), (60, 120, 0, -2, 0, 2, 30)])
        rows[0]["ac_in_kwh"] = -9
        base = P.ms("2026-12-04T00:00:00.000Z")
        L = P.build_ledger(rows, {"usable_kwh": 10.0, "reserve_pct": 0}, {"start": P.iso(base + 3600000), "end": P.iso(base + 7200000)})
        self.assertNotEqual(L["origin_level"], "measured")
        self.assertEqual(L["counts"]["meter_conflict"], 1)

    def test_review_missing_load_blocks_measured(self):
        L = self._run([(0, 60, 3, 2, 0, None, 20), (60, 120, 0, -2, 0, None, 0)], (60, 120))
        self.assertEqual(L["origin_level"], "inferred")

    def test_review_opening_backout_uses_whole_first_reading(self):
        # first reading 0-60 charges 1 kWh from the grid; window starts at 30
        L = self._run([(0, 60, 0, 1, 1, 0, 10), (60, 120, 0, -1, 0, 1, 0)], (30, 120))
        self.assertEqual(L["opening"]["kwh"], 0.0)
        self.assertEqual(L["window_attribution"]["solar_min_kwh"], 0.0)

    def test_balance_failures_make_it_inferred(self):
        L, ivs, _ = ledger([SUN] * 24, [DISCHARGE] * 6)
        for iv in ivs[::3]:
            iv["load_kw"] = 4.0
        L2 = P.build_ledger(ivs, PROFILE, L["window"])
        self.assertGreater(L2["counts"]["balance_fail"], 2)
        self.assertEqual(L2["origin_level"], "inferred")

    def test_ac_flag_conflict_counted(self):
        L, _, _ = ledger([dict(NIGHT_GRID, ac_charge_enabled=False)] * 3, [DISCHARGE])
        self.assertEqual(L["counts"]["ac_flag_conflict"], 3)

    def test_window_split_mid_interval(self):
        L, ivs, _ = ledger([SUN] * 24, [DISCHARGE] * 6)
        w = dict(L["window"])
        w["start"] = P.iso(P.ms(w["start"]) + 150000)  # window starts mid-reading
        L2 = P.build_ledger(ivs, PROFILE, w)
        self.assertAlmostEqual(L2["window_attribution"]["discharge_kwh"], 0.5 - 1.0 * 150 / 3600, places=5)

    def test_parts_always_sum(self):
        L, _, _ = ledger([NIGHT_GRID] * 5 + [OVERLAP] * 7 + [SUN] * 13, [DISCHARGE] * 30, soc0=33.0)
        w = L["window_attribution"]
        self.assertAlmostEqual(w["solar_min_kwh"] + w["grid_max_kwh"] + w["unknown_kwh"], w["discharge_kwh"], places=5)
        for p in L["window_intervals"]:
            self.assertAlmostEqual(p["solar_min_kwh"] + p["grid_max_kwh"] + p["unknown_kwh"], p["discharge_kwh"], places=5)

    def test_deterministic_digest_and_tamper(self):
        L1, ivs, _ = ledger([SUN] * 4, [DISCHARGE] * 2)
        L2 = P.build_ledger(copy.deepcopy(ivs), PROFILE, L1["window"])
        self.assertEqual(L1["ledger_digest"], L2["ledger_digest"])
        ivs[0]["battery_kw"] = 2.1
        L3 = P.build_ledger(ivs, PROFILE, L1["window"])
        self.assertNotEqual(L1["ledger_digest"], L3["ledger_digest"])

    def test_bad_signature_rows_dropped(self):
        rows = synth.make([SUN] * 3)
        rows[2]["payload"] = rows[2]["payload"].replace('"value":3.0', '"value":9.0')
        rows[2]["payload_sha256"] = P.sha256_hex(rows[2]["payload"])
        ivs, bad = P.intervals_from_signed(rows, synth.PUB)
        self.assertEqual(len(ivs), 2)
        self.assertEqual(bad, [(rows[2]["reading_id"], "signature")])


class MeterTrust(unittest.TestCase):
    def test_night_pv(self):
        # Dec 4 2026, 06:00 UTC is about local midnight at 90 W
        _, ivs, _ = ledger([], [synth.balanced(0.0, -1.0, 1.0)] * 3, start="2026-12-04T06:00:00.000Z", soc0=50, lead=False)
        self.assertEqual(T.check_night_pv(ivs, 40.0, -90.0)["status"], "pass")
        ivs[0]["pv_kw"] = 2.0
        self.assertEqual(T.check_night_pv(ivs, 40.0, -90.0)["status"], "fail")

    def test_solar_elevation_noon_and_midnight(self):
        noon = P.ms("2026-06-21T18:00:00.000Z")  # about solar noon at -89.4
        self.assertGreater(T.solar_elevation_deg(noon, 40.0, -90.0), 70)
        self.assertLess(T.solar_elevation_deg(P.ms("2026-12-04T06:00:00.000Z"), 40.0, -90.0), -40)

    def test_irradiance(self):
        days = [{"date": "d%d" % i, "irradiance_mj_m2": x, "pv_kwh": 2.5 * x} for i, x in enumerate([5, 12, 18, 9, 20, 15, 3, 22, 11, 7])]
        self.assertEqual(T.check_pv_vs_irradiance(days)["status"], "pass")
        days[2]["pv_kwh"] = 5.0
        days[4]["pv_kwh"] = 120.0
        days[6]["pv_kwh"] = 60.0
        self.assertEqual(T.check_pv_vs_irradiance(days)["status"], "fail")

    def test_utility_meter(self):
        _, ivs, _ = ledger([NIGHT_GRID] * 12, [], lead=False)
        util = [{"start": "2026-12-04T00:00:00.000Z", "end": "2026-12-04T00:30:00.000Z", "import_kwh": 1.25, "export_kwh": 0},
                {"start": "2026-12-04T00:30:00.000Z", "end": "2026-12-04T01:00:00.000Z", "import_kwh": 1.25, "export_kwh": 0}]
        self.assertEqual(T.check_utility_intervals(ivs, util)["status"], "pass")
        util[1]["import_kwh"] = 0.3
        self.assertEqual(T.check_utility_intervals(ivs, util)["status"], "fail")

    def test_counter_vs_power(self):
        _, ivs, _ = ledger([SUN] * 12, [], lead=False)
        pts = [{"t": "2026-12-04T00:00:00.000Z", "kwh": 10.0}, {"t": "2026-12-04T01:00:00.000Z", "kwh": 13.0}]
        self.assertEqual(T.check_counter_vs_power(ivs, pts)["status"], "pass")
        pts[1]["kwh"] = 20.0
        self.assertEqual(T.check_counter_vs_power(ivs, pts)["status"], "fail")

    def test_soc_vs_power_whole_points(self):
        _, ivs, _ = ledger([SUN] * 12, [], soc0=20.0, lead=False)
        self.assertEqual(T.check_soc_vs_power(ivs, 0.1)["status"], "pass")
        for iv in ivs:
            iv["battery_kw"] = 6.0
        self.assertEqual(T.check_soc_vs_power(ivs, 0.1)["status"], "fail")

    def test_stuck_and_chain(self):
        _, ivs, rows = ledger([SUN] * 15, [])
        self.assertEqual(T.check_stuck(ivs)["status"], "fail")  # identical 15 times
        self.assertEqual(T.check_chain(rows)["status"], "pass")
        self.assertEqual(T.check_chain(rows[:4] + rows[6:])["status"], "fail")

    def test_attestation(self):
        self.assertEqual(T.attestation_level({"source": "eg4-inverter"}, {"held_by": "the site's own bridge"})[0], "A1")
        self.assertEqual(T.attestation_level({"source": "eg4-local", "provenance": {"transport": "pinned-tls"}})[0], "A2")
        self.assertEqual(T.attestation_level({"source": "x", "provenance": {"revenue_meter": True}})[0], "A3")
        self.assertEqual(T.attestation_level({})[0], "A0")


class Dispatch6(unittest.TestCase):
    def setUp(self):
        self.ev = json.load(open(EV6))

    def test_published_numbers_reproduce(self):
        r = V.verify(self.ev)
        st = {c["check"]: c for c in r["checks"]}
        self.assertTrue(r["ok"])
        for k in ("readings_sha256", "settlement_digest", "delivery", "signatures", "signed_rows_match_settlement"):
            self.assertEqual(st[k]["status"], "pass", st[k])
        self.assertEqual(st["delivery"]["recomputed"]["delivered_kwh"], 0.322973)
        self.assertEqual(st["delivery"]["recomputed"]["discharged_to_load_kwh"], 0.144951)
        self.assertEqual(st["delivery"]["recomputed"]["discharged_exported_kwh"], 0.171012)

    def test_origin_findings(self):
        r = V.verify(self.ev)
        st = {c["check"]: c for c in r["checks"]}
        self.assertEqual(st["origin_window_vs_measured"]["status"], "fail")
        self.assertEqual(st["origin_assumptions"]["status"], "fail")
        self.assertTrue(st["attestation"]["detail"].startswith("A1"))
        self.assertEqual(r["ledger"]["origin_level"], "inferred")

    def test_tamper_is_caught(self):
        ev = copy.deepcopy(self.ev)
        ev["settlement"]["readings"][3]["battery_kw"] = -1.5
        r = V.verify(ev)
        st = {c["check"]: c["status"] for c in r["checks"]}
        self.assertFalse(r["ok"])
        self.assertEqual(st["settlement_digest"], "fail")
        self.assertEqual(st["delivery"], "fail")


class EndToEnd(unittest.TestCase):
    def test_synthetic_dispatch_with_lookback_is_measured(self):
        steps = LEAD + [NIGHT_GRID] * 4 + [SUN] * 30 + [DISCHARGE] * 6
        rows = synth.make(steps, soc0=21.0)
        w0 = P.iso(P.ms("2026-12-04T00:00:00.000Z") + 37 * 300000)
        w1 = P.iso(P.ms(w0) + 6 * 300000)
        ev = synth.make_evidence(rows, w0, w1)
        bundle = {"device_public_key_hex": synth.PUB, "profile": PROFILE, "readings": rows}
        r = V.verify(ev, bundle)
        self.assertTrue(r["ok"], [c for c in r["checks"] if c["status"] == "fail"])
        self.assertEqual(r["ledger"]["origin_level"], "measured")
        # FIFO: the first 0.5 kWh out is the earliest stock, i.e. the 4 grid steps (0.667 kWh)
        self.assertAlmostEqual(r["ledger"]["window_attribution"]["grid_max_kwh"], 0.5, places=5)

    def test_bundle_must_be_signed_by_the_dispatch_device(self):
        import ed25519_sign as S
        seed = b"\x02" * 32
        rows = synth.make([DISCHARGE] * 3, soc0=50.0, sign=False)
        for r in rows:
            r["signature_hex"] = S.sign(seed, r["payload"].encode()).hex()
        ev = synth.make_evidence(synth.make([DISCHARGE] * 3, soc0=50.0), "2026-12-04T00:05:00.000Z", "2026-12-04T00:15:00.000Z")
        bundle = {"device_public_key_hex": S.public_key(seed).hex(), "profile": PROFILE, "readings": rows}
        r = V.verify(ev, bundle)
        self.assertFalse(r["ok"])
        self.assertIsNone(r["ledger"])

    def test_cli_exit_codes(self):
        self.assertEqual(V.main([EV6]), 0)
        self.assertEqual(V.main(["/nonexistent.json"]), 2)


class OriginBlock(unittest.TestCase):
    def _ledger(self, steps, w_from, w_n, soc0=21.0):
        rows = synth.make(steps, soc0=soc0)
        ivs, bad = P.intervals_from_signed(rows, synth.PUB)
        self.assertEqual(bad, [])
        w0 = P.iso(P.ms("2026-12-04T00:00:00.000Z") + w_from * 300000)
        w1 = P.iso(P.ms(w0) + w_n * 300000)
        return P.build_ledger(ivs, PROFILE, {"start": w0, "end": w1})

    def test_measured_solar_shows_and_hashes(self):
        L = self._ledger(LEAD + [SUN] * 30 + [DISCHARGE] * 6, 31, 6)
        self.assertEqual(L["origin_level"], "measured")
        d = L["window_attribution"]["discharge_kwh"]
        B = P.origin_block(L, P.r6(d * 0.98), {"attestation": "A2", "independent_checks_passed": ["utility_meter"], "failed": []})
        self.assertEqual(B["origin_level"], "measured")
        self.assertTrue(B["delivery_matches_ledger"])
        self.assertGreater(B["delivered_solar_kwh_min"], 0)
        self.assertLessEqual(B["delivered_solar_kwh_min"], B["delivered_kwh"])
        self.assertIn("came from solar", B["claim"])
        self.assertIn("signed inverter readings (A2, 1 independent cross-check passed)", B["claim"])
        self.assertEqual(B["ledger_digest"], L["ledger_digest"])
        body = {k: v for k, v in B.items() if k != "origin_digest"}
        self.assertEqual(P.H(body), B["origin_digest"])
        # reserve floor and opening stock are never counted as solar
        self.assertEqual(B["not_counted_as_solar"]["reserve_floor_kwh"], L["profile"]["reserve_kwh"])

    def test_delivery_that_does_not_match_the_ledger_hides_solar(self):
        L = self._ledger(LEAD + [SUN] * 30 + [DISCHARGE] * 6, 31, 6)
        d = L["window_attribution"]["discharge_kwh"]
        B = P.origin_block(L, P.r6(d * 1.5))
        self.assertEqual(B["origin_level"], "inferred")
        self.assertEqual(B["ledger_origin_level"], "measured")
        self.assertFalse(B["delivery_matches_ledger"])
        self.assertNotIn("delivered_solar_kwh_min", B)
        self.assertEqual(B["window_solar_kwh_shown"], 0)
        self.assertIn("doesn't match the metered delivery", B["claim"])

    def test_inferred_shows_no_solar(self):
        L = self._ledger([DISCHARGE] * 6, 0, 6, soc0=60.0)
        self.assertEqual(L["origin_level"], "inferred")
        B = P.origin_block(L, L["window_attribution"]["discharge_kwh"])
        self.assertNotIn("delivered_solar_kwh_min", B)
        self.assertNotIn("delivered_grid_kwh_max", B)
        self.assertIn("Solar share not shown", B["claim"])
        self.assertNotIn("meter_trust", B)

    def test_bad_delivery_rejected(self):
        L = self._ledger([DISCHARGE] * 3, 0, 3, soc0=60.0)
        for bad in (-1, float("nan"), float("inf"), "1", None, True):
            with self.assertRaises(ValueError):
                P.origin_block(L, bad)

    def test_verifier_checks_a_hub_v2_block(self):
        steps = LEAD + [NIGHT_GRID] * 4 + [SUN] * 30 + [DISCHARGE] * 6
        rows = synth.make(steps, soc0=21.0)
        w0 = P.iso(P.ms("2026-12-04T00:00:00.000Z") + 37 * 300000)
        w1 = P.iso(P.ms(w0) + 6 * 300000)
        ev = synth.make_evidence(rows, w0, w1)
        bundle = {"device_public_key_hex": synth.PUB, "profile": PROFILE, "readings": rows}
        first = V.verify(ev, bundle)
        own = first["origin_block"]["meter_trust"]
        hub_trust = {"attestation": own["attestation"], "independent_checks_passed": [], "failed": list(own["failed"])}
        blk = P.origin_block(first["ledger"], first["checks"][2]["recomputed"]["delivered_kwh"], hub_trust)

        def publish(b):
            e = copy.deepcopy(ev)
            e["settlement"]["energy_origin"] = b
            body = {k: v for k, v in e["settlement"].items() if k != "digest"}
            e["settlement"]["digest"] = P.H(body)
            return e

        r = V.verify(publish(blk), bundle)
        st = {c["check"]: c["status"] for c in r["checks"]}
        self.assertEqual(st["origin_block"], "pass")
        self.assertTrue(r["ok"])
        r = V.verify(publish(blk))  # without the lookback it can't be checked
        self.assertEqual({c["check"]: c["status"] for c in r["checks"]}["origin_block"], "skip")
        bad = dict(blk, delivered_solar_kwh_min=blk["delivered_kwh"])
        bad["origin_digest"] = P.H({k: v for k, v in bad.items() if k != "origin_digest"})
        r = V.verify(publish(bad), bundle)
        self.assertEqual({c["check"]: c["status"] for c in r["checks"]}["origin_block"], "fail")
        self.assertFalse(r["ok"])
        # a hub can't raise its own trust grade, hide failures, or break the verifier
        for t in ({"attestation": "A3", "independent_checks_passed": [], "failed": []},
                  {"attestation": own["attestation"], "independent_checks_passed": ["utility_meter"], "failed": []},
                  {"attestation": "A0", "independent_checks_passed": ["anything"], "failed": []},
                  "A3", {"independent_checks_passed": []}, {"attestation": "A1", "failed": 5}):
            b = P.origin_block(first["ledger"], blk["delivered_kwh"], None)
            b = dict(b, meter_trust=t)
            b["origin_digest"] = P.H({k: v for k, v in b.items() if k != "origin_digest"})
            r = V.verify(publish(b), bundle)
            self.assertEqual({c["check"]: c["status"] for c in r["checks"]}["origin_block_trust"], "fail", t)
            self.assertFalse(r["ok"], t)
        # renaming the rule doesn't dodge the check
        r = V.verify(publish(dict(blk, rule="apfa-energy-origin-9")), bundle)
        self.assertEqual({c["check"]: c["status"] for c in r["checks"]}["origin_block"], "fail")

    def test_unverified_payload_cannot_claim_a_meter(self):
        ev = json.load(open(EV6))
        ev["device"].pop("public_key_hex", None)
        p = json.loads(ev["candidates_partial"][0]["payload"])
        p["provenance"] = {"revenue_meter": True}
        ev["candidates_partial"][0]["payload"] = json.dumps(p)
        r = V.verify(ev)
        self.assertEqual(r["origin_block"]["meter_trust"]["attestation"], "A0")

    def test_delivery_above_discharge_never_adds_solar(self):
        L = self._ledger(LEAD + [SUN] * 30 + [DISCHARGE] * 6, 31, 6)
        wa = L["window_attribution"]
        B = P.origin_block(L, P.r6(wa["discharge_kwh"] * 1.04))
        self.assertTrue(B["delivery_matches_ledger"])
        self.assertLessEqual(B["delivered_solar_kwh_min"], wa["solar_min_kwh"])
        self.assertIn("by the site's inverter readings", B["claim"])  # no grade, so not "signed"


if __name__ == "__main__":
    unittest.main()
