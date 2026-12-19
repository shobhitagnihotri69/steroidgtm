# SteroidGTM: the GTM agent you text

**Text it from iMessage. It finds people asking for your product in their own words, your AI judges who is a real buyer, and nothing is sent until you approve it.** Discovery starts at \$0 through Monid; contact lookups are paid per call, in cents, not a monthly seat.

Built for the **Keiki + Monid Hackathon**.

**Live:** https://steroidgtm.vercel.app · [Simulator](https://steroidgtm.vercel.app/simulator) · [Console](https://steroidgtm.vercel.app/console)

![Keiki iMessage](https://img.shields.io/badge/Keiki-iMessage-2563eb)
![Monid](https://img.shields.io/badge/Monid-%240--first-15803d)
![MCP](https://img.shields.io/badge/MCP-any%20AI-6d28d9)
![TypeScript](https://img.shields.io/badge/TypeScript-Next.js%2015-3178c6)
[![License: MIT](https://img.shields.io/badge/license-MIT-lightgrey)](LICENSE)

![SteroidGTM Live Demo](public/demo.gif)

<details>
<summary><b>Screenshots</b></summary>

| Landing page | iMessage simulator with Monid trace |
|---|---|
| ![SteroidGTM landing page](public/hero.png) | ![iMessage simulator and Monid trace viewer](public/simulator.png) |

</details>

## The loop

1. **Find.** Scan public posts for buying signals, \$0 sources first.
2. **Judge.** Claude, Codex, Gemini or Cursor scores each post against a written [buyer rubric](AGENTS.md) over MCP: buyer, evaluator, creator or noise.
3. **Enrich.** Look up contacts for the ones worth reaching, cheapest provider first, inside a spend cap.
4. **Approve.** Review drafts from iMessage or the browser. You send them yourself.

## Try it in one minute

| Route | What it is |
|---|---|
| [`/`](https://steroidgtm.vercel.app/) | Landing page with live pipeline numbers |
| [`/simulator`](https://steroidgtm.vercel.app/simulator) | iMessage simulator with a Monid trace viewer. Try `help`, `scan`, `status` |
| [`/console`](https://steroidgtm.vercel.app/console) | Providers, auto-ICP, lead pipeline, A/B sequences, approval queue |
| `/api/mcp` | Hosted HTTP MCP server (off until `MCP_SECRET` is set) |

Public visitors can run \$0 commands. Paid commands (`enrich`, `email`, `signals`, `research`, `leads`, `waterfall`, `watch`, `teardown`, `--max-usd`) need an approved admin session or `Authorization: Bearer <ADMIN_SECRET>`, and public responses never include emails, notes or access requests ([`commandPolicy.ts`](src/lib/commandPolicy.ts)).

## Architecture

```mermaid
flowchart LR
  subgraph Find["1. Find ($0 first)"]
    SC["scan: HN, GitHub<br/>+ Reddit, YouTube, TikTok via Monid"]
    SW["sweep: HN, GitHub<br/>+ Reddit, X via Monid"]
  end
  subgraph Judge["2. Judge"]
    Inbox[(Inbox)] --> AI{"Your AI over MCP<br/>+ buyer rubric"}
  end
  SW --> Inbox
  AI -->|buyer / evaluator| L[(Leads<br/>Redis or disk)]
  AI -->|creator / noise| X[Never shown again]
  SC --> L
  L --> E["3. Enrich<br/>capped waterfall, cheapest first"]
  E --> K["4. Approve<br/>Keiki iMessage or console"]
```

## Keiki features used

| Feature | Where |
|---|---|
| Signed webhook (`verifyKeikiRequest`, 401 on a bad signature) | `POST /api/keiki` |
| 👍 tapback on every received message | [`src/lib/keiki.ts`](src/lib/keiki.ts) |
| Typing indicator while slow commands run | [`src/lib/keiki.ts`](src/lib/keiki.ts) |
| Threaded replies to your message | [`src/lib/keiki.ts`](src/lib/keiki.ts) |
| `export` sends `opencrm.md` + `leads.csv` as iMessage files (`turn.sendFile`) | [`src/lib/keiki.ts`](src/lib/keiki.ts) |
| Daily digest through the developer messaging API, optional `leads.csv` (cron, `CRON_SECRET` only) | `/api/digest` |

## Monid features used

| Feature | Where |
|---|---|
| discover → inspect → run for every call | [`src/lib/monid.ts`](src/lib/monid.ts) |
| Inputs mapped from each endpoint's `/v1/inspect` schema, not guessed; cost read from `billing.reportedCost` | [`src/lib/monid.ts`](src/lib/monid.ts) |
| \$0-first social and people search (Reddit, X, YouTube, TikTok, Apollo people), with free-tier quotas counted by the server | [`src/lib/monid.ts`](src/lib/monid.ts), [`src/lib/people.ts`](src/lib/people.ts) |
| Capped paid waterfall: company (datalegion → apollo → akta) and email (anyapi → outbound.dev → verify), stops at the first hit, never exceeds `max_usd` | [`src/lib/waterfall.ts`](src/lib/waterfall.ts) |

## Command reference

Text these over iMessage, or type them in `/simulator` or `/console`. `help` lists them all. Costs are approximate.

| Command | What it does | Cost |
|---|---|---|
| `scan` / `scan ai sandbox` | Scored buyer signals with a drafted DM | \$0 |
| `status` / `help` | Show the pipeline / list commands | \$0 |
| `who hn:pg` | Identity card from free sources, with a confidence level | \$0 |
| `icp from e2b.dev` | Infer roles, pain keywords and competitors | \$0 |
| `approve 1` / `skip 1` / `export` | Act on a lead, export the CRM | \$0 |
| `seq create <name>` / `seq enroll s1 1,2` / `queue` | A/B outreach cadences with an approval queue | \$0 |
| `enrich 1` / `enrich stripe.com` | LinkedIn / company waterfall | ~\$0.01 |
| `email Patrick Collison stripe.com` | Email waterfall + deliverability check | ~\$0.012 |
| `research stripe.com: what did they launch` | Cited web research | ~\$0.008 |

Without `MONID_API_KEY`, Monid-backed commands reply with a labelled **DEMO** or sample message instead of passing it off as live data.

## MCP quickstart

Needs Node 22.9 or newer.

```bash
npm install
cp .env.example .env          # MONID_API_KEY, optional GITHUB_TOKEN
claude mcp add steroidgtm -s user -- npm --prefix "$PWD" run -s mcp
```

Then ask "find peak leads" or run `/mcp__steroidgtm__peak_leads`. Gemini CLI, Codex, Cursor, ChatGPT and claude.ai (hosted `/api/mcp`) are covered in [docs/connect.md](docs/connect.md). The workflow and rubric are in [AGENTS.md](AGENTS.md).

## Local development

```bash
npm run dev      # http://localhost:3000
npm test         # unit tests, no network needed
npm run build
```

For real iMessage, set `KEIKI_SIGNING_SECRET`, `KEIKI_API_KEY`, `KEIKI_CONNECTION_ID` and `KEIKI_DEFAULT_RECIPIENT`, then point your Keiki agent's dispatch URL at `https://<deploy>/api/keiki`. For shared state across instances, add Vercel's Upstash integration (`KV_REST_API_*`).

## Honest scope

- No contact database of its own and no automatic sending. Every outbound message needs human approval.
- The preset is tuned for one niche (AI-agent code sandboxes); change it with `icp from`, `track` or `radar.config.json`.
- No CRM sync or website de-anonymisation.
- Free people search masks last names; the full name needs a paid lookup.
- Free tiers have quotas, and some Monid providers are occasionally unavailable.

## License

[MIT](LICENSE)
