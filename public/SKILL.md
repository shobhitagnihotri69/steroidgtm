---
name: steroidgtm
description: Open-source GTM Engineering & Intent Radar engine. Run $0-first discovery, 80% ICP qualification, identity resolution, A/B multi-channel sequences, and human-in-the-loop approvals.
---

# SteroidGTM Agent Skill

Connect any AI agent (Claude Code, Antigravity, Codex, Cursor, Gemini CLI, OpenClaw, or ChatGPT) to **SteroidGTM**.

## 1. Connect via MCP

### Local (Claude Code, Cursor, Antigravity, Gemini CLI)
```json
{
  "mcpServers": {
    "steroidgtm": {
      "command": "npm",
      "args": ["--prefix", "/path/to/keiki-radar-agent", "run", "-s", "mcp"],
      "env": {
        "MONID_API_KEY": "monid_live_..."
      }
    }
  }
}
```

### Remote HTTP MCP (ChatGPT / Claude Web)
- **Endpoint:** `https://steroidgtm.vercel.app/api/mcp`
- **Protocol:** JSON-RPC 2.0 (`initialize`, `tools/list`, `tools/call`)

## 2. Connect via HTTP API / ChatGPT Custom GPT
- **OpenAPI Spec:** `https://steroidgtm.vercel.app/openapi.json`
- **Run command:** `POST https://steroidgtm.vercel.app/api/command` with `{ "command": "scan" }`
- **Read state:** `GET https://steroidgtm.vercel.app/api/state`

## 3. Core Workflow Rules
1. **Free first:** Always use `$0` providers (`github-public`, `hn-algolia`, `reddit-json`, `monid-free`, `findpeople-free`) before any paid enrichment.
2. **Qualify before enriching:** Run the 80% ICP fit gate (`qualify.ts`) before spending enrichment credits.
3. **Confidence gating:** Never treat a bare handle as a verified person—run `who <handle>` and require `medium` or `high` confidence.
4. **Human-in-the-loop:** Nothing is sent automatically; every outbound message requires explicit approval (`sequence_approve`).
