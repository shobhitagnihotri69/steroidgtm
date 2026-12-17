import { handleImessageTurn } from '@/lib/agent';
import { PREVIEW_NOTE, classifyCommand, hasPrivilegedAccess, needsAccessReply, sanitizeSnapshot } from '@/lib/commandPolicy';
import { buildSnapshot } from '@/lib/dashboard';
import { seedJudgedLeads } from '@/lib/seedLeads';
import { loadSharedState, withSharedState } from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_LEN = 4000;

/**
 * POST { command: string } -> runs it through the same command router as iMessage and returns
 * { reply, state } where state is the dashboard snapshot of the shared, seeded pipeline.
 * Public: $0 commands run for anyone (changes stay local unless the caller is privileged); paid commands
 * need an ADMIN_SECRET bearer or an approved /secret session (src/lib/commandPolicy.ts) and get a 403 otherwise.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { command?: unknown } | null;
  const command = typeof body?.command === 'string' ? body.command.trim() : '';
  if (!command) return Response.json({ error: 'body must be { "command": "<text>" }' }, { status: 400 });
  if (command.length > MAX_LEN) return Response.json({ error: `command longer than ${MAX_LEN} characters` }, { status: 413 });

  let privileged = false;
  const snapshot = (s: Parameters<typeof buildSnapshot>[0]) => (privileged ? buildSnapshot(s) : sanitizeSnapshot(buildSnapshot(s)));
  try {
    const current = await loadSharedState(seedJudgedLeads);
    privileged = hasPrivilegedAccess(req, current);

    const cls = classifyCommand(command);
    if (cls.paid && !privileged) {
      return Response.json(
        { needsAccess: true, error: 'needs access', reply: needsAccessReply(command, cls.label), state: snapshot(current) },
        { status: 403 }
      );
    }

    const { result, state, saved } = await withSharedState(() => handleImessageTurn(command), { persist: privileged, seed: seedJudgedLeads });
    return Response.json({ reply: saved === 'none' ? `${result}\n\n${PREVIEW_NOTE}` : result, state: snapshot(state), saved });
  } catch (err) {
    const state = await loadSharedState().catch(() => null);
    return Response.json(
      { error: err instanceof Error ? err.message : String(err), ...(state ? { state: snapshot(state) } : {}) },
      { status: 500 }
    );
  }
}
