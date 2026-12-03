import {readForecastRecords} from '@/lib/result-store';
import {selectTrackedHistory} from '@/lib/tracked-history.mjs';
import {historicalModelSpecs} from '@/lib/model-versions';
import {totalsTable} from '@/lib/feeds/service';
import {replayKellyBankroll,BANKROLL_START,publicBankrollApplyFrom} from '@/lib/kelly-bankroll.mjs';
import {SUPPORTED_SPORTS} from '@/lib/presentation.mjs';
export async function GET(request:Request){
 const params=new URL(request.url).searchParams;
 const only=params.get('sport');
 const calibration=params.get('calibration')==='1';
 const archive=params.get('archive')==='1';
 const applyFrom=publicBankrollApplyFrom(archive);
 try{
  const sports=await Promise.all(SUPPORTED_SPORTS.filter((s:string)=>!only||s===only).map(async(sport:string)=>{
   const {records}=selectTrackedHistory(await readForecastRecords(sport),{sport,models:historicalModelSpecs(sport)});
   const replay=replayKellyBankroll(records,{includeLegacy:sport==='mlb',totals:sport==='nba'?await totalsTable(sport):null,applyFrom});
   // Thin the chart to at most 120 points.
   const step=Math.max(1,Math.ceil(replay.series.length/120));
   const {rows,bets,...rest}=replay;
   return {sport,archive,startDate:BANKROLL_START,...rest,...(calibration?{rows}:{}),...(only?{bets}:{}),series:rest.series.filter((pt:any,i:number)=>pt.reup||i%step===0||i===rest.series.length-1)};
  }));
  return Response.json({sports,archive,startDate:BANKROLL_START},{headers:{'Cache-Control':'public, max-age=300'}});
 }catch(e){console.error('Bankroll read failed',e);return Response.json({error:'Bankroll is temporarily unavailable.'},{status:503});}
}
