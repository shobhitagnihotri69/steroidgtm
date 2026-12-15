// Email-gated access + BoxLite preset tests.
// Runs in a temp dir (store paths resolve from cwd at import), like cron_upstash.test.mjs.
// Upstash is unset, so state lives in <tmp>/data/state.json. fetch is stubbed for the sandbox-radar URL test.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = process.cwd();
const realFetch = globalThis.fetch;
const ENV_KEYS = [
  'ADMIN_SECRET',
  'ACCESS_TOKEN_SECRET',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'STEROIDGTM_REDIS_KEY',
  'BOXLITE_PAID_MONID_BUDGET_USD',
  'SANDBOX_RADAR_URL',
  'NODE_ENV',
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const ADMIN = 'admin-secret-for-tests';
let tmp, gate, route, store, preset, qualify;

before(async () => {
  for (const k of ENV_KEYS) delete process.env[k];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'steroidgtm-access-'));
  fs.copyFileSync(path.join(REPO, 'radar.config.json'), path.join(tmp, 'radar.config.json'));
  process.chdir(tmp);
  gate = await import(path.join(REPO, 'src/lib/accessGate.ts'));
  store = await import(path.join(REPO, 'src/lib/store.ts'));
  route = await import(path.join(REPO, 'src/app/api/access/route.ts'));
  preset = await import(path.join(REPO, 'src/lib/boxlitePreset.ts'));
  qualify = await import(path.join(REPO, 'src/lib/qualify.ts'));
});

beforeEach(() => {
  process.env.ADMIN_SECRET = ADMIN;
  delete process.env.ACCESS_TOKEN_SECRET;
  delete process.env.SANDBOX_RADAR_URL;
  globalThis.fetch = realFetch;
  fs.rmSync(path.join(tmp, 'data'), { recursive: true, force: true });
});

after(() => {
  globalThis.fetch = realFetch;
  process.chdir(REPO);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const freshState = () => ({ config: {}, leads: [], traces: [] });

// ---------------------------------------------------------------------------
// accessGate unit tests
// ---------------------------------------------------------------------------

test('normalizeEmail trims, lowercases and rejects junk', () => {
  assert.equal(gate.normalizeEmail('  Founder@BoxLite.dev '), 'founder@boxlite.dev');
  for (const bad of ['', 'nope', 'a@b', '@x.com', 'a b@x.com', 42, null, undefined, `${'a'.repeat(250)}@x.com`]) {
    assert.equal(gate.normalizeEmail(bad), null, `should reject ${String(bad).slice(0, 20)}`);
  }
});

test('requestAccess: pending, approved stays approved, revoked goes back to pending', () => {
  const s = freshState();
  const t0 = new Date('2026-01-01T00:00:00Z');
  assert.equal(gate.requestAccess(s, 'A@x.com', t0).status, 'pending');
  assert.equal(s.accessRequests['a@x.com'].requestedAt, t0.toISOString());

  gate.setAccessStatus(s, 'a@x.com', 'approved');
  assert.equal(gate.requestAccess(s, 'a@x.com').status, 'approved');

  gate.setAccessStatus(s, 'a@x.com', 'revoked');
  const again = gate.requestAccess(s, 'a@x.com');
  assert.equal(again.status, 'pending');
  assert.equal(again.requestedAt, t0.toISOString(), 'keeps the original request time');

  assert.throws(() => gate.requestAccess(s, 'not-an-email'), (e) => e instanceof gate.AccessError && e.code === 'invalid_email');
});

test('requestAccess caps new pending requests', () => {
  const s = freshState();
  for (let i = 0; i < gate.MAX_PENDING_REQUESTS; i++) gate.requestAccess(s, `u${i}@x.com`);
  assert.throws(() => gate.requestAccess(s, 'one-more@x.com'), (e) => e.code === 'too_many_pending');
  // Re-requesting an existing email is still fine.
  assert.equal(gate.requestAccess(s, 'u0@x.com').status, 'pending');
});

test('setAccessStatus can pre-approve, and listAccessRequests sorts pending first', () => {
  const s = freshState();
  gate.setAccessStatus(s, 'pre@x.com', 'approved');
  gate.requestAccess(s, 'wait@x.com');
  gate.setAccessStatus(s, 'gone@x.com', 'revoked');
  assert.deepEqual(gate.listAccessRequests(s).map((r) => r.status), ['pending', 'approved', 'revoked']);
});

test('signAccessToken / verifyAccessToken: valid, tampered, wrong secret, expired, malformed', () => {
  const now = new Date('2026-06-01T00:00:00Z');
  const tok = gate.signAccessToken('Me@X.com', 's1', { ttlSeconds: 60, now });
  assert.equal(gate.verifyAccessToken(tok, 's1', now)?.email, 'me@x.com');

  assert.equal(gate.verifyAccessToken(tok, 's2', now), null, 'wrong secret');
  assert.equal(gate.verifyAccessToken(tok, 's1', new Date(now.getTime() + 61_000)), null, 'expired');

  const [payload, sig] = tok.split('.');
  const forged = Buffer.from(JSON.stringify({ e: 'admin@x.com', exp: 9999999999 })).toString('base64url');
  assert.equal(gate.verifyAccessToken(`${forged}.${sig}`, 's1', now), null, 'payload swapped');
  assert.equal(gate.verifyAccessToken(`${payload}.${sig.slice(0, -2)}AA`, 's1', now), null, 'sig tampered');

  for (const bad of ['', 'abc', 'a.b.c', '.', null, 123]) assert.equal(gate.verifyAccessToken(bad, 's1', now), null);
  assert.equal(gate.verifyAccessToken(tok, '', now), null, 'empty secret never verifies');
  assert.throws(() => gate.signAccessToken('me@x.com', ''));
});

test('bearerMatches is false when the secret is unset', () => {
  const req = new Request('http://localhost/api/access', { headers: { Authorization: 'Bearer ' } });
  assert.equal(gate.bearerMatches(req, undefined), false);
  assert.equal(gate.bearerMatches(req, ''), false);
  const ok = new Request('http://localhost/api/access', { headers: { Authorization: `Bearer ${ADMIN}` } });
  assert.equal(gate.bearerMatches(ok, ADMIN), true);
  assert.equal(gate.bearerMatches(ok, ADMIN + 'x'), false);
});

// ---------------------------------------------------------------------------
// /api/access route flow
// ---------------------------------------------------------------------------

const URL_ = 'http://localhost/api/access';
const post = (body, headers = {}) =>
  route.POST(new Request(URL_, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }));
const get = (headers = {}) => route.GET(new Request(URL_, { headers }));
const admin = { Authorization: `Bearer ${ADMIN}` };
const cookiePair = (res) => (res.headers.get('set-cookie') ?? '').split(';')[0];

test('route: request -> pending -> login 403 -> approve 401 vs 200 -> login cookie -> revoke', async () => {
  const email = 'Founder@Example.com';

  // 1. request access: stored as pending, generic reply
  let res = await post({ action: 'request', email });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
  assert.equal(store.loadState().accessRequests['founder@example.com'].status, 'pending');

  // 2. pending can't log in
  res = await post({ action: 'login', email });
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('set-cookie'), null);

  // 3. approve without / with a wrong bearer -> 401, state unchanged
  for (const headers of [{}, { Authorization: 'Bearer wrong' }, { Authorization: ADMIN }]) {
    res = await post({ action: 'approve', email }, headers);
    assert.equal(res.status, 401);
  }
  assert.equal(store.loadState().accessRequests['founder@example.com'].status, 'pending');

  // 4. approve with the admin bearer -> 200
  res = await post({ action: 'approve', email }, admin);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).request.status, 'approved');

  // 5. login sets an HttpOnly cookie
  res = await post({ action: 'login', email });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).authenticated, true);
  const setCookie = res.headers.get('set-cookie');
  assert.match(setCookie, /^steroidgtm_access=[^;]+;/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Path=\//);
  assert.doesNotMatch(setCookie, /Secure/, 'http://localhost outside production is not Secure');
  const cookie = cookiePair(res);

  // 6. GET with the cookie is authenticated; without it is not
  let body = await (await get({ Cookie: cookie })).json();
  assert.deepEqual(body, { authenticated: true, email: 'founder@example.com', status: 'approved' });
  body = await (await get()).json();
  assert.equal(body.authenticated, false);
  assert.equal(body.requests, undefined, 'non-admin never sees the request list');

  // 7. admin GET lists requests
  body = await (await get(admin)).json();
  assert.equal(body.requests.length, 1);
  assert.equal(body.requests[0].email, 'founder@example.com');

  // 8. revoke: the same unexpired cookie stops working immediately
  res = await post({ action: 'revoke', email }, admin);
  assert.equal(res.status, 200);
  body = await (await get({ Cookie: cookie })).json();
  assert.equal(body.authenticated, false);
  assert.equal(body.status, 'revoked');
  assert.equal((await post({ action: 'login', email })).status, 403);
});

test('route: a forged cookie is not authenticated', async () => {
  await post({ action: 'approve', email: 'real@x.com' }, admin);
  const forged = gate.signAccessToken('real@x.com', 'attacker-secret');
  const body = await (await get({ Cookie: `${gate.ACCESS_COOKIE}=${forged}` })).json();
  assert.equal(body.authenticated, false);
});

test('route: request does not reveal whether an email is approved', async () => {
  await post({ action: 'approve', email: 'vip@x.com' }, admin);
  const a = await (await post({ action: 'request', email: 'vip@x.com' })).json();
  const b = await (await post({ action: 'request', email: 'nobody@x.com' })).json();
  assert.deepEqual(a, b);
  assert.equal(store.loadState().accessRequests['vip@x.com'].status, 'approved', 'request did not downgrade approval');
});

test('route: approve is 401 when ADMIN_SECRET is unset (never fails open)', async () => {
  delete process.env.ADMIN_SECRET;
  const res = await post({ action: 'approve', email: 'x@x.com' }, { Authorization: 'Bearer ' });
  assert.equal(res.status, 401);
  assert.equal((await post({ action: 'approve', email: 'x@x.com' }, { Authorization: 'Bearer undefined' })).status, 401);
});

test('route: login is 500 when no token secret is configured', async () => {
  await post({ action: 'approve', email: 'ok@x.com' }, admin);
  delete process.env.ADMIN_SECRET;
  const res = await post({ action: 'login', email: 'ok@x.com' });
  assert.equal(res.status, 500);
  assert.equal(res.headers.get('set-cookie'), null);
});

test('route: ACCESS_TOKEN_SECRET signs cookies when set', async () => {
  process.env.ACCESS_TOKEN_SECRET = 'separate-token-secret';
  await post({ action: 'approve', email: 'sep@x.com' }, admin);
  const res = await post({ action: 'login', email: 'sep@x.com' });
  const token = decodeURIComponent(cookiePair(res).split('=')[1]);
  assert.equal(gate.verifyAccessToken(token, 'separate-token-secret')?.email, 'sep@x.com');
  assert.equal(gate.verifyAccessToken(token, ADMIN), null);
});

test('route: bad input -> 400, oversized body -> 413', async () => {
  assert.equal((await post({ action: 'dance', email: 'a@x.com' })).status, 400);
  assert.equal((await post({ action: 'request', email: 'nope' })).status, 400);
  assert.equal((await post({ action: 'request' })).status, 400);
  const badJson = await route.POST(new Request(URL_, { method: 'POST', body: '{not json' }));
  assert.equal(badJson.status, 400);
  const big = await route.POST(new Request(URL_, { method: 'POST', body: JSON.stringify({ action: 'request', email: 'a@x.com', pad: 'x'.repeat(5000) }) }));
  assert.equal(big.status, 413);
});

// ---------------------------------------------------------------------------
// BoxLite preset
// ---------------------------------------------------------------------------

test('BoxLite preset: competitors, ICP, and safe $0 default budget', () => {
  assert.deepEqual(preset.BOXLITE_PRESET.competitors, ['E2B', 'InsForge', 'Modal', 'Daytona', 'microsandbox', 'Fly']);
  assert.match(preset.BOXLITE_PRESET.icp, /sandbox/i);
  assert.equal(preset.boxlitePreset({}).paidMonidBudgetUsd, 0);
  assert.equal(preset.boxlitePreset({ BOXLITE_PAID_MONID_BUDGET_USD: '2.5' }).paidMonidBudgetUsd, 2.5);
  for (const bad of ['', 'abc', '-3', 'Infinity', 'NaN']) {
    assert.equal(preset.parseBudgetUsd(bad), 0, `"${bad}" -> 0`);
  }
});

test('BoxLite preset: paid Monid budget only for an authenticated session', () => {
  const p = preset.boxlitePreset({ BOXLITE_PAID_MONID_BUDGET_USD: '5' });
  assert.equal(preset.paidBudgetFor({ authenticated: true }, p), 5);
  assert.equal(preset.paidBudgetFor({ authenticated: false }, p), 0);
});

test('BoxLite preset: qualifies an agent-sandbox buyer, disqualifies competitors and agencies', () => {
  const q = preset.BOXLITE_PRESET.qualifier;
  const buyer = qualify.qualifyAccount(
    { name: 'Acme Agents', description: 'We build coding agents that execute code in sandboxes.', employees: 20, hiringRoles: ['Platform Engineer'] },
    q
  );
  assert.equal(buyer.score, 100, buyer.reason);
  assert.equal(buyer.pass, true);

  for (const name of ['E2B', 'Fly.io', 'Daytona', 'Modal Labs']) {
    const r = qualify.qualifyAccount({ name, description: 'sandbox for ai agents', employees: 30 }, q);
    assert.equal(r.pass, false, name);
    assert.equal(r.disqualifiedBy, 'is-competitor', name);
  }
  // Word boundaries: "Firefly" is not "Fly".
  assert.notEqual(qualify.qualifyAccount({ name: 'Firefly AI', description: 'coding agent sandbox' }, q).disqualifiedBy, 'is-competitor');

  const agency = qualify.qualifyAccount({ name: 'Build Co', industry: 'AI consulting agency', description: 'ai agent sandbox' }, q);
  assert.equal(agency.disqualifiedBy, 'agency');

  // Missing data stays unknown and doesn't pass.
  const thin = qualify.qualifyAccount({ name: 'Mystery Inc' }, q);
  assert.equal(thin.pass, false);
  assert.match(thin.reason, /Unknown/);
});

test('applyPresetToConfig keeps channels and provider toggles', () => {
  const base = store.loadConfig();
  const cfg = preset.applyPresetToConfig({ ...base, disabledProviders: ['reddit-json'] });
  assert.equal(cfg.productName, 'BoxLite');
  assert.deepEqual(cfg.competitors, [...preset.BOXLITE_COMPETITORS]);
  assert.deepEqual(cfg.freeChannels, base.freeChannels);
  assert.deepEqual(cfg.disabledProviders, ['reddit-json']);
});

test('loadSandboxRadarStartups: file, URL, and empty fallbacks', async () => {
  // File, with an object wrapper and mixed field names
  const file = path.join(tmp, 'radar-data.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      startups: [
        { name: 'Acme Agents', website: 'https://www.acme.dev/x', tagline: 'coding agents in sandboxes', employees: 12 },
        { company: 'Beta', domain: 'beta.io', description: 'agent infra' },
        { nothing: 'useful' },
        'not-an-object',
      ],
    })
  );
  const fromFile = await preset.loadSandboxRadarStartups({ path: file });
  assert.equal(fromFile.source, 'file');
  assert.deepEqual(fromFile.startups.map((s) => [s.name, s.domain, s.description]), [
    ['Acme Agents', 'acme.dev', 'coding agents in sandboxes'],
    ['Beta', 'beta.io', 'agent infra'],
  ]);
  const acct = preset.toAccountInput(fromFile.startups[0]);
  assert.equal(acct.employees, 12);
  assert.equal(acct.fundingUsd, undefined, 'missing fields stay unknown');

  // Default relative path from cwd (tmp) doesn't exist -> empty with error, no throw
  const missing = await preset.loadSandboxRadarStartups();
  assert.equal(missing.source, 'empty');
  assert.deepEqual(missing.startups, []);
  assert.match(missing.error, /not found/);

  // Malformed JSON -> empty with error
  const broken = path.join(tmp, 'broken.json');
  fs.writeFileSync(broken, '{oops');
  assert.equal((await preset.loadSandboxRadarStartups({ path: broken })).source, 'empty');

  // URL via env, array payload
  process.env.SANDBOX_RADAR_URL = 'https://radar.test/data.json';
  globalThis.fetch = async (url) => {
    assert.equal(String(url), 'https://radar.test/data.json');
    return { ok: true, status: 200, json: async () => [{ name: 'Gamma', url: 'gamma.ai' }] };
  };
  const fromUrl = await preset.loadSandboxRadarStartups();
  assert.equal(fromUrl.source, 'url');
  assert.deepEqual(fromUrl.startups.map((s) => [s.name, s.domain]), [['Gamma', 'gamma.ai']]);

  // URL HTTP error and network error -> empty, no throw
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  assert.match((await preset.loadSandboxRadarStartups()).error, /HTTP 503/);
  globalThis.fetch = async () => {
    throw new Error('ECONNREFUSED');
  };
  const down = await preset.loadSandboxRadarStartups();
  assert.equal(down.source, 'empty');
  assert.match(down.error, /ECONNREFUSED/);
});
