import { companyCompatible, namesMatch, resolveIdentity, type IdentityCard } from './identity';
import type { ProviderRegistry } from './providers';
import {
  lookupDiscordInvite,
  lookupGitHubRepoDetails,
  scanGitHubRepos,
  scanHackerNews,
} from './public_signals';
import type { FreeChannel, MonidTraceStep, SignalLead } from './types';

const MONID_BASE_URL = `${(process.env.MONID_API_BASE_URL?.trim() || 'https://api.monid.ai').replace(/\/+$/, '')}/v1`;

// Shapes per https://docs.monid.ai/api/{discover,inspect,run}.html
interface MonidPrice {
  type?: string; // PER_CALL | PER_RESULT
  amount?: number | { value?: number; currency?: string };
  currency?: string;
}

export interface MonidDiscoverItem {
  provider?: string;
  providerName?: string;
  endpoint?: string;
  name?: string;
  description?: string;
  price?: MonidPrice | number;
  cost?: number;
}

interface MonidRun {
  runId?: string;
  status?: 'RUNNING' | 'COMPLETED' | 'FAILED' | string;
  output?: unknown;
  providerResponse?: { httpStatus?: number; error?: unknown };
}

export function priceUsd(item: MonidDiscoverItem | null | undefined, fallback = 0): number {
  const p = item?.price;
  if (typeof p === 'number') return p;
  if (p && typeof p.amount === 'number') return p.amount;
  // Monid also returns { amount: { value, currency } } (see people.ts priceFromSpec).
  if (p && typeof p.amount === 'object' && typeof p.amount.value === 'number') return p.amount.value;
  if (typeof item?.cost === 'number') return item.cost;
  return fallback;
}

function getMonidKey(): string | null {
  const key = process.env.MONID_API_KEY?.trim();
  if (!key || key === 'monid_live_...') return null;
  return key;
}

export async function monidPost<T>(path: string, body: Record<string, unknown>, apiKey: string): Promise<T> {
  const res = await fetch(`${MONID_BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Monid ${path} failed (${res.status}): ${text.slice(0, 200)}`);
  }

  const data = (await res.json()) as T;
  if (path === '/run') return (await settleRun(data as MonidRun, apiKey)) as T;
  return data;
}

async function monidGet<T>(path: string, apiKey: string): Promise<T> {
  const res = await fetch(`${MONID_BASE_URL}${path}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Monid GET ${path} failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

/** Async providers return 202 + status RUNNING; poll GET /v1/runs/:runId until it settles. */
async function settleRun(run: MonidRun, apiKey: string, timeoutMs = 60_000): Promise<MonidRun> {
  let current = run;
  const deadline = Date.now() + timeoutMs;
  while (current.status === 'RUNNING' && current.runId) {
    if (Date.now() > deadline) throw new Error(`Monid run ${current.runId} still RUNNING after ${timeoutMs / 1000}s`);
    await new Promise((r) => setTimeout(r, 2000));
    current = await monidGet<MonidRun>(`/runs/${encodeURIComponent(current.runId)}`, apiKey);
  }
  if (current.status === 'FAILED') throw new Error(`Monid run ${current.runId ?? ''} FAILED`);
  const http = current.providerResponse?.httpStatus;
  if (typeof http === 'number' && http >= 400) {
    throw new Error(`Monid provider returned HTTP ${http}: ${JSON.stringify(current.providerResponse?.error ?? '').slice(0, 200)}`);
  }
  return current;
}

/** Maps our query/url/limit onto whatever field names the endpoint's inputSchema actually uses. */
function buildRunInput(
  schema: unknown,
  values: { query?: string; url?: string; limit?: number },
  fallback: Record<string, unknown>
): Record<string, unknown> {
  const props = (schema as { properties?: Record<string, { type?: string }> } | null)?.properties;
  if (!props || typeof props !== 'object') return fallback;
  const input: Record<string, unknown> = {};
  for (const [key, def] of Object.entries(props)) {
    const t = def?.type;
    if (values.url && /url/i.test(key)) {
      input[key] = t === 'array' ? [values.url] : values.url;
    } else if (values.query && /(query|search|keyword|term|^q$|hashtag)/i.test(key)) {
      input[key] = t === 'array' ? [values.query] : values.query;
    } else if (values.limit && /^(max|limit|count|num|results)/i.test(key) && (t === 'integer' || t === 'number')) {
      input[key] = values.limit;
    }
  }
  return Object.keys(input).length > 0 ? input : fallback;
}

export async function inspectInput(
  chosen: MonidDiscoverItem,
  apiKey: string,
  values: { query?: string; url?: string; limit?: number },
  fallback: Record<string, unknown>
): Promise<Record<string, unknown>> {
  // Monid /run expects { body, queryParams?, pathParams? }; /inspect returns the body schema at input.body.
  if (!chosen.provider || !chosen.endpoint) return { body: fallback };
  try {
    const spec = await monidPost<{ input?: { body?: unknown }; inputSchema?: unknown }>(
      '/inspect',
      { provider: chosen.provider, endpoint: chosen.endpoint },
      apiKey
    );
    return { body: buildRunInput(spec.input?.body ?? spec.inputSchema, values, fallback) };
  } catch {
    return { body: fallback };
  }
}

export function pickBestEndpoint(items: MonidDiscoverItem[], preferFree: boolean): MonidDiscoverItem | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  if (preferFree) {
    const freeMatch = items.find((item) => priceUsd(item, -1) === 0);
    if (freeMatch) return freeMatch;
  }
  return items[0];
}

export function normalizeItems(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) return raw as Array<Record<string, unknown>>;
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    // /v1/run wraps provider data in `output`
    if ('output' in obj && ('runId' in obj || 'status' in obj)) return normalizeItems(obj.output);
    for (const key of ['data', 'items', 'results', 'posts', 'videos', 'profiles']) {
      if (Array.isArray(obj[key])) return obj[key] as Array<Record<string, unknown>>;
    }
    return [obj];
  }
  return [];
}

export function buildDemoSignals(keywords: string[], channels: FreeChannel[]): {
  rawLeads: Array<Omit<SignalLead, 'id' | 'index' | 'intentScore' | 'intentReason' | 'draftReply' | 'draftLinkedInDm' | 'status' | 'createdAt'>>;
  traces: MonidTraceStep[];
} {
  const primary = keywords[0] || 'ai sandbox';
  const now = new Date().toISOString();
  // Partial: no demo sample for 'jobs' (job-board leads only come from real public boards).
  const sampleByChannel: Partial<Record<FreeChannel, { author: string; title: string; snippet: string; url: string }>> = {
    reddit: {
      author: 'u/infra_founder',
      title: `Looking for a lighter alternative to E2B for ${primary}`,
      snippet: `We are running 200+ concurrent agent sessions and our current sandbox bill + cold starts are killing us. Anyone using microVMs?`,
      url: 'https://reddit.com/r/LocalLLaMA/comments/demo-sandbox-signal',
    },
    youtube: {
      author: '@DevToolsWeekly',
      title: `Comparing ${primary} & microVMs for autonomous coding agents`,
      snippet: `Commenters asking which self-hosted or low-cost sandbox actually isolates untrusted LLM code in 2026.`,
      url: 'https://youtube.com/watch?v=demo-sandbox-video',
    },
    tiktok: {
      author: '@buildwithai',
      title: `Why I ditched $100/mo agent tools for open-source ${primary}`,
      snippet: `Creators & indie hackers asking in comments for a repo link and setup guide.`,
      url: 'https://tiktok.com/@buildwithai/video/demo-001',
    },
    hackernews: {
      author: 'pg_builder',
      title: `Show HN: Lightweight microVM sandbox for ${primary}`,
      snippet: `Commenters comparing cold-start latency and pricing vs E2B and Modal.`,
      url: 'https://news.ycombinator.com',
    },
    github: {
      author: 'boxlite-dev',
      title: `sandbox-runtime (420★)`,
      snippet: `Open-source ${primary} runtime for AI agents.`,
      url: 'https://github.com',
    },
  };

  const traces: MonidTraceStep[] = [];
  const rawLeads: Array<Omit<SignalLead, 'id' | 'index' | 'intentScore' | 'intentReason' | 'draftReply' | 'draftLinkedInDm' | 'status' | 'createdAt'>> = [];

  for (const ch of channels) {
    const sample = sampleByChannel[ch];
    if (!sample) continue;
    traces.push({
      step: 'discover',
      channel: ch,
      costUsd: 0,
      summary: `[Demo] Discovered free ${ch} endpoint via Monid FreeAPI`,
      timestamp: now,
    });
    traces.push({
      step: 'run',
      channel: ch,
      provider: 'monid-freeapi',
      endpoint: `/free/${ch}/search`,
      costUsd: 0,
      summary: `[Demo] Executed free ${ch} search for "${primary}" ($0.00)`,
      timestamp: now,
    });
    rawLeads.push({
      source: ch,
      ...sample,
    });
  }

  return { rawLeads, traces };
}

/**
 * Discovers, inspects, and runs free Reddit/YouTube/TikTok endpoints on Monid ($0 discovery).
 * Explicitly avoids X scraping.
 */
export function pickText(val: unknown, fallback = ''): string {
  if (typeof val === 'string') return val.trim() || fallback;
  if (typeof val === 'number') return String(val);
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    for (const k of ['name', 'title', 'username', 'handle', 'channelTitle', 'text', 'url']) {
      if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim();
    }
  }
  return fallback;
}

export async function scanFreeSignals(
  keywords: string[],
  channels: FreeChannel[],
  /** includePublic=false skips the HN/GitHub scanners (the provider registry runs those itself). */
  opts: { includePublic?: boolean } = {}
): Promise<{
  mode: 'live' | 'demo';
  rawLeads: Array<Omit<SignalLead, 'id' | 'index' | 'intentScore' | 'intentReason' | 'draftReply' | 'draftLinkedInDm' | 'status' | 'createdAt'>>;
  traces: MonidTraceStep[];
}> {
  const apiKey = getMonidKey();
  const monidChannels = channels.filter((c): c is 'reddit' | 'youtube' | 'tiktok' =>
    c === 'reddit' || c === 'youtube' || c === 'tiktok'
  );

  // Sandbox Radar's $0 public HN Algolia & GitHub REST scanners, in parallel
  const [hnRes, ghRes] =
    opts.includePublic === false ? [null, null] : await Promise.all([scanHackerNews(keywords), scanGitHubRepos(keywords)]);
  const publicLeads = [...(hnRes?.signals ?? []), ...(ghRes?.signals ?? [])];
  const publicTraces = [hnRes?.trace, ghRes?.trace].filter((t): t is MonidTraceStep => Boolean(t));

  if (!apiKey) {
    const skipped: MonidTraceStep = {
      step: 'run',
      channel: 'monid',
      costUsd: 0,
      summary: `Monid not connected (no MONID_API_KEY) — skipped ${monidChannels.join(', ')}`,
      timestamp: new Date().toISOString(),
    };
    // Only fall back to labelled sample leads when every real source came back empty (offline demo).
    if (publicLeads.length > 0) {
      return { mode: 'demo', rawLeads: publicLeads, traces: [...publicTraces, skipped] };
    }
    const demo = buildDemoSignals(keywords, monidChannels);
    return {
      mode: 'demo',
      rawLeads: demo.rawLeads.map((l) => ({ ...l, title: `[sample] ${l.title}` })),
      traces: [...publicTraces, skipped, ...demo.traces],
    };
  }

  const queryTerm = keywords.slice(0, 2).join(' OR ') || 'ai sandbox';
  const traces: MonidTraceStep[] = [...publicTraces];
  const rawLeads: Array<Omit<SignalLead, 'id' | 'index' | 'intentScore' | 'intentReason' | 'draftReply' | 'draftLinkedInDm' | 'status' | 'createdAt'>> = [...publicLeads];

  for (const channel of monidChannels) {
    const now = new Date().toISOString();
    try {
      const discoverQuery =
        channel === 'reddit'
          ? 'free reddit posts search'
          : channel === 'youtube'
            ? 'free youtube search videos'
            : 'free tiktok search videos';

      const discovered = await monidPost<{ results?: MonidDiscoverItem[]; tools?: MonidDiscoverItem[] }>(
        '/discover',
        { query: discoverQuery },
        apiKey
      );
      const candidates = discovered.results ?? discovered.tools ?? [];
      const chosen = pickBestEndpoint(candidates, true);

      traces.push({
        step: 'discover',
        channel,
        provider: chosen?.provider,
        endpoint: chosen?.endpoint,
        costUsd: 0,
        summary: chosen
          ? `Discovered ${chosen.provider ?? 'monid'}:${chosen.endpoint ?? chosen.name}`
          : `No endpoint matched for ${channel}`,
        timestamp: now,
      });

      if (!chosen?.endpoint) continue;

      const runInput = await inspectInput(chosen, apiKey, { query: queryTerm, limit: 3 }, {
        query: queryTerm,
        q: queryTerm,
        limit: 3,
      });
      if (chosen.provider) {
        traces.push({
          step: 'inspect',
          channel,
          provider: chosen.provider,
          endpoint: chosen.endpoint,
          costUsd: 0,
          summary: `Inspected schema for ${chosen.provider}:${chosen.endpoint}`,
          timestamp: new Date().toISOString(),
        });
      }

      const runRes = await monidPost<unknown>(
        '/run',
        {
          ...(chosen.provider ? { provider: chosen.provider } : {}),
          endpoint: chosen.endpoint,
          input: runInput,
        },
        apiKey
      );

      const items = normalizeItems(runRes).slice(0, 3);
      traces.push({
        step: 'run',
        channel,
        provider: chosen.provider,
        endpoint: chosen.endpoint,
        costUsd: priceUsd(chosen, 0),
        summary: `Fetched ${items.length} ${channel} signal(s) for "${queryTerm}"`,
        timestamp: new Date().toISOString(),
      });


      for (const item of items) {
        rawLeads.push({
          source: channel,
          author: pickText(item.author ?? item.username ?? item.channelTitle ?? item.channel ?? item.creator, 'unknown'),
          title: pickText(item.title ?? item.name ?? item.text, `${channel} signal`).slice(0, 120),
          snippet: pickText(item.selftext ?? item.description ?? item.snippet ?? item.text, '').slice(0, 260),
          url: pickText(item.url ?? item.link ?? item.permalink, `https://${channel}.com`),
        });
      }
    } catch (err) {
      traces.push({
        step: 'run',
        channel,
        costUsd: 0,
        summary: `Error on ${channel}: ${err instanceof Error ? err.message : String(err)}`,
        timestamp: new Date().toISOString(),
      });
    }
  }

  return { mode: 'live', rawLeads, traces };
}

/**
 * How a LinkedIn profile was obtained:
 * - self-linked: the person (or a YC page, name-checked) published the URL; $0, no search.
 * - matched: paid search result verified against the resolved name (+ company when known).
 * - unverified: paid search ran but no result matched the name; nothing is attached as a match.
 * - skipped: identity confidence was low, so no paid call was made.
 * - demo: no MONID_API_KEY.
 */
export type LinkedInMatch = 'self-linked' | 'matched' | 'unverified' | 'skipped' | 'demo';

const linkedinSearchUrl = (q: string) => `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(q)}`;

/**
 * Confidence-gated LinkedIn enrichment. Never searches LinkedIn by a raw handle: it needs an identity
 * with confidence >= medium (a real name plus a company/website or a second source), and it only
 * accepts a result whose name matches that identity.
 */
export async function enrichLeadOnLinkedIn(
  lead: SignalLead,
  identity?: IdentityCard
): Promise<{
  profile: NonNullable<SignalLead['linkedinProfile']>;
  trace: MonidTraceStep;
  match: LinkedInMatch;
  identity: IdentityCard;
}> {
  const id = identity ?? (await resolveIdentity({ handle: lead.author, source: lead.source, url: lead.url }));
  const now = new Date().toISOString();
  const mkTrace = (summary: string, costUsd = 0, provider = 'linkedin-gate', endpoint?: string): MonidTraceStep => ({
    step: 'run',
    channel: 'linkedin',
    skill: 'linkedin-enrich',
    provider,
    endpoint,
    costUsd,
    summary,
    timestamp: now,
  });

  if (id.links.linkedin) {
    return {
      profile: {
        name: id.name ?? id.handle,
        headline: 'LinkedIn self-published or name-matched (no paid search)',
        company: id.company ?? 'unknown',
        profileUrl: id.links.linkedin,
        confidence: id.confidence,
        verified: true,
      },
      trace: mkTrace(`LinkedIn for ${id.handle} taken from evidence ($0)`),
      match: 'self-linked',
      identity: id,
    };
  }

  if (id.confidence === 'low' || !id.name) {
    return {
      profile: {
        name: id.handle,
        headline: `Unresolved: low identity confidence (${id.reasons.join('; ')}). Verify manually.`,
        company: id.company ?? 'unknown',
        profileUrl: linkedinSearchUrl(id.handle),
        confidence: 'low',
        verified: false,
      },
      trace: mkTrace(`Skipped paid LinkedIn lookup for ${id.handle}: confidence low`),
      match: 'skipped',
      identity: id,
    };
  }

  const query = [id.name, id.company].filter(Boolean).join(' ');
  const apiKey = getMonidKey();
  if (!apiKey) {
    return {
      profile: {
        name: id.name,
        headline: `[sample] set MONID_API_KEY for a verified LinkedIn match`,
        company: id.company ?? 'unknown (demo mode)',
        profileUrl: linkedinSearchUrl(query),
        confidence: id.confidence,
        verified: false,
      },
      trace: mkTrace(`[Demo] Would search LinkedIn for "${query}"`, 0, 'monid-linkedin', '/linkedin/people-search'),
      match: 'demo',
      identity: id,
    };
  }

  const discovered = await monidPost<{ results?: MonidDiscoverItem[]; tools?: MonidDiscoverItem[] }>(
    '/discover',
    { query: 'linkedin people profile search' },
    apiKey
  );
  const chosen = pickBestEndpoint(discovered.results ?? discovered.tools ?? [], false);
  if (!chosen?.endpoint) {
    throw new Error('No LinkedIn enrichment endpoint found on Monid');
  }

  const enrichInput = await inspectInput(chosen, apiKey, { query, limit: 5 }, { query, keywords: query, limit: 5 });
  const runRes = await monidPost<unknown>(
    '/run',
    {
      ...(chosen.provider ? { provider: chosen.provider } : {}),
      endpoint: chosen.endpoint,
      input: enrichInput,
    },
    apiKey
  );
  const costUsd = priceUsd(chosen, 0.01);
  const rows = normalizeItems(runRes);
  const rowName = (r: Record<string, unknown>) =>
    pickText(r.fullName ?? r.full_name ?? r.name, '') || [pickText(r.firstName ?? r.first_name, ''), pickText(r.lastName ?? r.last_name, '')].join(' ').trim();
  const rowCompanyText = (r: Record<string, unknown>) =>
    [pickText(r.company ?? r.companyName ?? r.company_name, ''), pickText(r.headline ?? r.title, '')].join(' ');
  const hit = rows.find((r) => namesMatch(id.name, rowName(r)) && companyCompatible(id.company, rowCompanyText(r)));

  if (!hit) {
    return {
      profile: {
        name: id.name,
        headline: `No LinkedIn result matched "${query}" (${rows.length} checked). Search link only.`,
        company: id.company ?? 'unknown',
        profileUrl: linkedinSearchUrl(query),
        confidence: id.confidence,
        verified: false,
      },
      trace: mkTrace(`LinkedIn search "${query}": ${rows.length} result(s), none matched name/company`, costUsd, chosen.provider, chosen.endpoint),
      match: 'unverified',
      identity: id,
    };
  }

  return {
    profile: {
      name: rowName(hit),
      headline: pickText(hit.headline ?? hit.title, 'unknown headline'),
      company: pickText(hit.company ?? hit.companyName ?? hit.company_name, id.company ?? 'unknown'),
      profileUrl: pickText(hit.profileUrl ?? hit.linkedinUrl ?? hit.linkedin_url ?? hit.url, linkedinSearchUrl(query)),
      confidence: id.confidence,
      verified: true,
    },
    trace: mkTrace(`LinkedIn match for ${id.name} via ${chosen.endpoint} (name${id.company ? ' + company' : ''} verified)`, costUsd, chosen.provider, chosen.endpoint),
    match: 'matched',
    identity: id,
  };
}

/**
 * Free-first enrichment waterfall:
 * Tier 0/1 ($0): resolveIdentity — the lead's own platform profile, self-published links, a Monid
 *   endpoint whose listed price is exactly $0 (actually run, not just discovered), YC name-matched links.
 * Tier 2 (paid): LinkedIn search, only when identity confidence >= medium, and only accepted on a name match.
 */
export async function runEnrichmentWaterfall(lead: SignalLead, registry?: ProviderRegistry): Promise<{
  profile: NonNullable<SignalLead['linkedinProfile']>;
  traces: MonidTraceStep[];
  match: LinkedInMatch;
  identity: IdentityCard;
}> {
  const now = new Date().toISOString();
  const traces: MonidTraceStep[] = [];

  const identity = await resolveIdentity({ handle: lead.author, source: lead.source, url: lead.url }, { registry });
  traces.push(...identity.traces);

  const ghRepoMatch = lead.url.match(/github\.com\/([^/]+\/[^/?#]+)/i);
  if (ghRepoMatch) {
    const repoDetails = await lookupGitHubRepoDetails(ghRepoMatch[1]);
    if (repoDetails?.topContributor || repoDetails?.latestRelease) {
      traces.push({
        step: 'run',
        channel: 'github',
        skill: 'linkedin-enrich',
        provider: 'github-rest-public',
        endpoint: `/repos/${ghRepoMatch[1]}/contributors`,
        costUsd: 0,
        summary: `Waterfall Tier 1 ($0.00): Top maintainer @${repoDetails.topContributor ?? 'unknown'}${repoDetails.latestRelease ? ` · Release ${repoDetails.latestRelease}` : ''}`,
        timestamp: now,
      });
    }
  }

  const tier2 = await enrichLeadOnLinkedIn(lead, identity);
  traces.push(tier2.trace);
  return { profile: tier2.profile, traces, match: tier2.match, identity };
}

/**
 * OpenGrowth `competitor-watch` skill via Monid discover -> run.
 */
export async function runCompetitorWatch(competitor: string): Promise<{
  mode: 'live' | 'demo';
  brief: string;
  trace: MonidTraceStep;
}> {
  const apiKey = getMonidKey();
  const now = new Date().toISOString();

  if (!apiKey) {
    return {
      mode: 'demo',
      brief: [
        `OpenGrowth · Competitor Watch (DEMO sample, not live data; set MONID_API_KEY): ${competitor}`,
        `• Pricing/Packaging: Usage-based compute + seat tiers; developers complaining about cold-start & egress costs on Reddit.`,
        `• Hiring Signal: Actively hiring DevRel & Solutions Engineers (outbound opportunity to pitch lower-cost microVMs).`,
        `• Angle to Beat Them: Lead with open-source self-hosting + predictable cost.`,
      ].join('\n'),
      trace: {
        step: 'run',
        channel: 'web',
        skill: 'competitor-watch',
        provider: 'monid-opengrowth',
        endpoint: '/web/search',
        costUsd: 0,
        summary: `[Demo] Ran OpenGrowth competitor-watch for "${competitor}"`,
        timestamp: now,
      },
    };
  }

  const discovered = await monidPost<{ results?: MonidDiscoverItem[]; tools?: MonidDiscoverItem[] }>(
    '/discover',
    { query: 'web search news pricing' },
    apiKey
  );
  const chosen = pickBestEndpoint(discovered.results ?? discovered.tools ?? [], true);
  if (!chosen?.endpoint) {
    throw new Error('No web search endpoint found on Monid for competitor-watch');
  }

  const watchQuery = `${competitor} pricing OR alternatives OR hiring`;
  const watchInput = await inspectInput(chosen, apiKey, { query: watchQuery, limit: 3 }, {
    query: watchQuery,
    q: watchQuery,
    limit: 3,
  });
  const res = await monidPost<unknown>(
    '/run',
    {
      ...(chosen.provider ? { provider: chosen.provider } : {}),
      endpoint: chosen.endpoint,
      input: watchInput,
    },
    apiKey
  );

  const items = normalizeItems(res).slice(0, 3);
  const bullets = items.map(
    (it) => `• ${String(it.title ?? it.name ?? competitor)}: ${String(it.snippet ?? it.description ?? it.url ?? '').slice(0, 120)}`
  );

  return {
    mode: 'live',
    brief: [`OpenGrowth · Competitor Watch: ${competitor}`, ...(bullets.length ? bullets : ['• No recent updates found.'])].join('\n'),
    trace: {
      step: 'run',
      channel: 'web',
      skill: 'competitor-watch',
      provider: chosen.provider,
      endpoint: chosen.endpoint,
      costUsd: priceUsd(chosen, 0),
      summary: `Ran OpenGrowth competitor-watch for "${competitor}" (${items.length} hits)`,
      timestamp: new Date().toISOString(),
    },
  };
}

/**
 * OpenGrowth `growth-teardown` skill: scrapes a startup URL and extracts ICP + keywords + plays.
 */
export async function runGrowthTeardown(targetUrl: string): Promise<{
  mode: 'live' | 'demo';
  icp: string;
  keywords: string[];
  plays: string[];
  trace: MonidTraceStep;
}> {
  const apiKey = getMonidKey();
  const cleanHost = targetUrl.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const now = new Date().toISOString();

  if (!apiKey) {
    return {
      mode: 'demo',
      icp: `Technical founders and AI engineers evaluating ${cleanHost}`,
      keywords: [cleanHost, `${cleanHost} alternative`, 'ai agent infrastructure'],
      plays: [
        `1. Intercept "looking for ${cleanHost} alternative" threads on Reddit ($0 FreeAPI).`,
        `2. Target commenters on YouTube/TikTok tutorials mentioning ${cleanHost}.`,
        `3. Enrich active engineering leads on LinkedIn & send 1-line benchmark DM.`,
      ],
      trace: {
        step: 'run',
        channel: 'web',
        skill: 'growth-teardown',
        provider: 'monid-opengrowth',
        endpoint: '/web/scrape',
        costUsd: 0,
        summary: `[Demo] Ran OpenGrowth growth-teardown on ${cleanHost}`,
        timestamp: now,
      },
    };
  }

  const discovered = await monidPost<{ results?: MonidDiscoverItem[]; tools?: MonidDiscoverItem[] }>(
    '/discover',
    { query: 'scrape website markdown content' },
    apiKey
  );
  const chosen = pickBestEndpoint(discovered.results ?? discovered.tools ?? [], true);
  if (!chosen?.endpoint) {
    throw new Error('No web scrape endpoint found on Monid for growth-teardown');
  }

  const res = await monidPost<unknown>(
    '/run',
    {
      ...(chosen.provider ? { provider: chosen.provider } : {}),
      endpoint: chosen.endpoint,
      input: await inspectInput(
        chosen,
        apiKey,
        { url: targetUrl.startsWith('http') ? targetUrl : `https://${targetUrl}` },
        { url: targetUrl.startsWith('http') ? targetUrl : `https://${targetUrl}` }
      ),
    },
    apiKey
  );

  const items = normalizeItems(res);
  const text = String(items[0]?.markdown ?? items[0]?.text ?? items[0]?.title ?? cleanHost).slice(0, 240);
  const discordMatch = String(items[0]?.markdown ?? items[0]?.html ?? '').match(/https?:\/\/(?:discord\.gg|discord\.com\/invite)\/[A-Za-z0-9-]+/i);
  const discordStats = discordMatch ? await lookupDiscordInvite(discordMatch[0]) : null;

  return {
    mode: 'live',
    icp: `Founders & engineers in the ${cleanHost} market (${text.slice(0, 80)}...)`,
    keywords: [cleanHost, `${cleanHost} alternative`],
    plays: [
      `1. Monitor Reddit, YouTube, TikTok, HN & GitHub for "${cleanHost}" pain points ($0).`,
      ...(discordStats ? [`2. Community pulse: Discord "${discordStats.guildName ?? cleanHost}" has ${discordStats.members} members (${discordStats.online} online).`] : [`2. Enrich high-intent authors via YC/GitHub ($0) -> LinkedIn waterfall.`]),
      `3. Approve 1-click outbound drafts directly in iMessage.`,
    ],
    trace: {
      step: 'run',
      channel: 'web',
      skill: 'growth-teardown',
      provider: chosen.provider,
      endpoint: chosen.endpoint,
      costUsd: priceUsd(chosen, 0),
      summary: `Ran OpenGrowth growth-teardown on ${cleanHost}`,
      timestamp: new Date().toISOString(),
    },
  };
}
