// intentFilter.ts + buyerSources.ts tests. fetch is stubbed per test; no network.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

const REPO = process.cwd();
const realFetch = globalThis.fetch;
const ENV_KEYS = ['GITHUB_TOKEN', 'JOB_BOARDS'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let F, B, P;

before(async () => {
  F = await import(path.join(REPO, 'src/lib/intentFilter.ts'));
  B = await import(path.join(REPO, 'src/lib/buyerSources.ts'));
  P = await import(path.join(REPO, 'src/lib/providers.ts'));
});

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  globalThis.fetch = async (url) => {
    throw new Error(`unexpected fetch ${url}`);
  };
});

after(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const sig = (title, extra = {}) => ({ source: 'reddit', author: 'u/someone', title, snippet: '', url: `https://x.test/${encodeURIComponent(title)}`, ...extra });
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const fail = (status) => ({ ok: false, status, json: async () => ({}) });
const COMPETITORS = { competitors: ['E2B', 'Modal', 'Fly'] };

// ---------------------------------------------------------------------------
// intent tags
// ---------------------------------------------------------------------------

test('classifyIntent: each tag, with the triggering phrase as evidence', () => {
  const tag = (s) => F.classifyIntent(s, COMPETITORS);
  assert.deepEqual(tag(sig('Looking for an alternative to E2B for our agents')), { tag: 'buy_intent', evidence: 'looking for an alternative' });
  assert.equal(tag(sig('E2B sandbox keeps timing out under load')).tag, 'bug_report');
  assert.deepEqual(tag(sig('We moved our evals onto Modal last month')), { tag: 'competitor_mention', evidence: 'Modal' });
  assert.equal(tag(sig('How do you isolate LLM-generated code')).tag, 'question');
  assert.equal(tag(sig('Thoughts on microVM isolation?')).tag, 'question');
  assert.deepEqual(tag(sig('AI sandboxes explained in 60 seconds', { source: 'youtube' })), { tag: 'self_promo', evidence: 'explained' });
  assert.equal(tag(sig('Weekly infra notes', { source: 'hackernews' })).tag, null);
});

test('classifyIntent: priority and word boundaries', () => {
  const tag = (s) => F.classifyIntent(s, COMPETITORS).tag;
  // Switching away from a broken competitor is buy intent, not just a bug report or a mention.
  assert.equal(tag(sig('E2B keeps crashing, looking for an alternative')), 'buy_intent');
  // Promo beats everything.
  assert.equal(tag(sig('Best E2B alternative? Use my promo code SANDBOX10')), 'self_promo');
  // Explainer phrasing is only creator noise on YouTube/TikTok.
  assert.equal(tag(sig('AI sandboxes explained in 60 seconds')), null);
  assert.equal(tag(sig('Top 5 agent sandboxes', { source: 'tiktok' })), 'self_promo');
  // "Fly" must not match inside "Firefly".
  assert.equal(tag(sig('Firefly release notes')), null);
  assert.equal(tag(sig('Deploying on Fly.io today')), 'competitor_mention');
});

// ---------------------------------------------------------------------------
// filtering
// ---------------------------------------------------------------------------

test('filterSignals drops self-promo by default and tags what it keeps', () => {
  const signals = [
    sig('Looking for an alternative to E2B'),
    sig('Like and subscribe for more agent tips', { source: 'youtube', author: '@AiGuru' }),
    sig('Weekly infra notes'),
  ];
  const out = F.filterSignals(signals, COMPETITORS);
  assert.deepEqual(out.kept.map((s) => s.intentTag), ['buy_intent', undefined]);
  assert.equal('intentTag' in out.kept[1], false, 'untagged signals carry no intentTag key');
  assert.deepEqual(out.dropped.map((d) => d.reason), ['self_promo']);
  assert.equal(F.summarizeDrops(out.dropped), 'dropped 1 (self_promo 1)');
  assert.equal(F.summarizeDrops([]), '');

  const keep = F.filterSignals(signals, { ...COMPETITORS, keepSelfPromo: true });
  assert.equal(keep.kept.length, 3);
  assert.equal(keep.kept[1].intentTag, 'self_promo');
});

test('filterSignals: negative authors (normalized) and negative terms (whole word) always drop', () => {
  const signals = [
    sig('Looking for an alternative to E2B', { author: 'u/E2B_Team' }),
    sig('Any sandbox recommendations?', { author: '@competitor_bot' }),
    sig("We're hiring sandbox engineers"),
    sig('Just hired our first infra engineer'),
    sig('Recommendations for a microVM sandbox'),
  ];
  const out = F.filterSignals(signals, { ...COMPETITORS, negativeAuthors: ['e2b_team', '@Competitor_Bot'], negativeTerms: ['hiring', 'hire'] });
  assert.deepEqual(out.dropped.map((d) => `${d.reason}:${d.evidence}`), ['negative_author:u/E2B_Team', 'negative_author:@competitor_bot', 'negative_term:hiring']);
  assert.deepEqual(out.kept.map((s) => s.title), ['Just hired our first infra engineer', 'Recommendations for a microVM sandbox']);
  assert.equal(F.summarizeDrops(out.dropped), 'dropped 3 (negative_author 2, negative_term 1)');
  assert.equal(F.normalizeAuthor(' /u/Foo '), 'foo');
});

test('tagCounts counts tagged leads only', () => {
  assert.deepEqual(F.tagCounts([{ intentTag: 'buy_intent' }, { intentTag: 'buy_intent' }, { intentTag: 'question' }, {}]), { buy_intent: 2, question: 1 });
});

// ---------------------------------------------------------------------------
// github-imports
// ---------------------------------------------------------------------------

const repo = (fullName, type = 'Organization', extra = {}) => {
  const login = fullName.split('/')[0];
  return { repository: { full_name: fullName, fork: false, private: false, owner: { login, type, html_url: `https://github.com/${login}` }, ...extra } };
};

test('parsePackageSpecs + codeSearchQuery', () => {
  assert.deepEqual(B.parsePackageSpecs(['npm:@e2b/code-interpreter', '@daytonaio/sdk', 'e2b-code', 'py:modal', 'py:modal']), [
    { ecosystem: 'npm', name: '@e2b/code-interpreter' },
    { ecosystem: 'npm', name: '@daytonaio/sdk' },
    { ecosystem: 'npm', name: 'e2b-code' },
    { ecosystem: 'py', name: 'e2b_code' },
    { ecosystem: 'py', name: 'modal' },
  ]);
  assert.equal(B.codeSearchQuery({ ecosystem: 'npm', name: 'e2b' }), '"e2b" filename:package.json');
  assert.equal(B.codeSearchQuery({ ecosystem: 'py', name: 'modal' }), '"import modal" language:Python');
});

test('aggregateOrgHits: org-level only (user repos and forks dropped), grouped per org', () => {
  const pkgA = { ecosystem: 'npm', name: 'e2b' };
  const pkgB = { ecosystem: 'py', name: 'modal' };
  const orgs = B.aggregateOrgHits([
    { pkg: pkgA, body: { items: [repo('acme-ai/agent'), repo('jane-dev/side-project', 'User'), repo('acme-ai/fork', 'Organization', { fork: true })] } },
    { pkg: pkgB, body: { items: [repo('acme-ai/evals'), repo('beta-labs/runner')] } },
    { pkg: pkgB, body: { message: 'not an items payload' } },
  ]);
  assert.deepEqual(orgs, [
    { org: 'acme-ai', orgUrl: 'https://github.com/acme-ai', packages: ['npm:e2b', 'py:modal'], repos: ['acme-ai/agent', 'acme-ai/evals'] },
    { org: 'beta-labs', orgUrl: 'https://github.com/beta-labs', packages: ['py:modal'], repos: ['beta-labs/runner'] },
  ]);
  assert.ok(!JSON.stringify(orgs).includes('jane-dev'), 'never a signal about an individual developer');

  const s = B.orgSignal(orgs[0]);
  assert.equal(s.source, 'github');
  assert.equal(s.author, 'acme-ai');
  assert.equal(s.url, 'https://github.com/acme-ai');
  assert.match(s.title, /acme-ai uses npm:e2b, py:modal \(2 public repos\)/);
});

test('searchCompetitorImports: authenticated code search, org signals, no personal data', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    calls.push({ q: u.searchParams.get('q'), auth: init.headers.Authorization, host: u.hostname, path: u.pathname });
    if (u.searchParams.get('q').includes('code-interpreter')) return ok({ items: [repo('acme-ai/agent'), repo('solo/bot', 'User')] });
    return ok({ items: [] });
  };
  const signals = await B.searchCompetitorImports(['npm:@e2b/code-interpreter', 'py:modal'], 'tok');
  assert.deepEqual(calls.map((c) => [c.host, c.path, c.q, c.auth]), [
    ['api.github.com', '/search/code', '"@e2b/code-interpreter" filename:package.json', 'Bearer tok'],
    ['api.github.com', '/search/code', '"import modal" language:Python', 'Bearer tok'],
  ]);
  assert.deepEqual(signals.map((s) => s.author), ['acme-ai']);
});

test('searchCompetitorImports: rate limit stops early and throws when nothing came back; partial results survive', async () => {
  let n = 0;
  globalThis.fetch = async () => {
    n++;
    return fail(403);
  };
  await assert.rejects(B.searchCompetitorImports(['py:e2b', 'py:modal', 'py:daytona'], 'tok'), /github code search failed .*HTTP 403/);
  assert.equal(n, 1, 'stops after a 403');

  let i = 0;
  globalThis.fetch = async () => (i++ === 0 ? ok({ items: [repo('acme-ai/agent')] }) : fail(500));
  const partial = await B.searchCompetitorImports(['py:e2b', 'py:modal'], 'tok');
  assert.deepEqual(partial.map((s) => s.author), ['acme-ai']);
});

test('github-imports provider: unavailable without GITHUB_TOKEN; uses config.competitorPackages', async () => {
  assert.equal(B.githubImports().available(), false);
  assert.deepEqual(await B.githubImports().searchSignals([]), []);

  process.env.GITHUB_TOKEN = 'tok';
  const queries = [];
  globalThis.fetch = async (url) => {
    queries.push(new URL(String(url)).searchParams.get('q'));
    return ok({ items: [repo('acme-ai/agent')] });
  };
  const p = B.githubImports({ competitorPackages: ['py:daytona'] });
  assert.equal(p.available(), true);
  const out = await p.searchSignals(['ignored keyword']);
  assert.deepEqual(queries, ['"import daytona" language:Python']);
  assert.equal(out[0].author, 'acme-ai');
});

// ---------------------------------------------------------------------------
// job-boards
// ---------------------------------------------------------------------------

const ASHBY = {
  jobs: [
    { title: 'Founding AI Agent Engineer', jobUrl: 'https://jobs.ashbyhq.com/acme/1', location: 'Remote', department: 'Engineering', descriptionPlain: 'Run untrusted code in a microVM sandbox.', publishedAt: '2026-12-01T00:00:00Z', isListed: true },
    { title: 'Account Executive', jobUrl: 'https://jobs.ashbyhq.com/acme/2', isListed: true },
    { title: 'Hidden Platform Engineer', jobUrl: 'https://jobs.ashbyhq.com/acme/3', isListed: false },
  ],
};
const GREENHOUSE = {
  jobs: [
    {
      title: 'Senior Infrastructure Engineer',
      absolute_url: 'https://boards.greenhouse.io/gamma/jobs/9',
      location: { name: 'San Francisco' },
      departments: [{ name: 'Infra' }],
      content: '&lt;p&gt;You will build our &lt;strong&gt;sandbox&lt;/strong&gt; runtime on Firecracker.&lt;/p&gt;',
      updated_at: '2026-11-20T10:00:00-05:00',
    },
    { title: 'Recruiter', absolute_url: 'https://boards.greenhouse.io/gamma/jobs/10' },
  ],
};
const LEVER = [
  { text: 'Platform Engineer', hostedUrl: 'https://jobs.lever.co/beta/abc', categories: { location: 'London', team: 'Platform' }, descriptionPlain: 'Kubernetes and Go.', createdAt: 1700000000000 },
  { text: 'Office Manager', hostedUrl: 'https://jobs.lever.co/beta/def', categories: {} },
  { hostedUrl: 'https://jobs.lever.co/beta/no-title' },
];

test('parseAshby / parseGreenhouse / parseLever map real fields and skip unlisted or incomplete jobs', () => {
  const ashby = B.parseAshby(ASHBY, 'Acme');
  assert.deepEqual(ashby.map((j) => j.title), ['Founding AI Agent Engineer', 'Account Executive']);
  assert.equal(ashby[0].location, 'Remote');
  assert.equal(ashby[0].department, 'Engineering');

  const gh = B.parseGreenhouse(GREENHOUSE, 'Gamma');
  assert.equal(gh[0].description, 'You will build our sandbox runtime on Firecracker.');
  assert.equal(gh[0].location, 'San Francisco');
  assert.equal(gh[0].department, 'Infra');
  assert.equal(gh[1].location, undefined, 'missing location stays undefined');

  const lever = B.parseLever(LEVER, 'Beta');
  assert.deepEqual(lever.map((j) => j.title), ['Platform Engineer', 'Office Manager']);
  assert.equal(lever[0].postedAt, '2023-11-14T22:13:20.000Z');
  assert.equal(lever[0].department, 'Platform');

  for (const bad of [null, {}, { jobs: 'x' }, 'html']) {
    assert.deepEqual(B.parseAshby(bad, 'x'), []);
    assert.deepEqual(B.parseGreenhouse(bad, 'x'), []);
    assert.deepEqual(B.parseLever(bad, 'x'), []);
  }
});

test('relevantPostings keeps agent/sandbox/infra roles and notes sandbox terms in the description', () => {
  const rel = B.relevantPostings([...B.parseAshby(ASHBY, 'Acme'), ...B.parseGreenhouse(GREENHOUSE, 'Gamma')]);
  assert.deepEqual(rel.map((r) => [r.title, r.roleTerm, r.sandboxTerms]), [
    ['Founding AI Agent Engineer', 'ai agent', ['sandbox', 'microvm', 'untrusted code']],
    ['Senior Infrastructure Engineer', 'infrastructure', ['sandbox', 'firecracker']],
  ]);
});

test('boardUrl, parseBoardSpecs, configuredBoards', () => {
  assert.equal(B.boardUrl({ provider: 'ashby', slug: 'acme' }), 'https://api.ashbyhq.com/posting-api/job-board/acme');
  assert.equal(B.boardUrl({ provider: 'greenhouse', slug: 'gamma' }), 'https://boards-api.greenhouse.io/v1/boards/gamma/jobs?content=true');
  assert.equal(B.boardUrl({ provider: 'lever', slug: 'beta' }), 'https://api.lever.co/v0/postings/beta?mode=json');
  assert.throws(() => B.boardUrl({ provider: 'ashby', slug: '../etc' }), /invalid job-board slug/);

  assert.deepEqual(B.parseBoardSpecs('ashby:acme|Acme Inc, LEVER:beta, workday:x, greenhouse:../bad, junk'), [
    { provider: 'ashby', slug: 'acme', company: 'Acme Inc' },
    { provider: 'lever', slug: 'beta' },
  ]);
  process.env.JOB_BOARDS = 'lever:beta,ashby:ACME';
  assert.deepEqual(B.configuredBoards({ jobBoards: [{ provider: 'ashby', slug: 'acme', company: 'Acme' }] }), [
    { provider: 'ashby', slug: 'acme', company: 'Acme' },
    { provider: 'lever', slug: 'beta' },
  ]);
});

test('scanJobBoards (mocked fetch): one company-level signal per board with matching roles', async () => {
  const seen = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    seen.push(new URL(u).hostname);
    if (u.startsWith('https://api.ashbyhq.com/posting-api/job-board/acme')) return ok(ASHBY);
    if (u.startsWith('https://boards-api.greenhouse.io/v1/boards/gamma/jobs')) return ok(GREENHOUSE);
    if (u.startsWith('https://api.lever.co/v0/postings/beta')) return ok(LEVER);
    if (u.startsWith('https://api.lever.co/v0/postings/sales-only')) return ok([{ text: 'Account Executive', hostedUrl: 'https://jobs.lever.co/sales-only/1' }]);
    return fail(404);
  };
  const signals = await B.scanJobBoards([
    { provider: 'ashby', slug: 'acme', company: 'Acme' },
    { provider: 'greenhouse', slug: 'gamma', company: 'Gamma' },
    { provider: 'lever', slug: 'beta' },
    { provider: 'lever', slug: 'sales-only' },
    { provider: 'ashby', slug: 'gone' },
  ]);
  assert.deepEqual(seen.sort(), ['api.ashbyhq.com', 'api.ashbyhq.com', 'api.lever.co', 'api.lever.co', 'boards-api.greenhouse.io']);
  assert.deepEqual(signals.map((s) => [s.source, s.author, s.url]), [
    ['jobs', 'Acme', 'https://jobs.ashbyhq.com/acme/1'],
    ['jobs', 'Gamma', 'https://boards.greenhouse.io/gamma/jobs/9'],
    ['jobs', 'beta', 'https://jobs.lever.co/beta/abc'],
  ]);
  assert.equal(signals[0].title, 'Acme is hiring: Founding AI Agent Engineer');
  assert.match(signals[0].snippet, /Job descriptions mention: sandbox, microvm, untrusted code\./);
  assert.match(signals[0].snippet, /Location: Remote\./);
  assert.doesNotMatch(signals[2].snippet, /Job descriptions mention/, 'no sandbox terms -> no invented claim');
});

test('scanJobBoards throws only when every board failed', async () => {
  globalThis.fetch = async () => fail(503);
  await assert.rejects(B.scanJobBoards([{ provider: 'ashby', slug: 'a' }, { provider: 'lever', slug: 'b' }]), /all 2 job board\(s\) failed/);
  globalThis.fetch = async () => ok({ jobs: [] });
  assert.deepEqual(await B.scanJobBoards([{ provider: 'ashby', slug: 'a' }]), []);
});

test('job-boards provider is unavailable until boards are configured', async () => {
  assert.equal(B.jobBoards().available(), false);
  assert.equal(B.jobBoards({ jobBoards: [{ provider: 'lever', slug: 'beta' }] }).available(), true);
  process.env.JOB_BOARDS = 'lever:beta';
  assert.equal(B.jobBoards().available(), true);
  globalThis.fetch = async () => ok(LEVER);
  const out = await B.jobBoards().searchSignals([]);
  assert.deepEqual(out.map((s) => s.author), ['beta']);
});

// ---------------------------------------------------------------------------
// registry wiring
// ---------------------------------------------------------------------------

test('default registry registers github-imports and job-boards at $0, skipped until configured', async () => {
  const r = P.createDefaultRegistry();
  for (const id of ['github-imports', 'job-boards']) {
    assert.ok(P.BUILTIN_PROVIDER_IDS.includes(id), id);
    assert.equal(r.get(id).costUsd, 0);
    assert.deepEqual(r.get(id).capabilities, ['signal']);
    assert.equal(r.get(id).available(), false);
  }
  assert.equal(P.createDefaultRegistry({ jobBoards: [{ provider: 'ashby', slug: 'acme' }] }).get('job-boards').available(), true);
  assert.equal(P.createDefaultRegistry({ disabledProviders: ['job-boards'] }).get('job-boards').enabled, false);
});
