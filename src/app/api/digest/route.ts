import crypto from 'node:crypto';
import { runRadarScan } from '@/lib/agent';
import { isCronAuthorizedStrict } from '@/lib/cronAuth';
import { buildLeadsCsv } from '@/lib/keiki';
import { loadState } from '@/lib/store';

export const maxDuration = 60;

const API = 'https://onkeiki.com/api/v1/developer/messaging';

async function sendDigest(recipientArg?: string, queryArg?: string, attachCsv = false) {
  const apiKey = process.env.KEIKI_API_KEY?.trim();
  const connectionId = process.env.KEIKI_CONNECTION_ID?.trim();
  const recipient = recipientArg?.trim() || process.env.KEIKI_DEFAULT_RECIPIENT?.trim();

  if (!apiKey || !connectionId || !recipient) {
    return Response.json(
      { error: 'Set KEIKI_API_KEY, KEIKI_CONNECTION_ID, and recipient / KEIKI_DEFAULT_RECIPIENT' },
      { status: 400 }
    );
  }

  const digestText = await runRadarScan(queryArg);
  const target = { connectionId, recipient };
  // OpenAPI (onkeiki.com/openapi.json) requires `target` + `text`; text max 4000 chars.
  const res = await fetch(`${API}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': `digest-${crypto.randomUUID()}`,
    },
    body: JSON.stringify({ target, text: digestText.slice(0, 4000) }),
  });
  const data = await res.json().catch(() => ({}));

  let csv: { ok: boolean; status: number; data: unknown } | undefined;
  const leads = loadState().leads;
  if (res.ok && attachCsv && leads.length > 0) {
    const form = new FormData();
    form.set('target', JSON.stringify(target));
    form.set('caption', `${leads.length} lead(s) from the radar scan`);
    form.set('file', new Blob([buildLeadsCsv(leads)], { type: 'text/csv' }), 'leads.csv');
    const fileRes = await fetch(`${API}/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Idempotency-Key': `digest-csv-${crypto.randomUUID()}` },
      body: form,
    });
    csv = { ok: fileRes.ok, status: fileRes.status, data: await fileRes.json().catch(() => ({})) };
  }

  return Response.json(
    { ok: res.ok, status: res.status, data, digestText, ...(csv ? { csv } : {}) },
    { status: res.ok ? 200 : res.status }
  );
}

// Sends a real iMessage (Keiki free tier: 5 outbound per agent), so it is never public: Vercel cron sends
// "Authorization: Bearer <CRON_SECRET>"; without CRON_SECRET it only runs in local dev.
const unauthorized = () =>
  Response.json({ ok: false, error: 'unauthorized' }, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });

export async function GET(req: Request) {
  if (!isCronAuthorizedStrict(req)) return unauthorized();
  const csv = new URL(req.url).searchParams.get('csv') === '1';
  return sendDigest(undefined, undefined, csv);
}

export async function POST(req: Request) {
  if (!isCronAuthorizedStrict(req)) return unauthorized();
  const body = (await req.json().catch(() => ({}))) as { recipient?: string; query?: string; attachCsv?: boolean };
  return sendDigest(body.recipient, body.query, body.attachCsv === true);
}
