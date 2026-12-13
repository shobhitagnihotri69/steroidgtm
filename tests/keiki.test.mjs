// Stub tests for the Keiki wiring. No Keiki keys / network: the turn client is faked,
// and the signed webhook is exercised with a fetch stub that records outbound calls.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = process.cwd();
const realFetch = globalThis.fetch;
let tmp, helper, keikiRoute, digestRoute;

before(async () => {
  for (const k of ['MONID_API_KEY', 'KEIKI_API_KEY', 'GEMINI_API_KEY', 'VERCEL']) delete process.env[k];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'steroidgtm-keiki-'));
  fs.copyFileSync(path.join(REPO, 'radar.config.json'), path.join(tmp, 'radar.config.json'));
  process.chdir(tmp);
  helper = await import(path.join(REPO, 'src/lib/keiki.ts'));
  keikiRoute = await import(path.join(REPO, 'src/app/api/keiki/route.ts'));
  digestRoute = await import(path.join(REPO, 'src/app/api/digest/route.ts'));
});

after(() => {
  globalThis.fetch = realFetch;
  process.chdir(REPO);
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

function fakeTurn(calls) {
  const ok = { ok: true };
  return {
    message: async (text, o) => (calls.push(['message', text, o]), ok),
    action: async (a, o) => (calls.push(['action', a, o]), ok),
    sendFile: async (f) => (calls.push(['sendFile', f.filename, f.caption, f.idempotencyKey]), ok),
    typing: async () => (calls.push(['typing']), ok),
    complete: async (i) => (calls.push(['complete', i]), ok),
  };
}

test('slow command detection', () => {
  for (const t of ['scan', 'scan ai', 'watch E2B', 'teardown https://x.dev', 'enrich 1', 'waterfall'])
    assert.ok(helper.isSlowCommand(t), t);
  for (const t of ['help', 'status', 'export', 'approve 1', 'scanner'])
    assert.ok(!helper.isSlowCommand(t), t);
});

test('CSV escapes commas, quotes and newlines', () => {
  const csv = helper.buildLeadsCsv([
    { index: 1, source: 'hn', author: 'a', intentScore: 9, status: 'new', title: 'Hi, "there"', url: 'u', intentReason: 'l1\nl2' },
  ]);
  assert.match(csv, /^#,source,/);
  assert.ok(csv.includes('"Hi, ""there"""'));
  assert.ok(csv.includes('"l1\nl2"'));
});

test('slow command: no ack message unless KEIKI_SEND_ACK=1 (saves free-tier quota)', async () => {
  const calls = [];
  delete process.env.KEIKI_SEND_ACK;
  await helper.runKeikiTurn({
    turn: fakeTurn(calls), turnId: 't0', messageId: 'm0', text: 'signals e2b.dev',
    typingIntervalMs: 10,
    handler: async () => 'RESULT',
  });
  assert.ok(!calls.some((c) => c[0] === 'message' && c[2]?.idempotencyKey === 't0-ack'), 'no ack by default');
  assert.ok(calls.some((c) => c[0] === 'typing'), 'typing still shown');
});

test('slow command: tapback, typing, ack, threaded reply, complete (in order)', async () => {
  const calls = [];
  process.env.KEIKI_SEND_ACK = '1';
  await helper.runKeikiTurn({
    turn: fakeTurn(calls), turnId: 't1', messageId: 'm1', text: 'scan',
    typingIntervalMs: 10,
    handler: async () => { await new Promise((r) => setTimeout(r, 40)); return 'RESULT'; },
  });
  const kinds = calls.map((c) => c[0]);
  assert.deepEqual(calls[0].slice(0, 2), ['action', { action: 'react', messageId: 'm1', emoji: 'like' }]);
  assert.ok(kinds.filter((k) => k === 'typing').length >= 2, 'typing refreshed while handler runs');
  const ack = calls.find((c) => c[0] === 'message' && c[2].idempotencyKey === 't1-ack');
  assert.ok(ack, 'ack sent');
  const reply = calls.find((c) => c[0] === 'message' && c[1] === 'RESULT');
  assert.equal(reply[2].idempotencyKey, 't1');
  assert.equal(reply[2].replyToMessageId, 'm1');
  assert.ok(kinds.indexOf('message') < kinds.lastIndexOf('message'));
  assert.deepEqual(calls.at(-1), ['complete', { status: 'completed' }]);
  const typingCount = kinds.filter((k) => k === 'typing').length;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(calls.filter((c) => c[0] === 'typing').length, typingCount, 'typing stops after handler');
});

test('fast command: no typing, no ack', async () => {
  const calls = [];
  await helper.runKeikiTurn({ turn: fakeTurn(calls), turnId: 't2', text: 'help', handler: async () => 'H' });
  assert.ok(!calls.some((c) => c[0] === 'typing'));
  assert.ok(!calls.some((c) => c[0] === 'action'), 'no tapback without messageId');
  assert.equal(calls.filter((c) => c[0] === 'message').length, 1);
});

test('handler error: sends error message and completes failed; typing stops', async () => {
  const calls = [];
  const log = await helper.runKeikiTurn({
    turn: fakeTurn(calls), turnId: 't3', text: 'scan', typingIntervalMs: 5,
    handler: async () => { throw new Error('boom'); },
  });
  assert.ok(calls.some((c) => c[0] === 'message' && c[1] === 'Radar error: boom'));
  assert.equal(calls.at(-1)[1].status, 'failed');
  assert.ok(log.some((l) => l.includes('boom')));
});

test('SDK failure results are logged, not thrown', async () => {
  const calls = [];
  const turn = fakeTurn(calls);
  turn.action = async () => ({ ok: false, code: 'http_error', status: 400 });
  const log = await helper.runKeikiTurn({ turn, turnId: 't4', messageId: 'm', text: 'help', handler: async () => 'x' });
  assert.ok(log.some((l) => l.startsWith('react failed')));
  assert.equal(calls.at(-1)[1].status, 'completed');
});

test('export: sends opencrm.md (when present) and leads.csv before the reply', async () => {
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'data', 'opencrm.md'), '# crm\n');
  fs.writeFileSync(
    path.join(tmp, 'data', 'state.json'),
    JSON.stringify({
      config: JSON.parse(fs.readFileSync(path.join(tmp, 'radar.config.json'), 'utf8')),
      leads: [{ id: 'l', index: 1, source: 'hn', author: 'a', title: 'T', snippet: '', url: 'u', intentScore: 9, intentReason: 'r', draftReply: '', draftLinkedInDm: '', status: 'new', createdAt: '' }],
      traces: [], totalSpentUsd: 0,
    })
  );
  const calls = [];
  await helper.runKeikiTurn({ turn: fakeTurn(calls), turnId: 't5', text: 'export', handler: async () => 'Exported' });
  const files = calls.filter((c) => c[0] === 'sendFile').map((c) => c[1]);
  assert.deepEqual(files, ['opencrm.md', 'leads.csv']);
  const firstFile = calls.findIndex((c) => c[0] === 'sendFile');
  const replyIdx = calls.findIndex((c) => c[0] === 'message' && c[1] === 'Exported');
  assert.ok(firstFile < replyIdx);
});

function signed(body, secret) {
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return { 'Keiki-Signature': `t=${t},v1=${sig}`, 'Keiki-Turn-Token': 'ht_tok', 'Content-Type': 'application/json' };
}

const turnPayload = (text) => ({
  type: 'keiki.turn', version: 1, turnId: 'turn_1', agentId: 'a', conversationId: 'c',
  heldBack: false, silent: false, quietLoop: false, channel: { channel: 'imessage' },
  messages: [{ text, messageId: 'msg_9' }], history: [], context: {}, instructions: '',
  keiki: { apiBase: 'https://k.test/api', turnUrl: 'https://k.test/turn/1', mcpUrl: 'https://k.test/mcp' },
  deadline: new Date(Date.now() + 60000).toISOString(),
});

test('webhook route: bad signature -> 401, valid turn -> react + reply + complete via HTTP', async () => {
  process.env.KEIKI_SIGNING_SECRET = 'whsec_test';
  const body = JSON.stringify(turnPayload('help'));

  const bad = await keikiRoute.POST(new Request('http://x/api/keiki', { method: 'POST', body, headers: signed(body, 'wrong') }));
  assert.equal(bad.status, 401);

  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined, auth: new Headers(init.headers).get('authorization') });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const res = await keikiRoute.POST(new Request('http://x/api/keiki', { method: 'POST', body, headers: signed(body, 'whsec_test') }));
  assert.equal(res.status, 202);
  const urls = seen.map((s) => s.url);
  assert.deepEqual(urls, ['https://k.test/turn/1/actions', 'https://k.test/turn/1/messages', 'https://k.test/turn/1/complete']);
  assert.equal(seen[0].body.action, 'react');
  assert.equal(seen[0].body.messageId, 'msg_9');
  assert.equal(seen[1].body.replyToMessageId, 'msg_9');
  assert.match(seen[1].body.text, /Commands:/);
  assert.equal(seen[1].auth, 'Bearer ht_tok');
  assert.equal(seen[2].body.status, 'completed');
});

test('digest route: uses target{} shape; optional CSV goes to /files multipart', async () => {
  process.env.KEIKI_API_KEY = 'k'; process.env.KEIKI_CONNECTION_ID = 'conn_1';
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), init });
    return new Response(JSON.stringify({ status: 'accepted' }), { status: 201, headers: { 'content-type': 'application/json' } });
  };
  const res = await digestRoute.POST(new Request('http://x/api/digest', { method: 'POST', body: JSON.stringify({ recipient: '+15551234567', attachCsv: true }) }));
  assert.equal(res.status, 200);
  const msg = seen.find((s) => s.url.endsWith('/messages'));
  const parsed = JSON.parse(msg.init.body);
  assert.deepEqual(parsed.target, { connectionId: 'conn_1', recipient: '+15551234567' });
  assert.ok(typeof parsed.text === 'string' && parsed.text.length > 0);
  assert.ok(!('recipient' in parsed));
  // leads exist only if the scan in demo mode produced some; CSV call must match iff so.
  const file = seen.find((s) => s.url.endsWith('/files'));
  if (file) {
    assert.ok(file.init.body instanceof FormData);
    assert.equal(file.init.body.get('file').name, 'leads.csv');
  }
});
