/**
 * Multi-channel sequences (Email / LinkedIn / X) with A/B variants and a human-in-the-loop outbox.
 *
 * Nothing here sends anything. A step becomes an outbox item in `pending_approval`; a human approves it,
 * sends it themselves, then marks it `sent`. Rules enforced in code:
 * - Only leads with identity confidence medium/high can be enrolled, approved, or marked sent.
 * - An item can only be marked sent after it was approved.
 * - Items with no recipient for their channel, or with unfilled template variables, are `blocked`.
 * - A reply or meeting stops the sequence for that lead and is credited to the last sent step + variant.
 *
 * All functions take `now` so behaviour is deterministic in tests. Callers load/save state.
 */
import type {
  Enrollment,
  OutboxItem,
  PipelineState,
  Sequence,
  SequenceChannel,
  SequenceStep,
  SequenceVariant,
  SignalLead,
} from './types';

const DAY_MS = 86_400_000;
const CHANNELS: SequenceChannel[] = ['email', 'linkedin', 'x'];
const OPEN: OutboxItem['status'][] = ['pending_approval', 'approved', 'blocked'];

export const DEFAULT_STEPS: Array<Omit<SequenceStep, 'id'>> = [
  {
    channel: 'email',
    delayDays: 0,
    variants: [
      { id: 'A', subject: '{{company}} + {{product}}', body: 'Hi {{first_name}}, saw your post "{{post_title}}". {{dm}}' },
      { id: 'B', subject: 'quick question, {{first_name}}', body: 'Hi {{first_name}}, are you still working on "{{post_title}}"? {{dm}}' },
    ],
  },
  { channel: 'linkedin', delayDays: 2, variants: [{ id: 'A', body: '{{dm}}' }] },
  {
    channel: 'x',
    delayDays: 3,
    variants: [
      { id: 'A', body: 'Hey {{first_name}}, liked "{{post_title}}". Happy to share how {{product}} handles this.' },
      { id: 'B', body: '{{first_name}}, one question about "{{post_title}}": what are you using today?' },
    ],
  },
  { channel: 'email', delayDays: 4, variants: [{ id: 'A', subject: 'Re: {{company}} + {{product}}', body: 'Hi {{first_name}}, bumping this in case it got buried.' }] },
];

// ---------- ids ----------
function nextId(state: PipelineState, kind: 'sequence' | 'enrollment' | 'outbox'): string {
  state.counters ??= {};
  const n = (state.counters[kind] ?? 0) + 1;
  state.counters[kind] = n;
  return `${kind === 'sequence' ? 's' : kind === 'enrollment' ? 'e' : 'm'}${n}`;
}

const seqs = (s: PipelineState) => (s.sequences ??= []);
const enrolls = (s: PipelineState) => (s.enrollments ??= []);
const outbox = (s: PipelineState) => (s.outbox ??= []);

export function findLead(state: PipelineState, ref: string | number): SignalLead | undefined {
  const r = String(ref).replace(/^#/, '');
  return /^\d+$/.test(r) ? state.leads.find((l) => l.index === Number(r)) : state.leads.find((l) => l.id === r);
}

// ---------- gating ----------
/** Why a lead can't be messaged, or null if it can. */
export function leadBlockReason(lead: SignalLead | undefined): string | null {
  if (!lead) return 'lead not found';
  if (lead.status === 'skipped') return 'lead was skipped';
  const c = lead.linkedinProfile?.confidence;
  if (!c) return 'identity not resolved yet; run "enrich <#>" first';
  if (c === 'low') return 'identity confidence is LOW; we do not know who this is';
  return null;
}

function recipient(lead: SignalLead, channel: SequenceChannel): string | undefined {
  if (channel === 'email') return lead.contact?.email;
  if (channel === 'x') return lead.contact?.x;
  return lead.contact?.linkedin ?? (lead.linkedinProfile?.verified ? lead.linkedinProfile.profileUrl : undefined);
}

// ---------- templates ----------
export function renderTemplate(tpl: string, lead: SignalLead, product: string): { text: string; missing: string[] } {
  const p = lead.linkedinProfile;
  const name = p?.confidence && p.confidence !== 'low' ? p.name : undefined;
  const company = p?.company && !/^unknown/i.test(p.company) ? p.company : undefined;
  const vars: Record<string, string | undefined> = {
    first_name: name?.split(/\s+/)[0],
    name,
    company,
    post_title: lead.title,
    product,
    dm: lead.draftLinkedInDm,
  };
  const missing: string[] = [];
  const text = tpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => {
    const v = vars[k];
    if (!v) {
      missing.push(k);
      return `{{${k}}}`;
    }
    return v;
  });
  return { text, missing: [...new Set(missing)] };
}

// ---------- sequences ----------
export function validateSteps(steps: Array<Partial<SequenceStep>>): string | null {
  if (!Array.isArray(steps) || steps.length === 0) return 'a sequence needs at least one step';
  for (const [i, s] of steps.entries()) {
    if (!s.channel || !CHANNELS.includes(s.channel)) return `step ${i + 1}: channel must be email, linkedin or x`;
    if (typeof s.delayDays !== 'number' || s.delayDays < 0 || !Number.isFinite(s.delayDays)) return `step ${i + 1}: delayDays must be >= 0`;
    if (!Array.isArray(s.variants) || s.variants.length === 0) return `step ${i + 1}: needs at least one variant`;
    for (const v of s.variants) {
      if (!v?.body?.trim()) return `step ${i + 1}: every variant needs a body`;
    }
  }
  return null;
}

export function createSequence(
  state: PipelineState,
  name: string,
  steps: Array<Omit<SequenceStep, 'id'>> = DEFAULT_STEPS,
  now = new Date()
): Sequence {
  const err = validateSteps(steps);
  if (err) throw new Error(err);
  const seq: Sequence = {
    id: nextId(state, 'sequence'),
    name: name.trim() || 'Untitled',
    createdAt: now.toISOString(),
    steps: steps.map((s, i) => ({
      id: i + 1,
      channel: s.channel,
      delayDays: s.delayDays,
      variants: s.variants.map((v, j) => ({ id: v.id || String.fromCharCode(65 + j), subject: v.subject, body: v.body })),
    })),
  };
  seqs(state).push(seq);
  return seq;
}

/**
 * iMessage syntax, one step per line (or separated by ";;"):
 *   email@0 Subject A :: Body A || Subject B :: Body B
 *   linkedin@2 Body
 *   x@3 Body A || Body B
 * "@N" = days after the previous step. "||" separates A/B variants. "::" splits email subject from body.
 */
export function parseSequenceSpec(spec: string): Array<Omit<SequenceStep, 'id'>> {
  const lines = spec.split(/\n|;;/).map((l) => l.trim()).filter(Boolean);
  return lines.map((line, i) => {
    const m = line.match(/^(email|linkedin|x)\s*@\s*(\d+)\s+([\s\S]+)$/i);
    if (!m) throw new Error(`step ${i + 1}: expected "<email|linkedin|x>@<days> <message>", got "${line.slice(0, 40)}"`);
    const channel = m[1].toLowerCase() as SequenceChannel;
    const variants: SequenceVariant[] = m[3].split('||').map((raw, j) => {
      const t = raw.trim();
      const id = String.fromCharCode(65 + j);
      if (channel === 'email' && t.includes('::')) {
        const [subject, ...rest] = t.split('::');
        return { id, subject: subject.trim(), body: rest.join('::').trim() };
      }
      return { id, body: t };
    });
    return { channel, delayDays: Number(m[2]), variants };
  });
}

export function getSequence(state: PipelineState, id: string): Sequence | undefined {
  return seqs(state).find((s) => s.id === id);
}

// ---------- enrollment ----------
export function enrollLeads(
  state: PipelineState,
  sequenceId: string,
  leadRefs: Array<string | number>,
  now = new Date()
): { enrolled: Enrollment[]; blocked: Array<{ lead: string; reason: string }> } {
  const seq = getSequence(state, sequenceId);
  if (!seq) throw new Error(`sequence ${sequenceId} not found`);
  const enrolled: Enrollment[] = [];
  const blocked: Array<{ lead: string; reason: string }> = [];
  for (const ref of leadRefs) {
    const lead = findLead(state, ref);
    const reason = leadBlockReason(lead);
    if (reason || !lead) {
      blocked.push({ lead: String(ref), reason: reason ?? 'lead not found' });
      continue;
    }
    if (enrolls(state).some((e) => e.leadId === lead.id && e.sequenceId === seq.id && e.status === 'active')) {
      blocked.push({ lead: String(ref), reason: 'already active in this sequence' });
      continue;
    }
    // Round-robin per sequence: enrollment k gets variant k mod n on every step -> balanced A/B groups.
    const k = enrolls(state).filter((e) => e.sequenceId === seq.id).length;
    const variants: Record<number, string> = {};
    for (const st of seq.steps) variants[st.id] = st.variants[k % st.variants.length].id;
    const e: Enrollment = {
      id: nextId(state, 'enrollment'),
      sequenceId: seq.id,
      leadId: lead.id,
      stepIndex: 0,
      variants,
      status: 'active',
      enrolledAt: now.toISOString(),
      nextDueAt: new Date(now.getTime() + seq.steps[0].delayDays * DAY_MS).toISOString(),
    };
    enrolls(state).push(e);
    enrolled.push(e);
  }
  return { enrolled, blocked };
}

function buildItem(state: PipelineState, e: Enrollment, seq: Sequence, lead: SignalLead | undefined, existingId?: string): OutboxItem {
  const step = seq.steps[e.stepIndex];
  const variantId = e.variants[step.id] ?? step.variants[0].id;
  const v = step.variants.find((x) => x.id === variantId) ?? step.variants[0];
  const base = {
    id: existingId ?? nextId(state, 'outbox'),
    enrollmentId: e.id,
    sequenceId: seq.id,
    leadId: e.leadId,
    stepId: step.id,
    channel: step.channel,
    variantId: v.id,
    dueAt: e.nextDueAt,
  };
  const leadReason = leadBlockReason(lead);
  if (leadReason || !lead) return { ...base, body: v.body, subject: v.subject, status: 'blocked', blockReason: leadReason ?? 'lead not found' };
  const body = renderTemplate(v.body, lead, state.config.productName);
  const subject = v.subject ? renderTemplate(v.subject, lead, state.config.productName) : undefined;
  const missing = [...new Set([...body.missing, ...(subject?.missing ?? [])])];
  const to = recipient(lead, step.channel);
  const reasons: string[] = [];
  if (!to) reasons.push(`no ${step.channel} address (use "contact ${lead.index} ${step.channel} <value>")`);
  if (missing.length) reasons.push(`missing template values: ${missing.join(', ')}`);
  return {
    ...base,
    to,
    body: body.text,
    subject: subject?.text,
    status: reasons.length ? 'blocked' : 'pending_approval',
    blockReason: reasons.length ? reasons.join('; ') : undefined,
  };
}

/** Queues every due step (one open item per enrollment at a time). Returns the new items. */
export function tick(state: PipelineState, now = new Date()): OutboxItem[] {
  const created: OutboxItem[] = [];
  for (const e of enrolls(state)) {
    if (e.status !== 'active') continue;
    const seq = getSequence(state, e.sequenceId);
    if (!seq || e.stepIndex >= seq.steps.length) continue;
    if (new Date(e.nextDueAt).getTime() > now.getTime()) continue;
    if (outbox(state).some((m) => m.enrollmentId === e.id && OPEN.includes(m.status))) continue;
    const item = buildItem(state, e, seq, state.leads.find((l) => l.id === e.leadId));
    outbox(state).push(item);
    created.push(item);
  }
  return created;
}

type Result = { ok: true; item: OutboxItem } | { ok: false; error: string };

function getItem(state: PipelineState, id: string): OutboxItem | undefined {
  return outbox(state).find((m) => m.id === id);
}

export function approveItem(state: PipelineState, id: string, now = new Date()): Result {
  const m = getItem(state, id);
  if (!m) return { ok: false, error: `message ${id} not found` };
  if (m.status !== 'pending_approval') return { ok: false, error: `message ${id} is ${m.status}, only pending_approval can be approved${m.blockReason ? ` (${m.blockReason})` : ''}` };
  const reason = leadBlockReason(state.leads.find((l) => l.id === m.leadId));
  if (reason) return { ok: false, error: `cannot approve ${id}: ${reason}` };
  m.status = 'approved';
  m.approvedAt = now.toISOString();
  return { ok: true, item: m };
}

export function rejectItem(state: PipelineState, id: string): Result {
  const m = getItem(state, id);
  if (!m) return { ok: false, error: `message ${id} not found` };
  if (!OPEN.includes(m.status)) return { ok: false, error: `message ${id} is already ${m.status}` };
  m.status = 'rejected';
  const e = enrolls(state).find((x) => x.id === m.enrollmentId);
  if (e && e.status === 'active') e.status = 'stopped';
  return { ok: true, item: m };
}

/** The human confirms they sent it. Only allowed after approval. Advances the cadence. */
export function markSent(state: PipelineState, id: string, now = new Date()): Result {
  const m = getItem(state, id);
  if (!m) return { ok: false, error: `message ${id} not found` };
  if (m.status !== 'approved') return { ok: false, error: `message ${id} is ${m.status}; it must be approved before it can be marked sent` };
  const reason = leadBlockReason(state.leads.find((l) => l.id === m.leadId));
  if (reason) return { ok: false, error: `cannot mark ${id} sent: ${reason}` };
  m.status = 'sent';
  m.sentAt = now.toISOString();
  const e = enrolls(state).find((x) => x.id === m.enrollmentId);
  const seq = e && getSequence(state, e.sequenceId);
  if (e && seq) {
    e.stepIndex += 1;
    if (e.stepIndex >= seq.steps.length) e.status = 'completed';
    else e.nextDueAt = new Date(now.getTime() + seq.steps[e.stepIndex].delayDays * DAY_MS).toISOString();
  }
  return { ok: true, item: m };
}

/** Re-renders a blocked item after the contact/identity was fixed. */
export function retryItem(state: PipelineState, id: string): Result {
  const m = getItem(state, id);
  if (!m) return { ok: false, error: `message ${id} not found` };
  if (m.status !== 'blocked') return { ok: false, error: `message ${id} is ${m.status}, only blocked items can be retried` };
  const e = enrolls(state).find((x) => x.id === m.enrollmentId);
  const seq = e && getSequence(state, e.sequenceId);
  if (!e || !seq) return { ok: false, error: `enrollment for ${id} is gone` };
  const fresh = buildItem(state, e, seq, state.leads.find((l) => l.id === e.leadId), m.id);
  Object.assign(m, fresh);
  if (fresh.blockReason === undefined) delete m.blockReason;
  return m.status === 'blocked' ? { ok: false, error: `still blocked: ${m.blockReason}` } : { ok: true, item: m };
}

/** Records a reply or meeting for a lead: stops its sequence and cancels open items. */
export function recordOutcome(
  state: PipelineState,
  leadRef: string | number,
  kind: 'reply' | 'meeting',
  now = new Date()
): { ok: true; enrollment: Enrollment } | { ok: false; error: string } {
  const lead = findLead(state, leadRef);
  if (!lead) return { ok: false, error: `lead ${leadRef} not found` };
  const e = [...enrolls(state)]
    .reverse()
    .find((x) => x.leadId === lead.id && ['active', 'completed', 'replied'].includes(x.status));
  if (!e) return { ok: false, error: `lead ${leadRef} is not in a sequence` };
  if (!outbox(state).some((m) => m.enrollmentId === e.id && m.status === 'sent')) {
    return { ok: false, error: `nothing has been sent to lead ${leadRef} yet, so there is nothing to credit` };
  }
  e.status = kind === 'meeting' ? 'meeting' : e.status === 'meeting' ? 'meeting' : 'replied';
  e.outcomeAt ??= now.toISOString();
  for (const m of outbox(state)) if (m.enrollmentId === e.id && OPEN.includes(m.status)) m.status = 'cancelled';
  return { ok: true, enrollment: e };
}

// ---------- stats ----------
export interface VariantStats {
  stepId: number;
  channel: SequenceChannel;
  variantId: string;
  sent: number;
  replies: number;
  meetings: number;
  replyRate: number;
  meetingRate: number;
}

export interface SequenceStats {
  sequenceId: string;
  name: string;
  enrolled: number;
  active: number;
  replied: number;
  meetings: number;
  pendingApproval: number;
  blocked: number;
  variants: VariantStats[];
  abVerdicts: string[];
}

/** Two-proportion z-test. Returns |z|; >= 1.96 is significant at ~95%. */
export function twoProportionZ(x1: number, n1: number, x2: number, n2: number): number {
  if (n1 === 0 || n2 === 0) return 0;
  const p = (x1 + x2) / (n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  return se === 0 ? 0 : Math.abs(x1 / n1 - x2 / n2) / se;
}

export function sequenceStats(state: PipelineState, sequenceId: string, minSample = 20): SequenceStats {
  const seq = getSequence(state, sequenceId);
  if (!seq) throw new Error(`sequence ${sequenceId} not found`);
  const es = enrolls(state).filter((e) => e.sequenceId === seq.id);
  const items = outbox(state).filter((m) => m.sequenceId === seq.id);
  const sent = items.filter((m) => m.status === 'sent');

  const rows = new Map<string, VariantStats>();
  for (const st of seq.steps) {
    for (const v of st.variants) {
      rows.set(`${st.id}:${v.id}`, { stepId: st.id, channel: st.channel, variantId: v.id, sent: 0, replies: 0, meetings: 0, replyRate: 0, meetingRate: 0 });
    }
  }
  for (const m of sent) {
    const r = rows.get(`${m.stepId}:${m.variantId}`);
    if (r) r.sent += 1;
  }
  // Credit each outcome to the last message sent before it.
  for (const e of es) {
    if (e.status !== 'replied' && e.status !== 'meeting') continue;
    const at = new Date(e.outcomeAt ?? Date.now()).getTime();
    const last = sent
      .filter((m) => m.enrollmentId === e.id && new Date(m.sentAt!).getTime() <= at)
      .sort((a, b) => new Date(b.sentAt!).getTime() - new Date(a.sentAt!).getTime())[0];
    const r = last && rows.get(`${last.stepId}:${last.variantId}`);
    if (!r) continue;
    r.replies += 1;
    if (e.status === 'meeting') r.meetings += 1;
  }
  for (const r of rows.values()) {
    r.replyRate = r.sent ? r.replies / r.sent : 0;
    r.meetingRate = r.sent ? r.meetings / r.sent : 0;
  }

  const abVerdicts: string[] = [];
  for (const st of seq.steps) {
    if (st.variants.length < 2) continue;
    const vs = st.variants.map((v) => rows.get(`${st.id}:${v.id}`)!).sort((a, b) => b.replyRate - a.replyRate);
    const [best, second] = vs;
    const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
    if (best.sent < minSample || second.sent < minSample) {
      abVerdicts.push(`Step ${st.id} (${st.channel}): not enough data (${vs.map((v) => `${v.variantId} ${v.replies}/${v.sent}`).join(', ')}; need ${minSample} sent per variant)`);
      continue;
    }
    const z = twoProportionZ(best.replies, best.sent, second.replies, second.sent);
    abVerdicts.push(
      `Step ${st.id} (${st.channel}): ${best.variantId} ${pct(best.replyRate)} vs ${second.variantId} ${pct(second.replyRate)} reply rate, ` +
        (z >= 1.96 ? `${best.variantId} wins (z=${z.toFixed(2)}, ~95% confidence)` : `no significant difference yet (z=${z.toFixed(2)})`)
    );
  }

  return {
    sequenceId: seq.id,
    name: seq.name,
    enrolled: es.length,
    active: es.filter((e) => e.status === 'active').length,
    replied: es.filter((e) => e.status === 'replied' || e.status === 'meeting').length,
    meetings: es.filter((e) => e.status === 'meeting').length,
    pendingApproval: items.filter((m) => m.status === 'pending_approval').length,
    blocked: items.filter((m) => m.status === 'blocked').length,
    variants: [...rows.values()],
    abVerdicts,
  };
}

// ---------- formatting ----------
export function formatSequence(seq: Sequence): string {
  return [
    `Sequence ${seq.id}: ${seq.name}`,
    ...seq.steps.map(
      (s) =>
        `  ${s.id}. ${s.channel} +${s.delayDays}d · variants ${s.variants.map((v) => v.id).join('/')}: ` +
        `${(s.variants[0].subject ? `[${s.variants[0].subject}] ` : '') + s.variants[0].body}`.slice(0, 140)
    ),
  ].join('\n');
}

export function formatQueue(state: PipelineState): string {
  const open = outbox(state).filter((m) => OPEN.includes(m.status));
  if (open.length === 0) return 'Outbox: nothing waiting. Enroll leads with "seq enroll <id> <#,#>".';
  return [
    `Outbox (${open.length}): nothing is sent automatically. Approve, send it yourself, then mark it sent.`,
    ...open.map((m) => {
      const lead = state.leads.find((l) => l.id === m.leadId);
      const head = `${m.id} [${m.status}] ${m.channel} step ${m.stepId}/${m.variantId} -> ${m.to ?? '?'} (lead #${lead?.index ?? '?'})`;
      const subj = m.subject ? `\n   Subject: ${m.subject}` : '';
      const why = m.blockReason ? `\n   Blocked: ${m.blockReason}` : '';
      return `${head}${subj}\n   ${m.body}${why}`;
    }),
    `Reply "q approve <id>", "q sent <id>", "q reject <id>" or "q retry <id>".`,
  ].join('\n');
}

export function formatStats(st: SequenceStats): string {
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  return [
    `Stats ${st.sequenceId} (${st.name}): ${st.enrolled} enrolled · ${st.active} active · ${st.replied} replied · ${st.meetings} meetings · ${st.pendingApproval} awaiting approval · ${st.blocked} blocked`,
    ...st.variants.map((v) => `  step ${v.stepId} ${v.channel} ${v.variantId}: sent ${v.sent}, replies ${v.replies} (${pct(v.replyRate)}), meetings ${v.meetings} (${pct(v.meetingRate)})`),
    ...(st.abVerdicts.length ? ['A/B:', ...st.abVerdicts.map((x) => `  ${x}`)] : []),
  ].join('\n');
}
