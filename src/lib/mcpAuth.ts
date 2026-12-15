import { timingSafeEqual } from 'node:crypto';
import { bearerMatches } from './accessGate';

/**
 * Auth for the hosted MCP endpoint (src/app/api/mcp/route.ts). MCP_SECRET is accepted as
 * `Authorization: Bearer <secret>` or as `?key=<secret>` (for connectors that cannot set headers).
 * With no secret configured it is open only when not public (local dev); on Vercel it fails closed.
 */
export function mcpAuthorized(req: Request, secret = process.env.MCP_SECRET?.trim(), isPublic = Boolean(process.env.VERCEL)): boolean {
  if (!secret) return !isPublic;
  if (bearerMatches(req, secret)) return true;
  const key = new URL(req.url).searchParams.get('key');
  if (!key) return false;
  const given = Buffer.from(key);
  const want = Buffer.from(secret);
  return given.length === want.length && timingSafeEqual(given, want);
}

