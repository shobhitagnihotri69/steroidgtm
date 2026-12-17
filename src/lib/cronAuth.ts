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

/**
 * For routes with side effects outside this app (e.g. /api/digest sends an iMessage): requires the CRON_SECRET
 * bearer whenever it is set, and is open only in local dev (CRON_SECRET unset and not on Vercel). A public deploy
 * that forgot CRON_SECRET fails closed instead of letting anyone trigger sends.
 */
export function isCronAuthorizedStrict(
  req: Request,
  opts: { secret?: string; isPublic?: boolean } = {}
): boolean {
  const secret = opts.secret ?? process.env.CRON_SECRET?.trim();
  const isPublic = opts.isPublic ?? Boolean(process.env.VERCEL);
  if (!secret) return !isPublic;
  return isCronAuthorized(req, secret);
}
