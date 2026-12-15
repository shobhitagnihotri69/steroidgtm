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
import { loadState, saveState } from './lib/store';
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

export const TOOLS: ToolDef[] = [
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
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: 'SteroidGTM: find buyer signals, resolve identities, run A/B cadences. Nothing is sent automatically; every message needs human approval.',
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return isNotification ? null : ok(id, {});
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
