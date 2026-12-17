// Public API surface: commandPolicy.ts + /api/digest, /api/demo, /api/command.
// Runs as a "public deployment" (VERCEL=1, no Redis, no CRON_SECRET) with network disabled.
// Note: VERCEL=1 makes store.ts use /tmp/steroidgtm as its data dir, so this file writes a fixture state there.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ADMIN = 'test-admin-secret';
const DATA_DIR = path.join('/tmp', 'steroidgtm');

for (const k of [
  'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN',
  'CRON_SECRET', 'ACCESS_TOKEN_SECRET', 'MONID_API_KEY', 'KEIKI_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY',
]) delete process.env[k];
process.env.VERCEL = '1';
process.env.ADMIN_SECRET = ADMIN;

globalThis.fetch = async () => {
  throw new Error('network disabled in tests');
};

const lead = {
  id: 'hn-1', index: 1, source: 'hackernews', author: 'alice', title: 'E2B bill too high', snippet: 'we pay E2B',
  url: 'https://news.ycombinator.com/item?id=1', intentScore: 9, intentReason: 'names E2B cost', draftReply: 'hi',
  draftLinkedInDm: 'hi', status: 'new', createdAt: '2026-12-01T00:00:00.000Z',
  contact: { email: 'alice@example.com', x: 'https://x.com/alice' },
  notes: 'private note',
  contactCard: { email: 'alice@example.com', steps: ['hunter'], company: 'Acme' },
};

function writeFixture() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.rmSync(path.join(DATA_DIR, 'radar.config.json'), { force: true });
  const state = {
    leads: [lead],
    traces: [],
    totalSpentUsd: 0,
    accessRequests: { 'bob@example.com': { email: 'bob@example.com', status: 'pending', requestedAt: 't', updatedAt: 't' } },
    sequences: [],
    enrollments: [],
    outbox: [],
  };
  fs.writeFileSync(path.join(DATA_DIR, 'state.json'), JSON.stringify(state));
}

let policy, demo, command, digest;
before(async () => {
  writeFixture();
  policy = await import('../src/lib/commandPolicy.ts');
  demo = await import('../src/app/api/demo/route.ts');
  command = await import('../src/app/api/command/route.ts');
  digest = await import('../src/app/api/digest/route.ts');
});

const req = (url, { method = 'GET', body, headers = {} } = {}) =>
  new Request(`http://localhost${url}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const admin = { authorization: `Bearer ${ADMIN}` };

// ---------------------------------------------------------------------------
// commandPolicy.ts
// ---------------------------------------------------------------------------

test('classifyCommand: $0 commands are free', () => {
  for (const c of ['scan', 'scan ai sandbox', 'who hn:pg', 'help', 'status', 'approve 1', 'skip 2', 'track e2b, daytona', 'icp agent startups', 'providers', 'export', 'enrich', 'email']) {
    assert.equal(policy.classifyCommand(c).paid, false, c);
  }
});

test('classifyCommand: paid commands and a positive --max-usd are paid', () => {
  for (const c of ['enrich 1', 'enrich stripe.com', 'waterfall', 'enrich-hot', 'email Pat stripe.com', 'signals e2b.dev', 'research stripe.com: x', 'leads founder at e2b.dev', 'watch E2B', 'teardown https://x.com', 'setup https://x.com', '  ENRICH 1  ', 'scan --max-usd 0.5']) {
    const cls = policy.classifyCommand(c);
    assert.equal(cls.paid, true, c);
    assert.ok(cls.label, c);
  }
  assert.equal(policy.classifyCommand('scan --max-usd 0').paid, false);
});

test('hasPrivilegedAccess: bearer, approved cookie, local dev', async () => {
  const { signAccessToken, ACCESS_COOKIE } = await import('../src/lib/accessGate.ts');
  const state = { config: {}, leads: [], traces: [], accessRequests: { 'ok@example.com': { email: 'ok@example.com', status: 'approved', requestedAt: 't', updatedAt: 't' }, 'no@example.com': { email: 'no@example.com', status: 'revoked', requestedAt: 't', updatedAt: 't' } } };
  const opts = { isPublic: true, adminSecret: 'adm', tokenSecret: 'tok' };
  const cookie = (email) => ({ cookie: `${ACCESS_COOKIE}=${signAccessToken(email, 'tok')}` });

  assert.equal(policy.hasPrivilegedAccess(req('/'), state, opts), false);
  assert.equal(policy.hasPrivilegedAccess(req('/', { headers: { authorization: 'Bearer adm' } }), state, opts), true);
  assert.equal(policy.hasPrivilegedAccess(req('/', { headers: { authorization: 'Bearer wrong' } }), state, opts), false);
  assert.equal(policy.hasPrivilegedAccess(req('/', { headers: cookie('ok@example.com') }), state, opts), true);
  assert.equal(policy.hasPrivilegedAccess(req('/', { headers: cookie('no@example.com') }), state, opts), false);
  // local dev with no secrets: privileged; public with no secrets: not
  assert.equal(policy.hasPrivilegedAccess(req('/'), state, { isPublic: false, adminSecret: '', tokenSecret: '' }), true);
  assert.equal(policy.hasPrivilegedAccess(req('/'), state, { isPublic: true, adminSecret: '', tokenSecret: '' }), false);
});

test('sanitizeState drops emails, notes, access requests and outbox', () => {
  const out = policy.sanitizeState({ config: {}, leads: [lead], traces: [], accessRequests: { a: {} }, outbox: [{ to: 'x@y.z' }] });
  assert.deepEqual(Object.keys(out).sort(), ['config', 'lastScanAt', 'leads', 'totalSpentUsd', 'traces']);
  const [l] = out.leads;
  assert.equal(l.notes, undefined);
  assert.equal(l.contact.email, undefined);
  assert.equal(l.contact.x, 'https://x.com/alice');
  assert.equal(l.contactCard.email, undefined);
  assert.equal(l.contactCard.steps, undefined);
  assert.equal(l.contactCard.company, 'Acme');
  assert.equal(lead.contact.email, 'alice@example.com', 'input not mutated');
});

test('needsAccessReply names the command and how to get access', () => {
  const r = policy.needsAccessReply('enrich 1', 'LinkedIn enrichment');
  assert.match(r, /Needs access: "enrich 1"/);
  assert.match(r, /LinkedIn enrichment/);
  assert.match(r, /private lead console link/);
  assert.doesNotMatch(r, /\/secret/, 'public reply must not reveal the private console path');
});

// ---------------------------------------------------------------------------
// /api/digest: never public
// ---------------------------------------------------------------------------

test('/api/digest fails closed on a public deploy without CRON_SECRET', async () => {
  const get = await digest.GET(req('/api/digest'));
  assert.equal(get.status, 401);
  const post = await digest.POST(req('/api/digest', { method: 'POST', body: { recipient: '+15550000000' } }));
  assert.equal(post.status, 401);
  assert.equal((await post.json()).error, 'unauthorized');
});

// ---------------------------------------------------------------------------
// /api/demo
// ---------------------------------------------------------------------------

test('GET /api/demo is sanitized for public callers', async () => {
  const res = await demo.GET(req('/api/demo'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  const text = JSON.stringify(body);
  assert.equal(body.accessRequests, undefined);
  assert.equal(body.outbox, undefined);
  assert.ok(!text.includes('alice@example.com'), 'no lead email');
  assert.ok(!text.includes('bob@example.com'), 'no access-request email');
  assert.ok(!text.includes('private note'), 'no notes');
  assert.ok(body.leads.length >= 1);
});

test('GET /api/demo with the admin bearer keeps emails but never access requests', async () => {
  const body = await (await demo.GET(req('/api/demo', { headers: admin }))).json();
  assert.equal(body.accessRequests, undefined);
  assert.ok(JSON.stringify(body).includes('alice@example.com'));
});

test('POST /api/demo blocks paid commands for public callers', async () => {
  const res = await demo.POST(req('/api/demo', { method: 'POST', body: { message: 'enrich 1' } }));
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.equal(body.needsAccess, true);
  assert.match(body.reply, /Needs access/);
  assert.ok(!JSON.stringify(body).includes('alice@example.com'));
});

test('POST /api/demo runs $0 commands publicly', async () => {
  const res = await demo.POST(req('/api/demo', { method: 'POST', body: { message: 'help' } }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.reply, 'string');
  assert.ok(!JSON.stringify(body.state).includes('alice@example.com'));
});

// ---------------------------------------------------------------------------
// /api/command
// ---------------------------------------------------------------------------

test('POST /api/command validates its body', async () => {
  assert.equal((await command.POST(req('/api/command', { method: 'POST', body: {} }))).status, 400);
  assert.equal((await command.POST(req('/api/command', { method: 'POST', body: { command: 'x'.repeat(4001) } }))).status, 413);
});

test('POST /api/command blocks paid commands without admin or session auth', async () => {
  for (const c of ['enrich 1', 'email Pat stripe.com', 'research stripe.com: x', 'scan --max-usd 1']) {
    const res = await command.POST(req('/api/command', { method: 'POST', body: { command: c } }));
    assert.equal(res.status, 403, c);
    const body = await res.json();
    assert.equal(body.needsAccess, true, c);
    assert.ok(!JSON.stringify(body).includes('alice@example.com'), c);
  }
});

test('POST /api/command with a wrong bearer is still blocked', async () => {
  const res = await command.POST(req('/api/command', { method: 'POST', body: { command: 'enrich 1' }, headers: { authorization: 'Bearer nope' } }));
  assert.equal(res.status, 403);
});

test('POST /api/command runs $0 commands publicly', async () => {
  const res = await command.POST(req('/api/command', { method: 'POST', body: { command: 'help' } }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(typeof body.reply, 'string');
  assert.ok(body.reply.length > 0);
});

test('POST /api/command lets the admin bearer past the paid gate', async () => {
  const res = await command.POST(req('/api/command', { method: 'POST', body: { command: 'enrich 1' }, headers: admin }));
  assert.notEqual(res.status, 403);
});
