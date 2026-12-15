/**
 * Daily sweep from the command line or a scheduler: `npm run sweep`. Free sources only, $0. Fills the inbox that
 * the /secret console and every MCP-connected AI judge from. Running it every 6 hours (about 40 social calls each) stays inside the free
 * Monid limits; see docs/connect.md for a crontab line.
 */
import { getInbox, recordSweep, sweep } from '../src/lib/inbox';
import { loadState, loadStateAsync, saveState, withPersistentState } from '../src/lib/store';

(async () => {
  const sw = await sweep(() => loadStateAsync());
  const { result } = await withPersistentState(async () => {
    const st = loadState();
    const log = recordSweep(st, sw.log, sw.candidates);
    saveState(st);
    return { log, inbox: getInbox(st).length };
  });
  const l = result.log;
  console.log(`${l.at} sweep: found ${l.found}, added ${l.added}, inbox ${result.inbox} | calls ${l.calls}, cached ${l.cached}, skipped ${l.skipped}, errors ${l.errors}, $${l.spentUsd}`);
  if (sw.problems.length) console.log(`problems: ${sw.problems.join('; ')}`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
