import {collectorConfig,collectorAuthorization} from '../lib/collector-access.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {SPORT_PATHS} from '../lib/feeds/adapter.mjs';
import {collectSourceRange,boardBatches,rangeDates} from '../lib/collector-sources.mjs';
import {knownCollegeEvents,discoverCollegeEvents,recoverCollegeEvents} from '../lib/collector-summary.mjs';
import {captureCurrentCollegeMarkets} from '../lib/collector-current-markets.mjs';
import {collectionWindow} from './runner-plan.mjs';
const exec=promisify(execFile);
const config=collectorConfig();
const site=process.env.BIG_VIN_SITE_URL||config.url;
const startedAt=Date.now();
const recent=process.argv.includes('--recent');
const requested=process.argv.find(a=>a.startsWith('--sport='))?.slice(8);
const sports=requested?[requested]:Object.keys(SPORT_PATHS);
if(sports.some(sport=>!Object.hasOwn(SPORT_PATHS,sport)))throw new Error('Unsupported sport.');
const root=path.join(os.homedir(),'.local/share/big-vin/collections');
const outputDir=process.env.BIG_VIN_COLLECTION_DIR||path.join(root,new Date().toISOString().replaceAll(':','-'));
fs.mkdirSync(outputDir,{recursive:true,mode:0o700});
// A dropped connection or 5xx is retried; the collector keeps the first saved pregame
// capture, so sending the same boards again does not change anything already stored.
async function send(body){
 for(let attempt=0;;attempt++){
  try{const r=await fetch(site+'/api/collector',{method:'POST',headers:{'Content-Type':'application/json',Authorization:await collectorAuthorization(config)},body:JSON.stringify(body),signal:AbortSignal.timeout(120000)});if(r.status<500||attempt===2)return r;await r.body?.cancel();}
  catch(e){if(attempt===2||e?.name==='TimeoutError')throw e;}
  await new Promise(resolve=>setTimeout(resolve,5000*(attempt+1)));
 }
}
async function post(body){const r=await send(body);const text=await r.text();let value;try{value=JSON.parse(text)}catch{throw new Error(`Site response ${r.status} was not JSON.`)}if(!r.ok)throw new Error(value.error+': '+(value.detail||r.status));return value;}
async function read(url){
 for(let attempt=0;attempt<3;attempt++){
  try{const {stdout}=await exec('curl',['--fail','--silent','--show-error','--max-time','30','--retry','3','--retry-max-time','90',url],{maxBuffer:32*1024*1024});return JSON.parse(stdout);}
  catch(e){
   // curl's normal retry list omits TLS handshake failures. Keep certificate
   // verification enabled and let exhausted failures reach the source audit.
   if(Number(e.code)!==35||attempt===2)throw e;
   await new Promise(resolve=>setTimeout(resolve,1000*2**attempt));
  }
 }
}
const reports=[],failures=[],sourceAttempts=[],recoveries=[];let baseballStats=null,finished=false;
const initialization=await post({action:'initialize'});
function saveReport(){const file=path.join(outputDir,'report.json');fs.writeFileSync(file+'.tmp',JSON.stringify({finished,window:recent?'recent':'full',completedAt:new Date().toISOString(),initialization,reports,failures,sourceAttempts,recoveries,baseballStats},null,2),{mode:0o600});fs.renameSync(file+'.tmp',file);}
for(const sport of sports){
 const archive=board=>{
  const url=new URL(board.sourceUrl),oddsId=url.pathname.match(/\/events\/(\d+)\/competitions\/\d+\/odds$/)?.[1];
  const suffix=url.searchParams.get('event')||(oddsId?'odds-'+oddsId:url.searchParams.get('groups')||'all');
  fs.writeFileSync(path.join(outputDir,`${sport}-${board.date}-${board.endDate||board.date}-${suffix}.json`),JSON.stringify({url:board.sourceUrl,...board}),{mode:0o600});
 };
 // Finish historical training/grades before capturing any new future forecasts.
 for(const historicalOnly of [true,false]){try{
  const {start,end}=collectionWindow(sport,historicalOnly,{recent,now:startedAt});
  const ranges=sport==='cbb'?rangeDates(start,end).map(date=>({date})):[{date:start,endDate:end}];
  const boards=[];
  for(const range of ranges){
   const collected=await collectSourceRange(sport,range,read,archive);boards.push(...collected.boards);
   sourceAttempts.push(...collected.failures.map(f=>({sport,...f})));
   recoveries.push(...collected.warnings.map(w=>({sport,warning:w})));
   if(collected.missing.length)failures.push({sport,historicalOnly,missing:collected.missing});
  }
  if(sport==='cfb'){
   const known=knownCollegeEvents(root,start,end);
   const discovered=await discoverCollegeEvents(boards,known,start,end,read);
   const recovered=await recoverCollegeEvents(boards,discovered.events,read,archive);boards.push(...recovered.boards);
   recoveries.push({sport,historicalOnly,coreReferences:discovered.enumerated,coreDistinctGames:discovered.discovered,coreVerifiedGames:discovered.coreVerified,knownGames:recovered.knownGames,summaryRequests:recovered.requested,summaryRecovered:recovered.boards.length});
   failures.push(...discovered.failures.map(f=>({sport,historicalOnly,stage:'core-event-discovery',...f})));
   failures.push(...recovered.failures.map(f=>({sport,historicalOnly,...f})));
   if(!historicalOnly){
    const markets=await captureCurrentCollegeMarkets(boards,read,archive);boards.push(...markets.boards);
    recoveries.push({sport,historicalOnly,currentMarketRequests:markets.requested,currentMarketCaptured:markets.boards.length,currentMarketUnavailable:markets.unavailable.length});
    failures.push(...markets.failures.map(f=>({sport,historicalOnly,stage:'current-pregame-market',...f})));
   }
  }
  for(const batch of boardBatches(boards)){
   const report=await post({sport,historicalOnly,boards:batch.map(({rawSummary,rawOdds,...b})=>b)});reports.push(report);saveReport();
   console.log(JSON.stringify({sport,historicalOnly,inserted:report.inserted,marketCaptures:report.marketCaptures,graded:report.graded,sourceGames:report.sourceGames,warnings:report.warnings}));
  }
 }catch(e){failures.push({sport,historicalOnly,error:e.message});console.error(JSON.stringify({sport,historicalOnly,error:e.message}));}saveReport();}
}
if(sports.includes('mlb')&&!recent&&!process.argv.includes('--results-only')){try{const {stdout}=await exec(process.execPath,[fileURLToPath(new URL('./collect-mlb-stats.mjs',import.meta.url))],{maxBuffer:2*1024*1024,timeout:660000});baseballStats=JSON.parse(stdout.trim());console.log(JSON.stringify({sport:'mlb',stage:'stats',games:baseballStats.games,collectedAt:baseballStats.collectedAt}));}catch(e){failures.push({sport:'mlb',stage:'stats',error:e.message});}}
finished=true;saveReport();console.log(JSON.stringify({artifact:outputDir,failures:failures.length,recoveredSourceFailures:sourceAttempts.length}));
if(failures.length)process.exitCode=1;
