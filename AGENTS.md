# AGENTS.md: using SteroidGTM from any AI

This file is read by Codex, Gemini CLI (via GEMINI.md), Claude Code (via CLAUDE.md), Cursor and other agents.
SteroidGTM finds people who need an AI-agent code sandbox (BoxLite). **You, the AI, are the judge**: the MCP
tools fetch evidence and store your verdicts; they never decide who is a buyer.

Connect the MCP server first: see [docs/connect.md](docs/connect.md).

## Workflow (or run the `peak_leads` MCP prompt)

1. `buyer_rubric`: read the rules below (the tool returns the same text).
2. `get_inbox`: unjudged posts found by sweeps, highest triage priority first. If it is empty, call `sweep`
   (free: 20 buyer phrases on hackernews, github, reddit and x, plus issues on competitor repos at low priority).
   For a targeted search use `find_signals`; add `linkedin` to `sources` and a `max_usd` only when the user
   agreed to spend ($0.00188 per phrase).
3. Judge every candidate: verdict, tier, score, one-sentence reason in their own words. The inbox priority is
   triage only; the rubric decides.
4. `save_leads`: send every verdict, creators and noise too (judged posts leave the inbox and are not shown
   again). Set `judged_by` to your model name. Repeat get_inbox -> judge -> save_leads.
5. `list_leads`: show the user a table (score, verdict/tier, who, date, why, link).
6. To reach a lead: `enrich_leads` (lead numbers, or the top leads without contacts) returns name, company, X,
   company size, LinkedIn, work email, website and the post to reply on. Cheapest provider first, default cap
   `max_usd` $0.50 per call (Hunter email $0.0245 and Apollo match $0.026, both billed only on a hit; Apify
   LinkedIn $0.008/result; anyapi email $0.012). Rank who to contact by buying power: company size.
   Emails from GitHub are never used. `find_people` finds other people at a company. Outreach is written or approved by the user; nothing is sent automatically.

The web console (private link, not listed publicly) shows the same inbox and leads; `npm run sweep` runs a sweep from cron.

## Budget and limits

- Searches default to $0. Contact enrichment defaults to a $0.50 cap per call, cheapest provider first. Paid calls never exceed `max_usd`.
- Monid free tier (provider sft): 50/hour and 200/day shared by its social tools; 30/day per people endpoint.
  The server counts its own calls and stops just short of these limits, saying when they free up.
- Results are cached in `data/api-cache.json`, shared by every AI on this machine: searches for 3 h, paid
  LinkedIn searches for 24 h, people searches for 7 days, emails (including misses) for 30 days. Re-running the
  same search costs nothing, so don't avoid it; vary the phrases to find new posts.
- GitHub issue search without `GITHUB_TOKEN` allows about 10 searches a minute; the server paces itself.

## BoxLite buyer rubric

BoxLite (boxlite.ai) runs AI-agent-generated code in hardware-isolated microVMs with their own Linux kernel.
Local-first (macOS Apple Silicon, Linux KVM, WSL2), self-hostable on AWS/GCP, managed cloud from $5.
Competitors: E2B, Daytona, Modal Sandboxes, Docker Sandboxes, Vercel Sandbox, Cloudflare Sandbox, Runloop,
Morph, Northflank, microsandbox, smolvm.

### Verdicts (pick exactly one per candidate)
- **buyer**: a person or team with a current, concrete need, in their own words. Examples: "we use E2B and the
  bill is too high", "need to run untrusted user code on EC2", "which sandbox can pause and resume an agent",
  "we must self-host sandboxes in our VPC".
- **evaluator**: actively comparing or building and could adopt BoxLite, but no stated pain yet (asks
  "E2B vs Daytona?", a framework issue asking for pluggable sandbox backends).
- **creator**: makes content about sandboxes: explainers, tutorials, listicles, "top 10", videos, newsletters,
  vendor SEO pages ("e2b alternatives" posts by Northflank, Upstash, Modal, ZenML and similar).
- **noise**: off-topic (game/browser/Salesforce/Apple "sandbox"), job posts, job seekers, bots, AI-safety
  commentary with no infrastructure need, competitor staff, launch posts of rival sandboxes.

### Trigger events (a post showing one of these is a buyer, not an evaluator)
- Hosted credits or tier limits run out (free credit used up, concurrency caps, features gated to a higher tier).
- The provider forces sleep, shutdown or a breaking version (auto-sleep kills long-lived connections or cron jobs).
- The bill grows for idle or long-running agents, or for one sandbox per customer.
- A security scare: an agent read secrets or ~/.ssh, a container escape, "I got hacked".
- Data or code must stay in their own AWS/GCP account or cluster (customer demand, compliance).
- Outgrew a hand-rolled setup: Docker, bubblewrap, gVisor, Podman, libvirt or a VPS with tmux.

### Where buyers post
Comment threads under Hacker News launches of sandbox / microVM / agent-cloud products (people reply with their own
setup and its limits), "Ask HN" agent-setup threads, and posts naming E2B / Daytona / Sprites / Docker Sandboxes
with a complaint. Framework issues asking for sandbox backends are evaluators (integration route), not buyers.

### Tiers (buyers and evaluators only)
1. Agent-product startup (2-50 people) shipping code execution to users, often already paying E2B/Daytona/Modal;
   includes one sandbox per customer or tenant, and running user-submitted untrusted code on AWS.
2. Regulated or self-host-mandated team: data cannot leave their VPC/cluster (fintech, health, enterprise AI).
3. Framework/harness maintainer that needs a default local sandbox backend (distribution, not revenue).
4. RL-environment / eval / benchmark builder needing many parallel sandboxes.
5. Individual developer sandboxing a coding agent locally, e.g. several Claude Code/Codex agents that outgrew
   Docker or bubblewrap (low revenue, but loud on HN and X).

### Score 0-10
Start at the tier: tier 1 = 8, tier 2 = 7, tier 3 = 6, tier 4 = 6, tier 5 = 4. Then:
+1 posted in the last 7 days. +1 shows a trigger event above. +1 names a competitor they use today. +1 a company or role (founder, eng lead) is
visible. -2 older than 30 days. creator and noise always score 0.

### Rules
- Judge only from the candidate's own text, title and context. Never invent a company, role or need.
- Give a one-sentence reason that quotes or paraphrases the words that decided it.
- A post by a competitor (or about launching a competing sandbox) is noise, not a buyer.
- Save creator and noise verdicts too: those posts are not shown again, and creator authors are skipped for good.
- Nothing is ever sent automatically. Outreach is drafted only when the user asks and goes out only after
  the user approves it (sequence_approve). Keep messages few, relevant and specific to their post.
