/**
 * Pre-enrichment qualification: decide if an account is worth spending enrichment credits on.
 *
 * - Scores 0-100 from explicit, weighted ICP qualifiers. Any explicit disqualifier forces score 0.
 * - Missing data is "unknown": it never counts as met, and the reason says so. Nothing is inferred.
 * - The written reason cites the actual input value behind every met / not-met verdict.
 */

export interface AccountInput {
  name?: string;
  domain?: string;
  description?: string;
  industry?: string;
  country?: string;
  employees?: number;
  fundingUsd?: number;
  techStack?: string[];
  hiringRoles?: string[];
  signals?: string[];
}

type TextField = 'name' | 'domain' | 'description' | 'industry' | 'country' | 'techStack' | 'hiringRoles' | 'signals';
type NumberField = 'employees' | 'fundingUsd';

export type Criterion =
  | { field: TextField; op: 'includesAny'; values: string[] }
  | { field: NumberField; op: 'gte' | 'lte'; value: number }
  | { field: TextField | NumberField; op: 'exists' };

export interface Qualifier {
  id: string;
  description: string;
  /** Relative weight; defaults to 1. */
  weight?: number;
  criterion: Criterion;
}

export interface Disqualifier {
  id: string;
  description: string;
  criterion: Criterion;
}

export interface IcpQualifierConfig {
  qualifiers: Qualifier[];
  disqualifiers?: Disqualifier[];
  /** Pass threshold, default 80. */
  passScore?: number;
}

export type Verdict = 'met' | 'not_met' | 'unknown';

export interface CriterionResult {
  id: string;
  description: string;
  verdict: Verdict;
  evidence: string;
  weight: number;
}

export interface QualificationResult {
  score: number;
  pass: boolean;
  reason: string;
  disqualifiedBy?: string;
  qualifiers: CriterionResult[];
  disqualifiers: CriterionResult[];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whole-phrase, case-insensitive match that also accepts a simple plural of the last word
 * ("coding agent" matches "coding agents", "agency" does not match "agencies"), but never a match
 * inside a longer word ("llm" does not match "fullmoon").
 */
export function phraseRe(value: string): RegExp {
  return new RegExp(`(?<![a-z0-9])${escapeRe(value.trim().toLowerCase())}(?:e?s)?(?![a-z0-9])`);
}

function textOf(input: AccountInput, field: TextField): string | undefined {
  const v = input[field];
  if (Array.isArray(v)) return v.length ? v.join(', ') : undefined;
  return typeof v === 'string' && v.trim() ? v : undefined;
}

/** Evaluates one criterion against the input. Exported for tests. */
export function evaluate(criterion: Criterion, input: AccountInput): { verdict: Verdict; evidence: string } {
  // switch narrows each branch to one Criterion variant (if/return chains did not narrow `field` for next build).
  switch (criterion.op) {
    case 'exists': {
      const v = input[criterion.field];
      const present = Array.isArray(v) ? v.length > 0 : typeof v === 'number' ? Number.isFinite(v) : typeof v === 'string' && v.trim() !== '';
      return present ? { verdict: 'met', evidence: `${criterion.field} is present` } : { verdict: 'unknown', evidence: `no ${criterion.field} data` };
    }
    case 'gte':
    case 'lte': {
      const v = input[criterion.field];
      if (typeof v !== 'number' || !Number.isFinite(v)) return { verdict: 'unknown', evidence: `no ${criterion.field} data` };
      const ok = criterion.op === 'gte' ? v >= criterion.value : v <= criterion.value;
      return { verdict: ok ? 'met' : 'not_met', evidence: `${criterion.field} = ${v} (needs ${criterion.op === 'gte' ? '>=' : '<='} ${criterion.value})` };
    }
    case 'includesAny': {
      const field: TextField = criterion.field;
      const text = textOf(input, field);
      if (text === undefined) return { verdict: 'unknown', evidence: `no ${field} data` };
      const hay = text.toLowerCase();
      const hits = criterion.values.filter((val) => phraseRe(val).test(hay));
      return hits.length
        ? { verdict: 'met', evidence: `${field} mentions ${hits.map((h) => `"${h}"`).join(', ')}` }
        : { verdict: 'not_met', evidence: `${field} mentions none of ${criterion.values.map((v) => `"${v}"`).join(', ')}` };
    }
    default: {
      const unhandled: never = criterion;
      throw new Error(`unknown criterion op: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function qualifyAccount(input: AccountInput, icp: IcpQualifierConfig): QualificationResult {
  const passScore = icp.passScore ?? 80;
  const qualifiers: CriterionResult[] = icp.qualifiers.map((q) => ({
    id: q.id,
    description: q.description,
    weight: q.weight ?? 1,
    ...evaluate(q.criterion, input),
  }));
  const disqualifiers: CriterionResult[] = (icp.disqualifiers ?? []).map((d) => ({
    id: d.id,
    description: d.description,
    weight: 0,
    ...evaluate(d.criterion, input),
  }));

  const label = input.name ?? input.domain ?? 'account';
  const hit = disqualifiers.find((d) => d.verdict === 'met');
  const uncheckedDq = disqualifiers.filter((d) => d.verdict === 'unknown');
  const dqLine = uncheckedDq.length ? ` Could not check disqualifier(s): ${uncheckedDq.map((d) => `${d.description} (${d.evidence})`).join('; ')}.` : '';

  if (hit) {
    return {
      score: 0,
      pass: false,
      disqualifiedBy: hit.id,
      reason: `${label}: DISQUALIFIED by "${hit.description}" (${hit.evidence}). Score forced to 0; do not enrich.${dqLine}`,
      qualifiers,
      disqualifiers,
    };
  }

  const total = qualifiers.reduce((a, q) => a + Math.max(0, q.weight), 0);
  if (total === 0) {
    return {
      score: 0,
      pass: false,
      reason: `${label}: no ICP qualifiers configured, so it cannot be scored. Add qualifiers before enriching.${dqLine}`,
      qualifiers,
      disqualifiers,
    };
  }

  const metWeight = qualifiers.filter((q) => q.verdict === 'met').reduce((a, q) => a + Math.max(0, q.weight), 0);
  const score = Math.round((100 * metWeight) / total);
  const pass = score >= passScore;
  const list = (v: Verdict) => qualifiers.filter((q) => q.verdict === v).map((q) => `${q.description} (${q.evidence})`);
  const met = list('met');
  const notMet = list('not_met');
  const unknown = list('unknown');

  const reason = [
    `${label}: ${pass ? 'PASS' : 'FAIL'} ${score}/100 (threshold ${passScore}).`,
    met.length ? `Met: ${met.join('; ')}.` : 'Met: none.',
    notMet.length ? `Not met: ${notMet.join('; ')}.` : '',
    unknown.length ? `Unknown, counted as not met: ${unknown.join('; ')}.` : '',
    disqualifiers.length ? `No disqualifier hit.${dqLine}` : '',
    pass ? 'Worth enriching.' : 'Do not spend enrichment credits yet.',
  ]
    .filter(Boolean)
    .join(' ');

  return { score, pass, reason, qualifiers, disqualifiers };
}

// ---------------------------------------------------------------------------
// $0 public role-inbox extraction
// ---------------------------------------------------------------------------

export const ROLE_INBOXES = ['info', 'hello', 'contact', 'sales', 'team'] as const;

function decodeObfuscation(html: string): string {
  return html
    .replace(/&#64;|&#x40;|&commat;/gi, '@')
    .replace(/&#46;|&#x2e;|&period;/gi, '.')
    .replace(/%40/g, '@')
    .replace(/\s*[[(]\s*at\s*[\])]\s*/gi, '@')
    .replace(/\s*[[(]\s*dot\s*[\])]\s*/gi, '.');
}

/**
 * Pulls info@ / hello@ / contact@ / sales@ / team@ addresses for `domain` (or its subdomains) out of
 * public website HTML. $0, no enrichment provider involved. Personal addresses and other domains are ignored.
 * Returned in ROLE_INBOXES order, lowercase, de-duplicated.
 */
export function extractPublicEmails(html: string, domain: string): string[] {
  const root = domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#:].*$/, '');
  if (!root) return [];
  const text = decodeObfuscation(html);
  const found = new Set<string>();
  for (const m of text.matchAll(/([a-z0-9._%+-]+)@([a-z0-9.-]+\.[a-z]{2,})/gi)) {
    const local = m[1].toLowerCase();
    const host = m[2].toLowerCase().replace(/\.+$/, '');
    if (!(ROLE_INBOXES as readonly string[]).includes(local)) continue;
    if (host !== root && !host.endsWith(`.${root}`)) continue;
    found.add(`${local}@${host}`);
  }
  return [...found].sort((a, b) => {
    const ia = ROLE_INBOXES.indexOf(a.split('@')[0] as (typeof ROLE_INBOXES)[number]);
    const ib = ROLE_INBOXES.indexOf(b.split('@')[0] as (typeof ROLE_INBOXES)[number]);
    return ia - ib || a.localeCompare(b);
  });
}
