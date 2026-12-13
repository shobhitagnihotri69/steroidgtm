import { createTurnClient, KeikiSignatureError, keikiMessagePrompt, verifyKeikiRequest } from '@onkeiki/channels';
import { handleImessageTurn } from '@/lib/agent';
import { runKeikiTurn } from '@/lib/keiki';

// Live Monid calls take 5-45s; give the serverless function room to finish the turn.
export const maxDuration = 60;

export async function POST(req: Request) {
  const signingSecret = process.env.KEIKI_SIGNING_SECRET?.trim();
  if (!signingSecret) {
    return Response.json(
      { error: 'KEIKI_SIGNING_SECRET is not configured' },
      { status: 500 }
    );
  }

  const rawBody = await req.text();
  let request: ReturnType<typeof verifyKeikiRequest>;
  try {
    request = verifyKeikiRequest({ rawBody, headers: req.headers }, { signingSecret });
  } catch (err) {
    if (err instanceof KeikiSignatureError) {
      return Response.json({ error: err.message }, { status: 401 });
    }
    throw err;
  }

  if (request.kind !== 'turn') {
    return new Response(null, { status: 204 });
  }

  const turn = createTurnClient({
    turnUrl: request.turn.keiki.turnUrl,
    turnToken: request.turnToken,
  });

  const lastMessage = request.turn.messages.at(-1);
  const promptText = lastMessage
    ? (lastMessage.text ?? keikiMessagePrompt(lastMessage))
    : 'help';

  await runKeikiTurn({
    turn,
    turnId: request.turn.turnId,
    messageId: lastMessage?.messageId,
    text: promptText,
    handler: handleImessageTurn,
  });
  return new Response(null, { status: 202 });
}
