import test from 'node:test';
import assert from 'node:assert/strict';
import { GAP_THRESHOLDS, isBigGap, isOpen, parseRss, finalizeExplanation, parseLlmJson, buildDossier } from './gap-watch-lib.mjs';

const game = (edge, extra = {}) => ({ id: '1', sport: 'nba', status: 'scheduled', completed: false, startTime: 'x', home: { id: '1', name: 'H' }, away: { id: '2', name: 'A' }, projection: { homeEdgePoints: edge, fairHomeSpread: -3, marketHomeSpread: 0 }, ...extra });
test('thresholds cover all seven sports', () => assert.deepEqual(Object.keys(GAP_THRESHOLDS).sort(), ['cbb', 'cfb', 'mlb', 'nba', 'nfl', 'nhl', 'wnba']));
test('big gap uses absolute value per sport', () => {
  assert.equal(isBigGap('nba', game(-2.5)), true); assert.equal(isBigGap('nba', game(2.4)), false);
  assert.equal(isBigGap('nhl', game(0.8)), true); assert.equal(isBigGap('nba', game(null)), false);
});
test('only upcoming games are read', () => { assert.equal(isOpen(game(3)), true); assert.equal(isOpen(game(3, { completed: true, status: 'completed' })), false); });
test('rss parser', () => {
  const x = '<rss><channel><item><title>Star out &amp; done</title><link>https://e.com/a</link><pubDate>Wed, 02 Dec 2026 10:00:00 GMT</pubDate><source url="x">ESPN</source></item></channel></rss>';
  assert.deepEqual(parseRss(x), [{ title: 'Star out & done', url: 'https://e.com/a', published: '2026-12-02T10:00:00.000Z', source: 'ESPN', sourceUrl: 'x' }]);
});
test('explained verdict needs a real cited source', () => {
  const src = [{ id: 'S1', url: 'https://e.com/a', label: 'a' }];
  assert.equal(finalizeExplanation({ classification: 'explained', reason: 'r', sources: ['S9'] }, src).classification, 'unclear');
  const ok = finalizeExplanation({ classification: 'explained', categories: ['key_injury', 'bogus'], reason: 'r', sources: ['S1'], confidence: 2 }, src);
  assert.deepEqual([ok.classification, ok.categories, ok.sources[0].url, ok.confidence], ['explained', ['key_injury'], 'https://e.com/a', 1]);
  assert.equal(finalizeExplanation({ classification: 'unexplained', reason: 'none' }, src).classification, 'unexplained');
  assert.equal(finalizeExplanation(null, src).classification, 'unclear');
});
test('llm json is extracted from surrounding text', () => assert.equal(parseLlmJson('ok {"classification":"unexplained"} done').classification, 'unexplained'));
test('dossier numbers sources and states which side the model likes', () => {
  const t = { injuries: { available: true, rows: [{ player: 'P', position: 'G', status: 'Out', date: 'd', note: 'n', url: 'https://e.com/p' }] }, espn: [], google: [{ title: 'T', url: 'https://e.com/n', source: 'S', published: null }] };
  const d = buildDossier({ sport: 'nba', game: game(3), teams: { home: t, away: t }, summary: null });
  assert.match(d.text, /model likes H 3\.0 pts MORE/); assert.equal(d.sources.length, 2); assert.match(d.text, /INJURY \[S1\]/);
});
