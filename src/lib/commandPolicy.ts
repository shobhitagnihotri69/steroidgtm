/**
 * Who may run what on the public chat endpoints (/api/demo for the simulator, /api/command for the console at /console).
 *
 *  - $0 commands (scan, who, help, status, approve, skip, track, icp, providers, seq, queue, export, ...) are public.
 *  - Commands that can spend money (Monid paid endpoints, LLM calls) need privileged access: an
 *    `Authorization: Bearer <ADMIN_SECRET>` header or an approved /api/access session cookie. Local dev with no
 *    secret configured (and not on Vercel) counts as privileged, the same rule as appAuth and the cron routes.
 *  - Responses to unprivileged callers are sanitized: no access requests, emails, private notes or outbox recipients.
 *
 * The paid list mirrors the router in agent.ts. A command is paid if it can call a priced endpoint when
 * MONID_API_KEY is set, even if a given run happens to cost $0.
 */
import { accessTokenSecret, bearerMatches, resolveSession } from './accessGate';
import type { DashboardSnapshot } from './dashboard';
import type { PipelineState, SignalLead } from './types';

export interface CommandClass {
  paid: boolean;
  /** What the paid command spends on, for the "needs access" reply. */
  label?: string;
}

const PAID_COMMANDS: Array<[RegExp, string]> = [
  [/^enrich\s+\S/, 'LinkedIn / company enrichment via paid Monid endpoints'],
  [/^(?:waterfall|enrich-hot)$/, 'LinkedIn enrichment for every hot lead'],
  [/^email\s+\S/, 'work-email finder + verification waterfall'],
  [/^signals\s+\S/, 'company funding / hiring / tech-stack lookups'],
  [/^research\s+\S/, 'web search + page fetch (and an LLM when configured)'],
  [/^leads\s+\S/, 'people search (paid lookups within a cap)'],
  [/^watch\s+\S/, 'competitor watch (paid web search)'],
  [/^(?:teardown|setup)\s+\S/, 'growth teardown (paid page scrape)'],
];

const MAX_USD_RE = /--?max[-_]usd(?:=|\s+)\$?(\d+(?:\.\d+)?)/i;

export function classifyCommand(text: string): CommandClass {
  const t = text.trim();
  const lower = t.toLowerCase();
  const maxUsd = t.match(MAX_USD_RE);
  if (maxUsd && Number(maxUsd[1]) > 0) return { paid: true, label: `a paid budget (--max-usd ${maxUsd[1]})` };
  for (const [re, label] of PAID_COMMANDS) if (re.test(lower)) return { paid: true, label };
  return { paid: false };
}

/**
 * Admin bearer, approved session cookie, or local dev without any secret configured.
 * Unlike appAuth, the /secret "open mode" does NOT grant this: open mode is for browsing, not spending.
 */
export function hasPrivilegedAccess(
  req: Request,
  state: PipelineState,
  opts: { isPublic?: boolean; adminSecret?: string; tokenSecret?: string } = {}
): boolean {
  const isPublic = opts.isPublic ?? Boolean(process.env.VERCEL);
  const admin = opts.adminSecret ?? process.env.ADMIN_SECRET?.trim();
  const secret = opts.tokenSecret ?? accessTokenSecret();
  if (admin && bearerMatches(req, admin)) return true;
  if (secret && resolveSession(req, state, secret).authenticated) return true;
  return !isPublic && !admin && !secret;
}

export function needsAccessReply(command: string, label?: string): string {
  return [
    `Needs access: "${command.trim().slice(0, 80)}" runs ${label ?? 'a paid lookup'}, which is charged to this deployment's Monid wallet.`,
    `Free for everyone: scan, who <handle>, status, approve <#>, skip <#>, track, icp, providers, help.`,
    `To run paid commands: sign in through the private lead console link (approved email) or send Authorization: Bearer <ADMIN_SECRET>. Or run SteroidGTM locally with your own MONID_API_KEY.`,
  ].join('\n');
}

/** Appended to replies when a public caller's changes were not written to the shared (Redis) pipeline. */
export const PREVIEW_NOTE =
  '(Preview: changes from this chat are not saved to the shared pipeline. Sign in through the private lead console link to save them.)';

// ---------------------------------------------------------------------------
// Sanitizing
// ---------------------------------------------------------------------------

function omitKeys<T extends object>(obj: T, keys: string[]): T {
  const copy: Record<string, unknown> = { ...(obj as Record<string, unknown>) };
  for (const k of keys) delete copy[k];
  return copy as T;
}

/** Drops emails (raw contact + enriched contact card) and private notes. Public profile links stay. */
export function sanitizeLead<T extends SignalLead>(lead: T): T {
  const copy = omitKeys(lead, ['notes']) as T & { contactCard?: object };
  if (copy.contact) copy.contact = omitKeys(copy.contact, ['email']);
  if (copy.contactCard && typeof copy.contactCard === 'object') copy.contactCard = omitKeys(copy.contactCard, ['email', 'steps']);
  return copy;
}

/** The fields the simulator renders, minus PII. Never includes access requests, outbox, inbox or sequences. */
export type PublicState = Pick<PipelineState, 'config' | 'leads' | 'traces' | 'totalSpentUsd' | 'lastScanAt'>;

export function sanitizeState(state: PipelineState): PublicState {
  return {
    config: state.config,
    leads: (state.leads ?? []).map(sanitizeLead),
    traces: state.traces ?? [],
    totalSpentUsd: state.totalSpentUsd ?? 0,
    lastScanAt: state.lastScanAt,
  };
}

/** Full state minus access requests (those are admin-only, served by /api/access). */
export function stateWithoutAccessRequests(state: PipelineState): PipelineState {
  return omitKeys(state, ['accessRequests']);
}

/** Command Center snapshot without emails, private notes or outbox recipients. */
export function sanitizeSnapshot(snap: DashboardSnapshot): DashboardSnapshot {
  return {
    ...snap,
    leads: snap.leads.map(sanitizeLead),
    outbox: snap.outbox.map((m) => omitKeys(m, ['to'])),
  };
}
