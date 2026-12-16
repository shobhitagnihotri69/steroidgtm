// Daily automatic lead collection, no AI needed: runs the free sweep (HN launch threads, HN, GitHub, competitor
// repos, Reddit and X via Monid free) and ranks everything into the inbox the /secret console shows.
// Vercel Cron calls it once a day (vercel.json); Claude then judges the inbox and saves verdicts via /api/app.
// Relative imports (not '@/'), like /api/cron.
import { isCronAuthorized } from '../../../lib/cronAuth';
import { getInbox, recordSweep, sweep } from '../../../lib/inbox';
import { loadState, loadStateAsync, saveState, withPersistentState } from '../../../lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

async function handle(req: Request): Promise<Response> {
  if (!isCronAuthorized(req)) {
    return Response.json({ ok: false, error: 'unauthorized' }, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
  }
  try {
    const sw = await sweep(() => loadStateAsync());
    const { result } = await withPersistentState(async () => {
      const st = loadState();
      const log = recordSweep(st, sw.log, sw.candidates);
      saveState(st);
      return { log, inbox: getInbox(st).length };
    });
    return Response.json({ ok: true, ...result, problems: sw.problems });
  } catch (err) {
    return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

export const GET = handle;
export const POST = handle;
