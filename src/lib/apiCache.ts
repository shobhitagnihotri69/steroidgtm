/**
 * Response cache + free-quota meter for the lead tools (src/lib/tools.ts).
 *
 * Why: the only cash cost is LinkedIn post search, but the free tiers are the real budget:
 *   Monid sft social tools (reddit, x, ...): 50/hour and 200/day per workspace
 *   Monid sft people tools: 30/day per endpoint, and a miss still counts
 * Re-running the same search (Claude, then Gemini, then the cron) should not spend them again.
 *
 * Stored in data/api-cache.json (gitignored data/; /tmp on Vercel), separate from state.json so it never
 * bloats the Redis state. Losing it only costs a few repeat calls. All reads/writes are best-effort.
 */
import fs from 'node:fs';
import path from 'node:path';

const DIR = process.env.VERCEL ? path.join('/tmp', 'steroidgtm') : path.join(process.cwd(), 'data');
const FILE = path.join(DIR, 'api-cache.json');
const MAX_ENTRIES = 400;

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/** TTLs: long enough to stop repeat spending, short enough that a daily run sees new posts. */
export const TTL = {
  freeSearch: 3 * HOUR,
  paidSearch: DAY,
  people: 7 * DAY,
  email: 30 * DAY,
};

/** Free-tier limits we stop just short of (Monid publishes 50/h and 200/day social, 30/day per people tool). */
export const QUOTA = {
  social: { hour: 48, day: 195 },
  people: { day: 29 },
};

interface Entry {
  at: number;
  ttl: number;
  value: unknown;
}

interface CacheFile {
  entries: Record<string, Entry>;
  /**
   * Monid free calls per bucket ("social" or a people endpoint), as "<ms>:<unique id>" so two calls in the same
   * millisecond (or from two processes) both count when copies are merged. Pruned to 24h.
   */
  usage: Record<string, string[]>;
}

/** In-process copy; merged with the file on every load/save so separate MCP processes (Claude, Gemini) share it. */
let mem: CacheFile = { entries: {}, usage: {} };

function readDisk(): CacheFile {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8')) as Partial<CacheFile>;
    return { entries: raw.entries ?? {}, usage: raw.usage ?? {} };
  } catch {
    return { entries: {}, usage: {} };
  }
}

const tsOf = (u: string | number): number => (typeof u === 'number' ? u : Number(u.split(':')[0]));
let seq = 0;

function merge(a: CacheFile, b: CacheFile): CacheFile {
  const entries = { ...a.entries };
  for (const [k, e] of Object.entries(b.entries)) if (!entries[k] || entries[k].at < e.at) entries[k] = e;
  const usage: Record<string, string[]> = {};
  for (const k of new Set([...Object.keys(a.usage), ...Object.keys(b.usage)])) {
    usage[k] = [...new Set([...(a.usage[k] ?? []), ...(b.usage[k] ?? [])])].sort((x, y) => tsOf(x) - tsOf(y));
  }
  return { entries, usage };
}

function load(): CacheFile {
  mem = merge(mem, readDisk());
  return mem;
}

function save(): void {
  const now = Date.now();
  mem = merge(readDisk(), mem);
  const live = Object.entries(mem.entries)
    .filter(([, e]) => now - e.at < e.ttl)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_ENTRIES);
  mem.entries = Object.fromEntries(live);
  for (const k of Object.keys(mem.usage)) mem.usage[k] = mem.usage[k].filter((u) => now - tsOf(u) < DAY);
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = `${FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(mem));
    fs.renameSync(tmp, FILE); // atomic: another process never reads a half-written file
  } catch {
    // best-effort
  }
}

/** For tests: forget the in-memory copy (and optionally the file). */
export function resetCache(deleteFile = false): void {
  mem = { entries: {}, usage: {} };
  if (deleteFile) fs.rmSync(FILE, { force: true });
}

export function cacheGet<T>(key: string): T | undefined {
  const e = load().entries[key];
  if (!e || Date.now() - e.at >= e.ttl) return undefined;
  return e.value as T;
}

export function cacheSet(key: string, value: unknown, ttl: number): void {
  load().entries[key] = { at: Date.now(), ttl, value };
  save();
}

/**
 * Returns the cached value, or runs fn and caches its result. Errors are never cached.
 * `hit` tells the caller whether an API call was avoided.
 */
export async function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<{ value: T; hit: boolean }> {
  const v = cacheGet<T>(key);
  if (v !== undefined) return { value: v, hit: true };
  const value = await fn();
  cacheSet(key, value, ttl);
  return { value, hit: false };
}

export function usageCount(bucket: string, windowMs: number, now = Date.now()): number {
  return (load().usage[bucket] ?? []).filter((u) => now - tsOf(u) < windowMs).length;
}

export function recordUsage(bucket: string, now = Date.now()): void {
  (load().usage[bucket] ??= []).push(`${now}:${process.pid}.${++seq}.${Math.random().toString(36).slice(2, 8)}`);
  save();
}

/** Null when a call is allowed, else a human reason (with when it frees up). */
export function quotaBlock(bucket: string, limits: { hour?: number; day?: number }, now = Date.now()): string | null {
  const times = (load().usage[bucket] ?? []).map(tsOf).filter((t) => now - t < DAY).sort((a, b) => a - b);
  if (limits.hour !== undefined) {
    const inHour = times.filter((t) => now - t < HOUR);
    if (inHour.length >= limits.hour) {
      const mins = Math.ceil((inHour[0] + HOUR - now) / 60_000);
      return `free ${bucket} quota: ${inHour.length}/${limits.hour} this hour; frees up in ~${mins} min`;
    }
  }
  if (limits.day !== undefined && times.length >= limits.day) {
    const hrs = Math.ceil((times[0] + DAY - now) / HOUR);
    return `free ${bucket} quota: ${times.length}/${limits.day} in 24h; frees up in ~${hrs} h`;
  }
  return null;
}

/** Snapshot for the dashboard: free-quota use per bucket and how many cached results are live. */
export function usageSnapshot(now = Date.now()): {
  social: { hour: number; day: number; limitHour: number; limitDay: number };
  people: Record<string, { day: number; limitDay: number }>;
  cacheEntries: number;
} {
  const f = load();
  const people: Record<string, { day: number; limitDay: number }> = {};
  for (const ep of ['/free/people/search-by-description', '/free/linkedin/search', '/free/people/enrich']) {
    people[ep] = { day: usageCount(`people:${ep}`, DAY, now), limitDay: QUOTA.people.day };
  }
  return {
    social: { hour: usageCount('social', HOUR, now), day: usageCount('social', DAY, now), limitHour: QUOTA.social.hour, limitDay: QUOTA.social.day },
    people,
    cacheEntries: Object.values(f.entries).filter((e) => now - e.at < e.ttl).length,
  };
}
