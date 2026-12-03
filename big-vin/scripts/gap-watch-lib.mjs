// Gap watcher: explain big model-vs-market gaps instead of shrinking them.
// DISPLAY ONLY. Nothing here is read by picks, staking, sims, the bankroll or ranking.
// A gap is homeEdgePoints from /api/slate (model fair home spread minus market home spread, in points).

export const SPORT_PATHS = {
  nfl: 'football/nfl', cfb: 'football/college-football', nba: 'basketball/nba',
  wnba: 'basketball/wnba', cbb: 'basketball/mens-college-basketball', nhl: 'hockey/nhl', mlb: 'baseball/mlb',
};
// |model - market| in spread points at or above which a game gets a dossier and an LLM read.
// Scale: roughly 0.17 of one standard deviation of a game margin, rounded, so about the top
// quarter to third of a normal slate. NHL and MLB lines are 1.5 puck/run lines, so 0.75 is half a line.
export const GAP_THRESHOLDS = { nba: 2.5, cbb: 3.5, wnba: 3.0, nfl: 2.0, cfb: 3.5, nhl: 0.75, mlb: 0.5 };
export const OUTDOOR = new Set(['nfl', 'cfb', 'mlb']);
export const CATEGORIES = ['key_injury', 'suspension', 'lineup_change', 'coach_change', 'travel_rest', 'weather', 'motivation', 'other'];

export const gapOf = g => {
  const e = g?.projection?.homeEdgePoints;
  return typeof e === 'number' && Number.isFinite(e) ? e : null;
};
export const isBigGap = (sport, g) => { const e = gapOf(g); return e !== null && Math.abs(e) >= GAP_THRESHOLDS[sport]; };
export const isOpen = g => g && !g.completed && (g.status === 'scheduled' || g.status === 'pre');

const decode = s => String(s ?? '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

export function parseRss(xml, limit = 10) {
  const out = [];
  for (const m of String(xml).matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const pick = tag => decode((m[1].match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)) || [])[1]);
    const title = pick('title'); if (!title) continue;
    out.push({ title, url: pick('link'), published: pick('pubDate') ? new Date(pick('pubDate')).toISOString() : null, source: pick('source') || 'Google News', sourceUrl: (m[1].match(/<source[^>]*url="([^"]+)"/) || [])[1] ?? null });
    if (out.length >= limit) break;
  }
  return out;
}

async function getJson(url, fetchImpl = fetch) {
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetchImpl(url, { headers: { 'user-agent': 'big-vin-gap-watch/1.0' }, signal: AbortSignal.timeout(20000) });
      if (r.ok) return await r.json();
    } catch { /* retry */ }
  }
  return null;
}
async function getText(url, fetchImpl = fetch) {
  try {
    const r = await fetchImpl(url, { headers: { 'user-agent': 'Mozilla/5.0 big-vin-gap-watch/1.0' }, signal: AbortSignal.timeout(20000) });
    return r.ok ? await r.text() : null;
  } catch { return null; }
}

// League-wide injury table, keyed by ESPN team id. Current state only (not historical).
export async function fetchInjuryTable(sport, fetchImpl = fetch) {
  const d = await getJson(`https://site.api.espn.com/apis/site/v2/sports/${SPORT_PATHS[sport]}/injuries`, fetchImpl);
  const by = {};
  for (const t of d?.injuries ?? []) {
    by[String(t.id)] = (t.injuries ?? []).map(i => ({
      player: i.athlete?.displayName, position: i.athlete?.position?.abbreviation ?? i.athlete?.position?.displayName ?? null,
      status: i.status, date: i.date, note: String(i.shortComment || '').slice(0, 300),
      detail: String(i.longComment || '').slice(0, 400), url: i.athlete?.links?.find(l => l.rel?.includes('playercard'))?.href ?? null,
    })).filter(i => i.player);
  }
  return { available: !!d, byTeam: by };
}

export async function fetchTeamNews(sport, teamId, fetchImpl = fetch, limit = 8) {
  const d = await getJson(`https://site.api.espn.com/apis/site/v2/sports/${SPORT_PATHS[sport]}/news?team=${teamId}&limit=${limit}`, fetchImpl);
  return (d?.articles ?? []).slice(0, limit).map(a => ({
    title: a.headline, summary: String(a.description || '').slice(0, 400), published: a.published ?? null,
    url: a.links?.web?.href ?? null, source: 'ESPN',
  })).filter(a => a.title && a.url);
}
export async function fetchGoogleNews(teamName, sport, fetchImpl = fetch, limit = 8) {
  const label = { nfl: 'NFL', cfb: 'college football', nba: 'NBA', wnba: 'WNBA', cbb: 'college basketball', nhl: 'NHL', mlb: 'MLB' }[sport];
  const q = encodeURIComponent(`"${teamName}" ${label} (injury OR out OR suspended OR coach OR lineup) when:4d`);
  const xml = await getText(`https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`, fetchImpl);
  return xml ? parseRss(xml, limit) : [];
}

// Resolve a Google News redirect to the publisher URL.
export async function decodeGNews(url, fetchImpl = fetch) {
  try {
    const id = new URL(url).pathname.split('/').pop();
    const page = await (await fetchImpl(`https://news.google.com/articles/${id}`, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) })).text();
    const sg = (page.match(/data-n-a-sg="([^"]+)"/) || [])[1], ts = (page.match(/data-n-a-ts="([^"]+)"/) || [])[1];
    if (!sg || !ts) return null;
    const req = ['Fbv4je', JSON.stringify(['garturlreq', [['X', 'X', ['X', 'X'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1], 'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0], id, +ts, sg]), null, 'generic'];
    const r = await fetchImpl('https://news.google.com/_/DotsSplashUi/data/batchexecute', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8', 'user-agent': 'Mozilla/5.0' }, body: 'f.req=' + encodeURIComponent(JSON.stringify([[req]])), signal: AbortSignal.timeout(15000) });
    const m = (await r.text()).match(/garturlres\\",\\"(https?:[^"\\]+)/);
    return m ? m[1] : null;
  } catch { return null; }
}
export function htmlToText(html, max = 12000) {
  const body = String(html).replace(/<(script|style|noscript|svg|nav|footer|header|aside|form)[\s\S]*?<\/\1>/gi, ' ');
  const paras = [...body.matchAll(/<(p|h1|h2|h3|li)[^>]*>([\s\S]*?)<\/\1>/gi)].map(m => decode(m[2])).filter(t => t.length > 40);
  return paras.join('\n').slice(0, max);
}
export const TEAM_QUERIES = [
  '{t} {l} when:7d',
  '{t} {l} (injury OR out OR questionable OR suspended OR "game-time decision") when:7d',
  '{t} {l} (coach OR "press conference" OR interview OR postgame OR practice) when:7d',
  '{t} {l} (site:sbnation.com OR blog OR "film room" OR analysis OR "fan") when:7d',
  '{t} {l} (site:reddit.com OR reddit) when:7d',
  '{t} {l} (local OR beat OR report OR rotation OR lineup) when:7d',
];
// Everything for one team for the week: many searches, then the full text of each article.
export async function fetchBroadNews(teamName, sport, fetchImpl = fetch, { maxItems = 30, maxFetch = 22, textChars = 12000 } = {}) {
  const label = { nfl: 'NFL', cfb: 'college football', nba: 'NBA', wnba: 'WNBA', cbb: 'college basketball', nhl: 'NHL', mlb: 'MLB' }[sport];
  const seen = new Set(); const items = [];
  const lists = await Promise.all(TEAM_QUERIES.map(q => getText(`https://news.google.com/rss/search?q=${encodeURIComponent(q.replace('{t}', `"${teamName}"`).replace('{l}', label))}&hl=en-US&gl=US&ceid=US:en`, fetchImpl)));
  for (const xml of lists) for (const it of xml ? parseRss(xml, 12) : []) { const k = it.title.toLowerCase().slice(0, 60); if (seen.has(k)) continue; seen.add(k); items.push(it); }
  items.sort((a, b) => String(b.published).localeCompare(String(a.published)));
  const kept = items.slice(0, maxItems); let fetched = 0;
  const work = kept.slice(0, maxFetch);
  let misses = 0; // Google serves a bot check when hit too fast; after 3 misses in a row keep headlines only
  for (const it of work) { if (misses >= 3) break;
    const real = await decodeGNews(it.url, fetchImpl); await new Promise(r => setTimeout(r, 600)); if (!real) { misses++; continue; } misses = 0;
    it.url = real;
    if (/reddit\.com|youtube\.com|\/video\/|x\.com|twitter\.com/.test(real)) continue; // blocked or no text; keep headline
    const html = await getText(real, fetchImpl); const t = html ? htmlToText(html, textChars) : '';
    if (t.length > 300) { it.text = t; fetched++; }
  }
  const blogs = await fetchBlogFeeds(kept, fetchImpl, textChars, teamName);
  return { items: [...kept, ...blogs], fullTextCount: fetched + blogs.length };
}

// Fan blogs (SB Nation and independent sites): read the blog's own feed, which carries full post text.
const MAINSTREAM = /espn|yahoo|nba\.com|nfl\.com|nhl\.com|mlb\.com|cbssports|si\.com|nytimes|apnews|foxsports|reddit|youtube|usatoday|bleacherreport|sportsnet|theathletic|nbcsports|cnn|msn|wikipedia|facebook|x\.com/i;
export async function fetchBlogFeeds(items, fetchImpl = fetch, textChars = 12000, teamName = '') {
  const nick = teamName.split(' ').pop().toLowerCase();
  const count = {};
  for (const i of items) if (i.sourceUrl && !MAINSTREAM.test(i.sourceUrl) && !/^https?:\/\/www\.sbnation\.com\/?$/.test(i.sourceUrl)) count[i.sourceUrl] = (count[i.sourceUrl] ?? 0) + 1;
  const hosts = Object.entries(count).sort((a, b) => b[1] - a[1]).slice(0, 4).map(e => e[0].replace(/\/$/, ''));
  const out = [];
  for (const h of hosts) {
    let xml = null; for (const path of ['/rss/index.xml', '/feed', '/rss.xml', '/feed.xml']) { xml = await getText(h + path, fetchImpl); if (xml && /<(entry|item)[ >]/.test(xml)) break; xml = null; }
    if (!xml) continue;
    for (const m of [...xml.matchAll(/<(entry|item)[ >]([\s\S]*?)<\/\1>/g)].slice(0, 6)) {
      const b = m[2]; const title = decode((b.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1]);
      const url = (b.match(/<link[^>]*href="([^"]+)"/) || b.match(/<link>([^<]+)<\/link>/) || [])[1];
      const body = decode((b.match(/<content[^>]*>([\s\S]*?)<\/content>/) || b.match(/<content:encoded>([\s\S]*?)<\/content:encoded>/) || b.match(/<description>([\s\S]*?)<\/description>/) || [])[1]);
      const pub = (b.match(/<(?:published|updated|pubDate)>([^<]+)</) || [])[1];
      if (title && url && body.length > 200 && (!nick || (title + body).toLowerCase().includes(nick))) out.push({ title, url, published: pub ? new Date(pub).toISOString() : null, source: `${new URL(h).hostname} (fan blog feed)`, text: body.slice(0, textChars) });
    }
  }
  return out;
}
// ESPN's league news archive carries full stories (no bot check), filtered to the team.
const espnPages = {};
export async function fetchEspnStories(sport, teamId, fetchImpl = fetch, { days = 7, textChars = 12000, max = 12 } = {}) {
  const sp = { nfl: 'football', cfb: 'football', nba: 'basketball', wnba: 'basketball', cbb: 'basketball', nhl: 'hockey', mlb: 'baseball' }[sport];
  if (!espnPages[sp]) { espnPages[sp] = []; for (let o = 0; o < 300; o += 50) { const d = await getJson(`https://now.core.api.espn.com/v1/sports/news?sport=${sp}&limit=50&offset=${o}`, fetchImpl); espnPages[sp].push(...(d?.headlines ?? [])); } }
  const since = Date.now() - days * 864e5;
  return espnPages[sp].filter(a => new Date(a.published).getTime() > since && (a.categories ?? []).some(c => c.type === 'team' && String(c.teamId) === String(teamId)) && (a.story || a.description))
    .slice(0, max).map(a => ({ title: a.headline, url: a.links?.web?.href ?? null, published: a.published, source: 'ESPN story', text: decode(a.story || a.description).slice(0, textChars) })).filter(a => a.url);
}
export async function fetchGameSummary(sport, gameId, fetchImpl = fetch) {
  const d = await getJson(`https://site.api.espn.com/apis/site/v2/sports/${SPORT_PATHS[sport]}/summary?event=${gameId}`, fetchImpl);
  if (!d) return null;
  const w = d.gameInfo?.weather;
  return {
    weather: w ? { text: w.displayValue ?? null, temperature: w.temperature ?? null, wind: w.gust ?? w.windSpeed ?? null, precipitation: w.precipitation ?? null } : null,
    injuries: Array.isArray(d.injuries) ? d.injuries : null,
  };
}

// Build the dossier: numbered sources so the LLM cites ids and we map them back to real URLs.
export function buildDossier({ sport, game, teams, summary }) {
  const sources = []; const lines = []; const add = (url, label) => { if (!url) return null; let i = sources.findIndex(s => s.url === url); if (i < 0) { sources.push({ id: `S${sources.length + 1}`, url, label }); i = sources.length - 1; } return sources[i].id; };
  const gap = gapOf(game); const p = game.projection;
  lines.push(`GAME: ${game.away.name} at ${game.home.name}. Start ${game.startTime}. ${game.neutralSite ? 'Neutral site.' : ''}`);
  lines.push(`MARKET home spread: ${p.marketHomeSpread ?? game.market?.homeSpread} (negative = home favored). BIG VIN MODEL fair home spread: ${p.fairHomeSpread?.toFixed(1)}.`);
  lines.push(`GAP: ${gap.toFixed(1)} pts. ${gap > 0 ? `The model likes ${game.home.name} ${Math.abs(gap).toFixed(1)} pts MORE than the market does` : `The model likes ${game.away.name} ${Math.abs(gap).toFixed(1)} pts MORE than the market does`}. The question is why the market disagrees.`);
  if (game.injury) {
    const fmt = side => (game.injury[side]?.items ?? []).map(i => `${i.player} (${i.status}, worth ${i.points} pts)`).join('; ') || 'none';
    lines.push(`ALREADY IN THE MODEL (injury table ${game.injury.tableAt}): home ${fmt('home')} | away ${fmt('away')}. Total injury effect ${game.injuryAdjustment ?? 0} pts. Anything listed here is NOT missing info unless its value is clearly too small.`);
  } else lines.push('ALREADY IN THE MODEL: no injury adjustment for this sport (ratings and rest only).');
  if (summary?.weather) lines.push(`WEATHER: ${JSON.stringify(summary.weather)} ${add(`https://www.espn.com/${game.sport}/game/_/gameId/${game.id}`, 'ESPN game page') ?? ''}`);
  for (const side of ['home', 'away']) {
    const t = teams[side]; lines.push(`\n===== ${side.toUpperCase()}: ${game[side].name} =====`);
    if (t.injuries.available === false) lines.push('(ESPN injury table unavailable for this league)');
    else if (!t.injuries.rows.length) lines.push('ESPN injury table: nobody listed.');
    for (const i of t.injuries.rows.slice(0, 40)) {
      const id = add(i.url, `${i.player} injury note`);
      lines.push(`INJURY [${id ?? 'no-url'}] ${i.player} (${i.position ?? '?'}) ${i.status}, updated ${i.date}: ${i.note}`);
    }
    for (const n of [...t.espn, ...t.google].slice(0, 60)) {
      const id = add(n.url, `${n.source}: ${n.title}`);
      lines.push(`NEWS [${id}] ${n.published ?? ''} ${n.source}: ${n.title}${n.summary ? ' | ' + n.summary : ''}${n.text ? '\nFULL TEXT: ' + n.text : ''}`);
    }
  }
  return { text: lines.join('\n'), sources };
}

export const SYSTEM_PROMPT = `You audit a sports betting model. The model's line disagrees with the betting market by a large gap. Using ONLY the dossier (no outside knowledge), decide why.
Classify as one of:
- "explained": the dossier shows information the model is likely MISSING that moves the line in the direction the market sits (the market is on the side opposite to the model's extra lean). Categories: key_injury, suspension, lineup_change, coach_change, travel_rest, weather, motivation, other.
- "unexplained": nothing in the dossier explains the market's position. This is a possible genuine edge, but also may be plain model error.
- "unclear": the dossier is too thin or contradictory to say.
Rules: only count news that is NOT already in the model's injury table; ignore news that moves the line the wrong way; do not invent facts; cite source ids (S1, S2...) that appear in the dossier; if "explained" you must cite at least one source. A routine depth-player absence does not explain a gap; the news must plausibly be worth a meaningful share of the gap (a starter or star, a coach or lineup change, a travel or weather swing). If the model has no injury adjustment for the sport, still require specific, recent, material news. Keep reason under 220 characters.
Reply with ONLY JSON: {"classification":"explained|unexplained|unclear","categories":[...],"reason":"...","sources":["S1"],"confidence":0.0-1.0}`;

export function parseLlmJson(text) {
  const m = String(text ?? '').match(/\{[\s\S]*\}/); if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}
export function finalizeExplanation(raw, sources) {
  if (!raw || !['explained', 'unexplained', 'unclear'].includes(raw.classification)) return { classification: 'unclear', categories: [], reason: 'Reader returned no usable answer.', sources: [], confidence: 0 };
  const byId = Object.fromEntries(sources.map(s => [s.id, s]));
  const cited = (Array.isArray(raw.sources) ? raw.sources : []).map(id => byId[id]).filter(Boolean).map(({ url, label }) => ({ url, label }));
  let classification = raw.classification;
  // An "explained" verdict with no verifiable source is not accepted.
  if (classification === 'explained' && !cited.length) classification = 'unclear';
  return {
    classification, categories: (raw.categories ?? []).filter(c => CATEGORIES.includes(c)),
    reason: String(raw.reason ?? '').slice(0, 260), sources: cited, confidence: Math.max(0, Math.min(1, Number(raw.confidence) || 0)),
  };
}

export const flagText = e => e.classification === 'explained'
  ? `Gap explained: ${e.reason}` : e.classification === 'unexplained' ? 'Unexplained gap' : 'Gap unclear';

// SubQ Savant (OpenAI-compatible). Key from SUBQ_API_KEY, never logged.
export const SUBQ = { url: 'https://api.subq.ai/v1/chat/completions', model: 'subq-savant-1.4', in: 0.10 / 1e6, out: 0.50 / 1e6, cached: 0.01 / 1e6 };
export async function callSubq(prompt, { key = process.env.SUBQ_API_KEY, fetchImpl = fetch, effort = 'low', maxTokens = 8000 } = {}) {
  let r;
  for (let attempt = 0; attempt < 4; attempt++) {
    r = await fetchImpl(SUBQ.url, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(240000),
    body: JSON.stringify({ model: SUBQ.model, messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: prompt }], max_tokens: maxTokens, reasoning_effort: effort }),
    });
    if (r.status !== 429) break;
    await new Promise(res => setTimeout(res, 15000 * (attempt + 1)));
  }
  if (!r.ok) throw new Error(`SubQ HTTP ${r.status}`);
  const j = await r.json(); const u = j.usage ?? {}; const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
  return { text: j.choices?.[0]?.message?.content ?? '', cost: (u.prompt_tokens - cached) * SUBQ.in + cached * SUBQ.cached + (u.completion_tokens ?? 0) * SUBQ.out, usage: u };
}
