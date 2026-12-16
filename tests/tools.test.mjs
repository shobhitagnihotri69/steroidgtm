// AI-agnostic lead tools (src/lib/tools.ts), their MCP wiring (src/mcp.ts), hosted MCP auth (src/lib/mcpAuth.ts)
// and the Monid-backed findpeople-free provider. No real network: fetch is stubbed per test.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = process.cwd();
const realFetch = globalThis.fetch;
const noNetwork = async (url) => {
  throw new Error(`unexpected network call in test: ${url}`);
};
let tmp, tools, mcp, auth, store, providers, cache;

before(async () => {
  for (const k of ['MONID_API_KEY', 'KEIKI_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'VERCEL', 'MCP_SECRET', 'GITHUB_TOKEN', 'FINDPEOPLE_MOCK_FILE']) delete process.env[k];
  process.env.STEROIDGTM_MCP_NO_STDIO = '1';
  globalThis.fetch = noNetwork;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'steroidgtm-tools-'));
  fs.copyFileSync(path.join(REPO, 'radar.config.json'), path.join(tmp, 'radar.config.json'));
  process.chdir(tmp);
  tools = await import(path.join(REPO, 'src/lib/tools.ts'));
  mcp = await import(path.join(REPO, 'src/mcp.ts'));
  auth = await import(path.join(REPO, 'src/lib/mcpAuth.ts'));
  store = await import(path.join(REPO, 'src/lib/store.ts'));
  providers = await import(path.join(REPO, 'src/lib/providers.ts'));
  cache = await import(path.join(REPO, 'src/lib/apiCache.ts'));
});

after(() => {
  globalThis.fetch = realFetch;
  process.chdir(REPO);
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  globalThis.fetch = noNetwork;
  delete process.env.MONID_API_KEY;
  fs.rmSync(path.join(tmp, 'data'), { recursive: true, force: true });
  fs.copyFileSync(path.join(REPO, 'radar.config.json'), path.join(tmp, 'radar.config.json'));
  cache.resetCache(true);
});

const iso = (daysAgo) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Routes stubbed requests by URL; Monid /run is routed by endpoint. Records every call. */
function stubFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: u, body });
    if (u.endsWith('/v1/run')) {
      const handler = routes[`monid:${body.endpoint}`];
      if (!handler) throw new Error(`unstubbed monid endpoint ${body.endpoint}`);
      const out = handler(body);
      if (out === 404) return json({ error: 'not found' }, 404);
      return json({ status: 'COMPLETED', output: out });
    }
    for (const [prefix, handler] of Object.entries(routes)) if (u.startsWith(prefix)) return json(handler(u));
    throw new Error(`unstubbed url ${u}`);
  };
  return calls;
}

const call = async (name, args = {}) => mcp.callTool(name, args);

// ---------------------------------------------------------------------------

test('MCP lists the lead tools next to the existing ones, plus the peak_leads prompt', async () => {
  const list = await mcp.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = list.result.tools.map((t) => t.name);
  for (const n of ['buyer_rubric', 'find_signals', 'save_leads', 'list_leads', 'find_people', 'get_email', 'scan', 'who', 'sequence_approve']) {
    assert.ok(names.includes(n), `missing tool ${n}`);
  }
  const init = await mcp.handleRpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.ok(init.result.capabilities.prompts);
  assert.match(init.result.instructions, /buyer_rubric/);

  const prompts = await mcp.handleRpc({ jsonrpc: '2.0', id: 3, method: 'prompts/list' });
  assert.deepEqual(prompts.result.prompts.map((p) => p.name), ['peak_leads']);
  const got = await mcp.handleRpc({ jsonrpc: '2.0', id: 4, method: 'prompts/get', params: { name: 'peak_leads', arguments: { focus: 'self-host' } } });
  const text = got.result.messages[0].content.text;
  assert.match(text, /buyer_rubric/);
  assert.match(text, /Focus this run on: self-host/);
  const bad = await mcp.handleRpc({ jsonrpc: '2.0', id: 5, method: 'prompts/get', params: { name: 'nope' } });
  assert.equal(bad.error.code, -32602);
});

test('buyer_rubric returns the rubric, and AGENTS.md carries the same text', async () => {
  const r = await call('buyer_rubric');
  assert.equal(r.isError, false);
  assert.match(r.content[0].text, /### Verdicts/);
  const agents = fs.readFileSync(path.join(REPO, 'AGENTS.md'), 'utf8');
  assert.ok(agents.includes(tools.RUBRIC_MD.trim()), 'AGENTS.md is out of sync with src/lib/buyerRubric.ts RUBRIC_MD');
});

test('find_signals: free sources only by default, without Monid key reddit/x are skipped, linkedin never runs at $0', async () => {
  const calls = stubFetch({
    'https://hn.algolia.com/': () => ({
      hits: [
        { objectID: '50823970', author: 'rtam07', title: 'Which sandbox can pause and resume a coding agent?', created_at: iso(3), points: 4, num_comments: 2 },
        { objectID: '1', author: 'old', title: 'ancient', created_at: iso(90) },
      ],
    }),
    'https://api.github.com/search/issues': () => ({
      items: [
        { html_url: 'https://github.com/acme/agent/issues/7', title: 'Support a pluggable sandbox backend', body: 'We use E2B today', user: { login: 'dev1', type: 'User' }, created_at: iso(5), repository_url: 'https://api.github.com/repos/acme/agent', comments: 3 },
        { html_url: 'https://github.com/acme/agent/issues/8', title: 'bump deps', body: '', user: { login: 'dependabot[bot]', type: 'Bot' }, created_at: iso(1) },
      ],
    }),
  });
  const r = await tools.findSignals(store.loadState(), { phrases: ['pause resume sandbox'], sources: ['hackernews', 'github', 'reddit', 'x', 'linkedin'], days: 30 });
  const urls = r.candidates.map((c) => c.url);
  assert.ok(urls.includes('https://news.ycombinator.com/item?id=50823970'));
  assert.ok(urls.includes('https://github.com/acme/agent/issues/7'));
  assert.equal(urls.length, 2, 'old post and bot issue are dropped');
  assert.equal(r.spentUsd, 0);
  const byKey = Object.fromEntries(r.reports.map((x) => [x.source, x]));
  assert.equal(byKey.reddit.status, 'skipped');
  assert.match(byKey.reddit.detail, /MONID_API_KEY/);
  assert.equal(byKey.linkedin.status, 'skipped');
  assert.ok(!calls.some((c) => c.url.includes('monid')), 'no Monid call without a key');
  const gh = calls.find((c) => c.url.startsWith('https://api.github.com/'));
  assert.match(decodeURIComponent(gh.url), /q="pause resume sandbox" is:issue/);
  const hn = calls.find((c) => c.url.startsWith('https://hn.algolia.com/'));
  assert.match(hn.url, /numericFilters=created_at_i>\d+/);
  assert.match(hn.url, /tags=\(story,comment\)/);
});

test('find_signals: Monid reddit/x are free, linkedin is paid only within max_usd, known URLs and negative authors skipped', async () => {
  process.env.MONID_API_KEY = 'monid_live_test';
  const state = store.loadState();
  state.leads = [{ id: 'l1', index: 1, source: 'reddit', author: 'a', title: 't', snippet: '', url: 'https://reddit.com/r/x/known', intentScore: 5, intentReason: '', draftReply: '', draftLinkedInDm: '', status: 'new', createdAt: iso(1) }];
  state.config.negativeAuthors = ['someone-configured'];
  state.learnedNegativeAuthors = ['@SpamCreator'];
  state.seenUrls = ['https://x.com/seen/status/3'];
  const calls = stubFetch({
    'monid:/free/reddit/search': (b) => {
      assert.equal(b.input.body.postedWithin, 'this-week');
      return { posts: [
        { url: 'https://reddit.com/r/x/known', author: { handle: 'a' }, title: 'known', postedAt: iso(1) },
        { url: 'https://reddit.com/r/AI_Agents/new', author: { handle: 'buyer1' }, title: 'Need an E2B alternative, bill too high', subreddit: 'AI_Agents', postedAt: iso(2), likes: 4, comments: 9 },
      ] };
    },
    'monid:/free/x/search': (b) => {
      assert.match(b.input.body.query, / after:\d{4}-\d{2}-\d{2}$/);
      return { posts: [
        { url: 'https://x.com/spamcreator/status/1', author: { handle: 'spamcreator' }, text: 'Top 10 sandboxes', postedAt: iso(1) },
        { url: 'https://x.com/linkonly/status/2', author: { handle: 'linkonly' }, text: 'https://t.co/abc123', postedAt: iso(1) },
        { url: 'https://x.com/seen/status/3', author: { handle: 'seen' }, text: 'Judged as noise in an earlier run', postedAt: iso(1) },
      ] };
    },
    'monid:/linkedin/search-posts': (b) => {
      assert.deepEqual(b.input.queryParams, { query: 'e2b alternative', date_posted: 'last-week' });
      return { posts: [{ url: 'https://linkedin.com/posts/cto-1', author: { name: 'Jane CTO' }, description: 'We are moving off E2B', datePublished: iso(2), likeCount: 3 }] };
    },
  });
  const r = await tools.findSignals(state, { phrases: ['e2b alternative'], sources: ['reddit', 'x', 'linkedin'], days: 7, maxUsd: 0.01 });
  assert.deepEqual(r.candidates.map((c) => c.url).sort(), ['https://linkedin.com/posts/cto-1', 'https://reddit.com/r/AI_Agents/new']);
  assert.equal(r.skippedKnown, 2, 'saved lead + previously judged noise');
  assert.equal(r.skippedNegative, 1);
  assert.equal(r.spentUsd, tools.LINKEDIN_POSTS_USD);
  const li = r.candidates.find((c) => c.source === 'linkedin');
  assert.equal(li.author, 'Jane CTO');
  assert.equal(calls.filter((c) => c.url.endsWith('/v1/run')).length, 3);

  // Budget too small for a second linkedin phrase: the first runs, the second is skipped.
  stubFetch({ 'monid:/linkedin/search-posts': () => ({ posts: [] }) });
  const r2 = await tools.findSignals(state, { phrases: ['a', 'b'], sources: ['linkedin'], days: 7, maxUsd: 0.002 });
  assert.deepEqual(r2.reports.map((x) => x.status), ['empty', 'skipped']);
});

test('find_signals: one failing source is reported, the rest still return', async () => {
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('https://hn.algolia.com/')) return json({ hits: [{ objectID: '9', author: 'z', title: 'run untrusted code on EC2', created_at: iso(1) }] });
    return new Response('rate limited', { status: 403 });
  };
  const r = await tools.findSignals(store.loadState(), { phrases: ['run untrusted code'], sources: ['hackernews', 'github'] });
  assert.equal(r.candidates.length, 1);
  const gh = r.reports.find((x) => x.source === 'github');
  assert.equal(gh.status, 'error');
  assert.match(gh.detail, /403/);
});

test('save_leads: buyers become leads, creators feed the negative list, existing leads are updated not duplicated', async () => {
  const r = await call('save_leads', {
    verdicts: [
      { url: 'https://news.ycombinator.com/item?id=50823970', verdict: 'buyer', tier: 1, score: 9, reason: 'Asks which sandbox can pause and resume an agent with state.', source: 'hackernews', author: 'rtam07', title: 'Which sandbox can pause and resume?', posted_at: iso(3), judged_by: 'claude' },
      { url: 'https://www.tiktok.com/@devopspink/video/1', verdict: 'creator', reason: 'Explainer video.', author: '@DevOpsPink' },
      { url: 'https://x.com/a/1', verdict: 'maybe', reason: 'x' },
      { url: 'https://x.com/b/2', verdict: 'buyer', reason: 'no source given' },
    ],
  });
  assert.match(r.content[0].text, /Saved 1 new leads/);
  assert.match(r.content[0].text, /Negative authors added: @DevOpsPink/);
  assert.equal(r.structuredContent.errors.length, 2);

  let state = store.loadState();
  assert.equal(state.leads.length, 1);
  const l = state.leads[0];
  assert.equal(l.verdict, 'buyer');
  assert.equal(l.intentScore, 9);
  assert.equal(l.judgedBy, 'claude');
  assert.ok(state.learnedNegativeAuthors.includes('@DevOpsPink'), 'learned negative author persisted on state');
  assert.ok(!(store.loadConfig().negativeAuthors ?? []).includes('@DevOpsPink'), 'tracked config file is never touched');

  state.leads[0].status = 'approved';
  store.saveState(state);
  await call('save_leads', { verdicts: [{ url: l.url, verdict: 'evaluator', tier: 3, score: 6, reason: 'Rechecked: comparing options.' }] });
  state = store.loadState();
  assert.equal(state.leads.length, 1);
  assert.equal(state.leads[0].verdict, 'evaluator');
  assert.equal(state.leads[0].status, 'approved', 'status kept on update');

  await call('save_leads', { verdicts: [{ url: l.url, verdict: 'noise', reason: 'Turned out to be a competitor launch.' }] });
  state = store.loadState();
  assert.equal(state.leads[0].status, 'skipped');
  assert.equal(state.leads[0].intentScore, 0);
  assert.ok(!state.learnedNegativeAuthors.includes('rtam07'), 'noise does not block the author');
  assert.ok(state.seenUrls.includes('https://www.tiktok.com/@devopspink/video/1'));
  assert.ok(state.seenUrls.includes(l.url));
});

test('list_leads: best score first, skipped hidden, verdict filter', async () => {
  await call('save_leads', {
    verdicts: [
      { url: 'u1', verdict: 'evaluator', tier: 3, score: 6, reason: 'r', source: 'github', title: 'pluggable sandbox', author: 'a' },
      { url: 'u2', verdict: 'buyer', tier: 1, score: 9, reason: 'r', source: 'reddit', title: 'e2b too expensive', author: 'b' },
      { url: 'u3', verdict: 'buyer', tier: 2, score: 7, reason: 'r', source: 'x', title: 'self-host in VPC', author: 'c' },
    ],
  });
  const all = await call('list_leads');
  assert.deepEqual(all.structuredContent.leads.map((l) => l.url), ['u2', 'u3', 'u1']);
  const buyers = await call('list_leads', { verdict: 'buyer', min_score: 8 });
  assert.deepEqual(buyers.structuredContent.leads.map((l) => l.url), ['u2']);
  assert.match(all.content[0].text, /#\d+ \[9\/10 buyer t1\]/);
});

test('find_people and get_email use the Monid Free People endpoints; 404 means no match', async () => {
  process.env.MONID_API_KEY = 'monid_live_test';
  const calls = stubFetch({
    'monid:/free/people/search-by-description': () => ({ people: [{ name: 'Ada Founder', title: 'CTO', company: 'Acme AI', location: 'SF', linkedinUrl: 'https://linkedin.com/in/ada' }] }),
    'monid:/free/linkedin/search': () => 404,
    'monid:/free/people/enrich': (b) => (b.input.body.url ? { email: 'ada@acme.ai', verified: true, employer: { name: 'Acme AI', domain: 'acme.ai' } } : 404),
  });
  const p = await call('find_people', { description: 'CTO at an AI coding agent startup' });
  assert.equal(p.structuredContent.people[0].name, 'Ada Founder');
  const none = await call('find_people', { title: 'Head of Platform', company: 'Nobody Inc' });
  assert.match(none.content[0].text, /No people matched/);
  const noArgs = await call('find_people', {});
  assert.equal(noArgs.isError, true);

  await call('save_leads', { verdicts: [{ url: 'u9', verdict: 'buyer', score: 8, tier: 1, reason: 'r', source: 'hackernews', title: 't', author: 'ada' }] });
  const idx = store.loadState().leads[0].index;
  const e = await call('get_email', { linkedin_url: 'https://linkedin.com/in/ada', lead_index: idx });
  assert.match(e.content[0].text, /ada@acme.ai \(verified\), Acme AI\. Stored on lead #/);
  assert.equal(store.loadState().leads[0].contact.email, 'ada@acme.ai');
  const miss = await call('get_email', { first_name: 'No', last_name: 'One', company_domain: 'x.com' });
  assert.match(miss.content[0].text, /No work email found/);
  assert.ok(calls.every((c) => !c.url.endsWith('/v1/run') || c.body.provider === 'sft'), 'people tools only use the free sft provider');
});

test('hosted MCP auth: fails closed on a public deploy without MCP_SECRET; bearer or ?key= when set', () => {
  const req = (url, headers = {}) => new Request(url, { method: 'POST', headers });
  const base = 'https://steroidgtm.example/api/mcp';
  assert.equal(auth.mcpAuthorized(req(base), undefined, true), false, 'public + no secret = closed');
  assert.equal(auth.mcpAuthorized(req(base), undefined, false), true, 'local dev + no secret = open');
  assert.equal(auth.mcpAuthorized(req(base), 's3cret', true), false);
  assert.equal(auth.mcpAuthorized(req(base, { Authorization: 'Bearer s3cret' }), 's3cret', true), true);
  assert.equal(auth.mcpAuthorized(req(`${base}?key=s3cret`), 's3cret', true), true);
  assert.equal(auth.mcpAuthorized(req(`${base}?key=wrong!`), 's3cret', true), false);
  assert.equal(auth.mcpAuthorized(req(base, { Authorization: 'Bearer nope' }), 's3cret', true), false);
});

test('findpeople-free provider: X handles resolve through Monid sft /free/x/profile; other sources are not guessed', async () => {
  process.env.MONID_API_KEY = 'monid_live_test';
  stubFetch({
    'monid:/free/x/profile': (b) =>
      b.input.body.handle === 'ann' ? { displayName: 'Ann Lee', url: 'https://x.com/ann', website: 'https://ann.dev', bio: 'building agents' } : 404,
  });
  const p = providers.findpeopleFree();
  assert.equal(p.available(), true);
  assert.deepEqual(await p.lookupIdentity({ handle: '@ann', source: 'x' }), { name: 'Ann Lee', company: undefined, links: { x: 'https://x.com/ann', website: 'https://ann.dev' } });
  assert.equal(await p.lookupIdentity({ handle: 'ghost', source: 'x' }), null);
  assert.equal(await p.lookupIdentity({ handle: 'ann', source: 'github' }), null);
  delete process.env.MONID_API_KEY;
  assert.equal(p.available(), false);
});

// ---- cost: cache, quotas, parallelism ----

test('cache: a repeat search makes no API call and uses no quota; filters still apply to cached results', async () => {
  process.env.MONID_API_KEY = 'monid_live_test';
  const calls = stubFetch({
    'monid:/free/reddit/search': () => ({ posts: [{ url: 'https://reddit.com/r/a/1', author: { handle: 'u1' }, title: 'Need an E2B alternative for our agent', postedAt: iso(1) }] }),
  });
  const args = { phrases: ['e2b alternative'], sources: ['reddit'], days: 7 };
  const first = await tools.findSignals(store.loadState(), args);
  assert.equal(first.candidates.length, 1);
  assert.equal(first.reports[0].cached, undefined);
  assert.equal(cache.usageCount('social', cache.DAY), 1);

  const state = store.loadState();
  state.seenUrls = ['https://reddit.com/r/a/1'];
  const second = await tools.findSignals(state, args);
  assert.equal(calls.length, 1, 'second run served from cache');
  assert.equal(second.reports[0].cached, true);
  assert.equal(second.candidates.length, 0, 'a URL judged after caching is still skipped');
  assert.equal(cache.usageCount('social', cache.DAY), 1, 'cache hit uses no quota');
});

test('cache: errors and skips are never cached', async () => {
  process.env.MONID_API_KEY = 'monid_live_test';
  let fail = true;
  stubFetch({ 'monid:/free/x/search': () => (fail ? 404 : { posts: [] }) });
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (fail) return new Response('boom', { status: 500 });
    return json({ status: 'COMPLETED', output: { posts: [{ url: 'https://x.com/a/1', author: { handle: 'a' }, text: 'we need a sandbox for untrusted code', postedAt: iso(1) }] } });
  };
  const args = { phrases: ['run untrusted code'], sources: ['x'], days: 7 };
  const r1 = await tools.findSignals(store.loadState(), args);
  assert.equal(r1.reports[0].status, 'error');
  fail = false;
  const r2 = await tools.findSignals(store.loadState(), args);
  assert.equal(r2.candidates.length, 1, 'retried after the error instead of serving a cached failure');
});

test('quota: Monid social calls stop just before the free limit, with a clear reason', async () => {
  process.env.MONID_API_KEY = 'monid_live_test';
  const now = Date.now();
  for (let i = 0; i < cache.QUOTA.social.hour; i++) cache.recordUsage('social', now - i * 1000);
  const calls = stubFetch({});
  const r = await tools.findSignals(store.loadState(), { phrases: ['e2b pricing'], sources: ['reddit', 'x'], days: 7 });
  assert.equal(calls.length, 0);
  for (const rep of r.reports) {
    assert.equal(rep.status, 'skipped');
    assert.match(rep.detail, /quota: \d+\/48 this hour; frees up in ~\d+ min/);
  }
});

test('quota: email misses are cached (Monid counts them) and the 29/day people cap is enforced', async () => {
  process.env.MONID_API_KEY = 'monid_live_test';
  const calls = stubFetch({ 'monid:/free/people/enrich': () => 404 });
  const q = { linkedin_url: 'https://linkedin.com/in/nobody' };
  assert.equal((await tools.getWorkEmail(q)).email, null);
  assert.equal((await tools.getWorkEmail(q)).email, null);
  assert.equal(calls.length, 1, 'the miss was cached');

  for (let i = 0; i < cache.QUOTA.people.day; i++) cache.recordUsage('people:/free/people/enrich');
  await assert.rejects(tools.getWorkEmail({ linkedin_url: 'https://linkedin.com/in/someone-else' }), /free people:\/free\/people\/enrich quota/);
});

test('paid LinkedIn results are cached for a day, so a repeat costs $0', async () => {
  process.env.MONID_API_KEY = 'monid_live_test';
  const calls = stubFetch({ 'monid:/linkedin/search-posts': () => ({ posts: [{ url: 'https://linkedin.com/posts/1', author: { name: 'A' }, description: 'moving off e2b', datePublished: iso(1) }] }) });
  const args = { phrases: ['e2b alternative'], sources: ['linkedin'], days: 7, maxUsd: 0.01 };
  const a = await tools.findSignals(store.loadState(), args);
  const b = await tools.findSignals(store.loadState(), args);
  assert.equal(a.spentUsd, tools.LINKEDIN_POSTS_USD);
  assert.equal(b.spentUsd, 0);
  assert.equal(calls.length, 1);
});

test('mapLimit keeps order and never exceeds the limit; RateGate waits once the window is full', async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await tools.mapLimit([5, 1, 4, 2, 3], 2, async (x) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, x));
    inFlight--;
    return x * 10;
  });
  assert.deepEqual(out, [50, 10, 40, 20, 30]);
  assert.equal(peak, 2);

  const waits = [];
  const gate = new tools.RateGate(2, 60_000, async (ms) => {
    waits.push(ms);
    throw new Error('stop');
  });
  await gate.acquire();
  await gate.acquire();
  await assert.rejects(gate.acquire(), /stop/);
  assert.equal(waits.length, 1);
  assert.ok(waits[0] > 59_000, 'third call waits for the window');
});

test('launch_threads: pulls on-topic comments from HN sandbox launch threads, skips the launcher and off-topic replies', async () => {
  const now = new Date().toISOString();
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const u = String(url);
    if (u.includes('/api/v1/search?')) {
      assert.match(u, /typoTolerance=false/);
      assert.match(u, /num_comments>10/);
      return { ok: true, json: async () => ({ hits: [{ objectID: '900', title: 'Launch HN: Acme (YC X27) – Sandboxes for AI agents', num_comments: 42 }, { objectID: '901', title: 'Show HN: My recipe app', num_comments: 50 }] }) };
    }
    if (u.endsWith('/api/v1/items/900')) {
      return { ok: true, json: async () => ({ id: 900, author: 'acme_founder', title: 'Launch HN: Acme (YC X27) – Sandboxes for AI agents', children: [
        { id: 1, author: 'acme_founder', text: 'Thanks! Our sandbox boots in 90ms.', created_at: now, children: [] },
        { id: 2, author: 'buyer1', text: 'We run one Daytona sandbox per customer and the bill for idle agents keeps growing.', created_at: now, children: [
          { id: 3, author: 'buyer2', text: 'Same here, we self-host Firecracker on EC2 because of data residency.', created_at: now, children: [] },
        ] },
        { id: 4, author: 'chatty', text: 'Congrats on the launch!', created_at: now, children: [] },
      ] }) };
    }
    throw new Error(`unexpected url ${u}`);
  };
  const out = await tools.searchLaunchThreads('', 7, 5);
  assert.deepEqual(out.map((r) => r.author), ['buyer1', 'buyer2']);
  assert.equal(out[0].url, 'https://news.ycombinator.com/item?id=2');
  assert.equal(out[0].source, 'hackernews');
  assert.match(out[0].context, /launch thread/);
  assert.ok(!calls.some((c) => c.endsWith('/items/901')), 'off-topic story titles are not opened');
  assert.ok(tools.FREE_SOURCES.includes('launch_threads'));
});

test('hackernews search disables typo tolerance (e2b must not match B2B)', async () => {
  let seen = '';
  globalThis.fetch = async (url) => {
    seen = String(url);
    return { ok: true, json: async () => ({ hits: [] }) };
  };
  await tools.searchHackerNews('e2b sandbox', 7, 5);
  assert.match(seen, /typoTolerance=false/);
});
