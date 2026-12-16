/**
 * SteroidGTM MCP server (stdio, newline-delimited JSON-RPC 2.0). No SDK dependency.
 *
 * Run from the repo root (data/ and radar.config.json are resolved from the cwd):
 *   npm run -s mcp
 * Client config example:
 *   { "command": "npm", "args": ["--prefix", "/abs/path/keiki-radar-agent", "run", "-s", "mcp"] }
 *
 * Human-in-the-loop: nothing is ever sent by this server. `sequence_approve` only changes outbox status;
 * a person still sends the message and confirms with action "sent".
 */
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { handleImessageTurn, runRadarScan } from './lib/agent';
import { applyIcp, formatIcp, inferIcp } from './lib/icp';
import { formatIdentityCard, parseHandle, resolveIdentity } from './lib/identity';
import { createDefaultRegistry } from './lib/providers';
import {
  approveItem,
  createSequence,
  enrollLeads,
  formatQueue,
  formatSequence,
  formatStats,
  markSent,
  rejectItem,
  retryItem,
  sequenceStats,
  tick,
} from './lib/sequences';
import { applyContact, enrichTopLeads, formatContact } from './lib/enrich';
import { listInbox, recordSweep, sweep } from './lib/inbox';
import { loadState, saveState } from './lib/store';
import {
  ALL_SOURCES,
  DEFAULT_BUYER_PHRASES,
  LINKEDIN_POSTS_USD,
  RUBRIC_MD,
  VERDICTS,
  findPeople,
  findSignals,
  formatCandidates,
  formatLeads,
  getWorkEmail,
  listJudgedLeads,
  saveVerdicts,
  type SignalSource,
  type Verdict,
  type VerdictInput,
} from './lib/tools';
import type { SequenceStep } from './lib/types';

const SERVER_INFO = { name: 'steroidgtm', version: '0.1.0' };
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

interface ToolResult {
  text: string;
  data?: unknown;
  isError?: boolean;
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, boolean | string>;
  run: (args: Record<string, unknown>) => Promise<ToolResult>;
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`"${name}" is required (string)`);
  return v.trim();
};

const stepSchema = {
  type: 'object',
  properties: {
    channel: { type: 'string', enum: ['email', 'linkedin', 'x'] },
    delayDays: { type: 'number', minimum: 0, description: 'Days after the previous step (step 1: after enrollment).' },
    variants: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'A, B, ... (defaults by position)' },
          subject: { type: 'string', description: 'Email only' },
          body: { type: 'string', description: 'Supports {{first_name}} {{name}} {{company}} {{post_title}} {{product}} {{dm}}' },
        },
        required: ['body'],
      },
    },
  },
  required: ['channel', 'delayDays', 'variants'],
};


const strList = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : typeof v === 'string' && v.trim() ? v.split(',').map((x) => x.trim()) : undefined;
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const optNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** Lead tools for any AI: the AI is the judge, these fetch evidence and store verdicts (src/lib/tools.ts). */
const LEAD_TOOLS: ToolDef[] = [
  {
    name: 'buyer_rubric',
    description: 'Read this first. The BoxLite buyer rubric: verdicts (buyer / evaluator / creator / noise), tiers 1-5, the 0-10 score and the rules for judging candidates from find_signals.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    run: async () => ({ text: `${RUBRIC_MD}\nDefault search phrases: ${DEFAULT_BUYER_PHRASES.join(' | ')}` }),
  },
  {
    name: 'find_signals',
    description:
      `Search for recent posts where people describe a sandbox need. Sources: ${ALL_SOURCES.join(', ')}. hackernews, launch_threads (comments under HN sandbox launch threads, the best buyer source), github, reddit and x are free; ` +
      `linkedin costs $${LINKEDIN_POSTS_USD} per phrase and runs only when max_usd covers it. Returns unjudged candidates (already-saved URLs and negative authors are skipped). ` +
      'Judge every candidate with buyer_rubric, then call save_leads with all verdicts.',
    inputSchema: {
      type: 'object',
      properties: {
        phrases: { type: 'array', items: { type: 'string' }, maxItems: 12, description: 'Problem phrases in buyer words, e.g. "e2b alternative", "run untrusted code". Defaults to the rubric list.' },
        sources: { type: 'array', items: { type: 'string', enum: ALL_SOURCES }, description: 'Defaults to the free ones: launch_threads, hackernews, github, reddit, x.' },
        days: { type: 'integer', minimum: 1, maximum: 365, default: 30, description: 'Only posts from the last N days.' },
        limit: { type: 'integer', minimum: 1, maximum: 10, default: 5, description: 'Results per phrase per source.' },
        max_usd: { type: 'number', minimum: 0, default: 0, description: 'Spending cap for paid sources in this call. 0 = free only.' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (a) => {
      const r = await findSignals(loadState(), {
        phrases: strList(a.phrases),
        sources: strList(a.sources) as SignalSource[] | undefined,
        days: optNum(a.days),
        limit: optNum(a.limit),
        maxUsd: optNum(a.max_usd),
      });
      return { text: formatCandidates(r), data: r };
    },
  },
  {
    name: 'sweep',
    description:
      'Run the full daily sweep (free sources only, $0): the wide phrase bank on hackernews, github, reddit and x, plus issues on competitor repos (low priority). ' +
      'New posts go to the inbox, ranked so likely buyers come first. Takes up to a minute; re-running within 3 h hits the cache. Then call get_inbox.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 90, default: 30 } } },
    annotations: { openWorldHint: true },
    run: async (a) => {
      const sw = await sweep(() => loadState(), { days: optNum(a.days) });
      const st = loadState();
      const log = recordSweep(st, sw.log, sw.candidates);
      saveState(st);
      return {
        text: `Sweep: ${log.found} new posts found, ${log.added} added to the inbox (${log.calls} API calls, ${log.cached} from cache, $${log.spentUsd}). ${sw.problems.length ? `Problems: ${sw.problems.join('; ')}. ` : ''}Call get_inbox to judge them.`,
        data: log,
      };
    },
  },
  {
    name: 'get_inbox',
    description:
      'Unjudged posts waiting in the inbox, highest priority first (priority is triage only; you judge with buyer_rubric). ' +
      'Judge them and call save_leads with every verdict: judged posts leave the inbox. Repeat until it is empty or the user stops you.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 25 },
        source: { type: 'string', enum: ALL_SOURCES, description: 'Only this source. "competitors" = issues on competitor repos.' },
      },
    },
    annotations: { readOnlyHint: true },
    run: async (a) => {
      const st = loadState();
      const items = listInbox(st, { limit: Math.min(50, optNum(a.limit) ?? 25), source: optStr(a.source) });
      const total = ((st as { inbox?: unknown[] }).inbox ?? []).length;
      if (!items.length) return { text: 'The inbox is empty. Run sweep to fill it.' };
      const lines = [`Inbox: showing ${items.length} of ${total}, highest priority first.`, ''];
      for (const [i, c] of items.entries()) {
        lines.push(`${i + 1}. [p${c.priority}] ${c.source} | ${c.author || 'unknown'} | ${c.postedAt?.slice(0, 10) ?? '?'} | ${c.title}`);
        lines.push(`   url: ${c.url}`);
        if (c.context) lines.push(`   context: ${c.context}`);
        if (c.text && c.text !== c.title) lines.push(`   text: ${c.text.replace(/\s+/g, ' ').slice(0, 500)}`);
        if (c.why.length) lines.push(`   triage: ${c.why.join(', ')}`);
      }
      lines.push('', 'Judge each with buyer_rubric, then save_leads with all verdicts (include source, author, title, snippet, posted_at for buyers/evaluators).');
      return { text: lines.join('\n'), data: items };
    },
  },
  {
    name: 'enrich_leads',
    description:
      'Find how to reach judged leads: real name, company, X profile, LinkedIn, work email, website, plus the post to reply on. ' +
      'Cheapest first: the person\'s own public profiles and links ($0), Monid free endpoints ($0), Hunter email ($0.0245, only when found), Apollo match ($0.026, only on a match; also gives company size), Apify LinkedIn by name ($0.008/result), anyapi email from LinkedIn ($0.012 per call, billed even on a miss), outbound.dev ($0.02 if found). Stops at the first email. Results are cached 30 days, so nothing is paid twice. Emails from GitHub are never used.',
    inputSchema: {
      type: 'object',
      properties: {
        lead_indexes: { type: 'array', items: { type: 'integer' }, description: 'Lead numbers from list_leads.' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 },
        min_score: { type: 'integer', minimum: 0, maximum: 10, default: 6 },
        max_usd: { type: 'number', minimum: 0, maximum: 1, default: 0.5, description: 'Total spend cap for this call (default $0.50, about 10-20 leads). Typical cost is $0.025-0.05 per lead with a contact. 0 = free sources only.' },
      },
    },
    annotations: { openWorldHint: true },
    run: async (a) => {
      const idx = Array.isArray(a.lead_indexes) ? (a.lead_indexes as unknown[]).map(Number).filter((x) => Number.isInteger(x) && x > 0) : undefined;
      const results = await enrichTopLeads(loadState(), { indexes: idx, limit: optNum(a.limit), minScore: optNum(a.min_score), maxUsd: Math.min(1, Math.max(0, optNum(a.max_usd) ?? 0.5)) });
      const st = loadState();
      const spent = results.reduce((x, r) => x + r.card.costUsd, 0);
      for (const r of results) {
        const lead = st.leads.find((l) => l.index === r.index);
        if (lead) applyContact(lead, r.card);
      }
      if (spent > 0) st.totalSpentUsd = Number(((st.totalSpentUsd ?? 0) + spent).toFixed(5));
      saveState(st);
      if (!results.length) return { text: 'No judged leads need contacts (all have a recent contact card, or none score high enough).' };
      const text = results.map((r) => formatContact(st.leads.find((l) => l.index === r.index)!, r.card)).join('\n\n');
      return { text: `${text}\n\nTotal spent: $${spent.toFixed(4)}. Outreach is written and sent by the user.`, data: results };
    },
  },
  {
    name: 'save_leads',
    description:
      'Store your verdicts on find_signals candidates (up to 50 per call). buyer/evaluator are saved as leads (or update the lead with that url); ' +
      'creator/noise are not saved but remembered, so future searches skip those posts; creator authors are skipped for good. Include every candidate you judged.',
    inputSchema: {
      type: 'object',
      properties: {
        verdicts: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              url: { type: 'string' },
              verdict: { type: 'string', enum: VERDICTS },
              score: { type: 'integer', minimum: 0, maximum: 10 },
              tier: { type: 'integer', minimum: 1, maximum: 5 },
              reason: { type: 'string', description: 'One sentence quoting or paraphrasing the words that decided it.' },
              source: { type: 'string', enum: ALL_SOURCES },
              author: { type: 'string' },
              title: { type: 'string' },
              snippet: { type: 'string' },
              posted_at: { type: 'string' },
              judged_by: { type: 'string', description: 'Your model name, e.g. "claude", "gemini", "chatgpt".' },
            },
            required: ['url', 'verdict', 'reason'],
          },
        },
      },
      required: ['verdicts'],
    },
    annotations: { idempotentHint: true },
    run: async (a) => {
      if (!Array.isArray(a.verdicts) || !a.verdicts.length) throw new Error('"verdicts" must be a non-empty array');
      const state = loadState();
      const res = saveVerdicts(state, a.verdicts as VerdictInput[]);
      saveState(state);
      const text = [
        `Saved ${res.saved} new leads, updated ${res.updated}.`,
        res.negativeAuthorsAdded.length ? `Negative authors added: ${res.negativeAuthorsAdded.join(', ')}` : '',
        ...res.errors.map((e) => `Not saved: ${e}`),
      ]
        .filter(Boolean)
        .join('\n');
      return { text, data: res, isError: res.saved + res.updated === 0 && res.errors.length > 0 };
    },
  },
  {
    name: 'list_leads',
    description: 'Saved leads, best first (score, then recency), with verdict, tier, reason, contact and link.',
    inputSchema: {
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['buyer', 'evaluator'] },
        min_score: { type: 'integer', minimum: 0, maximum: 10 },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 25 },
      },
    },
    annotations: { readOnlyHint: true },
    run: async (a) => {
      const leads = listJudgedLeads(loadState(), { verdict: optStr(a.verdict) as Verdict | undefined, minScore: optNum(a.min_score), limit: optNum(a.limit) });
      return { text: formatLeads(leads), data: { leads } };
    },
  },
  {
    name: 'find_people',
    description:
      'Find people at a company or by role, free (Monid Free People API, the one behind findpeople.so; 30 calls/day per endpoint). ' +
      'Give a plain-words description ("founding engineer at an AI coding agent startup in SF") or title/company/location/keywords. Returns name, title, company, linkedinUrl. No emails.',
    inputSchema: {
      type: 'object',
      properties: {
        description: { type: 'string' },
        title: { type: 'string' },
        company: { type: 'string' },
        location: { type: 'string' },
        keywords: { type: 'string', description: 'Every word must appear in the profile.' },
        limit: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (a) => {
      const people = await findPeople({
        description: optStr(a.description),
        title: optStr(a.title),
        company: optStr(a.company),
        location: optStr(a.location),
        keywords: optStr(a.keywords),
        limit: optNum(a.limit),
      });
      const text = people.length
        ? people.map((p, i) => `${i + 1}. ${p.name} | ${p.title ?? p.headline ?? ''} | ${p.company ?? ''} | ${p.location ?? ''}\n   ${p.linkedinUrl ?? 'no LinkedIn URL'}`).join('\n')
        : 'No people matched. Widen the search (drop keywords first).';
      return { text, data: { people } };
    },
  },
  {
    name: 'get_email',
    description:
      'Work email for one person, free (Monid Free People API; 30/day, a miss still counts). Prefer linkedin_url. ' +
      'Use only for a buyer the user wants to contact; optionally pass lead_index to store it on that lead.',
    inputSchema: {
      type: 'object',
      properties: {
        linkedin_url: { type: 'string' },
        first_name: { type: 'string' },
        last_name: { type: 'string' },
        company_domain: { type: 'string' },
        lead_index: { type: 'integer', minimum: 1 },
      },
    },
    annotations: { openWorldHint: true },
    run: async (a) => {
      const r = await getWorkEmail({
        linkedin_url: optStr(a.linkedin_url),
        first_name: optStr(a.first_name),
        last_name: optStr(a.last_name),
        company_domain: optStr(a.company_domain),
      });
      const idx = optNum(a.lead_index);
      let stored = '';
      if (r.email && idx) {
        const state = loadState();
        const lead = state.leads.find((l) => l.index === idx);
        if (lead) {
          lead.contact = { ...lead.contact, email: r.email, ...(optStr(a.linkedin_url) ? { linkedin: optStr(a.linkedin_url) } : {}) };
          saveState(state);
          stored = ` Stored on lead #${idx}.`;
        } else stored = ` Lead #${idx} not found, not stored.`;
      }
      const text = r.email ? `${r.email} (${r.verified ? 'verified' : 'not verified'})${r.employer?.name ? `, ${r.employer.name}` : ''}.${stored}` : 'No work email found.';
      return { text, data: r };
    },
  },
];

export const TOOLS: ToolDef[] = [
  ...LEAD_TOOLS,
  {
    name: 'scan',
    description: 'Scan HN, GitHub, Reddit, YouTube and TikTok for buyer signals matching the ICP keywords; scores and stores leads.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Comma-separated keywords; defaults to the saved ones.' } } },
    annotations: { openWorldHint: true },
    run: async (a) => ({ text: await runRadarScan(typeof a.query === 'string' && a.query.trim() ? a.query : undefined) }),
  },
  {
    name: 'who',
    description: 'Free identity card for a handle (gh:, hn:, reddit:, x: prefix or a profile URL): name, company, links, evidence, high/medium/low confidence.',
    inputSchema: { type: 'object', properties: { handle: { type: 'string' } }, required: ['handle'] },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (a) => {
      const { handle, source } = parseHandle(str(a.handle, 'handle'));
      const card = await resolveIdentity({ handle, source }, { registry: createDefaultRegistry(loadState().config) });
      const { traces: _t, ...data } = card;
      return { text: formatIdentityCard(card), data };
    },
  },
  {
    name: 'enrich',
    description: 'Confidence-gated LinkedIn enrichment for a lead by its index (paid lookup only at medium/high identity confidence).',
    inputSchema: { type: 'object', properties: { lead_index: { type: 'integer', minimum: 1 } }, required: ['lead_index'] },
    annotations: { openWorldHint: true },
    run: async (a) => {
      const idx = Number(a.lead_index);
      if (!Number.isInteger(idx) || idx < 1) throw new Error('"lead_index" must be a positive integer');
      const text = await handleImessageTurn(`enrich ${idx}`);
      return { text, isError: /not found/i.test(text) };
    },
  },
  {
    name: 'icp_from',
    description: 'Infer ICP roles, pain keywords, scan keywords and competitors from a product URL or description. Saves them unless apply=false.',
    inputSchema: {
      type: 'object',
      properties: { input: { type: 'string', description: 'URL, domain or product description' }, apply: { type: 'boolean', default: true } },
      required: ['input'],
    },
    run: async (a) => {
      const r = await inferIcp(str(a.input, 'input'));
      const apply = a.apply !== false;
      if (apply) applyIcp(loadState(), r);
      return { text: formatIcp(r, apply), data: r };
    },
  },
  {
    name: 'sequence_create',
    description: 'Create a multi-channel cadence (email / linkedin / x) with day delays and A/B variants per step. Omit steps for the default 4-step cadence.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, steps: { type: 'array', items: stepSchema } }, required: ['name'] },
    run: async (a) => {
      const state = loadState();
      const steps = Array.isArray(a.steps) && a.steps.length ? (a.steps as Array<Omit<SequenceStep, 'id'>>) : undefined;
      const seq = createSequence(state, str(a.name, 'name'), steps);
      saveState(state);
      return { text: formatSequence(seq), data: seq };
    },
  },
  {
    name: 'sequence_enroll',
    description: 'Enroll leads (by index) in a sequence. Leads without a medium/high confidence identity are refused. Queues due messages for approval.',
    inputSchema: {
      type: 'object',
      properties: { sequence_id: { type: 'string' }, lead_indexes: { type: 'array', items: { type: 'integer' }, minItems: 1 } },
      required: ['sequence_id', 'lead_indexes'],
    },
    run: async (a) => {
      const state = loadState();
      const refs = Array.isArray(a.lead_indexes) ? a.lead_indexes.map(Number) : [];
      const res = enrollLeads(state, str(a.sequence_id, 'sequence_id'), refs);
      const queued = tick(state);
      saveState(state);
      return {
        text: [`Enrolled ${res.enrolled.length}; blocked ${res.blocked.length}; queued ${queued.length}.`, ...res.blocked.map((b) => `Blocked #${b.lead}: ${b.reason}`)].join('\n'),
        data: { ...res, queued },
      };
    },
  },
  {
    name: 'sequence_queue',
    description: 'List outbox messages waiting for approval, approved-but-unsent, or blocked (and queue any newly due steps).',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const state = loadState();
      tick(state);
      saveState(state);
      const open = (state.outbox ?? []).filter((m) => ['pending_approval', 'approved', 'blocked'].includes(m.status));
      return { text: formatQueue(state), data: open };
    },
  },
  {
    name: 'sequence_approve',
    description:
      'Human-in-the-loop outbox action on one message id (e.g. "m3"). Call ONLY when the user explicitly asked for this action on this id. ' +
      'approve: pending -> approved (never sends). sent: the user confirms they sent it (requires prior approval). reject: drop it and stop that lead. retry: re-check a blocked item.',
    inputSchema: {
      type: 'object',
      properties: { message_id: { type: 'string' }, action: { type: 'string', enum: ['approve', 'sent', 'reject', 'retry'], default: 'approve' } },
      required: ['message_id'],
    },
    annotations: { destructiveHint: true },
    run: async (a) => {
      const state = loadState();
      const id = str(a.message_id, 'message_id');
      const action = typeof a.action === 'string' ? a.action : 'approve';
      const res =
        action === 'approve' ? approveItem(state, id) : action === 'sent' ? markSent(state, id) : action === 'reject' ? rejectItem(state, id) : action === 'retry' ? retryItem(state, id) : null;
      if (!res) throw new Error(`unknown action "${action}"`);
      saveState(state);
      if (!res.ok) return { text: `Not done: ${res.error}`, isError: true };
      return { text: `${id} is now ${res.item.status}.`, data: res.item };
    },
  },
  {
    name: 'sequence_stats',
    description: 'Per-step, per-variant sent / reply / meeting counts and rates, with an A/B verdict (two-proportion z-test, min 20 sent per variant).',
    inputSchema: { type: 'object', properties: { sequence_id: { type: 'string' } }, required: ['sequence_id'] },
    annotations: { readOnlyHint: true },
    run: async (a) => {
      const st = sequenceStats(loadState(), str(a.sequence_id, 'sequence_id'));
      return { text: formatStats(st), data: st };
    },
  },
];


export const PEAK_LEADS_PROMPT = [
  'Find peak BoxLite leads with the steroidgtm tools:',
  '1. Call buyer_rubric and follow it exactly.',
  '2. Call get_inbox. If it is empty, call sweep first (free), then get_inbox. For a targeted search use find_signals instead (add sources ["linkedin"] with max_usd only if the user agreed to spend).',
  '3. Judge every candidate: verdict, tier, score, one-sentence reason from their own words. Never invent facts.',
  '4. Call save_leads with ALL verdicts, creators and noise included, judged_by set to your model name. Repeat get_inbox -> judge -> save_leads until the inbox is empty or you have judged 100.',
  '5. Call list_leads and show the user a table: score, verdict/tier, who, date, why, link.',
  '6. Only if the user asks: enrich_leads to get name, company size, X, LinkedIn and work email (cheapest provider first, default cap $0.50); find_people at a buyer company for other people. Do not draft or send outreach unless asked; every message needs sequence_approve by the user.',
].join('\n');

const PROMPTS = [
  {
    name: 'peak_leads',
    description: 'Find, judge and save the best current BoxLite leads (free sources first).',
    arguments: [{ name: 'focus', description: 'Optional focus, e.g. "self-host", "e2b pricing", "RL environments".', required: false }],
  },
];

type RpcId = string | number | null;
interface RpcRequest {
  jsonrpc?: string;
  id?: RpcId;
  method?: string;
  params?: Record<string, unknown>;
}

const ok = (id: RpcId, result: unknown) => ({ jsonrpc: '2.0' as const, id, result });
const fail = (id: RpcId, code: number, message: string) => ({ jsonrpc: '2.0' as const, id, error: { code, message } });

export async function callTool(name: string, args: Record<string, unknown> = {}) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  try {
    const r = await tool.run(args);
    return {
      content: [{ type: 'text', text: r.text }],
      ...(r.data !== undefined && r.data !== null && typeof r.data === 'object' && !Array.isArray(r.data) ? { structuredContent: r.data } : {}),
      isError: Boolean(r.isError),
    };
  } catch (err) {
    // Tool failures are results with isError, not protocol errors (MCP spec).
    return { content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
  }
}

/** Handles one JSON-RPC message. Returns null for notifications (no id). */
export async function handleRpc(msg: RpcRequest): Promise<object | null> {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return fail(null, -32600, 'Invalid Request');
  const isNotification = msg.id === undefined;
  const id = msg.id ?? null;
  if (typeof msg.method !== 'string') return isNotification ? null : fail(id, -32600, 'Invalid Request');

  switch (msg.method) {
    case 'initialize': {
      const asked = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
      return ok(id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'SteroidGTM finds BoxLite buyers. You are the judge: call buyer_rubric, then find_signals, judge each candidate, save_leads with every verdict, then list_leads. ' +
          'Free sources by default; paid sources only within max_usd the user agreed to. Nothing is sent automatically; every message needs human approval (sequence_approve).',
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return isNotification ? null : ok(id, {});
    case 'prompts/list':
      return ok(id, { prompts: PROMPTS });
    case 'prompts/get': {
      if (msg.params?.name !== 'peak_leads') return fail(id, -32602, `Unknown prompt: ${String(msg.params?.name)}`);
      const focus = (msg.params?.arguments as Record<string, unknown> | undefined)?.focus;
      const text = PEAK_LEADS_PROMPT + (typeof focus === 'string' && focus.trim() ? `\nFocus this run on: ${focus.trim()}` : '');
      return ok(id, { description: PROMPTS[0].description, messages: [{ role: 'user', content: { type: 'text', text } }] });
    }
    case 'tools/list':
      return ok(id, { tools: TOOLS.map(({ run: _r, ...t }) => t) });
    case 'tools/call': {
      const name = msg.params?.name;
      if (typeof name !== 'string') return fail(id, -32602, 'params.name is required');
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      return ok(id, await callTool(name, args));
    }
    default:
      return isNotification ? null : fail(id, -32601, `Method not found: ${msg.method}`);
  }
}

/** Reads newline-delimited JSON-RPC from stdin and writes responses to stdout. Logs go to stderr only. */
export function startStdio(): void {
  console.log = (...a: unknown[]) => console.error(...a); // stdout is reserved for protocol messages
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (o: object) => process.stdout.write(JSON.stringify(o) + '\n');
  // Process messages one at a time: every tool does load -> mutate -> save on state.json,
  // so concurrent handling could lose writes.
  let chain: Promise<void> = Promise.resolve();
  const handleLine = async (line: string) => {
    if (!line.trim()) return;
    let msg: RpcRequest;
    try {
      msg = JSON.parse(line) as RpcRequest;
    } catch {
      write(fail(null, -32700, 'Parse error'));
      return;
    }
    try {
      const res = await handleRpc(msg);
      if (res) write(res);
    } catch (err) {
      const id = msg && typeof msg === 'object' ? msg.id : undefined;
      if (id !== undefined) write(fail(id ?? null, -32603, err instanceof Error ? err.message : String(err)));
    }
  };
  rl.on('line', (line) => {
    chain = chain.then(() => handleLine(line));
  });
  try {
    JSON.parse(readFileSync('radar.config.json', 'utf8'));
  } catch {
    console.error('[steroidgtm-mcp] warning: radar.config.json not found in cwd; run from the keiki-radar-agent directory.');
  }
}

if (process.env.STEROIDGTM_MCP_NO_STDIO !== '1' && !process.env.NEXT_RUNTIME) startStdio();
