// Upstash persistence + /api/cron tests. fetch is stubbed: an in-memory fake of Upstash's REST
// command API, and 404 for everything else (so scans use the labelled offline demo).
// Runs in a temp dir (store paths resolve from cwd at import), like agent.test.mjs.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = process.cwd();
const realFetch = globalThis.fetch;
const ENV_KEYS = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'STEROIDGTM_REDIS_KEY', 'CRON_SECRET', 'MONID_API_KEY', 'KEIKI_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'VERCEL', 'FINDPEOPLE_API_URL', 'FINDPEOPLE_MOCK_FILE'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let tmp, store, cron, statePath;

// ---- fake Upstash ----
let redis, calls, upstashFails;
function installFetch() {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://redis.test')) {
      const command = JSON.parse(init.body);
      calls.push({ url: u, auth: init.headers?.Authorization, command, method: init.method });
      if (upstashFails) return { ok: false, status: 401, json: async () => ({ error: 'WRONGPASS invalid password' }) };
      if (init.headers?.Authorization !== 'Bearer tok') return { ok: false, status: 401, json: async () => ({ error: 'bad token' }) };
      const [cmd, key, value] = command;
      if (cmd === 'GET') return { ok: true, status: 200, json: async () => ({ result: redis.has(key) ? redis.get(key) : null }) };
      if (cmd === 'SET') {
        redis.set(key, value);
        return { ok: true, status: 200, json: async () => ({ result: 'OK' }) };
      }
      return { ok: false, status: 400, json: async () => ({ error: `unknown command ${cmd}` }) };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };
}

const useUpstash = (url = 'https://redis.test') => {
  process.env.UPSTASH_REDIS_REST_URL = url;
  process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
};
const redisCalls = () => calls.filter((c) => c.url.startsWith('https://redis.test'));

before(async () => {
  for (const k of ENV_KEYS) delete process.env[k];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'steroidgtm-cron-'));
  fs.copyFileSync(path.join(REPO, 'radar.config.json'), path.join(tmp, 'radar.config.json'));
  process.chdir(tmp);
  statePath = path.join(tmp, 'data', 'state.json');
  installFetch();
  store = await import(path.join(REPO, 'src/lib/store.ts'));
  cron = await import(path.join(REPO, 'src/app/api/cron/route.ts'));
});

beforeEach(() => {
  for (const k of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'STEROIDGTM_REDIS_KEY', 'CRON_SECRET']) delete process.env[k];
  redis = new Map();
  upstashFails = false;
  installFetch();
  fs.rmSync(path.join(tmp, 'data'), { recursive: true, force: true });
});

after(() => {
  globalThis.fetch = realFetch;
  process.chdir(REPO);
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

const lead = (i) => ({
  id: `l${i}`, index: i, source: 'hackernews', author: `u${i}`, title: `t${i}`, snippet: '', url: `https://x/${i}`,
  intentScore: 5, intentReason: '', draftReply: '', draftLinkedInDm: '', status: 'new', createdAt: '2026-12-15T00:00:00Z',
});
const readLocal = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));

// ======================= store =======================
test('without Upstash env: async functions use the local file and never call Redis', async () => {
  const s = store.loadState();
  s.leads = [lead(1)];
  await store.saveStateAsync(s);
  assert.equal(readLocal().leads.length, 1);
  assert.equal((await store.loadStateAsync()).leads[0].id, 'l1');
  assert.equal(redisCalls().length, 0);
  assert.equal(store.getUpstashConfig(), null);
});

test('saveStateAsync writes JSON to Upstash with the bearer token, and keeps the local file in sync', async () => {
  useUpstash();
  const s = store.loadState();
  s.leads = [lead(1), lead(2)];
  await store.saveStateAsync(s);

  const [set] = redisCalls();
  assert.equal(set.method, 'POST');
  assert.equal(set.auth, 'Bearer tok');
  assert.equal(set.command[0], 'SET');
  assert.equal(set.command[1], 'steroidgtm:state');
  assert.equal(JSON.parse(redis.get('steroidgtm:state')).leads.length, 2);
  assert.equal(readLocal().leads.length, 2);
});

test('loadStateAsync prefers Redis over a stale local file, including the stored config', async () => {
  useUpstash();
  const local = store.loadState();
  local.leads = [lead(9)];
  store.saveState(local);
  redis.set('steroidgtm:state', JSON.stringify({ ...local, config: { ...local.config, productName: 'FromRedis' }, leads: [lead(1), lead(2), lead(3)] }));

  const s = await store.loadStateAsync();
  assert.deepEqual(s.leads.map((l) => l.id), ['l1', 'l2', 'l3']);
  assert.equal(s.config.productName, 'FromRedis');
  assert.deepEqual(s.traces, []);
  assert.deepEqual(redisCalls()[0].command, ['GET', 'steroidgtm:state']);
});

test('empty Redis key falls back to local state (first run seeds from disk)', async () => {
  useUpstash();
  const local = store.loadState();
  local.leads = [lead(7)];
  store.saveState(local);
  assert.equal((await store.loadStateAsync()).leads[0].id, 'l7');
});

test('custom key, trailing-slash URL, and Upstash errors are surfaced (not swallowed)', async () => {
  useUpstash('https://redis.test/');
  process.env.STEROIDGTM_REDIS_KEY = 'tenant-a:state';
  await store.saveStateAsync(store.loadState());
  assert.equal(redisCalls()[0].url, 'https://redis.test');
  assert.ok(redis.has('tenant-a:state'));

  upstashFails = true;
  await assert.rejects(store.loadStateAsync(), /Upstash GET failed \(401\): WRONGPASS/);
  await assert.rejects(store.saveStateAsync(store.loadState()), /Upstash SET failed \(401\)/);

  upstashFails = false;
  redis.set('tenant-a:state', JSON.stringify({ hello: 'world' }));
  await assert.rejects(store.loadStateAsync(), /does not hold a SteroidGTM state/);
});

test('withPersistentState pulls Redis into the local files, runs, and pushes the result back', async () => {
  useUpstash();
  const base = store.loadState();
  redis.set('steroidgtm:state', JSON.stringify({ ...base, config: { ...base.config, productName: 'Remote' }, leads: [lead(1)] }));

  const { result, state } = await store.withPersistentState(async () => {
    const s = store.loadState(); // sync code sees the Redis state
    assert.equal(s.leads[0].id, 'l1');
    assert.equal(s.config.productName, 'Remote');
    s.leads.push(lead(2));
    store.saveState(s);
    return 'done';
  });
  assert.equal(result, 'done');
  assert.equal(state.leads.length, 2);
  assert.deepEqual(JSON.parse(redis.get('steroidgtm:state')).leads.map((l) => l.id), ['l1', 'l2']);
});

// ======================= /api/cron =======================
const req = (method, auth) => new Request('http://localhost/api/cron', { method, headers: auth ? { authorization: auth } : {} });

test('/api/cron returns 401 for a missing, wrong, or malformed secret and does not scan', async () => {
  process.env.CRON_SECRET = 's3cret';
  for (const auth of [undefined, 'Bearer nope', 'Bearer s3cret-but-longer', 's3cret', 'Basic s3cret']) {
    const res = await cron.GET(req('GET', auth));
    assert.equal(res.status, 401, String(auth));
    assert.deepEqual(await res.json(), { ok: false, error: 'unauthorized' });
  }
  assert.equal(calls.length, 0, 'no provider or Redis call before auth passes');
  assert.equal(fs.existsSync(statePath), false);
});

test('/api/cron with the right secret scans, persists to Upstash, and reports', async () => {
  process.env.CRON_SECRET = 's3cret';
  useUpstash();
  for (const method of ['GET', 'POST']) {
    const res = await cron[method](req(method, 'Bearer s3cret'));
    assert.equal(res.status, 200, method);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(body.leadCount > 0, 'offline scan yields labelled sample leads');
    assert.ok(!Number.isNaN(Date.parse(body.scannedAt)));
    assert.match(body.summary, /Radar Scan · sources: .* \| Providers \(\$0 first\):/);

    const saved = JSON.parse(redis.get('steroidgtm:state'));
    assert.equal(saved.leads.length, body.leadCount);
    assert.equal(saved.lastScanAt, body.scannedAt);
  }
  const cmds = redisCalls().map((c) => c.command[0]);
  assert.deepEqual(cmds, ['GET', 'SET', 'GET', 'SET'], 'pull before, push after, each run');
});

test('/api/cron without CRON_SECRET set is open (local dev) and works without Upstash', async () => {
  const res = await cron.POST(req('POST'));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(readLocal().leads.length, body.leadCount);
  assert.equal(redisCalls().length, 0);
});

test('/api/cron returns 500 with the error when Upstash fails', async () => {
  process.env.CRON_SECRET = 's3cret';
  useUpstash();
  upstashFails = true;
  const res = await cron.GET(req('GET', 'Bearer s3cret'));
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /Upstash GET failed/);
});
