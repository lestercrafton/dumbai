import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {validPregameLine,withPickState,PICK_PROTOCOL} from './pick-revisions.mjs';

const doc=JSON.parse(fs.readFileSync(new URL('./pregame-line-backfill-2026-11-28.json',import.meta.url),'utf8'));
test('every November 28 backfill record names its snapshot, a pregame line and the shown side',()=>{
 assert.ok(doc.records.length>0);
 for(const d of doc.records){
  assert.equal(d.basis,'odds-snapshot-backfill');assert.match(d.snapshotId,/^odds:cfb:\d+:/);
  assert.ok(Date.parse(d.observedAt)<Date.parse(d.startTime),d.gameId);
  const f={id:d.forecastId,gameId:d.gameId,sport:d.sport,cohort:'live',origin:'collector',modelVersion:'x',homeId:'112351',awayId:'112350',predictedMargin:d.predictedMargin,
   marketHomeSpread:null,side:null,capturedAt:'2026-11-22T07:07:18.686Z',startTime:'2026-11-28T05:00:00.000Z'};
  assert.equal(validPregameLine(f,d),true,d.gameId);
  const out=withPickState(f,{protocol:PICK_PROTOCOL,forecastId:f.id,lockAt:f.startTime,closedAt:f.startTime,verifiedAt:null,revisions:[],displayedPregame:d});
  assert.equal(out.side,d.side);assert.equal(out.homeId,d.homeId);
 }
});

