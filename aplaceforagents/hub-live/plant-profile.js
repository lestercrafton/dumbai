// Copied from the proofs bundle 2026-12-05b; hub edits: meters_on_transformer, limits block.
// Per-plant signup profile and the dispatch risk check that uses it.
//
// The plant owner (Dec 5): human approval only for what "looks suspicious or ...
// violates the agreement with the utility or is more than the transformer can
// handle", with those limits "asked and stored at signup per plant", and as
// much of it automated as possible.
//
// This module is pure (no database, no network). reserve-gate.js loads the
// profile and the booking history and calls assessRequest(). The verdict is
//   auto    fits the plant's limits, its transformer and its utility terms, and
//           nothing about the request looks odd: book without a human
//   human   a limit we can't confirm, the transformer, or something odd: book
//           only with a signed human approval
//   refuse  breaks the plant's utility terms or the inverter's rating: no
//           approval can book it (change the recorded terms if they changed)
// Every finding carries a code and a sentence, and the gate stores them.
//
// Rule of the module: anything unknown, missing or malformed goes to a person.
// Nothing unknown is ever read as "no limit".

export const PROFILE_VERSION = 'apfa-plant-profile-1';

// Questions for the signup form, in the order an owner meets them. `find_it`
// says how to answer without guessing; `auto` says what the hub can fill in.
// Leaving any answer blank is fine: the plant still works, and requests that
// depend on that answer go to a person.
export const SIGNUP_QUESTIONS = Object.freeze([
  { id: 'inverter.rated_ac_kw', ask: "What is your battery inverter's rated AC output, in kW (not watts)?", kind: 'number',
    find_it: 'On the inverter label or spec sheet, e.g. "Rated AC output power: 12 kW".', auto: 'model lookup if the bridge reports the model' },
  { id: 'site.solar_kw', ask: 'How many kW of solar or other generation can this site produce in total, counting every inverter? Enter 0 if none.', kind: 'number',
    find_it: 'The AC size on your interconnection approval or the inverters\' labels.' },
  { id: 'site.solar_through_inverter', ask: 'Does all of that solar run through the same inverter as the battery?', kind: 'yes_no_unknown',
    find_it: 'Yes for a hybrid inverter with the panels wired into it; no if you also have microinverters or a separate solar inverter.' },
  { id: 'inverter.export_limited', ask: 'Is your system electronically limited in how much the whole site can send to the grid, to meet your utility\'s rules?', kind: 'yes_no_unknown',
    find_it: 'Your installer set this up if so (export limiting, zero export, or a power control system). Your interconnection approval usually says.',
    auto: 'suggested from your readings when exports flatten at the same level day after day' },
  { id: 'inverter.export_limit_kw', ask: 'If yes, what is the limit, in kW?', kind: 'number', when: 'inverter.export_limited' },
  { id: 'inverter.export_limit_kind', ask: 'Is that limit always on, on a schedule, or triggered by grid conditions (frequency, voltage or a utility signal)?',
    kind: 'choice', options: ['continuous', 'time_based', 'grid_state'], when: 'inverter.export_limited' },
  { id: 'inverter.export_limit_schedule', ask: 'For a scheduled limit: which days and hours, and what is the limit then? Days are 0 for Sunday through 6 for Saturday.', kind: 'schedule',
    when: 'inverter.export_limit_kind=time_based' },
  { id: 'inverter.export_limit_utility_approved', ask: 'Did your utility approve that limit as part of your interconnection (for example a certified power control system)?', kind: 'yes_no_unknown',
    when: 'inverter.export_limited' },
  { id: 'utility.export_allowed', ask: 'Does your agreement with the utility allow you to send power to the grid?', kind: 'yes_no_unknown',
    find_it: 'Your interconnection agreement or net-metering approval letter.' },
  { id: 'utility.max_export_kw', ask: 'Does the agreement cap how much you can export, in kW? Answer "none" only if the agreement says there is no cap; if you are not sure, leave it blank.', kind: 'number_or_none',
    find_it: 'Often the approved system size on the interconnection agreement.', when: 'utility.export_allowed' },
  { id: 'utility.grid_charge_allowed', ask: 'Does your program allow charging the battery from the grid?', kind: 'yes_no_unknown',
    find_it: 'Some net-metering and battery programs forbid grid charging, or forbid exporting energy that came from the grid.' },
  { id: 'utility.export_of_grid_energy_allowed', ask: 'May energy that came from the grid be exported later?', kind: 'yes_no_unknown',
    when: 'utility.grid_charge_allowed' },
  { id: 'utility.blackout_windows', ask: 'Are there hours when your program says not to export or discharge? Days are 0 for Sunday through 6 for Saturday. Answer "none" if there are none.', kind: 'schedule_or_none' },
  { id: 'site.timezone', ask: 'Which time zone is the site in?', kind: 'iana_timezone', auto: 'from the device settings' },
  { id: 'site.service_amps', ask: 'What size is your electrical service (the main breaker), in amps?', kind: 'number',
    find_it: 'The number on the main breaker at the top of your panel, usually 100, 150 or 200.' },
  { id: 'site.service_volts', ask: 'Is your service 120/240 V (most houses) or 208 V (many apartments and condos)?', kind: 'choice', options: [240, 208] },
  { id: 'site.transformer_kva', ask: 'What is the kVA rating of the one transformer that feeds your meter?', kind: 'standard_kva_or_unknown',
    options: [5, 10, 15, 25, 37.5, 50, 75, 100, 167],
    find_it: 'Printed on the transformer as a small number such as 25 or 50, often next to "kVA". On a pole with several cans, it\'s the one your service wire comes from. Longer numbers on green boxes are usually asset IDs, not kVA. Your utility can tell you.',
    auto: 'if unknown, a conservative estimate from the number of homes' },
  { id: 'site.meters_on_transformer', ask: 'How many electric meters does that transformer feed, yours included?', kind: 'integer_or_unknown',
    find_it: 'Your utility can tell you. Counting service wires from the pole can miss homes fed from the next pole over, so count generously.' },
  { id: 'site.other_der_kw', ask: 'Do neighbors on that transformer have solar or batteries? Roughly how many kW in total? Enter 0 only if you know there are none.', kind: 'number_or_unknown' },
  { id: 'site.peak_load_kw', ask: "What is your home's highest load on a hot or cold day, in kW?", kind: 'number_or_unknown',
    auto: 'from your readings once a few weeks are recorded' },
]);

const KINDS = ['continuous', 'time_based', 'grid_state'];
export const STANDARD_KVA = Object.freeze([5, 10, 15, 25, 37.5, 50, 75, 100, 167]);
const TRI = (x) => (x === true || x === false ? x : 'unknown');
const num = (x) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null);
// For readings: accept numeric strings too, since bridges send them.
const rnum = (x) => (typeof x === 'string' && x.trim() !== '' ? (Number.isFinite(Number(x)) ? Number(x) : null) : typeof x === 'number' && Number.isFinite(x) ? x : null);
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const LIMITS = { 'inverter.rated_ac_kw': 50, 'inverter.export_limit_kw': 50, 'site.solar_kw': 100, 'site.service_amps': 800,
  'site.other_der_kw': 500, 'site.peak_load_kw': 100 };

function normSchedule(list, withKw) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error('a schedule must be a list');
  return list.map((e, i) => {
    if (!e || !Array.isArray(e.days) || !e.days.length || !e.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6))
      throw new Error(`schedule entry ${i}: days must be 0 (Sunday) to 6 (Saturday)`);
    if (typeof e.start !== 'string' || typeof e.end !== 'string' || !HHMM.test(e.start) || !HHMM.test(e.end) || e.start === e.end)
      throw new Error(`schedule entry ${i}: start and end must be "HH:MM" and differ`);
    const out = { days: [...new Set(e.days)].sort(), start: e.start, end: e.end };
    if (withKw) {
      if (num(e.max_export_kw) === null) throw new Error(`schedule entry ${i}: max_export_kw must be a number >= 0`);
      out.max_export_kw = e.max_export_kw;
    }
    return out;
  });
}

function validZone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

// Normalizes what an owner entered. Throws on input that is wrong (a negative
// kW, watts for kW, a bad schedule); keeps anything left blank as unknown, and
// lists it. `confirmed_by_owner_at` is set by the server (savePlantProfile),
// never taken from the form.
export function normalizeProfile(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('profile must be an object');
  const inv = input.inverter || {}, u = input.utility || {}, s = input.site || {};
  const vals = { 'inverter.rated_ac_kw': inv.rated_ac_kw, 'inverter.export_limit_kw': inv.export_limit_kw, 'site.solar_kw': s.solar_kw,
    'site.service_amps': s.service_amps, 'site.other_der_kw': s.other_der_kw, 'site.peak_load_kw': s.peak_load_kw };
  for (const [k, v] of Object.entries(vals)) {
    if (v === undefined || v === null) continue;
    if (num(v) === null) throw new Error(`${k} must be a number >= 0`);
    if (v > LIMITS[k]) throw new Error(`${k} = ${v} is too large for a home (entered in watts?)`);
  }
  if (s.transformer_kva != null && !STANDARD_KVA.includes(s.transformer_kva))
    throw new Error(`site.transformer_kva must be one of ${STANDARD_KVA.join(', ')} kVA`);
  if (u.max_export_kw != null && u.max_export_kw !== 'none' && num(u.max_export_kw) === null)
    throw new Error('utility.max_export_kw must be a number >= 0 or "none"');
  // Hub (plant owner, Dec 5): the transformer share is kVA / meters on the transformer. meters_on_transformer is the field;
  // homes_on_transformer is kept as an alias so the bundle's checks read the same number.
  const meters = s.meters_on_transformer ?? s.homes_on_transformer;
  if (meters != null && !(Number.isInteger(meters) && meters >= 1 && meters <= 200))
    throw new Error('site.meters_on_transformer must be a whole number from 1 to 200');
  if (s.service_volts != null && s.service_volts !== 240 && s.service_volts !== 208) throw new Error('site.service_volts must be 240 or 208');
  const limited = TRI(inv.export_limited);
  const kind = inv.export_limit_kind == null ? null : inv.export_limit_kind;
  if (kind !== null && !KINDS.includes(kind)) throw new Error('inverter.export_limit_kind must be continuous, time_based or grid_state');
  if (limited === true && kind === null) throw new Error('say whether the export limit is continuous, time_based or grid_state');
  if (limited === true && kind !== 'time_based' && num(inv.export_limit_kw) === null) throw new Error('inverter.export_limit_kw is required for this limit');
  const tz = s.timezone == null ? null : String(s.timezone);
  if (tz !== null && !validZone(tz)) throw new Error('site.timezone must be an IANA zone such as America/Chicago');
  const src = s.transformer_kva_source == null ? (s.transformer_kva != null ? 'owner' : null) : String(s.transformer_kva_source);
  if (src !== null && !['owner', 'nameplate', 'utility'].includes(src)) throw new Error('site.transformer_kva_source must be owner, nameplate or utility');
  if (!Number.isInteger(input.device_id)) throw new Error('device_id must be an integer');
  const p = {
    version: PROFILE_VERSION,
    device_id: input.device_id,
    inverter: {
      rated_ac_kw: num(inv.rated_ac_kw),
      export_limited: limited,
      export_limit_kw: limited === true ? num(inv.export_limit_kw) : null,
      export_limit_kind: limited === true ? kind : null,
      export_limit_schedule: limited === true && kind === 'time_based' ? normSchedule(inv.export_limit_schedule, true) : [],
      export_limit_utility_approved: limited === true ? TRI(inv.export_limit_utility_approved) : 'unknown',
      grid_state_triggers: Array.isArray(inv.grid_state_triggers) ? inv.grid_state_triggers.map(String) : [],
    },
    utility: {
      name: u.name == null ? null : String(u.name),
      export_allowed: TRI(u.export_allowed),
      // a number, "none" (the agreement says no cap), or null (not answered)
      max_export_kw: u.export_allowed === false ? 0 : u.max_export_kw === 'none' ? 'none' : num(u.max_export_kw),
      grid_charge_allowed: TRI(u.grid_charge_allowed),
      export_of_grid_energy_allowed: TRI(u.export_of_grid_energy_allowed),
      // null: not answered (a person decides); 'none': the owner said there are none
      blackout_windows: u.blackout_windows === undefined || u.blackout_windows === null ? null
        : u.blackout_windows === 'none' ? 'none'
        : Array.isArray(u.blackout_windows) && !u.blackout_windows.length ? null // an empty list may be a blank form, not "none"
        : normSchedule(u.blackout_windows, false),
    },
    site: {
      timezone: tz,
      solar_kw: num(s.solar_kw),
      solar_through_inverter: TRI(s.solar_through_inverter),
      service_amps: num(s.service_amps),
      service_volts: s.service_volts ?? null,
      transformer_kva: s.transformer_kva ?? null,
      transformer_kva_source: src,
      homes_on_transformer: meters ?? null,
      meters_on_transformer: meters ?? null,
      other_der_kw: num(s.other_der_kw),
      peak_load_kw: num(s.peak_load_kw),
    },
    confirmed_by_owner_at: input.confirmed_by_owner_at == null ? null : String(input.confirmed_by_owner_at),
    // Hub: each cap input with value, unit and source (see reserve-gate.js computePlantCap), kept so the cap is recomputable.
    limits: input.limits && typeof input.limits === 'object' && !Array.isArray(input.limits) ? JSON.parse(JSON.stringify(input.limits)) : null,
  };
  if (limited === true && kind === 'time_based' && !p.inverter.export_limit_schedule.length) throw new Error('a time-based limit needs its schedule');
  if (p.confirmed_by_owner_at !== null && !Number.isFinite(Date.parse(p.confirmed_by_owner_at))) throw new Error('confirmed_by_owner_at must be a time');
  p.unknown = missingAnswers(p);
  return p;
}

export function missingAnswers(p) {
  const m = [];
  if (p.inverter.rated_ac_kw === null) m.push('inverter.rated_ac_kw');
  if (p.site.solar_kw === null) m.push('site.solar_kw');
  if (p.site.solar_kw > 0 && p.site.solar_through_inverter === 'unknown') m.push('site.solar_through_inverter');
  if (p.inverter.export_limited === 'unknown') m.push('inverter.export_limited');
  if (p.utility.export_allowed === 'unknown') m.push('utility.export_allowed');
  if (p.utility.export_allowed === true && p.utility.max_export_kw === null) m.push('utility.max_export_kw (a number or "none")');
  if (p.utility.grid_charge_allowed === 'unknown') m.push('utility.grid_charge_allowed');
  if (p.utility.grid_charge_allowed !== false && p.utility.export_of_grid_energy_allowed === 'unknown') m.push('utility.export_of_grid_energy_allowed');
  if (p.site.timezone === null) m.push('site.timezone');
  if (p.site.service_amps === null) m.push('site.service_amps');
  if (p.site.service_volts === null) m.push('site.service_volts');
  if (p.utility.blackout_windows === null) m.push('utility.blackout_windows (a schedule or "none")');
  if (p.site.transformer_kva === null && p.site.homes_on_transformer === null) m.push('site.transformer_kva or site.homes_on_transformer');
  if (p.site.homes_on_transformer === null) m.push('site.homes_on_transformer');
  if (p.site.other_der_kw === null) m.push('site.other_der_kw');
  if (p.confirmed_by_owner_at === null) m.push('confirmed_by_owner_at');
  return m;
}

// ---------------------------------------------------------------------------
// "Find it for me": what the hub can fill in or estimate. Estimates are marked
// as such, and the risk check treats them conservatively.
// ---------------------------------------------------------------------------

// Rule of thumb only, not utility data: utilities size residential
// transformers for diversified load, roughly 2.5 to 5 kVA per home. The low
// figure is the largest standard size at or under 2.5 kVA per home (at least
// 5 kVA), which is what the risk check plans around.
export function estimateTransformerKva(homes) {
  if (!Number.isInteger(homes) || homes < 1) return null;
  const lowNeed = homes * 2.5, highNeed = homes * 5;
  const low = [...STANDARD_KVA].reverse().find((k) => k <= lowNeed) ?? STANDARD_KVA[0];
  const typical = STANDARD_KVA.find((k) => k >= highNeed) ?? STANDARD_KVA[STANDARD_KVA.length - 1];
  return { low_kva: low, typical_kva: typical, source: 'estimate',
    basis: `rule of thumb for ${homes} home${homes === 1 ? '' : 's'}: 2.5 to 5 kVA each; check the nameplate or ask the utility` };
}

const maxOf = (a) => { let m = null; for (const x of a) if (m === null || x > m) m = x; return m; };

// readings: [{ measured_at, grid_kw, battery_kw, load_kw }] from the device's
// signed history (grid_kw < 0 is export). Suggests an export limit when exports
// repeatedly flatten at one level, and records the highs the risk check uses.
export function suggestFromReadings(readings, ratedAcKw = null) {
  const ex = [], dis = [], loads = [];
  let nGrid = 0, nBatt = 0;
  for (const r of readings || []) {
    const g = rnum(r && r.grid_kw), b = rnum(r && r.battery_kw), l = rnum(r && r.load_kw);
    if (g !== null) nGrid++;
    if (b !== null) nBatt++;
    if (g !== null && g < 0) ex.push(-g);
    if (b !== null && b < 0) dis.push(-b);
    if (l !== null && l >= 0) loads.push(l);
  }
  // 0, not null, when there are grid or battery readings and none show export or discharge
  const out = { readings: (readings || []).length, recent_max_export_kw: ex.length ? maxOf(ex) : nGrid ? 0 : null,
    recent_max_discharge_kw: dis.length ? maxOf(dis) : nBatt ? 0 : null, peak_load_kw: null, suspected_export_limit_kw: null,
    // how many export readings sit within 0.1 kW of the highest: a limiter shows as many readings flat at its limit
    export_at_max_readings: ex.length ? ex.filter((x) => maxOf(ex) - x <= 0.1).length : 0 };
  if (loads.length >= 288) {
    const s = [...loads].sort((a, b) => a - b);
    out.peak_load_kw = Math.round(s[Math.floor(0.99 * (s.length - 1))] * 1000) / 1000; // 99th percentile, not one spike
  }
  if (ex.length >= 20) {
    const top = out.recent_max_export_kw;
    const near = ex.filter((x) => top - x <= 0.1).length;
    const belowRating = ratedAcKw === null || top < ratedAcKw - 0.5;
    if (near >= Math.max(5, ex.length * 0.1) && belowRating) out.suspected_export_limit_kw = Math.round(top * 1000) / 1000;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Time windows in the site's own time zone
// ---------------------------------------------------------------------------
const FMT = new Map();
function localDayMinute(ms, tz) {
  let f = FMT.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    FMT.set(tz, f);
  }
  const parts = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  return [day, Number(parts.hour) * 60 + Number(parts.minute)];
}
const mins = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
function inEntry(e, day, minute) {
  const a = mins(e.start), z = mins(e.end);
  if (a < z) return e.days.includes(day) && minute >= a && minute < z;
  // crosses midnight: the part after midnight belongs to the day the entry started
  return (e.days.includes(day) && minute >= a) || (e.days.includes((day + 6) % 7) && minute < z);
}
// Every whole minute the window touches, so a partial minute at either end counts.
function minutesOf(startMs, endMs) {
  const out = [];
  for (let t = Math.floor(startMs / 60000) * 60000; t < endMs; t += 60000) out.push(t);
  return out;
}
// Entries of a schedule that any minute of [startMs, endMs) falls in.
export function overlapping(schedule, startMs, endMs, tz) {
  const hit = new Set();
  for (const t of minutesOf(startMs, endMs)) {
    const [d, m] = localDayMinute(t, tz);
    schedule.forEach((e, i) => { if (inEntry(e, d, m)) hit.add(i); });
  }
  return [...hit].map((i) => schedule[i]);
}
// The export a time-based limit allows across the whole window: the loosest
// minute decides, and a minute no entry covers means no limit at all then.
export function scheduledCap(schedule, startMs, endMs, tz) {
  let worst = 0;
  for (const t of minutesOf(startMs, endMs)) {
    const [d, m] = localDayMinute(t, tz);
    const on = schedule.filter((e) => inEntry(e, d, m));
    if (!on.length) return Infinity;
    worst = Math.max(worst, Math.min(...on.map((e) => e.max_export_kw)));
  }
  return worst;
}

// ---------------------------------------------------------------------------
// The risk check
// ---------------------------------------------------------------------------
export const RISK = Object.freeze({
  power_factor: 0.9,            // kW a transformer can carry per kVA, with margin
  neighbor_kw_per_home: 4,      // coincident load per other home (winter heat included)
  default_peak_load_kw: 5,      // own house when no peak is known
  min_peak_load_kw: 2,          // never plan on a house using less than this at peak
  service_continuous: 0.8,      // continuous share of the main breaker
  profile_max_age_days: 400,    // owners reconfirm about once a year
  future_slack_minutes: 5,      // clocks drift; anything later than this is wrong
  reading_max_age_minutes: 15,
  burst_requests_10min: 3,
  max_devices_per_handle_day: 3,
  soc_check_within_minutes: 60,
  out_of_profile_factor: 1.5,
  readings_over_cap_kw: 0.5,
  limit_proof_slack_kw: 0.2,
  limit_proof_readings: 5,
  grid_charge_lookback_hours: 48,
  grid_charge_lookahead_minutes: 15,
});

// Most kW the transformer can safely carry, or null when nothing is known.
export function transformerKw(site, risk = RISK) {
  if (site.transformer_kva !== null) return { kw: site.transformer_kva * risk.power_factor, kva: site.transformer_kva, estimated: false };
  const est = estimateTransformerKva(site.homes_on_transformer);
  if (!est) return null;
  return { kw: est.low_kva * risk.power_factor, kva: est.low_kva, estimated: true };
}

const r3 = (x) => Math.round(x * 1000) / 1000;

/**
 * @param body    the reserve request (handle, device_id, mode, kw, window)
 * @param chk     checkBody's result: { kw, kwh, start_ms, end_ms }
 * @param profile normalizeProfile output, or null if the plant has none
 * @param profileError  set when a stored profile exists but no longer reads
 * @param ctx     what the hub knows from the device's signed readings
 *                (contextFromReadings): { device_id, latest_reading_at, soc,
 *                usable_kwh, reserve_pct, recent_max_export_kw,
 *                recent_max_discharge_kw, export_at_max_readings, peak_load_kw,
 *                grid_charge_seen_48h }
 * @param history from the gate's own tables: { caller_verified,
 *                handle_device_prior_booked, handle_requests_10min,
 *                handle_devices_24h, device_human_since_profile,
 *                device_grid_charge_recent, device_discharge_after }
 */
export function assessRequest({ body, chk, profile, profileError = null, ctx, history, now, risk = RISK }) {
  ctx = ctx && typeof ctx === 'object' ? ctx : {};
  history = history && typeof history === 'object' ? history : {};
  const f = [];
  const add = (verdict, code, detail) => f.push({ verdict, code, detail });
  const kw = chk.kw;
  const count = (x) => (Number.isInteger(x) && x >= 0 ? x : null);

  // Who is asking
  if (history.caller_verified !== true) add('human', 'caller_unverified', `the hub did not confirm that the caller is ${body.handle}`);
  const prior = count(history.handle_device_prior_booked);
  if (prior === null || prior === 0) add('human', 'new_handle_for_plant', `${body.handle} has no earlier booking on this plant`);
  const burst = count(history.handle_requests_10min);
  if (burst === null || burst >= risk.burst_requests_10min) add('human', 'burst', `${burst ?? 'an unknown number of'} earlier requests from ${body.handle} in the last 10 minutes`);
  const devs = count(history.handle_devices_24h);
  if (devs === null || devs >= risk.max_devices_per_handle_day) add('human', 'many_devices', `${body.handle} has asked for ${devs ?? 'an unknown number of'} other plants in 24 hours`);

  // The plant's own data
  if (ctx.device_id !== body.device_id) add('human', 'readings_for_other_plant', 'the readings passed in are not tagged with this plant');
  const at = typeof ctx.latest_reading_at === 'string' ? Date.parse(ctx.latest_reading_at) : NaN;
  if (!Number.isFinite(at) || now - at > risk.reading_max_age_minutes * 60000 || at - now > risk.future_slack_minutes * 60000)
    add('human', 'plant_not_reporting', `no current reading from the plant in the last ${risk.reading_max_age_minutes} minutes`);
  const soc = rnum(ctx.soc), usable = rnum(ctx.usable_kwh), reserve = rnum(ctx.reserve_pct);
  const maxDis = rnum(ctx.recent_max_discharge_kw), maxEx = rnum(ctx.recent_max_export_kw), ctxPeak = rnum(ctx.peak_load_kw);
  const missing = [];
  if (soc === null) missing.push('state of charge');
  if (usable === null || reserve === null) missing.push('battery size and reserve');
  if (maxDis === null) missing.push('recent discharge');
  if (body.mode === 'discharge' && maxEx === null) missing.push('recent export');
  if (missing.length) add('human', 'readings_incomplete', `the plant's readings don't give ${missing.join(', ')}`);
  if (maxDis !== null && kw > maxDis * risk.out_of_profile_factor + 0.5)
    add('human', 'out_of_profile_kw', `${kw} kW is far above this plant's recent highest discharge (${r3(maxDis)} kW)`);
  if (body.mode === 'discharge' && usable !== null && reserve !== null) {
    // Near the window, what is stored now; further out, the most the battery can hold.
    const near = chk.start_ms - now <= risk.soc_check_within_minutes * 60000;
    const stored = near ? (soc === null ? null : ((soc - reserve) / 100) * usable) : ((100 - reserve) / 100) * usable;
    if (stored !== null && stored < chk.kwh)
      add('human', 'not_enough_stored', `${r3(Math.max(0, stored))} kWh ${near ? 'stored' : 'of room'} above the reserve, ${chk.kwh} kWh asked`);
  }

  if (profileError) {
    add('refuse', 'profile_unreadable', `the stored plant profile no longer reads (${profileError}); the owner has to re-enter it`);
    return verdictOf(f);
  }
  if (!profile) {
    add('human', 'no_plant_profile', 'this plant has no signup profile, so its limits are unknown');
    return verdictOf(f);
  }
  const p = profile;
  const conf = p.confirmed_by_owner_at ? Date.parse(p.confirmed_by_owner_at) : NaN;
  if (!Number.isFinite(conf) || conf - now > risk.future_slack_minutes * 60000) add('human', 'profile_unconfirmed', 'the owner has not confirmed the plant profile');
  else if (now - conf > risk.profile_max_age_days * 86400000) add('human', 'profile_stale', 'the owner confirmed the plant profile more than a year ago');
  if (history.device_human_since_profile !== true) add('human', 'profile_new', 'no person has approved a booking on this plant since its profile last changed');

  // The inverter can't do more than its rating
  if (p.inverter.rated_ac_kw === null) add('human', 'inverter_rating_unknown', "the inverter's rated output isn't recorded");
  else if (kw > p.inverter.rated_ac_kw) add('refuse', 'over_inverter_rating', `${kw} kW is above the inverter's rated ${p.inverter.rated_ac_kw} kW`);

  const tz = p.site.timezone;
  const T = transformerKw(p.site, risk);
  const est = T && T.estimated ? ' (estimated from the number of homes; the nameplate kVA would settle it)' : '';
  const homes = p.site.homes_on_transformer;

  if (body.mode === 'discharge') {
    const u = p.utility, inv = p.inverter;
    if (u.blackout_windows === null) add('human', 'blackout_unknown', "it isn't recorded whether the program has hours with no export or discharge");
    else if (u.blackout_windows !== 'none') {
      if (tz === null) add('human', 'timezone_unknown', "the program has hours with no export, and the site's time zone isn't recorded to check them");
      else if (overlapping(u.blackout_windows, chk.start_ms, chk.end_ms, tz).length) add('refuse', 'utility_blackout', 'the window falls in hours the utility program rules out');
    }
    // What the whole site could send out: the battery request plus any solar.
    const solar = p.site.solar_kw;
    let worst;
    if (solar === null || (solar > 0 && p.site.solar_through_inverter === 'unknown')) {
      add('human', 'site_generation_unknown', "the site's solar or other generation isn't recorded, so total export can't be bounded");
      worst = kw;
    } else if (solar > 0 && p.site.solar_through_inverter === true) {
      worst = p.inverter.rated_ac_kw === null ? kw + solar : Math.min(kw + solar, p.inverter.rated_ac_kw);
    } else worst = kw + solar;

    const cap = u.export_allowed === false ? 0
      : u.export_allowed === true && u.max_export_kw === 'none' ? Infinity
      : u.export_allowed === true && typeof u.max_export_kw === 'number' ? u.max_export_kw : null;
    // What the site's own export limiter allows during this window
    let electronic = Infinity;
    if (inv.export_limited === true) {
      if (inv.export_limit_kind === 'continuous') electronic = inv.export_limit_kw;
      else if (inv.export_limit_kind === 'time_based') {
        if (tz === null) add('human', 'timezone_unknown', "the export limit runs on a schedule, and the site's time zone isn't recorded to check it");
        else electronic = scheduledCap(inv.export_limit_schedule, chk.start_ms, chk.end_ms, tz);
      } else if (inv.export_limit_kind === 'grid_state') {
        add('note', 'grid_state_limit', 'the limiter cuts export on grid conditions, so delivery may come in lower');
      }
    }
    if (cap === null) add('human', 'utility_terms_unknown', "it isn't recorded whether the utility agreement allows export, or how much");
    else if (worst > cap) {
      if (electronic <= cap) {
        // Relying on the limiter: it has to be utility-approved, and the readings must show it holding.
        // Proof needs the readings to have pushed against the limit: exports flat at
        // it, repeatedly. No export at all proves nothing (the limiter was never tested).
        const flat = rnum(ctx.export_at_max_readings);
        const proven = inv.export_limit_utility_approved === true && maxEx !== null && maxEx > 0
          && Math.abs(maxEx - electronic) <= risk.limit_proof_slack_kw && flat !== null && flat >= risk.limit_proof_readings;
        if (proven) add('note', 'limiter_holds_export_cap', `the site's limiter holds export to ${electronic} kW, within the agreement's ${cap} kW; the rest can only serve the house`);
        else add('human', 'export_limit_unproven', `this request relies on the site's ${electronic} kW export limiter, which isn't shown utility-approved and holding at its limit in the readings`);
      } else add('refuse', 'utility_export_cap', `up to ${r3(worst)} kW could leave the site, more than the ${cap} kW the utility agreement allows, and nothing on site stops it`);
    }
    if (cap !== null && cap !== Infinity && maxEx !== null && maxEx > cap + risk.readings_over_cap_kw)
      add('human', 'readings_exceed_declared_cap', `the plant's readings show ${r3(maxEx)} kW of export, above the ${cap} kW on record`);
    // Grid energy exported later
    // Booked grid charging (the gate's own table) or grid charging seen in the
    // readings; "no" needs both to say no. The readings only look back from
    // now, so a window further ahead than a few minutes can't rule out the
    // plant's own scheduled grid charging before it.
    const h = history.device_grid_charge_recent, seen = ctx.grid_charge_seen_48h;
    const ahead = chk.start_ms - now > risk.grid_charge_lookahead_minutes * 60000;
    const recent = h === true || seen === true ? true : h === false && seen === false && !ahead ? false : null;
    if (u.grid_charge_allowed === false && (h === true || seen === true))
      add('human', 'grid_charge_against_terms', 'the readings or bookings show grid charging, which the recorded program terms say is not allowed');
    if (cap !== 0 && u.export_of_grid_energy_allowed !== true && u.grid_charge_allowed !== false) {
      if (recent !== false) {
        if (u.export_of_grid_energy_allowed === false && recent === true)
          add('refuse', 'grid_energy_export', `the battery was charged from the grid in the last ${risk.grid_charge_lookback_hours} hours, and the program doesn't allow exporting grid energy`);
        else add('human', 'grid_energy_export_unknown', ahead && h === false && seen === false
          ? 'the window starts later than the readings can vouch for, the battery may be grid-charged before it, and the program does not allow exporting grid energy'
          : 'the battery may hold grid energy, and the program may not allow exporting it');
      }
    }
    // Reverse flow through the transformer, assuming the neighbors use nothing
    const out = Math.min(worst, electronic, cap === null ? worst : cap);
    if (!T) add('human', 'transformer_unknown', "the transformer's size and the homes on it aren't recorded");
    else if (p.site.other_der_kw === null) add('human', 'neighbor_der_unknown', "neighbors' solar on this transformer isn't recorded");
    else if (out + p.site.other_der_kw > T.kw)
      add('human', 'transformer_reverse_flow', `${r3(out)} kW out plus ${r3(p.site.other_der_kw)} kW of neighbors' solar could exceed the transformer's ${r3(T.kw)} kW${est}`);
  } else {
    const u = p.utility;
    if (u.grid_charge_allowed === false) add('refuse', 'utility_no_grid_charge', 'the utility program does not allow charging the battery from the grid');
    else if (u.grid_charge_allowed === 'unknown') add('human', 'utility_terms_unknown', "it isn't recorded whether the program allows grid charging");
    // Charging from the grid ahead of a discharge already booked would export grid energy.
    if (u.grid_charge_allowed !== false && u.export_of_grid_energy_allowed !== true && u.export_allowed !== false) {
      const later = history.device_discharge_after;
      if (later === true && u.export_of_grid_energy_allowed === false)
        add('refuse', 'grid_energy_export', 'a discharge is already booked on this plant after this charge, and the program does not allow exporting grid energy');
      else if (later !== false) add('human', 'grid_energy_export_unknown', 'a discharge may follow this charge, and the program may not allow exporting grid energy');
    }
    const known = [p.site.peak_load_kw, ctxPeak !== null && ctxPeak >= 0 ? ctxPeak : null].filter((x) => x !== null);
    const own = Math.max(risk.min_peak_load_kw, ...(known.length ? known : [risk.default_peak_load_kw]));
    if (!T) add('human', 'transformer_unknown', "the transformer's size and the homes on it aren't recorded");
    else if (homes === null) add('human', 'homes_unknown', "the number of homes on the transformer isn't recorded, so their load can't be allowed for");
    else {
      const neighbors = (homes - 1) * risk.neighbor_kw_per_home;
      if (kw + own + neighbors > T.kw) add('human', 'transformer_load', `${kw} kW of charging on top of about ${r3(own + neighbors)} kW of household load could exceed the transformer's ${r3(T.kw)} kW${est}`);
    }
    if (p.site.service_amps === null || p.site.service_volts === null) add('human', 'service_unknown', 'the size or voltage of the electrical service is not recorded');
    else {
      const svc = (p.site.service_amps * p.site.service_volts * risk.service_continuous) / 1000;
      if (kw + own > svc) add('human', 'service_limit', `${kw} kW of charging plus about ${r3(own)} kW of house load could exceed the ${p.site.service_amps} A service`);
    }
  }
  return verdictOf(f);
}

// Whether grid energy must not be exported on this plant, so the gate's
// booking statement itself keeps a grid charge and a later discharge apart.
// 'forbid' when the terms forbid it; 'unknown' when they don't say.
export function gridEnergyRule(p) {
  if (!p || p.utility.grid_charge_allowed === false || p.utility.export_allowed === false) return 'none';
  return p.utility.export_of_grid_energy_allowed === true ? 'none' : p.utility.export_of_grid_energy_allowed === false ? 'forbid' : 'unknown';
}

function verdictOf(findings) {
  const v = findings.some((x) => x.verdict === 'refuse') ? 'refuse' : findings.some((x) => x.verdict === 'human') ? 'human' : 'auto';
  return { verdict: v, findings };
}

// Whether the readings show the battery charging while the site imports from
// the grid in the last `hours` (so some stored energy may be grid energy).
// true when any such interval is seen; false only when the readings cover the
// whole lookback with no gap longer than `maxGapMin`; null otherwise.
export function gridChargeSeen(rows, now, hours = RISK.grid_charge_lookback_hours, maxGapMin = 15, thresholdKw = 0.1) {
  if (!Number.isFinite(now)) return null;
  const from = now - hours * 3600000;
  const inWin = rows.filter((r) => { const t = Date.parse(r.measured_at); return t >= from - maxGapMin * 60000 && t <= now; });
  for (const r of inWin) {
    const g = rnum(r.grid_kw), b = rnum(r.battery_kw);
    if (g !== null && b !== null && g > thresholdKw && b > thresholdKw && Date.parse(r.measured_at) >= from) return true;
  }
  if (!inWin.length) return null;
  let prev = from;
  for (const r of inWin) {
    const t = Date.parse(r.measured_at);
    if (rnum(r.grid_kw) === null || rnum(r.battery_kw) === null) return null;
    if (t - prev > maxGapMin * 60000) return null;
    prev = Math.max(prev, t);
  }
  return now - prev <= maxGapMin * 60000 ? false : null;
}

// Builds the risk check's ctx from the device's recent readings, as the hub
// stores them (payload fields: measured_at, battery_soc, grid_kw, battery_kw,
// load_kw), and the battery profile it already pins (usable_kwh, reserve_pct).
// Pass a lookback of about a week; the newest reading sets SoC and freshness.
// grid_kw > 0 is import, battery_kw > 0 is charging.
export function contextFromReadings(deviceId, readings, battery = {}, now = Date.now()) {
  const rows = (readings || []).filter((r) => r && typeof r.measured_at === 'string' && Number.isFinite(Date.parse(r.measured_at)))
    .sort((a, b) => Date.parse(a.measured_at) - Date.parse(b.measured_at));
  const last = rows[rows.length - 1] || null;
  const s = suggestFromReadings(rows, null);
  const soc = last ? rnum(last.battery_soc) : null;
  return {
    device_id: deviceId,
    latest_reading_at: last ? last.measured_at : null,
    soc: soc !== null && soc >= 0 && soc <= 100 ? soc : null,
    usable_kwh: rnum(battery.usable_kwh),
    reserve_pct: rnum(battery.reserve_pct),
    recent_max_export_kw: s.recent_max_export_kw,
    recent_max_discharge_kw: s.recent_max_discharge_kw,
    export_at_max_readings: s.export_at_max_readings,
    peak_load_kw: s.peak_load_kw,
    grid_charge_seen_48h: gridChargeSeen(rows, now),
  };
}
