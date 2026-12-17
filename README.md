# SteroidGTM: Keiki + Monid Hackathon

**An open-source GTM agent you run from iMessage or from any MCP-capable AI.** It finds buyer signals for \$0 through Monid, your AI judges which posts are real buyers, it enriches contacts within a capped paid budget, and Keiki delivers the results over iMessage. You pay Monid per call, in cents, not a monthly seat.

**Live:** https://steroidgtm.vercel.app

| Route | What it is |
|---|---|
| [`/`](https://steroidgtm.vercel.app/) | Landing page |
| [`/secret`](https://steroidgtm.vercel.app/secret) | Lead console: inbox, judged leads, contacts (email-gated access for paid actions) |
| [`/simulator`](https://steroidgtm.vercel.app/simulator) | iMessage simulator with a live Monid trace viewer |
| [`/console`](https://steroidgtm.vercel.app/console) | Command console: any iMessage command from the browser |
| `/api/mcp` | Hosted HTTP MCP server (off until `MCP_SECRET` is set) |

Public pages run \$0 commands for anyone. Paid commands (`enrich`, `email`, `signals`, `research`, `leads`, `watch`, `teardown`, `--max-usd`) need an approved `/secret` session or `Authorization: Bearer <ADMIN_SECRET>`, and public responses never include emails, notes or access requests (`src/lib/commandPolicy.ts`).

## Architecture

```mermaid
flowchart LR
  subgraph Monid["Monid: $0 first"]
    D[discover] --> I[inspect schema] --> R[run]
  end
  S[Sweep: HN, GitHub, Reddit, X, YouTube, TikTok] --> Monid
  Monid --> Inbox[(Inbox: unjudged posts)]
  Inbox --> J{Any AI judge<br/>Claude, Codex, Gemini, Cursor<br/>via MCP + buyer rubric}
  J -->|buyer / evaluator| L[(Leads: Redis or disk)]
  J -->|creator / noise| X[Dropped for good]
  L --> E[Enrich: capped paid waterfall<br/>cheapest provider first]
  E --> K[Keiki iMessage<br/>replies, export, daily digest]
  K -->|approve / skip / enrich N| L
```

## Keiki features used

| Feature | Where |
|---|---|
| Signed webhook (`verifyKeikiRequest`, 401 on bad signature) | `POST /api/keiki` |
| 👍 tapback on every received message | `src/lib/keiki.ts` |
| Typing indicator while slow commands run | `src/lib/keiki.ts` |
| Threaded replies to your message | `src/lib/keiki.ts` |
| `export`: `opencrm.md` + `leads.csv` as iMessage files (`turn.sendFile`) | `src/lib/keiki.ts` |
| Daily digest through the developer messaging API, optional `leads.csv` (cron, `CRON_SECRET`-only) | `/api/digest` |

## Monid features used

| Feature | Where |
|---|---|
| discover → inspect → run for every call | `src/lib/monid.ts` |
| Schema-mapped inputs built from each endpoint's `/v1/inspect`, not guessed; cost read from `billing.reportedCost` | `src/lib/monid.ts` |
| \$0-first social and people search (Reddit, X, YouTube, TikTok, Apollo people), within free-tier quotas the server counts itself | `src/lib/monid.ts`, `src/lib/people.ts` |
| Capped paid waterfall: company (datalegion → apollo → akta) and email (anyapi → outbound.dev → verify), stops at the first hit, never exceeds `max_usd` | `src/lib/waterfall.ts` |

## Commands (iMessage, `/simulator` or `/console`)

| Command | What it does | Cost |
|---|---|---|
| `scan` / `scan ai sandbox` | Buyer signals, scored, with a drafted reply | \$0 |
| `who hn:pg` | Identity card from free sources with a confidence level | \$0 |
| `approve 1` / `skip 1` / `export` / `status` / `help` | Pipeline actions | \$0 |
| `enrich 1` / `enrich stripe.com` | LinkedIn / company waterfall | ~\$0.01 |
| `email Patrick Collison stripe.com` | Email waterfall + deliverability check | ~\$0.012 |
| `research stripe.com: what did they launch` | Cited web research | ~\$0.008 |

Every reply ends with what it cost. Without `MONID_API_KEY`, Monid-backed commands reply with a labelled **DEMO** message and never invent data.

## MCP quickstart

```bash
npm install
cp .env.example .env          # MONID_API_KEY, optional GITHUB_TOKEN
claude mcp add steroidgtm -s user -- npm --prefix "$PWD" run -s mcp
```

Then ask "find peak leads" or run `/mcp__steroidgtm__peak_leads`. Gemini CLI, Codex, Cursor, ChatGPT and claude.ai (hosted `/api/mcp`) are covered in [docs/connect.md](docs/connect.md). The workflow and buyer rubric are in [AGENTS.md](AGENTS.md).

## Local development

```bash
npm run dev      # http://localhost:3000
npm test         # 228 unit tests, no network (fetch is stubbed)
npm run build
```

For real iMessage set `KEIKI_SIGNING_SECRET`, `KEIKI_API_KEY`, `KEIKI_CONNECTION_ID` and `KEIKI_DEFAULT_RECIPIENT`, then point your Keiki agent's dispatch URL at `https://<deploy>/api/keiki`. For shared state across instances, add Vercel's Upstash integration (`KV_REST_API_*`).

## What it doesn't do

- No contact database of its own and no automatic sending. Every outbound message needs human approval.
- No CRM sync or website de-anonymisation.
- Free people search masks last names; the full name needs a paid lookup.
