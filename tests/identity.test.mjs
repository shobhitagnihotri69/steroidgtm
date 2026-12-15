// identity.ts + confidence-gated enrichment tests: fetch is stubbed, no network.
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const realFetch = globalThis.fetch;
const realKey = process.env.MONID_API_KEY;
const REPO = process.cwd();
const {
  cleanHandle,
  parseHandle,
  isRealName,
  namesMatch,
  companyCompatible,
  linksFromText,
  scoreConfidence,
  resolveIdentity,
  formatIdentityCard,
} = await import(`${REPO}/src/lib/identity.ts`);
const { enrichLeadOnLinkedIn, runEnrichmentWaterfall } = await import(`${REPO}/src/lib/monid.ts`);

// ---- fetch stub: routes by host; Monid paths are recorded in `calls` ----
let calls;
function stub(routes) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: u, body });
    let out = null;
    if (u.includes('api.monid.ai')) out = await routes.monid?.(u.replace(/^.*\/v1/, ''), body);
    else if (u.includes('api.github.com/users/')) out = routes.github?.[decodeURIComponent(u.split('/users/')[1])];
    else if (u.includes('hacker-news.firebaseio.com')) out = routes.hn?.[u.match(/user\/([^.]+)\.json/)[1]];
    else if (u.includes('reddit.com/user/')) out = routes.reddit?.[u.match(/user\/([^/]+)\/about/)[1]];
    // ycombinator.com and anything else: 404
    const ok = out !== null && out !== undefined;
    return { ok, status: ok ? 200 : 404, json: async () => out, text: async () => JSON.stringify(out ?? {}) };
  };
}
const monidCalls = () => calls.filter((c) => c.url.includes('api.monid.ai')).map((c) => c.url.replace(/^.*\/v1/, ''));

beforeEach(() => {
  delete process.env.MONID_API_KEY;
  stub({});
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.MONID_API_KEY;
  else process.env.MONID_API_KEY = realKey;
});

const lead = (author, source, extra = {}) => ({
  id: 'l1', index: 1, source, author, title: 't', snippet: 's', url: 'https://example.com/post',
  intentScore: 9, intentReason: 'r', draftReply: 'hi', draftLinkedInDm: 'hey', status: 'new',
  createdAt: new Date().toISOString(), ...extra,
});

// ---- pure helpers ----
test('cleanHandle strips @ and u/ but not a leading "u" in the name', () => {
  assert.equal(cleanHandle('ursula'), 'ursula');
  assert.equal(cleanHandle('u/ursula'), 'ursula');
  assert.equal(cleanHandle('@alice'), 'alice');
});

test('parseHandle understands prefixes and profile URLs', () => {
  assert.deepEqual(parseHandle('x:@alice'), { handle: 'alice', source: 'x' });
  assert.deepEqual(parseHandle('hn:pg'), { handle: 'pg', source: 'hackernews' });
  assert.deepEqual(parseHandle('https://github.com/torvalds'), { handle: 'torvalds', source: 'github' });
  assert.deepEqual(parseHandle('https://www.reddit.com/user/spez/'), { handle: 'spez', source: 'reddit' });
  assert.deepEqual(parseHandle('https://news.ycombinator.com/user?id=dang'), { handle: 'dang', source: 'hackernews' });
  assert.deepEqual(parseHandle('bob'), { handle: 'bob', source: 'github' });
});

test('isRealName rejects handles, single words and masked names', () => {
  assert.equal(isRealName('Ann Lee', 'annl'), true);
  assert.equal(isRealName('annlee', 'annlee'), false);
  assert.equal(isRealName('Ann Lee', 'annlee'), true); // handle == name is common, still a real name
  assert.equal(isRealName('ann_lee', 'ann_lee'), false); // display name is just the handle
  assert.equal(isRealName('Vasek Ml***y'), false);
  assert.equal(isRealName('Cher'), false);
});

test('namesMatch / companyCompatible', () => {
  assert.equal(namesMatch('Ann Lee', 'Ann B. Lee'), true);
  assert.equal(namesMatch('Ann Lee', 'Ann Leeson'), false);
  assert.equal(namesMatch('José Núñez', 'Jose Nunez'), true);
  assert.equal(companyCompatible('e2b-dev', 'Co-founder at E2B'), true);
  assert.equal(companyCompatible('E2B', 'Engineer at Modal'), false);
  assert.equal(companyCompatible(undefined, 'anything'), true);
});

test('linksFromText: only profile links, no lookalike hosts or status/repo links', () => {
  const t = 'me: <a href="https:&#x2F;&#x2F;github.com&#x2F;annlee">gh</a> x.com/ann_lee dropbox.com/files '
    + 'https://x.com/someoneelse/status/1 github.com/other/repo linkedin.com/in/ann-lee-1a https://annlee.dev.';
  const got = linksFromText(t).map((l) => `${l.field}:${l.value}`);
  assert.ok(got.includes('github:annlee'));
  assert.ok(got.includes('x:ann_lee'));
  assert.ok(got.includes('linkedin:https://www.linkedin.com/in/ann-lee-1a'));
  assert.ok(got.includes('website:https://annlee.dev'));
  assert.ok(!got.some((g) => /files|someoneelse|other/.test(g)), got.join(','));
});

test('scoreConfidence: low / medium / high / conflict', () => {
  assert.equal(scoreConfidence('h', []).confidence, 'low');
  assert.equal(scoreConfidence('h', [{ source: 'github', field: 'name', value: 'Ann Lee' }]).confidence, 'low');
  const medium = [
    { source: 'github', field: 'name', value: 'Ann Lee' },
    { source: 'github', field: 'company', value: 'E2B' },
  ];
  assert.equal(scoreConfidence('h', medium).confidence, 'medium');
  assert.equal(scoreConfidence('h', [...medium, { source: 'hackernews', field: 'github', value: 'annlee' }]).confidence, 'high');
  const conflict = [...medium, { source: 'monid:x', field: 'name', value: 'Bob Smith' }];
  const c = scoreConfidence('h', conflict);
  assert.equal(c.confidence, 'low');
  assert.match(c.reasons[0], /conflicting names/);
});

// ---- resolveIdentity (free sources) ----
test('HN about links GitHub -> name + company from GitHub -> HIGH, no Monid calls without a key', async () => {
  stub({
    hn: { annl: { id: 'annl', about: 'building sandboxes. https:&#x2F;&#x2F;github.com&#x2F;annlee' } },
    github: { annlee: { login: 'annlee', type: 'User', name: 'Ann Lee', company: '@e2b-dev', blog: '', bio: null } },
  });
  const card = await resolveIdentity({ handle: 'annl', source: 'hackernews' });
  assert.equal(card.name, 'Ann Lee');
  assert.equal(card.company, 'e2b-dev');
  assert.equal(card.confidence, 'high');
  assert.equal(card.links.github, 'https://github.com/annlee');
  assert.equal(monidCalls().length, 0);
  assert.equal(card.costUsd, 0);
  assert.match(formatIdentityCard(card), /confidence HIGH[\s\S]*Outreach: allowed/);
});

test('a Reddit handle is NOT looked up as a same-named GitHub account', async () => {
  stub({
    reddit: { annlee: { data: { subreddit: { public_description: 'just lurking' } } } },
    github: { annlee: { login: 'annlee', type: 'User', name: 'Totally Different Person', company: 'Acme' } },
  });
  const card = await resolveIdentity({ handle: 'u/annlee', source: 'reddit' });
  assert.equal(card.confidence, 'low');
  assert.equal(card.name, undefined);
  assert.ok(!calls.some((c) => c.url.includes('api.github.com')), 'must not query GitHub by the Reddit handle');
  assert.match(formatIdentityCard(card), /Outreach: BLOCKED/);
});

test('Reddit profile that self-links GitHub is followed', async () => {
  stub({
    reddit: { annlee: { data: { subreddit: { public_description: 'code: github.com/ann-codes' } } } },
    github: { 'ann-codes': { login: 'ann-codes', type: 'User', name: 'Ann Lee', company: 'E2B' } },
  });
  const card = await resolveIdentity({ handle: 'annlee', source: 'reddit' });
  assert.equal(card.name, 'Ann Lee');
  assert.equal(card.confidence, 'high'); // reddit (self-link) + github (name, company)
});

test('X handle: same-login GitHub accepted only with a twitter_username backlink', async () => {
  stub({ github: { ann: { login: 'ann', type: 'User', name: 'Ann Lee', company: 'E2B', twitter_username: 'someone_else' } } });
  const noBacklink = await resolveIdentity({ handle: 'ann', source: 'x' });
  assert.equal(noBacklink.confidence, 'low');
  assert.equal(noBacklink.name, undefined);

  stub({ github: { ann: { login: 'ann', type: 'User', name: 'Ann Lee', company: 'E2B', twitter_username: 'Ann' } } });
  const withBacklink = await resolveIdentity({ handle: 'ann', source: 'x' });
  assert.equal(withBacklink.name, 'Ann Lee');
  assert.notEqual(withBacklink.confidence, 'low');
});

test('GitHub organization account becomes company, not a person name', async () => {
  stub({ github: { 'e2b-dev': { login: 'e2b-dev', type: 'Organization', name: 'E2B' } } });
  const card = await resolveIdentity({ handle: 'e2b-dev', source: 'github' });
  assert.equal(card.name, undefined);
  assert.equal(card.company, 'E2B');
  assert.equal(card.confidence, 'low');
});

// ---- Monid free tier ----
const FREE = { provider: 'freeprof', endpoint: '/profile', price: { type: 'PER_CALL', amount: { value: 0, currency: 'USD' } } };
const PAID = { provider: 'paidprof', endpoint: '/profile', price: { type: 'PER_CALL', amount: { value: 0.05, currency: 'USD' } } };
const INSPECT = { input: { body: { properties: { username: { type: 'string' }, query: { type: 'string' } } } } };

test('Monid: runs the $0 endpoint (not the paid one listed first) and accepts only an exact username', async () => {
  process.env.MONID_API_KEY = 'test-key';
  stub({
    monid: (path, body) => {
      if (path === '/discover') return { results: [PAID, FREE] };
      if (path === '/inspect') return INSPECT;
      if (path === '/run') {
        assert.equal(body.provider, 'freeprof');
        return { runId: 'r', status: 'COMPLETED', output: { items: [
          { username: 'annlee2', name: 'Wrong Person' },
          { username: 'AnnLee', name: 'Ann Lee', company: 'E2B' },
        ] } };
      }
    },
  });
  const card = await resolveIdentity({ handle: 'annlee', source: 'youtube' });
  assert.deepEqual(monidCalls(), ['/discover', '/inspect', '/run']);
  assert.equal(card.name, 'Ann Lee');
  assert.equal(card.confidence, 'medium');
  assert.ok(card.evidence.some((e) => e.source === 'monid:freeprof'));
});

test('Monid: with only paid endpoints listed, nothing is run', async () => {
  process.env.MONID_API_KEY = 'test-key';
  stub({ monid: (path) => (path === '/discover' ? { results: [PAID] } : assert.fail(`unexpected ${path}`)) });
  const card = await resolveIdentity({ handle: 'annlee', source: 'tiktok' });
  assert.deepEqual(monidCalls(), ['/discover']);
  assert.equal(card.confidence, 'low');
  assert.ok(card.traces.some((t) => /no \$0 endpoint/.test(t.summary)));
});

// ---- confidence-gated LinkedIn ----
test('enrichLeadOnLinkedIn: low confidence -> skipped, zero Monid calls even with a key', async () => {
  process.env.MONID_API_KEY = 'test-key';
  stub({ monid: (path) => (path === '/discover' ? { results: [] } : assert.fail(`unexpected ${path}`)) });
  const res = await enrichLeadOnLinkedIn(lead('randomhandle', 'tiktok'));
  assert.equal(res.match, 'skipped');
  assert.equal(res.profile.confidence, 'low');
  assert.equal(res.profile.verified, false);
  assert.ok(!monidCalls().includes('/run'), 'no paid run for a bare handle');
  assert.equal(res.trace.costUsd, 0);
});

const LI = { provider: 'li', endpoint: '/people', price: { type: 'PER_CALL', amount: { value: 0.01, currency: 'USD' } } };

function waterfallMonid(liRows) {
  return (path, body) => {
    if (path === '/discover') return /linkedin/.test(body.query) ? { results: [LI] } : { results: [FREE] };
    if (path === '/inspect') return INSPECT;
    if (path === '/run' && body.provider === 'freeprof') {
      return { runId: 'f', status: 'COMPLETED', output: { items: [{ username: 'annlee', name: 'Ann Lee', company: 'E2B' }] } };
    }
    if (path === '/run' && body.provider === 'li') return { runId: 'p', status: 'COMPLETED', output: { items: liRows } };
  };
}

test('runEnrichmentWaterfall: free Monid endpoint runs BEFORE the paid LinkedIn search, and the match is name-verified', async () => {
  process.env.MONID_API_KEY = 'test-key';
  stub({
    monid: waterfallMonid([
      { fullName: 'Bob Smith', company: 'E2B', profileUrl: 'https://linkedin.com/in/bob' },
      { fullName: 'Ann Lee', headline: 'Founder at E2B', profileUrl: 'https://linkedin.com/in/ann-lee' },
    ]),
  });
  const res = await runEnrichmentWaterfall(lead('annlee', 'youtube'));
  const runs = calls.filter((c) => c.url.endsWith('/v1/run')).map((c) => c.body.provider);
  assert.deepEqual(runs, ['freeprof', 'li']);
  const liRun = calls.find((c) => c.url.endsWith('/v1/run') && c.body.provider === 'li');
  assert.match(JSON.stringify(liRun.body.input), /Ann Lee E2B/, 'paid search uses the resolved name + company, not the handle');
  assert.equal(res.match, 'matched');
  assert.equal(res.profile.name, 'Ann Lee');
  assert.equal(res.profile.profileUrl, 'https://linkedin.com/in/ann-lee');
  assert.equal(res.profile.verified, true);
  assert.equal(res.profile.confidence, 'medium');
});

test('runEnrichmentWaterfall: paid results with no name match are not attached as a match', async () => {
  process.env.MONID_API_KEY = 'test-key';
  stub({ monid: waterfallMonid([{ fullName: 'Ann Lee', company: 'Modal' }, { fullName: 'Bob Smith', company: 'E2B' }]) });
  const res = await runEnrichmentWaterfall(lead('annlee', 'youtube'));
  assert.equal(res.match, 'unverified');
  assert.equal(res.profile.verified, false);
  assert.match(res.profile.profileUrl, /linkedin\.com\/search/);
  assert.equal(res.traces.at(-1).costUsd, 0.01, 'the paid call is still billed and reported');
});

test('self-published LinkedIn link is used without any paid search', async () => {
  process.env.MONID_API_KEY = 'test-key';
  stub({
    github: { annlee: { login: 'annlee', type: 'User', name: 'Ann Lee', company: 'E2B', bio: 'linkedin.com/in/ann-lee-1a' } },
    monid: (path) => assert.fail(`unexpected Monid ${path}`),
  });
  const res = await runEnrichmentWaterfall(lead('annlee', 'github'));
  assert.equal(res.match, 'self-linked');
  assert.equal(res.profile.profileUrl, 'https://www.linkedin.com/in/ann-lee-1a');
  assert.equal(monidCalls().length, 0);
});
