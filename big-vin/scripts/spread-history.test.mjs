import test from 'node:test';
import assert from 'node:assert/strict';
import {parseLine,SPORTS} from './spread-history.mjs';
test('parseLine reads the home open and close spread and closing price',()=>{
 const j={items:[{provider:{name:'DraftKings'},spread:-3.5,homeTeamOdds:{open:{pointSpread:{american:'-3'}},close:{pointSpread:{american:'-3.5'},spread:{american:'-115'}}}}]};
 assert.deepEqual(parseLine(j),{open:-3,close:-3.5,closePrice:-115,provider:'DraftKings'});
});
test('parseLine falls back to the listed spread and returns null with no home odds',()=>{
 assert.equal(parseLine({items:[{spread:'PK',homeTeamOdds:{}}]}).close,0);
 assert.equal(parseLine({items:[{spread:-1}]}),null);
 assert.equal(parseLine(null),null);
});
test('every sport the board tracks is saved',()=>{for(const s of ['nba','cbb','cfb','nfl','nhl','mlb','wnba'])assert.ok(SPORTS.includes(s));});
