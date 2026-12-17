import fs from 'node:fs';
import path from 'node:path';
import type { PipelineState, RadarConfig, SignalLead } from './types';

const ROOT = process.cwd();
const DEFAULT_CONFIG_PATH = path.join(ROOT, 'radar.config.json');
const IS_VERCEL = Boolean(process.env.VERCEL);
const DATA_DIR = IS_VERCEL ? path.join('/tmp', 'steroidgtm') : path.join(ROOT, 'data');
const RUNTIME_CONFIG_PATH = IS_VERCEL ? path.join(DATA_DIR, 'radar.config.json') : DEFAULT_CONFIG_PATH;
const STATE_PATH = path.join(DATA_DIR, 'state.json');
const OPENCRM_PATH = path.join(DATA_DIR, 'opencrm.md');

export function getOpenCrmPath(): string {
  return OPENCRM_PATH;
}

export function loadConfig(): RadarConfig {
  const targetPath = fs.existsSync(RUNTIME_CONFIG_PATH) ? RUNTIME_CONFIG_PATH : DEFAULT_CONFIG_PATH;
  const raw = fs.readFileSync(targetPath, 'utf8');
  return JSON.parse(raw) as RadarConfig;
}

export function saveConfig(config: RadarConfig): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(RUNTIME_CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf8');
}

export function loadState(): PipelineState {
  const config = loadConfig();
  if (!fs.existsSync(STATE_PATH)) {
    return { config, leads: [], traces: [] };
  }
  const parsed = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) as PipelineState;
  return { ...parsed, config };
}

function renderOpenCrmMarkdown(state: PipelineState): string {
  const lines: string[] = [
    `# OpenCRM Pipeline — ${state.config.productName}`,
    '',
    `- **ICP:** ${state.config.icp}`,
    `- **Free Discovery Channels:** ${state.config.freeChannels.join(', ')} ($0 via Monid FreeAPI)`,
    `- **Targeted Outbound Channel:** ${state.config.outboundChannel}`,
    `- **Last Scan:** ${state.lastScanAt ?? 'never'}`,
    '',
    '## Leads',
    '',
  ];

  if (state.leads.length === 0) {
    lines.push('_No leads scanned yet. Text `scan` in iMessage to run Monid FreeAPI discovery._');
  } else {
    for (const lead of state.leads) {
      lines.push(
        `### #${lead.index} [${lead.status.toUpperCase()}] (${lead.intentScore}/10) — ${lead.source.toUpperCase()} · ${lead.author}`,
        `- **Title:** ${lead.title}`,
        `- **URL:** ${lead.url}`,
        `- **Why:** ${lead.intentReason}`,
        lead.linkedinProfile
          ? `- **LinkedIn:** ${lead.linkedinProfile.name} (${lead.linkedinProfile.headline} @ ${lead.linkedinProfile.company}) — ${lead.linkedinProfile.profileUrl}`
          : `- **LinkedIn:** _Not enriched yet (reply \`enrich ${lead.index}\`)_`,
        `- **Draft Reply:** ${lead.draftReply}`,
        `- **Draft LinkedIn DM:** ${lead.draftLinkedInDm}`,
        ''
      );
    }
  }

  return lines.join('\n');
}

export function saveState(state: PipelineState): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.writeFileSync(OPENCRM_PATH, renderOpenCrmMarkdown(state), 'utf8');
}

export function findLeadByIndex(leads: SignalLead[], idx: number): SignalLead | undefined {
  return leads.find((l) => l.index === idx);
}

// ---------------------------------------------------------------------------
// Durable persistence: Upstash Redis over REST (no SDK). The sync functions above stay the local
// store; these async ones add Redis as the source of truth when UPSTASH_REDIS_REST_URL/TOKEN are set.
// ---------------------------------------------------------------------------

interface UpstashConfig {
  url: string;
  token: string;
  key: string;
}

/** Read at call time so tests and runtime env changes apply. */
export function getUpstashConfig(): UpstashConfig | null {
  // Vercel's Upstash integration names these KV_REST_API_*; a manual Upstash setup uses UPSTASH_REDIS_REST_*.
  const url = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL)?.trim().replace(/\/+$/, '');
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN)?.trim();
  if (!url || !token) return null;
  return { url, token, key: process.env.STEROIDGTM_REDIS_KEY?.trim() || 'steroidgtm:state' };
}

/** Runs one Redis command via Upstash's REST API: POST <url> with a JSON command array. */
async function upstash(cfg: UpstashConfig, command: string[]): Promise<unknown> {
  try {
    return await upstashOnce(cfg, command);
  } catch {
    // one retry: a large state over a slow link sometimes arrives cut off
    return upstashOnce(cfg, command);
  }
}

async function upstashOnce(cfg: UpstashConfig, command: string[]): Promise<unknown> {
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json().catch(() => null)) as { result?: unknown; error?: string } | null;
  if (!res.ok || !body || body.error) {
    throw new Error(`Upstash ${command[0]} failed (${res.status}): ${body?.error ?? 'no response body'}`);
  }
  return body.result ?? null;
}

/**
 * Loads state from Upstash when configured, else from disk (loadState()).
 * An empty Redis key (first run) falls back to the local state so existing data seeds Redis on the next save.
 * The config stored with the state wins over the local radar.config.json, which may be stale on a fresh
 * serverless instance.
 */
export async function loadStateAsync(): Promise<PipelineState> {
  const cfg = getUpstashConfig();
  if (!cfg) return loadState();
  const raw = await upstash(cfg, ['GET', cfg.key]);
  if (raw === null || raw === undefined || raw === '') return loadState();
  if (typeof raw !== 'string') throw new Error('Upstash GET returned a non-string value');
  const parsed = JSON.parse(raw) as Partial<PipelineState>;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.leads)) {
    throw new Error(`Upstash key ${cfg.key} does not hold a SteroidGTM state`);
  }
  return {
    ...parsed,
    config: parsed.config ?? loadConfig(),
    leads: parsed.leads,
    traces: Array.isArray(parsed.traces) ? parsed.traces : [],
  } as PipelineState;
}

/** Saves to disk (keeps opencrm.md fresh) and, when configured, to Upstash. Redis errors are thrown, not swallowed. */
export async function saveStateAsync(state: PipelineState): Promise<void> {
  saveState(state);
  const cfg = getUpstashConfig();
  if (!cfg) return;
  await upstash(cfg, ['SET', cfg.key, JSON.stringify(state)]);
}

/**
 * Runs `fn` (which may use the sync loadState/saveState) against the durable state:
 * pull from Redis into the local files, run, push the result back. Without Upstash it just runs `fn`.
 * Last write wins: two overlapping invocations can overwrite each other's changes.
 */
export async function withPersistentState<T>(fn: () => Promise<T>): Promise<{ result: T; state: PipelineState }> {
  if (!getUpstashConfig()) {
    const result = await fn();
    return { result, state: loadState() };
  }
  const remote = await loadStateAsync();
  saveConfig(remote.config);
  saveState(remote);
  const result = await fn();
  const state = loadState();
  await saveStateAsync(state);
  return { result, state };
}

// ---------------------------------------------------------------------------
// One shared pipeline for every surface (/secret via /api/app, / via /api/state + /api/command, /simulator via
// /api/demo). Same source as above (Redis when configured, else disk), plus seed-on-empty. The seeder is passed in
// (seedLeads.ts) so this file stays free of lead-logic imports.
// ---------------------------------------------------------------------------

/** Fills an empty state in place (e.g. with the judged seed leads). Returns true if it changed anything. */
export type StateSeeder = (state: PipelineState) => boolean;

/** Where a shared-state write ended up. 'none' = Redis is the source of truth and this caller may not write to it. */
export type SharedSave = 'redis' | 'local' | 'none';

/**
 * loadStateAsync() plus seed-on-empty: a fresh deployment (or one without Redis, where nothing persists) shows
 * the seed instead of an empty pipeline. The seed is saved once (Redis when configured, else disk); a failed
 * save (read-only filesystem, Redis hiccup) still returns the seeded state for this request.
 */
export async function loadSharedState(seed?: StateSeeder): Promise<PipelineState> {
  const state = await loadStateAsync();
  if (seed && (state.leads ?? []).length === 0 && seed(state)) {
    try {
      if (getUpstashConfig()) await saveStateAsync(state);
      else saveState(state);
    } catch {
      /* show the seed anyway */
    }
  }
  return state;
}

/**
 * Like withPersistentState, but seeds an empty state first, and writes back to Redis only when `persist` is true.
 * Public callers get persist=false: they work on a throwaway local copy of the shared pipeline, so an anonymous
 * "scan" (which replaces the lead list) or "skip 1" can't change the judged leads everyone else sees.
 * Without Redis the local files are the store, so changes are kept either way (local dev, unchanged behaviour).
 */
export async function withSharedState<T>(
  fn: () => Promise<T>,
  opts: { persist: boolean; seed?: StateSeeder }
): Promise<{ result: T; state: PipelineState; saved: SharedSave }> {
  const shared = await loadSharedState(opts.seed);
  const redis = getUpstashConfig() !== null;
  if (redis) {
    // Give the sync code (loadState/saveState) the shared state as its working copy.
    saveConfig(shared.config);
    saveState(shared);
  }
  const result = await fn();
  const state = loadState();
  if (!redis) return { result, state, saved: 'local' };
  if (!opts.persist) return { result, state, saved: 'none' };
  await saveStateAsync(state);
  return { result, state, saved: 'redis' };
}
