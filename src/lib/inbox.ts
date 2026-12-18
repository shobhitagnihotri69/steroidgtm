/**
 * The inbox: candidates found by sweeps (or find_signals) that nobody has judged yet. It lives on state
 * (data/state.json locally, Redis when hosted), so a sweep can run on a schedule and you, or any AI over MCP,
 * judge later. Items are ranked so judging time goes to the likeliest buyers first.
 */
import { COMPETITOR_NAMES, SWEEP_PHRASES } from './buyerRubric';
import { COMPETITOR_PHRASE, FREE_SOURCES, LAUNCH_THREAD_PHRASE, findSignals, seenUrls, type Candidate, type FindSignalsResult, type SignalSource } from './tools';
import type { PipelineState } from './types';

export interface InboxItem extends Candidate {
  foundAt: string;
  priority: number;
  /** Short labels explaining the priority, shown in the UI. */
  why: string[];
}

export const INBOX_CAP = 600;
type WithInbox = PipelineState & { inbox?: InboxItem[]; sweeps?: SweepLog[] };

export interface SweepLog {
  at: string;
  found: number;
  added: number;
  calls: number;
  cached: number;
  skipped: number;
  errors: number;
  spentUsd: number;
}

const competitorRe = new RegExp(`\\b(${COMPETITOR_NAMES.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i');
const NEED_RE = /\b(we need|we're looking|we are looking|looking for|any alternative|alternatives? to|too expensive|pricing|self[- ]host|on[- ]prem|our (vpc|cluster|infra)|in production|at scale|migrat(e|ing) (from|off)|cold start|latency|how do (you|i|we)|recommend)\b/i;

/** Without one of these words a post is not about agent sandboxes ("Daytona" the watch, "modal" the dialog). */
const CONTEXT_RE = /\b(sandbox(es|ing)?|micro-?vms?|firecracker|gvisor|code (execution|interpreter)|untrusted code|isolat(e|ed|ion)|agents?|agentic|llms?|containers?|self-host(ed)?)\b/i;
const SPAM_RE = /\b(replica|rolex|whatsapp|telegram|discount code|promo code|giveaway|casino|crypto airdrop|dm me|onlyfans|escort)\b/i;

/** 0-10 triage score. Not the rubric score: it only orders the queue; the judge decides. */
export function rankCandidate(c: Candidate, now = Date.now()): { priority: number; why: string[] } {
  const why: string[] = [];
  let p = 0;
  const text = `${c.title}\n${c.text}`;
  // People describing their own need (HN, Reddit, X, LinkedIn) are the audience; GitHub issues get no bonus.
  const fromCompetitorRepo = c.phrase === COMPETITOR_PHRASE;
  if (SPAM_RE.test(text)) return { priority: 0, why: ['spam'] };
  const onTopic = fromCompetitorRepo || CONTEXT_RE.test(text);
  if (c.source !== 'github') {
    p += 2;
    why.push('own words');
  } else if (fromCompetitorRepo) {
    why.push('competitor user'); // kept, but low weight: issue filers are not the main audience
  }
  const comp = fromCompetitorRepo ? null : text.match(competitorRe);
  if (comp) {
    p += 2;
    why.push(`names ${comp[1]}`);
  }
  const need = text.match(NEED_RE);
  if (need) {
    p += 2;
    why.push(`"${need[0].toLowerCase()}"`);
  }
  if (c.hint === 'buy_intent') {
    p += 2;
    why.push('buy intent');
  } else if (c.hint === 'question') {
    p += 1;
    why.push('question');
  } else if (c.hint === 'self_promo') {
    p -= 3;
    why.push('self-promo');
  }
  const ageDays = c.postedAt ? (now - Date.parse(c.postedAt)) / 86_400_000 : 99;
  if (ageDays <= 3) {
    p += 1;
    why.push('fresh');
  } else if (ageDays > 21) {
    p -= 1;
  }
  if ((c.comments ?? 0) + (c.likes ?? 0) >= 5) p += 1;
  if (!onTopic) {
    p = Math.min(p, 1);
    why.push('off-topic?');
  }
  if (fromCompetitorRepo) p = Math.min(p, 3); // low weight by design
  return { priority: Math.max(0, Math.min(10, p)), why };
}

export function getInbox(state: PipelineState): InboxItem[] {
  return ((state as WithInbox).inbox ??= []);
}

/** Drops items that were judged since they were added (saved as leads or marked seen elsewhere). */
export function pruneInbox(state: PipelineState): number {
  const known = new Set([...(state.leads ?? []).map((l) => l.url), ...seenUrls(state)]);
  const inbox = getInbox(state);
  const before = inbox.length;
  (state as WithInbox).inbox = inbox.filter((i) => !known.has(i.url));
  return before - getInbox(state).length;
}

export function addToInbox(state: PipelineState, candidates: Candidate[], now = new Date()): number {
  pruneInbox(state);
  const inbox = getInbox(state);
  const have = new Set(inbox.map((i) => i.url));
  let added = 0;
  for (const c of candidates) {
    if (have.has(c.url)) continue;
    have.add(c.url);
    inbox.push({ ...c, foundAt: now.toISOString(), ...rankCandidate(c, now.getTime()) });
    added++;
  }
  if (inbox.length > INBOX_CAP) {
    inbox.sort((a, b) => b.priority - a.priority || Date.parse(b.foundAt) - Date.parse(a.foundAt));
    inbox.length = INBOX_CAP;
  }
  return added;
}

export function removeFromInbox(state: PipelineState, urls: Iterable<string>): void {
  const drop = new Set(urls);
  const st = state as WithInbox;
  if (st.inbox) st.inbox = st.inbox.filter((i) => !drop.has(i.url));
}

export function listInbox(state: PipelineState, opts: { limit?: number; source?: string; minPriority?: number } = {}): InboxItem[] {
  return getInbox(state)
    .filter((i) => {
      if (i.priority < (opts.minPriority ?? 0)) return false;
      if (!opts.source) return true;
      if (opts.source === 'competitors') return i.phrase === COMPETITOR_PHRASE;
      if (opts.source === 'launch_threads') return i.phrase === LAUNCH_THREAD_PHRASE;
      return i.source === opts.source && i.phrase !== COMPETITOR_PHRASE && i.phrase !== LAUNCH_THREAD_PHRASE;
    })
    .sort((a, b) => b.priority - a.priority || Date.parse(b.postedAt ?? b.foundAt) - Date.parse(a.postedAt ?? a.foundAt))
    .slice(0, opts.limit ?? 200);
}

export function sweepLog(state: PipelineState): SweepLog[] {
  return (state as WithInbox).sweeps ?? [];
}

export interface SweepResult {
  log: SweepLog;
  inboxSize: number;
  problems: string[];
}

/**
 * One sweep: the whole phrase bank plus the competitor repos (low weight) across every free source, in two batches
 * (find_signals takes 12 phrases at a time). Everything found goes to the inbox. Free sources only; quota and
 * cache are handled by find_signals, so running it again within 3 h costs nothing and adds nothing.
 */
export async function sweep(
  load: () => Promise<PipelineState> | PipelineState,
  opts: { phrases?: string[]; sources?: SignalSource[]; days?: number; limit?: number; /** epoch ms: start no new batch after this */ deadline?: number } = {}
): Promise<{ candidates: Candidate[]; log: Omit<SweepLog, 'added'>; problems: string[] }> {
  const phrases = opts.phrases?.length ? opts.phrases : SWEEP_PHRASES;
  const sources = (opts.sources?.length ? opts.sources : FREE_SOURCES).filter((x) => FREE_SOURCES.includes(x));
  const batches: string[][] = [];
  for (let i = 0; i < phrases.length; i += 12) batches.push(phrases.slice(i, i + 12));
  const results: FindSignalsResult[] = [];
  for (const [i, batch] of batches.entries()) {
    if (i > 0 && opts.deadline && Date.now() > opts.deadline) break;
    // The competitor and launch-thread sources ignore phrases; run them with the first batch only.
    const src = i === 0 ? sources : sources.filter((x) => x !== 'competitors' && x !== 'launch_threads');
    results.push(await findSignals(await load(), { phrases: batch, sources: src, days: opts.days ?? 30, limit: opts.limit ?? 8, deadline: opts.deadline, shuffle: opts.deadline !== undefined }));
  }
  const byUrl = new Map<string, Candidate>();
  for (const r of results) for (const c of r.candidates) if (!byUrl.has(c.url)) byUrl.set(c.url, c);
  const reports = results.flatMap((r) => r.reports);
  const problems = [...new Set(reports.filter((r) => r.status === 'error' || r.status === 'skipped').map((r) => `${r.source}: ${r.detail ?? r.status}`))].slice(0, 6);
  return {
    candidates: [...byUrl.values()],
    problems,
    log: {
      at: new Date().toISOString(),
      found: byUrl.size,
      calls: reports.filter((r) => !r.cached && (r.status === 'ok' || r.status === 'empty')).length,
      cached: reports.filter((r) => r.cached).length,
      skipped: reports.filter((r) => r.status === 'skipped').length,
      errors: reports.filter((r) => r.status === 'error').length,
      spentUsd: results.reduce((a, r) => a + r.spentUsd, 0),
    },
  };
}

export function recordSweep(state: PipelineState, log: Omit<SweepLog, 'added'>, candidates: Candidate[]): SweepLog {
  const added = addToInbox(state, candidates);
  const full = { ...log, added };
  const st = state as WithInbox;
  (st.sweeps ??= []).push(full);
  if (st.sweeps.length > 60) st.sweeps.splice(0, st.sweeps.length - 60);
  return full;
}
