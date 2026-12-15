/**
 * Cold-email building blocks: 6 structures, deterministic spintax, and a linter.
 *
 * Order of operations in buildMessage: protect {{vars}} -> expand spintax -> fill vars.
 * Filling vars last means user text containing "{", "}" or "|" is never treated as spintax.
 * A structure refuses to build if a required value is missing: nothing is invented.
 */

export type StructureId =
  | 'lead-magnet'
  | 'one-line-offer'
  | 'direct-guarantee'
  | 'pain-solution'
  | 'touchpoint-problem'
  | 'market-insight';

export type MessageVar =
  | 'first_name'
  | 'company'
  | 'pain_point'
  | 'offer'
  | 'outcome'
  | 'lead_magnet'
  | 'guarantee'
  | 'touchpoint'
  | 'insight'
  | 'sender';

export type MessageVars = Partial<Record<MessageVar, string>>;

export interface Structure {
  id: StructureId;
  label: string;
  /** When to use it. */
  useWhen: string;
  required: MessageVar[];
  subject: string;
  body: string;
}

/** Rotating opt-out keyword: replying with it means "stop". */
export const OPT_OUT_SPIN = '{banana|carrot|peanut}';
const OPT_OUT_LINE = `{Not a fit|Wrong person}? Reply "${OPT_OUT_SPIN}" and I'll stop.`;
const HI = '{Hi|Hey} {{first_name}},';

export const STRUCTURES: Record<StructureId, Structure> = {
  'lead-magnet': {
    id: 'lead-magnet',
    label: 'Lead magnet',
    useWhen: 'You have a free resource (teardown, benchmark, template) to give first.',
    required: ['first_name', 'company', 'lead_magnet', 'outcome', 'sender'],
    subject: '{free resource|made this|quick resource}',
    body: `${HI}\n\nI put together {{lead_magnet}} for teams like {{company}}. {It shows|It walks through} how to {{outcome}}.\n\n{Want me to send it over|Should I send it your way}?\n\n{{sender}}\n\n${OPT_OUT_LINE}`,
  },
  'one-line-offer': {
    id: 'one-line-offer',
    label: 'One-line offer',
    useWhen: 'The offer is simple enough to state in one sentence.',
    required: ['first_name', 'offer', 'sender'],
    subject: '{quick idea|quick question|worth a look}',
    body: `${HI}\n\n{{offer}}.\n\n{Worth a look|Open to it}?\n\n{{sender}}\n\n${OPT_OUT_LINE}`,
  },
  'direct-guarantee': {
    id: 'direct-guarantee',
    label: 'Direct guarantee',
    useWhen: 'You can remove risk with a concrete guarantee.',
    required: ['first_name', 'company', 'outcome', 'guarantee', 'sender'],
    subject: '{risk free|no risk|fair offer}',
    body: `${HI}\n\nWe help teams like {{company}} {{outcome}}. {If we don't deliver|If it doesn't work}, {{guarantee}}.\n\n{Open to a quick look|Worth exploring}?\n\n{{sender}}\n\n${OPT_OUT_LINE}`,
  },
  'pain-solution': {
    id: 'pain-solution',
    label: 'Pain / solution',
    useWhen: 'The pain is common and well understood in the ICP.',
    required: ['first_name', 'pain_point', 'offer', 'sender'],
    subject: '{quick fix|saw this|pain point}',
    body: `${HI}\n\n{Most teams we talk to|A lot of teams} {struggle with|lose time on} {{pain_point}}. {{offer}}.\n\n{Worth a look|Open to seeing how}?\n\n{{sender}}\n\n${OPT_OUT_LINE}`,
  },
  'touchpoint-problem': {
    id: 'touchpoint-problem',
    label: 'Touchpoint / problem',
    useWhen: 'You have a real touchpoint: their post, talk, repo, or launch.',
    required: ['first_name', 'touchpoint', 'pain_point', 'sender'],
    subject: '{your post|saw your post|quick thought}',
    body: `${HI}\n\n{Saw|Read} {{touchpoint}}. {Sounds like|Looks like} {{pain_point}} {is slowing you down|is a real blocker}.\n\n{Mind if I share how others fixed it|Want a quick idea on that}?\n\n{{sender}}\n\n${OPT_OUT_LINE}`,
  },
  'market-insight': {
    id: 'market-insight',
    label: 'Market insight',
    useWhen: 'You have a specific, checkable observation about their market.',
    required: ['first_name', 'company', 'insight', 'sender'],
    subject: '{market shift|quick insight|noticed this}',
    body: `${HI}\n\n{{insight}}. {Curious how|Wondering how} {{company}} {is thinking about it|is handling it}.\n\n{Want the data behind it|Open to me sharing what we are seeing}?\n\n{{sender}}\n\n${OPT_OUT_LINE}`,
  },
};

export const STRUCTURE_IDS = Object.keys(STRUCTURES) as StructureId[];

// ---------------------------------------------------------------------------
// Spintax
// ---------------------------------------------------------------------------

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Expands {a|b|c} groups (nested allowed), innermost first. Deterministic for a given seed.
 * Rotation: for a numeric seed, seeds n, n+1, n+2 pick consecutive options of every group, so
 * sending to leads 0..k cycles through all variants (e.g. the opt-out keyword) evenly.
 * Braces without a "|" are left alone (they are not spintax).
 */
export function expandSpintax(template: string, seed: number | string = 0): string {
  const base = typeof seed === 'number' ? Math.abs(Math.trunc(seed)) : fnv1a(seed);
  const group = /\{([^{}|]*\|[^{}]*)\}/;
  let out = template;
  for (let guard = 0; guard < 1000; guard++) {
    const m = out.match(group);
    if (!m || m.index === undefined) break;
    const options = m[1].split('|');
    const pick = options[(base + fnv1a(m[1])) % options.length];
    out = out.slice(0, m.index) + pick + out.slice(m.index + m[0].length);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

export interface BuiltMessage {
  structure: StructureId;
  subject: string;
  body: string;
  optOutKeyword: string;
  lint: LintResult;
}

export type BuildResult = ({ ok: true } & BuiltMessage) | { ok: false; structure: StructureId; missing: MessageVar[] };

function clean(v: string): string {
  return v.trim().replace(/\s+/g, ' ').replace(/[.!?]+$/, '');
}

/** Renders a structure for one lead. `seed` (e.g. the lead index) drives spintax rotation. */
export function buildMessage(structure: StructureId, vars: MessageVars, seed: number | string = 0): BuildResult {
  const s = STRUCTURES[structure];
  if (!s) throw new Error(`unknown structure "${structure}"`);
  const missing = s.required.filter((k) => !vars[k]?.trim());
  if (missing.length) return { ok: false, structure, missing };

  const fill = (tpl: string) => {
    // Protect {{var}} so spintax can't see it, expand, then substitute.
    const protectedTpl = tpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => `\u0000${k}\u0000`);
    const spun = expandSpintax(protectedTpl, seed);
    return spun.replace(/\u0000(\w+)\u0000/g, (_, k: string) => clean(vars[k as MessageVar] ?? ''));
  };
  const subject = fill(s.subject);
  const body = fill(s.body);
  const optOutKeyword = expandSpintax(OPT_OUT_SPIN, seed);
  return { ok: true, structure, subject, body, optOutKeyword, lint: lintMessage(subject, body) };
}

// ---------------------------------------------------------------------------
// Lint
// ---------------------------------------------------------------------------

export interface LintResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  wordCount: number;
}

export const MAX_WORDS = 65; // body must be strictly under this
const HARD_CTA =
  /\b(book|schedule|grab|hop on|jump on|set up)\b[^.?!\n]{0,25}\b(call|demo|meeting)\b|calendly\.com|\bcalendly\b|\b\d+\s?-?\s?min(ute)?s?\b/i;
const SOFT_CTA = /\b(worth a look|open to|want me to|mind if|interested|should i send|want the|curious)\b/i;
const OPT_OUT_RE = /reply\s+["“]?\w+["”]?\s+and i('ll| will) stop/i;
const EMOJI = /\p{Extended_Pictographic}/u;

export function countWords(text: string): number {
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

export function lintMessage(subject: string, body: string): LintResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Subject: 1-3 lowercase words, letters only (apostrophes allowed), no emoji or digits.
  const sub = subject.trim();
  const words = sub.split(/\s+/).filter(Boolean);
  if (words.length < 1 || words.length > 3) errors.push(`subject must be 1-3 words (has ${words.length})`);
  if (/\d/.test(sub)) errors.push('subject must not contain numbers');
  if (EMOJI.test(sub)) errors.push('subject must not contain emojis');
  if (/[A-Z]/.test(sub)) errors.push('subject must be lowercase');
  if (words.some((w) => !/^[a-z]+(?:'[a-z]+)?$/.test(w.toLowerCase()) && !/\d/.test(w) && !EMOJI.test(w))) {
    errors.push('subject must be plain words (no punctuation or symbols)');
  }

  // Body
  const wordCount = countWords(body);
  if (wordCount >= MAX_WORDS) errors.push(`body must be under ${MAX_WORDS} words (has ${wordCount})`);
  if (EMOJI.test(body)) warnings.push('body contains emojis');

  for (const [where, text] of [['subject', subject], ['body', body]] as const) {
    if (text.includes('—')) errors.push(`${where} contains an em-dash (—)`);
    if (/\{\{?\s*\w*\s*\}?\}|[{}]/.test(text)) errors.push(`${where} has unexpanded spintax or template braces`);
  }

  // CTA: soft and value-led, never a hard ask for a call. The opt-out line doesn't count as a CTA.
  if (HARD_CTA.test(body)) errors.push('hard CTA (booking a call/demo/meeting or a time ask); use a soft question instead');
  const ctaLines = body.split('\n').filter((l) => l.trim() && !OPT_OUT_RE.test(l));
  const hasSoft = ctaLines.some((l) => /\?\s*$/.test(l.trim())) || ctaLines.some((l) => SOFT_CTA.test(l));
  if (!hasSoft) errors.push('no soft CTA (end with a low-friction question, e.g. "Worth a look?")');
  if (!OPT_OUT_RE.test(body)) warnings.push('no opt-out line (e.g. Reply "banana" and I\'ll stop)');

  return { ok: errors.length === 0, errors, warnings, wordCount };
}
