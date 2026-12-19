# Connect SteroidGTM to any AI

One MCP server, the same tools for every client: `buyer_rubric`, `get_inbox`, `sweep`, `find_signals`,
`save_leads`, `list_leads`, `enrich_leads`, `find_people`, `get_email`, plus `scan`, `who`, `enrich`, `icp_from`
and `sequence_*`. Clients that support MCP
prompts also get `peak_leads`, the whole find, judge, save and list loop as one command.

Replace `/ABS/PATH` with the absolute path of this folder. The server reads `MONID_API_KEY` (and optional
`GITHUB_TOKEN`) from this folder's `.env`, so no key goes into any client config. Needs Node 22.9 or newer.

Quick check: `npm run -s mcp` should wait silently for JSON-RPC on stdin (Ctrl+C to stop).

## Local clients (stdio)

**Claude Code**
```bash
claude mcp add steroidgtm -s user -- npm --prefix /ABS/PATH run -s mcp
```
Then ask "find peak leads" or run the `/mcp__steroidgtm__peak_leads` prompt.

**Gemini CLI**: `~/.gemini/settings.json`
**Antigravity**: `~/.gemini/antigravity/mcp_config.json`
**Cursor**: `.cursor/mcp.json` (project) or `~/.cursor/mcp.json`
```json
{
  "mcpServers": {
    "steroidgtm": { "command": "npm", "args": ["--prefix", "/ABS/PATH", "run", "-s", "mcp"] }
  }
}
```

**Codex CLI**: `~/.codex/config.toml`
```toml
[mcp_servers.steroidgtm]
command = "npm"
args = ["--prefix", "/ABS/PATH", "run", "-s", "mcp"]
```

Codex reads `AGENTS.md`, Gemini CLI reads `GEMINI.md` and Claude Code reads `CLAUDE.md`; all three point at the
same rubric, so every AI judges leads by the same rules.

## Remote clients (hosted HTTP MCP)

Endpoint: `https://<your-deploy>/api/mcp`. It is **off until `MCP_SECRET` is set** on the deploy, because the
tools can spend the Monid wallet and the free daily quotas. Generate one with `openssl rand -hex 32` and add it in
Vercel (Project > Settings > Environment Variables), then redeploy.

- **ChatGPT** (Settings > Connectors > developer mode > add MCP server) and **claude.ai** (Settings > Connectors >
  add custom connector): use `https://<your-deploy>/api/mcp?key=<MCP_SECRET>` with no auth. Treat that URL as a
  password.
- **Header-capable clients** (Claude Code `--transport http`, Gemini CLI `httpUrl`, Codex): use the plain URL with
  `Authorization: Bearer <MCP_SECRET>`.

Without Redis (`UPSTASH_REDIS_REST_*`) a hosted deploy keeps state in `/tmp`, so saved leads can disappear
between calls. Use the local server, or configure Upstash, for anything you want to keep.

## Data sources and cost

| Source | Via | Cost |
|---|---|---|
| Hacker News stories + comments | HN Algolia | $0 |
| GitHub issues | GitHub search API (`GITHUB_TOKEN` optional) | $0 |
| Reddit posts | Monid `sft /free/reddit/search` | $0 (free tier) |
| X posts (Google-indexed) | Monid `sft /free/x/search` | $0 (free tier) |
| LinkedIn posts | Monid `scrapecreators /linkedin/search-posts` | $0.00188 per phrase, only inside `max_usd` |
| People search, work email | Monid Free People API (findpeople.so) | $0, 30 calls/day per endpoint |

Monid's free tier: 50/hour and 200/day shared by its social tools, 300/day across all free endpoints, per
workspace. The server meters its own Monid calls and stops just short of those limits. Every result is cached in
`data/api-cache.json` (searches 3 h, paid LinkedIn 24 h, people 7 days, emails 30 days), and the file is shared by
every MCP process on the machine, so Claude, Gemini and Codex running the same search pay for it once. Sources
run in parallel (a 7-phrase run takes about 30 s instead of about 160 s). Its terms make you responsible for privacy and marketing-law compliance (section 7.3) and forbid spam
(3.3d): contact few people, about their own post, and only after the user approves each message.

## Web console (private link)

Tabs: Overview (leads per day, sweep status, free-quota meters, spend), Inbox (everything sweeps found, ranked;
judge with B/E/C/N keys, J/K to move, 1-5 for tier), Leads (filter, notes, find the right
person, get a work email), Market map (the ~660 AI-sandbox companies from Sandbox Radar, joined with how often
your buyers name each one), Accounts (orgs importing competitor SDKs, sandbox/agent-infra hiring), Outbox
(approve, then send yourself), Connect AI.

Every call goes through `/api/app`, which checks auth on the server: an approved session cookie (`/api/access`
login) or `Authorization: Bearer $ADMIN_SECRET`. Without `ADMIN_SECRET`/`ACCESS_TOKEN_SECRET` it is open only on
local dev, closed on Vercel.

Market data: locally it reads `../sandbox-radar/public/data.json`. On a deploy set `RADAR_DATA_URL` to the hosted
Sandbox Radar `data.json` (cached 6 h), or `RADAR_DATA_FILE` to a path.

## Getting the most leads per day

- Run `npm run sweep` every 6 hours (crontab: `0 */6 * * * cd /path/to/keiki-radar-agent && npm run -s sweep >> data/sweep.log 2>&1`).
  One sweep = 20 phrases x 4 free sources + competitor repos, about 40 Monid social calls; four a day fit the 195/day free limit.
- Set `GITHUB_TOKEN` (any read-only token): GitHub search goes from 10 to 30 calls a minute, so sweeps finish faster
  and never hit 403.
- Judge the inbox daily, by keyboard in the console or by asking any connected AI to run `peak_leads`.

## Reaching a lead (contact enrichment)

Leads tab → open a lead → **Find contact**, or **Find contacts** for the top 10. MCP: `enrich_leads`.
Order: the person's own public profiles and published links ($0) → Monid free LinkedIn/email (often in outage) →
Hunter email by name + company ($0.0245, only when found; often also returns LinkedIn) → Apollo match ($0.026, only
on a match; email, LinkedIn, title, company size) → Apify LinkedIn search by
exact name ($0.008/result, max 3, accepted only on a name + company match) → anyapi email from LinkedIn ($0.012 per call,
billed even on a miss) → outbound.dev ($0.02, only when found). Prices measured 2026-12-15; results cached 30 days so
nothing is paid twice. GitHub emails are never used (GitHub Acceptable Use Policies).
