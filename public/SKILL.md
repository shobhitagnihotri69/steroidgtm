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
      "args": ["--prefix", "/path/to/keiki-radar-agent", "run", "-s", "mcp"]
    }
  }
}
```

### Remote HTTP MCP (ChatGPT / Claude Web)
- **Endpoint:** `https://steroidgtm.vercel.app/api/mcp`
- **Protocol:** JSON-RPC 2.0 (`initialize`, `tools/list`, `tools/call`, `prompts/list`, `prompts/get`)
- **Auth:** `Authorization: Bearer <MCP_SECRET>` or `?key=<MCP_SECRET>`. The hosted endpoint is off until MCP_SECRET is set.
- Full per-client setup (Claude Code, Gemini CLI, Antigravity, Codex, Cursor, ChatGPT, claude.ai): `docs/connect.md`.

## 2. Connect via HTTP API / ChatGPT Custom GPT
- **OpenAPI Spec:** `https://steroidgtm.vercel.app/openapi.json`
- **Run command:** `POST https://steroidgtm.vercel.app/api/command` with `{ "command": "scan" }`
- **Read state:** `GET https://steroidgtm.vercel.app/api/state`

## 3. Core Workflow Rules
1. **Free first:** Always use `$0` providers (`github-public`, `hn-algolia`, `reddit-json`, `monid-free`, `findpeople-free`) before any paid enrichment.
2. **Qualify before enriching:** Run the 80% ICP fit gate (`qualify.ts`) before spending enrichment credits.
3. **Confidence gating:** Never treat a bare handle as a verified person—run `who <handle>` and require `medium` or `high` confidence.
4. **Human-in-the-loop:** Nothing is sent automatically; every outbound message requires explicit approval (`sequence_approve`).

## 4. Finding peak leads (you are the judge)
Run the `peak_leads` prompt, or:
1. `buyer_rubric`: the verdicts (buyer / evaluator / creator / noise), tiers 1-5 and 0-10 score.
2. `find_signals`: recent posts from hackernews, github, reddit, x ($0); `linkedin` only with a `max_usd` the user agreed to ($0.00188/phrase).
3. Judge every candidate from its own words; never invent facts.
4. `save_leads` with every verdict (creators/noise feed the negative-author list) and `judged_by` set to your model.
5. `list_leads`, then `find_people` / `get_email` (Monid Free People API, 30/day each) only for buyers the user wants to contact.
