import test from 'node:test';
import assert from 'node:assert/strict';
import { D1Shim, SlowD1Shim } from './d1-shim.mjs';
import {
  normalizeProfile, estimateTransformerKva, contextFromReadings, suggestFromReadings, overlapping, scheduledCap, assessRequest, transformerKw, gridChargeSeen, SIGNUP_QUESTIONS,
} from '../hub/plant-profile.js';
import { gateReserve, savePlantProfile, loadPlantProfile } from '../hub/reserve-gate.js';
import { signHumanApproval, sha256Hex } from '../hub/approval.js';

const NOW = Date.parse('2026-12-07T15:00:00.000Z'); // Monday 9:00 AM in Chicago
const at = (min) => new Date(NOW + min * 60000).toISOString();

const BASE = {
  device_id: 2,
  inverter: { rated_ac_kw: 12, export_limited: false },
  utility: { name: 'Example co-op', export_allowed: true, max_export_kw: 'none', grid_charge_allowed: true, export_of_grid_energy_allowed: false, blackout_windows: 'none' },
  site: { timezone: 'America/Chicago', solar_kw: 0, service_amps: 200, service_volts: 240, transformer_kva: 25, transformer_kva_source: 'nameplate', homes_on_transformer: 4, other_der_kw: 0, peak_load_kw: 6 },
  confirmed_by_owner_at: '2026-12-01T00:00:00.000Z',
};
const merge = (over) => {
  const p = structuredClone(BASE);
  for (const [k, v] of Object.entries(over)) p[k] = typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...p[k], ...v } : v;
  return normalizeProfile(p);
};
const CTX = { device_id: 2, latest_reading_at: at(-2), soc: 80, usable_kwh: 29.5449, reserve_pct: 20, recent_max_export_kw: 4, recent_max_discharge_kw: 6, grid_charge_seen_48h: false };
const HIST = { caller_verified: true, handle_device_prior_booked: 2, handle_requests_10min: 0, handle_devices_24h: 0, device_human_since_profile: true, device_grid_charge_recent: false, device_discharge_after: false };
const body = (o = {}) => ({ handle: 'agent-a', device_id: 2, mode: 'discharge', kw: 2, ...o });
const chk = (o = {}) => ({ kw: 2, kwh: 0.666667, start_ms: NOW + 10 * 60000, end_ms: NOW + 30 * 60000, ...o });
const assess = ({ b = {}, c = {}, profile = normalizeProfile(BASE), profileError = null, ctx = CTX, history = HIST } = {}) =>
  assessRequest({ body: body(b), chk: chk(c), profile, profileError, ctx, history, now: NOW });
const codes = (r) => r.findings.map((x) => x.code);

test('signup questions cover the limits the plant owner named', () => {
  const ids = SIGNUP_QUESTIONS.map((q) => q.id);
  for (const id of ['inverter.export_limited', 'inverter.export_limit_kind', 'site.transformer_kva', 'site.homes_on_transformer', 'utility.export_allowed'])
    assert.ok(ids.includes(id), id);
  assert.ok(SIGNUP_QUESTIONS.find((q) => q.id === 'site.transformer_kva').find_it);
});

test('normalizeProfile: keeps answers, lists blanks, refuses wrong input', () => {
  const p = normalizeProfile(BASE);
  assert.deepEqual(p.unknown, []);
  assert.equal(p.utility.max_export_kw, 'none');
  const blank = normalizeProfile({ device_id: 9 });
  assert.ok(blank.unknown.includes('utility.export_allowed'));
  assert.ok(blank.unknown.includes('site.transformer_kva or site.homes_on_transformer'));
  assert.equal(normalizeProfile({ ...BASE, utility: { export_allowed: false } }).utility.max_export_kw, 0);
  const bad = [
    { inverter: { rated_ac_kw: -1 } },
    { inverter: { export_limited: true } },
    { inverter: { export_limited: true, export_limit_kind: 'sometimes', export_limit_kw: 1 } },
    { inverter: { export_limited: true, export_limit_kind: 'continuous' } },
    { inverter: { export_limited: true, export_limit_kind: 'time_based', export_limit_schedule: [] } },
    { inverter: { export_limited: true, export_limit_kind: 'time_based', export_limit_schedule: [{ days: [7], start: '16:00', end: '21:00', max_export_kw: 1 }] } },
    { site: { timezone: 'Mars/Olympus' } },
    { site: { homes_on_transformer: 0 } },
    { utility: { max_export_kw: 'lots' } },
    { device_id: '2' },
    { inverter: { rated_ac_kw: 7600 } },                                    // watts, not kW
    { site: { transformer_kva: 30 } },                                      // not a standard size
    { site: { service_volts: 120 } },
    { site: { transformer_kva_source: 'guess' } },
    { utility: { blackout_windows: [{ days: [1], start: 900, end: 1000 }] } }, // times must be "HH:MM" strings
    { utility: { blackout_windows: [{ days: [1], start: '9:00', end: '10:00' }] } },
  ];
  for (const b of bad) assert.throws(() => normalizeProfile({ ...BASE, ...b }), Error, JSON.stringify(b));
});

test('transformer estimate is conservative and labeled', () => {
  assert.deepEqual([estimateTransformerKva(4).low_kva, estimateTransformerKva(4).typical_kva], [10, 25]);
  assert.deepEqual([estimateTransformerKva(8).low_kva, estimateTransformerKva(8).typical_kva], [15, 50]);
  assert.equal(estimateTransformerKva(1).low_kva, 5);
  assert.equal(estimateTransformerKva(0), null);
  assert.match(estimateTransformerKva(3).basis, /rule of thumb/);
  const t = transformerKw(normalizeProfile({ ...BASE, site: { ...BASE.site, transformer_kva: null, transformer_kva_source: null, homes_on_transformer: 6 } }).site);
  assert.deepEqual(t, { kw: 13.5, kva: 15, estimated: true });
});

test('suggestFromReadings: spots a flat export limit and the highs', () => {
  const flat = Array.from({ length: 60 }, (_, i) => ({ grid_kw: i % 3 ? -5 : -2.1, battery_kw: -3, load_kw: 1 }));
  const s = suggestFromReadings(flat, 12);
  assert.equal(s.suspected_export_limit_kw, 5);
  assert.equal(s.recent_max_export_kw, 5);
  assert.equal(s.recent_max_discharge_kw, 3);
  const spread = Array.from({ length: 60 }, (_, i) => ({ grid_kw: -(i / 10) }));
  assert.equal(suggestFromReadings(spread, 12).suspected_export_limit_kw, null);
  // a site that never exports reports 0, not "unknown"
  assert.equal(suggestFromReadings([{ grid_kw: 1, battery_kw: 0 }]).recent_max_export_kw, 0);
  assert.equal(suggestFromReadings([{ load_kw: 1 }]).recent_max_export_kw, null);
  assert.equal(suggestFromReadings(flat, 5.2).suspected_export_limit_kw, null); // that's the rating, not a limit
  const loads = Array.from({ length: 300 }, (_, i) => ({ load_kw: i === 0 ? 40 : 2 + (i % 10) / 10 }));
  assert.ok(suggestFromReadings(loads).peak_load_kw < 3); // one spike doesn't set the peak
});

test('schedules use the site clock, across midnight too', () => {
  const peak = [{ days: [1, 2, 3, 4, 5], start: '16:00', end: '21:00' }];
  const t = (iso) => Date.parse(iso);
  // 4:30 PM CST Monday = 22:30Z
  assert.equal(overlapping(peak, t('2026-12-07T22:30:00Z'), t('2026-12-07T22:50:00Z'), 'America/Chicago').length, 1);
  assert.equal(overlapping(peak, t('2026-12-07T15:00:00Z'), t('2026-12-07T15:20:00Z'), 'America/Chicago').length, 0);
  assert.equal(overlapping(peak, t('2026-12-06T22:30:00Z'), t('2026-12-06T22:50:00Z'), 'America/Chicago').length, 0); // Sunday
  const night = [{ days: [5], start: '22:00', end: '02:00' }]; // Friday night into Saturday
  assert.equal(overlapping(night, t('2026-12-12T07:30:00Z'), t('2026-12-12T07:40:00Z'), 'America/Chicago').length, 1); // Sat 1:30 AM
  assert.equal(overlapping(night, t('2026-12-13T07:30:00Z'), t('2026-12-13T07:40:00Z'), 'America/Chicago').length, 0); // Sun 1:30 AM
});

test('a request inside every limit needs no person', () => {
  const r = assess();
  assert.equal(r.verdict, 'auto', JSON.stringify(r.findings));
});

test('odd requests go to a person', () => {
  assert.deepEqual(codes(assess({ history: { ...HIST, handle_device_prior_booked: 0 } })), ['new_handle_for_plant']);
  assert.deepEqual(codes(assess({ history: { ...HIST, caller_verified: false } })), ['caller_unverified']);
  assert.ok(codes(assess({ history: {} })).includes('burst')); // unknown counts are not zero
  assert.ok(codes(assess({ ctx: { ...CTX, device_id: 3 } })).includes('readings_for_other_plant'));
  assert.ok(codes(assess({ ctx: { ...CTX, latest_reading_at: at(10) } })).includes('plant_not_reporting')); // from the future
  assert.ok(codes(assess({ ctx: { ...CTX, soc: null } })).includes('readings_incomplete'));
  assert.equal(assess({ ctx: { ...CTX, soc: '80' } }).verdict, 'auto'); // bridges send numeric strings
  assert.ok(codes(assess({ history: { ...HIST, handle_requests_10min: 3 } })).includes('burst'));
  assert.ok(codes(assess({ history: { ...HIST, handle_devices_24h: 3 } })).includes('many_devices'));
  assert.ok(codes(assess({ ctx: { ...CTX, latest_reading_at: at(-20) } })).includes('plant_not_reporting'));
  assert.ok(codes(assess({ ctx: {} })).includes('plant_not_reporting'));
  assert.ok(codes(assess({ b: { kw: 10 }, c: { kw: 10, kwh: 3 }, ctx: { ...CTX, recent_max_discharge_kw: 2 } })).includes('out_of_profile_kw'));
  assert.ok(codes(assess({ ctx: { ...CTX, soc: 21 } })).includes('not_enough_stored'));
  for (const r of [assess({ history: { ...HIST, handle_device_prior_booked: 0 } }), assess({ ctx: { ...CTX, soc: 21 } })]) assert.equal(r.verdict, 'human');
});

test('missing or old profile goes to a person', () => {
  assert.deepEqual(codes(assess({ profile: null })), ['no_plant_profile']);
  const bad = assess({ profile: null, profileError: 'bad JSON' });
  assert.equal(bad.verdict, 'refuse');
  assert.ok(codes(bad).includes('profile_unreadable'));
  assert.ok(codes(assess({ history: { ...HIST, device_human_since_profile: false } })).includes('profile_new'));
  assert.ok(codes(assess({ profile: merge({ confirmed_by_owner_at: '2027-06-01T00:00:00Z' }) })).includes('profile_unconfirmed')); // future
  assert.ok(codes(assess({ profile: merge({ confirmed_by_owner_at: null }) })).includes('profile_unconfirmed'));
  assert.ok(codes(assess({ profile: merge({ confirmed_by_owner_at: '2025-01-01T00:00:00Z' }) })).includes('profile_stale'));
  assert.ok(codes(assess({ profile: merge({ utility: { export_allowed: 'unknown' } }) })).includes('utility_terms_unknown'));
  assert.ok(codes(assess({ profile: merge({ utility: { max_export_kw: null } }) })).includes('utility_terms_unknown'));
});

test('utility terms: refuse what breaks them unless the inverter holds the line', () => {
  const quiet = { ...CTX, recent_max_export_kw: 1 };
  let r = assess({ profile: merge({ utility: { export_allowed: false } }) });
  assert.equal(r.verdict, 'refuse');
  assert.ok(codes(r).includes('utility_export_cap'));
  const zeroLim = { export_limited: true, export_limit_kind: 'continuous', export_limit_kw: 0 };
  // a limiter the utility hasn't approved can't be relied on without a person
  r = assess({ profile: merge({ utility: { export_allowed: false }, inverter: zeroLim }), ctx: { ...CTX, recent_max_export_kw: 0 } });
  assert.deepEqual(codes(r), ['export_limit_unproven']);
  const zero = merge({ utility: { export_allowed: false }, inverter: { ...zeroLim, export_limit_utility_approved: true } });
  // readings with no export never tested the limiter, so they prove nothing
  assert.deepEqual(codes(assess({ profile: zero, ctx: { ...CTX, recent_max_export_kw: 0, export_at_max_readings: 0 } })), ['export_limit_unproven']);
  // a utility-approved 1 kW limiter whose exports sit flat at 1 kW, again and again, holds a 1 kW cap
  const one = merge({ utility: { max_export_kw: 1 }, inverter: { export_limited: true, export_limit_kind: 'continuous', export_limit_kw: 1, export_limit_utility_approved: true } });
  r = assess({ profile: one, ctx: { ...CTX, recent_max_export_kw: 1, export_at_max_readings: 30 } });
  assert.equal(r.verdict, 'auto', JSON.stringify(r.findings));
  assert.ok(codes(r).includes('limiter_holds_export_cap'));
  assert.ok(codes(assess({ profile: one, ctx: { ...CTX, recent_max_export_kw: 1, export_at_max_readings: 2 } })).includes('export_limit_unproven'));
  assert.ok(codes(assess({ profile: one, ctx: { ...CTX, recent_max_export_kw: 0.3, export_at_max_readings: 30 } })).includes('export_limit_unproven'));
  // the same plant whose readings show export: the limiter isn't holding
  const leaky = codes(assess({ profile: zero }));
  assert.ok(leaky.includes('readings_exceed_declared_cap') && leaky.includes('export_limit_unproven'), leaky.join());
  assert.equal(assess({ profile: merge({ utility: { max_export_kw: 3 } }), ctx: quiet }).verdict, 'auto');
  assert.equal(assess({ profile: merge({ utility: { max_export_kw: 1 } }), ctx: quiet }).verdict, 'refuse');
  // a time-based limit counts only while it's on
  const tb = { export_limited: true, export_limit_kind: 'time_based', export_limit_utility_approved: true,
    export_limit_schedule: [{ days: [1], start: '08:00', end: '12:00', max_export_kw: 1 }] };
  const flat1 = { ...CTX, recent_max_export_kw: 1, export_at_max_readings: 30 };
  assert.equal(assess({ profile: merge({ utility: { max_export_kw: 1 }, inverter: tb }), ctx: flat1 }).verdict, 'auto');
  // a limit that ends partway through the window doesn't cover it: 9:10 to 9:30 against a limit until 9:20
  const part = { ...tb, export_limit_schedule: [{ days: [1], start: '08:00', end: '09:20', max_export_kw: 1 }] };
  r = assess({ profile: merge({ utility: { max_export_kw: 1 }, inverter: part }), ctx: flat1 });
  assert.equal(r.verdict, 'refuse', JSON.stringify(r.findings));
  assert.equal(scheduledCap(part.export_limit_schedule, NOW + 10 * 60000, NOW + 30 * 60000, 'America/Chicago'), Infinity);
  // a partial minute at the end counts too
  const edge = { ...tb, export_limit_schedule: [{ days: [1], start: '08:00', end: '09:30', max_export_kw: 1 }] };
  assert.equal(scheduledCap(edge.export_limit_schedule, NOW + 10 * 60000, NOW + 30 * 60000 + 1000, 'America/Chicago'), Infinity);
  assert.equal(scheduledCap(edge.export_limit_schedule, NOW + 10 * 60000, NOW + 30 * 60000, 'America/Chicago'), 1);
  const later = { start_ms: Date.parse('2026-12-07T20:00:00Z'), end_ms: Date.parse('2026-12-07T20:20:00Z') }; // 2 PM
  assert.equal(assess({ c: later, profile: merge({ utility: { max_export_kw: 1 }, inverter: tb }), ctx: flat1 }).verdict, 'refuse');
  // blackout hours
  r = assess({ profile: merge({ utility: { blackout_windows: [{ days: [1], start: '09:00', end: '10:00' }] } }) });
  assert.ok(codes(r).includes('utility_blackout'));
  assert.equal(r.verdict, 'refuse');
  // readings that contradict the cap on record
  r = assess({ profile: merge({ utility: { max_export_kw: 3 } }), ctx: { ...CTX, recent_max_export_kw: 5 } });
  assert.ok(codes(r).includes('readings_exceed_declared_cap'));
  // grid-state limits: book, but say delivery may come in lower
  r = assess({ profile: merge({ inverter: { export_limited: true, export_limit_kind: 'grid_state', export_limit_kw: 0 } }) });
  assert.equal(r.verdict, 'auto');
  assert.ok(codes(r).includes('grid_state_limit'));
  // blackout hours apply to discharge only
  assert.equal(assess({ b: { mode: 'ac_charge' }, profile: merge({ utility: { blackout_windows: [{ days: [1], start: '09:00', end: '10:00' }] } }) }).verdict, 'auto');
});

test("the site's own solar counts toward what can leave it", () => {
  const capped = { utility: { max_export_kw: 3 } };
  // 2 kW from the battery plus 5 kW of solar on its own inverter
  let r = assess({ profile: merge({ ...capped, site: { solar_kw: 5, solar_through_inverter: false } }) });
  assert.equal(r.verdict, 'refuse');
  assert.ok(codes(r).includes('utility_export_cap'));
  // solar through the same 3 kW inverter can't push the site past 3 kW
  r = assess({ profile: merge({ ...capped, inverter: { rated_ac_kw: 3 }, site: { solar_kw: 5, solar_through_inverter: true } }), ctx: { ...CTX, recent_max_export_kw: 3 } });
  assert.equal(r.verdict, 'auto', JSON.stringify(r.findings));
  r = assess({ profile: merge({ ...capped, inverter: { rated_ac_kw: 4 }, site: { solar_kw: 5, solar_through_inverter: true } }), ctx: { ...CTX, recent_max_export_kw: 3 } });
  assert.equal(r.verdict, 'refuse');
  assert.ok(codes(assess({ profile: merge({ site: { solar_kw: null } }) })).includes('site_generation_unknown'));
  assert.ok(codes(assess({ profile: merge({ site: { solar_kw: 5 } }) })).includes('site_generation_unknown'));
});

test('grid energy exported later: refuse when the program forbids it and the battery was grid-charged', () => {
  let r = assess({ history: { ...HIST, device_grid_charge_recent: true } });
  assert.equal(r.verdict, 'refuse');
  assert.ok(codes(r).includes('grid_energy_export'));
  r = assess({ ctx: { ...CTX, grid_charge_seen_48h: true } });
  assert.equal(r.verdict, 'refuse');
  assert.deepEqual(codes(assess({ ctx: { ...CTX, grid_charge_seen_48h: null } })), ['grid_energy_export_unknown']);
  assert.ok(codes(assess({ profile: merge({ utility: { export_of_grid_energy_allowed: 'unknown' } }), history: { ...HIST, device_grid_charge_recent: true } })).includes('grid_energy_export_unknown'));
  // allowed, or no grid charging at all: nothing to check
  assert.equal(assess({ profile: merge({ utility: { export_of_grid_energy_allowed: true } }), ctx: { ...CTX, grid_charge_seen_48h: true } }).verdict, 'auto');
  assert.equal(assess({ profile: merge({ utility: { grid_charge_allowed: false } }), ctx: { ...CTX, grid_charge_seen_48h: null } }).verdict, 'auto');
});

test('grid energy: windows further out, charges before a booked discharge, and charging against the terms', () => {
  // 40 minutes out: the readings can't rule out the plant's own grid charging before then
  assert.deepEqual(codes(assess({ c: { start_ms: NOW + 40 * 60000, end_ms: NOW + 60 * 60000 } })), ['grid_energy_export_unknown']);
  assert.equal(assess({ c: { start_ms: NOW + 40 * 60000, end_ms: NOW + 60 * 60000 }, profile: merge({ utility: { export_of_grid_energy_allowed: true } }) }).verdict, 'auto');
  const ac = { b: { mode: 'ac_charge' } };
  let r = assess({ ...ac, history: { ...HIST, device_discharge_after: true } });
  assert.equal(r.verdict, 'refuse');
  assert.ok(codes(r).includes('grid_energy_export'));
  assert.ok(codes(assess({ ...ac, history: { ...HIST, device_discharge_after: undefined } })).includes('grid_energy_export_unknown'));
  r = assess({ profile: merge({ utility: { grid_charge_allowed: false } }), ctx: { ...CTX, grid_charge_seen_48h: true } });
  assert.deepEqual(codes(r), ['grid_charge_against_terms']);
});

test('unanswered blackout hours and service voltage go to a person, never "none" or 240 V', () => {
  const p = normalizeProfile({ ...BASE, utility: { ...BASE.utility, blackout_windows: undefined }, site: { ...BASE.site, service_volts: undefined } });
  assert.ok(p.unknown.includes('utility.blackout_windows (a schedule or "none")'));
  assert.ok(p.unknown.includes('site.service_volts'));
  // an empty list may be a blank form: unanswered, not "none"
  assert.equal(normalizeProfile({ ...BASE, utility: { ...BASE.utility, blackout_windows: [] } }).utility.blackout_windows, null);
  assert.equal(normalizeProfile(normalizeProfile(BASE)).utility.blackout_windows, 'none'); // survives a save and load
  assert.ok(codes(assess({ profile: p })).includes('blackout_unknown'));
  assert.ok(codes(assess({ b: { mode: 'ac_charge' }, profile: p })).includes('service_unknown'));
});

test('not enough room in the battery for a window further out', () => {
  // 29.5 kWh with a 20% reserve holds at most 23.6 kWh above it; a far window asking more goes to a person
  const far = { start_ms: NOW + 120 * 60000, end_ms: NOW + 180 * 60000 };
  assert.ok(codes(assess({ c: { ...far, kw: 2, kwh: 2 }, ctx: { ...CTX, usable_kwh: 1.5 } })).includes('not_enough_stored'));
  assert.ok(!codes(assess({ c: { ...far, kw: 2, kwh: 2 } })).includes('not_enough_stored'));
});

test('gridChargeSeen: measured from the readings, unknown when they have gaps', () => {
  const rows = (fn) => Array.from({ length: 48 * 12 + 1 }, (_, i) => ({ measured_at: at(-i * 5), ...fn(i) })).reverse();
  assert.equal(gridChargeSeen(rows(() => ({ grid_kw: 0.5, battery_kw: -1 })), NOW), false);
  assert.equal(gridChargeSeen(rows((i) => ({ grid_kw: 2, battery_kw: i === 100 ? 1.5 : -1 })), NOW), true);
  const gappy = rows(() => ({ grid_kw: 0.5, battery_kw: -1 })).filter((_, i) => i < 200 || i > 210);
  assert.equal(gridChargeSeen(gappy, NOW), null);
  assert.equal(gridChargeSeen(rows(() => ({ grid_kw: 0.5, battery_kw: -1 })).slice(0, -5), NOW), null); // stops 25 minutes ago
  assert.equal(gridChargeSeen([], NOW), null);
});

test('inverter rating', () => {
  assert.equal(assess({ profile: merge({ inverter: { rated_ac_kw: 1.5 } }) }).verdict, 'refuse');
  assert.ok(codes(assess({ profile: merge({ inverter: { rated_ac_kw: null } }) })).includes('inverter_rating_unknown'));
});

test('transformer: over its size goes to a person', () => {
  let r = assess({ profile: merge({ site: { transformer_kva: 10, other_der_kw: 8 } }) });
  assert.ok(codes(r).includes('transformer_reverse_flow'));
  assert.equal(r.verdict, 'human');
  r = assess({ profile: merge({ site: { transformer_kva: null, transformer_kva_source: null, homes_on_transformer: null } }) });
  assert.ok(codes(r).includes('transformer_unknown'));
  r = assess({ profile: merge({ site: { transformer_kva: null, transformer_kva_source: null, homes_on_transformer: 6, other_der_kw: 12 } }) });
  const f = r.findings.find((x) => x.code === 'transformer_reverse_flow');
  assert.match(f.detail, /estimated/);
  // an export cap held by the inverter limits what can flow back
  r = assess({ profile: merge({ site: { transformer_kva: 10, other_der_kw: 8 }, inverter: { export_limited: true, export_limit_kind: 'continuous', export_limit_kw: 0.5 } }) });
  assert.ok(!codes(r).includes('transformer_reverse_flow'), JSON.stringify(r.findings));
  assert.ok(codes(assess({ profile: merge({ site: { other_der_kw: null } }) })).includes('neighbor_der_unknown'));
});

test('grid charging: program terms, transformer and service', () => {
  const ac = { b: { mode: 'ac_charge' } };
  assert.equal(assess(ac).verdict, 'auto', JSON.stringify(assess(ac).findings));
  assert.equal(assess({ ...ac, profile: merge({ utility: { grid_charge_allowed: false } }) }).verdict, 'refuse');
  assert.ok(codes(assess({ ...ac, profile: merge({ utility: { grid_charge_allowed: 'unknown' } }) })).includes('utility_terms_unknown'));
  // 8 homes: 21 kW of neighbors + 6 kW own + 2 kW > 22.5 kW
  assert.ok(codes(assess({ ...ac, profile: merge({ site: { homes_on_transformer: 8 } }) })).includes('transformer_load'));
  // a 30 A service can't carry 2 kW on top of a 6 kW house
  assert.ok(codes(assess({ ...ac, profile: merge({ site: { service_amps: 30 } }) })).includes('service_limit'));
  // 208 V service carries less: 40 A at 208 V is 6.7 kW continuous, short of 2 + 6
  assert.ok(codes(assess({ ...ac, profile: merge({ site: { service_amps: 40, service_volts: 208 } }) })).includes('service_limit'));
  assert.ok(codes(assess({ ...ac, profile: merge({ site: { transformer_kva: 25, homes_on_transformer: null } }) })).includes('homes_unknown'));
});

// ---------------------------------------------------------------------------
// The gate with a stored profile
// ---------------------------------------------------------------------------
const KEY = 'k'.repeat(40);
const ENV = { APFA_DISPATCH_ENABLED: 'true', APFA_AUTO_APPROVE: 'true', BOOKING_MCP_APPROVAL_KEY: KEY };
let n = 0;
async function req({ handle = 'agent-a', device_id = 2, kw = 1, start = 10, minutes = 20, approve = false, rid, caller } = {}) {
  const b = { handle, device_id, mode: 'discharge', kw, window_start: at(start), window_end: at(start + minutes), mcp_request_id: rid || `auto-${++n}-xxxx` };
  const text = JSON.stringify(b);
  const tok = approve ? await signHumanApproval({ request_id: b.mcp_request_id, handle, approved_by: 'approver', approved_at: at(0), expires_at: at(60), body_sha256: await sha256Hex(text) }, KEY) : null;
  return { bodyText: text, approvalHeader: tok, callerHandle: caller === undefined ? handle : caller };
}
const ctxFor = (r) => ({ ...CTX, device_id: JSON.parse(r.bodyText).device_id });
const gate = (db, r, env = ENV, ctx = ctxFor(r), now = NOW) => gateReserve({ ...r, env, db, now, ctx });
// Gate tests book windows 10 to 200 minutes out; with grid-energy export allowed, those can go through
// automatically (with it forbidden, only windows within 15 minutes can: see the grid-energy tests).
const GB = { ...BASE, utility: { ...BASE.utility, export_of_grid_energy_allowed: true } };
const save = (db, p = GB, o = {}) => savePlantProfile(db, p, { now: NOW, ownerConfirmed: true, ...o });

test('gate: first booking needs a person, later ones inside the limits go through', async () => {
  const db = new D1Shim();
  await save(db);
  assert.equal((await loadPlantProfile(db, 2)).profile.device_id, 2);
  let g = await gate(db, await req());
  assert.equal(g.code, 'needs_human_approval');
  assert.match(g.reason, /no earlier booking/);
  g = await gate(db, await req({ approve: true }));
  assert.equal(g.ok, true);
  assert.equal(g.approved, 'human');
  g = await gate(db, await req({ start: 40 }));
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(g.approved, 'auto');
  assert.equal(g.approval, null);
  // the same request id can't book twice (eleven minutes on, so it isn't a burst)
  const again = await req({ start: 70, rid: g.request_id });
  assert.equal((await gate(db, again, ENV, CTX, NOW + 11 * 60000)).code, 'approval_used');
  const log = await db.prepare('SELECT outcome FROM apfa_gate_requests ORDER BY id').bind().all();
  assert.deepEqual(log.results.map((x) => x.outcome), ['needs_human', 'booked_human', 'booked_auto', 'caps']);
});

test('gate: automatic approval is off unless switched on', async () => {
  const db = new D1Shim();
  await save(db);
  await gate(db, await req({ approve: true }));
  const g = await gate(db, await req({ start: 40 }), { ...ENV, APFA_AUTO_APPROVE: 'yes' });
  assert.equal(g.code, 'needs_human_approval');
  assert.ok(g.findings.some((x) => x.code === 'auto_approve_off'));
});

test('gate: a refusal stands even with an approval', async () => {
  const db = new D1Shim();
  await save(db, { ...GB, utility: { ...GB.utility, export_allowed: false } });
  const g = await gate(db, await req({ approve: true }));
  assert.equal(g.ok, false);
  assert.equal(g.status, 422);
  assert.equal(g.code, 'utility_export_cap');
});

test('gate: no profile, stale readings or a burst all need a person', async () => {
  const db = new D1Shim();
  assert.equal((await gate(db, await req())).code, 'needs_human_approval'); // no profile
  await save(db);
  await gate(db, await req({ approve: true }));
  assert.equal((await gate(db, await req({ start: 40 }), ENV, { ...CTX, latest_reading_at: at(-60) })).code, 'needs_human_approval');
  // three more tries in ten minutes make a burst, refused ones included
  await gate(db, await req({ start: 70, kw: 99 }));
  const g = await gate(db, await req({ start: 100 }));
  assert.equal(g.code, 'needs_human_approval');
  assert.ok(g.findings.some((x) => x.code === 'burst'), JSON.stringify(g.findings));
});

test('gate: fleet caps still hold on the automatic path', async () => {
  const db = new D1Shim();
  await save(db);
  await save(db, { ...GB, device_id: 3 });
  await gate(db, await req({ approve: true, kw: 2 }));
  await gate(db, await req({ approve: true, kw: 0.5, device_id: 3, start: 200, handle: 'agent-a' }));
  const g = await gate(db, await req({ kw: 2, device_id: 3, start: 15 })); // 2 + 2 kW > 3 kW fleet ceiling
  assert.equal(g.code, 'cap_global_kw', JSON.stringify(g));
});

test('gate: the caller has to be the handle in the body', async () => {
  const db = new D1Shim();
  await save(db);
  await gate(db, await req({ approve: true }));
  assert.equal((await gate(db, await req({ start: 40, caller: 'agent-b' }))).code, 'handle_mismatch');
  const g = await gate(db, await req({ start: 40, caller: null }));
  assert.equal(g.code, 'needs_human_approval');
  assert.deepEqual(g.findings.map((x) => x.code), ['caller_unverified']);
});

test('gate: a booking by one handle does not vouch for another on the same plant', async () => {
  const db = new D1Shim();
  await save(db);
  await gate(db, await req({ approve: true }));
  const g = await gate(db, await req({ start: 40, handle: 'agent-b' }));
  assert.equal(g.code, 'needs_human_approval');
  assert.ok(g.findings.some((x) => x.code === 'new_handle_for_plant'));
});

test('gate: the server, not the form, marks a profile confirmed; a changed profile needs a person again', async () => {
  const db = new D1Shim();
  const p = await save(db, { ...GB, confirmed_by_owner_at: '2026-12-01T00:00:00.000Z' }, { ownerConfirmed: false });
  assert.equal(p.confirmed_by_owner_at, null);
  await gate(db, await req({ approve: true }));
  let g = await gate(db, await req({ start: 40 }));
  assert.ok(g.findings.some((x) => x.code === 'profile_unconfirmed'), JSON.stringify(g.findings));
  await save(db, GB, { now: NOW + 1000 });
  g = await gate(db, await req({ start: 70 }));
  assert.deepEqual(g.findings.map((x) => x.code), ['profile_new']);
});

test('gate: a stored profile that no longer reads is refused, even with an approval', async () => {
  const db = new D1Shim();
  await save(db);
  await db.prepare("UPDATE apfa_plant_profiles SET profile = '{not json' WHERE device_id = 2").bind().run();
  const g = await gate(db, await req({ approve: true }));
  assert.equal(g.status, 422);
  assert.equal(g.code, 'profile_unreadable');
});

test('gate: grid charging booked through the gate counts before a discharge, in either order', async () => {
  const db = new D1Shim();
  await save(db, BASE);
  const b = { handle: 'agent-a', device_id: 2, mode: 'ac_charge', kw: 1, window_start: at(10), window_end: at(20), mcp_request_id: 'charge-1-xxxx' };
  const text = JSON.stringify(b);
  const tok = await signHumanApproval({ request_id: b.mcp_request_id, handle: 'agent-a', approved_by: 'approver', approved_at: at(0), expires_at: at(60), body_sha256: await sha256Hex(text) }, KEY);
  assert.equal((await gate(db, { bodyText: text, approvalHeader: tok, callerHandle: 'agent-a' })).ok, true);
  const g = await gate(db, await req({ start: 40, approve: true }));
  assert.equal(g.code, 'grid_energy_export');
  // discharge first, then a grid charge before it
  const db2 = new D1Shim();
  await save(db2, BASE);
  assert.equal((await gate(db2, await req({ start: 300, approve: true }))).ok, true);
  const c2 = { ...b, mcp_request_id: 'charge-2-xxxx', window_start: at(120), window_end: at(140) };
  const t2 = JSON.stringify(c2);
  const k2 = await signHumanApproval({ request_id: c2.mcp_request_id, handle: 'agent-a', approved_by: 'approver', approved_at: at(0), expires_at: at(60), body_sha256: await sha256Hex(t2) }, KEY);
  assert.equal((await gate(db2, { bodyText: t2, approvalHeader: k2, callerHandle: 'agent-a' })).code, 'grid_energy_export');
});

test('gate: a grid charge and a discharge racing each other cannot both book when grid energy may not be exported', async () => {
  const db = new SlowD1Shim();
  await save(db, BASE);
  // a person approves one grid charge for this handle, ten hours out (after both racing windows)
  const cb = { handle: 'agent-a', device_id: 2, mode: 'ac_charge', kw: 1, window_start: at(600), window_end: at(620), mcp_request_id: 'first-charge-xxxx' };
  const t0 = JSON.stringify(cb);
  const k0 = await signHumanApproval({ request_id: cb.mcp_request_id, handle: 'agent-a', approved_by: 'approver', approved_at: at(0), expires_at: at(60), body_sha256: await sha256Hex(t0) }, KEY);
  assert.equal((await gate(db, { bodyText: t0, approvalHeader: k0, callerHandle: 'agent-a' })).ok, true);
  // then a charge at minutes 3.5 to 8 and a discharge at 9 to 14 arrive together; each risk check alone passes
  const dis = await req({ start: 9, minutes: 5 });
  const race = { ...cb, window_start: at(3.5), window_end: at(8), mcp_request_id: 'race-charge-xxxx' };
  assert.equal(assess({ b: { mode: 'ac_charge' }, c: { kw: 1, kwh: 0.075, start_ms: NOW + 3.5 * 60000, end_ms: NOW + 8 * 60000 } }).verdict, 'auto');
  const both = await Promise.all([gate(db, dis), gate(db, { bodyText: JSON.stringify(race), approvalHeader: null, callerHandle: 'agent-a' })]);
  assert.equal(both.filter((g) => g.ok).length, 1, JSON.stringify(both));
  // a charge booked after a discharge doesn't count against it
  const db2 = new D1Shim();
  await save(db2, BASE);
  const c3 = { ...cb, mcp_request_id: 'late-charge-xxxx', window_start: at(300), window_end: at(320) };
  const t3 = JSON.stringify(c3);
  const k3 = await signHumanApproval({ request_id: c3.mcp_request_id, handle: 'agent-a', approved_by: 'approver', approved_at: at(0), expires_at: at(60), body_sha256: await sha256Hex(t3) }, KEY);
  assert.equal((await gate(db2, { bodyText: t3, approvalHeader: k3, callerHandle: 'agent-a' })).ok, true);
  const g = await gate(db2, await req({ start: 9, minutes: 5, approve: true }));
  assert.notEqual(g.code, 'grid_energy_export', JSON.stringify(g));
});

test('gate: a stored profile edited outside the signup, or of another version, is refused', async () => {
  const db = new D1Shim();
  await save(db);
  await db.prepare("UPDATE apfa_plant_profiles SET profile = replace(profile, '\"rated_ac_kw\":12', '\"rated_ac_kw\":40') WHERE device_id = 2").bind().run();
  assert.equal((await gate(db, await req({ approve: true }))).code, 'profile_unreadable');
});

test('contextFromReadings: newest reading sets SoC and freshness', () => {
  const rows = [
    { measured_at: at(-3), battery_soc: 70, grid_kw: -2, battery_kw: -2.5, load_kw: 0.5 },
    { measured_at: at(-8), battery_soc: 72, grid_kw: -4, battery_kw: -4.5, load_kw: 0.5 },
    { measured_at: 'not a time', battery_soc: 1 },
  ];
  const c = contextFromReadings(2, rows, { usable_kwh: 29.5449, reserve_pct: 20 }, NOW);
  assert.deepEqual(c, { device_id: 2, latest_reading_at: at(-3), soc: 70, usable_kwh: 29.5449, reserve_pct: 20, recent_max_export_kw: 4, recent_max_discharge_kw: 4.5, export_at_max_readings: 1, peak_load_kw: null, grid_charge_seen_48h: null });
  assert.equal(contextFromReadings(2, []).latest_reading_at, null);
  assert.equal(contextFromReadings(2, [{ measured_at: at(-1), battery_soc: 140 }]).soc, null); // not a percentage
});
