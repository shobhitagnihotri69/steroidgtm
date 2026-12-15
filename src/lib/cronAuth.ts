import { timingSafeEqual } from 'node:crypto';

/**
 * True when CRON_SECRET is unset, or the request carries `Authorization: Bearer <CRON_SECRET>`.
 * Constant-time comparison. Lives outside route.ts because Next.js rejects extra route exports.
 */
export function isCronAuthorized(req: Request, secret = process.env.CRON_SECRET?.trim()): boolean {
  if (!secret) return true;
  const header = req.headers.get('authorization') ?? '';
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const given = Buffer.from(m[1].trim());
  const want = Buffer.from(secret);
  return given.length === want.length && timingSafeEqual(given, want);
}
