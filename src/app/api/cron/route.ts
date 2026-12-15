// Relative imports (not '@/'): this route is imported directly by tests/cron_upstash.test.mjs.
import { runRadarScan } from '../../../lib/agent';
import { isCronAuthorized } from '../../../lib/cronAuth';
import { withPersistentState } from '../../../lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handle(req: Request): Promise<Response> {
  if (!isCronAuthorized(req)) {
    return Response.json({ ok: false, error: 'unauthorized' }, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
  }
  try {
    const { result: reply, state } = await withPersistentState(() => runRadarScan());
    return Response.json({
      ok: true,
      scannedAt: state.lastScanAt ?? new Date().toISOString(),
      leadCount: state.leads.length,
      // First two lines: sources + providers. The full reply lists every lead.
      summary: reply.split('\n').slice(0, 2).join(' | '),
    });
  } catch (err) {
    return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

export const GET = handle;
export const POST = handle;
