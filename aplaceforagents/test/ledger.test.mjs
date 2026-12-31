// node --test test/    (from the package root; run python3 test/make_vectors.py first)
// Cross-checks hub/ledger.js against vectors written by the Python reference.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as J from "../hub/ledger.js";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "vectors");
const load = (f) => JSON.parse(readFileSync(join(DIR, f), "utf8"));
// JSON round trip: -0 -> 0 and undefined -> dropped, on both sides.
const norm = (x) => JSON.parse(JSON.stringify(x));

const files = readdirSync(DIR).filter((f) => f.endsWith(".json")).sort();
const ledgerFiles = files.filter((f) => f.startsWith("ledger_"));

test("vectors are present", () => {
  assert.ok(ledgerFiles.length >= 13, `only ${ledgerFiles.length} ledger vectors`);
});

for (const f of ledgerFiles) {
  test(`ledger vector ${f}`, async () => {
    const v = load(f);
    const input = structuredClone(v.intervals);
    const got = await J.buildLedger(v.intervals, v.profile, v.window, v.opts);
    assert.deepEqual(v.intervals, input, "input intervals must not be mutated");
    assert.equal(got.ledger_digest, v.expected.ledger_digest, "ledger_digest");
    assert.equal(got.readings_digest, v.expected.readings_digest, "readings_digest");
    assert.equal(J.canon(got), J.canon(v.expected), "canon bytes");
    assert.deepStrictEqual(norm(got), norm(v.expected));
    // the expected object hashes to its own digest in JS too
    const { ledger_digest, ...body } = v.expected;
    assert.equal(await J.H(body), ledger_digest);
  });
}

test("intervalsFromSigned: drops tampered rows, pairs loads, sorts by time", async () => {
  const v = load("signed_candidates.json");
  const [ivs, bad] = await J.intervalsFromSigned(v.candidates, v.pub);
  assert.deepStrictEqual(norm(bad), v.expected_bad);
  assert.deepStrictEqual(norm(ivs), norm(v.expected_intervals));
  assert.equal(J.canon(ivs), J.canon(v.expected_intervals));
  const L = await J.buildLedger(ivs, v.profile, v.window);
  assert.equal(L.ledger_digest, v.expected_ledger.ledger_digest);
  assert.equal(J.canon(L), J.canon(v.expected_ledger));
});

test("intervalsFromSigned: verifySigs flag", async () => {
  const v = load("signed_candidates.json");
  const off = await J.intervalsFromSigned(v.unsigned_candidates, v.pub, false);
  assert.deepStrictEqual(norm(off), norm(v.unsigned_expected_noverify));
  const on = await J.intervalsFromSigned(v.unsigned_candidates, v.pub, true);
  assert.deepStrictEqual(norm(on), norm(v.unsigned_expected_verify));
});

test("intervalsFromSettlement and its ledger", async () => {
  const v = load("settlement.json");
  const ivs = J.intervalsFromSettlement(v.readings);
  assert.deepStrictEqual(norm(ivs), norm(v.expected_intervals));
  const L = await J.buildLedger(ivs, v.profile, v.window);
  assert.equal(L.ledger_digest, v.expected_ledger.ledger_digest);
  assert.equal(J.canon(L), J.canon(v.expected_ledger));
});

test("numbers: canon matches Python js_number", () => {
  const v = load("numbers.json");
  assert.ok(v.cases.length > 500);
  for (const [x, s] of v.cases) assert.equal(J.canon(x), s, String(x));
});

test("times: ms and iso match Python", () => {
  const v = load("times.json");
  for (const [s, m, i] of v.cases) {
    assert.equal(J.ms(s), m, s);
    assert.equal(J.iso(m), i, s);
  }
});

test("canon: js-number cases", () => {
  for (const [x, s] of [
    [1e-6, "0.000001"], [1e-7, "1e-7"], [1e21, "1e+21"], [100, "100"], [0.1, "0.1"],
    [123456789012345680000, "123456789012345680000"], [-0.5, "-0.5"], [0, "0"], [-0, "0"],
    [5.90898, "5.90898"], [0.000123, "0.000123"], [1.5e-10, "1.5e-10"], [2 ** 53, "9007199254740992"],
  ]) assert.equal(J.canon(x), s, String(x));
});

test("canon: sorts keys by code point, drops nulls, keeps nulls in lists", () => {
  assert.equal(J.canon({ b: 1, a: null, c: [1e-6, "x", true] }), '{"b":1,"c":[0.000001,"x",true]}');
  assert.equal(J.canon({ "\u{1F600}": 1, "ﬁ": 2, a: undefined }), '{"ﬁ":2,"\u{1F600}":1}');
  assert.equal(J.canon([null, undefined, NaN]), "[null,null,null]");
});

test("r6 rounds half up to 1e-6 and never gives -0", () => {
  assert.equal(J.r6(0.0000005), 0.000001);
  assert.ok(Object.is(J.r6(-0.0000004), 0));
});

test("sha256Hex", async () => {
  assert.equal(await J.sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(await J.sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("Ed25519 RFC 8032 test vector 1 through WebCrypto", async () => {
  const pk = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
  const sig =
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46b" +
    "d25bf5f0595bbe24655141438e7a100b";
  assert.equal(await J.ed25519Verify(pk, new Uint8Array(0), sig), true);
  assert.equal(await J.ed25519Verify(pk, new Uint8Array([0]), sig), false);
  assert.equal(await J.ed25519Verify(pk, new Uint8Array(0), sig.slice(0, -2) + "0c"), false);
  assert.equal(await J.ed25519Verify(pk.slice(0, -2), new Uint8Array(0), sig), false);
  assert.equal(await J.ed25519Verify("zz" + pk.slice(2), new Uint8Array(0), sig), false);
});

test("originBlock: certificate origin blocks match Python", async () => {
  const v = load("origin_blocks.json");
  assert.ok(v.cases.length >= 200, `only ${v.cases.length} origin cases`);
  const levels = new Set();
  for (const c of v.cases) {
    const led = c.ledger ?? load(c.ledger_name).expected;
    const got = await J.originBlock(led, c.delivered_kwh, c.trust);
    levels.add(got.origin_level);
    assert.equal(J.canon(got), J.canon(c.expected), `${c.ledger_name} @ ${c.delivered_kwh}`);
    assert.equal(got.origin_digest, c.expected.origin_digest);
    const { origin_digest, ...body } = c.expected;
    assert.equal(await J.H(body), origin_digest);
  }
  assert.deepEqual([...levels].sort(), ["bounded", "inferred", "measured", "none"]);
  for (const bt of v.bad_trusts) assert.throws(() => J.checkTrust(bt), /meter_trust/, JSON.stringify(bt));
});

test("originBlock: rejects bad delivery", async () => {
  const led = load(ledgerFiles[0]).expected;
  for (const bad of [-1, NaN, Infinity, "1", null, true, undefined]) {
    await assert.rejects(() => J.originBlock(led, bad), /delivered_kwh/);
  }
});
