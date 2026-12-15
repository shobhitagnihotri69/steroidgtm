// Relative imports (not '@/'): this route is imported directly by tests/access_boxlite.test.mjs.
import {
  AccessError,
  accessCookie,
  accessTokenSecret,
  bearerMatches,
  getAccess,
  listAccessRequests,
  normalizeEmail,
  requestAccess,
  resolveSession,
  setAccessStatus,
  signAccessToken,
} from '../../../lib/accessGate';
import { loadState, loadStateAsync, saveState, withPersistentState } from '../../../lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 4096;
const NO_STORE = { 'Cache-Control': 'no-store' };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...NO_STORE, ...headers } });

const unauthorized = () => json({ ok: false, error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });

const ACTIONS = ['request', 'login', 'approve', 'revoke'] as const;
type Action = (typeof ACTIONS)[number];
const isAction = (v: unknown): v is Action => typeof v === 'string' && (ACTIONS as readonly string[]).includes(v);

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function GET(req: Request): Promise<Response> {
  try {
    const state = await loadStateAsync();
    const session = resolveSession(req, state);
    if (bearerMatches(req, process.env.ADMIN_SECRET)) {
      return json({ ...session, admin: true, requests: listAccessRequests(state) });
    }
    return json(session);
  } catch (err) {
    return json({ ok: false, error: errorMessage(err) }, 500);
  }
}

export async function POST(req: Request): Promise<Response> {
  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) return json({ ok: false, error: 'body too large' }, 413);

  let body: { action?: unknown; email?: unknown };
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    return json({ ok: false, error: 'invalid JSON body' }, 400);
  }
  if (!body || typeof body !== 'object') return json({ ok: false, error: 'invalid JSON body' }, 400);

  const action = body.action;
  if (!isAction(action)) {
    return json({ ok: false, error: `action must be one of ${ACTIONS.join(' | ')}` }, 400);
  }
  // Admin actions are checked before email validation so unauthenticated callers learn nothing.
  if ((action === 'approve' || action === 'revoke') && !bearerMatches(req, process.env.ADMIN_SECRET)) {
    return unauthorized();
  }
  const email = normalizeEmail(body.email);
  if (!email) return json({ ok: false, error: 'a valid email address is required' }, 400);

  try {
    switch (action) {
      case 'request': {
        await withPersistentState(async () => {
          const s = loadState();
          requestAccess(s, email);
          saveState(s);
        });
        // Same answer whatever the email's status, so this can't be used to probe who is approved.
        return json({ ok: true, message: 'Request received. You will be able to log in once an admin approves it.' });
      }

      case 'login': {
        const secret = accessTokenSecret();
        if (!secret) return json({ ok: false, error: 'access gate not configured (set ADMIN_SECRET or ACCESS_TOKEN_SECRET)' }, 500);
        const state = await loadStateAsync();
        if (getAccess(state, email)?.status !== 'approved') {
          return json({ ok: false, authenticated: false, error: 'not approved' }, 403);
        }
        const secure = new URL(req.url).protocol === 'https:' || process.env.NODE_ENV === 'production';
        return json({ ok: true, authenticated: true, email }, 200, {
          'Set-Cookie': accessCookie(signAccessToken(email, secret), { secure }),
        });
      }

      case 'approve':
      case 'revoke': {
        const status = action === 'approve' ? 'approved' : 'revoked';
        const { result } = await withPersistentState(async () => {
          const s = loadState();
          const rec = setAccessStatus(s, email, status);
          saveState(s);
          return rec;
        });
        return json({ ok: true, request: result });
      }
      default: {
        const unreachable: never = action;
        return json({ ok: false, error: `unknown action ${String(unreachable)}` }, 400);
      }
    }
  } catch (err) {
    if (err instanceof AccessError) {
      return json({ ok: false, error: err.message }, err.code === 'too_many_pending' ? 429 : 400);
    }
    return json({ ok: false, error: errorMessage(err) }, 500);
  }
}
