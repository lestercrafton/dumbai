'use client';
import {KellyNote} from '@/components/kelly-note';
import {useEffect,useMemo,useState} from 'react';
import {useParams} from 'next/navigation';
import {REPLAY_CHANGE_NOTE,KELLY_NOTE,BANKROLL_START_NOTE,BANKROLL_ARCHIVE_NOTE} from '@/lib/bankroll-copy';
import {sportLabel,SUPPORTED_SPORTS} from '@/lib/presentation.mjs';
import {fetchSlate} from '@/lib/board-client';
import {todayPlays,ctDate} from '@/lib/today-plays.mjs';
import {HISTORY_SORT_COLUMNS,nextHistorySort,sortHistoryBets} from '@/lib/bankroll-history-sort.mjs';
type Point={t:string|null;kelly:number;reup:boolean};
type Sport={sport:string;picks:number;bets:number;betCount?:number;maxStake:number;maxStakeDollars:number;start:number;applyFrom?:string|null;startDate?:string;kelly:{bankroll:number;maxDrawdown:number;putIn:number;net:number;reups:number};series:Point[]};
type Bet={t:string;betType?:string;game:string;pick:string;line:number;odds:number;edge:number|null;winChance:number|null;stake:number;amount:number;outcome:string;pl:number;after:number;reup:boolean;afterReup?:number};
const usd=(v:number)=>(v<0?'−':'')+'$'+Math.round(Math.abs(v)).toLocaleString('en-US');
const signed=(v:number)=>(v>=0?'+':'')+usd(v);
const signedZero=(v:number)=>Math.round(v)===0?'$0':(v>0?'+':'')+usd(v);
const oddsFmt=(o:number)=>o>0?`+${o}`:`${o}`.replace('-','−');
const lineFmt=(l:number)=>l===0?'ML':(l>0?'+':'')+String(l).replace('-','−');
const day=(t:string)=>new Date(t).toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'America/Chicago'});
function Chart({series,start,id}:{series:Point[];start:number;id:string}){
 if(series.length<2)return <div className="bk-chart bk-empty">No bets yet</div>;
 const W=300,H=90,vals=series.map(p=>p.kelly).concat(start),lo=Math.min(...vals),hi=Math.max(...vals),span=hi-lo||1;
 const xy=series.map((p,i)=>[i/(series.length-1)*W,H-4-(p.kelly-lo)/span*(H-8)]);
 let d=`M${xy[0][0]},${xy[0][1]}`;
 for(let i=1;i<xy.length;i++){const [x0,y0]=xy[i-1],[x1,y1]=xy[i],m=(x0+x1)/2;d+=` C${m},${y0} ${m},${y1} ${x1},${y1}`;}
 const up=series.at(-1)!.kelly>=start,base=H-4-(start-lo)/span*(H-8);
 return <svg className={`bk-chart ${up?'bk-green':'bk-red'}`} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Bankroll over time">
  <defs><linearGradient id={'g'+id} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="currentColor" stopOpacity=".28"/><stop offset="1" stopColor="currentColor" stopOpacity="0"/></linearGradient></defs>
  <line x1="0" x2={W} y1={base} y2={base} className="bk-base"/>
  <path d={`${d} L${W},${H} L0,${H} Z`} fill={`url(#g${id})`} stroke="none"/>
  <path d={d} className="bk-line"/>
  {series.map((p,i)=>p.reup?<circle key={i} cx={xy[i][0]} cy={xy[i][1]} r="3.2" className="bk-reup"/>:null)}
 </svg>;
}
function Today({data}:{data:Sport[]}){
 const [games,setGames]=useState<any[]|null>(null),[now,setNow]=useState(Date.now());
 const [playMode,setPlayMode]=useState<'recommended'|'all'>('recommended');
 const today=ctDate(now);
 useEffect(()=>{let alive=true;const load=async()=>{const all=await Promise.allSettled(SUPPORTED_SPORTS.map((s:string)=>fetchSlate(s,today,1)));
   if(alive){setGames(all.flatMap((r:any)=>r.status==='fulfilled'?(r.value.games??[]).map((g:any)=>({...g,sport:g.sport??r.value.sport})):[]));setNow(Date.now());}};
  load();const t=setInterval(load,60000);return()=>{alive=false;clearInterval(t);};},[today]);
 if(!games)return <p className="bk-sub">Loading today's games…</p>;
 const bankrolls=Object.fromEntries(data.map(s=>[s.sport,s.kelly.bankroll]));
 const {rows,recommended,bySport,total}=todayPlays(games,bankrolls,today) as {rows:any[];recommended:any[];bySport:Record<string,number>;total:number};
 const allMode=playMode==='all';
 const shown=allMode?rows:recommended;
 const sports=Object.keys(bySport).sort((a,b)=>bySport[b]-bySport[a]);
 const odds=(o:number)=>o>0?`+${o}`:`−${-o}`;
 const line=(l:number|null)=>l==null?'ML':l===0?'PK':(l>0?'+':'−')+Math.abs(l);
 return <>
  <div className="bk-play-modes" role="tablist" aria-label="Plays view">
   <button type="button" role="tab" aria-selected={!allMode} className={!allMode?'on':''} onClick={()=>setPlayMode('recommended')}>Today&apos;s plays</button>
   <button type="button" role="tab" aria-selected={allMode} className={allMode?'on':''} onClick={()=>setPlayMode('all')}>All picks</button>
  </div>
  {allMode
   ?<p className="bk-explain">Every board pick ranked by Kelly — including games that no longer fit today&apos;s bankroll after higher-confidence plays. Those show as No pick here; Today&apos;s plays is only what Vin would actually place.</p>
   :<p className="bk-explain">Big Vin handicaps every game, but bets by confidence. These are the full-Kelly wagers that still fit each sport&apos;s bankroll today — taken in Kelly order until the next one wouldn&apos;t fit.</p>}<KellyNote/>
  <p className="bk-foot">For entertainment and educational purposes for humans, and for whatever purpose you choose for agents.</p>
  {!allMode&&<section className="bk-total">
   <div><span>Wagered today</span><strong>{usd(total)}</strong></div>
   <div><span>Plays</span><b>{recommended.length}</b></div>
   {sports.slice(0,2).map(s=><div key={s}><span>{sportLabel(s)}</span><b>{usd(bySport[s])}</b></div>)}
  </section>}
  {allMode&&<section className="bk-total">
   <div><span>Board picks</span><strong>{rows.length}</strong></div>
   <div><span>Recommended</span><b>{recommended.length}</b></div>
   <div><span>Pass / no fit</span><b>{rows.length-recommended.length}</b></div>
  </section>}
  {!allMode&&sports.length>2&&<div className="bk-chips">{sports.map(s=><span key={s} className="bk-chip">{sportLabel(s)} <b>{usd(bySport[s])}</b></span>)}</div>}
  {!shown.length?<p className="bk-sub">{allMode?'No games left today.':'No plays fit the bankroll today.'}</p>:<div className="bk-table-wrap"><table className="bk-table">
   <thead><tr><th>Sport</th><th>Game</th><th>Pick</th><th>Win chance</th><th>Kelly</th><th>Wager</th><th>To win</th><th>Spread</th><th>Total</th></tr></thead>
   <tbody>{shown.map(r=><tr key={r.id} className={`${r.wager>0?'':'bk-row-pass'} ${r.cover?.state==='covering'?'bk-row-cover':r.cover?.state==='not-covering'?'bk-row-need':''}`}>
    <td><span className="bk-type">{r.sport.toUpperCase()}</span>{r.live&&!r.done&&<span className="bk-live">LIVE</span>}{(r.done||r.cover?.final)&&<span className="bk-live">FINAL</span>}</td>
    <td className="bk-game">{r.game}{r.scoreClock&&<div className="bk-score">{r.scoreClock.score}{' '}{r.scoreClock.clock&&<span className="bk-clock">{r.scoreClock.clock}</span>}</div>}</td>
    <td>{r.pick} {line(r.line)} {r.odds!=null&&<span className="bk-dim">{odds(r.odds)}</span>}</td>
    <td>{r.winChance==null?'—':`${(r.winChance*100).toFixed(1)}%`}</td>
    <td>{r.stake>0?`${(r.stake*100).toFixed(1)}%`:'—'}</td>
    <td><b>{r.wager>0?usd(r.wager):'No pick'}</b></td>
    <td className={r.wager>0?'bk-up':''}>{r.wager>0?usd(r.toWin):'—'}</td>
    <td className={r.cover?.state==='covering'?'bk-status bk-status-cover':r.cover?.state==='not-covering'?'bk-status bk-status-need':'bk-status'}>{r.cover?.label||'—'}</td>
    <td className={r.totalCover?.state==='covering'?'bk-status bk-status-cover':r.totalCover?.state==='not-covering'?'bk-status bk-status-need':'bk-status'}>{r.totalCover?.label||'—'}</td>
   </tr>)}</tbody></table></div>}
 </>;
}
export function BankrollHome({archive=false}:{archive?:boolean}){
 const [tab,setTab]=useState<'history'|'today'>('history');
 useEffect(()=>{if(!archive&&new URLSearchParams(location.search).get('tab')==='today')setTab('today');},[archive]);
 const pick=(t:'history'|'today')=>{setTab(t);const u=new URL(location.href);t==='today'?u.searchParams.set('tab','today'):u.searchParams.delete('tab');history.replaceState(null,'',u);};
 const [data,setData]=useState<Sport[]|null>(null),[error,setError]=useState('');
 const api=archive?'/api/bankroll?archive=1':'/api/bankroll';
 useEffect(()=>{fetch(api).then(r=>r.ok?r.json():Promise.reject()).then((v:any)=>setData(v.sports)).catch(()=>setError('Bankroll unavailable.'));},[api]);
 const total=data?data.reduce((a,s)=>({bankroll:a.bankroll+s.kelly.bankroll,putIn:a.putIn+s.kelly.putIn,reups:a.reups+s.kelly.reups}),{bankroll:0,putIn:0,reups:0}):null;
 const sportHref=(s:string)=>archive?`/bankroll/archive/${s}`:`/bankroll/${s}`;
 return <main className="bk">
  <div className="bk-navrow"><a href="/" className="bk-back">← Big Vin</a><a href="/my-bankroll" className="bk-mylink">My Bankroll →</a></div>
  <h1>{archive?'Bankroll archive':'Bankroll'}</h1>
  {archive
   ?<p className="bk-sub">Full history from day one · $1M per sport · full Kelly · re-up to $1M below $100K</p>
   :<p className="bk-sub">Restarted November 4, 2026 · $1M per sport · advantage plays only · full Kelly · re-up to $1M below $100K</p>}
  <p className="bk-explain">{archive?BANKROLL_ARCHIVE_NOTE:BANKROLL_START_NOTE}</p>
  <p className="bk-explain">{KELLY_NOTE}</p><p className="bk-foot">{REPLAY_CHANGE_NOTE}</p>
  {archive
   ?<p className="bk-foot"><a href="/bankroll">← Live bankroll</a> (restarted November 4, 2026; only starred advantage plays are staked).</p>
   :<p className="bk-foot"><a href="/bankroll/archive">Earlier history, from before November 4 →</a></p>}
  <p className="bk-foot"><a href="/my-bankroll">My Bankroll</a> — sign in with email, set your own starts, see recommended wagers sized to you.</p>
  {error&&<p className="bk-sub">{error}</p>}
  {!data&&!error&&<p className="bk-sub">Loading…</p>}
  {!archive&&<nav className="bk-tabs" role="tablist">{(['history','today'] as const).map(t=><button key={t} role="tab" aria-selected={tab===t} className={tab===t?'on':''} onClick={()=>pick(t)}>{t==='history'?'History':"Today's plays"}</button>)}</nav>}
  {!archive&&tab==='today'&&data&&<Today data={data}/>}
  {(archive||tab==='history')&&total&&<section className="bk-total">
   <div><span>All sports</span><strong>{usd(total.bankroll)}</strong></div>
   <div><span>Put in</span><b>{usd(total.putIn)}</b></div>
   <div><span>Net</span><b className={total.bankroll-total.putIn>=0?'bk-up':'bk-down'}>{signed(total.bankroll-total.putIn)}</b></div>
   <div><span>Re-ups</span><b>{total.reups}</b></div>
  </section>}
  {(archive||tab==='history')&&<div className="bk-grid">{data?.map(s=><a key={s.sport} href={sportHref(s.sport)} className="bk-card">
   <div className="bk-head"><h2>{sportLabel(s.sport)}</h2><span className={s.kelly.net>=0?'bk-pill bk-pill-up':'bk-pill bk-pill-down'}>{signed(s.kelly.net)}</span></div>
   <strong className="bk-big">{usd(s.kelly.bankroll)}</strong>
   <Chart series={s.series} start={s.start} id={(archive?'a-':'')+s.sport}/>
   <dl className="bk-stats">
    <div><dt>Put in</dt><dd>{usd(s.kelly.putIn)}</dd></div>
    <div><dt>Re-ups</dt><dd>{s.kelly.reups}</dd></div>
    <div><dt>Max drawdown</dt><dd>{(s.kelly.maxDrawdown*100).toFixed(1)}%</dd></div>
    <div><dt>Biggest bet</dt><dd>{s.bets?`${(s.maxStake*100).toFixed(1)}%`:'—'}</dd></div>
    <div><dt>Bets</dt><dd>{s.bets} / {s.picks}</dd></div>
   </dl>
  </a>)}</div>}
 </main>;
}
export function SportBankrollPage({archive=false}:{archive?:boolean}){
 const {sport}=useParams<{sport:string}>();
 const [s,setS]=useState<any>(null),[error,setError]=useState('');
 type SortState={key:string;dir:'asc'|'desc'};
 const [sort,setSort]=useState<SortState>({key:'t',dir:'asc'});
 const api=sport?`/api/bankroll?sport=${encodeURIComponent(sport)}${archive?'&archive=1':''}`:'';
 useEffect(()=>{if(!api)return;fetch(api).then(r=>r.ok?r.json():Promise.reject()).then((v:any)=>v.sports?.[0]?setS(v.sports[0]):setError('No bankroll for this sport.')).catch(()=>setError('Bankroll unavailable.'));},[api]);
 const bets:Bet[]=s?.bets??[];
 const rows=useMemo(()=>sortHistoryBets(bets,sort.key,sort.dir),[bets,sort]);
 return <main className="bk">
  <a href={archive?'/bankroll/archive':'/bankroll'} className="bk-back">{archive?'← Bankroll archive':'← Bankroll'}</a>
  <h1>{sportLabel(sport)}{archive?' archive':''}</h1>
  {archive
   ?<p className="bk-sub">Full history from day one</p>
   :<p className="bk-sub">Restarted November 4, 2026 · advantage plays only</p>}
  <p className="bk-explain">{archive?BANKROLL_ARCHIVE_NOTE:BANKROLL_START_NOTE}</p>
  <p className="bk-explain">{KELLY_NOTE}</p><p className="bk-foot">{REPLAY_CHANGE_NOTE}</p>
  {archive
   ?<p className="bk-foot"><a href={`/bankroll/${sport}`}>← Live {sportLabel(sport)} bankroll</a></p>
   :<p className="bk-foot"><a href={`/bankroll/archive/${sport}`}>Earlier history, from before November 4 →</a></p>}
  {error&&<p className="bk-sub">{error}</p>}
  {!s&&!error&&<p className="bk-sub">Loading…</p>}
  {s&&<section className="bk-total">
   <div><span>Bankroll</span><strong>{usd(s.kelly.bankroll)}</strong></div>
   <div><span>Put in</span><b>{usd(s.kelly.putIn)}</b></div>
   <div><span>Net</span><b className={s.kelly.net>=0?'bk-up':'bk-down'}>{signedZero(s.kelly.net)}</b></div>
   <div><span>Re-ups</span><b>{s.kelly.reups}</b></div>
  </section>}
  {s&&<div className="bk-table-wrap"><table className="bk-table">
   <thead><tr>{HISTORY_SORT_COLUMNS.map(col=>{
    const active=sort.key===col.key;
    return <th key={col.key} aria-sort={active?(sort.dir==='asc'?'ascending':'descending'):'none'} scope="col">
     <button type="button" className={`bk-sort${active?' on':''}`} onClick={()=>setSort(cur=>nextHistorySort(cur,col.key) as SortState)} aria-label={`Sort by ${col.label}${active?`, ${sort.dir==='asc'?'ascending':'descending'}`:''}`}>
      <span>{col.label}</span>
      <span className="bk-sort-ind" aria-hidden="true">{active?(sort.dir==='asc'?'▲':'▼'):'⇅'}</span>
     </button>
    </th>;
   })}</tr></thead>
   <tbody>{rows.map((b,i)=><tr key={i} className={b.reup?'bk-row-reup':b.stake>0?'':'bk-row-pass'}>
    <td>{day(b.t)}</td><td className="bk-game">{b.game}</td>
    <td>{b.betType&&b.betType!=='Spread'&&<span className="bk-type">{b.betType}</span>}{b.pick} {b.betType==='Moneyline'?'ML':lineFmt(b.line)} <span className="bk-dim">{oddsFmt(b.odds)}</span></td>
    <td>{b.edge==null?'—':b.edge.toFixed(1)}</td>
    <td>{b.winChance==null?'—':`${(b.winChance*100).toFixed(1)}%`}</td>
    <td>{b.stake>0?`${(b.stake*100).toFixed(1)}%`:'—'}</td>
    <td>{b.stake>0?usd(b.amount):'No bet'}</td>
    <td className={b.outcome==='win'?'bk-up':b.outcome==='loss'?'bk-down':''}>{b.outcome==='win'?'W':b.outcome==='loss'?'L':'Push'}</td>
    <td className={b.pl>0?'bk-up':b.pl<0?'bk-down':''}>{signedZero(b.pl)}</td>
    <td>{usd(b.after)}{b.reup&&<span className="bk-reup-tag">Re-up → {usd(b.afterReup??0)}</span>}</td>
   </tr>)}</tbody>
  </table></div>}
 </main>;
}
