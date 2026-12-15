// Auto-ICP, sequences (cadence, A/B, approval gating) and MCP handler tests. No network.
// The store resolves paths from process.cwd() at import time, so we chdir into a temp dir first
// (same pattern as agent.test.mjs). The real data/ and radar.config.json are never touched.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = process.cwd();
const realFetch = globalThis.fetch;
const noNetwork = async (url) => {
  throw new Error(`unexpected network call in test: ${url}`);
};
let tmp, icp, seq, mcp;

before(async () => {
  for (const k of ['MONID_API_KEY', 'KEIKI_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'VERCEL']) delete process.env[k];
  process.env.STEROIDGTM_MCP_NO_STDIO = '1';
  globalThis.fetch = noNetwork;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'steroidgtm-seq-'));
  fs.copyFileSync(path.join(REPO, 'radar.config.json'), path.join(tmp, 'radar.config.json'));
  process.chdir(tmp);
  icp = await import(path.join(REPO, 'src/lib/icp.ts'));
  seq = await import(path.join(REPO, 'src/lib/sequences.ts'));
  mcp = await import(path.join(REPO, 'src/mcp.ts'));
});

after(() => {
  globalThis.fetch = realFetch;
  process.chdir(REPO);
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

const T0 = new Date('2026-12-15T10:00:00Z');
const day = (n) => new Date(T0.getTime() + n * 86_400_000);

function lead(i, { confidence = 'medium', email, company = 'E2B', status = 'enriched', verified = true } = {}) {
  return {
    id: `l${i}`, index: i, source: 'hackernews', author: `user${i}`, title: `Post ${i}`, snippet: '', url: '',
    intentScore: 9, intentReason: '', draftReply: '', draftLinkedInDm: 'Would love your take.', status,
    createdAt: T0.toISOString(),
    ...(confidence ? { linkedinProfile: { name: `Person${i} Lee`, headline: '', company, profileUrl: `https://linkedin.com/in/p${i}`, confidence, verified } } : {}),
    ...(email ? { contact: { email } } : {}),
  };
}

const memState = (leads) => ({ config: { productName: 'TestProd', icp: '', keywords: [], competitors: [], freeChannels: [], outboundChannel: 'linkedin', maxLeadsPerScan: 5 }, leads, traces: [] });

const ONE_STEP_AB = [{ channel: 'email', delayDays: 0, variants: [{ id: 'A', subject: 's', body: 'Hi {{first_name}}' }, { id: 'B', subject: 's2', body: 'Hey {{first_name}}' }] }];

// ======================= Auto-ICP =======================
test('icp: sandbox description -> ai-sandbox roles, pains, competitors, keywords', () => {
  const r = icp.inferIcpFromText('Fast microVM sandboxes so AI agents can run untrusted code; a code interpreter API.', { source: 'description' });
  assert.equal(r.categories[0], 'ai-sandbox');
  assert.ok(r.competitors.includes('E2B'));
  assert.ok(r.roles.some((x) => /AI engineers/.test(x)));
  assert.ok(r.painKeywords.includes('agent sandbox'));
  assert.ok(r.keywords.length > 0 && r.keywords.length <= 6);
  assert.match(r.icp, /who need secure, fast sandboxes/);
});

test('icp: deterministic for the same input', () => {
  const a = icp.inferIcpFromText('LLM tracing and evals for production apps', { source: 'description' });
  const b = icp.inferIcpFromText('LLM tracing and evals for production apps', { source: 'description' });
  assert.deepEqual(a, b);
  assert.equal(a.categories[0], 'llm-observability');
});

test('icp: competitors the page names itself come first; the product never lists itself', () => {
  assert.deepEqual(icp.explicitCompetitors('The open-source alternative to Clay. Faster than Apollo vs Instantly.').sort(), ['Clay', 'Instantly']);
  const r = icp.inferIcpFromText('E2B: sandboxes for code execution. Modal alternative.', { productName: 'E2B', source: 'description' });
  assert.ok(!r.competitors.includes('E2B'));
  assert.equal(r.competitors[0], 'Modal');
});

test('icp: unknown category falls back to a generic ICP', () => {
  const r = icp.inferIcpFromText('A recipe app for grandmothers', { source: 'description' });
  assert.deepEqual(r.categories, []);
  assert.match(r.evidence[0], /generic/);
});

test('icp: URL is fetched and parsed; offline falls back to domain-only', async () => {
  const html = '<html><head><title>Boxy - Sandboxes for AI agents</title><meta name="description" content="Run untrusted code in microVM sandboxes. The open-source alternative to E2B."></head><body><script>var x=1</script><h1>Code execution for agents</h1></body></html>';
  globalThis.fetch = async (url) => {
    assert.equal(String(url), 'https://boxy.dev');
    return { ok: true, status: 200, text: async () => html };
  };
  try {
    const r = await icp.inferIcp('boxy.dev');
    assert.equal(r.source, 'page');
    assert.equal(r.productName, 'Boxy');
    assert.equal(r.categories[0], 'ai-sandbox');
    assert.equal(r.competitors[0], 'E2B');
  } finally {
    globalThis.fetch = noNetwork;
  }
  const off = await icp.inferIcp('https://e2b.dev');
  assert.equal(off.source, 'domain-only');
  assert.ok(!off.competitors.map((c) => c.toLowerCase()).includes('e2b'));
});

// ======================= Sequences =======================
test('seq: parseSequenceSpec handles channels, delays, A/B and email subjects', () => {
  const steps = seq.parseSequenceSpec('email@0 Hi there :: Body A || Yo :: Body B ;; linkedin@2 hello\nx@3 first || second');
  assert.equal(steps.length, 3);
  assert.deepEqual(steps[0], { channel: 'email', delayDays: 0, variants: [{ id: 'A', subject: 'Hi there', body: 'Body A' }, { id: 'B', subject: 'Yo', body: 'Body B' }] });
  assert.deepEqual(steps[1], { channel: 'linkedin', delayDays: 2, variants: [{ id: 'A', body: 'hello' }] });
  assert.deepEqual(steps[2].variants.map((v) => v.body), ['first', 'second']);
  assert.throws(() => seq.parseSequenceSpec('sms@1 nope'), /step 1/);
  assert.throws(() => seq.createSequence(memState([]), 'x', [{ channel: 'email', delayDays: -1, variants: [{ body: 'x' }] }]), /delayDays/);
});

test('seq: enrollment is refused for low, unresolved, or skipped leads, and for duplicates', () => {
  const st = memState([lead(1), lead(2, { confidence: 'low' }), lead(3, { confidence: null }), lead(4, { status: 'skipped' })]);
  const s = seq.createSequence(st, 'Launch', undefined, T0);
  const r = seq.enrollLeads(st, s.id, [1, 2, 3, 4, 99], T0);
  assert.deepEqual(r.enrolled.map((e) => e.leadId), ['l1']);
  const reasons = Object.fromEntries(r.blocked.map((b) => [b.lead, b.reason]));
  assert.match(reasons['2'], /LOW/);
  assert.match(reasons['3'], /not resolved/);
  assert.match(reasons['4'], /skipped/);
  assert.match(reasons['99'], /not found/);
  assert.match(seq.enrollLeads(st, s.id, [1], T0).blocked[0].reason, /already active/);
});

test('seq: A/B variants are assigned round-robin and stay balanced', () => {
  const st = memState([1, 2, 3, 4].map((i) => lead(i)));
  const s = seq.createSequence(st, 'AB', undefined, T0);
  const { enrolled } = seq.enrollLeads(st, s.id, [1, 2, 3, 4], T0);
  assert.deepEqual(enrolled.map((e) => e.variants[1]), ['A', 'B', 'A', 'B']);
  assert.deepEqual(enrolled.map((e) => e.variants[2]), ['A', 'A', 'A', 'A']); // single-variant step
});

test('seq: cadence respects day delays; sent requires approval; approval is the only path forward', () => {
  const st = memState([lead(1, { email: 'p1@e2b.dev' })]);
  const s = seq.createSequence(st, 'Cadence', undefined, T0); // email@0, linkedin@2, x@3, email@4
  seq.enrollLeads(st, s.id, [1], T0);

  const first = seq.tick(st, T0);
  assert.equal(first.length, 1);
  const m1 = first[0];
  assert.equal(m1.channel, 'email');
  assert.equal(m1.status, 'pending_approval');
  assert.equal(m1.to, 'p1@e2b.dev');
  assert.equal(m1.subject, 'E2B + TestProd');
  assert.match(m1.body, /^Hi Person1, saw your post "Post 1"\. Would love your take\.$/);
  assert.equal(seq.tick(st, T0).length, 0, 'one open item per enrollment');

  const early = seq.markSent(st, m1.id, T0);
  assert.equal(early.ok, false);
  assert.match(early.error, /must be approved/);
  assert.equal(seq.approveItem(st, m1.id, T0).ok, true);
  assert.equal(seq.approveItem(st, m1.id, T0).ok, false, 'cannot approve twice');
  assert.equal(seq.markSent(st, m1.id, T0).ok, true);

  assert.equal(seq.tick(st, day(1)).length, 0, 'linkedin step is due on day 2');
  const [m2] = seq.tick(st, day(2));
  assert.equal(m2.channel, 'linkedin');
  assert.equal(m2.to, 'https://linkedin.com/in/p1');
  assert.equal(m2.body, 'Would love your take.');
});

test('seq: missing recipient or template value blocks the item until fixed and retried', () => {
  const st = memState([lead(1, { company: 'unknown' })]);
  const s = seq.createSequence(st, 'Blocked', undefined, T0);
  seq.enrollLeads(st, s.id, [1], T0);
  const [m] = seq.tick(st, T0);
  assert.equal(m.status, 'blocked');
  assert.match(m.blockReason, /no email address/);
  assert.match(m.blockReason, /missing template values: company/);
  assert.equal(seq.approveItem(st, m.id, T0).ok, false);

  st.leads[0].contact = { email: 'p1@x.dev' };
  const still = seq.retryItem(st, m.id);
  assert.equal(still.ok, false);
  assert.match(still.error, /company/);

  st.leads[0].linkedinProfile.company = 'E2B';
  const fixed = seq.retryItem(st, m.id);
  assert.equal(fixed.ok, true);
  assert.equal(fixed.item.status, 'pending_approval');
  assert.equal(fixed.item.id, m.id);
  assert.equal(fixed.item.blockReason, undefined);
});

test('seq: a lead downgraded to LOW after queueing cannot be approved or marked sent', () => {
  const st = memState([lead(1, { email: 'p1@e2b.dev' })]);
  const s = seq.createSequence(st, 'Gate', undefined, T0);
  seq.enrollLeads(st, s.id, [1], T0);
  const [m] = seq.tick(st, T0);
  assert.equal(seq.approveItem(st, m.id, T0).ok, true);
  st.leads[0].linkedinProfile.confidence = 'low';
  const r = seq.markSent(st, m.id, T0);
  assert.equal(r.ok, false);
  assert.match(r.error, /LOW/);
});

test('seq: reject stops the lead; reply stops the sequence and cancels open items', () => {
  const st = memState([lead(1, { email: 'a@x.dev' }), lead(2, { email: 'b@x.dev' })]);
  const s = seq.createSequence(st, 'Stop', undefined, T0);
  seq.enrollLeads(st, s.id, [1, 2], T0);
  const [a, b] = seq.tick(st, T0);

  assert.equal(seq.rejectItem(st, a.id).ok, true);
  assert.equal(st.enrollments[0].status, 'stopped');
  assert.equal(seq.tick(st, day(10)).filter((m) => m.leadId === 'l1').length, 0);

  assert.equal(seq.recordOutcome(st, 2, 'reply', T0).ok, false, 'nothing sent yet');
  seq.approveItem(st, b.id, T0);
  seq.markSent(st, b.id, T0);
  const [b2] = seq.tick(st, day(2));
  assert.equal(seq.recordOutcome(st, 2, 'reply', day(2)).ok, true);
  assert.equal(st.enrollments[1].status, 'replied');
  assert.equal(st.outbox.find((m) => m.id === b2.id).status, 'cancelled');
  assert.equal(seq.recordOutcome(st, 2, 'meeting', day(3)).ok, true);
  assert.equal(st.enrollments[1].status, 'meeting');
});

function runAB(n, repliesA, repliesB) {
  const st = memState(Array.from({ length: n }, (_, i) => lead(i + 1, { email: `p${i + 1}@x.dev` })));
  const s = seq.createSequence(st, 'AB test', ONE_STEP_AB, T0);
  seq.enrollLeads(st, s.id, st.leads.map((l) => l.index), T0);
  for (const m of seq.tick(st, T0)) {
    seq.approveItem(st, m.id, T0);
    seq.markSent(st, m.id, T0);
  }
  const byVariant = (v) => st.enrollments.filter((e) => e.variants[1] === v).map((e) => st.leads.find((l) => l.id === e.leadId).index);
  byVariant('A').slice(0, repliesA).forEach((i) => seq.recordOutcome(st, i, 'reply', day(1)));
  byVariant('B').slice(0, repliesB).forEach((i, k) => seq.recordOutcome(st, i, k === 0 ? 'meeting' : 'reply', day(1)));
  return seq.sequenceStats(st, s.id);
}

test('seq stats: per-variant counts, rates and a significant A/B winner', () => {
  const st = runAB(40, 10, 2);
  const A = st.variants.find((v) => v.variantId === 'A');
  const B = st.variants.find((v) => v.variantId === 'B');
  assert.deepEqual([A.sent, A.replies, A.meetings], [20, 10, 0]);
  assert.deepEqual([B.sent, B.replies, B.meetings], [20, 2, 1]);
  assert.equal(A.replyRate, 0.5);
  assert.equal(st.replied, 12);
  assert.equal(st.meetings, 1);
  assert.match(st.abVerdicts[0], /A wins/);
  assert.match(seq.formatStats(st), /step 1 email A: sent 20, replies 10 \(50\.0%\)/);
});

test('seq stats: small samples say "not enough data"; z-test sanity', () => {
  assert.match(runAB(4, 2, 0).abVerdicts[0], /not enough data/);
  assert.equal(seq.twoProportionZ(0, 0, 1, 10), 0);
  assert.ok(seq.twoProportionZ(10, 20, 2, 20) > 1.96);
  assert.ok(seq.twoProportionZ(5, 20, 4, 20) < 1.96);
});

// ======================= MCP =======================
const rpc = (method, params, id = 1) => mcp.handleRpc({ jsonrpc: '2.0', id, method, params });

test('mcp: initialize / notifications / ping / unknown method', async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'steroidgtm');
  assert.ok(init.result.capabilities.tools);
  assert.equal((await rpc('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-06-18');
  assert.equal(await mcp.handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.deepEqual((await rpc('ping')).result, {});
  assert.equal((await rpc('nope/nope')).error.code, -32601);
  assert.equal((await mcp.handleRpc(null)).error.code, -32600);
  assert.equal((await mcp.handleRpc([1, 2])).error.code, -32600);
});

test('mcp: tools/list exposes the required tools with schemas', async () => {
  const { tools } = (await rpc('tools/list')).result;
  const names = tools.map((t) => t.name);
  for (const n of ['scan', 'who', 'enrich', 'icp_from', 'sequence_create', 'sequence_approve', 'sequence_stats']) assert.ok(names.includes(n), n);
  for (const t of tools) {
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(t.run, undefined, 'handler must not leak into the listing');
  }
});

test('mcp: bad tool calls are isError results, not protocol errors', async () => {
  const unknown = await rpc('tools/call', { name: 'nope', arguments: {} });
  assert.equal(unknown.result.isError, true);
  const missing = await rpc('tools/call', { name: 'who', arguments: {} });
  assert.equal(missing.result.isError, true);
  assert.match(missing.result.content[0].text, /"handle" is required/);
  assert.equal((await rpc('tools/call', {})).error.code, -32602);
});

test('mcp: who returns a LOW card offline; icp_from saves config', async () => {
  const who = await mcp.callTool('who', { handle: 'hn:alice' });
  assert.equal(who.isError, false);
  assert.match(who.content[0].text, /confidence LOW/);
  assert.equal(who.structuredContent.confidence, 'low');
  assert.equal(who.structuredContent.traces, undefined);

  const r = await mcp.callTool('icp_from', { input: 'LLM tracing and evals for production apps' });
  assert.equal(r.isError, false);
  const cfg = JSON.parse(fs.readFileSync(path.join(tmp, 'radar.config.json'), 'utf8'));
  assert.ok(cfg.competitors.includes('Langfuse'));
  assert.ok(cfg.painKeywords.includes('llm evals'));

  const preview = await mcp.callTool('icp_from', { input: 'Fast microVM sandboxes for agents', apply: false });
  assert.match(preview.content[0].text, /Not saved/);
  assert.ok(!JSON.parse(fs.readFileSync(path.join(tmp, 'radar.config.json'), 'utf8')).competitors.includes('E2B'));
});

test('mcp: create -> enroll -> approve gating -> sent -> stats, persisted in state.json', async () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(tmp, 'radar.config.json'), 'utf8'));
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'data', 'state.json'),
    JSON.stringify({ config: cfg, leads: [lead(1, { email: 'p1@e2b.dev' }), lead(2, { confidence: 'low', email: 'x@y.dev' })], traces: [] })
  );

  const created = await mcp.callTool('sequence_create', { name: 'MCP seq', steps: ONE_STEP_AB });
  assert.equal(created.isError, false);
  const sid = created.structuredContent.id;

  const enrolled = await mcp.callTool('sequence_enroll', { sequence_id: sid, lead_indexes: [1, 2] });
  assert.match(enrolled.content[0].text, /Enrolled 1; blocked 1; queued 1/);
  assert.match(enrolled.content[0].text, /Blocked #2: .*LOW/);

  const mid = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'state.json'), 'utf8')).outbox[0].id;
  const tooEarly = await mcp.callTool('sequence_approve', { message_id: mid, action: 'sent' });
  assert.equal(tooEarly.isError, true);
  assert.match(tooEarly.content[0].text, /must be approved/);

  assert.equal((await mcp.callTool('sequence_approve', { message_id: mid })).structuredContent.status, 'approved');
  assert.equal((await mcp.callTool('sequence_approve', { message_id: mid, action: 'sent' })).structuredContent.status, 'sent');
  assert.equal((await mcp.callTool('sequence_approve', { message_id: 'm999' })).isError, true);

  const stats = await mcp.callTool('sequence_stats', { sequence_id: sid });
  assert.equal(stats.structuredContent.enrolled, 1);
  assert.equal(stats.structuredContent.variants.find((v) => v.variantId === 'A').sent, 1);
  assert.equal((await mcp.callTool('sequence_stats', { sequence_id: 's404' })).isError, true);
});
