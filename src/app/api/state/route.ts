import { hasPrivilegedAccess, sanitizeSnapshot } from '@/lib/commandPolicy';
import { buildSnapshot } from '@/lib/dashboard';
import { seedJudgedLeads } from '@/lib/seedLeads';
import { loadSharedState } from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET: leads, config, providers ($0-first order), sequences with A/B stats, and the outbox, from the same shared,
 * seeded pipeline as /secret and /simulator. Public callers get no emails, private notes or outbox recipients.
 */
export async function GET(req: Request) {
  try {
    const state = await loadSharedState(seedJudgedLeads);
    const snap = buildSnapshot(state);
    return Response.json(hasPrivilegedAccess(req, state) ? snap : sanitizeSnapshot(snap), { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
