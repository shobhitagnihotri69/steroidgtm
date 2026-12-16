// Relative imports (not '@/') so tests can import this route directly, like the other API routes.
import { appAuth } from '../../../lib/appAuth';
import { loadMarket } from '../../../lib/market';
import { queryStartups } from '../../../lib/startups';
import { loadStateAsync } from '../../../lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/startups?q=<search>&batch=<YC batch>&fit=1&limit=50
 * Sandbox Radar companies scored for BoxLite ICP fit (src/lib/startups.ts), best fit first.
 * Same server-side auth as /api/app: approved session cookie, ADMIN_SECRET bearer, or local dev without a secret.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    const state = await loadStateAsync();
    if (!appAuth(req, state).ok) return Response.json({ ok: false, error: 'unauthorized' }, { status: 401, headers: NO_STORE });

    const sp = new URL(req.url).searchParams;
    const limitRaw = Number(sp.get('limit'));
    const market = await loadMarket(state);
    if (market.error) return Response.json({ ok: false, error: market.error }, { status: 503, headers: NO_STORE });

    const result = queryStartups(market.companies, {
      q: sp.get('q')?.slice(0, 200) || undefined,
      batch: sp.get('batch') || undefined,
      fitOnly: sp.get('fit') === '1',
      limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 50,
    });
    return Response.json({ ok: true, generatedAt: market.generatedAt, ...result }, { headers: NO_STORE });
  } catch (err) {
    return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: NO_STORE });
  }
}
