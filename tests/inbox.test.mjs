import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankCandidate, addToInbox, listInbox, pruneInbox, getInbox, INBOX_CAP, recordSweep } from '../src/lib/inbox.ts';
import { saveVerdicts, COMPETITOR_PHRASE } from '../src/lib/tools.ts';

const now = Date.parse('2026-12-15T12:00:00Z');
const c = (over = {}) => ({ source: 'x', url: `https://x.com/a/${Math.random()}`, author: 'a', title: 'We need a sandbox for our AI agent, E2B is too expensive', text: '', postedAt: '2026-12-14T00:00:00Z', phrase: 'e2b pricing', hint: null, hintEvidence: null, ...over });
const st = () => ({ config: {}, leads: [], traces: [] });

test('rank: own-words post naming a competitor with a need ranks high', () => {
  const r = rankCandidate(c(), now);
  assert.ok(r.priority >= 7, JSON.stringify(r));
  assert.ok(r.why.includes('own words'));
});

test('rank: competitor-repo issues are capped low (user: not the main audience)', () => {
  const r = rankCandidate(c({ source: 'github', phrase: COMPETITOR_PHRASE, hint: 'buy_intent', title: 'we need pricing for self-host sandbox at scale' }), now);
  assert.ok(r.priority <= 3, JSON.stringify(r));
  assert.ok(r.why.includes('competitor user'));
});

test('rank: off-topic competitor-name matches and spam sink', () => {
  const watch = rankCandidate(c({ source: 'reddit', title: 'Rolex Daytona alternatives to Submariner, looking for one', hint: 'buy_intent' }), now);
  assert.equal(watch.priority, 0);
  const offTopic = rankCandidate(c({ title: 'Daytona beach trip, any alternative hotels? we need one', text: '' }), now);
  assert.ok(offTopic.priority <= 1, JSON.stringify(offTopic));
});

test('inbox: add dedupes, skips known, lists by priority, prunes judged', () => {
  const s = st();
  const hi = c({ url: 'u-hi' });
  const lo = c({ url: 'u-lo', title: 'agent thing', postedAt: '2026-10-01T00:00:00Z' });
  assert.equal(addToInbox(s, [lo, hi, hi], new Date(now)), 2);
  assert.equal(addToInbox(s, [hi], new Date(now)), 0);
  assert.deepEqual(listInbox(s).map((i) => i.url), ['u-hi', 'u-lo']);
  s.leads.push({ url: 'u-lo' });
  assert.equal(pruneInbox(s), 1);
  assert.deepEqual(getInbox(s).map((i) => i.url), ['u-hi']);
});

test('inbox: saving a verdict removes the item, any verdict', () => {
  const s = st();
  addToInbox(s, [c({ url: 'u1' }), c({ url: 'u2' })], new Date(now));
  saveVerdicts(s, [{ url: 'u1', verdict: 'noise', reason: 'x' }]);
  assert.deepEqual(getInbox(s).map((i) => i.url), ['u2']);
  saveVerdicts(s, [{ url: 'u2', verdict: 'buyer', tier: 1, score: 9, reason: 'r', source: 'x', title: 't', author: 'a' }]);
  assert.equal(getInbox(s).length, 0);
  assert.equal(s.leads.length, 1);
});

test('inbox: capped, keeps the highest priority', () => {
  const s = st();
  const many = Array.from({ length: INBOX_CAP + 20 }, (_, i) => c({ url: `m${i}`, title: i < 20 ? 'We need a sandbox for agents, E2B too expensive' : 'agent note', postedAt: '2026-11-01T00:00:00Z' }));
  addToInbox(s, many, new Date(now));
  assert.equal(getInbox(s).length, INBOX_CAP);
  assert.ok(getInbox(s).some((i) => i.url === 'm0'));
});

test('recordSweep logs the run and fills the inbox', () => {
  const s = st();
  const log = recordSweep(s, { at: 'x', found: 2, calls: 3, cached: 1, skipped: 0, errors: 0, spentUsd: 0 }, [c({ url: 'a' }), c({ url: 'b' })]);
  assert.equal(log.added, 2);
  assert.equal(s.sweeps.length, 1);
});
