// Usage: node scripts/gap-watch.mjs [--sports=nba,cbb] [--days=3] [--site=URL] [--out=path] [--no-llm]
// Writes big-vin/data/gap-watch/latest.json. Exits 0 quietly when there is nothing to do.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SPORT_PATHS, GAP_THRESHOLDS, gapOf, isBigGap, isOpen, fetchInjuryTable, fetchTeamNews, fetchBroadNews, fetchEspnStories, fetchGameSummary, buildDossier, parseLlmJson, finalizeExplanation, callSubq, OUTDOOR, SUBQ } from './gap-watch-lib.mjs';

const arg = (k, d) => (process.argv.find(a => a.startsWith(`--${k}=`)) ?? '').split('=')[1] ?? d;
const SITE = arg('site', 'https://big-vin.lestercrafton.workers.dev');
const SPORTS = arg('sports', Object.keys(SPORT_PATHS).join(',')).split(',');
const DAYS = Number(arg('days', 3));
const OUT = arg('out', path.join(path.dirname(fileURLToPath(import.meta.url)), '../data/gap-watch/latest.json'));
const NO_LLM = process.argv.includes('--no-llm');
const MAX_GAMES = Number(arg('max', 60));
const ctDate = off => new Date(Date.now() - 6 * 3600e3 + off * 864e5).toISOString().slice(0, 10);

if (!NO_LLM && !process.env.SUBQ_API_KEY) { console.log('SUBQ_API_KEY not set; skipping quietly (keeping the last published feed)'); process.exit(0); }
const prev = (() => { try { return JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch { return null; } })();
const prevById = Object.fromEntries((prev?.games ?? []).map(g => [`${g.sport}:${g.gameId}`, g]));
const out = { schema: 'gap-watch-v1', generatedAt: new Date().toISOString(), llm: NO_LLM ? null : SUBQ.model, thresholds: GAP_THRESHOLDS, sourcesStatus: {}, costUsd: 0, games: [], skipped: [] };
let games = [];
for (const sport of SPORTS) {
  for (let d = 0; d < DAYS; d++) {
    try {
      const r = await fetch(`${SITE}/api/slate?sport=${sport}&date=${ctDate(d)}&days=1`, { signal: AbortSignal.timeout(45000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      for (const g of (await r.json()).games ?? []) games.push({ ...g, sport });
    } catch (e) { out.skipped.push({ sport, date: ctDate(d), why: `slate unavailable: ${e.message}` }); }
  }
}
const seen = new Set(); games = games.filter(g => { const k = `${g.sport}:${g.id}`; if (seen.has(k)) return false; seen.add(k); return true; });
const big = games.filter(g => isOpen(g) && isBigGap(g.sport, g)).sort((a, b) => Math.abs(gapOf(b)) - Math.abs(gapOf(a))).slice(0, MAX_GAMES);
console.log(`slates: ${games.length} games, ${games.filter(g => isOpen(g) && gapOf(g) !== null).length} open with a line, ${big.length} at or above threshold`);
if (!big.length) { console.log('nothing actionable; skipping quietly'); process.exit(0); }

const injTables = {}; const status = out.sourcesStatus;
for (const sport of new Set(big.map(g => g.sport))) { injTables[sport] = await fetchInjuryTable(sport); status[`espn_injuries_${sport}`] = injTables[sport].available ? Object.values(injTables[sport].byTeam).flat().length : 'unavailable'; }
const bump = (k, ok) => { status[k] = (status[k] ?? 0) + (ok ? 1 : 0); };

for (const g of big) {
  const sport = g.sport; const gap = gapOf(g); const key = `${sport}:${g.id}`;
  const teams = {};
  for (const side of ['home', 'away']) {
    const id = g[side].id;
    const [espn0, stories, broad] = await Promise.all([fetchTeamNews(sport, id), fetchEspnStories(sport, id), fetchBroadNews(g[side].name, sport)]);
    const espn = [...stories, ...espn0.filter(a => !stories.some(s => s.url === a.url))]; status.espn_full_stories = (status.espn_full_stories ?? 0) + stories.length;
    bump('espn_team_news', espn.length > 0); bump('google_news_rss', broad.items.length > 0); status.full_articles_read = (status.full_articles_read ?? 0) + broad.fullTextCount;
    status.reddit_or_blog_headlines = (status.reddit_or_blog_headlines ?? 0) + broad.items.filter(i => /reddit|sbnation|blog/i.test(i.url + i.source)).length;
    teams[side] = { injuries: { available: injTables[sport].available, rows: injTables[sport].byTeam[String(id)] ?? [] }, espn, google: broad.items };
  }
  console.log(`[${new Date().toISOString().slice(11,19)}] ${key} gap ${gap.toFixed(1)} dossier built`);
  const summary = OUTDOOR.has(sport) ? await fetchGameSummary(sport, g.id) : null;
  console.log(`  ${key} collected`);
  const { text, sources } = buildDossier({ sport, game: g, teams, summary });
  const row = {
    sport, gameId: g.id, away: g.away.name, home: g.home.name, startTime: g.startTime, gap: +gap.toFixed(2), threshold: GAP_THRESHOLDS[sport],
    modelFairHomeSpread: +g.projection.fairHomeSpread.toFixed(2), marketHomeSpread: g.projection.marketHomeSpread ?? g.market?.homeSpread ?? null,
    modelLeans: gap > 0 ? g.home.name : g.away.name, dossierChars: text.length, sourceCount: sources.length, checkedAt: new Date().toISOString(),
  };
  if (NO_LLM || !process.env.SUBQ_API_KEY) { out.games.push({ ...row, explanation: { classification: 'unclear', categories: [], reason: 'No LLM key available; dossier collected only.', sources: [], confidence: 0 } }); continue; }
  const old = prevById[key];
  if (old && old.dossierHash === hash(text)) { out.games.push({ ...old, checkedAt: row.checkedAt }); continue; }
  try {
    const r = await callSubq(text); out.costUsd += r.cost;
    out.games.push({ ...row, dossierHash: hash(text), promptTokens: r.usage?.prompt_tokens ?? null, completionTokens: r.usage?.completion_tokens ?? null, costUsd: +r.cost.toFixed(5), explanation: finalizeExplanation(parseLlmJson(r.text), sources) });
  } catch (e) { out.skipped.push({ sport, gameId: g.id, why: `LLM failed: ${e.message}` }); if (old) out.games.push(old); }
}
function hash(s) { let h = 5381; for (const c of s) h = ((h << 5) + h + c.charCodeAt(0)) | 0; return String(h >>> 0); }
out.costUsd = +out.costUsd.toFixed(5);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
const tally = out.games.reduce((a, g) => (a[g.explanation.classification] = (a[g.explanation.classification] ?? 0) + 1, a), {});
console.log(`wrote ${OUT}: ${out.games.length} games`, tally, `cost $${out.costUsd}`, JSON.stringify(status));
