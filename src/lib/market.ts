/**
 * Market map: the ~660 AI-sandbox companies tracked by Sandbox Radar (../sandbox-radar/public/data.json, refreshed
 * every 6 h by its scraper). Loaded from RADAR_DATA_URL (hosted) or RADAR_DATA_FILE / the sibling repo (local),
 * cached 6 h. Joined with our judged leads, so each competitor shows how often buyers mention it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HOUR, cached } from './apiCache';
import type { PipelineState } from './types';

export interface MarketPerson {
  name: string;
  role?: string;
  linkedin?: string;
  x?: string;
  github?: string;
  confidence?: string;
}

export interface MarketCompany {
  id: number;
  name: string;
  website: string;
  segment: string;
  relevance: string;
  isolation: string;
  oss: string;
  repo: string;
  stars: number;
  starsGained: number;
  lastPushDays: number | null;
  discord: string;
  discordMembers: number;
  x: string;
  linkedin: string;
  ycBatch: string;
  teamSize: string;
  careers: string;
  openRoles: string[];
  people: MarketPerson[];
  score: number;
  /** How many of our judged leads mention this company (by name). */
  leadMentions: number;
  /** Indexes of those leads. */
  mentionedBy: number[];
}

export interface MarketData {
  generatedAt: string | null;
  source: string;
  companies: MarketCompany[];
  activity: Array<{ date: string; type: string; company: string; text: string; url: string }>;
  error?: string;
}

const s = (v: unknown): string => (typeof v === 'string' ? v : '');
const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const o = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function localFile(): string {
  return process.env.RADAR_DATA_FILE?.trim() || path.resolve(process.cwd(), '..', 'sandbox-radar', 'public', 'data.json');
}

async function loadRaw(): Promise<{ raw: Record<string, unknown>; source: string }> {
  const url = process.env.RADAR_DATA_URL?.trim();
  if (url) {
    const { value } = await cached(`market:${url}`, 6 * HOUR, async () => {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
      return res.json();
    });
    return { raw: o(value), source: url };
  }
  const file = localFile();
  return { raw: o(JSON.parse(fs.readFileSync(file, 'utf8'))), source: file };
}

/** Words that are company names here but also ordinary text in a sandbox discussion. */
const GENERIC = new Set(
  'sandbox sandboxes agent agents runtime kernel namespace machines machine boat boxd cloud box code exec computer browser compute container containers vm micro run sdk api platform local studio hyper matrix spawn shell secure case use open free fast simple'.split(' ')
);
const HOSTS = new Set(['pages', 'web', 'app', 'io', 'github', 'gitlab', 'huggingface', 'npmjs', 'pypi', 'vercel', 'netlify', 'notion', 'medium', 'substack', 'linkedin', 'twitter', 'x']);

/**
 * Distinctive tokens for a company: its domain label (daytona.io -> daytona, e2b.dev -> e2b) and its name when the
 * name is one word. Generic words and code-hosting domains are dropped, so "kernel" or "sandboxes" never match.
 */
export function companyTokens(name: string, website: string): string[] {
  const out = new Set<string>();
  try {
    const host = new URL(website).hostname.replace(/^www\./, '').split('.');
    const label = host.length >= 2 ? host[host.length - 2] : host[0];
    if (label && label.length >= 3 && !HOSTS.has(label) && !GENERIC.has(label)) out.add(label.toLowerCase());
  } catch {
    /* no website */
  }
  const base = name.replace(/\s*\(.*\)\s*/g, '').trim().toLowerCase();
  if (base.length >= 4 && !/\s/.test(base) && !GENERIC.has(base)) out.add(base);
  return [...out];
}

function mentionRe(name: string, website: string): RegExp | null {
  const toks = companyTokens(name, website);
  if (!toks.length) return null;
  return new RegExp(`\\b(?:${toks.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i');
}

export function normalizeCompanies(raw: Record<string, unknown>, state?: PipelineState): MarketCompany[] {
  const live = (state?.leads ?? []).filter((l) => l.status !== 'skipped');
  const leadTexts = live.map((l) => ({ index: l.index, text: `${l.title}\n${l.snippet}` }));
  return arr(raw.companies).map((c) => {
    const x = o(c);
    const re = mentionRe(s(x.name), s(x.website));
    return {
      id: n(x.id),
      name: s(x.name),
      website: s(x.website),
      segment: s(x.segment),
      relevance: s(x.relevance),
      isolation: s(x.isolation),
      oss: s(x.oss),
      repo: s(x.repo),
      stars: n(x.stars),
      starsGained: n(x.stars_gained),
      lastPushDays: typeof x.last_push_days === 'number' ? x.last_push_days : null,
      discord: s(x.discord),
      discordMembers: n(x.discord_members),
      x: s(x.company_x),
      linkedin: s(x.company_linkedin),
      ycBatch: s(x.yc_batch),
      teamSize: s(x.team_size),
      careers: s(x.careers),
      openRoles: arr(x.open_roles).map(s).filter(Boolean),
      people: arr(x.people).map((p) => {
        const q = o(p);
        return { name: s(q.name), role: s(q.role) || undefined, linkedin: s(q.linkedin) || undefined, x: s(q.x) || undefined, github: s(q.github) || undefined, confidence: s(q.confidence) || undefined };
      }),
      score: n(x.score),
      ...((m) => ({ leadMentions: m.length, mentionedBy: m }))(re ? leadTexts.filter((t) => re.test(t.text)).map((t) => t.index) : []),
    };
  });
}

export async function loadMarket(state?: PipelineState): Promise<MarketData> {
  try {
    const { raw, source } = await loadRaw();
    return {
      generatedAt: s(raw.generated_at) || null,
      source,
      companies: normalizeCompanies(raw, state),
      activity: arr(raw.activity)
        .slice(0, 80)
        .map((a) => {
          const x = o(a);
          return { date: s(x.date), type: s(x.type), company: s(x.company), text: s(x.text), url: s(x.url) };
        }),
    };
  } catch (err) {
    return {
      generatedAt: null,
      source: process.env.RADAR_DATA_URL?.trim() || localFile(),
      companies: [],
      activity: [],
      error: `Market data unavailable: ${err instanceof Error ? err.message : String(err)}. Set RADAR_DATA_URL (hosted) or RADAR_DATA_FILE.`,
    };
  }
}
