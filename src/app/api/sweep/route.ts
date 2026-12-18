// Automatic lead collection, no AI needed: runs the free sweep (HN launch threads, HN, GitHub, competitor repos,
// Reddit and X via Monid free) and ranks everything into the inbox the /secret console shows. Claude judges the
// inbox separately and saves verdicts via /api/app.
//
// A full sweep can take longer than one serverless call allows, and an unfinished call saved nothing. So this runs
// one source at a time and saves after each, stopping before the time limit:
//   GET /api/sweep                 every free source, Monid ones first, until ~40 s are used (the rest next call)
//   GET /api/sweep?source=reddit   just one source (the hourly GitHub Action calls each source this way)
// Relative imports (not '@/'), like /api/cron.
import { isCronAuthorized } from '../../../lib/cronAuth';
import { getInbox, recordSweep, sweep } from '../../../lib/inbox';
import { loadState, loadStateAsync, saveState, withPersistentState } from '../../../lib/store';
import { FREE_SOURCES, type SignalSource } from '../../../lib/tools';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const BUDGET_MS = 40_000; // Vercel Hobby stops functions at 60 s; leave room to save
// Searches start only in the first 25 s; a call started at 25 s ends by 40 s (15 s Monid / 20 s HTTP timeouts),
// which leaves ~20 s to load and save the state in Redis.
const SEARCH_MS = 25_000;

async function handle(req: Request): Promise<Response> {
  if (!isCronAuthorized(req)) {
    return Response.json({ ok: false, error: 'unauthorized' }, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
  }
  const started = Date.now();
  const only = new URL(req.url).searchParams.get('source')?.trim() as SignalSource | undefined;
  if (only && !FREE_SOURCES.includes(only)) {
    return Response.json({ ok: false, error: `source must be one of ${FREE_SOURCES.join(', ')}` }, { status: 400 });
  }
  // Reddit and X (Monid) first: they used to run last and were the ones cut off by the time limit.
  const MONID_FIRST: SignalSource[] = ['reddit', 'x'];
  const queue: SignalSource[] = only ? [only] : [...MONID_FIRST, ...FREE_SOURCES.filter((x) => !MONID_FIRST.includes(x))];
  const done: Array<{ source: SignalSource; found: number; added: number; problems: string[] }> = [];
  const skipped: SignalSource[] = [];
  let inbox = 0;
  for (const source of queue) {
    if (!only && Date.now() - started > BUDGET_MS) {
      skipped.push(source);
      continue;
    }
    try {
      const sw = await sweep(() => loadStateAsync(), { sources: [source], deadline: started + SEARCH_MS });
      const { result } = await withPersistentState(async () => {
        const st = loadState();
        const log = recordSweep(st, sw.log, sw.candidates);
        saveState(st);
        return { log, inbox: getInbox(st).length };
      });
      inbox = result.inbox;
      done.push({ source, found: result.log.found, added: result.log.added, problems: sw.problems });
    } catch (err) {
      done.push({ source, found: 0, added: 0, problems: [err instanceof Error ? err.message : String(err)] });
    }
  }
  return Response.json({ ok: true, inbox, ms: Date.now() - started, done, skipped });
}

export const GET = handle;
export const POST = handle;
