import test from 'node:test';
import assert from 'node:assert/strict';
import { companySignals, normalizeDomain, parseDate } from '../src/lib/signals.ts';

const NOW = new Date('2026-12-13T00:00:00Z');

function stubFetch({ searchFor, techFail = false } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname.replace('/v1', '');
    const body = JSON.parse(init.body);
    calls.push({ path, body });
    const json = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => '' });
    if (path === '/inspect') {
      const price = { 'dataforseo': 0.012, 'context.dev': 0.002, 'wellfound': 0.02 }[body.provider];
      return json({ price: { type: 'PER_CALL', amount: { value: price, currency: 'USD' } } });
    }
    if (path === '/run') {
      const done = (output, usd) => json({ runId: 'r', status: 'COMPLETED', output, providerResponse: { httpStatus: 200 }, billing: { reportedCost: { value: usd * 1e6, unit: 'MICRO_DOLLAR' } } });
      if (body.provider === 'dataforseo') {
        if (techFail) return { ok: false, status: 500, text: async () => 'boom', json: async () => ({}) };
        return done([{ technologies: { web: { frameworks: ['Next.js', 'React'] }, servers: { paas: ['Vercel'] } } }], 0.012);
      }
      if (body.provider === 'context.dev') return done({ results: searchFor(body.input.body.query) }, 0.002);
    }
    throw new Error('unexpected ' + path);
  };
  return calls;
}

const acmeSearch = (q) =>
  /funding/.test(q)
    ? [{ url: 'https://news.example/acme', title: 'Acme raises $12M Series A', description: 'SAN FRANCISCO, October 5, 2026 - Acme has raised $12 million.' }]
    : [{ url: 'https://acme.io/careers', title: 'Acme Careers: 12 Open Roles', description: 'Acme is hiring for 12 roles. Open now: Account Executive - NYC, Developer Advocate - Remote' }];

test('helpers', () => {
  assert.equal(normalizeDomain('https://www.E2B.dev/path?x=1'), 'e2b.dev');
  assert.equal(parseDate('July 28, 2025 blah').toISOString().slice(0, 10), '2025-07-28');
  assert.equal(parseDate('Raised Series A (Jul 2025)').toISOString().slice(0, 7), '2025-07');
  assert.equal(parseDate('no date here'), null);
});

test('no key -> DEMO reply, no fetch, $0', async () => {
  const saved = process.env.MONID_API_KEY;
  delete process.env.MONID_API_KEY;
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error('no'); };
  const r = await companySignals('acme.io');
  process.env.MONID_API_KEY = saved ?? '';
  if (saved === undefined) delete process.env.MONID_API_KEY;
  assert.match(r.reply, /^DEMO/);
  assert.equal(r.costUsd, 0);
  assert.equal(called, false);
  assert.equal(r.traces.length, 0);
});

test('scores from returned evidence with sources', async () => {
  process.env.MONID_API_KEY = 'test-key';
  stubFetch({ searchFor: acmeSearch });
  const r = await companySignals('https://acme.io', { now: NOW, competitorTech: ['vercel'] });
  assert.match(r.reply, /Series A/);
  assert.match(r.reply, /Next\.js/);
  assert.match(r.reply, /raised within 12 months.*https:\/\/news\.example\/acme/);
  assert.match(r.reply, /hiring GTM roles.*Account Executive/);
  assert.match(r.reply, /uses competitor tech \(vercel\)/);
  // 1 base + 3 funding + 3 gtm + 2 (12 roles) + 2 competitor
  assert.equal(r.score, 10);
  assert.ok(Math.abs(r.costUsd - 0.016) < 1e-9, `cost ${r.costUsd}`);
  assert.ok(r.traces.some((t) => t.step === 'run' && t.provider === 'dataforseo'));
});

test('no evidence -> low score, nothing invented', async () => {
  process.env.MONID_API_KEY = 'test-key';
  stubFetch({ searchFor: () => [{ url: 'https://other.com', title: 'Unrelated', description: 'nothing' }], techFail: true });
  const r = await companySignals('acme.io', { now: NOW });
  assert.equal(r.score, 1);
  assert.match(r.reply, /no funding announcement found/);
  assert.match(r.reply, /Tech stack: not checked/);
  assert.match(r.reply, /Tech stack: failed|failed \(/);
});

test('budget cap skips calls and says so', async () => {
  process.env.MONID_API_KEY = 'test-key';
  const calls = stubFetch({ searchFor: acmeSearch });
  const r = await companySignals('acme.io', { now: NOW, maxUsd: 0.005 });
  const runs = calls.filter((c) => c.path === '/run');
  assert.equal(runs.length, 2); // two $0.002 searches fit, tech ($0.012) and job board do not
  assert.ok(runs.every((c) => c.body.provider === 'context.dev'));
  assert.match(r.reply, /Tech stack: skipped, \$0\.012 would exceed the \$0\.01 budget|Tech stack: skipped/);
  assert.ok(r.costUsd <= 0.005);
});

test('invalid domain', async () => {
  const r = await companySignals('not a domain');
  assert.match(r.reply, /not a valid domain/);
  assert.equal(r.costUsd, 0);
});
