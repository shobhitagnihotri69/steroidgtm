import fs from 'node:fs';
import { completeWithRetry } from '@onkeiki/channels';
import type { TurnClient } from '@onkeiki/channels';
import { getOpenCrmPath, loadState } from '@/lib/store';
import type { SignalLead } from '@/lib/types';

/** Commands that hit live Monid / network calls (5-45s). */
const SLOW_COMMAND = /^(scan|watch|teardown|setup|enrich|waterfall|enrich-hot|leads|research|signals|email)(\s|$)/i;

export function isSlowCommand(text: string): boolean {
  return SLOW_COMMAND.test(text.trim());
}

export function isExportCommand(text: string): boolean {
  return text.trim().toLowerCase() === 'export';
}

function csvCell(value: unknown): string {
  const s = value == null ? '' : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildLeadsCsv(leads: SignalLead[]): string {
  const header = ['#', 'source', 'author', 'intentScore', 'status', 'title', 'url', 'linkedin', 'reason'];
  const rows = leads.map((l) =>
    [
      l.index,
      l.source,
      l.author,
      l.intentScore,
      l.status,
      l.title,
      l.url,
      l.linkedinProfile?.profileUrl ?? '',
      l.intentReason,
    ]
      .map(csvCell)
      .join(',')
  );
  return [header.join(','), ...rows].join('\n') + '\n';
}

/**
 * Sends a typing indicator now and refreshes it on an interval until the returned
 * stop() is called. `/typing` is best-effort; failures are ignored.
 */
export function startTyping(turn: Pick<TurnClient, 'typing'>, intervalMs = 5000): () => void {
  const ping = () => {
    void Promise.resolve(turn.typing()).catch(() => undefined);
  };
  ping();
  const timer = setInterval(ping, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export type TurnLike = Pick<
  TurnClient,
  'message' | 'action' | 'sendFile' | 'typing' | 'complete'
>;

export type RunKeikiTurnInput = {
  turn: TurnLike;
  turnId: string;
  /** Inbound message id, used for the tapback and the threaded reply. */
  messageId?: string;
  text: string;
  handler: (text: string) => Promise<string>;
  typingIntervalMs?: number;
};

export type RunKeikiTurnLog = string[];

/**
 * Wraps the command handler with Keiki-native behaviour: tapback on the inbound
 * message, typing indicator + "on it" message for slow commands, threaded reply,
 * and file attachments (opencrm.md + leads CSV) for `export`.
 * SDK calls return `{ ok: false }` instead of throwing, so failures are logged and
 * never abort the turn.
 */
export async function runKeikiTurn(input: RunKeikiTurnInput): Promise<RunKeikiTurnLog> {
  const { turn, turnId, messageId, text, handler } = input;
  const log: RunKeikiTurnLog = [];
  const note = (label: string, res: { ok: boolean; code?: string }) => {
    if (!res.ok) log.push(`${label} failed: ${res.code ?? 'unknown'}`);
  };

  try {
    if (messageId) {
      note('react', await turn.action({ action: 'react', messageId, emoji: 'like' }, { idempotencyKey: `${turnId}-react` }));
    }

    const slow = isSlowCommand(text);
    let stopTyping: (() => void) | undefined;
    if (slow) {
      stopTyping = startTyping(turn, input.typingIntervalMs);
    }
    // The "On it" message costs one outbound message (Keiki free tier: 5/agent), so it is opt-in.
    if (slow && process.env.KEIKI_SEND_ACK === '1') {
      note(
        'ack',
        await turn.message('On it. Live Monid and web calls can take up to a minute...', {
          idempotencyKey: `${turnId}-ack`,
        })
      );
    }

    let reply: string;
    try {
      reply = await handler(text);
    } finally {
      stopTyping?.();
    }

    if (isExportCommand(text)) {
      const mdPath = getOpenCrmPath();
      if (fs.existsSync(mdPath)) {
        note(
          'sendFile(md)',
          await turn.sendFile({
            data: fs.readFileSync(mdPath),
            filename: 'opencrm.md',
            contentType: 'text/markdown',
            caption: 'OpenCRM Lead Pipeline (Keiki + Monid)',
            idempotencyKey: `${turnId}-md`,
          })
        );
      }
      const leads = loadState().leads;
      if (leads.length > 0) {
        note(
          'sendFile(csv)',
          await turn.sendFile({
            data: new TextEncoder().encode(buildLeadsCsv(leads)),
            filename: 'leads.csv',
            contentType: 'text/csv',
            caption: `${leads.length} lead(s) as CSV`,
            idempotencyKey: `${turnId}-csv`,
          })
        );
      }
    }

    note(
      'reply',
      await turn.message(reply, {
        idempotencyKey: turnId,
        ...(messageId ? { replyToMessageId: messageId } : {}),
      })
    );
    await completeWithRetry(turn, { status: 'completed' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.push(`error: ${msg}`);
    await turn.message(`Radar error: ${msg}`, { idempotencyKey: `${turnId}-err` });
    await completeWithRetry(turn, { status: 'failed', error: msg });
  }
  return log;
}
