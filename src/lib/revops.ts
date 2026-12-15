/**
 * RevOps: funnel metrics, A/B variant audit, and reply triage with a 5-minute response SLA.
 *
 * - Metrics with a zero denominator are null, never 0 or a guess.
 * - Benchmarks are rules of thumb, passed in as thresholds so you can change them.
 * - classifyReply is rule-based and explains which phrase matched. Low-confidence results go to a human.
 */
import { OPT_OUT_SPIN } from './messaging';
import { twoProportionZ } from './sequences';
import type { PipelineState } from './types';

// ---------------------------------------------------------------------------
// Funnel metrics
// ---------------------------------------------------------------------------

export interface FunnelCounts {
  leadsSourced?: number;
  leadsQualified?: number;
  sent: number;
  bounced?: number;
  replied: number;
  positiveReplies?: number;
  meetingsBooked: number;
  meetingsHeld?: number;
  dealsWon?: number;
  revenueUsd?: number;
  spendUsd?: number;
  unsubscribes?: number;
}

export interface GtmThresholds {
  maxBounceRate: number;
  minReplyRate: number;
  minPositiveShare: number;
  minShowRate: number;
  maxUnsubscribeRate: number;
}

/** Common cold-outbound rules of thumb. Override per campaign. */
export const DEFAULT_THRESHOLDS: GtmThresholds = {
  maxBounceRate: 0.02,
  minReplyRate: 0.01,
  minPositiveShare: 0.3,
  minShowRate: 0.7,
  maxUnsubscribeRate: 0.01,
};

export interface GtmMetrics {
  delivered: number;
  qualificationRate: number | null;
  bounceRate: number | null;
  replyRate: number | null;
  positiveReplyRate: number | null;
  positiveShareOfReplies: number | null;
  meetingRate: number | null;
  showRate: number | null;
  winRate: number | null;
  unsubscribeRate: number | null;
  costPerReply: number | null;
  costPerPositiveReply: number | null;
  costPerMeeting: number | null;
  revenuePerSend: number | null;
  roi: number | null;
  /** Problems found against thresholds, each with the number that triggered it. */
  flags: string[];
}

const ratio = (num: number | undefined, den: number | undefined): number | null =>
  num === undefined || den === undefined || !Number.isFinite(num) || !Number.isFinite(den) || den <= 0 ? null : num / den;

function nonNegative(counts: FunnelCounts): void {
  for (const [k, v] of Object.entries(counts)) {
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) throw new Error(`${k} must be a non-negative number`);
  }
  if ((counts.bounced ?? 0) > counts.sent) throw new Error('bounced cannot exceed sent');
}

export function computeGtmMetrics(counts: FunnelCounts, thresholds: GtmThresholds = DEFAULT_THRESHOLDS): GtmMetrics {
  nonNegative(counts);
  const delivered = counts.sent - (counts.bounced ?? 0);
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

  const m: GtmMetrics = {
    delivered,
    qualificationRate: ratio(counts.leadsQualified, counts.leadsSourced),
    bounceRate: counts.bounced === undefined ? null : ratio(counts.bounced, counts.sent),
    replyRate: ratio(counts.replied, delivered),
    positiveReplyRate: ratio(counts.positiveReplies, delivered),
    positiveShareOfReplies: ratio(counts.positiveReplies, counts.replied),
    meetingRate: ratio(counts.meetingsBooked, delivered),
    showRate: ratio(counts.meetingsHeld, counts.meetingsBooked),
    winRate: ratio(counts.dealsWon, counts.meetingsHeld),
    unsubscribeRate: ratio(counts.unsubscribes, delivered),
    costPerReply: ratio(counts.spendUsd, counts.replied),
    costPerPositiveReply: ratio(counts.spendUsd, counts.positiveReplies),
    costPerMeeting: ratio(counts.spendUsd, counts.meetingsBooked),
    revenuePerSend: ratio(counts.revenueUsd, counts.sent),
    roi: counts.revenueUsd === undefined ? null : ratio(counts.revenueUsd - (counts.spendUsd ?? 0), counts.spendUsd),
    flags: [],
  };

  const f = m.flags;
  if (m.bounceRate !== null && m.bounceRate > thresholds.maxBounceRate) {
    f.push(`bounce rate ${pct(m.bounceRate)} > ${pct(thresholds.maxBounceRate)}: verify emails and check domain health before sending more`);
  }
  if (m.replyRate !== null && m.replyRate < thresholds.minReplyRate) {
    f.push(`reply rate ${pct(m.replyRate)} < ${pct(thresholds.minReplyRate)}: rework copy or tighten the ICP`);
  }
  if (m.positiveShareOfReplies !== null && m.positiveShareOfReplies < thresholds.minPositiveShare) {
    f.push(`only ${pct(m.positiveShareOfReplies)} of replies are positive (< ${pct(thresholds.minPositiveShare)}): targeting or offer mismatch`);
  }
  if (m.showRate !== null && m.showRate < thresholds.minShowRate) {
    f.push(`show rate ${pct(m.showRate)} < ${pct(thresholds.minShowRate)}: add reminders and confirm within the 5-minute reply window`);
  }
  if (m.unsubscribeRate !== null && m.unsubscribeRate > thresholds.maxUnsubscribeRate) {
    f.push(`unsubscribe rate ${pct(m.unsubscribeRate)} > ${pct(thresholds.maxUnsubscribeRate)}: audience or frequency problem`);
  }
  return m;
}

/** Counts available from SteroidGTM state. Positive replies, bounces and revenue are not tracked there, so they stay undefined. */
export function countsFromState(state: PipelineState): FunnelCounts {
  const outbox = state.outbox ?? [];
  const enrollments = state.enrollments ?? [];
  return {
    leadsSourced: state.leads.length,
    sent: outbox.filter((m) => m.status === 'sent').length,
    replied: enrollments.filter((e) => e.status === 'replied' || e.status === 'meeting').length,
    meetingsBooked: enrollments.filter((e) => e.status === 'meeting').length,
    spendUsd: state.totalSpentUsd,
  };
}

// ---------------------------------------------------------------------------
// Variant audit
// ---------------------------------------------------------------------------

export interface VariantInput {
  id: string;
  sent: number;
  replies: number;
  positiveReplies?: number;
  meetings?: number;
}

export type VariantDecision = 'winner' | 'keep-testing' | 'kill' | 'insufficient-data';

export interface VariantAudit {
  id: string;
  sent: number;
  replyRate: number | null;
  positiveRate: number | null;
  meetingRate: number | null;
  decision: VariantDecision;
  reason: string;
}

export interface AuditOptions {
  /** Sends per variant before any verdict. */
  minSample?: number;
  /** Absolute reply-rate floor; below it (with enough data) a variant is killed. */
  killBelowReplyRate?: number;
  /** |z| needed to call a difference real. 1.96 ~ 95%. */
  zThreshold?: number;
  /** Metric to compare on. */
  metric?: 'replies' | 'positiveReplies' | 'meetings';
}

export function auditVariants(variants: VariantInput[], opts: AuditOptions = {}): { variants: VariantAudit[]; summary: string } {
  const minSample = opts.minSample ?? 100;
  const floor = opts.killBelowReplyRate ?? 0.01;
  const zNeed = opts.zThreshold ?? 1.96;
  const metric = opts.metric ?? 'replies';
  const ids = new Set<string>();
  for (const v of variants) {
    if (ids.has(v.id)) throw new Error(`duplicate variant id "${v.id}"`);
    ids.add(v.id);
    if (v.sent < 0 || v.replies < 0 || v.replies > v.sent) throw new Error(`variant ${v.id}: need 0 <= replies <= sent`);
  }

  const x = (v: VariantInput) => (metric === 'replies' ? v.replies : metric === 'positiveReplies' ? v.positiveReplies : v.meetings);
  const pct = (r: number | null) => (r === null ? 'n/a' : `${(r * 100).toFixed(1)}%`);
  const rate = (v: VariantInput) => ratio(x(v), v.sent);
  const ready = variants.filter((v) => v.sent >= minSample && x(v) !== undefined);
  const ranked = [...ready].sort((a, b) => (rate(b) ?? 0) - (rate(a) ?? 0));
  const best = ranked[0];
  const bestBeatsAll =
    best !== undefined &&
    ranked.length >= 2 &&
    ranked.slice(1).every((o) => twoProportionZ(x(best)!, best.sent, x(o)!, o.sent) >= zNeed && (rate(best) ?? 0) > (rate(o) ?? 0));

  const audits: VariantAudit[] = variants.map((v) => {
    const base = {
      id: v.id,
      sent: v.sent,
      replyRate: ratio(v.replies, v.sent),
      positiveRate: ratio(v.positiveReplies, v.sent),
      meetingRate: ratio(v.meetings, v.sent),
    };
    if (x(v) === undefined) return { ...base, decision: 'insufficient-data', reason: `no ${metric} data recorded` };
    if (v.sent < minSample) return { ...base, decision: 'insufficient-data', reason: `${v.sent}/${minSample} sends; keep sending before judging` };
    const replyRate = base.replyRate ?? 0;
    if (replyRate < floor) {
      return { ...base, decision: 'kill', reason: `reply rate ${pct(replyRate)} below the ${pct(floor)} floor after ${v.sent} sends` };
    }
    if (bestBeatsAll && v.id === best.id) {
      return { ...base, decision: 'winner', reason: `${metric} rate ${pct(rate(v))} beats every other variant (|z| >= ${zNeed})` };
    }
    if (bestBeatsAll) {
      const z = twoProportionZ(x(best)!, best.sent, x(v)!, v.sent);
      return { ...base, decision: 'kill', reason: `loses to ${best.id} (${pct(rate(v))} vs ${pct(rate(best))}, z=${z.toFixed(2)})` };
    }
    return { ...base, decision: 'keep-testing', reason: `${pct(rate(v))} ${metric} rate; no significant difference yet` };
  });

  const winner = audits.find((a) => a.decision === 'winner');
  const killed = audits.filter((a) => a.decision === 'kill').map((a) => a.id);
  const summary = winner
    ? `Winner: ${winner.id}. Kill: ${killed.join(', ') || 'none'}. Write a new challenger against ${winner.id}.`
    : killed.length
      ? `No winner yet. Kill: ${killed.join(', ')}. Keep testing the rest.`
      : `No decision yet: need ${minSample} sends per variant and a significant gap.`;
  return { variants: audits, summary };
}

// ---------------------------------------------------------------------------
// Reply triage + 5-minute SLA
// ---------------------------------------------------------------------------

export type ReplyCategory =
  | 'bounce'
  | 'out_of_office'
  | 'unsubscribe'
  | 'not_interested'
  | 'referral'
  | 'not_now'
  | 'objection'
  | 'positive'
  | 'question'
  | 'unknown';

export interface ReplyClassification {
  category: ReplyCategory;
  confidence: 'high' | 'low';
  /** The phrase that decided it (empty for unknown). */
  matched: string;
  action: string;
  /** Minutes to respond; 0 = act immediately (no reply), null = no SLA. */
  slaMinutes: number | null;
  dueAt?: string;
  needsHuman: boolean;
  /** Response template with {{first_name}} / {{sender}} placeholders, or null when we must not reply. */
  template: string | null;
}

export const RESPONSE_SLA_MINUTES = 5;
const DEFAULT_OPT_OUT_WORDS = OPT_OUT_SPIN.replace(/[{}]/g, '').split('|');

interface Rule {
  category: Exclude<ReplyCategory, 'unknown'>;
  re: RegExp;
}

/** First match wins, so order matters: "not interested" must beat "interested". */
const RULES: Rule[] = [
  { category: 'bounce', re: /\b(mailer-daemon|delivery (has )?failed|undeliverable|address not found|message (was )?not delivered|recipient address rejected)\b/i },
  { category: 'out_of_office', re: /\b(out of (the )?office|ooo|on (annual |parental )?leave|on vacation|away until|limited access to email|auto-?reply|automatic reply)\b/i },
  { category: 'unsubscribe', re: /\b(unsubscribe|remove me|take me off|opt(ed)? out|stop (emailing|contacting|messaging)|do not (email|contact)|don't (email|contact) me)\b/i },
  { category: 'not_interested', re: /\b(not interested|no thanks|no thank you|not a (good )?fit|we('re| are) (all )?set|not for us|pass on this)\b/i },
  // Narrow on purpose: "happy to talk to you" is positive, not a referral.
  { category: 'referral', re: /\b(you should (reach out|talk|speak) (to|with)|please (reach out|talk|speak) (to|with)|better person|right person (is|would be|to talk)|cc(')?(ing|'d)|looping in|forwarding (this|you) to|contact my colleague)\b/i },
  { category: 'not_now', re: /\b(not (right )?now|next (quarter|month|year)|circle back|check back|reach out (again )?(in|after)|maybe later|too busy|bad timing)\b/i },
  { category: 'objection', re: /\b(already (use|using|have)|we use|too expensive|no budget|budget|pricing|cost|security review|how is this different|competitor)\b/i },
  { category: 'positive', re: /\b(interested|sounds (good|great|interesting)|tell me more|send (it|it over|me)|let'?s (chat|talk|do it)|happy to|i'?m in|yes|sure|would love|keen)\b/i },
  { category: 'question', re: /\?/ },
];

const PLAYBOOK: Record<ReplyCategory, { action: string; sla: number | null; human: boolean; template: string | null }> = {
  bounce: { action: 'mark the address invalid and stop the sequence', sla: 0, human: false, template: null },
  out_of_office: { action: 'pause the sequence until they are back; do not reply', sla: null, human: false, template: null },
  unsubscribe: { action: 'suppress the contact everywhere now; do not reply', sla: 0, human: false, template: null },
  not_interested: {
    action: 'stop the sequence; send one short close-out',
    sla: RESPONSE_SLA_MINUTES,
    human: false,
    template: 'Understood, {{first_name}}. Thanks for letting me know, I will not follow up.\n\n{{sender}}',
  },
  referral: {
    action: 'thank them and contact the referred person, mentioning who referred you',
    sla: RESPONSE_SLA_MINUTES,
    human: true,
    template: 'Thanks {{first_name}}, really appreciate it. I will reach out to them and mention you pointed me their way.\n\n{{sender}}',
  },
  not_now: {
    action: 'stop the sequence and schedule a follow-up for the date they gave',
    sla: RESPONSE_SLA_MINUTES,
    human: false,
    template: 'Makes sense, {{first_name}}. I will check back then. Want me to send anything useful in the meantime?\n\n{{sender}}',
  },
  objection: {
    action: 'answer the specific objection with one proof point',
    sla: RESPONSE_SLA_MINUTES,
    human: true,
    template: 'Fair question, {{first_name}}. Short answer: [one specific proof point that addresses their objection]. Worth a quick look to compare?\n\n{{sender}}',
  },
  positive: {
    action: 'reply now and offer two concrete times or an async option',
    sla: RESPONSE_SLA_MINUTES,
    human: true,
    template: 'Great to hear, {{first_name}}. Would [time option 1] or [time option 2] work, or would a short async walkthrough be easier?\n\n{{sender}}',
  },
  question: {
    action: 'answer the question directly, then a soft next step',
    sla: RESPONSE_SLA_MINUTES,
    human: true,
    template: 'Good question, {{first_name}}. [direct answer]. Happy to go deeper if useful?\n\n{{sender}}',
  },
  unknown: { action: 'read it and triage by hand', sla: RESPONSE_SLA_MINUTES, human: true, template: null },
};

/** Strips quoted earlier messages and signatures so we classify only what they wrote. */
export function latestReplyText(raw: string): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) break;
    if (/^\s*On .+wrote:\s*$/i.test(line)) break;
    if (/^-{2,}\s*(original message)?\s*-*$/i.test(line.trim())) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

export function classifyReply(
  raw: string,
  opts: { receivedAt?: Date; optOutWords?: string[] } = {}
): ReplyClassification {
  const text = latestReplyText(raw);
  const words = (opts.optOutWords ?? DEFAULT_OPT_OUT_WORDS).map((w) => w.toLowerCase());

  let category: ReplyCategory = 'unknown';
  let matched = '';
  // A bare opt-out keyword ("banana", "Peanut.") is an unsubscribe.
  const bare = text.toLowerCase().replace(/[^a-z]/g, '');
  if (bare && words.includes(bare)) {
    category = 'unsubscribe';
    matched = text.trim();
  } else {
    for (const r of RULES) {
      const m = text.match(r.re);
      if (m) {
        category = r.category;
        matched = m[0];
        break;
      }
    }
  }

  const p = PLAYBOOK[category];
  // Low confidence: nothing matched, or the only signal was a "?" / a one-word yes/sure.
  const confidence: 'high' | 'low' = category === 'unknown' || category === 'question' || (category === 'positive' && /^(yes|sure)$/i.test(matched)) ? 'low' : 'high';
  const dueAt = opts.receivedAt && p.sla !== null ? new Date(opts.receivedAt.getTime() + p.sla * 60_000).toISOString() : undefined;
  return {
    category,
    confidence,
    matched,
    action: p.action,
    slaMinutes: p.sla,
    ...(dueAt ? { dueAt } : {}),
    needsHuman: p.human || confidence === 'low',
    template: p.template,
  };
}

/**
 * Fills a response template. Returns the missing placeholders instead of guessing them.
 * Bracketed parts like [direct answer] are left for the human and reported in `todo`.
 */
export function fillReplyTemplate(
  template: string,
  vars: { first_name?: string; sender?: string }
): { ok: true; text: string; todo: string[] } | { ok: false; missing: string[] } {
  const missing: string[] = [];
  const text = template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => {
    const v = (vars as Record<string, string | undefined>)[k]?.trim();
    if (!v) missing.push(k);
    return v ?? '';
  });
  if (missing.length) return { ok: false, missing: [...new Set(missing)] };
  const todo = [...text.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]);
  return { ok: true, text, todo };
}
