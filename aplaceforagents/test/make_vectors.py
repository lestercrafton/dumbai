"""Write test/vectors/*.json from the Python reference (verify/apfa_proofs.py),
for hub/ledger.js to reproduce byte for byte (test/ledger.test.mjs).

    python3 test/make_vectors.py      (from the package root)

Ledger vectors: {"name", "intervals", "profile", "window", "opts", "expected"}
where expected = P.build_ledger(intervals, profile, window, opts).
Other files: signed_candidates.json (intervals_from_signed), settlement.json
(intervals_from_settlement), numbers.json (js_number), times.json (ms / iso).
"""
import copy
import glob
import json
import os
import random
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "verify"))
import apfa_proofs as P  # noqa: E402
import synth  # noqa: E402

OUT = os.path.join(HERE, "vectors")
PROFILE = {"usable_kwh": 10.0, "reserve_pct": 20}
START = "2026-12-04T00:00:00.000Z"

SUN = synth.balanced(3.0, 2.0, 1.0)
NIGHT_GRID = synth.balanced(0.0, 2.0, 0.5)
DISCHARGE = synth.balanced(0.0, -1.0, 0.5)
OVERLAP = synth.balanced(3.0, 2.0, 2.0)
LEAD = [DISCHARGE] * 3


def signed_intervals(steps, window_steps, soc0=21.0, lead=True, **kw):
    """Same path as test_proofs.ledger(): steps -> signed rows -> intervals."""
    steps = (list(LEAD) if lead else []) + list(steps)
    rows = synth.make(steps + list(window_steps), soc0=soc0, **kw)
    ivs, bad = P.intervals_from_signed(rows, synth.PUB)
    assert not bad, bad
    w0 = P.iso(P.ms(kw.get("start", START)) + len(steps) * 300000)
    w1 = P.iso(P.ms(w0) + len(window_steps) * 300000)
    return ivs, {"start": w0, "end": w1}, rows


def vec(name, intervals, profile, window, opts=None):
    expected = P.build_ledger(copy.deepcopy(intervals), profile, window, opts)
    return {"name": name, "intervals": intervals, "profile": profile, "window": window, "opts": opts, "expected": expected}


def review_rows(rows, w):
    """Cases from the independent review: (start_min, end_min, pv, bat, grid, load, soc)."""
    base = P.ms("2026-12-04T00:00:00.000Z")
    ivs = [{"id": i, "t0": P.iso(base + a * 60000), "t1": P.iso(base + z * 60000), "pv_kw": pv, "battery_kw": bat,
            "grid_kw": grid, "load_kw": load, "soc": soc} for i, (a, z, pv, bat, grid, load, soc) in enumerate(rows)]
    return ivs, {"start": P.iso(base + w[0] * 60000), "end": P.iso(base + w[1] * 60000)}


def ledger_vectors():
    V = []
    R0 = {"usable_kwh": 10.0, "reserve_pct": 0}
    for name, rows, w in [
        ("review_hidden_charge_short_hole", [(0, 60, 0, 0, .5, .5, 0), (65, 125, 3, 2, 0, 1, 45), (125, 185, 0, -2, 0, 2, 25)], (125, 185)),
        ("review_soc_rise_no_power", [(0, 60, 0, 0, 3, 3, 0), (60, 120, 0, 0, 3, 3, 30), (120, 180, 0, -3, 0, 3, 0)], (120, 180)),
        ("review_gap_flat_soc", [(0, 60, 3, 2, 0, 1, 20), (600, 660, 0, 0, 0, 0, 20), (660, 720, 0, -2, 0, 2, 0)], (660, 720)),
        ("review_rows_before_soc", [(0, 60, 0, -7, 0, 7, None), (60, 120, 2, 2, 0, 0, 50), (120, 180, 0, -2, 0, 2, 30)], (120, 180)),
        ("review_missing_load", [(0, 60, 3, 2, 0, None, 20), (60, 120, 0, -2, 0, None, 0)], (60, 120)),
        ("review_opening_split", [(0, 60, 0, 1, 1, 0, 10), (60, 120, 0, -1, 0, 1, 0)], (30, 120)),
    ]:
        ivs, ww = review_rows(rows, w)
        V.append(vec(name, ivs, R0, ww))
    ivs, ww = review_rows([(0, 60, 5, 5, 5, 5, 50), (60, 120, 0, -2, 0, 2, 30)], (60, 120))
    ivs[0]["ac_in_kwh"] = -9
    V.append(vec("review_negative_counter", ivs, R0, ww))

    ivs, w, _ = signed_intervals([SUN] * 24, [DISCHARGE] * 6)
    V.append(vec("solar_charge_then_discharge", ivs, PROFILE, w))

    ivs, w, _ = signed_intervals([NIGHT_GRID] * 12, [DISCHARGE] * 6)
    V.append(vec("grid_charge", ivs, PROFILE, w))

    ivs, w, _ = signed_intervals([NIGHT_GRID] * 6 + [SUN] * 24, [DISCHARGE] * 18)
    V.append(vec("fifo_grid_then_solar", ivs, PROFILE, w))

    ivs, w, _ = signed_intervals([OVERLAP] * 12, [DISCHARGE] * 6)
    V.append(vec("overlap_bounded", ivs, PROFILE, w))

    zero = dict(OVERLAP, ac_in_kwh=0.0)
    ivs, w, _ = signed_intervals([zero] * 12, [DISCHARGE] * 6)
    V.append(vec("ac_counter_zero", ivs, PROFILE, w))

    full = dict(OVERLAP, ac_in_kwh=round(1 / 12.0, 6))
    ivs, w, _ = signed_intervals([full] * 12, [DISCHARGE] * 6)
    V.append(vec("ac_counter_full_ac_coupled_unknown", ivs, PROFILE, w))
    V.append(vec("ac_counter_full_no_ac_coupled", ivs, dict(PROFILE, ac_coupled_generation=False), w))
    V.append(vec("ac_counter_full_ac_coupled_true", ivs, dict(PROFILE, ac_coupled_generation=True), w))

    ivs, w, _ = signed_intervals([SUN] * 2, [DISCHARGE] * 6, soc0=60.0)
    V.append(vec("opening_stock", ivs, PROFILE, w))

    ivs, w, _ = signed_intervals([SUN] * 24, [DISCHARGE] * 6)
    miss = copy.deepcopy(ivs)
    for iv in miss:
        iv["pv_kw"] = None
    V.append(vec("missing_pv", miss, PROFILE, w))

    low = copy.deepcopy(ivs)
    for iv in low[3:27]:
        iv["pv_kw"] = 0.5
    V.append(vec("pv_below_charge_meter_conflict", low, PROFILE, w))

    gap = copy.deepcopy(ivs)
    del gap[5:12]
    V.append(vec("gap_with_soc_rise", gap, PROFILE, w))
    V.append(vec("gap_with_soc_rise_float_max_gap", gap, PROFILE, w, {"max_gap_s": 600.5}))

    bal = copy.deepcopy(ivs)
    for iv in bal[::3]:
        iv["load_kw"] = 4.0
    V.append(vec("balance_failures", bal, PROFILE, w))

    w2 = dict(w)
    w2["start"] = P.iso(P.ms(w["start"]) + 150000)
    V.append(vec("window_starts_mid_interval", ivs, PROFILE, w2))

    ivs3, w3, _ = signed_intervals([dict(NIGHT_GRID, ac_charge_enabled=False)] * 3, [DISCHARGE])
    V.append(vec("ac_flag_conflict", ivs3, PROFILE, w3))

    ivs4, w4, _ = signed_intervals([NIGHT_GRID] * 5 + [OVERLAP] * 7 + [SUN] * 13, [DISCHARGE] * 30, soc0=33.0)
    V.append(vec("mixed_long", ivs4, PROFILE, w4))

    # Window cuts a charging interval that carries an AC counter: split_at scales
    # ac_in_kwh by time (unrounded floats reach the evidence rows).
    ac_ch = dict(OVERLAP, ac_in_kwh=0.05)
    ivs5, w5, _ = signed_intervals([ac_ch] * 6, [ac_ch] * 2 + [DISCHARGE] * 6)
    w5 = {"start": P.iso(P.ms(w5["start"]) - 100000), "end": P.iso(P.ms(w5["end"]) - 77777)}
    V.append(vec("split_ac_counter", ivs5, dict(PROFILE, ac_coupled_generation=False), w5))

    # Degenerate window (start == end inside a reading) and overlapping readings.
    ivs6, w6, _ = signed_intervals([SUN] * 4, [DISCHARGE] * 4)
    mid = P.iso(P.ms(w6["start"]) + 450000)
    ov = copy.deepcopy(ivs6)
    ov[6]["t0"] = P.iso(P.ms(ov[6]["t0"]) - 120000)  # overlaps the previous reading
    ov[7]["t1"] = ov[7]["t0"]  # zero-length reading
    V.append(vec("degenerate_window_and_overlaps", ov, PROFILE, {"start": mid, "end": mid}))

    # Tiny and huge numbers: exponent formatting in canon, eps opts, string usable,
    # null ids, extra window keys sorted by code point.
    tiny = []
    t = P.ms(START)
    specs = [
        (0.0, -0.00003, 0.0, 0.00003, None),
        (0.00007, 0.000041, 0.0, 0.000029, None),
        (0.0, 0.0000301, 0.0000301, 0.0, 5.5e-7),
        (None, 0.00009, 0.00009, 0.0, 1.3e-7),
        (0.0, -0.0000251, -0.0000123, 0.0000128, None),
        (2e5, 1e25, 3e25, 1e21, 1e24),
        (0.0, -3e24, -1e24, 2e24, None),
        (0.0, -0.000017, 0.0, 0.000017, None),
    ]
    for i, (pv, bat, grid, load, ac) in enumerate(specs):
        iv = {"id": None if i == 1 else 7000 + i, "payload_sha256": None, "load_payload_sha256": None,
              "t0": P.iso(t), "t1": P.iso(t + 61000), "pv_kw": pv, "battery_kw": bat, "grid_kw": grid,
              "load_kw": load, "soc": 40 + i, "ac_in_kwh": ac, "ac_charge_enabled": None}
        tiny.append(iv)
        t += 61000
    win_t = {"start": P.iso(P.ms(START) + 61000 * 4 + 1), "end": P.iso(t - 1),
             "ﬁx": 1e-7, "\U0001F600": "smile", "zé": [1e21, -0.0, 0.1]}
    V.append(vec("tiny_and_huge_numbers", tiny, {"usable_kwh": "13.5", "reserve_pct": 7.5,
                                                   "ac_coupled_generation": False}, win_t,
                 {"eps_kwh": 1e-9, "balance_rel": 0.3}))

    # Seeded random long run: awkward floats, missing loads, counters, flags, gaps.
    rng = random.Random(20261205)
    steps = []
    for _ in range(160):
        pv = round(max(0.0, rng.gauss(2.0, 2.0)), rng.choice([2, 3, 6]))
        bat = round(rng.uniform(-3.0, 3.0), rng.choice([1, 3, 5]))
        load = round(rng.uniform(0.05, 4.0), 4)
        st = synth.balanced(pv, bat, load)
        if rng.random() < 0.1:
            st["grid"] = round(st["grid"] + rng.uniform(-1, 1), 3)
        if rng.random() < 0.2:
            st["ac_in_kwh"] = round(rng.uniform(0, 0.3), 5)
        if rng.random() < 0.1:
            st["ac_charge_enabled"] = rng.random() < 0.5
        steps.append(st)
    ivs7, w7, _ = signed_intervals(steps[:120], steps[120:], soc0=47.0, lead=False, step_s=257)
    rnd = copy.deepcopy(ivs7)
    for iv in rnd:
        if rng.random() < 0.05:
            iv["load_kw"] = None
    del rnd[40:47]
    w7 = {"start": P.iso(P.ms(w7["start"]) + 1234), "end": w7["end"]}
    V.append(vec("random_long", rnd, {"usable_kwh": 14.3, "reserve_pct": 15}, w7))
    V.append(vec("random_long_tight", rnd, {"usable_kwh": 14.3, "reserve_pct": 15, "ac_coupled_generation": False},
                 w7, {"balance_abs_kw": 0.01, "balance_rel": 0.01, "balance_fail_frac": 0.5, "max_gap_s": 200}))

    # More than 200 grid-charge evidence rows (the output keeps the first 200).
    t = P.ms(START)
    many = []
    for i in range(230):
        dis = i >= 215
        many.append({"id": i, "t0": P.iso(t), "t1": P.iso(t + 60000), "pv_kw": 0.0 if i % 2 else 0.4,
                     "battery_kw": -1.3 if dis else 1.7, "grid_kw": -0.2 if dis else 1.9 - (0.0 if i % 2 else 0.4),
                     "load_kw": 0.2 + (1.1 if dis else 0.0), "soc": 30 + i * 0.25})
        t += 60000
    V.append(vec("evidence_over_200", many, PROFILE, {"start": many[210]["t0"], "end": many[-1]["t1"]}))

    # Unsigned fuzz: full-precision random floats, odd durations, overlaps,
    # counters, flags, gaps, missing readings; windows cut mid-reading.
    for seed in range(6):
        V.append(vec("fuzz_%d" % seed, *fuzz(seed)))

    # Window cuts through AC-counter charge readings: the scaled counter
    # (ac_in_kwh * piece / whole) reaches the evidence rows unrounded.
    rng = random.Random(77)
    for k in range(16):
        t = P.ms(START)
        rows = []
        for i in range(4):
            dur = rng.randint(7001, 900000)
            rows.append({"id": k * 10 + i, "t0": P.iso(t), "t1": P.iso(t + dur), "pv_kw": rng.uniform(5, 8),
                         "battery_kw": rng.uniform(2, 4), "grid_kw": rng.uniform(4, 6), "load_kw": 0.3,
                         "soc": 40, "ac_in_kwh": rng.uniform(0.001, 0.4) * dur / 900000})
            t += dur
        a = P.ms(rows[1]["t0"])
        w = {"start": P.iso(rng.randint(a + 1, P.ms(rows[1]["t1"]) - 1)),
             "end": P.iso(rng.randint(P.ms(rows[2]["t0"]) + 1, P.ms(rows[2]["t1"]) - 1))}
        V.append(vec("split_counter_%d" % k, rows, dict(PROFILE, ac_coupled_generation=False), w))
    return V


def fuzz(seed):
    rng = random.Random(1000 + seed)
    t = P.ms(START) + rng.randint(0, 999)
    soc = rng.uniform(5, 95)
    ivs = []
    for i in range(rng.randint(150, 320)):
        dur = rng.choice([300000, 60000, rng.randint(1000, 400000)])
        if rng.random() < 0.03:
            t += rng.randint(900001, 3000000)  # gap
        t0 = t - (rng.randint(1, 30000) if rng.random() < 0.05 else 0)  # overlap
        bat = rng.uniform(-5, 5) * (10 ** rng.randint(-6, 0) if rng.random() < 0.1 else 1)
        pv = max(0.0, rng.uniform(-0.5, 6))
        load = rng.uniform(0.0, 5)
        grid = load + bat - pv + (rng.gauss(0, 0.5) if rng.random() < 0.15 else 0.0)
        soc = min(100.0, max(0.0, soc + bat * dur / 3600e3 / 13.5 * 100 + rng.gauss(0, 0.3)))
        iv = {"id": "r%d" % i, "payload_sha256": "%064x" % rng.getrandbits(256),
              "load_payload_sha256": None if rng.random() < 0.1 else "%064x" % rng.getrandbits(256),
              "t0": P.iso(t0), "t1": P.iso(t + dur), "pv_kw": pv, "battery_kw": bat, "grid_kw": grid,
              "load_kw": load, "soc": round(soc) if rng.random() < 0.7 else soc}
        if rng.random() < 0.04:
            iv["pv_kw"] = None
        if rng.random() < 0.04:
            iv["load_kw"] = None
        if rng.random() < 0.03:
            iv["soc"] = None
        if rng.random() < 0.3:
            iv["ac_in_kwh"] = rng.choice([0.0, max(0.0, grid) * dur / 3600e3 * rng.uniform(0.3, 1.2),
                                          rng.uniform(-0.01, 0.4)])
        if rng.random() < 0.15:
            iv["ac_charge_enabled"] = rng.random() < 0.5
        ivs.append(iv)
        t += dur
    if ivs[0]["soc"] is None:
        ivs[0]["soc"] = 50
    a, z = P.ms(ivs[0]["t0"]), P.ms(ivs[-1]["t1"])
    w0 = rng.randint(a + (z - a) // 2, a + 3 * (z - a) // 4)
    w1 = rng.randint(w0, z + 100000)
    profile = {"usable_kwh": rng.choice([13.5, 10.0, 9.6, 27.0]), "reserve_pct": rng.choice([0, 10, 20, 12.5])}
    if seed % 3:
        profile["ac_coupled_generation"] = seed % 3 == 2
    opts = None if seed % 2 else {"balance_fail_frac": 0.9, "eps_kwh": rng.choice([2e-6, 1e-6, 0.0])}
    return ivs, profile, {"start": P.iso(w0), "end": P.iso(w1)}, opts


def signed_vector():
    rows = synth.make([SUN] * 3 + [NIGHT_GRID] * 2 + [DISCHARGE] * 3)
    rows = copy.deepcopy(rows)
    # tampered signature (payload and its sha256 consistent, signature not)
    rows[2]["payload"] = rows[2]["payload"].replace('"value":3.0', '"value":9.0')
    rows[2]["payload_sha256"] = P.sha256_hex(rows[2]["payload"])
    # tampered payload with stale sha256
    rows[7]["payload"] = rows[7]["payload"].replace('"value":0.5', '"value":0.75')
    rows = rows[::-1]  # out of order: the adapter sorts power rows by time
    ivs, bad = P.intervals_from_signed(rows, synth.PUB)
    assert len(bad) == 2, bad
    window = {"start": ivs[0]["t0"], "end": ivs[-1]["t1"]}
    unsigned = synth.make([SUN] * 2, sign=False)
    ivs_u, bad_u = P.intervals_from_signed(unsigned, synth.PUB, False)
    ivs_v, bad_v = P.intervals_from_signed(unsigned, synth.PUB, True)
    return {"name": "signed_candidates", "pub": synth.PUB, "candidates": rows,
            "expected_intervals": ivs, "expected_bad": [list(b) for b in bad],
            "window": window, "profile": PROFILE,
            "expected_ledger": P.build_ledger(ivs, PROFILE, window),
            "unsigned_candidates": unsigned,
            "unsigned_expected_noverify": [ivs_u, [list(b) for b in bad_u]],
            "unsigned_expected_verify": [ivs_v, [list(b) for b in bad_v]]}


def settlement_vector():
    steps = LEAD + [NIGHT_GRID] * 4 + [SUN] * 30 + [DISCHARGE] * 6
    rows = synth.make(steps, soc0=21.0)
    w0 = P.iso(P.ms(START) + 37 * 300000 + 90000)
    w1 = P.iso(P.ms(w0) + 6 * 300000 - 200000)
    ev = synth.make_evidence(rows, w0, w1)
    readings = ev["settlement"]["readings"]
    ivs = P.intervals_from_settlement(readings)
    prof = {"usable_kwh": 10.0, "reserve_pct": 20}
    window = {"start": w0, "end": w1}
    return {"name": "settlement", "readings": readings, "expected_intervals": ivs,
            "profile": prof, "window": window, "expected_ledger": P.build_ledger(ivs, prof, window)}


def numbers_vector():
    rng = random.Random(7)
    xs = [0, 1, -1, 100, 1e21, 1e-6, 1e-7, 1.5e-10, 0.1, 0.000123, 5.90898, 123456789012345680000.0,
          1e20, 9.999999999999999e20, 1.0000000000000001e21, 5e-324, 1.7976931348623157e308, 2 ** 53, 2 ** 53 + 1,
          2 ** 70, -2.5e-7, 0.000001234, 1 / 3.0, 2 / 3.0, 1 / 12.0, 4.35, 0.3, 1e-5, 1.2e-6, 123e-20]
    for _ in range(400):
        bits = rng.getrandbits(64)
        x = struct.unpack("<d", struct.pack("<Q", bits))[0]
        if x != x or x in (float("inf"), float("-inf")):
            continue
        xs.append(x)
    for _ in range(300):
        xs.append(rng.uniform(-1, 1) * 10 ** rng.randint(-12, 25))
    for _ in range(200):
        xs.append(P.r6(rng.uniform(0, 50)))
    return {"name": "numbers", "cases": [[x, P.js_number(x)] for x in xs]}


def times_vector():
    strs = ["2026-12-04T00:00:00.000Z", "2026-12-04T00:00:00Z", "2026-12-04T00:05:00.123Z",
            "2026-12-04T00:05:00.1234Z", "2026-12-04T00:05:00.0005Z", "2026-12-04T00:05:00.0015Z",
            "2026-12-04T00:05:00.999999Z", "2026-12-04T01:02:03+05:30", "2026-12-04T01:02:03.5-08:00",
            "2026-12-04 01:02:03.250+00:00", "2024-02-29T23:59:59.999Z", "1969-12-31T23:59:59.999Z",
            "1970-01-01T00:00:00.0004999Z", "2026-12-04T10:20Z", "2026-12-04T10:20:30.123456789Z"]
    cases = []
    for s in strs:
        m = P.ms(s)
        cases.append([s, m, P.iso(m)])
    return {"name": "times", "cases": cases}


TRUSTS = [
    None,
    {"attestation": "A1", "attestation_note": "owner software or cloud", "independent_checks_passed": [], "failed": []},
    {"attestation": "A2", "independent_checks_passed": ["utility_meter"], "failed": []},
    {"attestation": "A3", "independent_checks_passed": ["utility_meter", "pv_vs_irradiance"], "failed": ["night_pv"]},
    {"attestation": "A0", "attestation_note": "", "independent_checks_passed": None, "failed": ["signatures"]},
    {"attestation": "A1", "failed": ["signatures", "hash_chain"]},
]

BAD_TRUSTS = [{}, [], "A3", ["A3"], {"attestation": "A9"}, {"attestation": "A1", "failed": 5},
              {"attestation": "A1", "independent_checks_passed": "ab"}, {"attestation": "A1", "attestation_note": []},
              {"attestation": None}, {"attestation": "A1", "failed": [None]}]


def origin_vector(ledgers):
    """Certificate origin blocks over every ledger vector, several deliveries and trust grades."""
    cases = []
    for i, (name, led) in enumerate(ledgers):
        disch = led["window_attribution"]["discharge_kwh"]
        for j, dk in enumerate((disch, P.r6(disch * 0.97), P.r6(disch * 1.04), P.r6(disch + 0.009), 0, 0.005, 1.2345678, 3)):
            if dk > 1e9:
                continue
            trust = TRUSTS[(i + j) % len(TRUSTS)]
            cases.append({"ledger_name": name, "delivered_kwh": dk, "trust": trust,
                          "expected": P.origin_block(led, dk, trust)})
    for bt in BAD_TRUSTS:
        try:
            P.check_trust(bt)
        except ValueError:
            continue
        raise AssertionError("bad trust accepted: %r" % (bt,))
    # A ledger whose shares round up: solar 2, grid 1 of 3 kWh.
    syn = copy.deepcopy(ledgers[0][1])
    syn["origin_level"] = "measured"
    syn["origin_reasons"] = []
    syn["window_attribution"].update(discharge_kwh=3.0, solar_min_kwh=2.0, grid_max_kwh=1.0, unknown_kwh=0.0,
                                     from_ambiguous_lots_kwh=0.0, to_load_kwh=3.0, exported_kwh=0.0, from_floor_kwh=0.0)
    syn["window_solar_kwh_shown"] = 2.0
    syn["window_solar_share_min"] = P.r6(2.0 / 3.0)
    synthetic = [("measured_two_thirds", syn)]
    b2 = copy.deepcopy(syn)
    b2["origin_level"] = "bounded"
    b2["window_attribution"].update(solar_min_kwh=0.0, grid_max_kwh=3.0, from_ambiguous_lots_kwh=3.0)
    b2["window_solar_kwh_shown"] = 0.0
    b2["window_solar_share_min"] = 0.0
    synthetic.append(("bounded_no_solar", b2))
    for name, led in synthetic:
        for dk in (3, 2.9, 3000):
            cases.append({"ledger": led, "ledger_name": name, "delivered_kwh": dk, "trust": TRUSTS[1],
                          "expected": P.origin_block(led, dk, TRUSTS[1])})
    return {"name": "origin_blocks", "cases": cases, "bad_trusts": BAD_TRUSTS}


def main():
    os.makedirs(OUT, exist_ok=True)
    for f in glob.glob(os.path.join(OUT, "*.json")):
        os.remove(f)
    n = 0
    ledgers = []
    for v in ledger_vectors():
        ledgers.append(("ledger_%s.json" % v["name"], v["expected"]))
        with open(os.path.join(OUT, "ledger_%s.json" % v["name"]), "w") as fh:
            json.dump(v, fh, indent=1)
        n += 1
    for v in (signed_vector(), settlement_vector(), numbers_vector(), times_vector(), origin_vector(ledgers)):
        with open(os.path.join(OUT, "%s.json" % v["name"]), "w") as fh:
            json.dump(v, fh, indent=1)
        n += 1
    print("wrote %d vectors to %s" % (n, OUT))


if __name__ == "__main__":
    main()
