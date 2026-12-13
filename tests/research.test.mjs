import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { researchCompany, extractiveAnswer } from '../src/lib/research.ts';

const realFetch = globalThis.fetch;
const ENV = ['MONID_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY'];
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV) delete process.env[k];
});

const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });

function stub(calls, searchResults) {
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ url: String(url), body });
    if (String(url).endsWith('/inspect')) return json({ input: { body: { properties: { query: {}, numResults: {}, markdownOptions: {} } } } });
    if (body.endpoint === '/web/search') return json({ status: 'COMPLETED', output: { results: searchResults } });
    if (body.endpoint === '/web.scrape') {
      return json({ status: 'COMPLETED', output: { markdown: 'Stripe launched Stripe Tempo payments blockchain this year. Other filler text here about careers and jobs.' } });
    }
    throw new Error('unexpected ' + url);
  };
}

test('no MONID_API_KEY -> DEMO reply, $0, no network', async () => {
  globalThis.fetch = async () => { throw new Error('network'); };
  const r = await researchCompany('stripe.com', 'what did they launch');
  assert.match(r.reply, /DEMO/);
  assert.equal(r.costUsd, 0);
  assert.deepEqual(r.traces, []);
});

test('extractive answer picks relevant sentences with citations, no LLM', async () => {
  process.env.MONID_API_KEY = 'k';
  const calls = [];
  stub(calls, [
    { url: 'https://stripe.com/blog/a', title: 'A', markdown: 'Stripe announced the launch of Agentic Commerce Suite for AI agents this month. Our offices are located in many cities around the world today and we hire in all of them, from engineering to sales and support roles across every region.' },
    { url: 'https://example.com/b', title: 'B', markdown: 'Totally unrelated cooking recipe about pasta and tomatoes with basil and garlic, simmered slowly for an hour on a low heat, then served hot with fresh bread and olive oil on the side, plus a small salad of rocket leaves, shaved parmesan and lemon.' },
  ]);
  const r = await researchCompany('stripe.com', 'what did they launch recently');
  assert.match(r.reply, /Agentic Commerce Suite/);
  assert.match(r.reply, /\[1\]/);
  assert.match(r.reply, /stripe\.com\/blog\/a/);
  assert.doesNotMatch(r.reply, /pasta/);
  assert.match(r.reply, /cost \$/);
  assert.ok(r.reply.length < 900);
  assert.ok(r.costUsd > 0 && r.costUsd <= 0.05);
  assert.ok(r.traces.length >= 1);
  assert.ok(!calls.some((c) => c.body.endpoint === '/web.scrape'), 'no scrape when text present');
});

test('scrapes when search returned no page text', async () => {
  process.env.MONID_API_KEY = 'k';
  const calls = [];
  stub(calls, [{ url: 'https://stripe.com/x', title: 'X' }]);
  const r = await researchCompany('stripe.com', 'what did they launch');
  assert.ok(calls.some((c) => c.body.endpoint === '/web.scrape'));
  assert.match(r.reply, /Tempo/);
});

test('budget: maxUsd too low skips all paid runs', async () => {
  process.env.MONID_API_KEY = 'k';
  const calls = [];
  stub(calls, [{ url: 'https://stripe.com/x', title: 'X' }]);
  const r = await researchCompany('stripe.com', 'launch', { maxUsd: 0.0001 });
  assert.equal(calls.filter((c) => c.url.endsWith('/run')).length, 0);
  assert.equal(r.costUsd, 0);
});

test('extractiveAnswer returns empty when nothing matches', () => {
  const out = extractiveAnswer('pricing plans', 'acme', [{ url: 'u', title: 't', text: 'Completely different words appear within this long sentence here.' }]);
  assert.equal(out.line, '');
});

test('never attributes another company\'s news to the target', () => {
  const out = extractiveAnswer('what did they launch recently', 'stripe.com', [
    { url: 'u1', title: 't', text: 'FIS has launched a new post-trade clearing solution for regulated prediction markets this year.' },
    { url: 'u2', title: 't', text: 'Stripe launched a managed stablecoin card programme for businesses this year.' },
  ]);
  assert.ok(!out.line.includes('FIS'), out.line);
  assert.ok(out.line.includes('Stripe launched'), out.line);
});
