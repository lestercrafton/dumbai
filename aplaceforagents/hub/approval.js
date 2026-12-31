// Human approval tokens.
//
// When a human approves a booking request, the MCP signs the exact reserve
// body with BOOKING_MCP_APPROVAL_KEY and sends it to the hub's reserve
// endpoint in the x-apfa-human-approval header. The hub's reserve handler
// must call verifyHumanApproval() and refuse any request that moves power
// without a valid, unused token. Without that hub-side check, an agent could
// skip the MCP and call /v1/hub/dispatch/reserve directly, and every gate in
// this module would be advice, not a rule.

export const APPROVAL_HEADER = 'x-apfa-human-approval';
const enc = new TextEncoder();

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(str) {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

export async function sha256Hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacKey(secret) {
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('BOOKING_MCP_APPROVAL_KEY must be at least 32 characters');
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

// payload: { request_id, handle, approved_by, approved_at, expires_at, body_sha256 }
export async function signHumanApproval(payload, secret) {
  const key = await hmacKey(secret);
  const head = b64url(enc.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(head)));
  return `${head}.${b64url(sig)}`;
}

// For the hub's reserve handler. bodyText is the raw request body exactly as
// received. consume(request_id) is required: it must record the request id
// durably and atomically (for example an INSERT into a table with a UNIQUE
// request_id, in the same D1 batch as the reservation) and return true only
// the first time. An in-memory Set is not enough on Workers.
// Returns { ok: true, approval } or { ok: false, reason }.
export async function verifyHumanApproval(headerValue, bodyText, secret, { now = new Date(), consume } = {}) {
  if (typeof consume !== 'function') return { ok: false, reason: 'hub has no single-use check configured' };
  if (!headerValue || typeof headerValue !== 'string') return { ok: false, reason: 'missing human approval' };
  const parts = headerValue.split('.');
  if (parts.length !== 2) return { ok: false, reason: 'malformed approval' };
  let key;
  try { key = await hmacKey(secret); } catch (e) { return { ok: false, reason: 'approval key not configured' }; }
  let good = false;
  try { good = await crypto.subtle.verify('HMAC', key, fromB64url(parts[1]), enc.encode(parts[0])); } catch { good = false; }
  if (!good) return { ok: false, reason: 'bad approval signature' };
  let approval;
  try { approval = JSON.parse(new TextDecoder().decode(fromB64url(parts[0]))); } catch { return { ok: false, reason: 'malformed approval' }; }
  if (!approval || typeof approval !== 'object') return { ok: false, reason: 'malformed approval' };
  if (!(Date.parse(approval.expires_at) > now.getTime())) return { ok: false, reason: 'approval expired' };
  if (approval.body_sha256 !== await sha256Hex(bodyText)) return { ok: false, reason: 'body does not match what the human approved' };
  let body;
  try { body = JSON.parse(bodyText); } catch { return { ok: false, reason: 'body is not JSON' }; }
  if (!body || body.handle !== approval.handle) return { ok: false, reason: 'handle does not match approval' };
  if (body.mcp_request_id !== approval.request_id) return { ok: false, reason: 'request id does not match approval' };
  let first = false;
  try { first = (await consume(approval.request_id)) === true; } catch { first = false; }
  if (!first) return { ok: false, reason: 'approval already used' };
  return { ok: true, approval };
}
