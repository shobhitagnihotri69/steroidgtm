import { handleImessageTurn } from '@/lib/agent';
import { buildSnapshot } from '@/lib/dashboard';
import { loadStateAsync, withPersistentState } from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_LEN = 4000;

/**
 * POST { command: string } -> runs it through the same command router as iMessage and returns
 * { reply, state } where state is the fresh dashboard snapshot. State is pulled from / pushed to
 * Upstash when configured.
 * No auth: this is a local tool. Don't expose it publicly without putting auth in front of it.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { command?: unknown } | null;
  const command = typeof body?.command === 'string' ? body.command.trim() : '';
  if (!command) return Response.json({ error: 'body must be { "command": "<text>" }' }, { status: 400 });
  if (command.length > MAX_LEN) return Response.json({ error: `command longer than ${MAX_LEN} characters` }, { status: 413 });
  try {
    const { result: reply, state } = await withPersistentState(() => handleImessageTurn(command));
    return Response.json({ reply, state: buildSnapshot(state) });
  } catch (err) {
    const state = await loadStateAsync().catch(() => null);
    return Response.json(
      { error: err instanceof Error ? err.message : String(err), ...(state ? { state: buildSnapshot(state) } : {}) },
      { status: 500 }
    );
  }
}
