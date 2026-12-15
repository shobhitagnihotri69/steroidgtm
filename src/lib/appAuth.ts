import { accessTokenSecret, bearerMatches, resolveSession } from './accessGate';
import type { PipelineState } from './types';

/**
 * Server-side auth for the product API (src/app/api/app/route.ts). Every request is checked here; the page
 * cannot grant itself access.
 *  - an approved session cookie (the /api/access login), or
 *  - `Authorization: Bearer <ADMIN_SECRET>`, or
 *  - local dev only: no access secret configured and not on Vercel (same rule as the hosted MCP endpoint).
 */
export function appAuth(
  req: Request,
  state: PipelineState,
  opts: { isPublic?: boolean; secret?: string } = {}
): { ok: boolean; email: string | null; mode: 'session' | 'admin' | 'local' | 'none' } {
  const isPublic = opts.isPublic ?? Boolean(process.env.VERCEL);
  const secret = opts.secret ?? accessTokenSecret();
  if (process.env.ADMIN_SECRET && bearerMatches(req, process.env.ADMIN_SECRET)) return { ok: true, email: null, mode: 'admin' };
  if (secret) {
    const s = resolveSession(req, state, secret);
    if (s.authenticated) return { ok: true, email: s.email, mode: 'session' };
    return { ok: false, email: s.email, mode: 'none' };
  }
  return isPublic ? { ok: false, email: null, mode: 'none' } : { ok: true, email: null, mode: 'local' };
}
