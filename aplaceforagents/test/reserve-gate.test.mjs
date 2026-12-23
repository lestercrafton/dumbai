import test from 'node:test';
import assert from 'node:assert/strict';
import { D1Shim } from './d1-shim.mjs';
import { gateReserve, releaseSlot, gateConfig, HARD_CAPS } from '../hub/reserve-gate.js';
import { signHumanApproval, sha256Hex } from '../hub/approval.js';

const KEY = 'k'.repeat(40);
const ENV = { APFA_DISPATCH_ENABLED: 'true', BOOKING_MCP_APPROVAL_KEY: KEY };
const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const at = (min) => new Date(NOW + min * 60000).toISOString();
let n = 0;

async function req({ handle = 'agent-a', device_id = 2, kw = 1, start = 10, minutes = 20, rid, approve = true, tamper, expires = 60 } = {}) {
  const body = { handle, device_id, mode: 'discharge', kw, window_start: at(start), window_end: at(start + minutes), mcp_request_id: rid || `req-${++n}-xxxx` };
  const text = JSON.stringify(body);
  const tok = approve ? await signHumanApproval({ request_id: body.mcp_request_id, handle, approved_by: 'approver', approved_at: at(0), expires_at: at(expires), body_sha256: await sha256Hex(text) }, KEY) : null;
  return { bodyText: tamper ? tamper(text) : text, approvalHeader: tok };
}
const gate = (db, r, env = ENV, now = NOW) => gateReserve({ ...r, env, db, now });

test('off unless switched on', async () => {
  const db = new D1Shim();
  for (const env of [{}, { ...ENV, APFA_DISPATCH_ENABLED: '1' }, { ...ENV, APFA_DISPATCH_ENABLED: 'TRUE' }])
    assert.equal((await gate(db, await req(), env)).code, 'dispatch_off');
});

test('approved request within caps passes once', async () => {
  const db = new D1Shim();
  const r = await req();
  const g = await gate(db, r);
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(g.kwh, 0.333333);
  const again = await gate(db, r);
  assert.equal(again.ok, false);
  assert.equal(again.code, 'approval_used');
});

test('no approval, bad approval, tampered body, expired', async () => {
  const db = new D1Shim();
  assert.equal((await gate(db, await req({ approve: false }))).code, 'needs_human_approval');
  const r = await req();
  assert.equal((await gate(db, { ...r, approvalHeader: r.approvalHeader.slice(0, -2) + 'AA' })).code, 'human_approval');
  const t = await gate(db, await req({ tamper: (s) => s.replace('"kw":1', '"kw":2') }));
  assert.equal(t.code, 'human_approval');
  assert.match(t.reason, /does not match/);
  assert.equal((await gate(db, await req({ expires: -1 }))).code, 'human_approval');
  assert.equal((await gate(db, await req(), { ...ENV, BOOKING_MCP_APPROVAL_KEY: 'short' })).code, 'human_approval');
});

test('a refused approval does not book anything', async () => {
  const db = new D1Shim();
  await gate(db, await req({ approve: false }));
  assert.equal((await gate(db, await req({ kw: 3, device_id: 3 }))).ok, true); // full global kW still free
});

test('per-request caps', async () => {
  const db = new D1Shim();
  assert.equal((await gate(db, await req({ kw: 3.5 }))).code, 'cap_kw');
  assert.equal((await gate(db, await req({ kw: 0.4 }))).code, 'hub_kw');
  assert.equal((await gate(db, await req({ minutes: 61 }))).code, 'cap_minutes');
  assert.equal((await gate(db, await req({ start: 1 }))).code, 'lead_time');
  assert.equal((await gate(db, await req({ start: 25 * 60 }))).code, 'too_far_ahead');
});

test('env can lower caps but never raise them', () => {
  assert.equal(gateConfig({ APFA_GATE_MAX_KW: '1' }).max_kw, 1);
  assert.equal(gateConfig({ APFA_GATE_MAX_KW: '12' }).max_kw, HARD_CAPS.max_kw);
  assert.equal(gateConfig({ APFA_GATE_GLOBAL_MAX_KW: 'lots' }).global_max_kw, HARD_CAPS.global_max_kw);
});

test('device overlap, global kW, daily kWh and request count', async () => {
  const db = new D1Shim();
  assert.equal((await gate(db, await req({ kw: 2 }))).ok, true);
  assert.equal((await gate(db, await req({ kw: 1, start: 20 }))).code, 'device_busy');
  assert.equal((await gate(db, await req({ kw: 1.5, device_id: 3, handle: 'agent-b' }))).code, 'cap_global_kw');
  assert.equal((await gate(db, await req({ kw: 1, device_id: 3, handle: 'agent-b' }))).ok, true);
  // daily kWh: 3 kWh windows for one handle at different times; 6 kWh/day
  const db2 = new D1Shim();
  assert.equal((await gate(db2, await req({ kw: 3, minutes: 60, start: 10 }))).ok, true);
  assert.equal((await gate(db2, await req({ kw: 3, minutes: 60, start: 80 }))).ok, true);
  const third = await gate(db2, await req({ kw: 1, minutes: 20, start: 150 }));
  assert.equal(third.code, 'cap_kwh_day');
  const db3 = new D1Shim();
  for (let i = 0; i < 8; i++) assert.equal((await gate(db3, await req({ kw: 0.5, minutes: 10, start: 10 + i * 15 }))).ok, true);
  assert.equal((await gate(db3, await req({ kw: 0.5, minutes: 10, start: 200 }))).code, 'cap_requests_day');
});

test('release frees kW and kWh but not the approval or the request count', async () => {
  const db = new D1Shim();
  const r = await req({ kw: 3 });
  const g = await gate(db, r);
  assert.equal(g.ok, true);
  assert.equal((await gate(db, await req({ kw: 1, device_id: 3 }))).code, 'cap_global_kw');
  assert.equal(await releaseSlot(db, g.request_id, NOW), true);
  assert.equal(await releaseSlot(db, g.request_id, NOW), false);
  assert.equal((await gate(db, await req({ kw: 1, device_id: 3 }))).ok, true);
  assert.equal((await gate(db, r)).code, 'approval_used');
});

test('release after the window starts frees nothing', async () => {
  const db = new D1Shim();
  for (let i = 0; i < 2; i++) {
    const g = await gate(db, await req({ kw: 3, minutes: 60, start: 10 + i * 70 }));
    assert.equal(g.ok, true);
    assert.equal(await releaseSlot(db, g.request_id, NOW + (11 + i * 70) * 60000), false);
  }
  assert.equal((await gate(db, await req({ kw: 1, minutes: 20, start: 200 }))).code, 'cap_kwh_day');
});

test('kw and peak_kw together, and times without a zone, are refused', async () => {
  const db = new D1Shim();
  const both = await req({ tamper: (s) => s.replace('"kw":1', '"kw":1,"peak_kw":12') });
  assert.equal((await gate(db, both)).code, 'bad_body');
  const nozone = await req({ tamper: (s) => s.replace(/Z"/g, '"') });
  assert.equal((await gate(db, nozone)).code, 'bad_window');
});

test('racing requests cannot both take the last kW', async () => {
  const db = new D1Shim();
  const rs = await Promise.all([1, 2, 3, 4].map((d) => req({ kw: 2, device_id: d, handle: 'h' + d })));
  const out = await Promise.all(rs.map((r) => gate(db, r)));
  assert.equal(out.filter((g) => g.ok).length, 1);
});
