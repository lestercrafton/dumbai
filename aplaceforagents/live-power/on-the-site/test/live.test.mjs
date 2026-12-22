// node --test on-the-site/test/live.test.mjs
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { D1 } from "./d1.mjs";
import { fiveMinute, forgetLive, handleLive, SCHEMA } from "../live.js";

const T0 = Date.parse("2026-12-22T18:00:00.000Z");
const key = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, hex: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex") };
};
const iso = (ms) => new Date(ms).toISOString();

// Real reading 6138, with the signs the five-minute readings use. The inverter keeps 20 W as heat.
function reading(ms, { solar = 0, load = 0.538, battery = -0.968, soc = 58, ...rest } = {}) {
  return {
    type: "live-power-1", device_id: 2, measured_at: iso(ms), every_s: 5,
    source: "eg4-inverter-local", operator: "site owner", independent_agent: false,
    solar_kw: solar, load_kw: load, battery_kw: battery, grid_kw: Number((load + battery - solar + 0.02).toFixed(3)),
    battery_soc: soc, grid_hz: 60, ...rest,
  };
}

function site({ open = true, fallback, panel } = {}) {
  const k = key(); // the reader at the house
  const cloud = key(); // the site's own feed from the manufacturer's cloud
  const s = { k, cloud, db: new D1(SCHEMA), t: T0, slept: [], onSleep: null };
  s.devices = {
    2: { live_open: open, live_public_keys_hex: [k.hex, cloud.hex] }, // the house in these tests
    3: { live_open: undefined, live_public_keys_hex: [k.hex] }, // a private one
    5: { live_open: true, live_public_keys_hex: [k.hex] }, // another public one
  };
  const deps = {
    db: s.db, fallback, panel, now: () => s.t,
    getDevice: async (id) => s.devices[id] ?? null,
    sleep: async (ms) => {
      s.slept.push(ms);
      s.t += ms;
      await s.onSleep?.();
    },
  };
  s.call = (path, init) => handleLive(new Request("https://square.example" + path, init), deps);
  s.get = async (path = "/v1/hub/live/2") => (await s.call(path)).json();
  s.seal = (r, signer = k) => {
    const payload = typeof r === "string" ? r : JSON.stringify(r);
    return { payload, signature_hex: signBytes(null, Buffer.from(payload), signer.privateKey).toString("hex") };
  };
  s.post = (r, { path = "/v1/hub/live/2", signer } = {}) => s.call(path, { method: "POST", body: JSON.stringify(s.seal(r, signer)) });
  return s;
}
const expect = async (response, status, words) => {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  if (words) assert.match(body.message, words);
  return body;
};

test("a reading goes in and comes straight back out, with its age", async () => {
  const s = site();
  await expect(await s.post(reading(T0 - 800)), 201);
  s.t += 2200;
  const got = await s.get();
  assert.equal(got.status, "live");
  assert.equal(got.age_s, 3);
  assert.deepEqual([got.reading.load_kw, got.reading.battery_kw, got.reading.grid_kw], [0.538, -0.968, -0.41]);
  assert.match(got.note, /not an independent meter/);
});

test("what visitors get can be checked with nothing but the public key", async () => {
  const s = site();
  await s.post(reading(T0));
  const { signed, reading: shown } = await s.get();
  const k = await crypto.subtle.importKey("raw", Buffer.from(signed.public_key_hex, "hex"), { name: "Ed25519" }, false, ["verify"]);
  const ok = (text) => crypto.subtle.verify("Ed25519", k, Buffer.from(signed.signature_hex, "hex"), new TextEncoder().encode(text));
  assert.equal(await ok(signed.payload), true);
  assert.equal(await ok(signed.payload.replace("0.538", "0.539")), false);
  assert.deepEqual(JSON.parse(signed.payload), shown);
});

test("a plant is private unless the owner turned live power on", async () => {
  const s = site();
  await s.post(reading(T0));
  for (const path of ["/v1/hub/live/3", "/v1/hub/live/3/stream", "/v1/hub/live/99"]) {
    await expect(await s.call(path), 404, /private unless the owner/);
  }
  await expect(await s.post(reading(T0 + 5000, { device_id: 3 }), { path: "/v1/hub/live/3" }), 404);
  s.devices[2].live_open = false; // the owner turns it off again
  await expect(await s.call("/v1/hub/live/2"), 404);
  await expect(await s.post(reading(T0 + 5000)), 404);
  await forgetLive(s.db, 2);
  s.devices[2].live_open = true;
  const got = await s.get("/v1/hub/live/2?minutes=60");
  assert.deepEqual([got.status, got.reading, got.history.rows.length], ["off", null, 0]);
});

test("only a clear yes opens a plant", async () => {
  const s = site();
  for (const yes of [true, 1]) assert.equal(((s.devices[2].live_open = yes), await s.call("/v1/hub/live/2")).status, 200, String(yes));
  for (const no of [undefined, null, false, 0, 2, "", "0", "1", "no", "true", "false", {}, []]) {
    assert.equal(((s.devices[2].live_open = no), await s.call("/v1/hub/live/2")).status, 404, JSON.stringify(no));
  }
});

test("private and unknown plants look exactly the same", async () => {
  const s = site({ fallback: async () => ({ measured_at: iso(T0), solar_kw: 1, load_kw: 1, battery_kw: 0, grid_kw: 0, battery_soc: 70 }) });
  for (const [path, init] of [["", {}], ["/stream", {}], ["?minutes=15", {}], ["", { method: "POST", body: JSON.stringify(s.seal(reading(T0))) }], ["", { method: "DELETE" }]]) {
    const [a, b] = await Promise.all(["3", "99"].map(async (id) => {
      const r = await s.call(`/v1/hub/live/${id}${path}`, init);
      return JSON.stringify([r.status, [...r.headers], await r.text()]);
    }));
    assert.equal(a, b);
    assert.match(a, /^\[404/);
  }
});

test("two houses never mix", async () => {
  const s = site();
  for (let i = 0; i < 3; i++) {
    s.t = T0 + i * 5000;
    await expect(await s.post(reading(s.t)), 201);
    await expect(await s.post(reading(s.t, { device_id: 5, load: 2 }), { path: "/v1/hub/live/5" }), 201);
  }
  const loads = async (id) => (await s.get(`/v1/hub/live/${id}?minutes=15`)).history.rows.map((r) => r[2]);
  assert.deepEqual([await loads(2), await loads(5)], [[0.538, 0.538, 0.538], [2, 2, 2]]);
  await forgetLive(s.db, 5);
  assert.deepEqual([(await loads(2)).length, (await s.get()).status], [3, "live"]);
  assert.deepEqual([(await loads(5)).length, (await s.get("/v1/hub/live/5")).status], [0, "off"]);
});

test("two feeds: the fast one wins, and the slow one takes over by itself when it stops", async () => {
  const s = site();
  const slow = (ms, more) => reading(ms, { source: "eg4-cloud", every_s: 120, ...more });
  await expect(await s.post(slow(T0 - 90_000), { signer: s.cloud }), 201);
  let got = await s.get();
  assert.deepEqual([got.status, got.reading.source, got.signed.public_key_hex], ["live", "eg4-cloud", s.cloud.hex]);
  for (let i = 0; i < 24; i++) {
    s.t = T0 + i * 5000;
    await expect(await s.post(reading(s.t)), 201);
  }
  await expect(await s.post(slow(T0 + 30_000), { signer: s.cloud }), 409); // measured earlier, so it changes nothing
  got = await s.get();
  assert.deepEqual([got.reading.source, got.signed.public_key_hex], ["eg4-inverter-local", s.k.hex]);
  s.t = T0 + 240_000; // the reader at the house has been quiet for two minutes
  assert.equal((await s.get()).status, "late");
  await expect(await s.post(slow(T0 + 150_000), { signer: s.cloud }), 201);
  got = await s.get("/v1/hub/live/2?minutes=15");
  assert.deepEqual([got.status, got.reading.source, got.age_s], ["live", "eg4-cloud", 90]);
  const beats = got.history.rows.map((r) => r.at(-1)); // each point says how far apart its feed is
  assert.deepEqual(beats.filter((v, i) => v !== beats[i - 1]), [120, 5, 120]);
  s.t += 5000;
  await expect(await s.post(reading(s.t)), 201); // and the fast one is back
  assert.equal((await s.get()).reading.source, "eg4-inverter-local");
});

test("a slow feed whose clock runs fast can't push the working one aside", async () => {
  const s = site();
  for (let i = 0; i < 40; i++) {
    s.t = T0 + i * 5000;
    await expect(await s.post(reading(s.t)), 201);
    // the cloud's record is really 20 s old, but the inverter's clock is 25 s fast
    await expect(await s.post(reading(s.t + 5000, { source: "eg4-cloud", every_s: 120 }), { signer: s.cloud }), 409, /faster feed/);
  }
  assert.equal((await s.get()).reading.source, "eg4-inverter-local");
  s.t += 16_000; // three beats missed
  await expect(await s.post(reading(s.t, { source: "eg4-cloud", every_s: 120 }), { signer: s.cloud }), 201);
  s.t += 2000;
  await expect(await s.post(reading(s.t)), 201);
  s.t += 2000;
  await expect(await s.post(reading(s.t, { every_s: 60 })), 201); // one feed may change its own pace
});

test("only a registered key can post", async () => {
  const s = site();
  await expect(await s.post(reading(T0), { signer: key() }), 403, /not signed by a key/);
  const doc = s.seal(reading(T0));
  doc.payload = doc.payload.replace("58", "99");
  await expect(await s.call("/v1/hub/live/2", { method: "POST", body: JSON.stringify(doc) }), 403);
  assert.equal(s.db.count.writes, 0);
});

test("old, early, repeated and too-frequent readings are refused", async () => {
  const s = site();
  await expect(await s.post(reading(T0 - 61_000)), 422, /too old.*clock/);
  await expect(await s.post(reading(T0 - 361_000, { every_s: 120 })), 422, /too old/);
  await expect(await s.post(reading(T0 - 901_000, { every_s: 600 })), 422, /too old/);
  await expect(await s.post(reading(T0 + 11_000)), 422, /future.*clock/);
  await expect(await s.post(reading(T0)), 201);
  await expect(await s.post(reading(T0)), 409);
  await expect(await s.post(reading(T0 - 5000)), 409);
  await expect(await s.post(reading(T0 + 999)), 409);
  await expect(await s.post(reading(T0 + 1000)), 201);
});

test("readings that make no sense are refused", async () => {
  const s = site();
  const bad = {
    "a different device": { device_id: 7 },
    "a different type": { type: "power_kw" },
    "no time": { measured_at: undefined },
    "not UTC": { measured_at: "2026-12-22T18:00:00+01:00" },
    "not a date": { measured_at: "2026-13-45T18:00:00.000Z" },
    "text for a number": { load_kw: "0.538" },
    "missing number": { load_kw: undefined },
    "too big": { solar_kw: 5000 },
    "charge over 100": { battery_soc: 101 },
    "does not add up": { load_kw: 3 },
    "every never": { every_s: 0 },
    "a serial number": { inverter_serial: "1234567890" },
    "a serial number as the source": { source: "1234567890" },
    "a claim to be independent": { independent_agent: true },
    "no label": { operator: undefined },
    "a counter that ran over": { solar_kwh_today: 6553.5 },
    "more generator than the numbers can hold": { generator_kw: 3 },
  };
  for (const [name, change] of Object.entries(bad)) {
    const r = await s.post({ ...reading(T0), ...change });
    assert.equal(r.status, 422, name);
  }
  for (const text of ["null", "[]", "3", "{", '"x"']) assert.ok([400, 422].includes((await s.post(text)).status), text);
  for (const body of ["", "{", "null", "[]", '{"payload":1}', '{"payload":"{}","signature_hex":"zz"}']) {
    assert.equal((await s.call("/v1/hub/live/2", { method: "POST", body })).status, 400, body);
  }
  assert.equal((await s.call("/v1/hub/live/2", { method: "POST", body: "x".repeat(5000) })).status, 413);
  assert.equal(s.db.count.writes, 0);
  await expect(await s.post(reading(T0, { load: 3.538, battery: -0.968, grid_kw: -0.41, generator_kw: 3 })), 201); // a generator running
});

test("nothing can hide behind a repeated field", async () => {
  const s = site();
  const text = JSON.stringify(reading(T0));
  for (const twice of [
    text.replace('"source":', '"source":"1234567890","source":'),
    text.replace('"source":', '"sou\\u0072ce":"1234567890","source":'),
    text.replace('"source":', '"source" : "12 Any Street", "source":'),
    text.replace('"source":', '"source":"\\":","source":'),
  ]) {
    assert.deepEqual(Object.keys(JSON.parse(twice)).length, Object.keys(JSON.parse(text)).length);
    await expect(await s.post(twice), 422, /twice/);
  }
  await expect(await s.post(text.replaceAll('":', '": ').replaceAll(',"', ', "')), 201); // ordinary spacing is fine
});

test("a huge body is dropped after the first few kilobytes", async () => {
  const s = site();
  let sent = 0;
  const body = new ReadableStream({
    pull(c) {
      sent += 1024;
      sent > 1e8 ? c.close() : c.enqueue(new Uint8Array(1024).fill(120));
    },
  });
  await expect(await s.call("/v1/hub/live/2", { method: "POST", body, duplex: "half" }), 413);
  assert.ok(sent <= 16_384, `${sent} bytes taken`);
});

test("every answer may be read from any page and is never stored on the way", async () => {
  const s = site();
  await s.post(reading(T0));
  for (const [path, init] of [["", {}], ["?minutes=15", {}], ["/stream", {}], ["", { method: "POST", body: "{" }], ["", { method: "PUT", body: "{" }]]) {
    const r = await s.call("/v1/hub/live/2" + path, init);
    assert.equal(r.headers.get("access-control-allow-origin"), "*", path);
    assert.match(r.headers.get("cache-control"), /^no-store/, path);
    await r.body.cancel();
  }
});

test("the real readings this house has published are all accepted", async () => {
  // solar, home, battery, grid in kW: posts 1577, -156 (daytime), window 6 (night), window 8 (12 kW, post 1409)
  const real = [[2.654, 0.414, 2.187, 0], [9.636, 1.891, 7.552, 0], [9.112, 0.445, 8.486, 0], [9.03, 5.87, 2.981, 0], [8.581, 5.787, 2.625, 0],
    [0, 0.538, -0.968, -0.41], [0, 0.378, -0.969, -0.566], [0.13, 0.236, -12.055, -11.141], [0.13, 0.42, -12.032, -11.005]];
  const s = site();
  for (const [i, [solar_kw, load_kw, battery_kw, grid_kw]] of real.entries()) {
    s.t = T0 + i * 5000;
    await expect(await s.post(reading(s.t, { solar_kw, load_kw, battery_kw, grid_kw })), 201);
  }
  for (const change of [{ grid_kw: 11.141 }, { battery_kw: 12.055 }, { load_kw: 2.2 }]) {
    s.t += 5000;
    await expect(await s.post(reading(s.t, { solar_kw: 0.13, load_kw: 0.236, battery_kw: -12.055, grid_kw: -11.141, ...change })), 422, /do not match/);
  }
});

test("status follows age: live, late, off", async () => {
  const s = site();
  assert.equal((await s.get()).status, "off");
  await s.post(reading(T0));
  const at = async (seconds) => ((s.t = T0 + seconds * 1000), (await s.get()).status);
  assert.deepEqual([await at(20), await at(21), await at(900), await at(901)], ["live", "late", "late", "off"]);
});

test("nothing older than fifteen minutes is ever called live", async () => {
  const s = site();
  await expect(await s.post(reading(T0, { every_s: 600 })), 201);
  const at = async (seconds) => ((s.t = T0 + seconds * 1000), (await s.get()).status);
  assert.deepEqual([await at(890), await at(900), await at(901), await at(1804)], ["live", "live", "off", "off"]);
});

test("the answer says when it was given, so a slow connection can't make it look fresher", async () => {
  const s = site();
  await s.post(reading(T0 + 9000)); // the clock at the house is nine seconds fast
  let got = await s.get();
  assert.deepEqual([got.age_s, got.served_at], [0, iso(T0)]);
  s.t += 12_000;
  got = await s.get();
  assert.deepEqual([got.age_s, got.served_at], [3, iso(T0 + 12_000)]);
  await forgetLive(s.db, 2);
  assert.equal((await s.get()).served_at, iso(T0 + 12_000));
});

test("with no reader at the house, the five-minute reading is shown and labelled", async () => {
  const five = { measured_at: iso(T0 - 200_000), solar_kw: 1, load_kw: 1, battery_kw: 0, grid_kw: 0, battery_soc: 70 };
  const s = site({ fallback: async () => five });
  let got = await s.get();
  assert.deepEqual([got.status, got.age_s, got.reading.every_s, got.signed], ["slow", 200, 300, undefined]);
  await s.post(reading(T0));
  assert.equal((await s.get()).status, "live"); // the live one takes over
  s.t = T0 + 300_000;
  assert.deepEqual([(await s.get()).status, (await s.get()).age_s], ["late", 300]); // still the newest there is
  five.measured_at = iso(T0 + 200_000);
  got = await s.get();
  assert.deepEqual([got.status, got.age_s], ["slow", 100]); // now the regular one is newer
  s.t = T0 + 901_000;
  five.measured_at = iso(s.t - 100_000);
  got = await s.get();
  assert.deepEqual([got.status, got.age_s], ["slow", 100]);
  five.measured_at = iso(T0 - 5000); // the regular feed stopped too
  got = await s.get();
  assert.deepEqual([got.status, got.reading.type], ["off", "live-power-1"]);
});

test("with only the five-minute reading, the panel works before any key exists", async () => {
  let five;
  const s = site({ fallback: async () => (five instanceof Error ? Promise.reject(five) : five) });
  s.devices[2].live_public_keys_hex = null;
  const good = { measured_at: iso(T0 - 100_000), solar_kw: 2.654, load_kw: 0.414, battery_kw: 2.187, grid_kw: 0, battery_soc: 33 };
  const as = async (r) => ((five = r), await s.get());
  const plain = { ...good, every_s: 300 };
  assert.deepEqual([(await as(good)).status, (await as(good)).reading, (await as(good)).age_s], ["slow", plain, 100]);
  // however the site's table writes the time
  for (const measured_at of [iso(T0 - 100_000).slice(0, 19).replace("T", " "), T0 - 100_000, "2026-12-22T11:58:20-06:00", new Date(T0 - 100_000)]) {
    assert.deepEqual((await as({ ...good, measured_at })).reading, plain, String(measured_at));
  }
  // fields we don't know are not passed on
  assert.deepEqual((await as({ ...good, inverter_serial: "1234567890", source: "somewhere" })).reading, plain);
  assert.equal((await as({ ...good, measured_at: iso(T0 + 4000) })).age_s, 0); // a clock a little fast
  for (const bad of [null, undefined, {}, "x", new Error("no such table"), { ...good, solar_kw: 2654, load_kw: 414 }, { ...good, load_kw: null }, { ...good, load_kw: "0.4" },
    { ...good, battery_soc: undefined }, { ...good, measured_at: "yesterday" }, { ...good, measured_at: null }, { ...good, measured_at: iso(T0 + 60_000) }]) {
    assert.deepEqual([(await as(bad)).status, (await as(bad)).reading], ["off", null], JSON.stringify(bad));
  }
  assert.equal((await as({ ...good, measured_at: iso(T0 - 901_000) })).status, "off");
  five = good;
  await expect(await s.post(reading(T0)), 403); // but nobody can post
});

test("the site's own five-minute readings are read straight from its table", async () => {
  // Four of this house's public readings, word for word: solar, battery and grid in one row, home use in the next
  const real = {
    6135: '{"device_id":2,"measured_at":"2026-12-05T01:59:44.101Z","nonce":"ccce2b4d24306279","source":"eg4-inverter","operator":"site owner","independent_agent":false,"status":"normal","metric":"power_kw","value":0,"unit":"kW","window_start":"2026-12-05T01:58:44.729Z","window_end":"2026-12-05T01:59:44.101Z","battery_soc":58,"battery_kw":-0.57,"grid_kw":0,"seq":1392,"prev_sha256":"cf295405a94279f94c6d81c363e5c813a83d80d62cba2888b77c02d822aa728d"}',
    6136: '{"device_id":2,"measured_at":"2026-12-05T01:59:44.101Z","nonce":"7eb8da30cacfc3ca","source":"eg4-inverter","operator":"site owner","independent_agent":false,"status":"normal","metric":"load_kw","value":0.558,"unit":"kW","window_start":"2026-12-05T01:58:44.729Z","window_end":"2026-12-05T01:59:44.101Z","seq":1392,"prev_sha256":"976478e0a05cbad5d7effbfa3e44c4e0eaec1b439a9e2cef591b15651ed15b7f"}',
    6138: '{"device_id":2,"measured_at":"2026-12-05T02:00:44.007Z","nonce":"f8366733f9e27539","source":"eg4-inverter","operator":"site owner","independent_agent":false,"status":"normal","metric":"power_kw","value":0,"unit":"kW","window_start":"2026-12-05T01:59:44.101Z","window_end":"2026-12-05T02:00:44.007Z","battery_soc":58,"battery_kw":-0.968,"grid_kw":-0.41,"seq":1393,"prev_sha256":"0d83f04a7dcda114ef96bcb1ae673b4160a1ad2bdecf445e8d9741136a35ad04"}',
    6139: '{"device_id":2,"measured_at":"2026-12-05T02:00:44.007Z","nonce":"e9552985b49dd646","source":"eg4-inverter","operator":"site owner","independent_agent":false,"status":"normal","metric":"load_kw","value":0.538,"unit":"kW","window_start":"2026-12-05T01:59:44.101Z","window_end":"2026-12-05T02:00:44.007Z","seq":1393,"prev_sha256":"b085fff1346b27c7bcc3375bd29f7eb013220d58be81f9d9f912580a8dcd293a"}',
  };
  const s = site();
  s.db.exec("CREATE TABLE ex_readings (id INTEGER PRIMARY KEY AUTOINCREMENT, device_id INTEGER NOT NULL, payload TEXT NOT NULL, metric TEXT NOT NULL, is_test INTEGER NOT NULL DEFAULT 0)");
  const add = (id, payload, { device = 2, isTest = 0 } = {}) =>
    s.db.prepare("INSERT INTO ex_readings VALUES (?1, ?2, ?3, ?4, ?5)").bind(id, device, payload, JSON.parse(payload).metric, isTest).run();
  const read = fiveMinute(s.db);
  assert.equal(await read(2), null); // nothing yet
  const first = { measured_at: "2026-12-05T01:59:44.101Z", solar_kw: 0, load_kw: 0.558, battery_kw: -0.57, grid_kw: 0, battery_soc: 58 };
  await add(6135, real[6135]);
  assert.equal(await read(2), null); // half a reading isn't shown
  await add(6136, real[6136]);
  assert.deepEqual(await read(2), first);
  await add(6137, '{"metric":"energy_kwh","value":11.2,"measured_at":"2026-12-05T01:59:44.101Z"}');
  await add(6138, real[6138]);
  assert.deepEqual(await read(2), first); // the next one is only half there
  await add(6139, real[6139]);
  const second = { measured_at: "2026-12-05T02:00:44.007Z", solar_kw: 0, load_kw: 0.538, battery_kw: -0.968, grid_kw: -0.41, battery_soc: 58 };
  assert.deepEqual(await read(2), second);
  for (const [id, metric] of [[6140, "power_kw"], [6141, "load_kw"]]) {
    await add(id, JSON.stringify({ metric, value: 9, measured_at: iso(T0), battery_kw: 9, grid_kw: 0, battery_soc: 9 }), { isTest: 1 });
    await add(id + 10, JSON.stringify({ metric, value: 9, measured_at: iso(T0), battery_kw: 9, grid_kw: 0, battery_soc: 9 }), { device: 7 });
  }
  assert.deepEqual(await read(2), second); // not test rows, and not another house's
  await add(6160, JSON.stringify({ metric: "load_kw", value: 9, measured_at: iso(T0) }));
  assert.deepEqual(await read(2), second); // home use alone isn't a reading either
  // and all the way to what a visitor gets
  const shown = await handleLive(new Request("https://square.example/v1/hub/live/2"), { db: s.db, fallback: read, now: () => Date.parse(second.measured_at) + 90_000, getDevice: async () => ({ live_open: true }) });
  const { status, age_s, reading: r } = await shown.json();
  assert.deepEqual([status, age_s, r], ["slow", 90, { ...second, every_s: 300 }]);
});

test("the panel comes as a file and as a page, both safe under the site's own rules", async () => {
  const html = readFileSync(new URL("../live.html", import.meta.url), "utf8");
  const s = site({ panel: html });
  const js = await s.call("/v1/hub/live/panel.js");
  assert.equal(js.headers.get("content-type"), "text/javascript; charset=utf-8");
  const code = await js.text();
  assert.ok(html.includes(`<script>${code}</script>`) && code.includes('customElements.define("live-power"') && !code.includes("<script"));
  new Function(code); // it parses
  const page = await s.call("/v1/hub/live/2/page");
  assert.deepEqual([page.status, page.headers.get("content-type")], [200, "text/html; charset=utf-8"]);
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'; script-src 'self'; connect-src 'self'/);
  const text = await page.text();
  assert.match(text, /<live-power src="\/v1\/hub\/live\/2" theme="dark">/);
  assert.deepEqual(text.match(/<script[^>]*>[^<]*/g), ['<script src="/v1/hub/live/panel.js" async>']); // nothing written into the page, which those rules would block
  assert.equal((await s.call("/v1/hub/live/3/page")).status, 404); // a private house has no page either
  const without = site(); // the panel is optional
  for (const path of ["/v1/hub/live/panel.js", "/v1/hub/live/2/page"]) assert.equal(await without.call(path), null, path);
});

const kept = (s) => s.db.sqlite.prepare("SELECT points FROM live_minutes").all().flatMap((r) => JSON.parse(`[${r.points}]`)).map((p) => p[0]);

test("15 minutes of history, then it is gone", async () => {
  const s = site();
  for (let i = 0; i < 900; i++) {
    s.t = T0 + i * 5000;
    await expect(await s.post(reading(s.t, { load: 0.5 + i / 1000 })), 201);
  }
  const all = (await s.get("/v1/hub/live/2?minutes=15")).history;
  assert.deepEqual(all.columns, ["measured_ms", "solar_kw", "load_kw", "battery_kw", "grid_kw", "battery_soc", "every_s"]);
  assert.equal(all.rows.length, 181);
  assert.deepEqual(all.rows.at(-1), [s.t, 0, 1.399, -0.968, 0.451, 58, 5]);
  assert.equal((await s.get("/v1/hub/live/2?minutes=5")).history.rows.length, 61);
  assert.ok(Math.min(...kept(s)) >= s.t - 16 * 60_000, "nothing older is kept");
  assert.ok(s.db.count.writes <= 900 * 2 + 60, `${s.db.count.writes} row writes for 900 readings in 75 minutes`); // two each, and one a minute to clear up
  for (const q of ["minutes=0", "minutes=x", "minutes=-5", ""]) assert.equal((await s.get("/v1/hub/live/2?" + q)).history, undefined);
  assert.equal((await s.get("/v1/hub/live/2?minutes=1e9")).history.rows.length, 181);
});

test("a slow feed keeps no more than that either", async () => {
  const s = site();
  for (let i = 0; i < 24 * 30; i++) {
    s.t = T0 + i * 120_000;
    await expect(await s.post(reading(s.t, { source: "eg4-cloud", every_s: 120 }), { signer: s.cloud }), 201);
    assert.ok(Math.min(...kept(s)) >= s.t - 16 * 60_000, `after ${i * 2} minutes`);
  }
  s.t += 5 * 3600_000; // the feed stops for five hours, then comes back
  await s.post(reading(s.t, { source: "eg4-cloud", every_s: 120 }), { signer: s.cloud });
  assert.deepEqual(kept(s), [s.t]);
});

test("history is exactly what was measured in that stretch, in order", async () => {
  const s = site();
  const times = Array.from({ length: 700 }, (_, i) => T0 + i * 5000 + (i % 3) * 900);
  const minutes = new Map();
  for (const ms of times) minutes.set(Math.floor(ms / 60_000), [JSON.stringify([ms, 1, 1, 0, 0, 50, 5]), ...(minutes.get(Math.floor(ms / 60_000)) ?? [])]); // newest first, as if posts had overtaken each other
  const put = s.db.sqlite.prepare("INSERT INTO live_minutes VALUES (?, ?, ?)");
  for (const [minute, points] of minutes) for (const id of [2, 5]) put.run(id, minute, id === 2 ? points.join() : JSON.stringify([minute * 60_000 + 1, 9, 9, 0, 0, 9, 5]));
  await s.post(reading(times.at(-1) + 5000 > s.t ? s.t : times.at(-1)));
  for (let i = 3; i < 700; i += 7) {
    s.t = T0 + i * 5000 + 1234;
    for (const back of [1, 2, 7, 14, 15]) {
      const got = (await s.get(`/v1/hub/live/2?minutes=${back}`)).history.rows.map((r) => r[0]);
      assert.deepEqual(got.filter((ms) => ms !== T0), times.filter((ms) => ms >= s.t - back * 60_000 && ms !== T0), `${i} ${back}`);
    }
  }
});

test("turning it off while a reading is being stored leaves nothing behind", async () => {
  for (const moment of ["INSERT INTO live_latest", "INSERT INTO live_minutes", "DELETE FROM live_minutes"]) {
    const s = site();
    await s.post(reading(T0));
    s.t += 5000;
    const prepare = s.db.prepare;
    let done = false;
    s.db.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      if (done || !sql.startsWith(moment)) return statement;
      return { bind: (...args) => ({ run: async () => {
        done = true;
        s.devices[2].live_open = false; // the owner says stop, just before this is written
        await forgetLive(s.db, 2);
        return statement.bind(...args).run();
      } }) };
    };
    await s.post(reading(s.t));
    assert.ok(done, moment);
    const left = ["live_latest", "live_minutes"].map((t) => s.db.sqlite.prepare(`SELECT count(*) n FROM ${t}`).get().n);
    assert.deepEqual(left, [0, 0], moment);
  }
});

const events = (text) => text.split("\n\n").filter((e) => e.startsWith("event: power")).map((e) => JSON.parse(e.split("data: ")[1]));

test("the stream pushes each new reading once, soon after it arrives", async () => {
  const s = site();
  await s.post(reading(T0));
  let next = T0 + 5000;
  s.onSleep = async () => {
    if (s.t > T0 + 1_000_000) throw new Error("the stream never ends");
    while (next <= s.t - 200) {
      const now = s.t;
      s.t = next + 200;
      await s.post(reading(next, { load: 0.5 + (next - T0) / 1e6 }));
      s.t = now;
      next += 5000;
    }
  };
  const response = await s.call("/v1/hub/live/2/stream");
  assert.match(response.headers.get("content-type"), /^text\/event-stream/);
  const text = await response.text();
  assert.ok(text.startsWith("retry: 1000\n\n"));
  const got = events(text);
  assert.equal(new Set(got.map((e) => e.reading.measured_at)).size, got.length);
  assert.ok(got.length >= 25, `${got.length} readings in one connection`);
  assert.ok(Math.max(...got.map((e) => e.age_s)) <= 1.5, "each one reaches the visitor within a second and a half");
  assert.ok(s.db.count.reads <= 40, `${s.db.count.reads} database reads`);
  assert.ok(s.t - T0 <= 250_000, `${(s.t - T0) / 1000} s on one connection`);
});

test("a stream on a slow feed still notices the fast one within seconds, and ends in time", async () => {
  const s = site();
  await s.post(reading(T0, { source: "eg4-cloud", every_s: 120 }), { signer: s.cloud });
  const text = await (await s.call("/v1/hub/live/2/stream")).text();
  assert.equal(events(text).length, 1); // sent once, not at every look
  assert.ok(Math.max(...s.slept) <= 15_000);
  assert.ok(s.t - T0 >= 200_000 && s.t - T0 <= 260_000, `${(s.t - T0) / 1000} s on one connection`);
  // the same with a reading every 15 seconds, right on time, where one look each is enough
  let next = s.t;
  const from = s.t;
  s.onSleep = async () => {
    if (s.t < next) return;
    next += 15_000;
    await s.post(reading(s.t, { every_s: 15 }));
  };
  assert.ok(events(await (await s.call("/v1/hub/live/2/stream")).text()).length >= 10);
  assert.ok(s.t - from <= 260_000, `${(s.t - from) / 1000} s on one connection`);
});

test("when the database is in trouble, open pages are asked to wait instead of rushing back", async () => {
  const s = site();
  await s.post(reading(T0));
  const prepare = s.db.prepare.bind(s.db);
  s.onSleep = () => {
    if (s.t > T0 + 20_000) s.db.prepare = () => { throw new Error("D1_ERROR"); };
  };
  const text = await (await s.call("/v1/hub/live/2/stream")).text();
  assert.ok(text.endsWith("retry: 30000\n\n"));
  assert.ok(events(text).length === 1 && s.t - T0 < 40_000);
  s.db.prepare = prepare;
  await assert.rejects(async () => { s.db.prepare = () => { throw new Error("D1_ERROR"); }; await s.get(); }); // the site's own error page
});

test("a quiet stream stays open, says so, then ends so the browser can reconnect", async () => {
  const s = site();
  const text = await (await s.call("/v1/hub/live/2/stream")).text();
  assert.equal(events(text).length, 0);
  assert.ok(text.includes(": still here"));
  assert.ok(s.db.count.reads <= 40);
  assert.ok(s.t - T0 >= 200_000, `${(s.t - T0) / 1000} s on one connection`);
});

test("a visitor who leaves stops costing anything", async () => {
  const s = site();
  await s.post(reading(T0));
  const reader = (await s.call("/v1/hub/live/2/stream")).body.getReader();
  await reader.read();
  await reader.cancel();
  await new Promise((r) => setTimeout(r, 20));
  const before = s.db.count.reads;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.db.count.reads, before);
});

test("a visitor who leaves while the database is answering causes no error", async () => {
  const s = site();
  await s.post(reading(T0));
  let let_go;
  const prepare = s.db.prepare.bind(s.db);
  s.db.prepare = (sql) => ({ bind: (...a) => ({ first: async () => (await new Promise((r) => (let_go = r)), prepare(sql).bind(...a).first()) }) });
  const failures = [];
  const note = (e) => failures.push(e);
  process.on("unhandledRejection", note);
  const reader = (await s.call("/v1/hub/live/2/stream")).body.getReader();
  await reader.read(); // the "retry" line
  const waiting = reader.read();
  await new Promise((r) => setTimeout(r, 5));
  await reader.cancel();
  let_go();
  await waiting;
  await new Promise((r) => setTimeout(r, 20));
  process.off("unhandledRejection", note);
  assert.deepEqual(failures, []);
});

test("keys work however they were written down", async () => {
  const s = site();
  const spki = "302a300506032b6570032100" + s.k.hex;
  for (const [i, keys] of [s.k.hex, [s.k.hex], [s.k.hex.toUpperCase()], ["0x" + s.k.hex], [spki], [spki.toUpperCase()], JSON.stringify([s.cloud.hex, s.k.hex]),
    `${s.cloud.hex}, ${s.k.hex}`, ` ${s.k.hex}\n`, [null, "zz", s.k.hex]].entries()) {
    s.devices[2].live_public_keys_hex = keys;
    s.t = T0 + i * 5000;
    await expect(await s.post(reading(s.t)), 201);
    assert.equal((await s.get()).signed.public_key_hex, s.k.hex);
  }
});

test("a device with no usable key is private, whatever else is set", async () => {
  for (const live_public_keys_hex of [undefined, null, [], "", ["zz"], [null], "ab".repeat(31), ["ab".repeat(33)], {}]) {
    const r = await handleLive(new Request("https://square.example/v1/hub/live/2"), {
      db: new D1(SCHEMA), getDevice: async () => ({ live_open: true, live_public_keys_hex }),
    });
    assert.equal(r.status, 404, String(live_public_keys_hex));
  }
});

test("other paths and methods", async () => {
  const s = site();
  for (const p of ["/v1/hub/live", "/v1/hub/live/", "/v1/hub/live/x", "/v1/hub/live/02", "/v1/hub/live/2/", "/v1/hub/live/2/stream/x", "/power"]) {
    assert.equal(await s.call(p), null, p);
  }
  assert.equal((await s.call("/v1/hub/live/2", { method: "DELETE" })).status, 405);
  assert.equal((await s.call("/v1/hub/live/2/stream", { method: "POST", body: "{}" })).status, 405);
  assert.equal((await s.call("/v1/hub/live/2", { method: "OPTIONS" })).status, 204);
  assert.equal((await s.call("/v1/hub/live/2", { method: "HEAD" })).status, 200);
  const head = await s.call("/v1/hub/live/2/stream", { method: "HEAD" });
  assert.deepEqual([head.status, head.body, head.headers.get("content-type")], [200, null, "text/event-stream; charset=utf-8"]);
});
