// Simulator API (/simulator). Public, so: paid commands need access (commandPolicy.ts), responses are sanitized for
// public callers, and state is the same shared, seeded pipeline as / and /secret. Public callers' changes are not
// written back to Redis.
import { handleImessageTurn } from '@/lib/agent';
import { PREVIEW_NOTE, classifyCommand, hasPrivilegedAccess, needsAccessReply, sanitizeState, stateWithoutAccessRequests } from '@/lib/commandPolicy';
import { seedJudgedLeads } from '@/lib/seedLeads';
import { loadSharedState, withSharedState } from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_LEN = 4000;

export async function GET(req: Request) {
  try {
    const state = await loadSharedState(seedJudgedLeads);
    const body = hasPrivilegedAccess(req, state) ? stateWithoutAccessRequests(state) : sanitizeState(state);
    return Response.json(body, { headers: NO_STORE });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: NO_STORE });
  }
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { message?: unknown };
  const message = (typeof body.message === 'string' ? body.message.trim() : '') || 'help';
  if (message.length > MAX_LEN) {
    return Response.json({ error: `message longer than ${MAX_LEN} characters` }, { status: 413, headers: NO_STORE });
  }
  try {
    const current = await loadSharedState(seedJudgedLeads);
    const privileged = hasPrivilegedAccess(req, current);
    const view = (s: typeof current) => (privileged ? stateWithoutAccessRequests(s) : sanitizeState(s));

    const cls = classifyCommand(message);
    if (cls.paid && !privileged) {
      const reply = needsAccessReply(message, cls.label);
      return Response.json({ ok: false, needsAccess: true, error: 'needs access', reply, state: view(current) }, { status: 403, headers: NO_STORE });
    }

    const { result, state, saved } = await withSharedState(() => handleImessageTurn(message), { persist: privileged, seed: seedJudgedLeads });
    const reply = saved === 'none' ? `${result}\n\n${PREVIEW_NOTE}` : result;
    return Response.json({ ok: true, reply, state: view(state), saved }, { headers: NO_STORE });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: NO_STORE });
  }
}
