import { NextRequest, NextResponse } from 'next/server';
import { mcpAuthorized } from '@/lib/mcpAuth';
import { withPersistentState } from '@/lib/store';
import { handleRpc } from '@/mcp';

export const runtime = 'nodejs';

/**
 * Remote HTTP JSON-RPC 2.0 MCP endpoint for ChatGPT, claude.ai, Gemini, Codex and other remote agents.
 *
 * Auth: MCP_SECRET, sent as `Authorization: Bearer <MCP_SECRET>` (CLI clients) or as `?key=<MCP_SECRET>` in the
 * URL (connectors that cannot set headers, e.g. ChatGPT and claude.ai custom connectors).
 * Fails closed on a public deploy: on Vercel with no MCP_SECRET every call is refused, because the tools can
 * spend the Monid wallet and the free daily quotas. Locally (not on Vercel) no secret means open, for dev.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!mcpAuthorized(req)) {
    const why = process.env.MCP_SECRET?.trim() ? 'Unauthorized' : 'MCP is disabled on this deploy until MCP_SECRET is set';
    return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: why } }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 });
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }, { status: 400 });
  }

  const rpc = body as { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
  const result = await withPersistentState(() =>
    handleRpc({
      jsonrpc: rpc.jsonrpc ?? '2.0',
      id: rpc.id,
      method: rpc.method ?? '',
      params: rpc.params,
    })
  );

  if (!result) {
    return new NextResponse(null, { status: 204 });
  }
  return NextResponse.json(result);
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({
    name: 'steroidgtm',
    protocol: 'mcp-jsonrpc-http',
    auth: 'Authorization: Bearer <MCP_SECRET> or ?key=<MCP_SECRET>',
    skill: '/SKILL.md',
    openapi: '/openapi.json',
  });
}
