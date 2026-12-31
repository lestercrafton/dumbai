"""apfa_proofs: independent recompute of aplaceforagents.com energy proofs.

Standard library only (Python 3.8+). This file is the reference for the
charge-source ledger spec in ../SPEC.md; hub/ledger.js is a second,
separately written implementation that must give byte-identical output
for the same input (see test/vectors).

Sign conventions (same as the hub and the plant kit):
  pv_kw       >= 0   PV power (the hub's power_kw payload "value")
  battery_kw  + charging, - discharging
  grid_kw     + importing, - exporting
  load_kw     >= 0   house load
All energies are kWh, rounded with r6 (half up to 1e-6) at every step, the
same rounding the hub's recipe uses, so two honest implementations agree to
the last digit.
"""
import hashlib
import json
import math
from datetime import datetime

LEDGER_VERSION = "apfa-charge-source-ledger-2"

# ---------------------------------------------------------------------------
# Canonical JSON (matches JavaScript JSON.stringify number formatting, so a
# Worker and this script hash the same bytes). Object keys sorted, null
# fields dropped, no spaces.
# ---------------------------------------------------------------------------


def js_number(x):
    """Format a number exactly as JavaScript's Number.prototype.toString."""
    if isinstance(x, bool):
        raise TypeError("bool is not a number")
    if isinstance(x, int):
        x = float(x) if abs(x) >= 2 ** 53 else x
        if isinstance(x, int):
            return str(x)
    if x != x or x in (float("inf"), float("-inf")):
        return "null"  # JSON.stringify turns NaN/Infinity into null
    if x == 0:
        return "0"
    if x < 0:
        return "-" + js_number(-x)
    r = repr(x)  # shortest round-trip digits, like ECMAScript
    if "e" in r or "E" in r:
        mant, exp = r.lower().split("e")
        exp = int(exp)
    else:
        mant, exp = r, 0
    if "." in mant:
        ip, fp = mant.split(".")
    else:
        ip, fp = mant, ""
    digits = (ip + fp).lstrip("0")
    # position of decimal point relative to start of digits
    lead_zeros = len(ip + fp) - len((ip + fp).lstrip("0"))
    n = len(ip) - lead_zeros + exp  # ECMAScript "n"
    digits = digits.rstrip("0") or "0"
    k = len(digits)
    if k <= n <= 21:
        return digits + "0" * (n - k)
    if 0 < n <= 21:
        return digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return "0." + "0" * (-n) + digits
    e = n - 1
    sign = "+" if e >= 0 else "-"
    if k == 1:
        return digits + "e" + sign + str(abs(e))
    return digits[0] + "." + digits[1:] + "e" + sign + str(abs(e))


def canon(v):
    if isinstance(v, list):
        return "[" + ",".join(canon(x) for x in v) + "]"
    if isinstance(v, dict):
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + canon(v[k]) for k in sorted(v) if v[k] is not None) + "}"
    if isinstance(v, bool) or v is None or isinstance(v, str):
        return json.dumps(v, ensure_ascii=False)
    if isinstance(v, (int, float)):
        return js_number(v)
    raise TypeError("cannot canon %r" % type(v))


def sha256_hex(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def H(v):
    return sha256_hex(canon(v))


def r6(x):
    v = math.floor(x * 1e6 + 0.5) / 1e6
    return 0.0 if v == 0 else v


def ms(t):
    return round(datetime.fromisoformat(t.replace("Z", "+00:00")).timestamp() * 1000)


# ---------------------------------------------------------------------------
# Ed25519 verification, RFC 8032 section 5.1.7, written for this file.
# ---------------------------------------------------------------------------
_P = 2 ** 255 - 19
_Q = 2 ** 252 + 27742317777372353535851937790883648493
_D = (-121665 * pow(121666, _P - 2, _P)) % _P
_I = pow(2, (_P - 1) // 4, _P)


def _xrecover(y, sign):
    if y >= _P:
        return None
    xx = (y * y - 1) * pow(_D * y * y + 1, _P - 2, _P) % _P
    x = pow(xx, (_P + 3) // 8, _P)
    if (x * x - xx) % _P:
        x = x * _I % _P
    if (x * x - xx) % _P:
        return None
    if x == 0 and sign:
        return None
    if x & 1 != sign:
        x = _P - x
    return x


def _add(a, b):
    x1, y1, z1, t1 = a
    x2, y2, z2, t2 = b
    A = (y1 - x1) * (y2 - x2) % _P
    B = (y1 + x1) * (y2 + x2) % _P
    C = 2 * t1 * t2 * _D % _P
    Dd = 2 * z1 * z2 % _P
    E, F, G, Hh = B - A, Dd - C, Dd + C, B + A
    return (E * F % _P, G * Hh % _P, F * G % _P, E * Hh % _P)


def _mul(s, p):
    q = (0, 1, 1, 0)
    while s:
        if s & 1:
            q = _add(q, p)
        p = _add(p, p)
        s >>= 1
    return q


def _decode_point(b):
    y = int.from_bytes(b, "little")
    sign = y >> 255
    y &= (1 << 255) - 1
    x = _xrecover(y, sign)
    if x is None:
        return None
    return (x, y, 1, x * y % _P)


_GY = 4 * pow(5, _P - 2, _P) % _P
_G = (_xrecover(_GY, 0), _GY, 1, _xrecover(_GY, 0) * _GY % _P)


def _eq(a, b):
    return (a[0] * b[2] - b[0] * a[2]) % _P == 0 and (a[1] * b[2] - b[1] * a[2]) % _P == 0


def ed25519_verify(pub_hex, msg_bytes, sig_hex):
    try:
        pub, sig = bytes.fromhex(pub_hex), bytes.fromhex(sig_hex)
    except ValueError:
        return False
    if len(pub) != 32 or len(sig) != 64:
        return False
    A = _decode_point(pub)
    R = _decode_point(sig[:32])
    if A is None or R is None:
        return False
    s = int.from_bytes(sig[32:], "little")
    if s >= _Q:
        return False
    k = int.from_bytes(hashlib.sha512(sig[:32] + pub + msg_bytes).digest(), "little") % _Q
    return _eq(_mul(s, _G), _add(R, _mul(k, A)))


# ---------------------------------------------------------------------------
# Charge-source ledger (SPEC.md). Input: a list of intervals in time order:
#   {id, t0, t1, pv_kw, battery_kw, grid_kw, load_kw, soc,
#    ac_in_kwh (optional: metered AC-side energy into the battery this
#    interval, e.g. an inverter rectifier/AC-charge counter delta),
#    ac_charge_enabled (optional bool, read from the device)}
# ---------------------------------------------------------------------------
DEFAULTS = {
    "eps_kwh": 0.000002,        # below this an energy is zero (2 x rounding step)
    "max_gap_s": 300,           # a hole longer than this is a gap; any gap before the window's end caps the level
    "hole_tol_s": 5,            # a hole shorter than this is clock jitter, not a hole
    "soc_tol_points": 1.5,      # SoC may differ from integrated battery power by this many points (whole-point SoC)
    "balance_abs_kw": 0.15,     # balance tolerance: abs part (kW, times hours)
    "balance_rel": 0.08,        # balance tolerance: share of energy flowing in
    "balance_fail_frac": 0.02,  # more failing intervals than this: readings not self-consistent
}


def _num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and x == x


def interval_flows(iv, h):
    bk, gk = iv["battery_kw"], iv["grid_kw"]
    pv = max(0.0, iv.get("pv_kw") or 0.0) if _num(iv.get("pv_kw")) else None
    load = iv.get("load_kw") if _num(iv.get("load_kw")) else None
    f = {
        "C": r6(max(0.0, bk) * h), "D": r6(max(0.0, -bk) * h),
        "I": r6(max(0.0, gk) * h), "X": r6(max(0.0, -gk) * h),
        "P": None if pv is None else r6(pv * h),
        "L": None if load is None else r6(load * h),
    }
    return f


def split_at(intervals, cuts_ms):
    """Split intervals at the given instants (power is constant inside an
    interval, so a piece keeps the same kW). Pieces keep the reading id."""
    out = []
    for iv in intervals:
        a, z = ms(iv["t0"]), ms(iv["t1"])
        pts = [a] + sorted(c for c in cuts_ms if a < c < z) + [z]
        for p0, p1 in zip(pts, pts[1:]):
            piece = dict(iv)
            piece["t0"], piece["t1"] = iso(p0), iso(p1)
            piece["_ends_reading"] = p1 == z  # SoC belongs to the reading's end only
            if _num(iv.get("ac_in_kwh")) and z > a:
                piece["ac_in_kwh"] = iv["ac_in_kwh"] * (p1 - p0) / (z - a)
            out.append(piece)
    return out


def iso(m):
    from datetime import timezone
    return datetime.fromtimestamp(m / 1000.0, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _n(k, one, many):
    return "%d %s" % (k, one if k == 1 else many)


def build_ledger(intervals, profile, window, opts=None):
    """profile: {usable_kwh, reserve_pct}; window: {start, end} ISO strings.
    Returns the ledger dict (deterministic; digest over canon form)."""
    o = dict(DEFAULTS)
    o.update(opts or {})
    eps = o["eps_kwh"]
    usable = float(profile["usable_kwh"])
    reserve_kwh = r6(usable * float(profile["reserve_pct"]) / 100.0)
    W0, W1 = ms(window["start"]), ms(window["end"])
    if not intervals:
        raise ValueError("no intervals")

    digest_rows = [[iv.get("id"), iv.get("payload_sha256"), iv.get("load_payload_sha256")] for iv in intervals]
    # The ledger starts at the first reading that has a SoC; earlier rows are
    # dropped (their flows can't be tied to a stock). SoC is reported at the end
    # of a reading, so that reading's own battery energy (whole reading, before
    # any split at the window edge) is backed out to get the opening stock.
    k0 = next((i for i, x in enumerate(intervals) if _num(x.get("soc"))), None)
    if k0 is None:
        raise ValueError("no SoC reading")
    dropped = k0
    intervals = intervals[k0:]
    f0 = interval_flows(intervals[0], (ms(intervals[0]["t1"]) - ms(intervals[0]["t0"])) / 3600e3)
    opening_soc = intervals[0]["soc"]
    opening_kwh = r6(max(0.0, usable * float(opening_soc) / 100.0 - f0["C"] + f0["D"]))
    intervals = split_at(intervals, [W0, W1])
    first = intervals[0]
    soc_tol_kwh = r6(usable * o["soc_tol_points"] / 100.0)
    floor_kwh = min(reserve_kwh, opening_kwh)
    # FIFO lots of the cycling energy above the floor. origin: unknown|solar|grid|mixed
    lots = []
    above = r6(opening_kwh - floor_kwh)
    if above > eps:
        lots.append({"in_at": first["t0"], "origin": "unknown", "kwh": above, "solar_min": 0.0, "grid_max": 0.0, "unknown": above, "exact": True})
    floor_unknown = floor_kwh  # floor energy has unknown origin unless drained and refilled

    counts = {"intervals": 0, "charge_intervals": 0, "charge_determined": 0, "charge_ambiguous": 0,
              "gaps": 0, "gaps_before_window_end": 0, "holes": 0, "hole_s": 0, "balance_fail": 0, "missing_pv_or_load": 0,
              "ac_flag_conflict": 0, "meter_conflict": 0, "soc_unexplained_rise": 0, "soc_unexplained_rise_before_window_end": 0,
              "soc_unexplained_drop": 0, "dropped_before_first_soc": dropped}
    totals = {"charge_kwh": 0.0, "charge_solar_min_kwh": 0.0, "charge_grid_max_kwh": 0.0,
              "charge_grid_min_kwh": 0.0, "charge_unknown_kwh": 0.0, "gap_soc_rise_kwh": 0.0,
              "soc_unexplained_rise_kwh": 0.0, "soc_unexplained_drop_kwh": 0.0}
    win = {"discharge_kwh": 0.0, "to_load_kwh": 0.0, "exported_kwh": 0.0, "unplaced_kwh": 0.0,
           "solar_min_kwh": 0.0, "grid_max_kwh": 0.0, "unknown_kwh": 0.0, "from_floor_kwh": 0.0,
           "grid_import_kwh": 0.0, "direct_pv_to_load_kwh": 0.0, "from_ambiguous_lots_kwh": 0.0}
    prov = []  # per window interval attribution
    evidence = []  # per charge interval with grid share proof
    prev_t1 = None
    prev_soc = None

    def draw(amount, sink):
        nonlocal floor_unknown
        need = amount
        while need > eps and lots:
            lot = lots[0]
            take = min(need, lot["kwh"])
            share = take / lot["kwh"] if lot["kwh"] > 0 else 0.0
            if not lot["exact"]:
                sink["ambiguous_kwh"] = r6(sink.get("ambiguous_kwh", 0.0) + take)
            if take >= lot["kwh"]:  # whole lot: take its parts exactly
                s, g, u = lot["solar_min"], lot["grid_max"], lot["unknown"]
            else:
                g = min(r6(lot["grid_max"] * share), take)
                s = min(r6(lot["solar_min"] * share), r6(take - g))
                u = r6(max(0.0, take - s - g))
                s = r6(take - g - u)  # parts sum to take exactly
            sink["solar_min_kwh"] = r6(sink["solar_min_kwh"] + s)
            sink["grid_max_kwh"] = r6(sink["grid_max_kwh"] + g)
            sink["unknown_kwh"] = r6(sink["unknown_kwh"] + u)
            lot["kwh"] = r6(lot["kwh"] - take)
            lot["solar_min"] = r6(lot["solar_min"] - s)
            lot["grid_max"] = r6(lot["grid_max"] - g)
            lot["unknown"] = r6(lot["unknown"] - u)
            need = r6(need - take)
            if lot["kwh"] <= eps:
                lots.pop(0)
        if need > eps:  # below the floor: unknown origin
            floor_unknown = r6(max(0.0, floor_unknown - need))
            sink["unknown_kwh"] = r6(sink["unknown_kwh"] + need)
            sink["from_floor_kwh"] = r6(sink.get("from_floor_kwh", 0.0) + need)

    for iv in intervals:
        t0, t1 = ms(iv["t0"]), ms(iv["t1"])
        if prev_t1 is not None and t0 > prev_t1 + o["hole_tol_s"] * 1000:
            counts["holes"] += 1
            counts["hole_s"] = r6(counts["hole_s"] + (t0 - prev_t1) / 1000.0)
        if prev_t1 is not None and t0 > prev_t1 + o["max_gap_s"] * 1000:
            counts["gaps"] += 1
            if t0 <= W1:
                counts["gaps_before_window_end"] += 1
            # SoC rise across a hole has unknown origin: book it conservatively
            # SoC is at the end of a reading: back this reading's own battery
            # energy out, so it is not booked twice (once here, once below).
            fi = interval_flows(iv, (t1 - t0) / 3600e3) if _num(iv.get("soc")) else None
            rise = r6(usable * (iv["soc"] - prev_soc) / 100.0 - fi["C"] + fi["D"]) if fi and prev_soc is not None else 0.0
            if rise > eps:
                totals["gap_soc_rise_kwh"] = r6(totals["gap_soc_rise_kwh"] + rise)
                lots.append({"in_at": iv["t0"], "origin": "unknown", "kwh": rise, "solar_min": 0.0, "grid_max": 0.0, "unknown": rise, "exact": True})
        if prev_t1 is not None and t0 < prev_t1:
            t0 = prev_t1  # never count time twice
        if t1 <= t0:
            continue
        h = (t1 - t0) / 3600e3
        counts["intervals"] += 1
        f = interval_flows(iv, h)
        P, L = f["P"], f["L"]
        if P is None or L is None:
            counts["missing_pv_or_load"] += 1
            counts["balance_fail"] += 1  # a balance that can't be checked doesn't pass
        else:
            inflow = r6(P + f["I"] + f["D"])
            resid = r6(inflow - L - f["C"] - f["X"])
            tol = max(o["balance_abs_kw"] * h, o["balance_rel"] * inflow)
            if abs(resid) > tol:
                counts["balance_fail"] += 1
        if f["C"] > eps:
            counts["charge_intervals"] += 1
            C = f["C"]
            upper = min(C, f["I"])
            basis = "grid import (inverter CT)"
            ac = iv.get("ac_in_kwh")
            lower = r6(max(0.0, C - P)) if P is not None else 0.0
            if _num(ac) and ac < 0:
                counts["meter_conflict"] += 1  # a negative counter delta is a reset or a fault, not "no grid"
                ac = None
            if _num(ac):
                basis = "AC-to-battery counter"
                upper = min(upper, ac)
                # With no AC-coupled generation on site (declared in the profile),
                # everything the rectifier put into the battery came from the grid,
                # so the counter fixes the grid share, not just bounds it.
                if profile.get("ac_coupled_generation") is False and ac <= f["I"] + eps:
                    lower = r6(max(lower, min(C, ac)))
            upper = r6(upper)
            if lower > upper + eps:
                counts["meter_conflict"] += 1  # PV too small for the non-grid part: readings disagree
            lower = min(lower, upper)
            if iv.get("ac_charge_enabled") is False and lower > eps:
                counts["ac_flag_conflict"] += 1
            determined = (upper - lower) <= eps
            if determined:
                counts["charge_determined"] += 1
            else:
                counts["charge_ambiguous"] += 1
            if P is None:
                basis = "no PV reading: grid share bounded by import only"
            # Solar is only counted where a PV reading shows enough PV. With no
            # PV reading, or less PV than the non-grid part, the rest of the
            # charge is "not grid by the CT, but not shown to be solar": unknown.
            not_grid = r6(C - upper)
            solar_min = r6(min(not_grid, P)) if P is not None else 0.0
            lot_unknown = r6(not_grid - solar_min)
            totals["charge_kwh"] = r6(totals["charge_kwh"] + C)
            totals["charge_solar_min_kwh"] = r6(totals["charge_solar_min_kwh"] + solar_min)
            totals["charge_grid_max_kwh"] = r6(totals["charge_grid_max_kwh"] + upper)
            totals["charge_grid_min_kwh"] = r6(totals["charge_grid_min_kwh"] + lower)
            totals["charge_unknown_kwh"] = r6(totals["charge_unknown_kwh"] + lot_unknown)
            if lot_unknown > eps:
                origin = "unknown" if solar_min <= eps and upper <= eps else "mixed"
            else:
                origin = "solar" if upper <= eps else ("grid" if solar_min <= eps else "mixed")
            lots.append({"in_at": iv["t0"], "origin": origin, "kwh": C, "solar_min": solar_min, "grid_max": upper, "unknown": lot_unknown, "exact": determined})
            if upper > eps or P is None:
                evidence.append({"id": iv.get("id"), "t0": iv["t0"], "charge_kwh": C, "grid_to_battery_kwh_min": lower,
                                 "grid_to_battery_kwh_max": upper, "basis": basis, "determined": determined})
        in_win = t0 < W1 and t1 > W0
        if f["D"] > eps:
            if in_win:
                sink = {"solar_min_kwh": 0.0, "grid_max_kwh": 0.0, "unknown_kwh": 0.0, "from_floor_kwh": 0.0, "ambiguous_kwh": 0.0}
                draw(f["D"], sink)
                to_load = r6(min(f["D"], L)) if L is not None else 0.0
                exp = r6(min(r6(f["D"] - to_load), f["X"]))
                unplaced = r6(f["D"] - to_load - exp)
                for k in ("solar_min_kwh", "grid_max_kwh", "unknown_kwh", "from_floor_kwh"):
                    win[k] = r6(win[k] + sink[k])
                win["from_ambiguous_lots_kwh"] = r6(win["from_ambiguous_lots_kwh"] + sink["ambiguous_kwh"])
                win["discharge_kwh"] = r6(win["discharge_kwh"] + f["D"])
                win["to_load_kwh"] = r6(win["to_load_kwh"] + to_load)
                win["exported_kwh"] = r6(win["exported_kwh"] + exp)
                win["unplaced_kwh"] = r6(win["unplaced_kwh"] + unplaced)
                prov.append({"id": iv.get("id"), "discharge_kwh": f["D"], "solar_min_kwh": sink["solar_min_kwh"],
                             "grid_max_kwh": sink["grid_max_kwh"], "unknown_kwh": sink["unknown_kwh"]})
            else:
                draw(f["D"], {"solar_min_kwh": 0.0, "grid_max_kwh": 0.0, "unknown_kwh": 0.0, "from_floor_kwh": 0.0})
        if in_win:
            win["grid_import_kwh"] = r6(win["grid_import_kwh"] + f["I"])
            if P is not None and L is not None:
                win["direct_pv_to_load_kwh"] = r6(win["direct_pv_to_load_kwh"] + min(P, L))
        # Reconcile with SoC: a rise the battery meter doesn't explain is energy
        # of unknown origin (a hidden charge); a drop beyond it is booked as loss.
        if _num(iv.get("soc")) and iv.get("_ends_reading", True):
            stock = r6(sum(x["kwh"] for x in lots) + floor_unknown)
            soc_kwh = r6(usable * float(iv["soc"]) / 100.0)
            if soc_kwh - stock > soc_tol_kwh:
                ex = r6(soc_kwh - stock)
                counts["soc_unexplained_rise"] += 1
                if t1 <= W1:
                    counts["soc_unexplained_rise_before_window_end"] += 1
                totals["soc_unexplained_rise_kwh"] = r6(totals["soc_unexplained_rise_kwh"] + ex)
                lots.append({"in_at": iv["t1"], "origin": "unknown", "kwh": ex, "solar_min": 0.0, "grid_max": 0.0, "unknown": ex, "exact": True})
            elif stock - soc_kwh > soc_tol_kwh:
                dr = r6(stock - soc_kwh)
                counts["soc_unexplained_drop"] += 1
                totals["soc_unexplained_drop_kwh"] = r6(totals["soc_unexplained_drop_kwh"] + dr)
                draw(dr, {"solar_min_kwh": 0.0, "grid_max_kwh": 0.0, "unknown_kwh": 0.0, "from_floor_kwh": 0.0})
        prev_t1 = t1
        prev_soc = iv.get("soc") if _num(iv.get("soc")) else prev_soc

    # Origin level (SPEC.md section 3)
    reasons = []
    n = max(1, counts["intervals"])
    balance_bad = counts["balance_fail"] / n > o["balance_fail_frac"]
    if counts["missing_pv_or_load"]:
        reasons.append("%s a PV or load reading" % _n(counts["missing_pv_or_load"], "interval lacks", "intervals lack"))
    if counts["dropped_before_first_soc"]:
        reasons.append("%s before the first SoC reading left out" % _n(counts["dropped_before_first_soc"], "reading was", "readings were"))
    if counts["gaps_before_window_end"]:
        reasons.append("%s longer than %s s before the window ended: energy could have moved unseen" % (_n(counts["gaps_before_window_end"], "gap", "gaps"), js_number(o["max_gap_s"])))
    if counts["soc_unexplained_rise_before_window_end"]:
        reasons.append("SoC rose more than battery power explains %s before the window ended (%s kWh booked as unknown)" % (
            _n(counts["soc_unexplained_rise_before_window_end"], "time", "times"), js_number(totals["soc_unexplained_rise_kwh"])))
    if win["unknown_kwh"] > eps:
        reasons.append("%s kWh of the window came from energy of unknown origin (opening stock, gaps or the floor)" % js_number(win["unknown_kwh"]))
    if balance_bad:
        reasons.append("%d of %s the energy balance or lack the readings to check it" % (counts["balance_fail"], _n(counts["intervals"], "interval fails", "intervals fail")))
    if win["from_ambiguous_lots_kwh"] > eps:
        reasons.append("%s kWh of the window came from charge intervals where grid import, charge and PV overlapped, so the grid share is only bounded" % js_number(win["from_ambiguous_lots_kwh"]))
    if win["discharge_kwh"] <= eps:
        level = "none"
    elif (win["unknown_kwh"] > eps or balance_bad or counts["gaps_before_window_end"]
          or counts["soc_unexplained_rise_before_window_end"]):
        level = "inferred"
    elif win["from_ambiguous_lots_kwh"] > eps:
        level = "bounded"
    else:
        level = "measured"

    result = {
        "ledger_version": LEDGER_VERSION,
        "method": "fifo above floor; grid-to-battery per interval bounded by meters: max = min(charge, grid import, AC-to-battery counter), min = max(0, charge - PV); solar counted at its minimum and never above the PV reading; charge that is neither shown grid nor covered by PV is unknown; SoC reconciled with battery power at every reading",
        "window": window,
        "profile": {"usable_kwh": usable, "reserve_pct": profile["reserve_pct"], "reserve_kwh": reserve_kwh,
                    "ac_coupled_generation": profile.get("ac_coupled_generation")},
        "opening": {"t": first["t0"], "soc": opening_soc, "kwh": opening_kwh, "origin": "unknown"},
        "counts": counts,
        "charge_totals": totals,
        "window_attribution": win,
        # Only a measured or bounded window has a solar figure anyone can rely on;
        # solar_min_kwh in window_attribution is the FIFO split under the readings as given.
        "window_solar_kwh_shown": win["solar_min_kwh"] if level in ("measured", "bounded") else 0.0,
        "window_solar_share_min": r6(win["solar_min_kwh"] / win["discharge_kwh"]) if win["discharge_kwh"] > eps and level in ("measured", "bounded") else 0.0,
        "origin_level": level,
        "origin_reasons": reasons,
        "grid_charge_evidence": evidence[:200],
        "grid_charge_evidence_count": len(evidence),
        "window_intervals": prov,
        "readings_digest": H(digest_rows),
        "readings_digest_rule": "sha256(canon([[id, payload_sha256, load_payload_sha256], ...])) over every input interval in order",
    }
    result["ledger_digest"] = H(result)
    return result


def intervals_from_settlement(readings):
    """Hub settlement.readings (v3) -> ledger intervals. pv_kw is not stored in
    the settlement rows, so it is derived from the balance only when asked."""
    out = []
    for x in readings:
        out.append({"id": x["reading_id"], "payload_sha256": x.get("payload_sha256"), "load_payload_sha256": x.get("load_payload_sha256"),
                    "t0": x["covered_from"], "t1": x["covered_to"], "battery_kw": x["battery_kw"], "grid_kw": x["grid_kw"],
                    "load_kw": x.get("load_kw"), "soc": x.get("battery_soc"),
                    "pv_kw": None})
    return out


def intervals_from_signed(candidates, pub_hex, verify_sigs=True):
    """Device-signed reading rows (hub shape: payload string, payload_sha256,
    signature_hex, metric) -> ledger intervals, pairing power_kw with load_kw
    by measured_at. Rows that fail sha256 or signature are dropped and counted."""
    bad = []
    loads, powers = {}, []
    for c in candidates:
        if sha256_hex(c["payload"]) != c["payload_sha256"]:
            bad.append((c.get("reading_id"), "payload sha256"))
            continue
        if verify_sigs and not ed25519_verify(pub_hex, c["payload"].encode("utf-8"), c["signature_hex"]):
            bad.append((c.get("reading_id"), "signature"))
            continue
        p = json.loads(c["payload"])
        if p.get("metric") == "load_kw":
            loads[p["measured_at"]] = (p.get("value"), c["payload_sha256"])
        elif p.get("metric") == "power_kw":
            powers.append((ms(p["measured_at"]), c, p))
    powers.sort(key=lambda r: r[0])
    out = []
    for _, c, p in powers:
        ld = loads.get(p["measured_at"], (None, None))
        out.append({"id": c.get("reading_id"), "payload_sha256": c["payload_sha256"], "load_payload_sha256": ld[1],
                    "t0": p["window_start"], "t1": p["measured_at"], "pv_kw": p.get("value"), "battery_kw": p["battery_kw"],
                    "grid_kw": p["grid_kw"], "load_kw": ld[0], "soc": p.get("battery_soc"),
                    "ac_in_kwh": p.get("ac_in_kwh"), "ac_charge_enabled": p.get("ac_charge_enabled")})
    return out, bad


# ---------------------------------------------------------------------------
# Certificate origin block (SPEC.md section 8)
# ---------------------------------------------------------------------------
ORIGIN_RULE = "apfa-energy-origin-2"
ATTESTATION_RANK = {"A0": 0, "A1": 1, "A2": 2, "A3": 3}
_WIN_KEYS = ("discharge_kwh", "to_load_kwh", "exported_kwh", "solar_min_kwh", "grid_max_kwh",
             "unknown_kwh", "from_floor_kwh", "from_ambiguous_lots_kwh")
_BASIS = {
    "measured": "measured: the site's own inverter readings account for every kWh",
    "bounded": "bounded: the site's own inverter readings bound the grid share but don't fix it",
    "inferred": "not shown: the readings don't determine where this energy came from",
    "none": "no battery discharge in the window",
}
# Reasons that decide an inferred level, most telling first (text from build_ledger).
_DECIDING = ("doesn't match the metered delivery", "unknown origin", "longer than", "SoC rose", "energy balance")


def _is_num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def _is_str_list(x):
    return isinstance(x, list) and all(isinstance(e, str) for e in x)


def check_trust(trust):
    """None, or a normalized copy of a meter-trust grade. Raises ValueError on any other shape."""
    if trust is None:
        return None
    if not isinstance(trust, dict) or not isinstance(trust.get("attestation"), str) or trust["attestation"] not in ATTESTATION_RANK:
        raise ValueError("meter_trust must be null or an object whose attestation is A0, A1, A2 or A3")
    ip = trust.get("independent_checks_passed")
    fl = trust.get("failed")
    ip = [] if ip is None else ip
    fl = [] if fl is None else fl
    note = trust.get("attestation_note")
    if not _is_str_list(ip) or not _is_str_list(fl) or not (note is None or isinstance(note, str)):
        raise ValueError("meter_trust lists must be arrays of strings and attestation_note a string")
    out = {"attestation": trust["attestation"], "independent_checks_passed": list(ip), "failed": list(fl)}
    if note:
        out["attestation_note"] = note
    return out


def _trust_text(t):
    if not t:
        return "no meter-trust grade attached"
    n = len(t["independent_checks_passed"])
    s = "%s, %d independent cross-check%s passed" % (t["attestation"], n, "" if n == 1 else "s")
    if t["failed"]:
        s += ", failed: " + ", ".join(t["failed"])
    return s


def _signed(t):
    return bool(t) and ATTESTATION_RANK[t["attestation"]] >= 1 and "signatures" not in t["failed"]


def _check_ledger(ledger):
    if ledger.get("origin_level") not in _BASIS:
        raise ValueError("unknown origin_level")
    win = ledger.get("window_attribution")
    if not isinstance(win, dict) or not all(_is_num(win.get(k)) for k in _WIN_KEYS):
        raise ValueError("window_attribution is missing a number")
    for k in ("window_solar_kwh_shown", "window_solar_share_min"):
        if not _is_num(ledger.get(k)):
            raise ValueError("%s must be a number" % k)
    if not _is_str_list(ledger.get("origin_reasons")):
        raise ValueError("origin_reasons must be an array of strings")


def origin_block(ledger, delivered_kwh, trust=None):
    """The energy_origin block a dispatch certificate carries: a short, hashable
    summary of a charge-source ledger. Solar is shown only for measured or bounded
    windows whose metered delivery matches the battery meter, and never above the
    ledger's own solar figure."""
    if not _is_num(delivered_kwh) or delivered_kwh < 0 or delivered_kwh > 1e9:
        raise ValueError("delivered_kwh must be a finite number from 0 to 1e9")
    _check_ledger(ledger)
    t = check_trust(trust)
    d = r6(float(delivered_kwh))
    win = ledger["window_attribution"]
    disch = win["discharge_kwh"]
    reasons = list(ledger["origin_reasons"])
    # The shares come from the battery meter; they apply to the metered delivery
    # only if the two agree (inverter conversion loss is a few percent).
    matches = abs(d - disch) <= max(0.01, 0.05 * max(d, disch))
    level = ledger["origin_level"]
    if not matches:
        level = "inferred"
        reasons.insert(0, "the ledger's battery discharge (%s kWh) doesn't match the metered delivery (%s kWh)" % (
            js_number(disch), js_number(d)))
    shows = level in ("measured", "bounded")
    solar_d = grid_d = None
    if shows:
        base = min(d, disch)  # delivery can't carry more solar than the battery gave up
        solar_d = r6(base * win["solar_min_kwh"] / disch)
        grid_d = r6(min(base * win["grid_max_kwh"] / disch, d - solar_d))
    tt = _trust_text(t)
    by = "by the site's signed inverter readings" if _signed(t) else "by the site's inverter readings"
    if level == "none":
        claim = ("No battery discharge in the window (%s)." % tt) if d == 0 else (
            "No battery discharge in the window, though %s kWh was metered as delivered (%s)." % (js_number(d), tt))
    elif level == "inferred":
        why = next((r for key in _DECIDING for r in reasons if key in r), reasons[0] if reasons else "the readings don't determine it")
        claim = "%s kWh delivered. Solar share not shown: %s (%s)." % (js_number(d), why, tt)
    elif level == "measured":
        claim = "%s of the %s kWh delivered came from solar, %s (%s)." % (js_number(solar_d), js_number(d), by, tt)
        if grid_d > 0:
            claim = claim[:-1] + "; %s kWh came from the grid." % js_number(grid_d)
    elif solar_d > 0:
        claim = ("At least %s of the %s kWh delivered came from solar, %s (%s). Up to %s kWh may have come from the grid, "
                 "because grid import, charge and PV overlapped while the battery charged.") % (
            js_number(solar_d), js_number(d), by, tt, js_number(grid_d))
    else:
        claim = ("None of the %s kWh delivered is shown as solar, %s (%s). Up to %s kWh may have come from the grid, "
                 "because grid import, charge and PV overlapped while the battery charged.") % (
            js_number(d), by, tt, js_number(grid_d))
    block = {
        "rule": ORIGIN_RULE,
        "ledger_version": ledger["ledger_version"],
        "origin_level": level,
        "ledger_origin_level": ledger["origin_level"],
        "delivery_matches_ledger": matches,
        "basis": _BASIS[level],
        "claim": claim,
        "window": ledger["window"],
        "profile": ledger["profile"],
        "delivered_kwh": d,
        "window_solar_kwh_shown": ledger["window_solar_kwh_shown"] if matches else 0.0,
        "window_solar_share_min": ledger["window_solar_share_min"] if matches else 0.0,
        "window_attribution": {k: win[k] for k in _WIN_KEYS},
        "not_counted_as_solar": {"opening_stock_kwh": ledger["opening"]["kwh"],
                                 "reserve_floor_kwh": ledger["profile"]["reserve_kwh"]},
        "origin_reasons": reasons,
        "readings_digest": ledger["readings_digest"],
        "ledger_digest": ledger["ledger_digest"],
    }
    if shows:
        block["delivered_solar_kwh_min"] = solar_d
        block["delivered_grid_kwh_max"] = grid_d
    if t:
        block["meter_trust"] = t
    block["origin_digest"] = H(block)
    return block
