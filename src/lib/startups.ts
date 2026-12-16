/**
 * BoxLite ICP fit for the Sandbox Radar companies (served by /api/startups).
 *
 * Sandbox Radar is mostly a map of companies that SELL sandboxes/compute, so the fit score must not reward
 * "mentions sandbox". Rules:
 *  - Seller segments (agent sandbox, runtime/isolation, local-first, dev environment, GPU) and named competitors
 *    are disqualified: score 0, reason says why.
 *  - Buyer segments (agent platform, computer-use, browser agents, unified agent APIs) earn the biggest weight.
 *  - Everything else comes from the radar record itself (isolation text, team size, open roles). Missing data is
 *    "unknown" and never counts as met (qualify.ts), so a sparse record can't reach the fit threshold.
 *
 * The segment split is an assumption from Sandbox Radar's segment labels; adjust SELLER_SEGMENTS / BUYER_SEGMENTS
 * if a segment means something else in the data.
 */
import { BOXLITE_COMPETITORS } from './boxlitePreset';
import type { MarketCompany } from './market';
import { qualifyAccount, type AccountInput, type IcpQualifierConfig, type QualificationResult } from './qualify';

/** The "80% ICP fit" line. */
export const FIT_THRESHOLD = 80;

export const SEGMENT_LABELS: Record<string, string> = {
  core: 'Agent sandbox',
  runtime: 'Runtime / isolation',
  computer: 'Computer-use',
  platform: 'Agent platform',
  local: 'Local-first',
  browser: 'Browser',
  unified: 'Unified API',
  gpu: 'GPU',
  dev: 'Dev environment',
};

/** Segments whose companies sell sandboxes or compute: competitors, not buyers. */
export const SELLER_SEGMENTS = new Set(['core', 'runtime', 'local', 'dev', 'gpu']);
/** Segments whose companies run agent-generated code for their users: the BoxLite ICP. */
export const BUYER_SEGMENTS = new Set(['platform', 'computer', 'browser', 'unified']);

/** BoxLite preset competitors plus the AGENTS.md rubric list. Matched as whole words on the company name. */
export const RADAR_COMPETITORS = [
  ...BOXLITE_COMPETITORS,
  'Fly.io',
  'Docker Sandboxes',
  'Vercel Sandbox',
  'Cloudflare Sandbox',
  'Runloop',
  'Morph',
  'Northflank',
  'smolvm',
  'BoxLite',
];

const BUYER_SEGMENT_TAG = 'icp-buyer-segment';

export const RADAR_ICP: IcpQualifierConfig = {
  passScore: FIT_THRESHOLD,
  qualifiers: [
    {
      id: 'buyer-segment',
      description: 'Builds an agent product that runs code for users (agent platform, computer-use, browser, unified API)',
      weight: 4,
      criterion: { field: 'industry', op: 'includesAny', values: [BUYER_SEGMENT_TAG] },
    },
    {
      id: 'isolation-need',
      description: 'Record mentions code execution or isolation',
      weight: 3,
      criterion: {
        field: 'description',
        op: 'includesAny',
        values: ['sandbox', 'code execution', 'execute code', 'microvm', 'firecracker', 'gvisor', 'container', 'docker', 'isolation', 'vm', 'kvm'],
      },
    },
    { id: 'min-size', description: 'At least 2 people', weight: 1, criterion: { field: 'employees', op: 'gte', value: 2 } },
    { id: 'max-size', description: 'At most 500 people', weight: 1, criterion: { field: 'employees', op: 'lte', value: 500 } },
    {
      id: 'hiring-infra',
      description: 'Hiring infra / platform / backend / ML / agent engineers',
      weight: 1,
      criterion: { field: 'hiringRoles', op: 'includesAny', values: ['infrastructure', 'infra', 'platform', 'backend', 'ml', 'machine learning', 'agent', 'agents', 'runtime'] },
    },
  ],
  disqualifiers: [
    { id: 'is-competitor', description: 'Is a sandbox competitor', criterion: { field: 'name', op: 'includesAny', values: RADAR_COMPETITORS } },
    { id: 'seller-segment', description: 'Sells sandboxes / compute (Sandbox Radar segment)', criterion: { field: 'industry', op: 'includesAny', values: ['seller-segment'] } },
  ],
};

/** "12" -> 12, "2-10" / "2–10" -> 6, "1,000+" -> 1000; anything else -> undefined (unknown). */
export function parseTeamSize(raw: string): number | undefined {
  const nums = (raw.replace(/,/g, '').match(/\d+/g) ?? []).map(Number).filter((n) => Number.isFinite(n));
  if (nums.length === 0) return undefined;
  if (nums.length >= 2 && /[-–]|to/.test(raw)) return Math.round((nums[0] + nums[1]) / 2);
  return nums[0];
}

/** Sortable key for YC batch labels ("Winter 2027", "W27", "Fall 2026", "X25"); unknown formats sort last. */
export function batchSortKey(batch: string): number {
  const m = batch.trim().match(/^(winter|spring|summer|fall|autumn|w|x|s|f)\s*'?(\d{2}|\d{4})$/i);
  if (!m) return -1;
  const season: Record<string, number> = { winter: 0, w: 0, spring: 1, x: 1, summer: 2, s: 2, fall: 3, autumn: 3, f: 3 };
  const y = Number(m[2]);
  return (y < 100 ? 2000 + y : y) * 10 + (season[m[1].toLowerCase()] ?? 0);
}

export function accountInputFor(c: MarketCompany): AccountInput {
  const tags = [SELLER_SEGMENTS.has(c.segment) ? 'seller-segment' : '', BUYER_SEGMENTS.has(c.segment) ? BUYER_SEGMENT_TAG : ''].filter(Boolean);
  return {
    name: c.name || undefined,
    domain: c.website || undefined,
    // Only text the radar record actually has: segment label and isolation notes.
    description: [SEGMENT_LABELS[c.segment] ?? c.segment, c.isolation].filter(Boolean).join('. ') || undefined,
    industry: c.segment ? `${c.segment} ${tags.join(' ')}`.trim() : undefined,
    employees: c.teamSize ? parseTeamSize(c.teamSize) : undefined,
    hiringRoles: c.openRoles.length ? c.openRoles : undefined,
  };
}

export interface StartupPerson {
  name: string;
  role?: string;
  linkedin?: string;
  github?: string;
  x?: string;
}

export interface StartupRow {
  id: number;
  name: string;
  ycBatch: string;
  /** Built from the radar record: segment label + isolation notes. */
  description: string;
  website: string;
  segment: string;
  segmentLabel: string;
  relevance: string;
  teamSize: string;
  openRoles: string[];
  companyLinkedin: string;
  /** Founders / execs first. */
  founders: StartupPerson[];
  radarScore: number;
  fit: { score: number; pass: boolean; reason: string; disqualifiedBy?: string };
}

const FOUNDER_RE = /\b(founder|co-?founder|ceo|cto|chief)\b/i;

export function toStartupRow(c: MarketCompany, result: QualificationResult = qualifyAccount(accountInputFor(c), RADAR_ICP)): StartupRow {
  const founders = [...c.people]
    .filter((p) => p.name)
    .sort((a, b) => Number(FOUNDER_RE.test(b.role ?? '')) - Number(FOUNDER_RE.test(a.role ?? '')))
    .map((p) => ({ name: p.name, role: p.role, linkedin: p.linkedin, github: p.github, x: p.x }));
  return {
    id: c.id,
    name: c.name,
    ycBatch: c.ycBatch,
    description: [SEGMENT_LABELS[c.segment] ?? c.segment, c.isolation].filter(Boolean).join(' · '),
    website: c.website,
    segment: c.segment,
    segmentLabel: SEGMENT_LABELS[c.segment] ?? c.segment,
    relevance: c.relevance,
    teamSize: c.teamSize,
    openRoles: c.openRoles,
    companyLinkedin: c.linkedin,
    founders,
    radarScore: c.score,
    fit: { score: result.score, pass: result.pass, reason: result.reason, disqualifiedBy: result.disqualifiedBy },
  };
}

export interface StartupQuery {
  q?: string;
  batch?: string;
  /** Only rows at or above FIT_THRESHOLD. */
  fitOnly?: boolean;
  limit?: number;
}

export interface StartupResponse {
  /** Rows matching the filters (before the limit). */
  total: number;
  /** All companies in the radar data. */
  totalAll: number;
  /** Companies at or above the fit threshold, across all data. */
  fitCount: number;
  fitThreshold: number;
  /** Batches present in the data, newest first, with counts. */
  batches: Array<{ batch: string; count: number }>;
  startups: StartupRow[];
}

export function queryStartups(companies: MarketCompany[], query: StartupQuery = {}): StartupResponse {
  const rows = companies.map((c) => toStartupRow(c));
  const needle = query.q?.trim().toLowerCase() ?? '';
  const batch = query.batch?.trim().toLowerCase() ?? '';
  const limit = Math.min(200, Math.max(1, query.limit ?? 50));

  const matched = rows
    .filter((r) => !batch || r.ycBatch.toLowerCase() === batch)
    .filter((r) => !query.fitOnly || r.fit.score >= FIT_THRESHOLD)
    .filter(
      (r) =>
        !needle ||
        [r.name, r.website, r.description, r.ycBatch, ...r.openRoles, ...r.founders.map((p) => p.name)].join(' ').toLowerCase().includes(needle)
    )
    .sort((a, b) => b.fit.score - a.fit.score || b.radarScore - a.radarScore || a.name.localeCompare(b.name));

  const counts = new Map<string, number>();
  for (const r of rows) if (r.ycBatch) counts.set(r.ycBatch, (counts.get(r.ycBatch) ?? 0) + 1);

  return {
    total: matched.length,
    totalAll: rows.length,
    fitCount: rows.filter((r) => r.fit.score >= FIT_THRESHOLD).length,
    fitThreshold: FIT_THRESHOLD,
    batches: [...counts.entries()]
      .map(([b, count]) => ({ batch: b, count }))
      .sort((a, b) => batchSortKey(b.batch) - batchSortKey(a.batch) || b.count - a.count || a.batch.localeCompare(b.batch)),
    startups: matched.slice(0, limit),
  };
}
