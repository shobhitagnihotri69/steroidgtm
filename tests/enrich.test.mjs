// Contact enrichment (src/lib/enrich.ts). No real network: fetch is stubbed per test.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = process.cwd();
const realFetch = globalThis.fetch;
let tmp, enrich, cache;
const calls = [];

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Fake internet: GitHub user profile, Monid /run by provider. Everything else 404. */
function fakeNet({ hunter, apify, apollo, sftDown = true } = {}) {
  return async (url, init) => {
    const u = String(url);
    if (u.includes('api.github.com/users/')) {
      // A public GitHub email is present on purpose: enrichment must never use it.
      return json({ login: 'jdoe', name: 'Jane Doe', company: '@acmeai', blog: '', twitter_username: null, email: 'jane@personal.example' });
    }
    if (u.includes('/run')) {
      const b = JSON.parse(init.body);
      calls.push(b.provider + b.endpoint);
      if (b.provider === 'sft') return sftDown ? json({ error: 'upstream' }, 502) : json({ output: {} });
      if (b.provider === 'hunterio') return json({ output: hunter ?? { data: { email: null } } });
      if (b.provider === 'apify') return json({ output: apify ?? [] });
      if (b.provider === 'apollo') return json({ output: apollo ?? { person: null } });
      if (b.provider === 'anyapi') return json({ output: { found: false, data: null, reason: 'not_found' } });
      if (b.provider === 'outbound.dev') return json({ error: 'rate' }, 429);
    }
    return new Response('not found', { status: 404 });
  };
}

const lead = () => ({ id: 'l1', index: 1, source: 'github', author: 'jdoe', title: 'Need a sandbox', snippet: '', url: 'https://github.com/acme/x/issues/1', intentScore: 8, intentReason: 'r', status: 'new', createdAt: new Date().toISOString(), draftReply: '', draftLinkedInDm: '' });

before(async () => {
  for (const k of ['MONID_API_KEY', 'GITHUB_TOKEN', 'VERCEL']) delete process.env[k];
  process.env.STEROIDGTM_MCP_NO_STDIO = '1';
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'steroidgtm-enrich-'));
  fs.copyFileSync(path.join(REPO, 'radar.config.json'), path.join(tmp, 'radar.config.json'));
  process.chdir(tmp);
  enrich = await import(path.join(REPO, 'src/lib/enrich.ts'));
  cache = await import(path.join(REPO, 'src/lib/apiCache.ts'));
});

after(() => {
  globalThis.fetch = realFetch;
  process.chdir(REPO);
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.MONID_API_KEY = 'test-key';
  calls.length = 0;
  cache.resetCache(true);
});

test('pickLinkedInMatch: same name and compatible company only', () => {
  const hits = [
    { name: 'John Smith', headline: 'CTO at Acme', company: 'Acme', url: 'https://www.linkedin.com/in/john' },
    { name: 'Jane Doe', headline: 'Engineer', company: 'Other Corp', url: 'https://www.linkedin.com/in/jane-other' },
    { name: 'Jane Doe', headline: 'Founder at AcmeAI', company: 'AcmeAI', url: 'https://www.linkedin.com/in/jane-acme' },
  ];
  assert.equal(enrich.pickLinkedInMatch(hits, 'Jane Doe', 'acmeai')?.url, 'https://www.linkedin.com/in/jane-acme');
  assert.equal(enrich.pickLinkedInMatch(hits.slice(0, 2), 'Jane Doe', 'acmeai'), null);
  assert.equal(enrich.pickLinkedInMatch([{ ...hits[2], url: 'https://acme.ai/team' }], 'Jane Doe'), null, 'not a linkedin.com/in URL');
});

test('free only: no paid provider is called, and the GitHub email is never used', async () => {
  globalThis.fetch = fakeNet({ hunter: { data: { email: 'jane@acmeai.com', verification: { status: 'valid' } } } });
  const c = await enrich.enrichLead(lead(), { maxUsd: 0 });
  assert.equal(c.name, 'Jane Doe');
  assert.equal(c.email, undefined);
  assert.equal(c.costUsd, 0);
  assert.ok(!calls.some((x) => /hunterio|apollo|apify|anyapi|outbound/.test(x)), calls.join(','));
  assert.equal(c.best, 'reply');
  assert.equal(c.replyOn, 'https://github.com/acme/x/issues/1');
  assert.ok(!JSON.stringify(c).includes('personal.example'));
});

test('paid: Hunter finds the email and the LinkedIn, so the paid LinkedIn search is skipped', async () => {
  globalThis.fetch = fakeNet({
    hunter: { data: { first_name: 'Jane', last_name: 'Doe', email: 'jane@acmeai.com', score: 96, verification: { status: 'valid' }, linkedin_url: 'https://www.linkedin.com/in/jane-acme', position: 'Founder' } },
  });
  const c = await enrich.enrichLead(lead(), { maxUsd: 0.1 });
  assert.deepEqual(c.email, { address: 'jane@acmeai.com', verified: true, via: 'Hunter' });
  assert.equal(c.linkedin?.url, 'https://www.linkedin.com/in/jane-acme');
  assert.equal(c.best, 'email');
  assert.equal(c.costUsd, 0.0245);
  assert.ok(!calls.some((x) => x.startsWith('apify')), 'no paid LinkedIn search when Hunter already gave it');
});

test('paid: Hunter misses (not billed), Apify finds the LinkedIn by name; wrong people are not accepted', async () => {
  globalThis.fetch = fakeNet({
    apify: [
      { firstName: 'Jane', lastName: 'Doe', headline: 'Nurse', currentPosition: [{ companyName: 'City Hospital' }], linkedinUrl: 'https://www.linkedin.com/in/jane-nurse' },
      { firstName: 'Jane', lastName: 'Doe', headline: 'Founder', currentPosition: [{ companyName: 'AcmeAI' }], linkedinUrl: 'https://www.linkedin.com/in/jane-acme' },
    ],
  });
  const c = await enrich.enrichLead(lead(), { maxUsd: 0.1 });
  assert.equal(c.linkedin?.url, 'https://www.linkedin.com/in/jane-acme');
  assert.equal(c.email, undefined);
  // Hunter miss = $0, Apollo miss = $0, Apify 2 results x $0.008, anyapi bills its call even on not_found ($0.012)
  assert.equal(c.costUsd, 0.028);
});

test('budget is a hard cap: below the Hunter price nothing paid runs', async () => {
  globalThis.fetch = fakeNet({ hunter: { data: { email: 'jane@acmeai.com' } } });
  const c = await enrich.enrichLead(lead(), { maxUsd: 0.01 });
  assert.equal(c.costUsd, 0);
  assert.ok(!calls.some((x) => /hunterio|apify|outbound/.test(x)), calls.join(','));
  assert.ok(c.steps.some((s) => /skipped: needs/.test(s.result)));
});

test('an outage on a free endpoint is remembered, so the next lead does not wait on it', async () => {
  globalThis.fetch = fakeNet({});
  await enrich.enrichLead(lead(), { maxUsd: 0 });
  const sftCalls = calls.filter((x) => x.startsWith('sft')).length;
  await enrich.enrichLead({ ...lead(), author: 'jdoe2', url: 'https://github.com/acme/x/issues/2' }, { maxUsd: 0 });
  assert.equal(calls.filter((x) => x.startsWith('sft')).length, sftCalls, 'no new sft calls during the outage window');
});

test('applyContact stores the card and fills lead.contact', () => {
  const l = lead();
  enrich.applyContact(l, { confidence: 'medium', reasons: [], replyOn: l.url, best: 'email', steps: [], costUsd: 0, enrichedAt: 'x', email: { address: 'a@b.co', verified: true, via: 'Hunter' }, linkedin: { url: 'https://www.linkedin.com/in/a', match: 'self-linked' } });
  assert.deepEqual(l.contact, { email: 'a@b.co', linkedin: 'https://www.linkedin.com/in/a' });
  assert.equal(l.status, 'enriched');
});

test('paid: Hunter misses, Apollo matches: email, LinkedIn, title and company size (buying power); Apify not needed', async () => {
  globalThis.fetch = fakeNet({
    apollo: { person: { id: 'p1', name: 'Jane Doe', title: 'CTO', email: 'jane@acmeai.com', email_status: 'verified', linkedin_url: 'https://www.linkedin.com/in/jane-acme', organization: { name: 'AcmeAI', estimated_num_employees: 600 } } },
  });
  const c = await enrich.enrichLead(lead(), { maxUsd: 0.1 });
  assert.deepEqual(c.email, { address: 'jane@acmeai.com', verified: true, via: 'Apollo' });
  assert.equal(c.companySize, 600);
  assert.equal(c.title, 'CTO');
  assert.equal(c.linkedin?.url, 'https://www.linkedin.com/in/jane-acme');
  assert.equal(c.costUsd, 0.026, 'Hunter miss is free, Apollo match is $0.026');
  assert.ok(!calls.some((x) => x.startsWith('apify')), calls.join(','));
});

test('Apollo: a different person with the same company is not accepted, and a miss is not billed', async () => {
  globalThis.fetch = fakeNet({ apollo: { person: { id: 'p2', name: 'Bob Smith', email: 'bob@acmeai.com', organization: { name: 'AcmeAI' } } } });
  const c = await enrich.enrichLead(lead(), { maxUsd: 0.04 });
  assert.equal(c.email, undefined);
  assert.equal(c.costUsd, 0);
});

test('Apollo is paid once per person: a match without email is not repeated with the LinkedIn it returned', async () => {
  globalThis.fetch = fakeNet({ apollo: { person: { id: 'p1', name: 'Jane Doe', linkedin_url: 'https://www.linkedin.com/in/jane-acme', organization: { name: 'AcmeAI', estimated_num_employees: 40 } } } });
  const c = await enrich.enrichLead(lead(), { maxUsd: 0.1 });
  assert.equal(calls.filter((x) => x.startsWith('apollo')).length, 1, calls.join(','));
  assert.equal(c.companySize, 40);
});
