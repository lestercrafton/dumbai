import test from 'node:test';
import assert from 'node:assert/strict';
import {displayedPregameRecord,withPickState,validPregameLine,PICK_PROTOCOL} from './pick-revisions.mjs';
import {isPlaceholderTeam,isPlaceholderTeamId,hasPlaceholderIdentity,kickoffPending} from './placeholder-teams.mjs';
import {spreadOffer} from './spread-record.mjs';

const start='2026-11-28T17:00:00.000Z';
// A forecast captured Nov 22 while ESPN listed TBA teams (the Harvard at Monmouth case).
const f={id:'v:cfb:401934095',gameId:'401934095',sport:'cfb',cohort:'live',origin:'collector',modelVersion:'v',homeId:'112351',awayId:'112350',home:'TBA',away:'TBA',
 predictedMargin:4,marketHomeSpread:null,side:null,odds:null,capturedAt:'2026-11-22T07:07:18.686Z',startTime:'2026-11-28T05:00:00.000Z'};
const closed={protocol:PICK_PROTOCOL,forecastId:f.id,lockAt:f.startTime,closedAt:f.startTime,verifiedAt:null,revisions:[]};
const game=(over={})=>({id:'401934095',sport:'cfb',status:'scheduled',startTime:start,homeId:'2405',awayId:'108',home:{id:'2405',name:'Monmouth Hawks'},away:{id:'108',name:'Harvard Crimson'},
 market:{homeSpread:4.5,awaySpread:-4.5,homeSpreadPrice:-134,awaySpreadPrice:108,provider:'DraftKings',observedAt:'2026-11-28T13:35:44.000Z'},sourceUrl:'https://example.test',...over});

test('ESPN TBA participants are placeholders',()=>{
 for(const id of ['112350','112351','-2',null,'cfb:espn:112351'])assert.equal(isPlaceholderTeamId(id),true,String(id));
 assert.equal(isPlaceholderTeamId('108'),false);assert.equal(isPlaceholderTeamId('BUF'),false);
 assert.equal(isPlaceholderTeam({id:'999',name:'TBA'}),true);
 assert.equal(isPlaceholderTeam({id:'108',name:'Harvard Crimson',abbreviation:'HARV'}),false);
 assert.equal(hasPlaceholderIdentity(f),true);
 assert.equal(kickoffPending({startTimeTbd:true,startTime:'2026-11-28T05:00:00Z'},Date.parse('2026-11-22T12:00:00Z')),true);
 assert.equal(kickoffPending({startTimeTbd:true,startTime:'2026-11-28T05:00:00Z'},Date.parse('2026-11-28T12:00:00Z')),false);
 assert.equal(kickoffPending({startTime:'2026-11-28T05:00:00Z'},Date.parse('2026-11-22T12:00:00Z')),false);
});

test('the pick a card shows before kickoff is recorded, and locks at kickoff',()=>{
 const d=displayedPregameRecord(f,closed,game(),'2026-11-28T13:40:00.000Z');
 assert.equal(d.side,'home');assert.equal(d.marketHomeSpread,4.5);assert.equal(d.homeId,'2405');assert.equal(d.startTime,start);assert.equal(d.odds,-134);
 // Same line again is not a new record; a later line is.
 assert.equal(displayedPregameRecord(f,{...closed,displayedPregame:d},game(),'2026-11-28T13:50:00.000Z'),null);
 assert.ok(displayedPregameRecord(f,{...closed,displayedPregame:d},game({market:{...game().market,homeSpread:3.5,observedAt:'2026-11-28T15:00:00.000Z'}}),'2026-11-28T15:05:00.000Z'));
 // Never after kickoff, never for a TBA game, never over an official pick.
 assert.equal(displayedPregameRecord(f,closed,game(),'2026-11-28T17:00:00.000Z'),null);
 assert.equal(displayedPregameRecord(f,closed,game({away:{id:'112350',name:'TBA'},awayId:'112350'}),'2026-11-28T13:40:00.000Z'),null);
 assert.equal(displayedPregameRecord({...f,marketHomeSpread:3,side:'home'},closed,game(),'2026-11-28T13:40:00.000Z'),null);
 assert.equal(displayedPregameRecord(f,{...closed,revisions:[{id:'r'}]},game(),'2026-11-28T13:40:00.000Z'),null);

 const locked=withPickState(f,{...closed,displayedPregame:d});
 assert.equal(locked.side,'home');assert.equal(locked.marketHomeSpread,4.5);assert.equal(locked.homeId,'2405');assert.equal(locked.awayId,'108');
 assert.equal(locked.startTime,start);assert.equal(locked.pickLock.lockAt,start);assert.ok(locked.pregameLineLock);
 assert.match(locked.provider,/last pregame line/);
 assert.equal(spreadOffer(locked).basis,'last-pregame-line');
});

test('a recorded line after kickoff or with a mismatched side is rejected',()=>{
 const d=displayedPregameRecord(f,closed,game(),'2026-11-28T13:40:00.000Z');
 assert.equal(validPregameLine(f,{...d,recordedAt:'2026-11-28T17:01:00.000Z'}),false);
 assert.equal(validPregameLine(f,{...d,side:'away'}),false);
 assert.equal(validPregameLine(f,{...d,basis:'odds-snapshot-backfill'}),false); // a backfill must name its snapshot
 assert.equal(validPregameLine(f,{...d,basis:'odds-snapshot-backfill',snapshotId:'odds:cfb:401934095:x',recordedAt:'2026-11-28T23:59:00.000Z'}),true);
});

test('an already-final no-line result is graded on the locked line',()=>{
 const d={...displayedPregameRecord(f,closed,game(),'2026-11-28T13:40:00.000Z')};
 const done=withPickState({...f,result:{status:'completed',homeScore:24,awayScore:17,outcome:'no-line',pnl:null}},{...closed,displayedPregame:d});
 assert.equal(done.result.outcome,'win');assert.equal(done.result.actualMargin,7);assert.equal(done.result.pregameLineLock,true);
 const lost=withPickState({...f,result:{status:'completed',homeScore:10,awayScore:17,outcome:'no-line',pnl:null}},{...closed,displayedPregame:d});
 assert.equal(lost.result.outcome,'loss');assert.equal(lost.result.pnl,-1);
});

test('an official pick always wins over the pregame line',()=>{
 const d=displayedPregameRecord(f,closed,game(),'2026-11-28T13:40:00.000Z');
 const official={...f,homeId:'2405',awayId:'108',startTime:start,marketHomeSpread:3,side:'home',odds:-110,marketObservedAt:'2026-11-27T12:00:00.000Z'};
 const out=withPickState(official,{...closed,lockAt:start,closedAt:start,displayedPregame:d});
 assert.equal(out.marketHomeSpread,3);assert.equal(out.pregameLineLock,undefined);
});
test('a forecast on a placeholder or unrated team is low evidence',async()=>{
 const {restsOnUnratedTeam}=await import('./placeholder-teams.mjs');
 assert.equal(restsOnUnratedTeam({homeId:'278',awayId:'-2',projection:{}}),true);
 assert.equal(restsOnUnratedTeam({homeId:'278',awayId:'204',projection:{missingTeams:['204']}}),true);
 assert.equal(restsOnUnratedTeam({homeId:'278',awayId:'204',projection:{ratingCoverage:'one-prior'}}),true);
 assert.equal(restsOnUnratedTeam({homeId:'278',awayId:'204',projection:{ratingCoverage:'both-rated',missingTeams:[]}}),false);
 assert.equal(restsOnUnratedTeam({homeId:'BUF',awayId:'KC',projection:{}}),false);
});
