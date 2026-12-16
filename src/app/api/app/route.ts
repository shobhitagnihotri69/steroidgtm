/**
 * Product API behind /secret (the BoxLite x Sandbox Radar console). One route, one server-side auth check
 * (src/lib/appAuth.ts) for every view and action. All lead logic lives in src/lib/tools.ts, shared with MCP, so
 * the UI and every AI (Claude, Gemini, ChatGPT, Codex) see and change the same data.
 */
import { appAuth } from '../../../lib/appAuth';
import { usageSnapshot } from '../../../lib/apiCache';
import { DEFAULT_COMPETITOR_PACKAGES, configuredBoards, parseBoardSpecs, scanJobBoards, searchCompetitorImports } from '../../../lib/buyerSources';
import { applyContact, enrichTopLeads } from '../../../lib/enrich';
import { formatIdentityCard, parseHandle, resolveIdentity } from '../../../lib/identity';
import { createDefaultRegistry } from '../../../lib/providers';
import { addToInbox, getInbox, listInbox, pruneInbox, recordSweep, sweep, sweepLog } from '../../../lib/inbox';
import { loadMarket } from '../../../lib/market';
import { approveItem, markSent, rejectItem, retryItem, tick } from '../../../lib/sequences';
import { getUpstashConfig, loadState, loadStateAsync, saveState, saveStateAsync, withPersistentState } from '../../../lib/store';
import { SEED_LEADS } from '../../../lib/seedLeads';
import {
  ALL_SOURCES,
  DEFAULT_BUYER_PHRASES,
  LINKEDIN_POSTS_USD,
  VERDICTS,
  findPeople,
  findSignals,
  getWorkEmail,
  listJudgedLeads,
  monidWalletUsd,
  saveVerdicts,
  type JudgedLead,
  type SignalSource,
  type Verdict,
  type VerdictInput,
} from '../../../lib/tools';
import type { PipelineState } from '../../../lib/types';

/** Leads judged per day and candidates found per day, last 14 days (UTC dates). */
function daily(state: PipelineState) {
  const days: Array<{ date: string; leads: number; found: number }> = [];
  const idx = new Map<string, number>();
  for (let i = 13; i >= 0; i--) {
    const date = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    idx.set(date, days.length);
    days.push({ date, leads: 0, found: 0 });
  }
  for (const l of (state.leads ?? []) as JudgedLead[]) {
    if (l.status === 'skipped') continue;
    const i = idx.get((l.judgedAt ?? l.createdAt ?? '').slice(0, 10));
    if (i !== undefined) days[i].leads++;
  }
  for (const s of sweepLog(state)) {
    const i = idx.get(s.at.slice(0, 10));
    if (i !== undefined) days[i].found += s.added;
  }
  return days;
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const NO_STORE = { 'Cache-Control': 'no-store' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });
const MAX_BODY = 200_000;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const strs = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()) : undefined);

/** An empty state (fresh deployment, or no Redis so nothing persisted) gets the judged seed leads. */
async function withSeed(state: PipelineState): Promise<PipelineState> {
  if ((state.leads ?? []).length > 0) return state;
  saveVerdicts(state, SEED_LEADS);
  try {
    if (getUpstashConfig()) await saveStateAsync(state);
    else saveState(state);
  } catch {
    // read-only filesystem or Redis hiccup: still show the seed for this request
  }
  return state;
}

async function authed(req: Request): Promise<{ state: PipelineState; denied?: Response; open?: boolean }> {
  const state = await withSeed(await loadStateAsync());
  const a = appAuth(req, state);
  if (!a.ok) return { state, denied: json({ ok: false, error: 'unauthorized', signedInAs: a.email }, 401) };
  return { state, open: a.mode === 'open' };
}

function overview(state: PipelineState) {
  const leads = (state.leads ?? []) as JudgedLead[];
  const live = leads.filter((l) => l.status !== 'skipped');
  const weekAgo = Date.now() - 7 * 86_400_000;
  const byVerdict: Record<string, number> = {};
  for (const l of live) byVerdict[l.verdict ?? 'unjudged'] = (byVerdict[l.verdict ?? 'unjudged'] ?? 0) + 1;
  const bySource: Record<string, number> = {};
  for (const l of live) bySource[l.source] = (bySource[l.source] ?? 0) + 1;
  const outbox = state.outbox ?? [];
  return {
    productName: state.config.productName,
    totals: {
      leads: live.length,
      peak: live.filter((l) => (l.intentScore ?? 0) >= 8).length,
      newThisWeek: live.filter((l) => Date.parse(l.judgedAt ?? l.createdAt) >= weekAgo).length,
      withEmail: live.filter((l) => l.contact?.email).length,
      judged: leads.length + ((state as PipelineState & { seenUrls?: string[] }).seenUrls?.length ?? 0),
    },
    byVerdict,
    bySource,
    peak: listJudgedLeads(state, { minScore: 7, limit: 8 }),
    outbox: {
      pending: outbox.filter((m) => m.status === 'pending_approval').length,
      approved: outbox.filter((m) => m.status === 'approved').length,
      sent: outbox.filter((m) => m.status === 'sent').length,
      blocked: outbox.filter((m) => m.status === 'blocked').length,
    },
    spentUsd: state.totalSpentUsd ?? 0,
    inbox: { size: getInbox(state).length, top: listInbox(state, { minPriority: 5 }).length },
    lastSweep: sweepLog(state).at(-1) ?? null,
    daily: daily(state),
  };
}

export async function GET(req: Request): Promise<Response> {
  try {
    const { state, denied } = await authed(req);
    if (denied) return denied;
    const view = new URL(req.url).searchParams.get('view') ?? 'overview';
    switch (view) {
      case 'overview':
        return json({ ok: true, ...overview(state), usage: usageSnapshot(), walletUsd: await monidWalletUsd() });
      case 'inbox': {
        const sp = new URL(req.url).searchParams;
        pruneInbox(state);
        return json({ ok: true, items: listInbox(state, { limit: 300, source: sp.get('source') || undefined }), size: getInbox(state).length, sweeps: sweepLog(state).slice(-10).reverse() });
      }
      case 'leads':
        return json({ ok: true, leads: listJudgedLeads(state, { limit: 200 }) });
      case 'market':
        return json({ ok: true, ...(await loadMarket(state)) });
      case 'outbox':
        return json({ ok: true, outbox: (state.outbox ?? []).slice().reverse(), leads: (state.leads ?? []).map((l) => ({ id: l.id, index: l.index, author: l.author, title: l.title })) });
      case 'config':
        return json({
          ok: true,
          defaultPhrases: DEFAULT_BUYER_PHRASES,
          sources: ALL_SOURCES,
          verdicts: VERDICTS,
          linkedinUsd: LINKEDIN_POSTS_USD,
          hasMonid: Boolean(process.env.MONID_API_KEY?.trim()),
          hasGithubToken: Boolean(process.env.GITHUB_TOKEN?.trim()),
          jobBoards: configuredBoards(state.config).map((b) => `${b.provider}:${b.slug}`),
        });
      default:
        return json({ ok: false, error: `unknown view "${view}"` }, 400);
    }
  } catch (err) {
    return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
}

export async function POST(req: Request): Promise<Response> {
  const text = await req.text();
  if (text.length > MAX_BODY) return json({ ok: false, error: 'body too large' }, 413);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text || '{}');
  } catch {
    return json({ ok: false, error: 'invalid JSON' }, 400);
  }
  try {
    const { denied, open, state: authState } = await authed(req);
    if (denied) return denied;
    const action = str(body.action);
    // Open mode (no login): paid Monid calls are allowed only until total spend reaches PAID_SPEND_CAP_USD
    // (default $5), so a shared link can't drain the wallet. Logged-in/admin sessions keep the request's own cap.
    const spendCap = Math.max(0, Number(process.env.PAID_SPEND_CAP_USD ?? 5) || 0);
    const leftUsd = Math.max(0, spendCap - (authState.totalSpentUsd ?? 0));
    const paidCap = (v: number) => (open ? Math.min(v, leftUsd) : v);

    switch (action) {
      case 'find_signals': {
        const r = await findSignals(await loadStateAsync(), {
          phrases: strs(body.phrases),
          sources: strs(body.sources) as SignalSource[] | undefined,
          days: num(body.days),
          limit: num(body.limit),
          maxUsd: paidCap(num(body.maxUsd) ?? 0),
        });
        // Results go to the inbox (ranked) so nothing found is lost on refresh.
        const { result: added } = await withPersistentState(async () => {
          const st = loadState();
          if (r.spentUsd > 0) st.totalSpentUsd = Number(((st.totalSpentUsd ?? 0) + r.spentUsd).toFixed(5));
          const n = addToInbox(st, r.candidates);
          saveState(st);
          return n;
        });
        return json({ ok: true, added, found: r.candidates.length, reports: r.reports, spentUsd: r.spentUsd, skippedKnown: r.skippedKnown, skippedNegative: r.skippedNegative });
      }

      case 'sweep': {
        const sw = await sweep(() => loadStateAsync(), { days: num(body.days), sources: strs(body.sources) as SignalSource[] | undefined });
        const { result } = await withPersistentState(async () => {
          const st = loadState();
          const log = recordSweep(st, sw.log, sw.candidates);
          saveState(st);
          return { log, inboxSize: getInbox(st).length };
        });
        return json({ ok: true, ...result, problems: sw.problems });
      }

      case 'save_verdicts': {
        const verdicts = Array.isArray(body.verdicts) ? (body.verdicts as VerdictInput[]).slice(0, 100) : [];
        if (!verdicts.length) return json({ ok: false, error: 'verdicts must be a non-empty array' }, 400);
        const { result } = await withPersistentState(async () => {
          const st = loadState();
          const res = saveVerdicts(st, verdicts.map((v) => ({ ...v, judged_by: v.judged_by || 'human' })));
          saveState(st);
          return res;
        });
        return json({ ok: true, ...result });
      }

      case 'update_lead': {
        const index = num(body.index);
        const status = str(body.status);
        if (!index) return json({ ok: false, error: 'index is required' }, 400);
        if (status && !['new', 'enriched', 'approved', 'skipped'].includes(status)) return json({ ok: false, error: 'bad status' }, 400);
        const { result } = await withPersistentState(async () => {
          const st = loadState();
          const lead = st.leads.find((l) => l.index === index) as (JudgedLead & { notes?: string }) | undefined;
          if (!lead) return null;
          if (status) lead.status = status as JudgedLead['status'];
          if (typeof body.notes === 'string') lead.notes = body.notes.slice(0, 2000);
          const verdict = str(body.verdict) as Verdict | undefined;
          if (verdict && VERDICTS.includes(verdict)) lead.verdict = verdict;
          const tier = num(body.tier);
          if (tier !== undefined) (lead as JudgedLead).tier = Math.min(5, Math.max(1, Math.round(tier)));
          const score = num(body.score);
          if (score !== undefined) lead.intentScore = Math.min(10, Math.max(0, Math.round(score)));
          saveState(st);
          return lead;
        });
        return result ? json({ ok: true, lead: result }) : json({ ok: false, error: `lead #${index} not found` }, 404);
      }

      case 'who': {
        // Free identity card for a GitHub / X / Reddit / HN handle or profile URL. Read-only, $0 sources only.
        const handle = str(body.handle);
        if (!handle || handle.length > 200) return json({ ok: false, error: 'handle (GitHub/X/Reddit/HN handle or profile URL) is required' }, 400);
        const st = await loadStateAsync();
        const card = await resolveIdentity(parseHandle(handle), { registry: createDefaultRegistry(st.config) });
        return json({ ok: true, card, text: formatIdentityCard(card) });
      }

      case 'find_people': {
        const people = await findPeople({
          description: str(body.description),
          title: str(body.title),
          company: str(body.company),
          location: str(body.location),
          keywords: str(body.keywords),
          limit: num(body.limit),
        });
        return json({ ok: true, people });
      }

      case 'get_email': {
        const r = await getWorkEmail({ linkedin_url: str(body.linkedinUrl), first_name: str(body.firstName), last_name: str(body.lastName), company_domain: str(body.companyDomain) });
        const index = num(body.index);
        if (r.email && index) {
          await withPersistentState(async () => {
            const st = loadState();
            const lead = st.leads.find((l) => l.index === index);
            if (lead) {
              lead.contact = { ...lead.contact, email: r.email!, ...(str(body.linkedinUrl) ? { linkedin: str(body.linkedinUrl) } : {}) };
              saveState(st);
            }
          });
        }
        return json({ ok: true, ...r });
      }

      case 'enrich': {
        // One lead (index) or the top judged leads without contacts. Cheapest provider first, within maxUsd (default $0.50).
        const index = num(body.index);
        const maxUsd = paidCap(Math.min(1, Math.max(0, num(body.maxUsd) ?? 0.5)));
        const results = await enrichTopLeads(await loadStateAsync(), { indexes: index ? [index] : undefined, limit: num(body.limit), minScore: num(body.minScore), maxUsd });
        const spent = results.reduce((a, r) => a + r.card.costUsd, 0);
        await withPersistentState(async () => {
          const st = loadState();
          for (const r of results) {
            const lead = st.leads.find((l) => l.index === r.index);
            if (lead) applyContact(lead, r.card);
          }
          if (spent > 0) st.totalSpentUsd = Number(((st.totalSpentUsd ?? 0) + spent).toFixed(5));
          saveState(st);
        });
        return json({ ok: true, enriched: results.length, spentUsd: Number(spent.toFixed(4)), results });
      }

      case 'accounts': {
        const token = process.env.GITHUB_TOKEN?.trim();
        const st = await loadStateAsync();
        const boards = [...configuredBoards(st.config), ...parseBoardSpecs(str(body.boards))];
        const [imports, jobs] = await Promise.all([
          token ? searchCompetitorImports(st.config.competitorPackages ?? DEFAULT_COMPETITOR_PACKAGES, token).catch((e) => ({ error: String(e) })) : Promise.resolve({ error: 'Set GITHUB_TOKEN (any read-only token) to find companies whose code imports E2B / Daytona / Modal SDKs.' }),
          boards.length ? scanJobBoards(boards).catch((e) => ({ error: String(e) })) : Promise.resolve({ error: 'Add job boards (e.g. ashby:company, greenhouse:company, lever:company) to scan.' }),
        ]);
        return json({ ok: true, imports, jobs, boards: boards.map((b) => `${b.provider}:${b.slug}`) });
      }

      case 'outbox': {
        const id = str(body.id);
        const op = str(body.op);
        if (!id || !op) return json({ ok: false, error: 'id and op are required' }, 400);
        const { result } = await withPersistentState(async () => {
          const st = loadState();
          const r = op === 'approve' ? approveItem(st, id) : op === 'sent' ? markSent(st, id) : op === 'reject' ? rejectItem(st, id) : op === 'retry' ? retryItem(st, id) : null;
          tick(st);
          saveState(st);
          return r;
        });
        if (!result) return json({ ok: false, error: `unknown op "${op}"` }, 400);
        return json(result.ok ? { ok: true, item: result.item } : { ok: false, error: result.error }, result.ok ? 200 : 409);
      }

      default:
        return json({ ok: false, error: `unknown action "${action ?? ''}"` }, 400);
    }
  } catch (err) {
    return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
}
