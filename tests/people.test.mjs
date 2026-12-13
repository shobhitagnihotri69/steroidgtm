// searchPeople tests: fetch is stubbed, no network.
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const realFetch = globalThis.fetch;
const realKey = process.env.MONID_API_KEY;
const REPO = process.cwd();
const { searchPeople, looksLikeDomain, priceFromSpec } = await import(`${REPO}/src/lib/people.ts`);

const APOLLO_SPEC = (amount = 0) => ({
  provider: 'apollo',
  endpoint: '/mixed_people/api_search',
  method: 'POST',
  input: {
    queryParams: {
      properties: {
        'person_titles[]': { type: 'array' },
        q_keywords: { type: 'string' },
        'q_organization_domains_list[]': { type: 'array' },
        page: { type: 'integer' },
        per_page: { type: 'integer' },
      },
    },
  },
  price: { type: 'PER_CALL', amount: { value: amount, currency: 'USD' } },
});

const APOLLO_RUN = {
  runId: 'r1',
  status: 'COMPLETED',
  output: {
    people: [
      { id: 'a', first_name: 'Vasek', last_name_obfuscated: 'Ml***y', title: 'CEO', organization: { name: 'E2B' } },
      { id: 'b', first_name: 'Ann', last_name: 'Lee', title: 'CTO', organization: { name: 'E2B' }, linkedin_url: 'https://linkedin.com/in/ann' },
    ],
  },
};

let calls;
function stub(handler) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace(/^.*\/v1/, '');
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, body });
    const out = await handler(path, body);
    return { ok: true, status: 200, json: async () => out, text: async () => JSON.stringify(out) };
  };
}

beforeEach(() => {
  process.env.MONID_API_KEY = 'test-key';
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.MONID_API_KEY;
  else process.env.MONID_API_KEY = realKey;
});

test('no key: DEMO reply, no people, $0, no network', async () => {
  delete process.env.MONID_API_KEY;
  globalThis.fetch = async () => {
    throw new Error('network call');
  };
  const r = await searchPeople('founder', 'e2b.dev');
  assert.match(r.reply, /DEMO/);
  assert.deepEqual(r.people, []);
  assert.equal(r.costUsd, 0);
});

test('domain target: inspects first, filters by domain, reports masked names exactly', async () => {
  stub((path) => (path === '/inspect' ? APOLLO_SPEC() : APOLLO_RUN));
  const r = await searchPeople('founder', 'https://www.e2b.dev/');
  assert.equal(calls[0].path, '/inspect');
  const run = calls.find((c) => c.path === '/run');
  assert.equal(run.body.provider, 'apollo');
  assert.deepEqual(run.body.input.queryParams['q_organization_domains_list[]'], ['e2b.dev']);
  assert.deepEqual(run.body.input.queryParams['person_titles[]'], ['founder']);
  assert.equal(run.body.input.queryParams.per_page, 5);
  assert.equal(r.people.length, 2);
  assert.equal(r.people[0].name, 'Vasek Ml***y');
  assert.equal(r.people[0].linkedinUrl, undefined);
  assert.equal(r.people[1].linkedinUrl, 'https://linkedin.com/in/ann');
  assert.equal(r.costUsd, 0);
  assert.match(r.reply, /1\. Vasek Ml\*\*\*y, CEO @ E2B/);
  assert.match(r.reply, /masked/);
  assert.ok(r.reply.endsWith('Reply "email <full name> <domain>"'));
  assert.ok(r.traces.some((t) => t.step === 'inspect') && r.traces.some((t) => t.step === 'run'));
});

test('industry target goes to keywords, not domain filter', async () => {
  stub((path) => (path === '/inspect' ? APOLLO_SPEC() : APOLLO_RUN));
  await searchPeople('head of growth', 'AI infrastructure');
  const q = calls.find((c) => c.path === '/run').body.input.queryParams;
  assert.equal(q.q_keywords, 'AI infrastructure');
  assert.equal(q['q_organization_domains_list[]'], undefined);
});

test('price above maxUsd: no /run, cost 0', async () => {
  stub((path) => (path === '/inspect' ? APOLLO_SPEC(0.5) : APOLLO_RUN));
  const r = await searchPeople('founder', 'e2b.dev');
  assert.ok(!calls.some((c) => c.path === '/run'));
  assert.equal(r.costUsd, 0);
  assert.match(r.reply, /skipped/i);
});

test('apollo missing: discovers cheapest alternative and uses it', async () => {
  stub((path, body) => {
    if (path === '/inspect' && body.provider === 'apollo') throw new Error('not found');
    if (path === '/discover')
      return {
        results: [
          { provider: 'pricey', endpoint: '/p', price: { type: 'PER_CALL', amount: 0.5 } },
          { provider: 'cheap', endpoint: '/people', price: { type: 'PER_CALL', amount: 0.01 } },
        ],
      };
    if (path === '/inspect')
      return {
        input: { body: { properties: { job_titles: { type: 'array' }, company_domain: { type: 'string' }, limit: { type: 'integer' } } } },
        price: { type: 'PER_CALL', amount: { value: 0.01 } },
      };
    return { status: 'COMPLETED', output: [{ name: 'Zed Q', title: 'Founder', company: 'Acme', linkedin_url: 'https://linkedin.com/in/zed' }] };
  });
  const r = await searchPeople('founder', 'acme.com');
  const run = calls.find((c) => c.path === '/run');
  assert.equal(run.body.provider, 'cheap');
  assert.deepEqual(run.body.input.body, { job_titles: ['founder'], company_domain: 'acme.com', limit: 5 });
  assert.equal(r.people[0].name, 'Zed Q');
  assert.equal(r.costUsd, 0.01);
  assert.match(r.reply, /cheap/);
});

test('helpers', () => {
  assert.ok(looksLikeDomain('e2b.dev'));
  assert.ok(looksLikeDomain('https://www.e2b.dev/x'));
  assert.ok(!looksLikeDomain('AI infrastructure'));
  assert.equal(priceFromSpec({ type: 'PER_RESULT', amount: { value: 0.01 } }, 5), 0.05);
  assert.equal(priceFromSpec(undefined), null);
});
