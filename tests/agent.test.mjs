// Behaviour tests for handleImessageTurn in DEMO mode (no Monid / Keiki keys, no network).
// The store resolves all paths from process.cwd() at import time, so we chdir into a temp
// dir (with a copy of radar.config.json) BEFORE importing src/lib/agent.ts. The real
// data/ and radar.config.json are never touched.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = process.cwd();
const realFetch = globalThis.fetch;
let tmp;
let handleImessageTurn;

before(async () => {
  for (const k of ['MONID_API_KEY', 'KEIKI_API_KEY', 'KEIKI_SIGNING_SECRET', 'GEMINI_API_KEY', 'VERCEL']) {
    delete process.env[k];
  }
  // Any accidental network call fails loudly instead of hitting HN/GitHub/Monid.
  globalThis.fetch = async (url) => {
    throw new Error(`unexpected network call in test: ${url}`);
  };
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'steroidgtm-test-'));
  fs.copyFileSync(path.join(REPO, 'radar.config.json'), path.join(tmp, 'radar.config.json'));
  process.chdir(tmp);
  ({ handleImessageTurn } = await import(path.join(REPO, 'src/lib/agent.ts')));
});

after(() => {
  globalThis.fetch = realFetch;
  process.chdir(REPO);
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

test('help lists the commands', async () => {
  const out = await handleImessageTurn('help');
  assert.match(out, /Commands:/);
  for (const cmd of ['scan', 'watch', 'track', 'icp', 'enrich', 'approve', 'skip', 'status']) {
    assert.ok(out.includes(cmd), `help should mention ${cmd}`);
  }
});

test('track updates keywords and persists them to the (temp) config', async () => {
  const out = await handleImessageTurn('track ai sandbox, microvm, e2b');
  assert.match(out, /Updated tracked keywords to: ai sandbox, microvm, e2b/);
  const cfg = JSON.parse(fs.readFileSync(path.join(tmp, 'radar.config.json'), 'utf8'));
  assert.deepEqual(cfg.keywords, ['ai sandbox', 'microvm', 'e2b']);
});

test('icp updates the ICP and persists it', async () => {
  const out = await handleImessageTurn('icp Founders building AI agents');
  assert.match(out, /Updated ICP to/);
  assert.match(out, /Founders building AI agents/);
  const cfg = JSON.parse(fs.readFileSync(path.join(tmp, 'radar.config.json'), 'utf8'));
  assert.equal(cfg.icp, 'Founders building AI agents');
});

test('status with no leads reports 0 leads', async () => {
  const out = await handleImessageTurn('status');
  assert.match(out, /Leads: 0/);
  assert.match(out, /ICP: /);
});

test('approve / skip on a missing lead say not found', async () => {
  assert.match(await handleImessageTurn('approve 99'), /Lead #99 not found/);
  assert.match(await handleImessageTurn('skip #7'), /Lead #7 not found/);
});

test('enrich on a missing lead says not found', async () => {
  assert.match(await handleImessageTurn('enrich 5'), /Lead #5 not found/);
});

test('watch replies are labelled DEMO without a Monid key', async () => {
  const out = await handleImessageTurn('watch E2B');
  assert.match(out, /DEMO/);
  assert.match(out, /E2B/);
});

test('unknown command falls back to an ad-hoc scan (fetch stubbed)', async () => {
  // Free-text is routed to runRadarScan; with fetch stubbed to reject, it must still reply.
  const out = await handleImessageTurn('blorp frobnicate');
  assert.equal(typeof out, 'string');
  assert.ok(out.length > 0);
  assert.match(out, /blorp frobnicate/);
});

test('enrich on an existing lead replies with DEMO and approve/skip update status', async () => {
  const statePath = path.join(tmp, 'data', 'state.json');
  const cfg = JSON.parse(fs.readFileSync(path.join(tmp, 'radar.config.json'), 'utf8'));
  const lead = {
    id: 'hackernews-1-1', index: 1, source: 'hackernews', author: 'alice', title: 'Ask HN: sandbox?',
    snippet: 's', url: 'https://example.com/1', intentScore: 9, intentReason: 'r',
    draftReply: 'hi', draftLinkedInDm: 'hey alice', status: 'new', createdAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ config: cfg, leads: [lead], traces: [] }));

  const enriched = await handleImessageTurn('enrich 1');
  assert.match(enriched, /DEMO/);

  // 'alice' has no resolvable identity offline, so approval needs an explicit override.
  assert.match(await handleImessageTurn('approve 1'), /Not approved/);
  assert.match(await handleImessageTurn('approve 1 force'), /Approved #1/);
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).leads[0].status, 'approved');
  assert.match(await handleImessageTurn('skip 1'), /Skipped #1/);
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).leads[0].status, 'skipped');
});

test('who <handle> returns an identity card; a bare handle with no evidence is LOW and blocked', async () => {
  const out = await handleImessageTurn('who hn:alice');
  assert.match(out, /Identity · hackernews:alice · confidence LOW/);
  assert.match(out, /Outreach: BLOCKED/);
  assert.match(out, /Cost: \$0\.000/);
  assert.match(await handleImessageTurn('who'), /Usage: who/);
});

test('approve is refused for a low-confidence enriched lead unless forced', async () => {
  const statePath = path.join(tmp, 'data', 'state.json');
  const cfg = JSON.parse(fs.readFileSync(path.join(tmp, 'radar.config.json'), 'utf8'));
  const lead = {
    id: 'hackernews-1-1', index: 1, source: 'hackernews', author: 'carol', title: 'Ask HN: sandbox?',
    snippet: 's', url: 'https://example.com/3', intentScore: 9, intentReason: 'r',
    draftReply: 'hi', draftLinkedInDm: 'hey carol', status: 'new', createdAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ config: cfg, leads: [lead], traces: [] }));

  const enriched = await handleImessageTurn('enrich 1');
  assert.match(enriched, /confidence: LOW/);
  assert.match(enriched, /Outreach blocked/);
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).leads[0].status, 'new');

  assert.match(await handleImessageTurn('approve 1'), /Not approved/);
  assert.match(await handleImessageTurn('approve 1 force'), /Approved #1/);
});

test('a scan where every source fails keeps the existing pipeline', async () => {
  const statePath = path.join(tmp, 'data', 'state.json');
  const cfg = JSON.parse(fs.readFileSync(path.join(tmp, 'radar.config.json'), 'utf8'));
  const lead = {
    id: 'hackernews-1-1', index: 1, source: 'hackernews', author: 'bob', title: 'Ask HN: microvm?',
    snippet: 's', url: 'https://example.com/2', intentScore: 8, intentReason: 'r',
    draftReply: 'hi', draftLinkedInDm: 'hey bob', status: 'new', createdAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ config: cfg, leads: [lead], traces: [] }));
  process.env.MONID_API_KEY = 'test-key-not-real'; // live mode, but the fetch stub rejects every call
  try {
    const out = await handleImessageTurn('scan');
    assert.match(out, /Kept your existing 1 lead/);
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).leads.length, 1);
  } finally {
    delete process.env.MONID_API_KEY;
  }
});
