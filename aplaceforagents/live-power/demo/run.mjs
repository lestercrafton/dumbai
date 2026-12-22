// The whole chain on one computer, with a pretend inverter:
//   pretend inverter -> live_power.py -> live.js -> live.html
//
//   node demo/run.mjs          then open http://localhost:8787
//
// Needs Node 22.13 and Python 3.9, or newer. Installs nothing and contacts nobody.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as listen } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 8787);
const python = process.env.PYTHON ?? "python3";
const reader = join(here, "../at-the-house/live_power.py");
const children = [];
let folder;
process.on("exit", () => {
  children.forEach((c) => c.kill());
  if (folder) rmSync(folder, { recursive: true, force: true });
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit());
const fail = (why) => {
  console.error(why);
  process.exit(1);
};

const { D1 } = await import("../on-the-site/test/d1.mjs").catch(() => fail(`This needs Node 22.13 or newer. You have ${process.version}.`));
const { handleLive, SCHEMA } = await import("../on-the-site/live.js");

// Any free port will do for the pretend inverter.
const dongle = await new Promise((ok) => {
  const probe = listen().listen(0, "127.0.0.1", () => {
    const free = probe.address().port;
    probe.close(() => ok(free));
  });
});
folder = mkdtempSync(join(tmpdir(), "live-power-demo-"));
const setup = spawnSync(python, [reader, "--folder", folder, "setup", "--host", "127.0.0.1", "--dongle", "BA12345678",
  "--inverter", "1234567890", "--site", `http://127.0.0.1:${port}`, "--every", process.env.EVERY ?? "5"], { encoding: "utf8" });
if (setup.error) fail(`This needs Python 3.9 or newer, as "${python}". To use another one: PYTHON=/path/to/python3 node demo/run.mjs`);
if (setup.status) fail(setup.stderr);
const publicKey = /[0-9a-f]{64}/.exec(setup.stdout)[0];
const config = JSON.parse(readFileSync(join(folder, "config.json"), "utf8"));
writeFileSync(join(folder, "config.json"), JSON.stringify({ ...config, port: dongle }));

const db = new D1(SCHEMA);
const getDevice = async (id) => (id === 2 ? { live_open: true, live_public_keys_hex: [publicKey] } : null);
const panel = readFileSync(join(here, "../on-the-site/live.html"), "utf8");
const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Demo: pretend house</title><style>body{margin:0;padding:24px 12px;background:#0b0d10}.demo{max-width:960px;margin:0 auto 12px;font:14px system-ui;color:#a9a7a0}</style>
<p class="demo">Demo with a pretend house. None of these numbers are real.</p>
<script src="/v1/hub/live/panel.js" async></script>
<live-power src="/v1/hub/live/2" theme="dark"></live-power></html>`;

createServer(async (req, res) => {
  const body = req.method === "POST" ? Buffer.concat(await req.toArray()) : undefined;
  const request = new Request(`http://127.0.0.1:${port}${req.url}`, { method: req.method, body });
  const answer = (await handleLive(request, { db, getDevice, panel }))
    ?? (req.url === "/" ? new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }) : new Response("not found", { status: 404 }));
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  if (!answer.body) return res.end();
  const out = Readable.fromWeb(answer.body);
  res.on("close", () => out.destroy());
  out.on("error", () => res.end()).pipe(res);
})
  .on("error", (e) => fail(e.code === "EADDRINUSE" ? `Port ${port} is in use. Try another: PORT=8790 node demo/run.mjs` : String(e)))
  .listen(port, "127.0.0.1", () => {
    children.push(spawn(python, [join(here, "sim_inverter.py"), "--port", String(dongle)], { stdio: "inherit" }));
    setTimeout(() => children.push(spawn(python, [reader, "--folder", folder, "run"], { stdio: "inherit" })), 700);
    console.log(`Open http://localhost:${port}   (Ctrl-C to stop)`);
  });
