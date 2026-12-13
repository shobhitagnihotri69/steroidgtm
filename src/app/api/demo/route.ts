import { handleImessageTurn } from '@/lib/agent';
import { loadState } from '@/lib/store';

export async function GET() {
  const state = loadState();
  return Response.json(state);
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { message?: string };
  const message = body.message?.trim() || 'help';
  const reply = await handleImessageTurn(message);
  const state = loadState();
  return Response.json({ reply, state });
}
