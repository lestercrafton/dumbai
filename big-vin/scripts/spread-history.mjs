/** Free opening and closing spreads, saved per sport for closing-line-value (CLV) research.
 * Game list: big-vin/data/totals/history-<sport>.json (ESPN finals) when that file exists; otherwise recent ESPN
 *   scoreboards (NFL, NHL, MLB have no totals history).
 * Lines: ESPN core odds per event (first listed book), home-team open and close point spread.
 * Output: big-vin/data/spreads/history-<sport>.json, refreshed incrementally.
 * Only nba and cbb files are read by the site's ranking (result-store closingTable); the other sports are saved
 * for reporting and never change picks, stakes or rank. */
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {SPORT_PATHS} from '../lib/feeds/adapter.mjs';
import {parseEvents} from './totals-history.mjs';
const GROUPS={cfb:'&groups=80',cbb:'&groups=50'};
export const SPORTS=['nba','cbb','cfb','nfl','nhl','mlb','wnba'];
const SINCE='2026-08-01';// new sports: do not backfill past seasons
const RECENT_DAYS=60;
const UA={'User-Agent':'big-vin-research/1.0 (+https://github.com/[REDACTED]/dumbai)',Accept:'application/json'};
const num=s=>{const n=Number(String(s??'').replace('PK','0'));return Number.isFinite(n)?n:null;};
async function get(url,fetchImpl=globalThis.fetch){for(let i=0;i<3;i++){try{const r=await fetchImpl(url,{headers:UA,signal:AbortSignal.timeout(20000)});if(r.status===404)return null;if(!r.ok)throw new Error('HTTP '+r.status);return await r.json();}catch(e){if(i===2)throw e;await new Promise(r=>setTimeout(r,800*(i+1)));}}}
async function pool(items,n,fn){let i=0;await Promise.all(Array.from({length:n},async()=>{while(i<items.length){const k=i++;await fn(items[k]);}}));}
const days=n=>Array.from({length:n},(_,i)=>new Date(Date.now()-i*86400000).toISOString().slice(0,10).replaceAll('-',''));
/** Pure: one ESPN core odds payload -> saved line (or null when no book lists a home spread). */
export function parseLine(j){
 const i=(j?.items||[]).find(x=>x.homeTeamOdds);if(!i)return null;
 const h=i.homeTeamOdds;
 return {open:num(h.open?.pointSpread?.american),close:num(h.close?.pointSpread?.american)??num(i.spread),closePrice:num(h.close?.spread?.american),provider:i.provider?.name??null};
}
async function gameList(sport,fetchImpl){
 const file=fileURLToPath(new URL(`../data/totals/history-${sport}.json`,import.meta.url));
 if(fs.existsSync(file))return JSON.parse(fs.readFileSync(file)).games.filter(g=>sport==='nba'||sport==='cbb'||g.date>=SINCE);
 const games=new Map();
 await pool(days(RECENT_DAYS),6,async d=>{try{for(const g of parseEvents(await get(`https://site.api.espn.com/apis/site/v2/sports/${SPORT_PATHS[sport]}/scoreboard?dates=${d}&limit=1000${GROUPS[sport]||''}`,fetchImpl)))games.set(g.id,g);}catch{}});
 return [...games.values()];
}
export async function build(sport,{fetchImpl=globalThis.fetch,log=console.log}={}){
 const out=fileURLToPath(new URL(`../data/spreads/history-${sport}.json`,import.meta.url));
 const games=await gameList(sport,fetchImpl);
 const prev=fs.existsSync(out)?JSON.parse(fs.readFileSync(out)).lines:{};
 const lines={...prev};const league=SPORT_PATHS[sport].split('/');let errors=0;
 await pool(games.filter(g=>!(g.id in lines)),24,async g=>{try{
  lines[g.id]=parseLine(await get(`https://sports.core.api.espn.com/v2/sports/${league[0]}/leagues/${league[1]}/events/${g.id}/competitions/${g.id}/odds`,fetchImpl));
 }catch{errors++;}});
 fs.mkdirSync(fileURLToPath(new URL('../data/spreads/',import.meta.url)),{recursive:true});
 fs.writeFileSync(out,JSON.stringify({schema:'big-vin-spread-history/1',sport,source:'ESPN core odds, home open and close point spread',updatedAt:new Date().toISOString(),lines}));
 log(sport,Object.keys(lines).length,'lines',errors,'errors');
 return {sport,lines:Object.keys(lines).length,errors};
}
if(process.argv[1]===fileURLToPath(import.meta.url))for(const s of process.argv.slice(2)){if(!SPORTS.includes(s)){console.log(`::warning title=Spread history::unknown sport ${s}`);continue;}try{await build(s);}catch(e){console.log(`::warning title=Spread history ${s}::${e.message}`);}}
