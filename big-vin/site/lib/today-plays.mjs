/** Today's full-Kelly plays from board games and each sport's current bankroll.
 * Uses the board's pregame pick and win chance; once a game starts its pick is
 * the locked kickoff revision, so live games keep the stake they had at lock.
 * Cover status uses the same livePickStatus function as the game cards.
 *
 * Wagers are sequential full-Kelly against that sport's day-start bankroll:
 * take the next highest-Kelly bet at bankroll×Kelly only while it still fits
 * the dollars left for the day. Later positive-Kelly games stay on All picks
 * with idealWager set, but wager=0 so Today's plays is what Vin would place. */
import {kellyStake} from './kelly-bankroll.mjs';
import {compareKelly,pickPrice} from './kelly-rank.mjs';
import {livePickStatus,liveTotalStatus,coverToOutcome,provisionalFinalLabel,totalPickOutcome} from './live-pick-status.mjs';
import {liveGameProgress,clockBadge} from './live-game-progress.mjs';
import {visibleOutcome} from './presentation.mjs';
const finite=x=>typeof x==='number'&&Number.isFinite(x);
const payout=o=>o>0?o/100:100/-o;
const abbr=t=>t?.abbreviation||t?.name?.split(/\s+/).pop()?.slice(0,4)?.toUpperCase()||'?';
export function ctDate(t){return new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(t));}
export function playCover(g,now=Date.now()){
 if(g.result?.status==='completed'||g.completed&&g.result){
  const o=g.result?.outcome||g.decision?.outcome;
  const label=({win:'Win',loss:'Loss',push:'Push'})[o]||visibleOutcome({outcome:o});
  return {state:o==='win'?'covering':o==='loss'?'not-covering':'push',label,final:true};
 }
 const s=livePickStatus(g,{now});
 if(g.finalPendingGrade&&s.provisional){
  const label=provisionalFinalLabel(s.state,{short:true});
  return {state:s.state,label:label||s.label,final:true};
 }
 if(!s.provisional)return {state:'unavailable',label:g.finalPendingGrade||g.statusDescription==='Final'?'Final':'—',final:!!g.finalPendingGrade};
 return {state:s.state,label:s.label,final:false};
}
export function scoreClock(g,now=Date.now()){
 const home=Number.isFinite(g.liveHomeScore)?g.liveHomeScore:g.homeScore;
 const away=Number.isFinite(g.liveAwayScore)?g.liveAwayScore:g.awayScore;
 if(!Number.isFinite(home)||!Number.isFinite(away))return null;
 const score=`${abbr(g.away)} ${away}–${home} ${abbr(g.home)}`;
 const clock=clockBadge(g,{now});
 return {score,clock};
}
/** Apply sequential full-Kelly per sport onto already-sorted rows (mutates wager/toWin). */
export function fitSequentialKelly(rows,bankrolls){
 const remaining={};
 const stopped={};
 for(const sport of Object.keys(bankrolls||{})){
  const b=bankrolls[sport];
  remaining[sport]=finite(b)&&b>0?b:0;
  stopped[sport]=!(finite(b)&&b>0);
 }
 for(const r of rows){
  const bankroll=bankrolls?.[r.sport];
  const opening=finite(bankroll)&&bankroll>0?bankroll:0;
  const ideal=r.stake>0&&opening>0?opening*r.stake:0;
  r.idealWager=ideal;
  if(!(r.stake>0)||!(opening>0)){r.wager=0;r.toWin=0;r.recommended=false;continue;}
  if(stopped[r.sport]){r.wager=0;r.toWin=0;r.recommended=false;continue;}
  const left=remaining[r.sport]??0;
  // Full Kelly of the day-start bankroll must still fit in what's left.
  if(ideal>left+1e-9){stopped[r.sport]=true;r.wager=0;r.toWin=0;r.recommended=false;continue;}
  r.wager=ideal;
  r.toWin=finite(r.odds)?ideal*payout(r.odds):0;
  r.recommended=true;
  remaining[r.sport]=left-ideal;
 }
 return rows;
}
export function todayPlays(games,bankrolls,today,now=Date.now()){
 const rows=[];
 for(const g of games){
  if(!g?.startTime||ctDate(g.startTime)!==today)continue;
  if(g.lowEvidence)continue; // placeholder or unrated opponent: never a play
  const live=g.status==='live'||!!g.finalPendingGrade;
  const done=g.completed||g.status==='completed'||g.result?.status==='completed'||g.status==='final';
  if(!live&&!done&&g.status!=='scheduled')continue;
  const pick=g.pickRevision??{};const side=pick.side??g.side;if(side!=='home'&&side!=='away')continue;
  const homeSpread=finite(pick.marketHomeSpread)?pick.marketHomeSpread:g.market?.homeSpread;
  const odds=pickPrice(g);const p=g.rankSignal?.winChance;const bankroll=bankrolls[g.sport];
  const ok=finite(odds)&&Math.abs(odds)>=100&&finite(p)&&finite(bankroll);
  const stake=ok&&g.published!==false&&g.advantage&&!g.pregameLineLock?kellyStake(p,odds):0;
  const moneyline=g.sport==='mlb';const cover=playCover(g,now);
  let totalCover=null;
  if(g.overUnder?.side){
   const graded=totalPickOutcome(g);
   if(graded)
    totalCover={state:graded==='win'?'covering':graded==='loss'?'not-covering':'push',label:({win:'Win',loss:'Loss',push:'Push'})[graded],final:true};
   else if(g.finalPendingGrade){const t=liveTotalStatus(g,{now});if(t.provisional)totalCover={state:t.state,label:provisionalFinalLabel(t.state,{short:true}),final:true};}
   else {const t=liveTotalStatus(g,{now});if(t.provisional)totalCover={state:t.state,label:t.label,final:false};}
  }
  rows.push({game_:g,id:`${g.sport}:${g.id}`,sport:g.sport,startTime:g.startTime,live,done:!!done||!!g.finalPendingGrade,
   game:`${g.away?.name??'Away'} @ ${g.home?.name??'Home'}`,pick:side==='home'?g.home?.name:g.away?.name,
   home:{name:g.home?.name??'',abbreviation:g.home?.abbreviation??''},
   away:{name:g.away?.name??'',abbreviation:g.away?.abbreviation??''},
   pickAbbr:side==='home'?g.home?.abbreviation:g.away?.abbreviation,
   market:moneyline?'ml':'spread',
   line:moneyline?null:finite(homeSpread)?(side==='home'?homeSpread:-homeSpread):null,odds:finite(odds)?odds:null,
   winChance:finite(p)?p:null,stake,advantage:!!g.advantage,advantageReason:g.advantageReason??null,edge:finite(g.edge)?g.edge:null,wager:0,idealWager:0,toWin:0,recommended:false,scoreClock:scoreClock(g,now),cover,totalCover});
 }
 // Rank by Kelly % so public Bankroll and My Bankroll share one order regardless of bankroll size.
 rows.sort((a,b)=>{
  const ds=b.stake-a.stake;if(Math.abs(ds)>1e-12)return ds;
  return compareKelly(a.game_,b.game_);
 });
 fitSequentialKelly(rows,bankrolls);
 for(const r of rows)delete r.game_;
 const recommended=rows.filter(r=>r.recommended);
 const bySport={};for(const r of recommended){bySport[r.sport]=(bySport[r.sport]??0)+r.wager;}
 return {rows,recommended,bySport,total:recommended.reduce((a,r)=>a+r.wager,0)};
}
/** All-sport top 5 for the day: the same Kelly order and bankroll fit as
 * Today's plays, so it mirrors what the bankroll stakes. Staked plays come
 * first; if fewer than five fit, the next-best picks fill in, marked unstaked. */
export function topFive(games,bankrolls,today,now=Date.now()){
 const {rows}=todayPlays(games,bankrolls,today,now);
 const staked=rows.filter(r=>r.recommended),rest=rows.filter(r=>!r.recommended);
 return staked.concat(rest).slice(0,5);
}
/** Fri–Sun Chicago dates for the current weekend (if today is Fri/Sat/Sun) or the next one. */
export function weekendDates(today){
 const t=Date.parse(today+'T12:00:00Z');const dow=new Date(t).getUTCDay();
 const back=dow===5?0:dow===6?1:dow===0?2:-(5-dow);
 const fri=t-back*86400000;
 return [0,1,2].map(i=>new Date(fri+i*86400000).toISOString().slice(0,10));
}
/** This weekend's top 5: each day's bankroll fit as on Today's plays, merged in Kelly order. */
export function weekendTopFive(games,bankrolls,dates,now=Date.now()){
 const rows=dates.flatMap(d=>todayPlays(games,bankrolls,d,now).rows);
 rows.sort((a,b)=>(b.recommended-a.recommended)||(b.stake-a.stake)||(Date.parse(a.startTime)-Date.parse(b.startTime)));
 return rows.slice(0,5);
}
