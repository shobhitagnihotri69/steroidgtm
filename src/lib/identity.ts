/**
 * Free-first identity resolution: handle -> person, with evidence and a confidence level.
 *
 * Rules:
 * - A handle on one platform is never assumed to be the same person as that handle on another
 *   platform. Cross-platform links are only accepted when the person published them (an HN "about",
 *   a Reddit profile description, a GitHub bio/blog/twitter_username) or when a GitHub profile links
 *   back to the X handle we were asked about.
 * - Only $0 sources run here: public GitHub / Hacker News / Reddit profile APIs, YC company pages,
 *   and a Monid endpoint whose listed price is exactly 0. Paid lookups live in monid.ts and are gated
 *   on the confidence computed here.
 */
import { inspectInput, monidPost, normalizeItems, pickText, priceUsd, type MonidDiscoverItem } from './monid';
import type { ProviderRegistry } from './providers';
import { lookupGitHubUser, lookupYCCompany } from './public_signals';
import type { Confidence, FreeChannel, MonidTraceStep } from './types';

export type { Confidence };
export type IdentitySource = FreeChannel | 'x' | 'discord';

/** Registry ids whose logic is implemented inline in resolveIdentity (so the registry doesn't re-run them). */
const BUILTIN_SOURCES = ['github-public', 'hn-algolia', 'reddit-json', 'monid-free'];
const LINK_FIELDS = new Set<EvidenceField>(['github', 'x', 'linkedin', 'reddit', 'website']);

export type EvidenceField = 'name' | 'company' | 'website' | 'github' | 'x' | 'linkedin' | 'reddit';

export interface IdentityEvidence {
  /** Where the fact came from: 'github', 'hackernews', 'reddit', 'yc', or 'monid:<provider>'. */
  source: string;
  field: EvidenceField;
  value: string;
  url?: string;
}

export interface IdentityCard {
  handle: string;
  source: IdentitySource;
  name?: string;
  company?: string;
  links: Partial<Record<'github' | 'x' | 'reddit' | 'hackernews' | 'linkedin' | 'website', string>>;
  confidence: Confidence;
  reasons: string[];
  evidence: IdentityEvidence[];
  traces: MonidTraceStep[];
  costUsd: number;
}

const SOURCES: IdentitySource[] = ['github', 'hackernews', 'reddit', 'x', 'youtube', 'tiktok', 'discord'];
const SOURCE_ALIASES: Record<string, IdentitySource> = {
  gh: 'github',
  github: 'github',
  hn: 'hackernews',
  hackernews: 'hackernews',
  reddit: 'reddit',
  x: 'x',
  twitter: 'x',
  youtube: 'youtube',
  yt: 'youtube',
  tiktok: 'tiktok',
  discord: 'discord',
};

/** Strips "@" and Reddit's "u/" prefix only. (The old /^[@u/]+/ also ate the "u" in "ursula".) */
export function cleanHandle(raw: string): string {
  return raw.trim().replace(/^@+/, '').replace(/^\/?u\//i, '').replace(/\/+$/, '');
}

/**
 * Parses "who" input: "alice", "x:@alice", "hn:pg", or a profile URL
 * (github.com/alice, x.com/alice, reddit.com/user/alice, news.ycombinator.com/user?id=pg).
 */
export function parseHandle(input: string, fallback: IdentitySource = 'github'): { handle: string; source: IdentitySource } {
  const t = input.trim();
  const url: Array<[RegExp, IdentitySource]> = [
    [/(?:^|\/\/|www\.)github\.com\/([A-Za-z0-9-]{1,39})\/?$/i, 'github'],
    [/(?:^|\/\/|www\.)(?:x|twitter)\.com\/@?([A-Za-z0-9_]{1,15})\/?$/i, 'x'],
    [/(?:^|\/\/|www\.|old\.)reddit\.com\/(?:u|user)\/([A-Za-z0-9_-]{3,20})\/?$/i, 'reddit'],
    [/news\.ycombinator\.com\/user\?id=([A-Za-z0-9_-]+)$/i, 'hackernews'],
  ];
  for (const [re, source] of url) {
    const m = t.match(re);
    if (m) return { handle: m[1], source };
  }
  const prefixed = t.match(/^([a-z]+):\s*(.+)$/i);
  if (prefixed && SOURCE_ALIASES[prefixed[1].toLowerCase()]) {
    return { handle: cleanHandle(prefixed[2]), source: SOURCE_ALIASES[prefixed[1].toLowerCase()] };
  }
  return { handle: cleanHandle(t), source: fallback };
}

function sameHandle(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && cleanHandle(a).toLowerCase() === cleanHandle(b).toLowerCase();
}

function nameTokens(name: string): string[] {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => w.length >= 2);
}

/**
 * "Ann Lee" is a real name (even when the handle is "annlee"); "annlee", "ann", "Ml***y",
 * or a display name identical to the handle (e.g. "ann_lee") are not.
 */
export function isRealName(name: string | undefined, handle?: string): boolean {
  if (!name || /\*/.test(name)) return false;
  if (handle && name.trim().toLowerCase() === handle.trim().toLowerCase()) return false;
  return nameTokens(name).length >= 2;
}

/** First and last token of the expected name must both appear in the candidate. */
export function namesMatch(expected: string | undefined, candidate: string | undefined): boolean {
  if (!expected || !candidate) return false;
  const exp = nameTokens(expected);
  const cand = new Set(nameTokens(candidate));
  if (exp.length === 0) return false;
  return cand.has(exp[0]) && cand.has(exp[exp.length - 1]);
}

const COMPANY_NOISE = new Set(['inc', 'llc', 'ltd', 'gmbh', 'corp', 'co', 'dev', 'hq', 'labs', 'ai', 'io', 'the', 'team', 'com']);

function companyTokens(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !COMPANY_NOISE.has(w));
}

/** True when the candidate text (company/headline) is empty or shares a significant token with the expected company. */
export function companyCompatible(expected: string | undefined, candidateText: string): boolean {
  if (!expected) return true;
  const want = companyTokens(expected);
  if (want.length === 0 || !candidateText.trim()) return true;
  const have = new Set(companyTokens(candidateText));
  return want.some((w) => have.has(w));
}

/** LinkedIn slug like "ann-lee-1a2b" must contain the name's first and last tokens. */
export function linkedinSlugMatchesName(url: string, name: string | undefined): boolean {
  const slug = url.match(/linkedin\.com\/in\/([^/?#]+)/i)?.[1];
  if (!slug || !name) return false;
  return namesMatch(name, decodeURIComponent(slug).replace(/[-_]+/g, ' '));
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x2F;/gi, '/')
    .replace(/&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const GH_RESERVED = new Set(['sponsors', 'about', 'features', 'topics', 'orgs', 'settings', 'marketplace', 'login', 'explore']);
const X_RESERVED = new Set(['home', 'intent', 'share', 'i', 'search', 'hashtag']);
const NON_WEBSITE_HOSTS = /(^|\.)(github\.com|x\.com|twitter\.com|linkedin\.com|reddit\.com|ycombinator\.com|youtube\.com|tiktok\.com|discord\.gg|discord\.com)$/i;
const END = `(?=$|[\\s"'<>)\\],.;!?])`;
const START = `(?<![A-Za-z0-9.-])(?:https?:\\/\\/)?(?:www\\.)?`;

/** Extracts self-published profile links from a bio / about text. */
export function linksFromText(text: string): Array<{ field: EvidenceField; value: string; url: string }> {
  const t = decodeEntities(text);
  const out: Array<{ field: EvidenceField; value: string; url: string }> = [];
  const seen = new Set<string>();
  const push = (field: EvidenceField, value: string, url: string) => {
    const key = `${field}:${value.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ field, value, url });
    }
  };
  for (const m of t.matchAll(new RegExp(`${START}github\\.com\\/([A-Za-z0-9-]{1,39})\\/?${END}`, 'gi'))) {
    if (!GH_RESERVED.has(m[1].toLowerCase())) push('github', m[1], `https://github.com/${m[1]}`);
  }
  for (const m of t.matchAll(new RegExp(`${START}(?:x|twitter)\\.com\\/@?([A-Za-z0-9_]{1,15})\\/?${END}`, 'gi'))) {
    if (!X_RESERVED.has(m[1].toLowerCase())) push('x', m[1], `https://x.com/${m[1]}`);
  }
  for (const m of t.matchAll(new RegExp(`${START}linkedin\\.com\\/in\\/([A-Za-z0-9_%-]+)`, 'gi'))) {
    push('linkedin', `https://www.linkedin.com/in/${m[1]}`, `https://www.linkedin.com/in/${m[1]}`);
  }
  for (const m of t.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) {
    const url = m[0].replace(/[.,;!?]+$/, '');
    try {
      if (!NON_WEBSITE_HOSTS.test(new URL(url).hostname)) push('website', url, url);
    } catch {
      /* not a URL */
    }
  }
  return out;
}

async function getJson<T>(url: string, headers: Record<string, string> = {}): Promise<T | null> {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'steroidgtm', ...headers }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function profileUrl(source: IdentitySource, handle: string): string | undefined {
  switch (source) {
    case 'github':
      return `https://github.com/${handle}`;
    case 'x':
      return `https://x.com/${handle}`;
    case 'reddit':
      return `https://www.reddit.com/user/${handle}`;
    case 'hackernews':
      return `https://news.ycombinator.com/user?id=${handle}`;
    default:
      return undefined;
  }
}

// Partial: 'jobs' leads are companies, not people, so there is no profile lookup for them.
const MONID_PLATFORM_QUERY: Partial<Record<IdentitySource, string>> = {
  github: 'free github user profile lookup',
  hackernews: 'free hacker news user profile lookup',
  reddit: 'free reddit user profile lookup',
  x: 'free twitter x user profile lookup',
  youtube: 'free youtube channel profile lookup',
  tiktok: 'free tiktok user profile lookup',
  discord: 'free discord user profile lookup',
};

function getMonidKey(): string | null {
  const key = process.env.MONID_API_KEY?.trim();
  if (!key || key === 'monid_live_...') return null;
  return key;
}

function trace(summary: string, provider: string, endpoint?: string, step: MonidTraceStep['step'] = 'run', costUsd = 0): MonidTraceStep {
  return {
    step,
    channel: 'identity',
    skill: 'linkedin-enrich',
    provider,
    endpoint,
    costUsd,
    summary,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Runs a Monid endpoint for `platform` ONLY if its listed price is exactly $0, and returns the row whose
 * username field equals `handle`. Never falls back to a paid endpoint.
 */
export async function monidFreeProfileLookup(
  platform: IdentitySource,
  handle: string,
  apiKey: string,
  traces: MonidTraceStep[]
): Promise<{ row: Record<string, unknown>; provider: string } | null> {
  const query = MONID_PLATFORM_QUERY[platform];
  if (!query) return null;
  let items: MonidDiscoverItem[] = [];
  try {
    const disc = await monidPost<{ results?: MonidDiscoverItem[]; tools?: MonidDiscoverItem[] }>(
      '/discover',
      { query },
      apiKey
    );
    items = disc.results ?? disc.tools ?? [];
  } catch (err) {
    traces.push(trace(`Monid free ${platform} lookup: discover failed (${errMsg(err)})`, 'monid', undefined, 'discover'));
    return null;
  }
  const free = items.find((i) => i.provider && i.endpoint && priceUsd(i, -1) === 0);
  if (!free?.provider || !free.endpoint) {
    traces.push(trace(`Monid free ${platform} lookup: no $0 endpoint among ${items.length} result(s); not running a paid one`, 'monid', undefined, 'discover'));
    return null;
  }
  try {
    const input = await inspectInput(free, apiKey, { query: handle, limit: 1 }, { query: handle, username: handle });
    const run = await monidPost<unknown>('/run', { provider: free.provider, endpoint: free.endpoint, input }, apiKey);
    const rows = normalizeItems(run);
    const row = rows.find((r) =>
      ['login', 'username', 'handle', 'screen_name', 'screenName', 'user_name', 'userName', 'uniqueId'].some((k) =>
        sameHandle(typeof r[k] === 'string' ? (r[k] as string) : undefined, handle)
      )
    );
    traces.push(
      trace(
        row
          ? `Monid free ${platform} lookup ($0): exact username match for ${handle}`
          : `Monid free ${platform} lookup ($0): ${rows.length} row(s), none with username exactly "${handle}"`,
        free.provider,
        free.endpoint
      )
    );
    return row ? { row, provider: free.provider } : null;
  } catch (err) {
    traces.push(trace(`Monid free ${platform} lookup failed: ${errMsg(err)}`, free.provider, free.endpoint));
    return null;
  }
}

/** Computes confidence from evidence. Exported for tests. */
export function scoreConfidence(
  handle: string,
  evidence: IdentityEvidence[]
): { confidence: Confidence; name?: string; company?: string; reasons: string[] } {
  const reasons: string[] = [];
  const names = evidence.filter((e) => e.field === 'name' && isRealName(e.value, handle));
  const name = names[0]?.value;
  const company = evidence.find((e) => e.field === 'company')?.value;

  const conflict = names.find((n) => !namesMatch(name, n.value) && !namesMatch(n.value, name));
  if (conflict) {
    reasons.push(`conflicting names: "${name}" (${names[0].source}) vs "${conflict.value}" (${conflict.source})`);
    return { confidence: 'low', company, reasons };
  }
  if (!name) {
    reasons.push('no real name found (a handle alone is not an identity)');
    return { confidence: 'low', company, reasons };
  }
  const sources = new Set(evidence.map((e) => e.source.split(':')[0]));
  const anchor = company ?? evidence.find((e) => e.field === 'website' || e.field === 'linkedin')?.value;
  if (anchor && sources.size >= 2) {
    reasons.push(`real name + ${company ? 'company' : 'website/LinkedIn'} across ${sources.size} sources (${[...sources].join(', ')})`);
    return { confidence: 'high', name, company, reasons };
  }
  if (anchor || sources.size >= 2) {
    reasons.push(anchor ? `real name + ${company ? 'company' : 'website/LinkedIn'} from one source` : `real name corroborated by ${sources.size} sources`);
    return { confidence: 'medium', name, company, reasons };
  }
  reasons.push('real name from a single source with no company, website or LinkedIn');
  return { confidence: 'low', name, company, reasons };
}

export async function resolveIdentity(
  input: { handle: string; source?: IdentitySource; url?: string },
  /**
   * registry: when given, its enable/disable state gates the built-in sources below (github-public,
   * hn-algolia, reddit-json, monid-free) and any other enabled $0 identity providers (e.g. findpeople-free)
   * run, cheapest first, while we still lack a real name.
   */
  opts: { useMonid?: boolean; registry?: ProviderRegistry } = {}
): Promise<IdentityCard> {
  const { handle, source } = input.source ? { handle: cleanHandle(input.handle), source: input.source } : parseHandle(input.handle);
  const evidence: IdentityEvidence[] = [];
  const traces: MonidTraceStep[] = [];
  const links: IdentityCard['links'] = {};
  const own = profileUrl(source, handle);
  if (own && (source === 'github' || source === 'x' || source === 'reddit' || source === 'hackernews')) links[source] = own;

  const add = (e: IdentityEvidence) => {
    if (evidence.some((x) => x.source === e.source && x.field === e.field && x.value.toLowerCase() === e.value.toLowerCase())) return;
    evidence.push(e);
    if (e.field !== 'name' && e.field !== 'company' && !links[e.field]) links[e.field] = e.url ?? e.value;
  };
  const addLinks = (text: string | undefined, src: string, srcUrl?: string) => {
    if (!text) return;
    for (const l of linksFromText(text)) add({ source: src, field: l.field, value: l.value, url: l.url ?? srcUrl });
  };

  const on = (id: string) => !opts.registry || opts.registry.isEnabled(id);
  const disabled = BUILTIN_SOURCES.filter((id) => !on(id));
  if (disabled.length) traces.push(trace(`Skipped disabled provider(s): ${disabled.join(', ')}`, 'provider-registry', undefined, 'discover'));

  // ---- Tier 0 ($0): the lead's own platform profile ----
  let githubLogin: string | undefined = source === 'github' ? handle : undefined;

  if (source === 'hackernews' && on('hn-algolia')) {
    const hn = await getJson<{ id?: string; about?: string }>(`https://hacker-news.firebaseio.com/v0/user/${encodeURIComponent(handle)}.json`);
    traces.push(trace(hn ? `HN profile ${handle}: ${hn.about ? 'has about text' : 'empty about'}` : `HN profile ${handle}: not found`, 'hn-firebase-public', `/v0/user/${handle}`));
    addLinks(hn?.about, 'hackernews', own);
  } else if (source === 'reddit' && on('reddit-json')) {
    const rd = await getJson<{ data?: { subreddit?: { public_description?: string } } }>(
      `https://www.reddit.com/user/${encodeURIComponent(handle)}/about.json`
    );
    traces.push(trace(rd ? `Reddit profile u/${handle} fetched` : `Reddit profile u/${handle}: unavailable`, 'reddit-public', `/user/${handle}/about.json`));
    addLinks(rd?.data?.subreddit?.public_description, 'reddit', own);
  } else if (source === 'x' && on('github-public')) {
    // X can't be read without a paid API. Accept a same-login GitHub account ONLY if it links back to this X handle.
    const gh = await lookupGitHubUser(handle);
    if (gh && sameHandle(gh.twitterUsername, handle)) {
      githubLogin = gh.login ?? handle;
      add({ source: 'github', field: 'github', value: githubLogin, url: `https://github.com/${githubLogin}` });
      traces.push(trace(`GitHub @${githubLogin} links back to x.com/${handle} (verified backlink)`, 'github-rest-public', `/users/${handle}`));
    } else {
      traces.push(trace(`No GitHub account with a backlink to x.com/${handle}; not assuming same-login = same person`, 'github-rest-public', `/users/${handle}`));
    }
  }

  // A self-published GitHub link from HN/Reddit becomes the GitHub login to read.
  githubLogin ??= evidence.find((e) => e.field === 'github')?.value;

  if (githubLogin && on('github-public')) {
    const gh = await lookupGitHubUser(githubLogin);
    if (gh) {
      const src = 'github';
      const url = `https://github.com/${gh.login ?? githubLogin}`;
      links.github ??= url;
      if (gh.type === 'Organization') {
        if (gh.name || gh.login) add({ source: src, field: 'company', value: gh.name ?? gh.login!, url });
      } else if (gh.name) {
        add({ source: src, field: 'name', value: gh.name, url });
      }
      if (gh.company) add({ source: src, field: 'company', value: gh.company.replace(/^@/, '').trim(), url });
      if (gh.blog) addLinks(/^https?:\/\//i.test(gh.blog) ? gh.blog : `https://${gh.blog}`, src, url);
      if (gh.twitterUsername) add({ source: src, field: 'x', value: gh.twitterUsername, url: `https://x.com/${gh.twitterUsername}` });
      addLinks(gh.bio, src, url);
      traces.push(trace(`GitHub @${githubLogin}: ${gh.type === 'Organization' ? 'organization' : gh.name ?? 'no display name'}${gh.company ? ` @ ${gh.company}` : ''}`, 'github-rest-public', `/users/${githubLogin}`));
    } else {
      traces.push(trace(`GitHub @${githubLogin}: unavailable (not found or rate-limited)`, 'github-rest-public', `/users/${githubLogin}`));
    }
  }

  // ---- Tier 1 ($0): Monid free endpoint, only while we still lack a real name ----
  const apiKey = opts.useMonid === false ? null : getMonidKey();
  const haveName = () => evidence.some((e) => e.field === 'name' && isRealName(e.value, handle));
  if (apiKey && on('monid-free') && !haveName()) {
    const platform: IdentitySource = githubLogin && source !== 'github' ? 'github' : source;
    const lookupHandle = platform === 'github' && githubLogin ? githubLogin : handle;
    const hit = await monidFreeProfileLookup(platform, lookupHandle, apiKey, traces);
    if (hit) {
      const src = `monid:${hit.provider}`;
      const r = hit.row;
      const nm = pickText(r.fullName ?? r.full_name ?? r.name ?? r.displayName ?? r.display_name, '');
      if (nm) add({ source: src, field: 'name', value: nm });
      const co = pickText(r.company ?? r.companyName ?? r.organization, '');
      if (co) add({ source: src, field: 'company', value: co.replace(/^@/, '').trim() });
      addLinks([r.blog, r.website, r.url, r.bio, r.description, r.about].filter((v) => typeof v === 'string').join(' '), src);
    }
  }

  // ---- Tier 1a ($0): other registered identity providers (findpeople-free, custom), cheapest first ----
  if (opts.registry && !haveName()) {
    const run = await opts.registry.lookupIdentity({ handle, source }, 0, BUILTIN_SOURCES);
    for (const a of run.attempts) {
      traces.push(trace(`Provider ${a.providerId}: ${a.status}${a.detail ? ` (${a.detail})` : ''}`, a.providerId, undefined, 'run', a.status === 'skipped' ? 0 : a.costUsd));
    }
    for (const { providerId, value } of run.results) {
      const src = `provider:${providerId}`;
      if (value.name) add({ source: src, field: 'name', value: value.name, url: value.url });
      if (value.company) add({ source: src, field: 'company', value: value.company, url: value.url });
      for (const [k, v] of Object.entries(value.links)) {
        if (LINK_FIELDS.has(k as EvidenceField)) add({ source: src, field: k as EvidenceField, value: v, url: v });
      }
    }
  }

  // ---- Tier 1b ($0): YC founder LinkedIn, accepted only if the slug matches the resolved name ----
  const pre = scoreConfidence(handle, evidence);
  if (pre.name && pre.company && !links.linkedin) {
    const yc = await lookupYCCompany(pre.company);
    const li = yc?.linkedinUrls.find((u) => linkedinSlugMatchesName(u, pre.name));
    if (li) add({ source: 'yc', field: 'linkedin', value: li, url: `https://www.ycombinator.com/companies/${yc!.company}` });
    traces.push(trace(li ? `YC ${yc!.company}: founder LinkedIn matches ${pre.name}` : `YC ${pre.company}: no founder LinkedIn matching ${pre.name}`, 'yc-company-public', `/companies/${pre.company}`));
  }

  // A LinkedIn link someone else published (YC) or self-published must still match the name, or we drop it.
  if (links.linkedin && pre.name && !linkedinSlugMatchesName(links.linkedin, pre.name)) {
    const selfPublished = evidence.some((e) => e.field === 'linkedin' && e.source !== 'yc' && e.value === links.linkedin);
    if (!selfPublished) delete links.linkedin;
  }

  const scored = scoreConfidence(handle, evidence);
  return {
    handle,
    source,
    name: scored.name,
    company: scored.company,
    links,
    confidence: scored.confidence,
    reasons: scored.reasons,
    evidence,
    traces,
    costUsd: traces.reduce((a, t) => a + t.costUsd, 0),
  };
}

export function canOutreach(card: Pick<IdentityCard, 'confidence'>): boolean {
  return card.confidence !== 'low';
}

export function formatIdentityCard(card: IdentityCard): string {
  const linkLines = Object.entries(card.links).map(([k, v]) => `  ${k}: ${v}`);
  const ev = card.evidence.map((e, i) => `  ${i + 1}. [${e.source}] ${e.field} = ${e.value}${e.url && e.url !== e.value ? ` (${e.url})` : ''}`);
  return [
    `Identity · ${card.source}:${card.handle} · confidence ${card.confidence.toUpperCase()}`,
    `Name: ${card.name ?? 'unknown'}`,
    `Company: ${card.company ?? 'unknown'}`,
    ...(linkLines.length ? ['Links:', ...linkLines] : []),
    ...(ev.length ? ['Evidence:', ...ev] : ['Evidence: none']),
    `Why: ${card.reasons.join('; ')}`,
    canOutreach(card)
      ? `Outreach: allowed (verify the evidence links before sending).`
      : `Outreach: BLOCKED. Low confidence, so no paid lookups or DMs. Try "who <source>:<handle>" with the right platform, or find a self-published link.`,
    `Cost: $${card.costUsd.toFixed(3)}`,
  ].join('\n');
}

export const IDENTITY_SOURCES = SOURCES;

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
