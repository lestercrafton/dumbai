// Copied from the proofs bundle 2026-12-05b. Hub edits (plant owner's rules, Dec 5 2026):
//  - no human approval for a dispatch. Approval tokens are not read; a request the risk check
//    would send to a person is refused with its reasons instead (fail safe, no human bottleneck).
//    'new_handle_for_plant' and 'profile_new' are informational: the owner's confirmed signup is the human step.
//  - per-plant kW cap = min(system continuous AC output, service kW, transformer kVA / meters
//    on the transformer, any utility limit over any time window, optional grid-congestion limit).
//    kWh follows from that cap and the window; the fleet cap is the sum of plant caps.
// Reserve gate for the hub's POST /v1/hub/dispatch/reserve (and every other
// path that moves power: peak, standby, load shed, controller commands).
//
// Today that endpoint has no caps and no human approval. A power-moving
// request is booked only if
//   1. dispatch is switched on (APFA_DISPATCH_ENABLED = "true"; anything else
//      is off, so a missing variable fails safe),
//   2. it fits small fleet-wide hard caps that environment variables can lower
//      but never raise (raising one is a code change someone has to review),
//   3. the plant's signup profile (plant-profile.js) doesn't rule it out: a
//      request that breaks the utility terms or the inverter rating is refused,
//   4. a human approved it (approval.js token signed over these exact body
//      bytes, unexpired, for this handle and mcp_request_id, used once), OR
//      automatic approval is on (APFA_AUTO_APPROVE = "true") and the risk check
//      found nothing that needs a person: it fits the plant's limits and its
//      transformer, the utility terms are known, the plant is reporting, and
//      nothing about the request looks odd (new handle, bursts, many plants,
//      far above the plant's usual power, not enough stored), and
//   5. it fits the caps atomically: one guarded INSERT books the slot, so two
//      requests racing for the last kW cannot both pass.
// Every assessment is logged, with its findings, refused ones included.
//
// Wiring, inside the reserve handler, before anything else:
//   const ctx = contextFromReadings(device_id, lastWeekOfReadings(device_id), pinnedBatteryProfile(device_id), Date.now()); // plant-profile.js
//   (lastWeekOfReadings and pinnedBatteryProfile stand for the hub's own queries; with no ctx, every request goes to a person)
//   const gate = await gateReserve({ bodyText: await request.text(), approvalHeader: request.headers.get(APPROVAL_HEADER), env, db: env.DB, ctx,
//                                    callerHandle: authenticatedHandle(request) }); // the handle the hub's bearer token belongs to
//   if (!gate.ok) return Response.json({ error: gate.code, reason: gate.reason }, { status: gate.status });
//   try { /* existing reservation insert using gate.body */ }
//   catch (e) { await releaseSlot(env.DB, gate.request_id); throw e; }
// and on cancel: await releaseSlot(env.DB, mcp_request_id).

import { APPROVAL_HEADER, sha256Hex } from './approval.js';
import { assessRequest, normalizeProfile, gridEnergyRule, PROFILE_VERSION } from './plant-profile.js';
export { APPROVAL_HEADER };

// Hub limits from /v1/hub/dispatch/rule (read Dec 5, 2026).
export const HUB = { min_kw: 0.5, max_kw: 12, min_lead_minutes: 3, max_ahead_hours: 24, max_window_minutes: 180 };

// Small on purpose: "this is only dangerous at scale." Env vars may lower these.
export const HARD_CAPS = Object.freeze({
  max_kw: 3,                  // per request
  max_minutes: 60,            // per window
  max_kwh_per_request: 3,
  max_kwh_per_handle_day: 6,  // rolling 24 h, by window start
  max_requests_per_handle_day: 8,
  global_max_kw: 3,           // sum of kW booked at any instant, all devices
});

const ENV_NAMES = {
  max_kw: 'APFA_GATE_MAX_KW', max_minutes: 'APFA_GATE_MAX_MINUTES', max_kwh_per_request: 'APFA_GATE_MAX_KWH_PER_REQUEST',
  max_kwh_per_handle_day: 'APFA_GATE_MAX_KWH_PER_HANDLE_DAY', max_requests_per_handle_day: 'APFA_GATE_MAX_REQUESTS_PER_HANDLE_DAY',
  global_max_kw: 'APFA_GATE_GLOBAL_MAX_KW',
};

const BIG = 1e12; // "no cap" in SQL binds (D1 cannot bind Infinity)
export function gateConfig(env = {}, plantCapKw = 0, fleetCapKw = 0) {
  const envNum = (k) => { const v = Number(env[k]); return env[k] !== undefined && env[k] !== '' && Number.isFinite(v) && v >= 0 ? v : null; };
  const lower = (k, x) => { const v = envNum(k); return v !== null && v < x ? v : x; };
  const max_kw = lower(ENV_NAMES.max_kw, plantCapKw);
  const max_minutes = lower(ENV_NAMES.max_minutes, HUB.max_window_minutes);
  return {
    max_kw, max_minutes,
    max_kwh_per_request: lower(ENV_NAMES.max_kwh_per_request, Math.round(max_kw * max_minutes / 60 * 1e6) / 1e6),
    max_kwh_per_handle_day: lower(ENV_NAMES.max_kwh_per_handle_day, BIG),
    max_requests_per_handle_day: lower(ENV_NAMES.max_requests_per_handle_day, BIG),
    global_max_kw: lower(ENV_NAMES.global_max_kw, fleetCapKw),
  };
}

// Per-plant cap (plant owner, Dec 5). limits = {
//   inverter_ac: { kw_per_unit, count, model, unit: 'kW', source },        system total continuous AC output
//   service:     { amps, volts, unit: 'A', source },                        main panel / service, kW = A x V / 1000
//   transformer: { kva, meters_on_transformer, power_factor, source },      share kW = kVA x pf / meters
//   utility:     { kw: number | 'none', windows: [{start, end, kw}], source },  any utility/interconnection limit, incl. timed ones
//   grid_congestion (optional hook, no data source yet): [{ start, end, kw, source }]  time-varying; mins into the cap when present
// }
// A missing input is never guessed: the cap is null and every request is refused.
const fin = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
const overl = (list, a, z) => (Array.isArray(list) ? list : []).filter((w) => w && fin(w.kw) && Date.parse(w.start) < z && Date.parse(w.end) > a);
export function computePlantCap(limits, startMs = null, endMs = null) {
  const L = limits && typeof limits === 'object' ? limits : {};
  const inputs = [], missing = [];
  const r6 = (x) => Math.round(x * 1e6) / 1e6;
  const inv = L.inverter_ac || {};
  if (fin(inv.kw_per_unit) && Number.isInteger(inv.count) && inv.count >= 1 && inv.source)
    inputs.push({ name: 'inverter_continuous_ac', kw: r6(inv.kw_per_unit * inv.count), formula: `${inv.kw_per_unit} kW x ${inv.count} (${inv.model || 'inverter'})`, source: inv.source });
  else missing.push('inverter_ac (kw_per_unit, count, source)');
  const sv = L.service || {};
  if (fin(sv.amps) && fin(sv.volts) && sv.amps > 0 && sv.source)
    inputs.push({ name: 'service_panel', kw: r6(sv.amps * sv.volts / 1000), formula: `${sv.amps} A x ${sv.volts} V / 1000`, source: sv.source });
  else missing.push('service (amps, volts, source)');
  const tr = L.transformer || {};
  const pf = fin(tr.power_factor) && tr.power_factor > 0 && tr.power_factor <= 1 ? tr.power_factor : null;
  if (fin(tr.kva) && tr.kva > 0 && Number.isInteger(tr.meters_on_transformer) && tr.meters_on_transformer >= 1 && pf !== null && tr.source)
    inputs.push({ name: 'transformer_share', kw: r6(tr.kva * pf / tr.meters_on_transformer), formula: `${tr.kva} kVA x pf ${pf} / ${tr.meters_on_transformer} meter(s)`, source: tr.source });
  else missing.push('transformer (kva, meters_on_transformer, power_factor, source)');
  const ut = L.utility || {};
  if (ut.source && (ut.kw === 'none' || fin(ut.kw))) {
    if (fin(ut.kw)) inputs.push({ name: 'utility_limit', kw: ut.kw, formula: 'utility/interconnection limit', source: ut.source });
    else inputs.push({ name: 'utility_limit', kw: null, formula: 'none', source: ut.source, note: 'no utility-imposed limit' });
    const tw = startMs === null ? [] : overl(ut.windows, startMs, endMs);
    for (const w of tw) inputs.push({ name: 'utility_limit_window', kw: w.kw, formula: `utility limit ${w.start} to ${w.end}`, source: w.source || ut.source });
  } else missing.push('utility (kw number or "none", source)');
  // Hook: a future time-varying grid-congestion limit. Optional; only mins in when present.
  const gc = startMs === null ? [] : overl(L.grid_congestion, startMs, endMs);
  for (const w of gc) inputs.push({ name: 'grid_congestion', kw: w.kw, formula: `congestion limit ${w.start} to ${w.end}`, source: w.source || 'unspecified' });
  const caps = inputs.filter((x) => fin(x.kw));
  if (missing.length || !caps.length) return { cap_kw: null, binding: null, inputs, missing };
  const b = caps.reduce((m, x) => (x.kw < m.kw ? x : m));
  return { cap_kw: b.kw, binding: b.name, inputs, missing, rule: 'apfa-plant-cap-1: min(system continuous AC, service A x V, transformer kVA x pf / meters, utility limits incl. timed windows, optional grid congestion)' };
}

export async function fleetCapKw(db) {
  const rs = await db.prepare('SELECT profile FROM apfa_plant_profiles').bind().all();
  let sum = 0;
  for (const r of rs.results || []) { try { const c = computePlantCap(JSON.parse(r.profile).limits); if (c.cap_kw !== null) sum += c.cap_kw; } catch { /* unreadable profile counts 0 */ } }
  return Math.round(sum * 1e6) / 1e6; // shared transformer/utility limits across plants: none recorded (no transformer IDs yet)
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS apfa_gate_slots (
     request_id TEXT PRIMARY KEY,
     handle TEXT NOT NULL,
     device_id INTEGER NOT NULL,
     mode TEXT NOT NULL,
     kw REAL NOT NULL,
     kwh REAL NOT NULL,
     start_ms INTEGER NOT NULL,
     end_ms INTEGER NOT NULL,
     approved_by TEXT,
     created_at TEXT NOT NULL,
     released_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS apfa_gate_slots_handle ON apfa_gate_slots(handle, start_ms)`,
  `CREATE INDEX IF NOT EXISTS apfa_gate_slots_time ON apfa_gate_slots(start_ms, end_ms)`,
  `CREATE TABLE IF NOT EXISTS apfa_plant_profiles (
     device_id INTEGER PRIMARY KEY,
     profile TEXT NOT NULL,
     profile_sha256 TEXT NOT NULL,
     updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS apfa_gate_requests (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     request_id TEXT,
     handle TEXT NOT NULL,
     device_id INTEGER NOT NULL,
     created_ms INTEGER NOT NULL,
     verdict TEXT NOT NULL,
     outcome TEXT,
     findings TEXT NOT NULL,
     profile_sha256 TEXT)`,
  `CREATE INDEX IF NOT EXISTS apfa_gate_requests_handle ON apfa_gate_requests(handle, created_ms)`,
];

export async function ensureGateTables(db) {
  for (const s of SCHEMA) await db.prepare(s).run();
}

const fail = (status, code, reason, findings) => (findings ? { ok: false, status, code, reason, findings } : { ok: false, status, code, reason });

// Signup: store an owner's answers. Throws with a plain message on bad input.
// Only the server marks a profile confirmed: pass ownerConfirmed when the owner
// themselves, signed in, pressed "these answers are right". Any change saved
// without that leaves the profile unconfirmed, and every request goes to a
// person until they confirm it.
export async function savePlantProfile(db, input, { now = Date.now(), ownerConfirmed = false } = {}) {
  const p = normalizeProfile({ ...input, confirmed_by_owner_at: ownerConfirmed === true ? new Date(now).toISOString() : null });
  const text = JSON.stringify(p);
  await ensureGateTables(db);
  await db.prepare(`INSERT INTO apfa_plant_profiles (device_id, profile, profile_sha256, updated_at) VALUES (?1, ?2, ?3, ?4)
                    ON CONFLICT(device_id) DO UPDATE SET profile = ?2, profile_sha256 = ?3, updated_at = ?4`)
    .bind(p.device_id, text, await sha256Hex(text), new Date(now).toISOString()).run();
  return p;
}

// A grid charge and a discharge on one plant within this span are kept apart
// when the program forbids exporting grid energy.
const GRID_SPAN_MS = 48 * 3600000;

// A stored profile that no longer reads is refused outright (the owner has to
// re-enter it), never treated as "no profile".
export async function loadPlantProfile(db, deviceId) {
  const row = await db.prepare('SELECT profile, profile_sha256, updated_at FROM apfa_plant_profiles WHERE device_id = ?1').bind(deviceId).first();
  if (!row) return { profile: null, sha256: null, updated_at: null, error: null };
  const bad = (why) => ({ profile: null, sha256: row.profile_sha256, updated_at: row.updated_at, error: why });
  if ((await sha256Hex(row.profile)) !== row.profile_sha256) return bad('its stored hash does not match its text');
  try {
    const raw = JSON.parse(row.profile);
    if (!raw || raw.version !== PROFILE_VERSION) return bad(`it is not a ${PROFILE_VERSION} profile`);
    return { profile: normalizeProfile(raw), sha256: row.profile_sha256, updated_at: row.updated_at, error: null };
  } catch (e) { return bad(String((e && e.message) || e).slice(0, 200)); }
}

// What the gate's own tables say about this caller and this plant. `beforeId`
// is this request's own log row, so the burst count sees every earlier request
// (refused ones included) and never this one.
export async function handleHistory(db, { handle, deviceId, now, beforeId, profileSha = null, startMs = now, endMs = now }) {
  const q = (sql, ...a) => db.prepare(sql).bind(...a).first();
  const prior = await q(`SELECT COUNT(*) AS n FROM apfa_gate_slots
                         WHERE handle = ?1 AND device_id = ?2 AND released_at IS NULL AND approved_by IS NOT NULL`, handle, deviceId);
  const recent = await q('SELECT COUNT(*) AS n FROM apfa_gate_requests WHERE handle = ?1 AND created_ms > ?2 AND id < ?3',
    handle, now - 600000, beforeId ?? Number.MAX_SAFE_INTEGER);
  const devs = await q(`SELECT COUNT(DISTINCT device_id) AS n FROM apfa_gate_requests
                        WHERE handle = ?1 AND device_id != ?2 AND created_ms > ?3`, handle, deviceId, now - 86400000);
  // A person approved a booking on this plant while it had exactly this profile.
  // (a cancelled booking doesn't count: its slot must still stand)
  const human = profileSha === null ? null : await q(`SELECT 1 AS x FROM apfa_gate_requests r JOIN apfa_gate_slots s ON s.request_id = r.request_id
                         WHERE r.device_id = ?1 AND r.outcome = 'booked_human' AND r.profile_sha256 = ?2
                           AND s.device_id = ?1 AND s.released_at IS NULL AND s.approved_by IS NOT NULL LIMIT 1`, deviceId, profileSha);
  // Grid charging booked through the gate in the last 48 hours (charging the
  // plant does on its own shows in the readings instead: ctx.grid_charge_seen_48h).
  const charge = await q(`SELECT 1 AS x FROM apfa_gate_slots
                          WHERE device_id = ?1 AND mode = 'ac_charge' AND released_at IS NULL AND start_ms < ?2 AND end_ms > ?3 LIMIT 1`,
    deviceId, startMs, Math.min(now, startMs) - GRID_SPAN_MS);
  // A discharge already booked after this window (for a grid charge, that discharge could export grid energy).
  const after = await q(`SELECT 1 AS x FROM apfa_gate_slots
                         WHERE device_id = ?1 AND mode = 'discharge' AND released_at IS NULL AND start_ms >= ?2 AND start_ms < ?3 LIMIT 1`,
    deviceId, startMs, endMs + GRID_SPAN_MS);
  return {
    handle_device_prior_booked: prior.n,
    handle_requests_10min: recent.n,
    handle_devices_24h: devs.n,
    device_human_since_profile: !!human,
    device_grid_charge_recent: !!charge,
    device_discharge_after: !!after,
  };
}

// Pure checks on the body, before any token or database work, so a refusal
// says exactly which limit was hit.
export function checkBody(body, cfg, now) {
  if (!body || typeof body !== 'object') return fail(400, 'bad_body', 'body must be a JSON object');
  if (typeof body.handle !== 'string' || !body.handle) return fail(400, 'bad_body', 'handle is required');
  if (typeof body.mcp_request_id !== 'string' || body.mcp_request_id.length < 8) return fail(400, 'bad_body', 'mcp_request_id is required');
  if (!Number.isInteger(body.device_id)) return fail(400, 'bad_body', 'device_id must be an integer');
  if (!['discharge', 'ac_charge'].includes(body.mode)) return fail(400, 'bad_body', 'mode must be discharge or ac_charge');
  if ('kw' in body && 'peak_kw' in body) return fail(400, 'bad_body', 'send kw or peak_kw, not both');
  const kw = 'kw' in body ? body.kw : body.peak_kw;
  if (typeof kw !== 'number' || !Number.isFinite(kw)) return fail(400, 'bad_body', 'kw must be a number');
  if (kw < HUB.min_kw || kw > HUB.max_kw) return fail(422, 'hub_kw', `kw must be from ${HUB.min_kw} to ${HUB.max_kw}`);
  if (kw > cfg.max_kw) return fail(422, 'cap_kw', `at most ${cfg.max_kw} kW per request`);
  const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;
  if (!ISO.test(String(body.window_start)) || !ISO.test(String(body.window_end))) return fail(400, 'bad_window', 'times must be ISO 8601 with Z or an offset');
  const a = Date.parse(body.window_start), z = Date.parse(body.window_end);
  if (!Number.isFinite(a) || !Number.isFinite(z) || z <= a) return fail(400, 'bad_window', 'window_start and window_end must be times, start before end');
  const minutes = (z - a) / 60000;
  if (minutes > cfg.max_minutes) return fail(422, 'cap_minutes', `windows up to ${cfg.max_minutes} minutes`);
  if (a < now + HUB.min_lead_minutes * 60000) return fail(422, 'lead_time', `window must start at least ${HUB.min_lead_minutes} minutes ahead`);
  if (a > now + HUB.max_ahead_hours * 3600000) return fail(422, 'too_far_ahead', `window must start within ${HUB.max_ahead_hours} hours`);
  const kwh = Math.round(kw * minutes / 60 * 1e6) / 1e6;
  if (kwh > cfg.max_kwh_per_request + 1e-9) return fail(422, 'cap_kwh', `${kwh} kWh; at most ${cfg.max_kwh_per_request} kWh per request`);
  return { ok: true, kw, kwh, start_ms: a, end_ms: z };
}

// One statement books the slot only if every cap still holds at that moment.
// SQLite (D1) runs a single statement atomically, so concurrent requests are
// serialised here. Returns 1 when booked, 0 when a cap would be exceeded.
const GUARDED_INSERT = `
INSERT INTO apfa_gate_slots (request_id, handle, device_id, mode, kw, kwh, start_ms, end_ms, approved_by, created_at)
SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
WHERE NOT EXISTS (SELECT 1 FROM apfa_gate_slots WHERE request_id = ?1)
  AND NOT EXISTS (SELECT 1 FROM apfa_gate_slots
                  WHERE released_at IS NULL AND device_id = ?3 AND start_ms < ?8 AND end_ms > ?7)
  AND (SELECT COALESCE(SUM(kwh), 0) FROM apfa_gate_slots
       WHERE released_at IS NULL AND handle = ?2 AND start_ms > ?7 - 86400000 AND start_ms < ?7 + 86400000) + ?6 <= ?11 + 1e-9
  AND (SELECT COUNT(*) FROM apfa_gate_slots
       WHERE handle = ?2 AND start_ms > ?7 - 86400000 AND start_ms < ?7 + 86400000) < ?12
  AND (SELECT COALESCE(SUM(kw), 0) FROM apfa_gate_slots
       WHERE released_at IS NULL AND start_ms < ?8 AND end_ms > ?7) + ?5 <= ?13 + 1e-9
  AND (?14 = 0 OR NOT EXISTS (SELECT 1 FROM apfa_gate_slots
       WHERE released_at IS NULL AND device_id = ?3
         AND ((?4 = 'discharge' AND mode = 'ac_charge' AND start_ms < ?7 AND end_ms > ?7 - ${GRID_SPAN_MS})
           OR (?4 = 'ac_charge' AND mode = 'discharge' AND start_ms >= ?7 AND start_ms < ?8 + ${GRID_SPAN_MS}))))`;
// ?14 = 1 keeps a grid charge and a later discharge on one plant apart inside
// the statement itself, so two requests racing can't both pass the risk
// check's history read: always when the program forbids exporting grid
// energy, and on the automatic path when the program doesn't say.
// The global sum counts every window overlapping the new one, which can
// over-count (two windows that overlap the new one but not each other), so it
// errs toward refusing.

async function whyRefused(db, rid, body, chk, cfg, gridGuard) {
  const q = (sql, ...a) => db.prepare(sql).bind(...a).first();
  if (await q('SELECT 1 AS x FROM apfa_gate_slots WHERE request_id = ?1', rid)) return fail(409, 'approval_used', 'approval already used');
  if (await q('SELECT 1 AS x FROM apfa_gate_slots WHERE released_at IS NULL AND device_id = ?1 AND start_ms < ?2 AND end_ms > ?3', body.device_id, chk.end_ms, chk.start_ms))
    return fail(409, 'device_busy', 'the device already has a window that overlaps');
  if (gridGuard && await q(`SELECT 1 AS x FROM apfa_gate_slots WHERE released_at IS NULL AND device_id = ?1
        AND ((?2 = 'discharge' AND mode = 'ac_charge' AND start_ms < ?3 AND end_ms > ?3 - ${GRID_SPAN_MS})
          OR (?2 = 'ac_charge' AND mode = 'discharge' AND start_ms >= ?3 AND start_ms < ?4 + ${GRID_SPAN_MS}))`,
  body.device_id, body.mode, chk.start_ms, chk.end_ms))
    return fail(409, 'grid_energy_export', 'a grid charge and a discharge on this plant would come too close together for a program that does not allow exporting grid energy');
  const day = await q(`SELECT COALESCE(SUM(CASE WHEN released_at IS NULL THEN kwh ELSE 0 END), 0) AS kwh, COUNT(*) AS n FROM apfa_gate_slots
                       WHERE handle = ?1 AND start_ms > ?2 - 86400000 AND start_ms < ?2 + 86400000`, body.handle, chk.start_ms);
  if (day.n >= cfg.max_requests_per_handle_day) return fail(429, 'cap_requests_day', `at most ${cfg.max_requests_per_handle_day} requests per handle per day`);
  if (day.kwh + chk.kwh > cfg.max_kwh_per_handle_day + 1e-9) return fail(429, 'cap_kwh_day', `at most ${cfg.max_kwh_per_handle_day} kWh per handle per day (${day.kwh} booked)`);
  return fail(409, 'cap_global_kw', `at most ${cfg.global_max_kw} kW booked at once across all devices`);
}

// callerHandle: the handle the hub authenticated for this request (its bearer
// token). A body naming any other handle is refused; without it, nothing can
// be approved automatically. dryRun: assess and report, book nothing.
// Hub: no human path (plant owner, Dec 5). approvalHeader is accepted for signature
// compatibility and ignored.
const INFO_ONLY = new Set(['new_handle_for_plant', 'profile_new']);
// With a complete plant-cap record, total site output is bounded by the system's
// continuous AC rating (an input of the cap), so unknown solar size alone does
// not block a request.
const COVERED_BY_CAP = new Set(['site_generation_unknown']);
export async function gateReserve({ bodyText, approvalHeader = null, env = {}, db, now = Date.now(), ctx = {}, callerHandle = null, dryRun = false }) {
  void approvalHeader;
  if (env.APFA_DISPATCH_ENABLED !== 'true') return fail(503, 'dispatch_off', 'dispatch is switched off');
  if (!db) return fail(503, 'no_db', 'gate has no database');
  let body;
  try { body = JSON.parse(bodyText); } catch { return fail(400, 'bad_body', 'body is not JSON'); }
  if (!body || typeof body !== 'object' || !Number.isInteger(body.device_id)) return fail(400, 'bad_body', 'device_id must be an integer');
  await ensureGateTables(db);
  const stored = await loadPlantProfile(db, body.device_id);
  const a0 = Date.parse(body.window_start), z0 = Date.parse(body.window_end);
  const capRec = computePlantCap(stored.profile && stored.profile.limits, Number.isFinite(a0) ? a0 : null, Number.isFinite(z0) ? z0 : null);
  if (capRec.cap_kw === null) return { ...fail(422, 'plant_cap_unknown', `this plant has no complete cap record (missing: ${capRec.missing.join('; ') || 'no numeric limit'}); nothing is booked on a guess`), plant_cap: capRec };
  const cfg = gateConfig(env, capRec.cap_kw, await fleetCapKw(db));
  const chk = checkBody(body, cfg, now);
  if (!chk.ok) return { ...chk, plant_cap: capRec };
  if (callerHandle !== null && body.handle !== callerHandle) return fail(403, 'handle_mismatch', 'the body names a different handle than the caller');

  // Log first, so this request counts toward bursts even if it is refused,
  // then read the history from before it. (Dry runs are not logged.)
  let logId = null;
  if (!dryRun) {
    const log = await db.prepare(`INSERT INTO apfa_gate_requests (request_id, handle, device_id, created_ms, verdict, findings)
                                  VALUES (?1, ?2, ?3, ?4, 'pending', '[]')`)
      .bind(body.mcp_request_id, body.handle, body.device_id, now).run();
    logId = log.meta && log.meta.last_row_id;
    if (!Number.isInteger(logId) || logId < 1) return fail(503, 'no_log', 'the gate could not log the request');
  }
  const outcome = (o) => (logId ? db.prepare('UPDATE apfa_gate_requests SET outcome = ?1 WHERE id = ?2').bind(o, logId).run() : null);

  const history = await handleHistory(db, { handle: body.handle, deviceId: body.device_id, now, beforeId: logId,
    profileSha: stored.profile ? stored.sha256 : null, startMs: chk.start_ms, endMs: chk.end_ms });
  history.caller_verified = typeof callerHandle === 'string' && callerHandle === body.handle;
  const risk0 = assessRequest({ body, chk, profile: stored.profile, profileError: stored.error, ctx, history, now });
  const findings = risk0.findings.map((x) => (x.verdict === 'human' && (INFO_ONLY.has(x.code) || COVERED_BY_CAP.has(x.code)) ? { ...x, verdict: 'info' } : x));
  const autoOn = env.APFA_AUTO_APPROVE === 'true';
  if (!autoOn) findings.push({ verdict: 'human', code: 'auto_approve_off', detail: 'automatic approval is switched off' });
  const verdict = findings.some((x) => x.verdict === 'refuse') ? 'refuse' : findings.some((x) => x.verdict === 'human') ? 'review' : 'auto';
  if (logId) await db.prepare('UPDATE apfa_gate_requests SET verdict = ?1, findings = ?2, profile_sha256 = ?3 WHERE id = ?4')
    .bind(verdict, JSON.stringify(findings), stored.sha256, logId).run();

  const preview = { plant_cap: capRec, caps: cfg, kw: chk.kw, kwh: chk.kwh, findings };
  if (verdict === 'refuse') {
    const first = findings.find((x) => x.verdict === 'refuse');
    await outcome('refused');
    return { ...fail(422, first.code, first.detail, findings), ...preview, dry_run: dryRun || undefined };
  }
  if (verdict === 'review') {
    // No human path: anything the check can't clear on the plant's own limits is refused, with the reasons.
    await outcome('refused_review');
    const why = findings.filter((x) => x.verdict === 'human').map((x) => x.detail).join('; ');
    return { ...fail(422, 'not_auto_approvable', `refused (no human approval path): ${why}`, findings), ...preview, dry_run: dryRun || undefined };
  }
  if (dryRun) return { ok: true, dry_run: true, would_book: 'auto', body, ...preview };

  const rule = gridEnergyRule(stored.profile);
  const guard = rule === 'forbid' || rule === 'unknown' ? 1 : 0;
  const rid = body.mcp_request_id;
  const r = await db.prepare(GUARDED_INSERT).bind(
    rid, body.handle, body.device_id, body.mode, chk.kw, chk.kwh, chk.start_ms, chk.end_ms,
    'auto:' + (stored.sha256 || '').slice(0, 16), new Date(now).toISOString(), cfg.max_kwh_per_handle_day, cfg.max_requests_per_handle_day, cfg.global_max_kw, guard).run();
  if (!(r.meta && r.meta.changes === 1)) {
    await outcome('caps');
    return { ...(await whyRefused(db, rid, body, chk, cfg, guard === 1)), ...preview };
  }
  await outcome('booked_auto');
  return { ok: true, request_id: rid, approval: null, approved: 'auto', body, ...preview };
}

// Frees the caps a slot holds when the reservation failed to insert or was
// cancelled before its window started. Once a window has started its energy
// counts for good, so releasing then does nothing (otherwise book, deliver,
// release, repeat would beat the daily cap). The row stays as a record and
// its request id stays used.
export async function releaseSlot(db, requestId, now = Date.now()) {
  const r = await db.prepare('UPDATE apfa_gate_slots SET released_at = ?1 WHERE request_id = ?2 AND released_at IS NULL AND start_ms > ?3')
    .bind(new Date(now).toISOString(), requestId, now).run();
  return r.meta && r.meta.changes === 1;
}
