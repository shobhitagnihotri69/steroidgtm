/**
 * Pluggable GTM provider registry: one place to list, enable/disable and run signal / identity / enrich
 * providers, always cheapest first.
 *
 * runFreeFirst rules:
 * - Providers run in ascending costUsd order (ties keep registration order), so every $0 provider runs
 *   before any paid one.
 * - A paid provider only runs if its cost fits the remaining budget (`maxUsd`, default 0 = free only).
 * - Disabled or unavailable (missing key/config) providers are skipped and reported, never silently dropped.
 * - In "first" mode the run stops at the first hit, so a free hit means no paid call.
 *
 * Identity adapters answer only for their own platform (github-public for GitHub handles, etc.): a handle
 * on one site is never assumed to be the same person on another (see identity.ts).
 */
import fs from 'node:fs';
import { githubImports, jobBoards } from './buyerSources';
import { cleanHandle, linksFromText, monidFreeProfileLookup, type IdentitySource } from './identity';
import { monidPost, pickText, scanFreeSignals } from './monid';
import { lookupGitHubUser, scanGitHubRepos, scanHackerNews } from './public_signals';
import type { MonidTraceStep, RadarConfig } from './types';

export type ProviderCapability = 'signal' | 'identity' | 'enrich';

export interface ProviderSignal {
  source: string;
  author: string;
  title: string;
  snippet: string;
  url: string;
}

export interface ProviderIdentityHit {
  name?: string;
  company?: string;
  links: Record<string, string>;
  /** Where the data came from, for evidence trails. */
  url?: string;
}

export interface IdentityQuery {
  handle: string;
  source: IdentitySource;
}

export interface GtmProvider {
  id: string;
  name: string;
  /** Per-call list price in USD. 0 = free. */
  costUsd: number;
  capabilities: ProviderCapability[];
  enabled: boolean;
  /** False when a required key/config is missing. Defaults to available. */
  available?: () => boolean;
  /** Human hint shown when unavailable, e.g. "set MONID_API_KEY". */
  requires?: string;
  searchSignals?: (keywords: string[]) => Promise<ProviderSignal[]>;
  lookupIdentity?: (q: IdentityQuery) => Promise<ProviderIdentityHit | null>;
}

export type AttemptStatus = 'hit' | 'miss' | 'error' | 'skipped';

export interface ProviderAttempt {
  providerId: string;
  costUsd: number;
  status: AttemptStatus;
  detail?: string;
}

export interface RunResult<T> {
  results: Array<{ providerId: string; value: T }>;
  attempts: ProviderAttempt[];
  spentUsd: number;
}

type MethodFor<C extends ProviderCapability> = C extends 'signal' ? 'searchSignals' : C extends 'identity' ? 'lookupIdentity' : never;
const METHOD: Record<ProviderCapability, keyof GtmProvider | null> = { signal: 'searchSignals', identity: 'lookupIdentity', enrich: null };

function isHit(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

export class ProviderRegistry {
  private providers: GtmProvider[] = [];

  register(p: GtmProvider): this {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(p.id)) throw new Error(`invalid provider id "${p.id}"`);
    if (this.providers.some((x) => x.id === p.id)) throw new Error(`provider "${p.id}" is already registered`);
    if (!(p.costUsd >= 0)) throw new Error(`provider "${p.id}" needs costUsd >= 0`);
    this.providers.push(p);
    return this;
  }

  get(id: string): GtmProvider | undefined {
    return this.providers.find((p) => p.id === id);
  }

  /** Providers in run order: cheapest first, registration order for ties. Optionally filtered by capability. */
  list(capability?: ProviderCapability): GtmProvider[] {
    return this.providers
      .map((p, i) => ({ p, i }))
      .filter(({ p }) => !capability || p.capabilities.includes(capability))
      .sort((a, b) => a.p.costUsd - b.p.costUsd || a.i - b.i)
      .map(({ p }) => p);
  }

  /** Returns false if the id is unknown. */
  setEnabled(id: string, enabled: boolean): boolean {
    const p = this.get(id);
    if (!p) return false;
    p.enabled = enabled;
    return true;
  }

  /** Applies `config.disabledProviders`. */
  applyConfig(config: Pick<RadarConfig, 'disabledProviders'>): this {
    const off = new Set(config.disabledProviders ?? []);
    for (const p of this.providers) p.enabled = !off.has(p.id);
    return this;
  }

  disabledIds(): string[] {
    return this.providers.filter((p) => !p.enabled).map((p) => p.id);
  }

  /**
   * Runs every enabled provider with `capability`, $0 first.
   * mode 'first' (default): stop at the first hit. mode 'all': collect from every provider that fits the budget.
   */
  async runFreeFirst<C extends 'signal' | 'identity'>(
    capability: C,
    invoke: (p: GtmProvider & Required<Pick<GtmProvider, MethodFor<C>>>) => Promise<unknown>,
    opts: { mode?: 'first' | 'all'; maxUsd?: number; exclude?: string[] } = {}
  ): Promise<RunResult<C extends 'signal' ? ProviderSignal[] : ProviderIdentityHit>> {
    const mode = opts.mode ?? 'first';
    let remaining = opts.maxUsd ?? 0;
    const out: RunResult<never> = { results: [], attempts: [], spentUsd: 0 };
    const method = METHOD[capability];
    const excluded = new Set(opts.exclude ?? []);

    for (const p of this.list(capability).filter((x) => !excluded.has(x.id))) {
      const skip = (detail: string) => out.attempts.push({ providerId: p.id, costUsd: p.costUsd, status: 'skipped', detail });
      if (!p.enabled) {
        skip('disabled');
        continue;
      }
      if (!method || typeof p[method] !== 'function') {
        skip(`does not implement ${String(method)}`);
        continue;
      }
      if (p.available && !p.available()) {
        skip(`unavailable${p.requires ? ` (${p.requires})` : ''}`);
        continue;
      }
      if (p.costUsd > remaining + 1e-9) {
        skip(`$${p.costUsd} exceeds remaining budget $${remaining.toFixed(4)}`);
        continue;
      }
      try {
        const value = await invoke(p as never);
        remaining -= p.costUsd;
        out.spentUsd += p.costUsd;
        if (isHit(value)) {
          out.attempts.push({ providerId: p.id, costUsd: p.costUsd, status: 'hit' });
          (out.results as Array<{ providerId: string; value: unknown }>).push({ providerId: p.id, value });
          if (mode === 'first') break;
        } else {
          out.attempts.push({ providerId: p.id, costUsd: p.costUsd, status: 'miss' });
        }
      } catch (err) {
        // A failed call may still have been billed; count it to stay under budget.
        remaining -= p.costUsd;
        out.spentUsd += p.costUsd;
        out.attempts.push({ providerId: p.id, costUsd: p.costUsd, status: 'error', detail: err instanceof Error ? err.message : String(err) });
      }
    }
    out.spentUsd = Number(out.spentUsd.toFixed(6));
    return out as never;
  }

  /** Convenience: all signals from every enabled provider that fits the budget, free first. */
  searchSignals(keywords: string[], maxUsd = 0) {
    return this.runFreeFirst('signal', (p) => p.searchSignals(keywords), { mode: 'all', maxUsd });
  }

  /** Convenience: first identity hit, free first. */
  lookupIdentity(q: IdentityQuery, maxUsd = 0, exclude: string[] = []) {
    return this.runFreeFirst('identity', (p) => p.lookupIdentity(q), { mode: 'first', maxUsd, exclude });
  }

  isEnabled(id: string): boolean {
    return this.get(id)?.enabled ?? false;
  }
}

// ---------------------------------------------------------------------------
// Built-in $0 adapters
// ---------------------------------------------------------------------------

function monidKey(): string | null {
  const k = process.env.MONID_API_KEY?.trim();
  return k && k !== 'monid_live_...' ? k : null;
}

async function getJson<T>(url: string): Promise<T | null> {
  const res = await fetch(url, { headers: { 'User-Agent': 'steroidgtm' }, signal: AbortSignal.timeout(5000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
  return (await res.json()) as T;
}

function linksOf(text: string | undefined): Record<string, string> {
  const links: Record<string, string> = {};
  for (const l of linksFromText(text ?? '')) links[l.field] ??= l.url;
  return links;
}

function hitOrNull(h: ProviderIdentityHit): ProviderIdentityHit | null {
  return h.name || h.company || Object.keys(h.links).length > 0 ? h : null;
}

export const githubPublic = (): GtmProvider => ({
  id: 'github-public',
  name: 'GitHub public REST API',
  costUsd: 0,
  capabilities: ['signal', 'identity'],
  enabled: true,
  searchSignals: async (keywords) => (await scanGitHubRepos(keywords)).signals,
  lookupIdentity: async ({ handle, source }) => {
    if (source !== 'github') return null; // same-login on another site is not evidence
    const u = await lookupGitHubUser(handle);
    if (!u) return null;
    const links = linksOf([u.blog && (/^https?:\/\//.test(u.blog) ? u.blog : `https://${u.blog}`), u.bio].filter(Boolean).join(' '));
    if (u.twitterUsername) links.x = `https://x.com/${u.twitterUsername}`;
    const isOrg = u.type === 'Organization';
    return hitOrNull({
      name: isOrg ? undefined : u.name,
      company: isOrg ? u.name ?? u.login : u.company?.replace(/^@/, '').trim(),
      links,
      url: `https://github.com/${u.login ?? handle}`,
    });
  },
});

export const hnAlgolia = (): GtmProvider => ({
  id: 'hn-algolia',
  name: 'Hacker News (Algolia API)',
  costUsd: 0,
  capabilities: ['signal', 'identity'],
  enabled: true,
  searchSignals: async (keywords) => (await scanHackerNews(keywords)).signals,
  lookupIdentity: async ({ handle, source }) => {
    if (source !== 'hackernews') return null;
    const u = await getJson<{ username?: string; about?: string }>(`https://hn.algolia.com/api/v1/users/${encodeURIComponent(handle)}`);
    if (!u) return null;
    return hitOrNull({ links: linksOf(u.about), url: `https://news.ycombinator.com/user?id=${handle}` });
  },
});

export const redditJson = (): GtmProvider => ({
  id: 'reddit-json',
  name: 'Reddit public JSON',
  costUsd: 0,
  capabilities: ['signal', 'identity'],
  enabled: true,
  searchSignals: async (keywords) => {
    const q = keywords.slice(0, 2).join(' ') || 'ai sandbox';
    const data = await getJson<{ data?: { children?: Array<{ data?: Record<string, unknown> }> } }>(
      `https://www.reddit.com/search.json?q=${encodeURIComponent(q)}&sort=new&limit=5`
    );
    return (data?.data?.children ?? [])
      .map((c) => c.data ?? {})
      .filter((d) => typeof d.author === 'string' && d.author !== '[deleted]')
      .map((d) => ({
        source: 'reddit',
        author: `u/${d.author as string}`,
        title: pickText(d.title, 'reddit post').slice(0, 120),
        snippet: pickText(d.selftext, '').slice(0, 280),
        url: typeof d.permalink === 'string' ? `https://www.reddit.com${d.permalink}` : pickText(d.url, 'https://www.reddit.com'),
      }));
  },
  lookupIdentity: async ({ handle, source }) => {
    if (source !== 'reddit') return null;
    const u = await getJson<{ data?: { subreddit?: { public_description?: string } } }>(
      `https://www.reddit.com/user/${encodeURIComponent(cleanHandle(handle))}/about.json`
    );
    if (!u) return null;
    return hitOrNull({ links: linksOf(u.data?.subreddit?.public_description), url: `https://www.reddit.com/user/${cleanHandle(handle)}` });
  },
});

export const monidFree = (): GtmProvider => ({
  id: 'monid-free',
  name: 'Monid $0 endpoints (Reddit / YouTube / TikTok signals, profile lookups)',
  costUsd: 0,
  capabilities: ['signal', 'identity'],
  enabled: true,
  available: () => monidKey() !== null,
  requires: 'set MONID_API_KEY',
  searchSignals: async (keywords) => {
    // includePublic=false: github-public and hn-algolia already cover HN + GitHub.
    const { mode, rawLeads } = await scanFreeSignals(keywords, ['reddit', 'youtube', 'tiktok'], { includePublic: false });
    if (mode !== 'live') return []; // never surface demo rows as real signals
    return rawLeads
      .filter((l) => l.source === 'reddit' || l.source === 'youtube' || l.source === 'tiktok')
      .map((l) => ({ source: l.source, author: l.author, title: l.title, snippet: l.snippet, url: l.url }));
  },
  lookupIdentity: async ({ handle, source }) => {
    const key = monidKey();
    if (!key) return null;
    const traces: MonidTraceStep[] = [];
    const hit = await monidFreeProfileLookup(source, handle, key, traces);
    if (!hit) return null;
    const r = hit.row;
    return hitOrNull({
      name: pickText(r.fullName ?? r.full_name ?? r.name ?? r.displayName, '') || undefined,
      company: pickText(r.company ?? r.companyName, '').replace(/^@/, '') || undefined,
      links: linksOf([r.blog, r.website, r.url, r.bio, r.description].filter((v) => typeof v === 'string').join(' ')),
    });
  },
});

/**
 * findpeople.so = Monid's Free People API (findpeople.so redirects to monid.ai/lp/free-people-api; verified
 * 2026-12-15). Endpoints are Monid provider "sft", $0 within the free tier, called with MONID_API_KEY.
 * For an identity lookup by handle only one of them fits: X handles go to sft /free/x/profile (name, bio,
 * website). People search and work email live in src/lib/tools.ts (find_people / get_email MCP tools).
 * - Offline: FINDPEOPLE_MOCK_FILE points to a JSON file { "<source>:<handle>": { name, company, links } }
 *   that you supply. No data is ever invented.
 */
const FINDPEOPLE_SOURCES = new Set<IdentitySource>(['x']);

function monidKeyForPeople(): string | null {
  const k = process.env.MONID_API_KEY?.trim();
  return k && k !== 'monid_live_...' ? k : null;
}

export const findpeopleFree = (): GtmProvider => ({
  id: 'findpeople-free',
  name: 'findpeople.so / Monid Free People API (sft, free tier)',
  costUsd: 0,
  capabilities: ['identity'],
  enabled: true,
  available: () => Boolean(process.env.FINDPEOPLE_MOCK_FILE?.trim() || monidKeyForPeople()),
  requires: 'set MONID_API_KEY (or FINDPEOPLE_MOCK_FILE for offline tests)',
  lookupIdentity: async ({ handle, source }) => {
    const mockFile = process.env.FINDPEOPLE_MOCK_FILE?.trim();
    let raw: Record<string, unknown> | null = null;
    if (mockFile) {
      const all = JSON.parse(fs.readFileSync(mockFile, 'utf8')) as Record<string, Record<string, unknown>>;
      raw = all[`${source}:${cleanHandle(handle).toLowerCase()}`] ?? null;
    } else {
      if (!FINDPEOPLE_SOURCES.has(source)) return null;
      const key = monidKeyForPeople()!;
      try {
        const run = await monidPost<{ output?: Record<string, unknown> }>(
          '/run',
          { provider: 'sft', endpoint: '/free/x/profile', input: { body: { handle: cleanHandle(handle) } } },
          key
        );
        const p = run.output ?? {};
        const links: Record<string, string> = {};
        if (typeof p.url === 'string') links.x = p.url;
        if (typeof p.website === 'string' && p.website) links.website = p.website;
        Object.assign(links, linksOf(typeof p.bio === 'string' ? p.bio : ''));
        raw = { name: p.displayName ?? p.name, links };
      } catch (err) {
        if (/\b404\b/.test(String(err))) return null;
        throw err;
      }
    }
    if (!raw) return null;
    const links: Record<string, string> = {};
    if (raw.links && typeof raw.links === 'object') {
      for (const [k, v] of Object.entries(raw.links as Record<string, unknown>)) if (typeof v === 'string') links[k] = v;
    }
    return hitOrNull({
      name: pickText(raw.name ?? raw.fullName, '') || undefined,
      company: pickText(raw.company, '') || undefined,
      links,
    });
  },
});

export const BUILTIN_PROVIDER_IDS = ['github-public', 'hn-algolia', 'reddit-json', 'monid-free', 'findpeople-free', 'github-imports', 'job-boards'];

/** Registry with every built-in $0 adapter, with enable/disable applied from config. */
export function createDefaultRegistry(
  config?: Pick<RadarConfig, 'disabledProviders'> & Partial<Pick<RadarConfig, 'jobBoards' | 'competitorPackages'>>
): ProviderRegistry {
  const r = new ProviderRegistry()
    .register(githubPublic())
    .register(hnAlgolia())
    .register(redditJson())
    .register(monidFree())
    .register(findpeopleFree())
    // Account-level buyer sources: unavailable (skipped) until GITHUB_TOKEN / job boards are configured.
    .register(githubImports(config))
    .register(jobBoards(config));
  return config ? r.applyConfig(config) : r;
}

export function formatProviders(r: ProviderRegistry): string {
  const lines = r.list().map((p) => {
    const avail = p.available ? p.available() : true;
    const state = !p.enabled ? 'off' : avail ? 'on' : 'on, unavailable';
    return `${p.enabled && avail ? '✓' : '·'} ${p.id} (${p.costUsd === 0 ? '$0' : `$${p.costUsd}`}) [${state}] ${p.capabilities.join(', ')} · ${p.name}${!avail && p.requires ? ` · ${p.requires}` : ''}`;
  });
  return [`Providers (run order: $0 first):`, ...lines, `Toggle: "providers enable <id>" / "providers disable <id>"`].join('\n');
}
