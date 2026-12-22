// live.js: live power for a plant, updated every few seconds.
//
// POST /v1/hub/live/:id          the reader at the house sends one signed reading
// GET  /v1/hub/live/:id          the newest reading and its age (?minutes=15 adds history)
// GET  /v1/hub/live/:id/stream   the same readings pushed as they arrive (Server-Sent Events)
// GET  /v1/hub/live/:id/page     a page with the panel on it
// GET  /v1/hub/live/panel.js     the panel's script, for any other page on the site
//
// This is a view, not a ledger. Settlement keeps using the five-minute signed
// readings, which this module never writes or replaces. Live readings are deleted
// after 15 minutes, which is as much as the panel shows. If a feed stops, its last 15
// minutes stay in the database until the next reading arrives or forgetLive is called.
//
// A plant can have more than one feed, each with its own key: say a reader at the
// house every five seconds and the manufacturer's cloud every two minutes. The faster
// one wins while it is running. When it misses three beats, the slower one takes over.
//
// A plant is private until its owner turns live power on. No I/O except the D1
// database passed in. Runs in a Cloudflare Worker or Node 22.

export const LIVE_VERSION = "live-power-1";

// Run these once. One line each, because D1's exec() reads one line at a time.
export const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS live_latest (device_id INTEGER PRIMARY KEY, measured_ms INTEGER NOT NULL, every_s REAL NOT NULL, payload TEXT NOT NULL, signature_hex TEXT NOT NULL, public_key_hex TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS live_minutes (device_id INTEGER NOT NULL, minute INTEGER NOT NULL, points TEXT NOT NULL, PRIMARY KEY (device_id, minute)) WITHOUT ROWID",
];

const MAX_BODY = 4096;
const AHEAD_MS = 10_000; // clock error we put up with
const LATE_S = 900; // the site's own staleness limit
const KEEP = 15; // minutes of history
// How old a reading may be when it arrives: a minute, or three beats of a slower feed.
const oldest = (every) => Math.min(Math.max(60, 3 * every), LATE_S) * 1000;
const STREAM_MS = 240_000; // then the browser reconnects by itself
const MAX_LOOKS = 40; // database reads per stream. A free Worker may make 50, and the site needs some

const NUMBERS = {
  solar_kw: [0, 100],
  load_kw: [0, 100],
  battery_kw: [-100, 100],
  grid_kw: [-100, 100],
  battery_soc: [0, 100],
};
const OPTIONAL = {
  generator_kw: [0, 100],
  grid_hz: [0, 70],
  solar_kwh_today: [0, 2400],
  to_grid_kwh_today: [0, 2400],
  from_grid_kwh_today: [0, 2400],
};

// Anything else in a reading is refused, so a careless reader cannot publish a
// serial number or an address by accident.
const LABELS = {
  source: ["eg4-inverter-local", "eg4-cloud", "inverter-local", "inverter-cloud"],
  operator: ["site owner"],
  independent_agent: [false],
};
const KNOWN = new Set(["type", "device_id", "measured_at", "every_s", ...Object.keys(LABELS), ...Object.keys(NUMBERS), ...Object.keys(OPTIONAL)]);

const HEADERS = {
  "access-control-allow-origin": "*",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

function reply(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...HEADERS, "content-type": "application/json; charset=utf-8" },
  });
}
const refuse = (status, code, message) => reply(status, { error: code, message });

const isHex = (s, length) => typeof s === "string" && s.length === length && /^[0-9a-f]+$/.test(s);
// A database hands back 1 for true. Anything vaguer than that stays private.
const isOpen = (device) => device?.live_open === true || device?.live_open === 1;
// Keys however they were stored: a list, JSON or text, in capitals, with 0x, or in the longer "spki" form.
const keysOf = (device) =>
  (String(device?.live_public_keys_hex ?? "").toLowerCase().match(/[0-9a-f]+/g) ?? [])
    .map((k) => k.replace(/^302a300506032b6570032100(?=.{64}$)/, ""))
    .filter((k) => k.length === 64);
const bytes = (hex) => Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16));

async function signedBy(publicHex, payload, signatureHex) {
  try {
    const key = await crypto.subtle.importKey("raw", bytes(publicHex), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, bytes(signatureHex), new TextEncoder().encode(payload));
  } catch {
    return false;
  }
}

// Why this reading cannot be shown, or null if it can.
function problem(f, text, id, nowMs) {
  if (!f || typeof f !== "object" || Array.isArray(f)) return "not a reading";
  if (f.type !== LIVE_VERSION) return `type must be ${LIVE_VERSION}`;
  if (f.device_id !== id) return "signed for a different device";
  const extra = Object.keys(f).find((k) => !KNOWN.has(k));
  if (extra !== undefined) return "it contains a field that is not on the list";
  // Of two fields with one name we would check only the last, but visitors get the whole text.
  if ((text.match(/"\s*:/g) ?? []).length !== Object.keys(f).length) return "a field appears twice";
  const label = Object.keys(LABELS).find((k) => !LABELS[k].includes(f[k]));
  if (label) return `${label} must be one of: ${LABELS[label].join(", ")}`;
  if (typeof f.measured_at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/.test(f.measured_at)) return "measured_at must be a UTC time";
  const ms = Date.parse(f.measured_at);
  if (!Number.isFinite(ms)) return "measured_at must be a UTC time";
  if (!(typeof f.every_s === "number" && f.every_s >= 1 && f.every_s <= 600)) return "every_s must be 1 to 600";
  if (ms > nowMs + AHEAD_MS) return "measured_at is in the future. Check the clock it came from, and the time zone";
  if (ms < nowMs - oldest(f.every_s)) return "too old to be live. Check the clock it came from, and the time zone";
  for (const [name, [low, high]] of Object.entries({ ...NUMBERS, ...OPTIONAL })) {
    const v = f[name];
    if (v === undefined && name in OPTIONAL) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < low || v > high) return `${name} must be ${low} to ${high}`;
  }
  const into = f.solar_kw + (f.generator_kw ?? 0) + Math.max(f.grid_kw, 0) + Math.max(-f.battery_kw, 0);
  const out = f.load_kw + Math.max(-f.grid_kw, 0) + Math.max(f.battery_kw, 0);
  // The inverter turns some power into heat, so a little less comes out than goes in. On the
  // founding plant that is 2% most of the time and almost 7% while the battery runs at 12 kW.
  const heat = into - out;
  if (heat < -0.301 - 0.05 * into || heat > 0.501 + 0.15 * into) return "power in and power out do not match";
  return null;
}

// The body as text, or null as soon as it passes the limit.
async function small(request) {
  const reader = request.body?.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (let size = 0; reader; ) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

async function accept(request, id, keys, { db, getDevice, now }) {
  const text = await small(request);
  if (text === null) return refuse(413, "too_large", "One reading fits in 4 KB.");
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return refuse(400, "bad_json", "Send JSON with payload and signature_hex.");
  }
  if (typeof doc?.payload !== "string" || !isHex(doc.signature_hex, 128)) {
    return refuse(400, "bad_envelope", "Send JSON with payload and signature_hex.");
  }
  let signer;
  for (const k of keys) if (!signer && (await signedBy(k, doc.payload, doc.signature_hex))) signer = k;
  if (!signer) return refuse(403, "bad_signature", "This reading is not signed by a key registered for this device.");
  let f;
  try {
    f = JSON.parse(doc.payload);
  } catch {
    return refuse(400, "bad_reading", "The signed text is not JSON.");
  }
  const wrong = problem(f, doc.payload, id, now());
  if (wrong) return refuse(422, "bad_reading", wrong);
  const ms = Date.parse(f.measured_at);

  // Only a newer reading may replace the current one, which also stops replays. A slower
  // feed waits until the faster one has missed three beats. Otherwise a clock running fast
  // at the slower one could push newer numbers aside.
  const put = await db
    .prepare(
      `INSERT INTO live_latest (device_id, measured_ms, every_s, payload, signature_hex, public_key_hex) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (device_id) DO UPDATE SET measured_ms = ?2, every_s = ?3, payload = ?4, signature_hex = ?5, public_key_hex = ?6
       WHERE ?2 >= live_latest.measured_ms + CASE WHEN ?6 <> live_latest.public_key_hex AND ?3 > live_latest.every_s
         THEN 3000 * live_latest.every_s ELSE 1000 END`,
    )
    .bind(id, ms, f.every_s, doc.payload, doc.signature_hex, signer)
    .run();
  if (!put.meta.changes) return refuse(409, "not_newer", "There is already a reading at least this new, or a faster feed is running.");
  // One row holds a whole minute, so all the history is sixteen rows to read.
  const minute = Math.floor(ms / 60_000);
  await db
    .prepare("INSERT INTO live_minutes (device_id, minute, points) VALUES (?1, ?2, ?3) ON CONFLICT (device_id, minute) DO UPDATE SET points = points || ',' || ?3")
    .bind(id, minute, JSON.stringify([ms, ...Object.keys(NUMBERS).map((k) => f[k]), f.every_s]))
    .run();
  await db.prepare("DELETE FROM live_minutes WHERE device_id = ?1 AND minute < ?2").bind(id, minute - KEEP).run();
  // If the owner turned live power off while this was being stored, leave nothing behind.
  if (!isOpen(await getDevice(id))) await forgetLive(db, id);
  return reply(201, { ok: true, measured_at: f.measured_at });
}

const newest = (db, id) =>
  db.prepare("SELECT measured_ms, every_s, payload, signature_hex, public_key_hex FROM live_latest WHERE device_id = ?1").bind(id).first();

const aged = (ms, nowMs) => ({ age_s: Math.round(Math.max(0, nowMs - ms) / 100) / 10, served_at: new Date(nowMs).toISOString() });

function view(row, nowMs) {
  const age = (nowMs - row.measured_ms) / 1000;
  return {
    status: age <= Math.min(row.every_s * 3 + 5, LATE_S) ? "live" : age <= LATE_S ? "late" : "off",
    ...aged(row.measured_ms, nowMs),
    reading: JSON.parse(row.payload),
    signed: { payload: row.payload, signature_hex: row.signature_hex, public_key_hex: row.public_key_hex },
  };
}

// The five-minute reading comes from the site's own tables. Pass on only the fields we
// know, only if they are sensible numbers in kW, and write the time one way.
function tidy(r) {
  const t = r?.measured_at;
  const plain = typeof t === "string" && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?$/.test(t); // SQLite's way, in UTC
  const ms = new Date(plain ? t.replace(" ", "T") + "Z" : (t ?? NaN)).getTime();
  if (!Number.isFinite(ms)) return null;
  const out = { measured_at: new Date(ms).toISOString(), every_s: r.every_s >= 1 && r.every_s <= 3600 ? r.every_s : 300 };
  for (const [name, [low, high]] of Object.entries(NUMBERS)) {
    if (!(typeof r[name] === "number" && r[name] >= low && r[name] <= high)) return null;
    out[name] = r[name];
  }
  return out;
}

async function regular(id, fallback) {
  try {
    return tidy(await fallback(id));
  } catch {
    return null; // the live numbers don't depend on it
  }
}

async function history(db, id, minutes, nowMs) {
  const from = nowMs - minutes * 60_000;
  const { results } = await db.prepare("SELECT points FROM live_minutes WHERE device_id = ?1 AND minute >= ?2").bind(id, Math.floor(from / 60_000)).all();
  const points = JSON.parse(`[${results.map((r) => r.points)}]`);
  return {
    columns: ["measured_ms", ...Object.keys(NUMBERS), "every_s"],
    rows: points.filter((p) => p[0] >= from).sort((a, b) => a[0] - b[0]),
  };
}

async function current(id, { db, now, fallback }, minutes) {
  const row = await newest(db, id);
  let body = row ? view(row, now()) : { status: "off", age_s: null, served_at: new Date(now()).toISOString(), reading: null };
  if (body.status !== "live" && fallback) {
    // No live feed right now: show the regular five-minute reading if it is newer, labelled as that.
    const r = await regular(id, fallback);
    const ms = r ? Date.parse(r.measured_at) : NaN;
    if (ms <= now() + AHEAD_MS && !(row?.measured_ms >= ms)) {
      body = { status: now() - ms <= LATE_S * 1000 ? "slow" : "off", ...aged(ms, now()), reading: r };
    }
  }
  body.signs = "battery_kw above 0 is charging, below 0 is supplying. grid_kw above 0 is coming in, below 0 is going out.";
  body.note = "Live view of the owner's own inverter, not an independent meter. Settlement uses the five-minute signed readings.";
  if (minutes) body.history = await history(db, id, minutes, now());
  return body;
}

function stream(id, { db, now, sleep }) {
  const encoder = new TextEncoder();
  const end = now() + STREAM_MS;
  let seen = 0;
  let every = 5000;
  let looks = 0;
  let quiet = 0;
  let wait = 0;
  let gone = false;
  return new ReadableStream({
    async pull(controller) {
      const send = (text) => controller.enqueue(encoder.encode(text));
      if (!looks) send("retry: 1000\n\n");
      for (;;) {
        await sleep(wait);
        if (gone) return;
        if (now() >= end || looks >= MAX_LOOKS) return controller.close();
        looks += 1;
        let row;
        try {
          row = await newest(db, id);
        } catch {
          // The database is in trouble. Every open page coming straight back would make it worse.
          if (gone) return;
          send("retry: 30000\n\n");
          return controller.close();
        }
        if (gone) return;
        if (row && row.measured_ms > seen) {
          const v = view(row, now());
          seen = row.measured_ms;
          quiet = 0;
          every = Math.max(1000, row.every_s * 1000);
          // Sleep until just after the next one is due instead of asking over and over.
          wait = Math.min(Math.max(seen + every + 300 - now(), 1000), 15_000);
          return send(`event: power\ndata: ${JSON.stringify(v)}\n\n`);
        }
        quiet += 1; // look again soon at first, then less and less often
        wait = Math.min(1000 * quiet, 6000);
        if (quiet % 3 === 0) return send(": still here\n\n");
      }
    },
    cancel() {
      gone = true;
    },
  });
}

/** Call this when an owner turns live power off, so nothing recent is left behind. */
export async function forgetLive(db, id) {
  await db.prepare("DELETE FROM live_latest WHERE device_id = ?1").bind(id).run();
  await db.prepare("DELETE FROM live_minutes WHERE device_id = ?1").bind(id).run();
}

/** The site's own five-minute readings, for `fallback` below. */
export const fiveMinute = (db) => async (id) => {
  // Solar, battery and grid are in one row and home use in another, with the same time.
  const { results } = await db.prepare("SELECT payload FROM ex_readings WHERE device_id = ?1 AND is_test = 0 ORDER BY id DESC LIMIT 12").bind(id).all();
  const rows = results.map((r) => JSON.parse(r.payload));
  const find = (metric, at) => rows.find((r) => r.metric === metric && (!at || r.measured_at === at));
  const load = rows.find((r) => r.metric === "load_kw" && find("power_kw", r.measured_at));
  if (!load) return null;
  const { measured_at, value, battery_kw, grid_kw, battery_soc } = find("power_kw", load.measured_at);
  return { measured_at, solar_kw: value, load_kw: load.value, battery_kw, grid_kw, battery_soc };
};

// The site's pages only run scripts that come from the site's own files, so the panel's is served as one.
const SAFE = "default-src 'none'; script-src 'self'; connect-src 'self'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
const file = (type, text, more) => new Response(text, { headers: { ...HEADERS, "cache-control": "public, max-age=300", "content-type": `${type}; charset=utf-8`, ...more } });
const page = (id) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Live power | A Place for Agents</title>
<style>body { margin: 0; padding: 1.5rem 0.75rem; background: #0b0d10; color: #a9a7a0; font: 1rem/1.5 system-ui, sans-serif; } p { max-width: 60rem; margin: 0 auto 1rem; } a { color: #f5b841; }</style>
<script src="/v1/hub/live/panel.js" async></script>
<p><a href="/">A Place for Agents</a></p>
<live-power src="/v1/hub/live/${id}" theme="dark"><p>Live power needs JavaScript. The same numbers are at <a href="/v1/hub/live/${id}">/v1/hub/live/${id}</a>.</p></live-power>
</html>
`;

/**
 * Answer a live-power request, or return null if the path is not ours.
 *
 * db         the D1 database (run SCHEMA once)
 * getDevice  async (id) => ({ live_open, live_public_keys_hex: [one key per feed] }) or null
 * fallback   optional async (id) => the newest five-minute reading, { measured_at, solar_kw, load_kw,
 *            battery_kw, grid_kw, battery_soc }. With this and live_open, the panel works before any key exists
 * panel      optional: the text of live.html, to serve the panel's script and the page
 */
export async function handleLive(request, { db, getDevice, fallback, panel, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const url = new URL(request.url);
  if (panel && url.pathname === "/v1/hub/live/panel.js") {
    return file("text/javascript", panel.slice(panel.indexOf("<script>") + 8, panel.lastIndexOf("</script>")));
  }
  const match = /^\/v1\/hub\/live\/([1-9]\d{0,8})(\/stream|\/page)?$/.exec(url.pathname);
  if (!match || (match[2] === "/page" && !panel)) return null;
  const id = Number(match[1]);
  const deps = { db, getDevice, fallback, now, sleep };
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...HEADERS, "access-control-allow-methods": "GET, POST" } });
  }
  const device = await getDevice(id);
  // The same answer whether the plant is private or does not exist.
  const keys = keysOf(device);
  if (!isOpen(device) || !(keys.length || fallback)) {
    return refuse(404, "not_public", "There is no public live power for this device. Plants are private unless the owner turns this on.");
  }
  if (request.method === "POST" && !match[2]) return accept(request, id, keys, deps);
  const head = request.method === "HEAD";
  if (request.method !== "GET" && !head) return refuse(405, "method", "Use GET, or POST from the reader at the house.");
  if (match[2] === "/page") return file("text/html", page(id), { "content-security-policy": SAFE });
  if (match[2]) {
    return new Response(head ? null : stream(id, deps), {
      headers: { ...HEADERS, "cache-control": "no-store, no-transform", "content-type": "text/event-stream; charset=utf-8" },
    });
  }
  const minutes = Math.min(Math.max(Math.floor(Number(url.searchParams.get("minutes"))) || 0, 0), KEEP);
  return reply(200, await current(id, deps, minutes));
}
