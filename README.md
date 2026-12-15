# SteroidGTM

**An open-source GTM agent you run from iMessage. It finds buyer signals, finds people, enriches companies, finds and verifies work emails, researches accounts with cited sources, and drafts DMs. You pay Monid per call, in cents, instead of a monthly seat. Built on [Keiki](https://onkeiki.com) (iMessage) + [Monid](https://monid.ai) (data/tool router).**

It is an open-source alternative to parts of two paid tools:
- **PumpGTM** (from \$75/mo per LinkedIn account, per pumpgtm.com, checked 2026-12-13): signal-finding and DM drafting with human approval.
- **Clay** (paid plans from \$50/mo, per clay.com/pricing, checked 2026-12-13): provider waterfalls for company and email enrichment, and Claygent-style web research.

It does **not** replace their contact databases, automatic multichannel sending, CRM sync or sequencers. See [What it doesn't do](#what-it-doesnt-do).

## Commands (text these to the agent)

| Command | What it does | Typical live cost* |
|---|---|---|
| `scan` / `scan ai sandbox` | Buyer signals from Hacker News + GitHub (public APIs) and Reddit + YouTube + TikTok (Monid free tools), scored 1–10 with a drafted DM | \$0 |
| `signals e2b.dev` | Funding, open roles and tech stack for one company, with a buying-intent score. Every reason links to its source | ~\$0.016 |
| `leads founder at e2b.dev` | People search by job title at a company or industry (Apollo via Monid; the free tier masks last names) | \$0 |
| `enrich stripe.com` | Company **waterfall**: datalegion → apollo → akta, cheapest first, stops at the first hit, shows `tried: a(miss) → b(hit)` | ~\$0.01 |
| `email Patrick Collison stripe.com` | Email **waterfall** (anyapi → outbound.dev), then deliverability check (reversecontact) | ~\$0.012 |
| `research stripe.com: what did they launch recently` | Web search + page text → answer with numbered source links (LLM if `GEMINI_API_KEY`/`OPENAI_API_KEY` is set, otherwise extractive quotes) | ~\$0.008 |
| `who hn:pg` / `who https://github.com/x` | Identity card: name, company, links, evidence and `high/medium/low` confidence from free sources (GitHub, HN, Reddit, YC, \$0 Monid endpoints). Never assumes a handle on one site is the same person elsewhere unless they linked it | \$0 |
| `enrich 1` | LinkedIn lookup for lead #1, **only** when identity confidence ≥ medium; a result is kept only if the name (and company, if known) matches. Low-confidence leads can't be approved without `approve N force` | per Monid price |
| `watch E2B` | Competitor brief | per Monid price |
| `teardown https://yourstartup.com` | Reads a site and auto-configures ICP + keywords | per Monid price |
| `approve 1` / `skip 1` | Human-in-the-loop status in `data/opencrm.md` | \$0 |
| `export` | Sends `opencrm.md` + `leads.csv` as iMessage files | \$0 |
| `track <k1, k2>` / `icp <text>` / `status` / `help` | Configure and inspect | \$0 |

\*Measured from live runs on 2026-12-13. Each command has a spend cap (default \$0.05–\$0.10), and a provider is skipped if its list price would exceed what's left. Every reply ends with what it cost.

Without `MONID_API_KEY`, Monid-backed commands reply with a clearly labelled **DEMO** message and never invent data.

## iMessage behaviour (Keiki)
- 👍 tapback on your message so you know it was received
- Typing indicator while slow commands run (live calls take 5–45 s)
- Replies threaded to your message
- `export` sends files via `turn.sendFile`
- Daily digest (`POST /api/digest`, Vercel cron 09:00) with optional `leads.csv`
- Optional "On it…" message before slow commands: `KEIKI_SEND_ACK=1`. It's off by default because Keiki's free tier allows 5 outbound messages per agent.

## Quickstart
```bash
npm install
cp .env.example .env        # add MONID_API_KEY (and Keiki keys for real iMessage)
npm run dev                 # http://localhost:3000 — Command Center (providers, ICP, leads, sequences, approval queue)
                            # http://localhost:3000/simulator — iMessage simulator + live Monid trace viewer
npm test                    # unit tests (no network; fetch is stubbed)
```

For real iMessage, set `KEIKI_SIGNING_SECRET`, `KEIKI_API_KEY`, `KEIKI_CONNECTION_ID` and `KEIKI_DEFAULT_RECIPIENT`. Then point your Keiki agent's dispatch URL at a public HTTPS URL for `/api/keiki`, using a tunnel to `npm run dev` or a Vercel deploy.

## Endpoints
- `POST /api/keiki`: signed Keiki webhook (`verifyKeikiRequest`, `createTurnClient`). Returns 401 on a bad signature.
- `POST /api/digest`: proactive iMessage digest through Keiki's developer messaging API.
- `GET/POST /api/demo`: local simulator and trace inspector.
- `GET /api/state`: Command Center snapshot (leads, config, providers in run order, sequences with A/B stats, outbox).
- `POST /api/command` `{ "command": "..." }`: runs any iMessage command and returns `{ reply, state }`. Local tool with no auth: don't expose it publicly without adding auth.

## How it's built
| File | Role |
|---|---|
| `src/lib/agent.ts` | Command router (`handleImessageTurn`) |
| `src/lib/public_signals.ts` | \$0 Hacker News + GitHub signals |
| `src/lib/monid.ts` | Monid discover → inspect → run, plus scan / watch / teardown / LinkedIn |
| `src/lib/waterfall.ts` | Company and email waterfalls with budget caps |
| `src/lib/signals.ts` | Funding / hiring / tech-stack signals and intent score |
| `src/lib/people.ts` | People search |
| `src/lib/research.ts` | Cited web research |
| `src/lib/keiki.ts` | Tapback, typing, threaded replies, file export |
| `src/lib/store.ts` | `data/opencrm.md` + `data/state.json` |

Monid inputs are built from each endpoint's own `/v1/inspect` schema rather than guessed, and costs are read from each run's `billing.reportedCost`.

## Testing status
- **Verified live against Monid:** `scan`, `signals`, `leads`, `enrich <domain>`, `email`, `research`.
- **Covered by stubbed tests only:** all Keiki behaviour (tapback, typing, files, digest), and the apollo/akta fallbacks in the company waterfall.
- `npm test` runs the unit tests with no network access.

## What it doesn't do
- No contact database of its own (PumpGTM advertises 2B+ contacts).
- No automatic sending on LinkedIn, X or email. You approve and send.
- No CRM sync, sequencer or website de-anonymisation (Clay has these on higher tiers).
- Free people search masks last names. Getting the full name needs a paid lookup.

