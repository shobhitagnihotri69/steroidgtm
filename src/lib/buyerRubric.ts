/**
 * The BoxLite buyer rubric: the rules any AI (Claude, Gemini, ChatGPT, Codex, ...) uses to judge a candidate
 * post before saving it as a lead. Single source of truth: served by the `buyer_rubric` MCP tool and copied
 * into AGENTS.md (tests/tools.test.mjs fails if the copy drifts).
 *
 * Built from the 2026-12-15 research (boxlite.ai, competitor customer pages, real HN/GitHub/Reddit posts).
 */

/** Search phrases that find people with a current sandbox problem, not people talking about sandboxes. */
export const DEFAULT_BUYER_PHRASES = [
  'e2b alternative',
  'e2b pricing',
  'self-host e2b',
  'self-hosted sandbox agents',
  'run untrusted code',
  'sandbox for ai agent',
  'code interpreter sandbox',
  'firecracker agents',
  'pause resume sandbox',
  'daytona alternative',
];

/**
 * Public repos of competing sandboxes. People opening issues there use a competitor today. Lower priority than
 * people describing their own need (the user's call): ranked below own-words posts in the inbox.
 */
export const COMPETITOR_REPOS = [
  'e2b-dev/E2B',
  'e2b-dev/code-interpreter',
  'e2b-dev/desktop',
  'daytonaio/daytona',
  'modal-labs/modal-client',
  'docker/sbx-releases',
  'superradcompany/microsandbox',
  'vercel/sandbox',
  'cloudflare/sandbox-sdk',
  'runloopai/api-client-python',
  'smol-machines/smolvm',
  'agent-infra/sandbox',
];

/** Competitor names used to rank the inbox (a post naming one ranks higher). */
export const COMPETITOR_NAMES = ['e2b', 'daytona', 'modal', 'docker sandbox', 'sbx', 'vercel sandbox', 'cloudflare sandbox', 'runloop', 'morph', 'northflank', 'microsandbox', 'smolvm', 'firecracker', 'gvisor', 'kata'];

/**
 * Wider phrase bank for the daily sweep: pain, comparison and build-intent wording. 'sandbox pricing', 'claude code vm'
 * and 'daytona sandbox' produced buyers in HN research on 2026-12-16. 20 phrases x 2 Monid social
 * sources = 40 calls, inside the 48/hour free limit; HN and GitHub are free and unmetered.
 */
export const SWEEP_PHRASES = [
  ...DEFAULT_BUYER_PHRASES,
  'e2b too expensive',
  'e2b vs daytona',
  'modal sandbox alternative',
  'sandbox cold start agent',
  'sandbox pricing',
  'claude code vm',
  'microvm for agents',
  'daytona sandbox',
  'sandbox per user agent',
  'run claude code in sandbox',
];

export const RUBRIC_MD = `## BoxLite buyer rubric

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
`;
