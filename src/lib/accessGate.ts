/**
 * Email-gated access: people request access, an admin approves or revokes, approved emails get a signed
 * HttpOnly cookie. Tokens are HMAC-SHA256 signed with an expiry; the current status is re-checked on every
 * request, so revoking takes effect immediately even for unexpired cookies.
 *
 * Limitation: "login" only proves someone knows an approved email address, not that they own it.
 * Add an emailed one-time link before relying on this to protect money.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AccessRequest, AccessStatus, PipelineState } from './types';

export type { AccessRequest, AccessStatus };

export const ACCESS_COOKIE = 'steroidgtm_access';
export const DEFAULT_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
/** Caps unauthenticated writes to state. */
export const MAX_PENDING_REQUESTS = 200;

export class AccessError extends Error {
  constructor(
    public readonly code: 'invalid_email' | 'too_many_pending',
    message: string
  ) {
    super(message);
    this.name = 'AccessError';
  }
}

const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Trimmed + lowercased, or null if it isn't a plausible address. */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const e = raw.trim().toLowerCase();
  if (e.length < 6 || e.length > 254 || !EMAIL_RE.test(e)) return null;
  return e;
}

function mustEmail(raw: unknown): string {
  const e = normalizeEmail(raw);
  if (!e) throw new AccessError('invalid_email', 'a valid email address is required');
  return e;
}

const requests = (state: PipelineState) => (state.accessRequests ??= {});

export function getAccess(state: PipelineState, email: unknown): AccessRequest | null {
  const e = normalizeEmail(email);
  return e ? state.accessRequests?.[e] ?? null : null;
}

/** Records a request as pending. An already-approved email stays approved; a revoked one goes back to pending. */
export function requestAccess(state: PipelineState, email: unknown, now = new Date()): AccessRequest {
  const e = mustEmail(email);
  const all = requests(state);
  const existing = all[e];
  if (existing?.status === 'approved') return existing;
  if (!existing && Object.values(all).filter((r) => r.status === 'pending').length >= MAX_PENDING_REQUESTS) {
    throw new AccessError('too_many_pending', `too many pending requests (${MAX_PENDING_REQUESTS}); ask the admin to review them`);
  }
  const ts = now.toISOString();
  const next: AccessRequest = { email: e, status: 'pending', requestedAt: existing?.requestedAt ?? ts, updatedAt: ts };
  all[e] = next;
  return next;
}

/** Admin action. Creates the record if needed, so an admin can pre-approve an email that never requested. */
export function setAccessStatus(state: PipelineState, email: unknown, status: 'approved' | 'revoked', now = new Date()): AccessRequest {
  const e = mustEmail(email);
  const all = requests(state);
  const ts = now.toISOString();
  const next: AccessRequest = { email: e, status, requestedAt: all[e]?.requestedAt ?? ts, updatedAt: ts };
  all[e] = next;
  return next;
}

export function listAccessRequests(state: PipelineState): AccessRequest[] {
  const order: Record<AccessStatus, number> = { pending: 0, approved: 1, revoked: 2 };
  return Object.values(state.accessRequests ?? {}).sort(
    (a, b) => order[a.status] - order[b.status] || a.requestedAt.localeCompare(b.requestedAt)
  );
}

// ---------------------------------------------------------------------------
// Tokens: base64url(JSON{e,exp}) + "." + base64url(HMAC-SHA256(payload))
// ---------------------------------------------------------------------------

function mac(payload: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(payload).digest();
}

export function signAccessToken(email: string, secret: string, opts: { ttlSeconds?: number; now?: Date } = {}): string {
  if (!secret) throw new Error('signAccessToken: secret is required');
  const e = mustEmail(email);
  const exp = Math.floor((opts.now ?? new Date()).getTime() / 1000) + (opts.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS);
  const payload = Buffer.from(JSON.stringify({ e, exp })).toString('base64url');
  return `${payload}.${mac(payload, secret).toString('base64url')}`;
}

/** Returns the email for a valid, unexpired token signed with `secret`; null otherwise. */
export function verifyAccessToken(token: unknown, secret: string, now = new Date()): { email: string; exp: number } | null {
  if (!secret || typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [payload, sig] = parts;
  const given = Buffer.from(sig, 'base64url');
  const want = mac(payload, secret);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { e?: unknown; exp?: unknown };
    const email = normalizeEmail(data.e);
    if (!email || typeof data.exp !== 'number') return null;
    if (data.exp * 1000 <= now.getTime()) return null;
    return { email, exp: data.exp };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

/** Constant-time `Authorization: Bearer <secret>` check. Always false when the secret is unset. */
export function bearerMatches(req: Request, secret: string | undefined): boolean {
  if (!secret) return false;
  const m = (req.headers.get('authorization') ?? '').match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const given = Buffer.from(m[1].trim());
  const want = Buffer.from(secret);
  return given.length === want.length && timingSafeEqual(given, want);
}

export function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function accessCookie(token: string, opts: { secure: boolean; maxAgeSeconds?: number }): string {
  return [
    `${ACCESS_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${opts.maxAgeSeconds ?? DEFAULT_TOKEN_TTL_SECONDS}`,
    ...(opts.secure ? ['Secure'] : []),
  ].join('; ');
}

/** Token secret: ACCESS_TOKEN_SECRET, falling back to ADMIN_SECRET. */
export function accessTokenSecret(): string | undefined {
  return process.env.ACCESS_TOKEN_SECRET?.trim() || process.env.ADMIN_SECRET?.trim() || undefined;
}

/**
 * Who is calling: the cookie's email plus its *current* status in state.
 * authenticated is true only for a valid token whose email is approved right now.
 */
export function resolveSession(
  req: Request,
  state: PipelineState,
  secret = accessTokenSecret()
): { authenticated: boolean; email: string | null; status: AccessStatus | null } {
  const token = readCookie(req, ACCESS_COOKIE);
  const claims = secret && token ? verifyAccessToken(token, secret) : null;
  if (!claims) return { authenticated: false, email: null, status: null };
  const status = state.accessRequests?.[claims.email]?.status ?? null;
  return { authenticated: status === 'approved', email: claims.email, status };
}
