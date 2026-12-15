import { NextRequest, NextResponse } from 'next/server';
import { bearerMatches } from '@/lib/accessGate';
import { withPersistentState } from '@/lib/store';
import { handleRpc } from '@/mcp';

export const runtime = 'nodejs';

/**
 * Remote HTTP JSON-RPC 2.0 MCP endpoint for ChatGPT, Claude Web, and remote agents.
 * If MCP_SECRET is set, requires Authorization: Bearer <MCP_SECRET>.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const secret = process.env.MCP_SECRET?.trim();
  if (secret && !bearerMatches(req, secret)) {
    return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } }, { status: 401 });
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
    skill: '/SKILL.md',
    openapi: '/openapi.json',
  });
}
