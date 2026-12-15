import { buildSnapshot } from '@/lib/dashboard';
import { loadStateAsync } from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET: leads, config, providers ($0-first order), sequences with A/B stats, and the outbox. Reads Upstash when configured. */
export async function GET() {
  try {
    return Response.json(buildSnapshot(await loadStateAsync()));
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
