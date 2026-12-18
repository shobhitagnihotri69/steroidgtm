/**
 * AI-agnostic lead tools. The AI (Claude, Gemini, ChatGPT, Codex, Cursor, ...) is the judge; these tools fetch
 * evidence and store verdicts. Exposed through MCP (src/mcp.ts, stdio) and the hosted /api/mcp route, which
 * share one handler, so every client sees the same tools.
 *
 * Flow: buyer_rubric -> find_signals -> (AI judges each candidate) -> save_leads -> list_leads
 *       -> find_people / get_email for buyers worth contacting -> sequence_* (human approves every message).
 *
 * Sources and cost (checked live 2026-12-15):
 *   hackernews  HN Algolia search_by_date, stories + comments            $0, no key
 *   github      GitHub issue search (GITHUB_TOKEN optional, raises limit) $0
 *   reddit      Monid sft /free/reddit/search                             $0, MONID_API_KEY
 *   x           Monid sft /free/x/search (Google-indexed X posts)         $0, MONID_API_KEY
 *   linkedin    Monid scrapecreators /linkedin/search-posts                $0.00188/call, only within max_usd
 *   people      Monid sft /free/people/search-by-description, /free/linkedin/search, /free/people/enrich  $0
 * Monid's free sft tier: 50/hour and 200/day shared by its social tools, 300/day across all sft endpoints,
 * 30/day per people endpoint (per workspace).
 */
import { QUOTA, TTL, cached, quotaBlock, recordUsage } from './apiCache';
import { RUBRIC_MD, DEFAULT_BUYER_PHRASES, COMPETITOR_REPOS } from './buyerRubric';
import { classifyIntent, normalizeAuthor } from './intentFilter';
import { monidPost } from './monid';
import type { IntentTag, PipelineState, SignalLead } from './types';

export { RUBRIC_MD, DEFAULT_BUYER_PHRASES };

export type SignalSource = 'competitors' | 'launch_threads' | 'hackernews' | 'github' | 'reddit' | 'x' | 'linkedin';
export const ALL_SOURCES: SignalSource[] = ['competitors', 'launch_threads', 'hackernews', 'github', 'reddit', 'x', 'linkedin'];
export const FREE_SOURCES: SignalSource[] = ['competitors', 'launch_threads', 'hackernews', 'github', 'reddit', 'x'];

export const LINKEDIN_POSTS_USD = 0.00188;
/** Label used as the "phrase" for competitor-repo candidates. */
export const COMPETITOR_PHRASE = 'issue on a competitor repo';
/** Phrase recorded on comments pulled from sandbox launch threads on HN (the source ignores phrases). */
export const LAUNCH_THREAD_PHRASE = 'comment on a sandbox launch thread';
const TIMEOUT_MS = 20_000;

export interface Candidate {
  source: SignalSource;
  url: string;
  author: string;
  title: string;
  text: string;
  postedAt?: string;
  /** Thread/repo/subreddit the post sits in. */
  context?: string;
  likes?: number;
  comments?: number;
  /** Phrase that found it. */
  phrase: string;
  /** Rule-based hint from intentFilter.ts; the AI makes the real call. */
  hint: IntentTag | null;
  hintEvidence: string | null;
}

export interface SourceReport {
  source: SignalSource;
  phrase: string;
  status: 'ok' | 'empty' | 'error' | 'skipped';
  count: number;
  costUsd: number;
  /** True when the result came from the cache (no API call, no quota used). */
  cached?: boolean;
  detail?: string;
}

export type Verdict = 'buyer' | 'evaluator' | 'creator' | 'noise';
export const VERDICTS: Verdict[] = ['buyer', 'evaluator', 'creator', 'noise'];

/** SignalLead plus the AI's verdict. Extra fields persist in state.json / Redis as plain JSON. */
export type JudgedLead = Omit<SignalLead, 'source'> & {
  source: SignalLead['source'] | 'x' | 'linkedin';
  verdict?: Verdict;
  tier?: number;
  judgedBy?: string;
  judgedAt?: string;
  postedAt?: string;
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const s = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const n = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const o = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function stripHtml(html: string): string {
  return html
    .replace(/<p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#x2F;/g, '/')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
    .trim();
}

export function isoDaysAgo(days: number, now = new Date()): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

export function redditWindow(days: number): string {
  if (days <= 1) return 'yesterday';
  if (days <= 7) return 'this-week';
  if (days <= 31) return 'this-month';
  if (days <= 365) return 'this-year';
  return 'all-time';
}

export function linkedinWindow(days: number): string {
  if (days <= 1) return 'last-day';
  if (days <= 7) return 'last-week';
  if (days <= 31) return 'last-month';
  return 'last-year';
}

async function getJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'steroidgtm', ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
  return res.json();
}

function monidKey(): string | null {
  const k = process.env.MONID_API_KEY?.trim();
  return k && k !== 'monid_live_...' ? k : null;
}

/**
 * Monid calls have no timeout of their own and one hung Reddit search was seen to take the full 60 s, which killed
 * the whole Vercel sweep before it saved anything. Give up on a call after this long; the source reports an error.
 */
export const MONID_TIMEOUT_MS = 15_000;
/** With a deadline, findSignals returns at most this long after it, whatever is still running. */
export const HARD_STOP_MS = 10_000;
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Runs one Monid endpoint. A 404 from the free tools means "no match" and returns null. */
/** Like monidRun, but returns the output as-is (some providers, e.g. Apify actors, return a list). */
export async function monidRunRaw(provider: string, endpoint: string, input: { body?: unknown; queryParams?: unknown }): Promise<unknown> {
  const key = monidKey();
  if (!key) throw new Error('MONID_API_KEY is not set');
  try {
    const run = await withTimeout(monidPost<Record<string, unknown>>('/run', { provider, endpoint, input }, key), MONID_TIMEOUT_MS, endpoint);
    return run.output ?? null;
  } catch (err) {
    if (/\b404\b/.test(String(err))) return null;
    throw err;
  }
}

export async function monidRun(provider: string, endpoint: string, input: { body?: unknown; queryParams?: unknown }): Promise<Record<string, unknown> | null> {
  const key = monidKey();
  if (!key) throw new Error('MONID_API_KEY is not set');
  try {
    const run = await withTimeout(monidPost<Record<string, unknown>>('/run', { provider, endpoint, input }, key), MONID_TIMEOUT_MS, endpoint);
    return o(run.output);
  } catch (err) {
    if (/\b404\b/.test(String(err))) return null;
    throw err;
  }
}

const postsOf = (out: Record<string, unknown> | null): unknown[] => {
  if (!out) return [];
  for (const k of ['posts', 'items', 'results', 'data', 'people', 'profiles']) if (Array.isArray(out[k])) return out[k] as unknown[];
  return [];
};

// ---------------------------------------------------------------------------
// sources
// ---------------------------------------------------------------------------

type Raw = Omit<Candidate, 'hint' | 'hintEvidence' | 'phrase'>;

export async function searchHackerNews(phrase: string, days: number, limit: number): Promise<Raw[]> {
  const since = Math.floor(Date.now() / 1000) - days * 86_400;
  const url = `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(phrase)}&tags=(story,comment)&typoTolerance=false&numericFilters=created_at_i>${since}&hitsPerPage=${limit}`;
  const body = o(await getJson(url));
  return (Array.isArray(body.hits) ? body.hits : []).map((h) => {
    const x = o(h);
    const isComment = Boolean(x.comment_text);
    return {
      source: 'hackernews' as const,
      url: `https://news.ycombinator.com/item?id=${s(x.objectID)}`,
      author: s(x.author),
      title: s(x.title) || (isComment ? `Comment on: ${s(x.story_title)}` : ''),
      text: stripHtml(s(x.comment_text) || s(x.story_text)).slice(0, 1200),
      postedAt: s(x.created_at) || undefined,
      context: isComment ? s(x.story_title) : s(x.url) || undefined,
      likes: n(x.points),
      comments: n(x.num_comments),
    };
  });
}

export async function searchGitHubIssues(phrase: string, days: number, limit: number): Promise<Raw[]> {
  // Quoted: unquoted words match anywhere in any issue, which floods results with unrelated bugs.
  const q = `"${phrase.replace(/"/g, '')}" is:issue created:>${isoDaysAgo(days)}`;
  const token = process.env.GITHUB_TOKEN?.trim();
  const body = o(
    await getJson(`https://api.github.com/search/issues?q=${encodeURIComponent(q)}&sort=created&order=desc&per_page=${limit}`, {
      Accept: 'application/vnd.github+json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    })
  );
  return (Array.isArray(body.items) ? body.items : [])
    .map((i) => o(i))
    .filter((i) => o(i.user).type !== 'Bot')
    .map((i) => ({
      source: 'github' as const,
      url: s(i.html_url),
      author: s(o(i.user).login),
      title: s(i.title),
      text: s(i.body).slice(0, 1200),
      postedAt: s(i.created_at) || undefined,
      context: s(i.repository_url).replace('https://api.github.com/repos/', '') || undefined,
      comments: n(i.comments),
    }));
}

const STAFF = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/**
 * Issues opened by outsiders on competitor repos (COMPETITOR_REPOS) in the window. Two GitHub calls return up to
 * 200 issues, grouped by author (one candidate per person, latest issue first, other titles listed) so a
 * prolific bug-filer counts once. Staff and bots are dropped. Candidates keep source "github".
 */
export async function searchCompetitorIssues(_phrase: string, days: number, _limit: number): Promise<Raw[]> {
  const token = process.env.GITHUB_TOKEN?.trim();
  const groups = [COMPETITOR_REPOS.slice(0, 6), COMPETITOR_REPOS.slice(6)].filter((g) => g.length);
  const items: Record<string, unknown>[] = [];
  for (const g of groups) {
    const q = `${g.map((r) => `repo:${r}`).join(' ')} is:issue created:>${isoDaysAgo(days)}`;
    const body = o(
      await getJson(`https://api.github.com/search/issues?q=${encodeURIComponent(q)}&sort=created&order=desc&per_page=100`, {
        Accept: 'application/vnd.github+json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      })
    );
    if (Array.isArray(body.items)) items.push(...body.items.map((i) => o(i)));
  }
  const byAuthor = new Map<string, Record<string, unknown>[]>();
  for (const i of items) {
    const user = o(i.user);
    if (user.type === 'Bot' || STAFF.has(s(i.author_association))) continue;
    const login = s(user.login);
    if (!login || /\[bot\]$/.test(login)) continue;
    const list = byAuthor.get(login) ?? [];
    list.push(i);
    byAuthor.set(login, list);
  }
  return [...byAuthor.entries()].map(([login, list]) => {
    list.sort((a, b) => Date.parse(s(b.created_at)) - Date.parse(s(a.created_at)));
    const top = list[0];
    const repoOf = (i: Record<string, unknown>) => s(i.repository_url).replace('https://api.github.com/repos/', '');
    const others = list.slice(1, 6).map((i) => `- ${s(i.title)} (${repoOf(i)})`);
    return {
      source: 'github' as const,
      url: s(top.html_url),
      author: login,
      title: s(top.title),
      text: (s(top.body).slice(0, 1000) + (others.length ? `\n\nAlso opened ${list.length - 1} more:\n${others.join('\n')}` : '')).trim(),
      postedAt: s(top.created_at) || undefined,
      context: `${repoOf(top)} (competitor repo)`,
      comments: n(top.comments),
    };
  });
}

/**
 * Comments under Hacker News launch threads for sandboxes / microVMs / agent infra (Launch HN, Show HN, product
 * posts with 10+ comments in the last 14 days). On 2026-12-16 every buyer-grade BoxLite lead found by research came
 * from these threads: people reply to a competitor's launch with their own setup, its limits and what they pay.
 * The launch author (competitor staff) is skipped. Free: HN Algolia needs no key.
 */
const THREAD_STORY_QUERIES = ['sandbox', 'sandboxes', 'microvm', 'firecracker', 'agent infrastructure', 'cloud for agents'];
const THREAD_TITLE_RE = /\b(sandbox(es)?|micro-?vms?|vms?|firecracker|agents?|isolat(e|ion)|computers? for)\b/i;
const THREAD_TOPIC_RE = /\b(sandbox(es|ing)?|micro-?vms?|firecracker|gvisor|bubblewrap|kata|e2b|daytona|modal|sprites|fly machines|docker|untrusted|self[- ]?host(ed|ing)?|claude code|codex|vps|ec2|kvm|libvirt|isolat(e|ed|ion)|cold start|pricing|per[- ](customer|tenant|user))\b/i;

export async function searchLaunchThreads(_phrase: string, days: number, limit: number): Promise<Raw[]> {
  const since = Math.floor(Date.now() / 1000) - Math.min(days, 14) * 86_400;
  const stories = new Map<string, Record<string, unknown>>();
  for (const q of THREAD_STORY_QUERIES) {
    const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}&tags=story&typoTolerance=false&numericFilters=created_at_i>${since},num_comments>10&hitsPerPage=20`;
    const body = o(await getJson(url));
    for (const h of Array.isArray(body.hits) ? body.hits : []) {
      const x = o(h);
      const id = s(x.objectID);
      if (id && !stories.has(id) && THREAD_TITLE_RE.test(s(x.title))) stories.set(id, x);
    }
  }
  const top = [...stories.values()].sort((a, b) => (n(b.num_comments) ?? 0) - (n(a.num_comments) ?? 0)).slice(0, Math.max(3, Math.min(limit, 8)));
  const out: Raw[] = [];
  for (const story of top) {
    const item = o(await getJson(`https://hn.algolia.com/api/v1/items/${s(story.objectID)}`));
    const launcher = s(item.author);
    const title = s(item.title) || s(story.title);
    const flat: Record<string, unknown>[] = [];
    const walk = (node: Record<string, unknown>) => {
      for (const c of Array.isArray(node.children) ? node.children : []) {
        const child = o(c);
        flat.push(child);
        walk(child);
      }
    };
    walk(item);
    let kept = 0;
    for (const c of flat) {
      const author = s(c.author);
      const text = stripHtml(s(c.text));
      if (!author || author === launcher || !text || !THREAD_TOPIC_RE.test(text)) continue;
      out.push({
        source: 'hackernews' as const,
        url: `https://news.ycombinator.com/item?id=${s(c.id)}`,
        author,
        title: `Comment on: ${title}`,
        text: text.slice(0, 1200),
        postedAt: s(c.created_at) || undefined,
        context: `${title} (launch thread)`,
        comments: Array.isArray(c.children) ? c.children.length : 0,
      });
      if (++kept >= 40) break;
    }
  }
  return out;
}

const authorOf = (v: unknown): string => {
  const a = o(v);
  return s(a.handle) || s(a.username) || s(a.name) || s(a.displayName) || s(v);
};

export async function searchReddit(phrase: string, days: number, limit: number): Promise<Raw[]> {
  const out = await monidRun('sft', '/free/reddit/search', { body: { query: phrase, limit, postedWithin: redditWindow(days) } });
  return postsOf(out).map((p) => {
    const x = o(p);
    return {
      source: 'reddit' as const,
      url: s(x.url),
      author: authorOf(x.author),
      title: s(x.title),
      text: s(x.text).slice(0, 1200),
      postedAt: s(x.postedAt) || undefined,
      context: x.subreddit ? `r/${s(x.subreddit)}` : undefined,
      likes: n(x.likes),
      comments: n(x.comments),
    };
  });
}

export async function searchX(phrase: string, days: number, limit: number): Promise<Raw[]> {
  const out = await monidRun('sft', '/free/x/search', { body: { query: `${phrase} after:${isoDaysAgo(days)}`, limit } });
  return postsOf(out).map((p) => {
    const x = o(p);
    const text = s(x.text);
    return {
      source: 'x' as const,
      url: s(x.url),
      author: authorOf(x.author),
      title: text.split('\n')[0].slice(0, 140),
      text: text.slice(0, 1200),
      postedAt: s(x.postedAt) || undefined,
      likes: n(x.likes),
      comments: n(x.comments),
    };
  });
}

export async function searchLinkedInPosts(phrase: string, days: number, limit: number): Promise<Raw[]> {
  const out = await monidRun('scrapecreators', '/linkedin/search-posts', { queryParams: { query: phrase, date_posted: linkedinWindow(days) } });
  return postsOf(out)
    .slice(0, limit)
    .map((p) => {
      const x = o(p);
      const text = s(x.description) || s(x.text);
      return {
        source: 'linkedin' as const,
        url: s(x.url),
        author: authorOf(x.author),
        title: s(x.title) || text.split('\n')[0].slice(0, 140),
        text: text.slice(0, 1200),
        postedAt: s(x.datePublished) || s(x.postedAt) || undefined,
        likes: n(x.likeCount),
        comments: n(x.commentCount),
      };
    });
}

const SEARCHERS: Record<SignalSource, (p: string, d: number, l: number) => Promise<Raw[]>> = {
  competitors: searchCompetitorIssues,
  launch_threads: searchLaunchThreads,
  hackernews: searchHackerNews,
  github: searchGitHubIssues,
  reddit: searchReddit,
  x: searchX,
  linkedin: searchLinkedInPosts,
};
const COST: Record<SignalSource, number> = { competitors: 0, launch_threads: 0, hackernews: 0, github: 0, reddit: 0, x: 0, linkedin: LINKEDIN_POSTS_USD };
const NEEDS_MONID = new Set<SignalSource>(['reddit', 'x', 'linkedin']);
/** Monid free social tools share one 50/hour, 200/day pool. */
const SOCIAL_QUOTA = new Set<SignalSource>(['reddit', 'x']);

/**
 * Parallel calls per source. LinkedIn stays at 1 so the max_usd budget is exact. GitHub search allows
 * 10/min unauthenticated (30/min with GITHUB_TOKEN), enforced by the window gate in findSignals.
 */
// Reddit and X at 5: a sweep's 10 phrases finish in two rounds, inside Vercel's 60 s limit even with slow calls.
const CONCURRENCY: Record<SignalSource, number> = { competitors: 1, launch_threads: 1, hackernews: 4, github: 3, reddit: 5, x: 5, linkedin: 1 };

/** Allows at most `max` starts per `windowMs`; callers wait for a free slot. */
export class RateGate {
  private starts: number[] = [];
  constructor(private max: number, private windowMs: number, private sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))) {}
  async acquire(): Promise<void> {
    for (;;) {
      const now = Date.now();
      this.starts = this.starts.filter((t) => now - t < this.windowMs);
      if (this.starts.length < this.max) {
        this.starts.push(now);
        return;
      }
      await this.sleep(this.starts[0] + this.windowMs - now + 50);
    }
  }
}

/** Runs fn over items with at most `limit` in flight; results keep input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** One GitHub search limiter per process, so back-to-back find_signals calls (a sweep runs two) share the limit. */
let ghGate: { gate: RateGate; authed: boolean } | null = null;
function sharedGithubGate(): RateGate {
  const authed = Boolean(process.env.GITHUB_TOKEN?.trim());
  if (!ghGate || ghGate.authed !== authed) ghGate = { gate: new RateGate(authed ? 28 : 9, 60_000), authed };
  return ghGate.gate;
}

export interface FindSignalsInput {
  phrases?: string[];
  sources?: SignalSource[];
  days?: number;
  limit?: number;
  maxUsd?: number;
  /** epoch ms: calls not started by then are skipped (not cached), so a serverless sweep can still save in time. */
  deadline?: number;
  /** Shuffle phrase order, so repeated time-limited calls cover different phrases. */
  shuffle?: boolean;
}

/** Thrown inside the cache loader to skip a call without caching anything. */
class SkipError extends Error {}

export interface FindSignalsResult {
  candidates: Candidate[];
  reports: SourceReport[];
  spentUsd: number;
  skippedKnown: number;
  skippedNegative: number;
}

/**
 * Collects raw candidates from every requested source for every phrase. Free sources always run; a paid source
 * runs only while its cost fits in maxUsd (default 0). Candidates already saved as leads, or written by a
 * negative author, are left out. Nothing is scored here: the calling AI judges with the buyer rubric.
 */
export async function findSignals(state: PipelineState, input: FindSignalsInput = {}): Promise<FindSignalsResult> {
  const phrases = (input.phrases?.length ? input.phrases : DEFAULT_BUYER_PHRASES).map((p) => p.trim()).filter(Boolean).slice(0, 12);
  if (input.shuffle) {
    for (let i = phrases.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [phrases[i], phrases[j]] = [phrases[j], phrases[i]];
    }
  }
  const outOfTime = () => input.deadline !== undefined && Date.now() > input.deadline;
  const sources = (input.sources?.length ? input.sources : FREE_SOURCES).filter((x) => ALL_SOURCES.includes(x));
  const days = Math.min(Math.max(Math.round(input.days ?? 30), 1), 365);
  const limit = Math.min(Math.max(Math.round(input.limit ?? 5), 1), 10);
  let budget = Math.max(0, input.maxUsd ?? 0);

  const known = new Set([...(state.leads ?? []).map((l) => l.url), ...seenUrls(state)]);
  const negative = new Set(negativeAuthors(state).map((a) => normalizeAuthor(a)));
  const cutoff = Date.now() - days * 86_400_000;
  const reports: SourceReport[] = [];
  const byUrl = new Map<string, Candidate>();
  let spent = 0;
  let skippedKnown = 0;
  let skippedNegative = 0;

  const githubGate = sharedGithubGate();

  /** One (source, phrase) search: cache first, then quota and budget checks, then the API. */
  const runOne = async (source: SignalSource, phrase: string): Promise<{ report: SourceReport; raw: Raw[] }> => {
    const cost = COST[source];
    const key = `search:${source}:${phrase.toLowerCase()}:${days}:${limit}`;
    if (NEEDS_MONID.has(source) && !monidKey()) return { report: { source, phrase, status: 'skipped', count: 0, costUsd: 0, detail: 'set MONID_API_KEY' }, raw: [] };
    const ttl = cost > 0 ? TTL.paidSearch : TTL.freeSearch;
    try {
      let charged = 0;
      const { value: raw, hit } = await cached<Raw[]>(key, ttl, async () => {
        if (outOfTime()) throw new SkipError('out of time for this call; next sweep');
        if (cost > budget + 1e-9) throw new SkipError(`costs $${cost}/call; max_usd left $${budget.toFixed(4)}`);
        if (SOCIAL_QUOTA.has(source)) {
          const block = quotaBlock('social', QUOTA.social);
          if (block) throw new SkipError(block);
          recordUsage('social');
        }
        if (source === 'github') await githubGate.acquire();
        if (source === 'competitors') {
          await githubGate.acquire();
          await githubGate.acquire();
        }
        if (outOfTime()) throw new SkipError('out of time for this call; next sweep'); // the GitHub gate can wait a minute
        budget -= cost;
        charged = cost;
        return SEARCHERS[source](phrase, days, limit);
      });
      spent += charged;
      return { report: { source, phrase, status: raw.length ? 'ok' : 'empty', count: 0, costUsd: charged, ...(hit ? { cached: true } : {}) }, raw };
    } catch (err) {
      if (err instanceof SkipError) return { report: { source, phrase, status: 'skipped', count: 0, costUsd: 0, detail: err.message }, raw: [] };
      return { report: { source, phrase, status: 'error', count: 0, costUsd: 0, detail: err instanceof Error ? err.message.slice(0, 160) : String(err) }, raw: [] };
    }
  };

  // Sources run in parallel; each source runs its phrases with its own concurrency limit.
  // The competitor-repo source ignores phrases: one run covers every repo.
  const phrasesFor = (source: SignalSource) =>
    source === 'competitors' ? [COMPETITOR_PHRASE] : source === 'launch_threads' ? [LAUNCH_THREAD_PHRASE] : phrases;
  // Hard stop: a search still running HARD_STOP_MS after the deadline (a GitHub rate-gate wait, a slow multi-page
  // source) is reported as skipped, so findSignals returns and a serverless sweep can save what it has.
  const bounded = (source: SignalSource, phrase: string): Promise<{ report: SourceReport; raw: Raw[] }> => {
    if (input.deadline === undefined) return runOne(source, phrase);
    const left = Math.max(0, input.deadline + HARD_STOP_MS - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = new Promise<{ report: SourceReport; raw: Raw[] }>((resolve) => {
      timer = setTimeout(() => resolve({ report: { source, phrase, status: 'skipped', count: 0, costUsd: 0, detail: 'out of time for this call; next sweep' }, raw: [] }), left);
    });
    return Promise.race([runOne(source, phrase), stop]).finally(() => clearTimeout(timer));
  };
  const perSource = await Promise.all(sources.map((source) => mapLimit(phrasesFor(source), CONCURRENCY[source], (phrase) => bounded(source, phrase))));

  // Filtering happens after the cache, so a cached result still respects new leads, seen URLs and negatives.
  for (const results of perSource) {
    for (const { report, raw } of results) {
      let added = 0;
      for (const r of raw) {
        if (!r.url) continue;
        if (r.postedAt && Date.parse(r.postedAt) < cutoff) continue;
        if (known.has(r.url)) {
          skippedKnown++;
          continue;
        }
        if (r.author && negative.has(normalizeAuthor(r.author))) {
          skippedNegative++;
          continue;
        }
        if (byUrl.has(r.url)) continue;
        if (!hasWords(`${r.title} ${r.text}`)) continue; // e.g. an X post that is only a t.co link: nothing to judge
        const hint = classifyIntent({ source: r.source, author: r.author, title: r.title, snippet: r.text }, state.config);
        byUrl.set(r.url, { ...r, phrase: report.phrase, hint: hint.tag, hintEvidence: hint.evidence });
        added++;
      }
      report.count = added;
      reports.push(report);
    }
  }

  const candidates = [...byUrl.values()].sort((a, b) => Date.parse(b.postedAt ?? '0') - Date.parse(a.postedAt ?? '0'));
  return { candidates, reports, spentUsd: Number(spent.toFixed(5)), skippedKnown, skippedNegative };
}

/** True when the text has something to judge besides links. */
export function hasWords(text: string): boolean {
  return text.replace(/https?:\/\/\S+/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().length >= 15;
}

const SEEN_CAP = 3000;
type WithSeen = PipelineState & { seenUrls?: string[]; learnedNegativeAuthors?: string[] };

/**
 * Configured negative authors (radar.config.json, owned by the user) plus the ones learned from creator verdicts.
 * Learned ones live on state (data/state.json locally, Redis when hosted), never in the tracked config file.
 */
export function negativeAuthors(state: PipelineState): string[] {
  return [...(state.config.negativeAuthors ?? []), ...((state as WithSeen).learnedNegativeAuthors ?? [])];
}

/** URLs judged creator/noise. Kept on state (extra JSON field) so find_signals doesn't return them again. */
export function seenUrls(state: PipelineState): string[] {
  return (state as WithSeen).seenUrls ?? [];
}

function markSeen(state: PipelineState, url: string): void {
  const st = state as WithSeen;
  const list = (st.seenUrls ??= []);
  if (!list.includes(url)) list.push(url);
  if (list.length > SEEN_CAP) list.splice(0, list.length - SEEN_CAP);
}

export function formatCandidates(r: FindSignalsResult): string {
  const lines = [
    `${r.candidates.length} new candidates (skipped ${r.skippedKnown} already judged, ${r.skippedNegative} from negative authors). Spent $${r.spentUsd}; ${r.reports.filter((x) => x.cached).length} of ${r.reports.length} searches served from cache.`,
    'Judge each one with the buyer rubric (buyer_rubric tool), then call save_leads with every verdict, creators and noise included.',
    '',
  ];
  r.candidates.forEach((c, i) => {
    lines.push(`[${i + 1}] ${c.source} | ${c.author || '?'} | ${c.postedAt?.slice(0, 10) ?? 'no date'} | hint: ${c.hint ?? 'none'}`);
    lines.push(`    ${c.title}`);
    if (c.context) lines.push(`    in: ${c.context}`);
    if (c.text && c.text !== c.title) lines.push(`    ${c.text.replace(/\s+/g, ' ').slice(0, 400)}`);
    lines.push(`    ${c.url}`);
  });
  const problems = r.reports.filter((x) => x.status === 'error' || x.status === 'skipped');
  if (problems.length) {
    lines.push('', 'Source problems:');
    const seen = new Set<string>();
    for (const p of problems) {
      const key = `${p.source}:${p.status}:${p.detail}`;
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(`- ${p.source} ${p.status}: ${p.detail ?? ''}`);
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// verdicts
// ---------------------------------------------------------------------------

export interface VerdictInput {
  url: string;
  verdict: Verdict;
  score?: number;
  tier?: number;
  reason: string;
  source?: string;
  author?: string;
  title?: string;
  snippet?: string;
  posted_at?: string;
  judged_by?: string;
}

export interface SaveResult {
  saved: number;
  updated: number;
  negativeAuthorsAdded: string[];
  errors: string[];
}

/** 'web' = an account found on a public page (e.g. a competitor's customer case study), not a post. */
const LEAD_SOURCES = new Set(['reddit', 'youtube', 'tiktok', 'hackernews', 'github', 'jobs', 'x', 'linkedin', 'web']);

/**
 * Stores the AI's verdicts. buyer/evaluator become (or update) leads keyed by URL, keeping status, contact and
 * index. creator/noise are not stored as leads; their URLs are remembered (seenUrls) so find_signals doesn't
 * return them again, and creator authors join state.learnedNegativeAuthors (see negativeAuthors()).
 * An existing lead judged creator/noise is marked skipped.
 */
export function saveVerdicts(state: PipelineState, verdicts: VerdictInput[], now = new Date()): SaveResult {
  const res: SaveResult = { saved: 0, updated: 0, negativeAuthorsAdded: [], errors: [] };
  const leads = (state.leads ?? []) as JudgedLead[];
  state.leads = leads as SignalLead[];
  const negatives = ((state as WithSeen).learnedNegativeAuthors ??= []);
  const negSet = new Set(negativeAuthors(state).map((a) => normalizeAuthor(a)));
  let nextIndex = leads.reduce((m, l) => Math.max(m, l.index ?? 0), 0) + 1;

  for (const v of verdicts) {
    const url = s(v.url).trim();
    if (!url) {
      res.errors.push('a verdict without url was ignored');
      continue;
    }
    if (!VERDICTS.includes(v.verdict)) {
      res.errors.push(`${url}: verdict must be one of ${VERDICTS.join(', ')}`);
      continue;
    }
    const existing = leads.find((l) => l.url === url);
    const positive = v.verdict === 'buyer' || v.verdict === 'evaluator';
    const score = positive ? Math.min(10, Math.max(0, Math.round(v.score ?? 5))) : 0;
    const tier = positive && v.tier ? Math.min(5, Math.max(1, Math.round(v.tier))) : undefined;
    const reason = s(v.reason).trim().slice(0, 500) || '(no reason given)';
    const judged = { verdict: v.verdict, tier, intentScore: score, intentReason: reason, judgedBy: s(v.judged_by) || 'ai', judgedAt: now.toISOString() };

    if (!positive) {
      markSeen(state, url);
      // Only creators are blocked for good; an off-topic (noise) author may post a real need later.
      const author = v.verdict === 'creator' ? s(v.author || existing?.author).trim() : '';
      if (author && !negSet.has(normalizeAuthor(author))) {
        negSet.add(normalizeAuthor(author));
        negatives.push(author);
        res.negativeAuthorsAdded.push(author);
      }
      if (existing) {
        Object.assign(existing, judged, { status: 'skipped' as const });
        res.updated++;
      }
      continue;
    }

    if (existing) {
      Object.assign(existing, judged);
      if (v.posted_at) existing.postedAt = v.posted_at;
      res.updated++;
      continue;
    }

    const source = s(v.source).trim();
    if (!LEAD_SOURCES.has(source) || !s(v.title).trim()) {
      res.errors.push(`${url}: a new lead needs source (${[...LEAD_SOURCES].join('/')}) and title`);
      continue;
    }
    const lead: JudgedLead = {
      id: `lead_${now.getTime().toString(36)}_${nextIndex}`,
      index: nextIndex++,
      source: source as JudgedLead['source'],
      author: s(v.author).trim(),
      title: s(v.title).trim().slice(0, 300),
      snippet: s(v.snippet).trim().slice(0, 1200),
      url,
      draftReply: '',
      draftLinkedInDm: '',
      status: 'new',
      createdAt: now.toISOString(),
      postedAt: v.posted_at || undefined,
      ...judged,
    };
    leads.push(lead);
    res.saved++;
  }
  // Judged items leave the inbox (src/lib/inbox.ts), whoever judged them.
  const judgedUrls = new Set(verdicts.map((v) => s(v.url).trim()));
  const withInbox = state as PipelineState & { inbox?: Array<{ url: string }> };
  if (withInbox.inbox) withInbox.inbox = withInbox.inbox.filter((i) => !judgedUrls.has(i.url));
  return res;
}

export function listJudgedLeads(state: PipelineState, opts: { verdict?: Verdict; minScore?: number; limit?: number } = {}): JudgedLead[] {
  const leads = ((state.leads ?? []) as JudgedLead[]).filter(
    (l) => l.status !== 'skipped' && (!opts.verdict || l.verdict === opts.verdict) && (l.intentScore ?? 0) >= (opts.minScore ?? 0)
  );
  leads.sort((a, b) => (b.intentScore ?? 0) - (a.intentScore ?? 0) || Date.parse(b.postedAt ?? b.createdAt) - Date.parse(a.postedAt ?? a.createdAt));
  return leads.slice(0, Math.min(Math.max(opts.limit ?? 25, 1), 200));
}

export function formatLeads(leads: JudgedLead[]): string {
  if (!leads.length) return 'No leads yet. Run find_signals, judge the candidates, then save_leads.';
  return leads
    .map((l) => {
      const who = [l.author, l.linkedinProfile?.company].filter(Boolean).join(' @ ');
      const contact = l.contact?.email ? ` | email: ${l.contact.email}` : '';
      return `#${l.index} [${l.intentScore}/10 ${l.verdict ?? 'unjudged'}${l.tier ? ` t${l.tier}` : ''}] ${l.source} | ${who} | ${(l.postedAt ?? l.createdAt).slice(0, 10)} | ${l.status}${contact}\n    ${l.title}\n    why: ${l.intentReason}\n    ${l.url}`;
    })
    .join('\n');
}

// ---------------------------------------------------------------------------
// people (Monid Free People API, the API behind findpeople.so)
// ---------------------------------------------------------------------------

/** Checks and records the per-endpoint free people quota around one Monid call. */
async function metered<T>(endpoint: string, fn: () => Promise<T>): Promise<T> {
  const bucket = `people:${endpoint}`;
  const block = quotaBlock(bucket, QUOTA.people);
  if (block) throw new Error(block);
  recordUsage(bucket);
  return fn();
}

export interface Person {
  name: string;
  title?: string;
  headline?: string;
  company?: string;
  location?: string;
  linkedinUrl?: string;
}

const personOf = (p: unknown): Person => {
  const x = o(p);
  return {
    name: s(x.name) || [s(x.firstName), s(x.lastName)].filter(Boolean).join(' '),
    title: s(x.title) || undefined,
    headline: s(x.headline) || undefined,
    company: s(x.company) || s(o(x.company).name) || undefined,
    location: s(x.location) || undefined,
    linkedinUrl: s(x.linkedinUrl) || s(x.url) || undefined,
  };
};

export async function findPeople(q: { description?: string; title?: string; company?: string; location?: string; keywords?: string; limit?: number }): Promise<Person[]> {
  const limit = Math.min(Math.max(Math.round(q.limit ?? 5), 1), 10);
  let endpoint: string;
  let body: Record<string, unknown>;
  if (q.description?.trim()) {
    endpoint = '/free/people/search-by-description';
    body = { description: q.description.trim(), limit };
  } else {
    endpoint = '/free/linkedin/search';
    body = { limit };
    for (const k of ['title', 'company', 'location', 'keywords'] as const) if (q[k]?.trim()) body[k] = q[k]!.trim();
    if (Object.keys(body).length === 1) throw new Error('give a description, or at least one of title, company, location, keywords');
  }
  const { value } = await cached(`people:${endpoint}:${JSON.stringify(body).toLowerCase()}`, TTL.people, () => metered(endpoint, () => monidRun('sft', endpoint, { body })));
  return postsOf(value).map(personOf);
}

export interface EmailResult {
  email: string | null;
  verified: boolean;
  employer?: { name?: string; domain?: string };
}

export async function getWorkEmail(q: { linkedin_url?: string; first_name?: string; last_name?: string; company_domain?: string }): Promise<EmailResult> {
  let body: Record<string, unknown>;
  if (q.linkedin_url?.trim()) body = { url: q.linkedin_url.trim() };
  else if (q.first_name?.trim() && q.last_name?.trim() && q.company_domain?.trim())
    body = { firstName: q.first_name.trim(), lastName: q.last_name.trim(), companyDomain: q.company_domain.trim() };
  else throw new Error('give linkedin_url, or first_name + last_name + company_domain');
  // Misses are cached too: Monid counts a miss against the 30/day limit.
  const { value: out } = await cached(`email:${JSON.stringify(body).toLowerCase()}`, TTL.email, () =>
    metered('/free/people/enrich', () => monidRun('sft', '/free/people/enrich', { body }))
  );
  if (!out) return { email: null, verified: false };
  const emp = o(out.employer);
  return {
    email: s(out.email) || null,
    verified: out.verified === true,
    employer: Object.keys(emp).length ? { name: s(emp.name) || undefined, domain: s(emp.domain) || undefined } : undefined,
  };
}

/** Public LinkedIn profile via Monid's free sft endpoint. null when the profile doesn't exist. */
export async function linkedinProfile(url: string): Promise<Record<string, unknown> | null> {
  return monidRun('sft', '/free/linkedin/enrich', { body: { url } });
}

/** Public X profile via Monid's free sft endpoint. null when the account doesn't exist. */
export async function xProfile(handle: string): Promise<Record<string, unknown> | null> {
  return monidRun('sft', '/free/x/profile', { body: { handle } });
}

/** Monid wallet balance in USD (GET /v1/wallet/balance is free). null when no key or the call fails. */
export async function monidWalletUsd(): Promise<number | null> {
  const key = monidKey();
  if (!key) return null;
  try {
    const base = (process.env.MONID_API_BASE_URL?.trim() || 'https://api.monid.ai').replace(/\/+$/, '');
    const res = await fetch(`${base}/v1/wallet/balance`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const v = o(o(await res.json()).balance).value;
    return typeof v === 'number' ? v : null;
  } catch {
    return null;
  }
}
