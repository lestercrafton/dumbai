// hub/ledger.js: charge-source ledger, second implementation.
//
// Written separately from verify/apfa_proofs.py (the reference) so the two can
// be cross-checked byte for byte (test/vectors, test/ledger.test.mjs). Runs in
// a Cloudflare Worker or Node 20+: no Node-only APIs, hashing and Ed25519
// verification go through globalThis.crypto.subtle, so the functions that hash
// are async.
//
// Fidelity notes (to match the Python exactly):
//  * Python's built-in max(a, b) returns a unless b > a, and min(a, b) returns
//    a unless b < a. That differs from Math.max/Math.min for NaN and -0, so
//    pyMax / pyMin are used everywhere the reference calls max / min.
//  * Floating-point operations are kept in the reference's order, with r6 at
//    the same places.
//  * ms() follows datetime.fromisoformat(...).timestamp() * 1000 rounded half
//    to even; iso() gives millisecond ISO with Z.
//  * intervalsFromSigned returns [intervals, bad] (the Python returns a tuple);
//    each bad entry is [reading_id, reason].

export const LEDGER_VERSION = "apfa-charge-source-ledger-2";

export const DEFAULTS = Object.freeze({
  eps_kwh: 0.000002,
  max_gap_s: 300,
  hole_tol_s: 5,
  soc_tol_points: 1.5,
  balance_abs_kw: 0.15,
  balance_rel: 0.08,
  balance_fail_frac: 0.02,
});

const METHOD =
  "fifo above floor; grid-to-battery per interval bounded by meters: max = min(charge, grid import, AC-to-battery counter), min = max(0, charge - PV); solar counted at its minimum and never above the PV reading; charge that is neither shown grid nor covered by PV is unknown; SoC reconciled with battery power at every reading";
const DIGEST_RULE =
  "sha256(canon([[id, payload_sha256, load_payload_sha256], ...])) over every input interval in order";

// ---------------------------------------------------------------------------
// Python built-in helpers
// ---------------------------------------------------------------------------
const pyMax = (a, b) => (b > a ? b : a);
const pyMin = (a, b) => (b < a ? b : a);
const isNone = (x) => x === null || x === undefined;
const get = (o, k) => (isNone(o[k]) ? null : o[k]);

// isinstance(x, (int, float)) and not bool and x == x
function num(x) {
  return typeof x === "number" && x === x;
}

// float(x) as Python would take it for the inputs a profile or SoC can hold.
function pyFloat(x) {
  if (typeof x === "number") return x;
  if (typeof x === "boolean") return x ? 1 : 0;
  if (typeof x === "string") {
    const s = x.trim().replace(/(?<=\d)_(?=\d)/g, "");
    const low = s.toLowerCase();
    if (/^[+-]?(inf|infinity)$/.test(low)) return low.startsWith("-") ? -Infinity : Infinity;
    if (/^[+-]?nan$/.test(low)) return NaN;
    if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/.test(low)) return Number(s);
  }
  throw new TypeError("could not convert to float: " + String(x));
}

// A number the reference does arithmetic or comparisons on directly.
function arith(x, what) {
  if (typeof x === "number") return x;
  if (typeof x === "boolean") return x ? 1 : 0; // Python bool is an int
  throw new TypeError("not a number: " + what);
}

function req(o, k) {
  if (!(k in o) || o[k] === undefined) throw new Error("KeyError: " + k);
  return o[k];
}

// ---------------------------------------------------------------------------
// Canonical JSON: keys sorted by code point, null fields dropped, no spaces,
// numbers as JSON.stringify writes them (which the Python js_number emulates).
// ---------------------------------------------------------------------------
function cmpCodePoints(a, b) {
  const A = Array.from(a);
  const B = Array.from(b);
  const n = Math.min(A.length, B.length);
  for (let i = 0; i < n; i++) {
    const x = A[i].codePointAt(0);
    const y = B[i].codePointAt(0);
    if (x !== y) return x - y;
  }
  return A.length - B.length;
}

export function jsNumber(x) {
  return JSON.stringify(x); // NaN/Infinity -> "null", -0 -> "0"
}

export function canon(v) {
  if (Array.isArray(v)) return "[" + v.map((x) => (x === undefined ? "null" : canon(x))).join(",") + "]";
  if (v === null || v === undefined) return "null";
  switch (typeof v) {
    case "boolean":
    case "string":
      return JSON.stringify(v);
    case "number":
      return jsNumber(v);
    case "object": {
      const keys = Object.keys(v).sort(cmpCodePoints);
      const parts = [];
      for (const k of keys) {
        if (isNone(v[k])) continue;
        parts.push(JSON.stringify(k) + ":" + canon(v[k]));
      }
      return "{" + parts.join(",") + "}";
    }
    default:
      throw new TypeError("cannot canon " + typeof v);
  }
}

function hex(buf) {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

function utf8(text) {
  // Python's str.encode("utf-8") refuses lone surrogates; TextEncoder would
  // silently replace them, so refuse here too.
  if (LONE_SURROGATE.test(text)) throw new TypeError("UnicodeEncodeError: lone surrogate");
  return new TextEncoder().encode(text);
}

export async function sha256Hex(text) {
  return hex(await globalThis.crypto.subtle.digest("SHA-256", utf8(text)));
}

export async function H(v) {
  return sha256Hex(canon(v));
}

export function r6(x) {
  if (!Number.isFinite(x)) throw new RangeError("r6 of non-finite number");
  const v = Math.floor(x * 1e6 + 0.5) / 1e6;
  return v === 0 ? 0 : v;
}

// ---------------------------------------------------------------------------
// Time: ms() is round(datetime.fromisoformat(t.replace("Z","+00:00")).timestamp()*1000)
// ---------------------------------------------------------------------------
function roundHalfEven(x) {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[\s\S](\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d+))?)?)?(?:([+-])(\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d{1,6}))?)?)?)?)?$/u;

function fracUs(s) {
  if (!s) return 0;
  return Number((s + "000000").slice(0, 6));
}

export function ms(t) {
  if (typeof t !== "string") throw new TypeError("ms() needs an ISO string");
  const s = t.replaceAll("Z", "+00:00");
  const m = ISO_RE.exec(s);
  if (!m) throw new RangeError("Invalid isoformat string: " + t);
  const [, Y, Mo, D, h = "0", mi = "0", sec = "0", frac, sign, oh, om = "0", os = "0", ofrac] = m;
  const y = +Y, mo = +Mo, d = +D, hh = +h, mm = +mi, ss = +sec;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const dim = mo === 2 && leap ? 29 : DAYS[mo - 1];
  if (y < 1 || mo < 1 || mo > 12 || d < 1 || d > dim || hh > 23 || mm > 59 || ss > 59)
    throw new RangeError("Invalid isoformat string: " + t);
  const us = fracUs(frac);
  let totalUs;
  if (sign === undefined) {
    // naive: Python's timestamp() takes local time
    const dt = new Date(2000, mo - 1, d, hh, mm, ss, 0);
    dt.setFullYear(y);
    totalUs = dt.getTime() * 1000 + us;
  } else {
    const dt = new Date(Date.UTC(2000, mo - 1, d, hh, mm, ss, 0));
    dt.setUTCFullYear(y);
    const offUs = ((+oh * 60 + +om) * 60 + +os) * 1e6 + fracUs(ofrac);
    if (+oh > 23 || +om > 59 || +os > 59) throw new RangeError("Invalid isoformat string: " + t);
    totalUs = dt.getTime() * 1000 + us - (sign === "-" ? -offUs : offUs);
  }
  // timedelta.total_seconds(): microseconds / 10**6 (correctly rounded)
  const seconds = totalUs / 1e6;
  return roundHalfEven(seconds * 1000);
}

export function iso(m) {
  return new Date(m).toISOString();
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------
export function intervalFlows(iv, h) {
  const bk = arith(req(iv, "battery_kw"), "battery_kw");
  const gk = arith(req(iv, "grid_kw"), "grid_kw");
  const pv = num(iv.pv_kw) ? pyMax(0.0, iv.pv_kw || 0.0) : null;
  const load = num(iv.load_kw) ? iv.load_kw : null;
  return {
    C: r6(pyMax(0.0, bk) * h),
    D: r6(pyMax(0.0, -bk) * h),
    I: r6(pyMax(0.0, gk) * h),
    X: r6(pyMax(0.0, -gk) * h),
    P: pv === null ? null : r6(pv * h),
    L: load === null ? null : r6(load * h),
  };
}

export function splitAt(intervals, cutsMs) {
  const out = [];
  for (const iv of intervals) {
    const a = ms(iv.t0);
    const z = ms(iv.t1);
    const pts = [a, ...cutsMs.filter((c) => a < c && c < z).sort((x, y) => x - y), z];
    for (let i = 0; i + 1 < pts.length; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      const piece = { ...iv };
      piece.t0 = iso(p0);
      piece.t1 = iso(p1);
      piece._ends_reading = p1 === z; // SoC belongs to the reading's end only
      if (num(iv.ac_in_kwh) && z > a) piece.ac_in_kwh = (iv.ac_in_kwh * (p1 - p0)) / (z - a);
      out.push(piece);
    }
  }
  return out;
}

export async function buildLedger(intervals, profile, window, opts = null) {
  const o = { ...DEFAULTS, ...(opts || {}) };
  const eps = o.eps_kwh;
  const usable = pyFloat(req(profile, "usable_kwh"));
  const reserveKwh = r6((usable * pyFloat(req(profile, "reserve_pct"))) / 100.0);
  const W0 = ms(window.start);
  const W1 = ms(window.end);
  if (!intervals || intervals.length === 0) throw new Error("no intervals");

  const digestRows = intervals.map((iv) => [get(iv, "id"), get(iv, "payload_sha256"), get(iv, "load_payload_sha256")]);
  // Start at the first reading with a SoC; back that whole reading's battery
  // energy out (before any split at the window edge) for the opening stock.
  const k0 = intervals.findIndex((x) => num(x.soc));
  if (k0 < 0) throw new Error("no SoC reading");
  const dropped = k0;
  intervals = intervals.slice(k0);
  const f0 = intervalFlows(intervals[0], (ms(intervals[0].t1) - ms(intervals[0].t0)) / 3600e3);
  const openingSoc = intervals[0].soc;
  const openingKwh = r6(pyMax(0.0, (usable * pyFloat(openingSoc)) / 100.0 - f0.C + f0.D));
  intervals = splitAt(intervals, [W0, W1]);
  const first = intervals[0];
  const socTolKwh = r6((usable * o.soc_tol_points) / 100.0);
  const floorKwh = pyMin(reserveKwh, openingKwh);
  const lots = [];
  const above = r6(openingKwh - floorKwh);
  if (above > eps)
    lots.push({ in_at: first.t0, origin: "unknown", kwh: above, solar_min: 0.0, grid_max: 0.0, unknown: above, exact: true });
  let floorUnknown = floorKwh;

  const counts = {
    intervals: 0, charge_intervals: 0, charge_determined: 0, charge_ambiguous: 0,
    gaps: 0, gaps_before_window_end: 0, holes: 0, hole_s: 0, balance_fail: 0, missing_pv_or_load: 0,
    ac_flag_conflict: 0, meter_conflict: 0, soc_unexplained_rise: 0, soc_unexplained_rise_before_window_end: 0,
    soc_unexplained_drop: 0, dropped_before_first_soc: dropped,
  };
  const totals = {
    charge_kwh: 0.0, charge_solar_min_kwh: 0.0, charge_grid_max_kwh: 0.0,
    charge_grid_min_kwh: 0.0, charge_unknown_kwh: 0.0, gap_soc_rise_kwh: 0.0,
    soc_unexplained_rise_kwh: 0.0, soc_unexplained_drop_kwh: 0.0,
  };
  const win = {
    discharge_kwh: 0.0, to_load_kwh: 0.0, exported_kwh: 0.0, unplaced_kwh: 0.0,
    solar_min_kwh: 0.0, grid_max_kwh: 0.0, unknown_kwh: 0.0, from_floor_kwh: 0.0,
    grid_import_kwh: 0.0, direct_pv_to_load_kwh: 0.0, from_ambiguous_lots_kwh: 0.0,
  };
  const prov = [];
  const evidence = [];
  let prevT1 = null;
  let prevSoc = null;

  function draw(amount, sink) {
    let need = amount;
    while (need > eps && lots.length) {
      const lot = lots[0];
      const take = pyMin(need, lot.kwh);
      const share = lot.kwh > 0 ? take / lot.kwh : 0.0;
      if (!lot.exact) sink.ambiguous_kwh = r6((sink.ambiguous_kwh ?? 0.0) + take);
      let s, g, u;
      if (take >= lot.kwh) {
        s = lot.solar_min; g = lot.grid_max; u = lot.unknown;
      } else {
        g = pyMin(r6(lot.grid_max * share), take);
        s = pyMin(r6(lot.solar_min * share), r6(take - g));
        u = r6(pyMax(0.0, take - s - g));
        s = r6(take - g - u);
      }
      sink.solar_min_kwh = r6(sink.solar_min_kwh + s);
      sink.grid_max_kwh = r6(sink.grid_max_kwh + g);
      sink.unknown_kwh = r6(sink.unknown_kwh + u);
      lot.kwh = r6(lot.kwh - take);
      lot.solar_min = r6(lot.solar_min - s);
      lot.grid_max = r6(lot.grid_max - g);
      lot.unknown = r6(lot.unknown - u);
      need = r6(need - take);
      if (lot.kwh <= eps) lots.shift();
    }
    if (need > eps) {
      floorUnknown = r6(pyMax(0.0, floorUnknown - need));
      sink.unknown_kwh = r6(sink.unknown_kwh + need);
      sink.from_floor_kwh = r6((sink.from_floor_kwh ?? 0.0) + need);
    }
  }

  for (const iv of intervals) {
    let t0 = ms(iv.t0);
    const t1 = ms(iv.t1);
    if (prevT1 !== null && t0 > prevT1 + o.hole_tol_s * 1000) {
      counts.holes += 1;
      counts.hole_s = r6(counts.hole_s + (t0 - prevT1) / 1000.0);
    }
    if (prevT1 !== null && t0 > prevT1 + o.max_gap_s * 1000) {
      counts.gaps += 1;
      if (t0 <= W1) counts.gaps_before_window_end += 1;
      // SoC is at the end of a reading: back this reading's own battery energy out.
      const fi = num(iv.soc) ? intervalFlows(iv, (t1 - t0) / 3600e3) : null;
      const rise = fi && prevSoc !== null ? r6((usable * (iv.soc - prevSoc)) / 100.0 - fi.C + fi.D) : 0.0;
      if (rise > eps) {
        totals.gap_soc_rise_kwh = r6(totals.gap_soc_rise_kwh + rise);
        lots.push({ in_at: iv.t0, origin: "unknown", kwh: rise, solar_min: 0.0, grid_max: 0.0, unknown: rise, exact: true });
      }
    }
    if (prevT1 !== null && t0 < prevT1) t0 = prevT1;
    if (t1 <= t0) continue;
    const h = (t1 - t0) / 3600e3;
    counts.intervals += 1;
    const f = intervalFlows(iv, h);
    const P = f.P;
    const L = f.L;
    if (P === null || L === null) {
      counts.missing_pv_or_load += 1;
      counts.balance_fail += 1; // a balance that can't be checked doesn't pass
    } else {
      const inflow = r6(P + f.I + f.D);
      const resid = r6(inflow - L - f.C - f.X);
      const tol = pyMax(o.balance_abs_kw * h, o.balance_rel * inflow);
      if (Math.abs(resid) > tol) counts.balance_fail += 1;
    }
    if (f.C > eps) {
      counts.charge_intervals += 1;
      const C = f.C;
      let upper = pyMin(C, f.I);
      let basis = "grid import (inverter CT)";
      let ac = iv.ac_in_kwh;
      let lower = P !== null ? r6(pyMax(0.0, C - P)) : 0.0;
      if (num(ac) && ac < 0) {
        counts.meter_conflict += 1; // a negative counter delta is a reset or a fault, not "no grid"
        ac = null;
      }
      if (num(ac)) {
        basis = "AC-to-battery counter";
        upper = pyMin(upper, ac);
        if (profile.ac_coupled_generation === false && ac <= f.I + eps) lower = r6(pyMax(lower, pyMin(C, ac)));
      }
      upper = r6(upper);
      if (lower > upper + eps) counts.meter_conflict += 1;
      lower = pyMin(lower, upper);
      if (iv.ac_charge_enabled === false && lower > eps) counts.ac_flag_conflict += 1;
      const determined = upper - lower <= eps;
      if (determined) counts.charge_determined += 1;
      else counts.charge_ambiguous += 1;
      if (P === null) basis = "no PV reading: grid share bounded by import only";
      const notGrid = r6(C - upper);
      const solarMin = P !== null ? r6(pyMin(notGrid, P)) : 0.0;
      const lotUnknown = r6(notGrid - solarMin);
      totals.charge_kwh = r6(totals.charge_kwh + C);
      totals.charge_solar_min_kwh = r6(totals.charge_solar_min_kwh + solarMin);
      totals.charge_grid_max_kwh = r6(totals.charge_grid_max_kwh + upper);
      totals.charge_grid_min_kwh = r6(totals.charge_grid_min_kwh + lower);
      totals.charge_unknown_kwh = r6(totals.charge_unknown_kwh + lotUnknown);
      let origin;
      if (lotUnknown > eps) origin = solarMin <= eps && upper <= eps ? "unknown" : "mixed";
      else origin = upper <= eps ? "solar" : solarMin <= eps ? "grid" : "mixed";
      lots.push({ in_at: iv.t0, origin, kwh: C, solar_min: solarMin, grid_max: upper, unknown: lotUnknown, exact: determined });
      if (upper > eps || P === null)
        evidence.push({
          id: get(iv, "id"), t0: iv.t0, charge_kwh: C, grid_to_battery_kwh_min: lower,
          grid_to_battery_kwh_max: upper, basis, determined,
        });
    }
    const inWin = t0 < W1 && t1 > W0;
    if (f.D > eps) {
      if (inWin) {
        const sink = { solar_min_kwh: 0.0, grid_max_kwh: 0.0, unknown_kwh: 0.0, from_floor_kwh: 0.0, ambiguous_kwh: 0.0 };
        draw(f.D, sink);
        const toLoad = L !== null ? r6(pyMin(f.D, L)) : 0.0;
        const exp = r6(pyMin(r6(f.D - toLoad), f.X));
        const unplaced = r6(f.D - toLoad - exp);
        for (const k of ["solar_min_kwh", "grid_max_kwh", "unknown_kwh", "from_floor_kwh"]) win[k] = r6(win[k] + sink[k]);
        win.from_ambiguous_lots_kwh = r6(win.from_ambiguous_lots_kwh + sink.ambiguous_kwh);
        win.discharge_kwh = r6(win.discharge_kwh + f.D);
        win.to_load_kwh = r6(win.to_load_kwh + toLoad);
        win.exported_kwh = r6(win.exported_kwh + exp);
        win.unplaced_kwh = r6(win.unplaced_kwh + unplaced);
        prov.push({
          id: get(iv, "id"), discharge_kwh: f.D, solar_min_kwh: sink.solar_min_kwh,
          grid_max_kwh: sink.grid_max_kwh, unknown_kwh: sink.unknown_kwh,
        });
      } else {
        draw(f.D, { solar_min_kwh: 0.0, grid_max_kwh: 0.0, unknown_kwh: 0.0, from_floor_kwh: 0.0 });
      }
    }
    if (inWin) {
      win.grid_import_kwh = r6(win.grid_import_kwh + f.I);
      if (P !== null && L !== null) win.direct_pv_to_load_kwh = r6(win.direct_pv_to_load_kwh + pyMin(P, L));
    }
    // Reconcile with SoC: an unexplained rise is energy of unknown origin; an
    // unexplained drop is booked as loss.
    if (num(iv.soc) && (iv._ends_reading === undefined || iv._ends_reading)) {
      let lotSum = 0;
      for (const x of lots) lotSum += x.kwh;
      const stock = r6(lotSum + floorUnknown);
      const socKwh = r6((usable * pyFloat(iv.soc)) / 100.0);
      if (socKwh - stock > socTolKwh) {
        const ex = r6(socKwh - stock);
        counts.soc_unexplained_rise += 1;
        if (t1 <= W1) counts.soc_unexplained_rise_before_window_end += 1;
        totals.soc_unexplained_rise_kwh = r6(totals.soc_unexplained_rise_kwh + ex);
        lots.push({ in_at: iv.t1, origin: "unknown", kwh: ex, solar_min: 0.0, grid_max: 0.0, unknown: ex, exact: true });
      } else if (stock - socKwh > socTolKwh) {
        const dr = r6(stock - socKwh);
        counts.soc_unexplained_drop += 1;
        totals.soc_unexplained_drop_kwh = r6(totals.soc_unexplained_drop_kwh + dr);
        draw(dr, { solar_min_kwh: 0.0, grid_max_kwh: 0.0, unknown_kwh: 0.0, from_floor_kwh: 0.0 });
      }
    }
    prevT1 = t1;
    prevSoc = num(iv.soc) ? iv.soc : prevSoc;
  }
  void floorUnknown; // tracked as in the reference; not part of the output

  const pctD = (x) => String(Math.trunc(x)); // Python "%d"
  const nW = (k, one, many) => `${pctD(k)} ${Math.trunc(k) === 1 ? one : many}`;
  const reasons = [];
  const n = Math.max(1, counts.intervals);
  const balanceBad = counts.balance_fail / n > o.balance_fail_frac;
  if (counts.missing_pv_or_load) reasons.push(`${nW(counts.missing_pv_or_load, "interval lacks", "intervals lack")} a PV or load reading`);
  if (counts.dropped_before_first_soc)
    reasons.push(`${nW(counts.dropped_before_first_soc, "reading was", "readings were")} before the first SoC reading left out`);
  if (counts.gaps_before_window_end)
    reasons.push(`${nW(counts.gaps_before_window_end, "gap", "gaps")} longer than ${jsNumber(o.max_gap_s)} s before the window ended: energy could have moved unseen`);
  if (counts.soc_unexplained_rise_before_window_end)
    reasons.push(`SoC rose more than battery power explains ${nW(counts.soc_unexplained_rise_before_window_end, "time", "times")} before the window ended (${jsNumber(totals.soc_unexplained_rise_kwh)} kWh booked as unknown)`);
  if (win.unknown_kwh > eps)
    reasons.push(`${jsNumber(win.unknown_kwh)} kWh of the window came from energy of unknown origin (opening stock, gaps or the floor)`);
  if (balanceBad) reasons.push(`${pctD(counts.balance_fail)} of ${nW(counts.intervals, "interval fails", "intervals fail")} the energy balance or lack the readings to check it`);
  if (win.from_ambiguous_lots_kwh > eps)
    reasons.push(
      `${jsNumber(win.from_ambiguous_lots_kwh)} kWh of the window came from charge intervals where grid import, charge and PV overlapped, so the grid share is only bounded`
    );
  let level;
  if (win.discharge_kwh <= eps) level = "none";
  else if (win.unknown_kwh > eps || balanceBad || counts.gaps_before_window_end || counts.soc_unexplained_rise_before_window_end)
    level = "inferred";
  else if (win.from_ambiguous_lots_kwh > eps) level = "bounded";
  else level = "measured";

  const result = {
    ledger_version: LEDGER_VERSION,
    method: METHOD,
    window,
    profile: {
      usable_kwh: usable,
      reserve_pct: profile.reserve_pct,
      reserve_kwh: reserveKwh,
      ac_coupled_generation: get(profile, "ac_coupled_generation"),
    },
    opening: { t: first.t0, soc: openingSoc, kwh: openingKwh, origin: "unknown" },
    counts,
    charge_totals: totals,
    window_attribution: win,
    window_solar_kwh_shown: level === "measured" || level === "bounded" ? win.solar_min_kwh : 0.0,
    window_solar_share_min: win.discharge_kwh > eps && (level === "measured" || level === "bounded") ? r6(win.solar_min_kwh / win.discharge_kwh) : 0.0,
    origin_level: level,
    origin_reasons: reasons,
    grid_charge_evidence: evidence.slice(0, 200),
    grid_charge_evidence_count: evidence.length,
    window_intervals: prov,
    readings_digest: await H(digestRows),
    readings_digest_rule: DIGEST_RULE,
  };
  result.ledger_digest = await H(result);
  return result;
}

// ---------------------------------------------------------------------------
// Input adapters
// ---------------------------------------------------------------------------
export function intervalsFromSettlement(readings) {
  return readings.map((x) => ({
    id: req(x, "reading_id"),
    payload_sha256: get(x, "payload_sha256"),
    load_payload_sha256: get(x, "load_payload_sha256"),
    t0: req(x, "covered_from"),
    t1: req(x, "covered_to"),
    battery_kw: req(x, "battery_kw"),
    grid_kw: req(x, "grid_kw"),
    load_kw: get(x, "load_kw"),
    soc: get(x, "battery_soc"),
    pv_kw: null,
  }));
}

// bytes.fromhex: pairs of hex digits, ASCII whitespace allowed between bytes.
function fromHex(s) {
  if (typeof s !== "string") return null;
  const out = [];
  let i = 0;
  while (i < s.length) {
    if (/[ \t\n\r\f\v]/.test(s[i])) { i++; continue; }
    const pair = s.slice(i, i + 2);
    if (!/^[0-9a-fA-F]{2}$/.test(pair)) return null;
    out.push(parseInt(pair, 16));
    i += 2;
  }
  return new Uint8Array(out);
}

export async function ed25519Verify(pubHex, msgBytes, sigHex) {
  const pub = fromHex(pubHex);
  const sig = fromHex(sigHex);
  if (!pub || !sig || pub.length !== 32 || sig.length !== 64) return false;
  try {
    const key = await globalThis.crypto.subtle.importKey("raw", pub, { name: "Ed25519" }, false, ["verify"]);
    return await globalThis.crypto.subtle.verify({ name: "Ed25519" }, key, sig, msgBytes);
  } catch {
    return false;
  }
}

export async function intervalsFromSigned(candidates, pubHex, verifySigs = true) {
  const bad = [];
  const loads = new Map();
  const powers = [];
  for (const c of candidates) {
    const payload = req(c, "payload");
    if ((await sha256Hex(payload)) !== req(c, "payload_sha256")) {
      bad.push([get(c, "reading_id"), "payload sha256"]);
      continue;
    }
    if (verifySigs && !(await ed25519Verify(pubHex, utf8(payload), req(c, "signature_hex")))) {
      bad.push([get(c, "reading_id"), "signature"]);
      continue;
    }
    const p = JSON.parse(payload);
    if (p.metric === "load_kw") loads.set(req(p, "measured_at"), [get(p, "value"), c.payload_sha256]);
    else if (p.metric === "power_kw") powers.push([ms(req(p, "measured_at")), c, p]);
  }
  powers.sort((a, b) => a[0] - b[0]);
  const out = powers.map(([, c, p]) => {
    const ld = loads.get(p.measured_at) ?? [null, null];
    return {
      id: get(c, "reading_id"),
      payload_sha256: c.payload_sha256,
      load_payload_sha256: ld[1],
      t0: req(p, "window_start"),
      t1: p.measured_at,
      pv_kw: get(p, "value"),
      battery_kw: req(p, "battery_kw"),
      grid_kw: req(p, "grid_kw"),
      load_kw: ld[0],
      soc: get(p, "battery_soc"),
      ac_in_kwh: get(p, "ac_in_kwh"),
      ac_charge_enabled: get(p, "ac_charge_enabled"),
    };
  });
  return [out, bad];
}

// ---------------------------------------------------------------------------
// Certificate origin block (SPEC.md section 8). Mirrors origin_block in
// verify/apfa_proofs.py byte for byte.
// ---------------------------------------------------------------------------
export const ORIGIN_RULE = "apfa-energy-origin-2";
export const ATTESTATION_RANK = Object.freeze({ A0: 0, A1: 1, A2: 2, A3: 3 });
const WIN_KEYS = ["discharge_kwh", "to_load_kwh", "exported_kwh", "solar_min_kwh", "grid_max_kwh",
  "unknown_kwh", "from_floor_kwh", "from_ambiguous_lots_kwh"];
const BASIS = Object.freeze({
  measured: "measured: the site's own inverter readings account for every kWh",
  bounded: "bounded: the site's own inverter readings bound the grid share but don't fix it",
  inferred: "not shown: the readings don't determine where this energy came from",
  none: "no battery discharge in the window",
});
const DECIDING = ["doesn't match the metered delivery", "unknown origin", "longer than", "SoC rose", "energy balance"];

const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const isStrList = (x) => Array.isArray(x) && x.every((e) => typeof e === "string");
const own = (o, k) => o !== null && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k);

export function checkTrust(trust) {
  if (trust === null || trust === undefined) return null;
  if (typeof trust !== "object" || Array.isArray(trust) || !own(ATTESTATION_RANK, trust.attestation)) {
    throw new Error("meter_trust must be null or an object whose attestation is A0, A1, A2 or A3");
  }
  const ip = own(trust, "independent_checks_passed") && trust.independent_checks_passed !== null ? trust.independent_checks_passed : [];
  const fl = own(trust, "failed") && trust.failed !== null ? trust.failed : [];
  const note = own(trust, "attestation_note") ? trust.attestation_note : null;
  if (!isStrList(ip) || !isStrList(fl) || !(note === null || note === undefined || typeof note === "string")) {
    throw new Error("meter_trust lists must be arrays of strings and attestation_note a string");
  }
  const out = { attestation: trust.attestation, independent_checks_passed: [...ip], failed: [...fl] };
  if (note) out.attestation_note = note;
  return out;
}

function trustText(t) {
  if (!t) return "no meter-trust grade attached";
  const n = t.independent_checks_passed.length;
  let s = `${t.attestation}, ${n} independent cross-check${n === 1 ? "" : "s"} passed`;
  if (t.failed.length) s += ", failed: " + t.failed.join(", ");
  return s;
}

const signedBy = (t) => !!t && ATTESTATION_RANK[t.attestation] >= 1 && !t.failed.includes("signatures");

function checkLedger(ledger) {
  if (!own(BASIS, ledger.origin_level)) throw new Error("unknown origin_level");
  const win = ledger.window_attribution;
  if (win === null || typeof win !== "object" || !WIN_KEYS.every((k) => isNum(win[k]))) {
    throw new Error("window_attribution is missing a number");
  }
  for (const k of ["window_solar_kwh_shown", "window_solar_share_min"]) {
    if (!isNum(ledger[k])) throw new Error(`${k} must be a number`);
  }
  if (!isStrList(ledger.origin_reasons)) throw new Error("origin_reasons must be an array of strings");
}

export async function originBlock(ledger, deliveredKwh, trust = null) {
  if (!isNum(deliveredKwh) || deliveredKwh < 0 || deliveredKwh > 1e9) throw new Error("delivered_kwh must be a finite number from 0 to 1e9");
  checkLedger(ledger);
  const t = checkTrust(trust);
  const d = r6(deliveredKwh);
  const win = ledger.window_attribution;
  const disch = win.discharge_kwh;
  const reasons = [...ledger.origin_reasons];
  const matches = Math.abs(d - disch) <= Math.max(0.01, 0.05 * Math.max(d, disch));
  let level = ledger.origin_level;
  if (!matches) {
    level = "inferred";
    reasons.unshift(`the ledger's battery discharge (${jsNumber(disch)} kWh) doesn't match the metered delivery (${jsNumber(d)} kWh)`);
  }
  const shows = level === "measured" || level === "bounded";
  let solarD = null;
  let gridD = null;
  if (shows) {
    const base = Math.min(d, disch);
    solarD = r6((base * win.solar_min_kwh) / disch);
    gridD = r6(Math.min((base * win.grid_max_kwh) / disch, d - solarD));
  }
  const N = jsNumber;
  const tt = trustText(t);
  const by = signedBy(t) ? "by the site's signed inverter readings" : "by the site's inverter readings";
  const tail = "because grid import, charge and PV overlapped while the battery charged.";
  let claim;
  if (level === "none") {
    claim = d === 0 ? `No battery discharge in the window (${tt}).`
      : `No battery discharge in the window, though ${N(d)} kWh was metered as delivered (${tt}).`;
  } else if (level === "inferred") {
    let why = null;
    for (const key of DECIDING) {
      why = reasons.find((r) => r.includes(key)) ?? null;
      if (why !== null) break;
    }
    if (why === null) why = reasons.length ? reasons[0] : "the readings don't determine it";
    claim = `${N(d)} kWh delivered. Solar share not shown: ${why} (${tt}).`;
  } else if (level === "measured") {
    claim = `${N(solarD)} of the ${N(d)} kWh delivered came from solar, ${by} (${tt}).`;
    if (gridD > 0) claim = claim.slice(0, -1) + `; ${N(gridD)} kWh came from the grid.`;
  } else if (solarD > 0) {
    claim = `At least ${N(solarD)} of the ${N(d)} kWh delivered came from solar, ${by} (${tt}). Up to ${N(gridD)} kWh may have come from the grid, ${tail}`;
  } else {
    claim = `None of the ${N(d)} kWh delivered is shown as solar, ${by} (${tt}). Up to ${N(gridD)} kWh may have come from the grid, ${tail}`;
  }
  const wa = {};
  for (const k of WIN_KEYS) wa[k] = win[k];
  const block = {
    rule: ORIGIN_RULE,
    ledger_version: ledger.ledger_version,
    origin_level: level,
    ledger_origin_level: ledger.origin_level,
    delivery_matches_ledger: matches,
    basis: BASIS[level],
    claim,
    window: ledger.window,
    profile: ledger.profile,
    delivered_kwh: d,
    window_solar_kwh_shown: matches ? ledger.window_solar_kwh_shown : 0,
    window_solar_share_min: matches ? ledger.window_solar_share_min : 0,
    window_attribution: wa,
    not_counted_as_solar: {
      opening_stock_kwh: ledger.opening.kwh,
      reserve_floor_kwh: ledger.profile.reserve_kwh,
    },
    origin_reasons: reasons,
    readings_digest: ledger.readings_digest,
    ledger_digest: ledger.ledger_digest,
  };
  if (shows) {
    block.delivered_solar_kwh_min = solarD;
    block.delivered_grid_kwh_max = gridD;
  }
  if (t) block.meter_trust = t;
  block.origin_digest = await H(block);
  return block;
}
