// Checks a site that shows live power, from the outside:
//   node check.mjs https://aplaceforagents.com/v1/hub/live/2
// To see that a false reading is refused, it sends one. Needs Node 22, and nothing else.
import { webcrypto } from "node:crypto";

const url = process.argv[2]?.replace(/\/$/, "");
if (!/^https?:\/\/.+\/v1\/hub\/live\/\d+$/.test(url ?? "")) {
  console.error("Usage: node check.mjs https://aplaceforagents.com/v1/hub/live/2");
  process.exit(2);
}
const KNOWN = ["type", "device_id", "measured_at", "every_s", "source", "operator", "independent_agent", "solar_kw", "load_kw", "battery_kw",
  "grid_kw", "battery_soc", "generator_kw", "grid_hz", "solar_kwh_today", "to_grid_kwh_today", "from_grid_kwh_today"];
const bytes = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
const get = (to, options) => fetch(to, { signal: AbortSignal.timeout(20_000), ...options });
let failed = 0;
async function check(what, how) {
  let said;
  try { said = await how(); } catch (e) { said = [false, e.cause?.message ?? e.message]; }
  if (!said[0]) failed += 1;
  console.log(`${said[0] ? "  ok" : "  NO"}  ${what}${said[1] ? `: ${said[1]}` : ""}`);
}

let now = {};
await check("It answers with a reading", async () => {
  const r = await get(url);
  if (!r.ok) return [false, `it said ${r.status}`];
  now = await r.json();
  return [!!now.reading, now.reading ? `"${now.status}", ${Math.round(now.age_s)} seconds old, from ${now.reading.source ?? "the five-minute readings"}` : "there is none"];
});
await check("Nothing in between keeps old copies", async () => {
  await new Promise((ok) => setTimeout(ok, 1100));
  const later = await (await get(url)).json();
  return [Date.parse(later.served_at) - Date.parse(now.served_at) >= 1000];
});
await check("The reading holds nothing but power numbers and labels", () => {
  const extra = Object.keys(now.reading).filter((k) => !KNOWN.includes(k));
  return [!extra.length, extra.join(", ")];
});
if (now.signed) {
  await check("Its signature is right, and covers the numbers shown", async () => {
    const { payload, signature_hex, public_key_hex } = now.signed;
    const key = await webcrypto.subtle.importKey("raw", bytes(public_key_hex), { name: "Ed25519" }, false, ["verify"]);
    const right = await webcrypto.subtle.verify({ name: "Ed25519" }, key, bytes(signature_hex), new TextEncoder().encode(payload));
    return [right && JSON.stringify(JSON.parse(payload)) === JSON.stringify(now.reading)];
  });
} else console.log("   -  No live feed is running, so there is no signature to check yet");
await check("A false reading is refused", async () => {
  // The newest one with a digit changed, or one made up if nothing is signed yet
  const payload = now.signed ? now.signed.payload.replace(/("load_kw":\d*\.?\d*)(\d)/, (_, a, b) => a + ((+b + 1) % 10)) : "{}";
  const r = await get(url, { method: "POST", body: JSON.stringify({ payload, signature_hex: now.signed?.signature_hex ?? "0".repeat(128) }) });
  return [r.status === 403 && payload !== now.signed?.payload, `it said ${r.status}`];
});
await check("Open pages are sent new readings", async () => {
  const start = Date.now();
  const r = await get(`${url}/stream`);
  if (!r.ok || !/^text\/event-stream/.test(r.headers.get("content-type") ?? "")) return [false, `it said ${r.status}`];
  const decoder = new TextDecoder();
  for await (const chunk of r.body) if (/event: power|: still here/.test(decoder.decode(chunk, { stream: true }))) return [true, `the first word came after ${((Date.now() - start) / 1000).toFixed(1)} seconds`];
  return [false, "it ended without a word"];
});
await check("The page with the panel is there, and so is the panel's script", async () => {
  const [page, script] = await Promise.all([get(`${url}/page`), get(new URL("panel.js", url))]);
  if (!page.ok || !script.ok) return [false, `they said ${page.status} and ${script.status}`];
  const is = async (r, type, words) => r.headers.get("content-type")?.startsWith(type) && (await r.text()).includes(words);
  return [(await is(page, "text/html", "<live-power ")) && (await is(script, "text/javascript", 'customElements.define("live-power"'))];
});
await check("A plant that isn't public answers 404", async () => {
  const r = await get(url.replace(/\d+$/, "999999999"));
  return [r.status === 404, `it said ${r.status}`];
});
console.log(failed ? `${failed} of these need a look.` : "All good.");
process.exit(failed ? 1 : 0);
