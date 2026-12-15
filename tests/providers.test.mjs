// Provider registry tests: ordering ($0 first), enable/disable, budgeted fallback, built-in adapters,
// and the `providers` command. No network (fetch is stubbed); runs in a temp dir like agent.test.mjs.
import test, { before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = process.cwd();
const realFetch = globalThis.fetch;
const noNetwork = async (url) => {
  throw new Error(`unexpected network call in test: ${url}`);
};
let tmp, P, handleImessageTurn;

before(async () => {
  for (const k of ['MONID_API_KEY', 'KEIKI_API_KEY', 'GEMINI_API_KEY', 'VERCEL', 'FINDPEOPLE_API_URL', 'FINDPEOPLE_API_KEY', 'FINDPEOPLE_MOCK_FILE']) {
    delete process.env[k];
  }
  globalThis.fetch = noNetwork;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'steroidgtm-prov-'));
  fs.copyFileSync(path.join(REPO, 'radar.config.json'), path.join(tmp, 'radar.config.json'));
  process.chdir(tmp);
  P = await import(path.join(REPO, 'src/lib/providers.ts'));
  ({ handleImessageTurn } = await import(path.join(REPO, 'src/lib/agent.ts')));
});

afterEach(() => {
  globalThis.fetch = noNetwork;
  delete process.env.FINDPEOPLE_MOCK_FILE;
  delete process.env.MONID_API_KEY;
});

after(() => {
  globalThis.fetch = realFetch;
  process.chdir(REPO);
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

// A fake provider that records calls into `log`.
function fake(log, id, costUsd, { hit = null, signals = null, throws = false, enabled = true, available } = {}) {
  return {
    id, name: id, costUsd, enabled, capabilities: ['signal', 'identity'],
    ...(available ? { available } : {}),
    lookupIdentity: async () => {
      log.push(id);
      if (throws) throw new Error(`${id} down`);
      return hit;
    },
    searchSignals: async () => {
      log.push(id);
      if (throws) throw new Error(`${id} down`);
      return signals ?? [];
    },
  };
}
const Q = { handle: 'ann', source: 'github' };

test('list(): $0 providers come first regardless of registration order; ties keep registration order', () => {
  const log = [];
  const r = new P.ProviderRegistry()
    .register(fake(log, 'paid-big', 0.1))
    .register(fake(log, 'free-a', 0))
    .register(fake(log, 'paid-small', 0.01))
    .register(fake(log, 'free-b', 0));
  assert.deepEqual(r.list().map((p) => p.id), ['free-a', 'free-b', 'paid-small', 'paid-big']);
});

test('register() rejects duplicate ids, bad ids and negative cost', () => {
  const r = new P.ProviderRegistry().register(fake([], 'a', 0));
  assert.throws(() => r.register(fake([], 'a', 0)), /already registered/);
  assert.throws(() => r.register(fake([], 'Bad Id', 0)), /invalid provider id/);
  assert.throws(() => r.register(fake([], 'neg', -1)), /costUsd/);
});

test('free hit stops the run: the paid provider is never called', async () => {
  const log = [];
  const r = new P.ProviderRegistry()
    .register(fake(log, 'paid', 0.05, { hit: { name: 'Paid Person', links: {} } }))
    .register(fake(log, 'free', 0, { hit: { name: 'Ann Lee', links: {} } }));
  const res = await r.lookupIdentity(Q, 1);
  assert.deepEqual(log, ['free']);
  assert.equal(res.results[0].providerId, 'free');
  assert.equal(res.spentUsd, 0);
});

test('free miss: paid fallback is skipped with the default $0 budget, and runs when budget allows', async () => {
  const log = [];
  const r = new P.ProviderRegistry()
    .register(fake(log, 'paid', 0.05, { hit: { name: 'Ann Lee', links: {} } }))
    .register(fake(log, 'free-miss', 0))
    .register(fake(log, 'free-error', 0, { throws: true }));

  const noBudget = await r.lookupIdentity(Q);
  assert.deepEqual(log, ['free-miss', 'free-error']);
  assert.equal(noBudget.results.length, 0);
  assert.deepEqual(noBudget.attempts.map((a) => `${a.providerId}:${a.status}`), ['free-miss:miss', 'free-error:error', 'paid:skipped']);
  assert.match(noBudget.attempts[2].detail, /exceeds remaining budget/);

  log.length = 0;
  const withBudget = await r.lookupIdentity(Q, 0.05);
  assert.deepEqual(log, ['free-miss', 'free-error', 'paid']);
  assert.equal(withBudget.results[0].providerId, 'paid');
  assert.equal(withBudget.spentUsd, 0.05);
});

test('budget is shared: two paid providers cannot exceed maxUsd together', async () => {
  const log = [];
  const r = new P.ProviderRegistry()
    .register(fake(log, 'p1', 0.03, { signals: [{ source: 'x', author: 'a', title: 't', snippet: '', url: 'u1' }] }))
    .register(fake(log, 'p2', 0.03, { signals: [{ source: 'x', author: 'b', title: 't', snippet: '', url: 'u2' }] }));
  const res = await r.searchSignals(['k'], 0.05);
  assert.deepEqual(log, ['p1']);
  assert.equal(res.attempts[1].status, 'skipped');
  assert.equal(res.spentUsd, 0.03);
});

test('setEnabled / applyConfig / unavailable providers are skipped and reported', async () => {
  const log = [];
  const r = new P.ProviderRegistry()
    .register(fake(log, 'a', 0, { signals: [{ source: 'a', author: 'x', title: 't', snippet: '', url: 'ua' }] }))
    .register(fake(log, 'b', 0, { signals: [{ source: 'b', author: 'y', title: 't', snippet: '', url: 'ub' }] }))
    .register(fake(log, 'c', 0, { available: () => false }));
  assert.equal(r.setEnabled('a', false), true);
  assert.equal(r.setEnabled('nope', false), false);
  assert.deepEqual(r.disabledIds(), ['a']);

  const res = await r.searchSignals(['k']);
  assert.deepEqual(log, ['b']);
  assert.deepEqual(res.attempts.map((x) => `${x.providerId}:${x.status}:${x.detail ?? ''}`), ['a:skipped:disabled', 'b:hit:', 'c:skipped:unavailable']);

  r.applyConfig({ disabledProviders: ['b'] });
  assert.equal(r.get('a').enabled, true);
  assert.equal(r.get('b').enabled, false);
});

test('signal mode "all" collects from every free provider', async () => {
  const log = [];
  const s = (u) => [{ source: 's', author: 'a', title: 't', snippet: '', url: u }];
  const r = new P.ProviderRegistry().register(fake(log, 'a', 0, { signals: s('1') })).register(fake(log, 'b', 0, { signals: s('2') }));
  const res = await r.searchSignals(['k']);
  assert.deepEqual(res.results.map((x) => x.providerId), ['a', 'b']);
});

// ---- built-ins ----
test('default registry: the 5 built-ins, all $0; monid-free and findpeople-free unavailable without config', () => {
  const r = P.createDefaultRegistry();
  assert.deepEqual(r.list().map((p) => p.id), P.BUILTIN_PROVIDER_IDS);
  assert.ok(r.list().every((p) => p.costUsd === 0));
  assert.equal(r.get('monid-free').available(), false);
  assert.equal(r.get('findpeople-free').available(), false);
  assert.equal(P.createDefaultRegistry({ disabledProviders: ['reddit-json'] }).get('reddit-json').enabled, false);
});

test('built-in identity adapters only answer for their own platform (no cross-site handle guessing)', async () => {
  // fetch would throw if any adapter tried GitHub/HN/Reddit for a TikTok handle.
  const res = await P.createDefaultRegistry().lookupIdentity({ handle: 'ann', source: 'tiktok' });
  assert.equal(res.results.length, 0);
  assert.deepEqual(res.attempts.map((a) => `${a.providerId}:${a.status}`), [
    'github-public:miss', 'hn-algolia:miss', 'reddit-json:miss', 'monid-free:skipped', 'findpeople-free:skipped',
  ]);
});

test('github-public identity maps name, company and self-published links', async () => {
  globalThis.fetch = async (url) => {
    assert.match(String(url), /api\.github\.com\/users\/annlee$/);
    const body = { login: 'annlee', type: 'User', name: 'Ann Lee', company: '@e2b-dev', blog: 'annlee.dev', bio: 'linkedin.com/in/ann-lee', twitter_username: 'ann_x' };
    return { ok: true, status: 200, json: async () => body };
  };
  const res = await P.createDefaultRegistry().lookupIdentity({ handle: 'annlee', source: 'github' });
  const hit = res.results[0].value;
  assert.equal(res.results[0].providerId, 'github-public');
  assert.equal(hit.name, 'Ann Lee');
  assert.equal(hit.company, 'e2b-dev');
  assert.equal(hit.links.x, 'https://x.com/ann_x');
  assert.equal(hit.links.website, 'https://annlee.dev');
  assert.equal(hit.links.linkedin, 'https://www.linkedin.com/in/ann-lee');
});

test('reddit-json signals map author/title/permalink and drop deleted authors', async () => {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('reddit.com/search.json')) {
      return { ok: true, status: 200, json: async () => ({ data: { children: [
        { data: { author: 'dev1', title: 'Need an E2B alternative', selftext: 'cold starts', permalink: '/r/LocalLLaMA/comments/1/x/' } },
        { data: { author: '[deleted]', title: 'gone', permalink: '/r/x/2' } },
      ] } }) };
    }
    throw new Error(`unexpected ${u}`); // HN/GitHub scanners swallow errors and return []
  };
  const r = P.createDefaultRegistry();
  r.setEnabled('github-public', false);
  r.setEnabled('hn-algolia', false);
  const res = await r.searchSignals(['e2b alternative']);
  assert.deepEqual(res.results[0].value, [
    { source: 'reddit', author: 'u/dev1', title: 'Need an E2B alternative', snippet: 'cold starts', url: 'https://www.reddit.com/r/LocalLLaMA/comments/1/x/' },
  ]);
});

test('findpeople-free: offline fixture file only, never invented data', async () => {
  const fixture = path.join(tmp, 'findpeople.json');
  fs.writeFileSync(fixture, JSON.stringify({ 'x:ann': { name: 'Ann Lee', company: 'E2B', links: { x: 'https://x.com/ann' } } }));
  process.env.FINDPEOPLE_MOCK_FILE = fixture;
  const r = P.createDefaultRegistry();
  const hit = await r.lookupIdentity({ handle: '@ann', source: 'x' });
  assert.equal(hit.results[0].providerId, 'findpeople-free');
  assert.deepEqual(hit.results[0].value, { name: 'Ann Lee', company: 'E2B', links: { x: 'https://x.com/ann' } });

  const miss = await r.lookupIdentity({ handle: 'nobody', source: 'x' });
  assert.equal(miss.results.length, 0);
});

// ---- registry wired into scan / who ----
function recordingFetch(urls, respond = () => null) {
  return async (url) => {
    const u = String(url);
    urls.push(u);
    const body = respond(u);
    return body === null
      ? { ok: false, status: 404, json: async () => ({}), text: async () => '' }
      : { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
}

test('scan uses the registry: a disabled provider is never called and is reported as skipped', async () => {
  const urls = [];
  globalThis.fetch = recordingFetch(urls);
  await handleImessageTurn('providers disable reddit-json');
  try {
    const out = await handleImessageTurn('scan e2b alternative');
    assert.ok(!urls.some((u) => u.includes('reddit.com')), urls.join('\n'));
    assert.ok(urls.some((u) => u.includes('hn.algolia.com')) && urls.some((u) => u.includes('api.github.com')));
    assert.match(out, /Providers \(\$0 first\):.*skipped .*reddit-json \(disabled\)/);
    assert.match(out, /monid-free \(unavailable \(set MONID_API_KEY\)\)/);
  } finally {
    await handleImessageTurn('providers enable reddit-json');
  }
  urls.length = 0;
  await handleImessageTurn('scan e2b alternative');
  assert.ok(urls.some((u) => u.includes('reddit.com/search.json')), 're-enabled provider runs again');
});

test('who with github-public disabled makes no GitHub call', async () => {
  const urls = [];
  globalThis.fetch = recordingFetch(urls, (u) => (u.includes('api.github.com') ? { login: 'annlee', type: 'User', name: 'Ann Lee', company: 'E2B' } : null));
  await handleImessageTurn('providers disable github-public');
  try {
    const out = await handleImessageTurn('who gh:annlee');
    assert.ok(!urls.some((u) => u.includes('api.github.com')), urls.join('\n'));
    assert.match(out, /confidence LOW/);
  } finally {
    await handleImessageTurn('providers enable github-public');
  }
  const on = await handleImessageTurn('who gh:annlee');
  assert.match(on, /Name: Ann Lee/);
});

test('who runs extra $0 providers (findpeople-free) when built-ins find no name', async () => {
  const fixture = path.join(tmp, 'fp.json');
  fs.writeFileSync(fixture, JSON.stringify({ 'x:ann': { name: 'Ann Lee', company: 'E2B' } }));
  process.env.FINDPEOPLE_MOCK_FILE = fixture;
  globalThis.fetch = recordingFetch([]); // GitHub backlink check + YC: 404
  const out = await handleImessageTurn('who x:ann');
  assert.match(out, /\[provider:findpeople-free\] name = Ann Lee/);
  assert.match(out, /confidence MEDIUM/);
});

// ---- agent command ----
test('providers command lists, toggles, persists, and rejects unknown ids', async () => {
  const list = await handleImessageTurn('providers');
  assert.match(list, /\$0 first/);
  for (const id of ['github-public', 'hn-algolia', 'reddit-json', 'monid-free', 'findpeople-free']) assert.ok(list.includes(id), id);

  assert.match(await handleImessageTurn('providers disable reddit-json'), /Disabled reddit-json[\s\S]*reddit-json \(\$0\) \[off\]/);
  const cfg = JSON.parse(fs.readFileSync(path.join(tmp, 'radar.config.json'), 'utf8'));
  assert.deepEqual(cfg.disabledProviders, ['reddit-json']);

  assert.match(await handleImessageTurn('providers enable reddit-json'), /Enabled reddit-json/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'radar.config.json'), 'utf8')).disabledProviders, []);

  assert.match(await handleImessageTurn('providers disable nope'), /Unknown provider "nope"/);
  assert.match(await handleImessageTurn('providers frob'), /Usage: providers/);
});
