/**
 * Two $0 account-level buyer sources:
 *
 * github-imports  Organizations with public repos that depend on a competitor SDK (e2b, @e2b/code-interpreter,
 *                 daytona, modal), found with GitHub code search. Org-level only: repos owned by individual
 *                 users are skipped, and no commit authors, contributors or emails are ever read.
 *                 GitHub's code search API requires a token, so this provider needs GITHUB_TOKEN.
 *
 * job-boards      Companies hiring AI-agent / sandbox / infra engineers, from public Ashby, Greenhouse and
 *                 Lever job-board JSON. Boards come from config.jobBoards or JOB_BOARDS="ashby:acme,lever:foo".
 *
 * Neither invents anything: a company only appears if the source returned it.
 */
import type { GtmProvider, ProviderSignal } from './providers';
import type { JobBoardRef, RadarConfig } from './types';

const TIMEOUT_MS = 8000;

async function fetchJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'steroidgtm', ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
  return res.json();
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

// ---------------------------------------------------------------------------
// github-imports
// ---------------------------------------------------------------------------

/** "npm:<pkg>" searches package.json, "py:<module>" searches Python imports. */
export const DEFAULT_COMPETITOR_PACKAGES = [
  'npm:e2b',
  'npm:@e2b/code-interpreter',
  'py:e2b',
  'py:e2b_code_interpreter',
  'npm:@daytonaio/sdk',
  'py:daytona',
  'py:modal',
];

export interface PackageSpec {
  ecosystem: 'npm' | 'py';
  name: string;
}

/** "npm:x" / "py:x"; a bare scoped name ("@a/b") is npm; any other bare name searches both. */
export function parsePackageSpecs(specs: string[]): PackageSpec[] {
  const out: PackageSpec[] = [];
  const seen = new Set<string>();
  const add = (s: PackageSpec) => {
    const key = `${s.ecosystem}:${s.name}`;
    if (s.name && !seen.has(key)) {
      seen.add(key);
      out.push(s);
    }
  };
  for (const raw of specs) {
    const spec = raw.trim();
    const m = spec.match(/^(npm|py):(.+)$/i);
    if (m) add({ ecosystem: m[1].toLowerCase() as 'npm' | 'py', name: m[2].trim() });
    else if (spec.startsWith('@')) add({ ecosystem: 'npm', name: spec });
    else if (spec) {
      add({ ecosystem: 'npm', name: spec });
      add({ ecosystem: 'py', name: spec.replace(/-/g, '_') });
    }
  }
  return out;
}

export function codeSearchQuery(p: PackageSpec): string {
  return p.ecosystem === 'npm' ? `"${p.name}" filename:package.json` : `"import ${p.name}" language:Python`;
}

export interface OrgImportSignal {
  org: string;
  orgUrl: string;
  packages: string[];
  repos: string[];
}

/**
 * Groups code-search hits by owning organization. Hits from user-owned repos and forks are dropped,
 * so this never produces a signal about an individual developer.
 */
export function aggregateOrgHits(hits: Array<{ pkg: PackageSpec; body: unknown }>): OrgImportSignal[] {
  const byOrg = new Map<string, { orgUrl: string; packages: Set<string>; repos: Set<string> }>();
  for (const { pkg, body } of hits) {
    const items = obj(body)?.items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const repo = obj(obj(item)?.repository);
      const owner = obj(repo?.owner);
      const login = str(owner?.login);
      const fullName = str(repo?.full_name);
      if (!repo || !login || !fullName) continue;
      if (owner?.type !== 'Organization' || repo.fork === true || repo.private === true) continue;
      const key = login.toLowerCase();
      const entry = byOrg.get(key) ?? { orgUrl: str(owner?.html_url) ?? `https://github.com/${login}`, packages: new Set<string>(), repos: new Set<string>() };
      entry.packages.add(`${pkg.ecosystem}:${pkg.name}`);
      entry.repos.add(fullName);
      byOrg.set(key, entry);
    }
  }
  return [...byOrg.entries()]
    .map(([, e]) => ({ org: [...e.repos][0].split('/')[0], orgUrl: e.orgUrl, packages: [...e.packages].sort(), repos: [...e.repos].sort() }))
    .sort((a, b) => b.repos.length - a.repos.length || a.org.localeCompare(b.org));
}

export function orgSignal(o: OrgImportSignal): ProviderSignal {
  const shown = o.repos.slice(0, 3).join(', ');
  return {
    source: 'github',
    author: o.org,
    title: `${o.org} uses ${o.packages.join(', ')} (${o.repos.length} public repo${o.repos.length === 1 ? '' : 's'})`,
    snippet: `Org-level competitor signal from GitHub code search. Repos: ${shown}${o.repos.length > 3 ? ` +${o.repos.length - 3} more` : ''}.`,
    url: o.orgUrl,
  };
}

export async function searchCompetitorImports(packages: string[], token: string, perPage = 30): Promise<ProviderSignal[]> {
  const specs = parsePackageSpecs(packages);
  const hits: Array<{ pkg: PackageSpec; body: unknown }> = [];
  const errors: string[] = [];
  // Sequential: code search allows ~10 requests/minute per token.
  for (const pkg of specs) {
    const url = `https://api.github.com/search/code?q=${encodeURIComponent(codeSearchQuery(pkg))}&per_page=${perPage}`;
    try {
      hits.push({ pkg, body: await fetchJson(url, { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' }) });
    } catch (err) {
      errors.push(`${pkg.ecosystem}:${pkg.name}: ${err instanceof Error ? err.message : String(err)}`);
      if (/HTTP (?:401|403|429)/.test(errors[errors.length - 1])) break; // bad token or rate-limited: stop early
    }
  }
  if (hits.length === 0 && errors.length > 0) throw new Error(`github code search failed (${errors[0]})`);
  return aggregateOrgHits(hits).map(orgSignal);
}

const githubToken = () => process.env.GITHUB_TOKEN?.trim() || undefined;

export const githubImports = (config: Pick<RadarConfig, 'competitorPackages'> = {}): GtmProvider => ({
  id: 'github-imports',
  name: 'GitHub orgs importing competitor SDKs (code search)',
  costUsd: 0,
  capabilities: ['signal'],
  enabled: true,
  available: () => Boolean(githubToken()),
  requires: 'set GITHUB_TOKEN (GitHub code search needs auth; a no-scope token is enough)',
  searchSignals: async () => {
    const token = githubToken();
    if (!token) return [];
    return searchCompetitorImports(config.competitorPackages?.length ? config.competitorPackages : DEFAULT_COMPETITOR_PACKAGES, token);
  },
});

// ---------------------------------------------------------------------------
// job-boards
// ---------------------------------------------------------------------------

export interface JobPosting {
  company: string;
  title: string;
  url: string;
  location?: string;
  department?: string;
  description?: string;
  postedAt?: string;
}

/** Title terms for roles that buy / build agent sandboxes. Matched as whole words. */
export const JOB_ROLE_TERMS = [
  'ai agent',
  'agents',
  'agent',
  'agentic',
  'sandbox',
  'code execution',
  'runtime',
  'infrastructure',
  'infra',
  'platform',
  'developer productivity',
  'ml engineer',
  'machine learning engineer',
  'ai engineer',
  'llm',
];

/** Description terms that make a posting a stronger sandbox signal. */
export const SANDBOX_TERMS = ['sandbox', 'microvm', 'firecracker', 'gvisor', 'code execution', 'untrusted code', 'isolation', 'e2b', 'modal', 'daytona'];

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
const hasTerm = (text: string, term: string) => new RegExp(`(?<![a-z0-9])${escapeRe(term)}(?![a-z0-9])`).test(text);

const VALID_SLUG = /^[a-z0-9][a-z0-9._-]{0,99}$/i;

export function boardUrl(b: JobBoardRef): string {
  if (!VALID_SLUG.test(b.slug)) throw new Error(`invalid job-board slug "${b.slug}"`);
  const slug = encodeURIComponent(b.slug);
  switch (b.provider) {
    case 'ashby':
      return `https://api.ashbyhq.com/posting-api/job-board/${slug}`;
    case 'greenhouse':
      return `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`;
    case 'lever':
      return `https://api.lever.co/v0/postings/${slug}?mode=json`;
    default: {
      const never: never = b.provider;
      throw new Error(`unknown job-board provider ${String(never)}`);
    }
  }
}

function stripHtml(html: string): string {
  return html
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function posting(company: string, p: Partial<JobPosting>): JobPosting | null {
  return p.title && p.url ? { company, title: p.title, url: p.url, location: p.location, department: p.department, description: p.description, postedAt: p.postedAt } : null;
}
function notNull<T>(x: T | null): x is T {
  return x !== null;
}

/** Ashby: { jobs: [{ title, jobUrl, location, department, team, descriptionPlain, publishedAt, isListed }] } */
export function parseAshby(body: unknown, company: string): JobPosting[] {
  const jobs = obj(body)?.jobs;
  if (!Array.isArray(jobs)) return [];
  return jobs
    .map((j) => {
      const r = obj(j);
      if (!r || r.isListed === false) return null;
      return posting(company, {
        title: str(r.title),
        url: str(r.jobUrl) ?? str(r.applyUrl),
        location: str(r.location),
        department: str(r.department) ?? str(r.team),
        description: str(r.descriptionPlain),
        postedAt: str(r.publishedAt),
      });
    })
    .filter(notNull);
}

/** Greenhouse: { jobs: [{ title, absolute_url, location: { name }, departments: [{ name }], content, updated_at }] } */
export function parseGreenhouse(body: unknown, company: string): JobPosting[] {
  const jobs = obj(body)?.jobs;
  if (!Array.isArray(jobs)) return [];
  return jobs
    .map((j) => {
      const r = obj(j);
      if (!r) return null;
      const depts = Array.isArray(r.departments) ? r.departments.map((d) => str(obj(d)?.name)).filter((d): d is string => Boolean(d)) : [];
      const content = str(r.content);
      return posting(company, {
        title: str(r.title),
        url: str(r.absolute_url),
        location: str(obj(r.location)?.name),
        department: depts[0],
        description: content ? stripHtml(content) : undefined,
        postedAt: str(r.updated_at),
      });
    })
    .filter(notNull);
}

/** Lever: [{ text, hostedUrl, categories: { location, team, department }, descriptionPlain, createdAt (ms) }] */
export function parseLever(body: unknown, company: string): JobPosting[] {
  if (!Array.isArray(body)) return [];
  return body
    .map((j) => {
      const r = obj(j);
      if (!r) return null;
      const cats = obj(r.categories);
      return posting(company, {
        title: str(r.text),
        url: str(r.hostedUrl),
        location: str(cats?.location),
        department: str(cats?.department) ?? str(cats?.team),
        description: str(r.descriptionPlain),
        postedAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? new Date(r.createdAt).toISOString() : undefined,
      });
    })
    .filter(notNull);
}

export function parseBoard(provider: JobBoardRef['provider'], body: unknown, company: string): JobPosting[] {
  return provider === 'ashby' ? parseAshby(body, company) : provider === 'greenhouse' ? parseGreenhouse(body, company) : parseLever(body, company);
}

/** Postings whose title names an agent / sandbox / infra role. */
export function relevantPostings(postings: JobPosting[], roleTerms: string[] = JOB_ROLE_TERMS): Array<JobPosting & { roleTerm: string; sandboxTerms: string[] }> {
  const out: Array<JobPosting & { roleTerm: string; sandboxTerms: string[] }> = [];
  for (const p of postings) {
    const title = p.title.toLowerCase();
    const roleTerm = roleTerms.find((t) => hasTerm(title, t.toLowerCase()));
    if (!roleTerm) continue;
    const desc = (p.description ?? '').toLowerCase();
    out.push({ ...p, roleTerm, sandboxTerms: SANDBOX_TERMS.filter((t) => hasTerm(desc, t)) });
  }
  return out;
}

/** One signal per company: the strongest evidence is a description that mentions sandboxes/isolation. */
export function companyJobSignal(company: string, postings: ReturnType<typeof relevantPostings>): ProviderSignal | null {
  if (postings.length === 0) return null;
  const sorted = [...postings].sort((a, b) => b.sandboxTerms.length - a.sandboxTerms.length);
  const sandbox = [...new Set(sorted.flatMap((p) => p.sandboxTerms))];
  const titles = sorted.slice(0, 3).map((p) => p.title);
  return {
    source: 'jobs',
    author: company,
    title: `${company} is hiring: ${titles.join('; ')}${sorted.length > 3 ? ` +${sorted.length - 3} more` : ''}`,
    snippet: [
      `${sorted.length} open agent/infra role${sorted.length === 1 ? '' : 's'} on their public job board.`,
      sandbox.length ? `Job descriptions mention: ${sandbox.join(', ')}.` : '',
      sorted[0].location ? `Location: ${sorted[0].location}.` : '',
    ]
      .filter(Boolean)
      .join(' '),
    url: sorted[0].url,
  };
}

/** "ashby:acme, greenhouse:foo|Foo Inc" -> refs. Invalid entries are skipped. */
export function parseBoardSpecs(spec: string | undefined): JobBoardRef[] {
  if (!spec) return [];
  const out: JobBoardRef[] = [];
  for (const part of spec.split(',')) {
    const m = part.trim().match(/^(ashby|greenhouse|lever):([^|]+)(?:\|(.+))?$/i);
    if (!m) continue;
    const slug = m[2].trim();
    if (!VALID_SLUG.test(slug)) continue;
    out.push({ provider: m[1].toLowerCase() as JobBoardRef['provider'], slug, ...(m[3]?.trim() ? { company: m[3].trim() } : {}) });
  }
  return out;
}

export function configuredBoards(config: Pick<RadarConfig, 'jobBoards'> = {}): JobBoardRef[] {
  const all = [...(config.jobBoards ?? []), ...parseBoardSpecs(process.env.JOB_BOARDS)];
  const seen = new Set<string>();
  return all.filter((b) => {
    const key = `${b.provider}:${b.slug.toLowerCase()}`;
    if (seen.has(key) || !VALID_SLUG.test(b.slug)) return false;
    seen.add(key);
    return true;
  });
}

export async function scanJobBoards(boards: JobBoardRef[], roleTerms?: string[]): Promise<ProviderSignal[]> {
  const settled = await Promise.allSettled(
    boards.map(async (b) => {
      const company = b.company ?? b.slug;
      return companyJobSignal(company, relevantPostings(parseBoard(b.provider, await fetchJson(boardUrl(b)), company), roleTerms));
    })
  );
  const signals = settled.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []));
  const failed = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (signals.length === 0 && failed.length === boards.length && failed.length > 0) {
    throw new Error(`all ${failed.length} job board(s) failed (${failed[0].reason instanceof Error ? failed[0].reason.message : String(failed[0].reason)})`);
  }
  return signals;
}

export const jobBoards = (config: Pick<RadarConfig, 'jobBoards'> = {}): GtmProvider => ({
  id: 'job-boards',
  name: 'Public Ashby / Greenhouse / Lever job boards',
  costUsd: 0,
  capabilities: ['signal'],
  enabled: true,
  available: () => configuredBoards(config).length > 0,
  requires: 'add config.jobBoards or JOB_BOARDS="ashby:<slug>,greenhouse:<slug>,lever:<slug>"',
  searchSignals: async () => scanJobBoards(configuredBoards(config)),
});
