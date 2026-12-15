/**
 * BoxLite client preset: ICP, qualification rules, and competitors for selling a local-first
 * agent sandbox. Paid Monid enrichment is allowed only for an authenticated (email-gated) session and
 * only up to `paidMonidBudgetUsd`, which defaults to $0 until BOXLITE_PAID_MONID_BUDGET_USD is set.
 *
 * Startup data comes from the sibling sandbox-radar project. Its data.json schema is not fixed here, so the
 * loader accepts several common shapes and leaves anything it can't map as undefined, never guessed.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AccountInput, IcpQualifierConfig } from './qualify';
import type { RadarConfig } from './types';

export const BOXLITE_COMPETITORS = ['E2B', 'InsForge', 'Modal', 'Daytona', 'microsandbox', 'Fly'] as const;

export interface BoxlitePreset {
  productName: string;
  icp: string;
  keywords: string[];
  painKeywords: string[];
  icpRoles: string[];
  competitors: string[];
  qualifier: IcpQualifierConfig;
  /** Max USD of paid Monid calls per enrichment run inside the gated client. 0 = free providers only. */
  paidMonidBudgetUsd: number;
}

/** Parses a non-negative USD amount. Missing, invalid or negative values become 0 (no paid spend). */
export function parseBudgetUsd(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 0;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function boxlitePreset(env: Record<string, string | undefined> = process.env): BoxlitePreset {
  return {
    productName: 'BoxLite',
    icp:
      'Teams building AI coding agents or agent platforms that need to run untrusted, model-generated code in isolated sandboxes (microVMs/containers), 2-500 employees.',
    keywords: [
      'agent sandbox',
      'code execution sandbox',
      'run untrusted code',
      'microvm',
      'firecracker',
      'e2b alternative',
      'self-hosted sandbox',
      'coding agent infrastructure',
    ],
    painKeywords: [
      'sandbox is slow',
      'cold start',
      'sandbox pricing',
      'self-host',
      'data residency',
      'untrusted code',
      'container escape',
    ],
    icpRoles: ['CTO', 'Founding Engineer', 'Head of Infrastructure', 'Platform Engineer', 'ML Engineer'],
    competitors: [...BOXLITE_COMPETITORS],
    qualifier: {
      passScore: 70,
      qualifiers: [
        {
          id: 'agent-builder',
          description: 'Builds AI agents / coding agents',
          weight: 3,
          criterion: { field: 'description', op: 'includesAny', values: ['ai agent', 'coding agent', 'agentic', 'llm agent', 'autonomous agent', 'code interpreter'] },
        },
        {
          id: 'isolation-need',
          description: 'Mentions code execution or isolation',
          weight: 3,
          criterion: { field: 'description', op: 'includesAny', values: ['sandbox', 'code execution', 'execute code', 'microvm', 'firecracker', 'container', 'docker', 'isolation'] },
        },
        { id: 'min-size', description: 'At least 2 employees', weight: 1, criterion: { field: 'employees', op: 'gte', value: 2 } },
        { id: 'max-size', description: 'At most 500 employees', weight: 1, criterion: { field: 'employees', op: 'lte', value: 500 } },
        {
          id: 'hiring-infra',
          description: 'Hiring infra / platform / backend / ML engineers',
          weight: 1,
          criterion: { field: 'hiringRoles', op: 'includesAny', values: ['infrastructure', 'infra', 'platform', 'backend', 'ml engineer', 'machine learning'] },
        },
      ],
      disqualifiers: [
        {
          id: 'is-competitor',
          description: 'Is a sandbox competitor',
          criterion: { field: 'name', op: 'includesAny', values: [...BOXLITE_COMPETITORS, 'Fly.io'] },
        },
        {
          id: 'agency',
          description: 'Agency / consulting shop',
          criterion: { field: 'industry', op: 'includesAny', values: ['agency', 'consulting', 'outsourcing'] },
        },
      ],
    },
    paidMonidBudgetUsd: parseBudgetUsd(env.BOXLITE_PAID_MONID_BUDGET_USD),
  };
}

/** Default preset built from process.env at import time. Call boxlitePreset() to re-read env. */
export const BOXLITE_PRESET: BoxlitePreset = boxlitePreset();

/** Merges the preset into a radar config without touching channels, outbound, or provider toggles. */
export function applyPresetToConfig(config: RadarConfig, preset: BoxlitePreset = BOXLITE_PRESET): RadarConfig {
  return {
    ...config,
    productName: preset.productName,
    icp: preset.icp,
    keywords: [...preset.keywords],
    competitors: [...preset.competitors],
    icpRoles: [...preset.icpRoles],
    painKeywords: [...preset.painKeywords],
  };
}

/**
 * The paid-Monid budget a caller may spend. Anyone without an approved access session gets $0,
 * so the public deploy can only use free providers.
 */
export function paidBudgetFor(session: { authenticated: boolean }, preset: BoxlitePreset = BOXLITE_PRESET): number {
  return session.authenticated ? preset.paidMonidBudgetUsd : 0;
}

// ---------------------------------------------------------------------------
// sandbox-radar startups
// ---------------------------------------------------------------------------

export interface RadarStartup {
  name: string;
  domain?: string;
  description?: string;
  url?: string;
  /** The untouched source record, for fields this loader doesn't map. */
  raw: Record<string, unknown>;
}

export interface SandboxRadarLoad {
  source: 'url' | 'file' | 'empty';
  location?: string;
  startups: RadarStartup[];
  error?: string;
}

export const DEFAULT_SANDBOX_RADAR_PATH = '../sandbox-radar/public/data.json';

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function domainOf(v: string | undefined): string | undefined {
  if (!v) return undefined;
  try {
    return new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return undefined;
  }
}

function recordsFrom(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    for (const key of ['startups', 'companies', 'data', 'items', 'results']) {
      if (Array.isArray(obj[key])) return obj[key] as unknown[];
    }
  }
  return [];
}

/** Maps one record; returns null if it has no usable name. */
export function toRadarStartup(rec: unknown): RadarStartup | null {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  const r = rec as Record<string, unknown>;
  const name = str(r.name) ?? str(r.company) ?? str(r.title);
  if (!name) return null;
  const url = str(r.website) ?? str(r.url) ?? str(r.homepage);
  return {
    name,
    domain: domainOf(str(r.domain) ?? url),
    description: str(r.description) ?? str(r.tagline) ?? str(r.one_liner) ?? str(r.oneLiner) ?? str(r.summary),
    url,
    raw: r,
  };
}

export function parseSandboxRadar(data: unknown): RadarStartup[] {
  return recordsFrom(data).map(toRadarStartup).filter((s): s is RadarStartup => s !== null);
}

/** Only fields present in the source; employees/funding/hiring stay unknown unless the record has them. */
export function toAccountInput(s: RadarStartup): AccountInput {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);
  return {
    name: s.name,
    domain: s.domain,
    description: s.description,
    industry: str(s.raw.industry),
    country: str(s.raw.country),
    employees: num(s.raw.employees) ?? num(s.raw.team_size) ?? num(s.raw.teamSize),
    fundingUsd: num(s.raw.fundingUsd) ?? num(s.raw.funding_usd),
    techStack: strings(s.raw.techStack),
    hiringRoles: strings(s.raw.hiringRoles),
    signals: strings(s.raw.signals),
  };
}

/**
 * Loads startups from SANDBOX_RADAR_URL (if set) or ../sandbox-radar/public/data.json.
 * Never throws: on failure returns { source: 'empty', startups: [], error }.
 */
export async function loadSandboxRadarStartups(
  opts: { url?: string; path?: string; timeoutMs?: number } = {}
): Promise<SandboxRadarLoad> {
  const url = opts.url ?? str(process.env.SANDBOX_RADAR_URL);
  if (url) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000), headers: { Accept: 'application/json' } });
      if (!res.ok) return { source: 'empty', location: url, startups: [], error: `HTTP ${res.status} from ${url}` };
      return { source: 'url', location: url, startups: parseSandboxRadar(await res.json()) };
    } catch (err) {
      return { source: 'empty', location: url, startups: [], error: `fetch failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const file = path.resolve(process.cwd(), opts.path ?? DEFAULT_SANDBOX_RADAR_PATH);
  try {
    if (!fs.existsSync(file)) return { source: 'empty', location: file, startups: [], error: `not found: ${file}` };
    return { source: 'file', location: file, startups: parseSandboxRadar(JSON.parse(fs.readFileSync(file, 'utf8'))) };
  } catch (err) {
    return { source: 'empty', location: file, startups: [], error: `read failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
