import {db} from './db';
import {advancePickState,displayedPregameRecord,PICK_PROTOCOL} from './pick-revisions.mjs';
import backfill from './pregame-line-backfill-2026-11-28.json';

const at=(v:any)=>typeof v==='string'?Date.parse(v):NaN;
/** Add the reviewed November 28 last-pregame-line backfill to the saved states.
 * A newer board-render record (saved before kickoff) wins over a snapshot. */
export function withPregameBackfill(sport:string,states:Map<string,any>,records:any[]=(backfill as any).records){
 for(const d of records){
  if(d.sport!==sport)continue;
  // Every backfilled forecast already has a (closed, empty) saved state row.
  const state=states.get(d.forecastId);if(!state)continue;
  const saved=state.displayedPregame;
  if(saved&&at(saved.observedAt)>=at(d.observedAt))continue;
  states.set(d.forecastId,{...state,displayedPregame:d});
 }
 return states;
}

// Scans the small state table and checks each row's sport through the forecasts index:
// about a third of the D1 rows the join read, same rows returned.
export async function pickStates(sport:string){
 const rows=await db().prepare('SELECT p.forecast_id,p.payload FROM pick_revision_states p WHERE EXISTS (SELECT 1 FROM forecasts f WHERE f.id=p.forecast_id AND f.sport=?)').bind(sport).all<{forecast_id:string,payload:string}>();
 return withPregameBackfill(sport,new Map(rows.results.map(r=>[r.forecast_id,JSON.parse(r.payload)])));
}

/** Call only with server-fetched sources or the authenticated collector.
 * CAS serializes overlapping requests; the DB clock enforces the insert boundary. */
export async function capturePickRevisions(forecasts:any[],games:any[]){
 const byGame=new Map(games.map(g=>[g.id,g]));
 let cursor=0;
 await Promise.all(Array.from({length:Math.min(4,forecasts.length)},async()=>{
  while(cursor<forecasts.length){
   const f=forecasts[cursor++],g=byGame.get(f.gameId);if(!g)continue;
   for(let attempt=0;attempt<3;attempt++){
    const row=await db().prepare('SELECT payload FROM pick_revision_states WHERE forecast_id=?').bind(f.id).first<{payload:string}>();
    const previous=row?JSON.parse(row.payload):null;
    const next=advancePickState(f,previous,g,new Date().toISOString());
    if(!next||JSON.stringify(next)===row?.payload)break;
    const addsRevision=next.revisions.length>(previous?.revisions.length??0);
    const payload=JSON.stringify(next);
    const statement=row
     ?db().prepare("UPDATE pick_revision_states SET payload=? WHERE forecast_id=? AND payload=? AND (?=0 OR (julianday('now')<julianday(?) AND EXISTS(SELECT 1 FROM forecasts WHERE id=? AND result IS NULL)))").bind(payload,f.id,row.payload,addsRevision?1:0,next.lockAt,f.id)
     :db().prepare("INSERT INTO pick_revision_states (forecast_id,payload) SELECT ?,? WHERE EXISTS(SELECT 1 FROM forecasts WHERE id=? AND result IS NULL) AND (?=0 OR julianday('now')<julianday(?)) ON CONFLICT(forecast_id) DO NOTHING").bind(f.id,payload,f.id,addsRevision?1:0,next.lockAt);
    const result=await statement.run();if(result.meta.changes)break;
   }
  }
 }));
}

/** Save the pick an unpriced card shows before kickoff (see displayedPregameRecord).
 * Writes only before kickoff (DB clock) and never touches official revisions. */
export async function captureDisplayedPregame(forecasts:any[],games:any[]){
 const byGame=new Map(games.map(g=>[g.id,g]));
 for(const f of forecasts){
  const g=byGame.get(f.gameId);
  // Cheap check first: most games already have an official line or no shown pick.
  if(!g||!displayedPregameRecord(f,null,g,new Date().toISOString()))continue;
  for(let attempt=0;attempt<3;attempt++){
   const row=await db().prepare('SELECT payload FROM pick_revision_states WHERE forecast_id=?').bind(f.id).first<{payload:string}>();
   const previous=row?JSON.parse(row.payload):null;
   const record=displayedPregameRecord(f,previous,g,new Date().toISOString());
   if(!record)break;
   const next=previous?{...previous,displayedPregame:record}:{protocol:PICK_PROTOCOL,forecastId:f.id,lockAt:f.startTime,closedAt:null,verifiedAt:null,revisions:[],displayedPregame:record};
   const payload=JSON.stringify(next);
   const statement=row
    ?db().prepare("UPDATE pick_revision_states SET payload=? WHERE forecast_id=? AND payload=? AND julianday('now')<julianday(?)").bind(payload,f.id,row.payload,record.startTime)
    :db().prepare("INSERT INTO pick_revision_states (forecast_id,payload) SELECT ?,? WHERE EXISTS(SELECT 1 FROM forecasts WHERE id=? AND result IS NULL) AND julianday('now')<julianday(?) ON CONFLICT(forecast_id) DO NOTHING").bind(f.id,payload,f.id,record.startTime);
   const result=await statement.run();if(result.meta.changes)break;
  }
 }
}
