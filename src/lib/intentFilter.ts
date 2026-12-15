/**
 * Octolens-style intent tagging + noise filter for raw signals.
 *
 * Tags (first match wins, in this order):
 *   self_promo         creator / marketing content ("like and subscribe", "link in bio", "my course", generic
 *                      YouTube/TikTok explainers). Dropped by default.
 *   buy_intent         actively looking for / switching to a tool ("looking for", "alternative to", "recommend").
 *   bug_report         something is broken ("keeps crashing", "timeout", "error", "doesn't work").
 *   competitor_mention names a configured competitor without the above.
 *   question           any other question.
 * Nothing matched -> tag null (kept, just untagged). Rules are plain regexes, so every tag can cite the phrase
 * that triggered it; nothing is guessed by a model.
 *
 * Negative filters (config.negativeAuthors / negativeTerms) always drop, whatever the tag.
 */
import type { IntentTag, RadarConfig } from './types';

export interface TaggableSignal {
  source: string;
  author: string;
  title: string;
  snippet: string;
}

export interface IntentResult {
  tag: IntentTag | null;
  /** The phrase or competitor that triggered the tag, for the evidence trail. */
  evidence: string | null;
}

export type DropReason = 'self_promo' | 'negative_author' | 'negative_term';

export interface FilterOutcome<T> {
  kept: Array<T & { intentTag?: IntentTag }>;
  dropped: Array<{ signal: T; reason: DropReason; evidence: string }>;
}

const CREATOR_SOURCES = new Set(['youtube', 'tiktok']);

/** Promo phrasing on any platform. */
const SELF_PROMO_ANY: RegExp[] = [
  /\blike (?:and|&) subscribe\b/,
  /\bsmash (?:that|the) (?:like|subscribe)\b/,
  /\bsubscribe (?:to|for) (?:my|our|more)\b/,
  /\blink in (?:my |the )?bio\b/,
  /\b(?:use|with) (?:my|code) (?:code|promo|discount)\b/,
  /\b(?:promo|discount|affiliate) (?:code|link)\b/,
  /\bmy (?:new )?(?:course|newsletter|ebook|cohort|masterclass)\b/,
  /\bjoin (?:my|our) (?:newsletter|discord|community|waitlist)\b/,
  /\bgiveaway\b/,
  /\bsponsored\b/,
  /\bcheck out my (?:channel|video|course|newsletter|blog)\b/,
];

/** Generic explainer content that only counts as noise on creator platforms. */
const CREATOR_EXPLAINER: RegExp[] = [
  /\bexplained\b/,
  /\bin (?:\d+|sixty|ninety) (?:seconds|minutes)\b/,
  /\b(?:full|complete|ultimate|beginner'?s?) (?:guide|tutorial|course)\b/,
  /\btop \d+\b/,
  /\bfor beginners\b/,
  /\bwatch (?:till|until|to) the end\b/,
  /\byou won'?t believe\b/,
  /#(?:shorts|fyp|foryou|viral)\b/,
];

const BUY_INTENT: RegExp[] = [
  /\blooking for (?:a|an|some)?\s*(?:\w+\s){0,3}?(?:alternative|tool|solution|sandbox|platform|service|provider|way)\b/,
  /\balternatives? to\b/,
  /\b(?:switch|switching|migrate|migrating|moving) (?:away )?from\b/,
  /\b(?:any|can (?:you|anyone)) recommend/,
  /\brecommendations? for\b/,
  /\bwhat (?:do|does) (?:you|everyone|people) use for\b/,
  /\b(?:evaluating|comparing) (?:options|vendors|tools|providers)\b/,
  /\bwilling to pay\b/,
  /\b(?:need|want) (?:a|an) (?:\w+\s){0,2}?(?:sandbox|tool|solution|alternative)\b/,
  /\b(?:too expensive|pricing is killing|bill is killing|killing us)\b/,
];

const BUG_REPORT: RegExp[] = [
  /\b(?:keeps?|kept) (?:crashing|failing|timing out|hanging|dying)\b/,
  /\b(?:crash(?:es|ed|ing)?|segfault|panic(?:ked|s)?|stack ?trace|traceback|exception)\b/,
  /\b(?:time(?:s|d)? out|timeout|timeouts|timing out)\b/,
  /\b(?:doesn'?t|does not|won'?t|isn'?t|is not|stopped) work(?:ing)?\b/,
  /\b(?:broken|regression|memory leak|oom|out of memory)\b/,
  /\berror(?:s)?:? /,
  /\bbug\b/,
];

const QUESTION: RegExp[] = [/\?/, /^(?:ask hn|how (?:do|does|can|to)|what|which|why|is there|has anyone|anyone)\b/];

function firstMatch(patterns: RegExp[], text: string): string | null {
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) return m[0].trim();
  }
  return null;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whole-word, case-insensitive phrase match ("fly" does not match "firefly"; "Fly.io" matches "fly"). */
function containsPhrase(text: string, phrase: string): boolean {
  const p = phrase.trim().toLowerCase();
  if (!p) return false;
  return new RegExp(`(?<![a-z0-9])${escapeRe(p)}(?![a-z0-9])`).test(text);
}

export function classifyIntent(signal: TaggableSignal, config: Pick<RadarConfig, 'competitors'> = { competitors: [] }): IntentResult {
  const text = `${signal.title}\n${signal.snippet}`.toLowerCase();

  const promo = firstMatch(SELF_PROMO_ANY, text) ?? (CREATOR_SOURCES.has(signal.source) ? firstMatch(CREATOR_EXPLAINER, text) : null);
  if (promo) return { tag: 'self_promo', evidence: promo };

  const buy = firstMatch(BUY_INTENT, text);
  if (buy) return { tag: 'buy_intent', evidence: buy };

  const bug = firstMatch(BUG_REPORT, text);
  if (bug) return { tag: 'bug_report', evidence: bug };

  const comp = config.competitors.find((c) => containsPhrase(text, c));
  if (comp) return { tag: 'competitor_mention', evidence: comp };

  const q = firstMatch(QUESTION, signal.title.toLowerCase()) ?? firstMatch(QUESTION, signal.snippet.toLowerCase());
  if (q) return { tag: 'question', evidence: q };

  return { tag: null, evidence: null };
}

/** "@Foo", "u/foo", "/u/Foo" -> "foo". */
export function normalizeAuthor(author: string): string {
  return author.trim().toLowerCase().replace(/^\/?u\//, '').replace(/^@/, '');
}

/**
 * Tags every signal and drops noise. Order: negative author -> negative term -> self_promo (unless
 * config.keepSelfPromo). Kept signals carry `intentTag` (omitted when untagged).
 */
export function filterSignals<T extends TaggableSignal>(
  signals: T[],
  config: Pick<RadarConfig, 'competitors' | 'negativeAuthors' | 'negativeTerms' | 'keepSelfPromo'>
): FilterOutcome<T> {
  const badAuthors = new Set((config.negativeAuthors ?? []).map(normalizeAuthor).filter(Boolean));
  const badTerms = (config.negativeTerms ?? []).map((t) => t.trim()).filter(Boolean);
  const out: FilterOutcome<T> = { kept: [], dropped: [] };

  for (const s of signals) {
    const author = normalizeAuthor(s.author);
    if (badAuthors.has(author)) {
      out.dropped.push({ signal: s, reason: 'negative_author', evidence: s.author });
      continue;
    }
    const text = `${s.title}\n${s.snippet}`.toLowerCase();
    const term = badTerms.find((t) => containsPhrase(text, t));
    if (term) {
      out.dropped.push({ signal: s, reason: 'negative_term', evidence: term });
      continue;
    }
    const { tag, evidence } = classifyIntent(s, { competitors: config.competitors ?? [] });
    if (tag === 'self_promo' && !config.keepSelfPromo) {
      out.dropped.push({ signal: s, reason: 'self_promo', evidence: evidence ?? '' });
      continue;
    }
    out.kept.push(tag ? { ...s, intentTag: tag } : { ...s });
  }
  return out;
}

/** "dropped 3 (self_promo 2, negative_term 1)" or "" when nothing was dropped. */
export function summarizeDrops<T>(dropped: FilterOutcome<T>['dropped']): string {
  if (dropped.length === 0) return '';
  const counts = new Map<DropReason, number>();
  for (const d of dropped) counts.set(d.reason, (counts.get(d.reason) ?? 0) + 1);
  return `dropped ${dropped.length} (${[...counts.entries()].map(([r, n]) => `${r} ${n}`).join(', ')})`;
}

export function tagCounts(leads: Array<{ intentTag?: IntentTag }>): Partial<Record<IntentTag, number>> {
  const out: Partial<Record<IntentTag, number>> = {};
  for (const l of leads) if (l.intentTag) out[l.intentTag] = (out[l.intentTag] ?? 0) + 1;
  return out;
}
