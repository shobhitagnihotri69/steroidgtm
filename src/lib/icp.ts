/**
 * Auto-ICP: product URL or one-line description -> buyer roles, pain keywords, competitors, scan keywords.
 *
 * Deterministic on purpose: a fixed category catalog scored by term hits, plus competitors the page names
 * itself ("alternative to X", "vs X"). No LLM, so the same input always gives the same ICP and it works
 * offline. Fetching the URL is a plain $0 GET; if it fails we fall back to the domain name.
 */
import { looksLikeDomain } from './people';
import { saveConfig, saveState } from './store';
import type { PipelineState } from './types';

interface Category {
  id: string;
  terms: string[];
  need: string;
  roles: string[];
  pains: string[];
  competitors: string[];
}

export const ICP_CATALOG: Category[] = [
  {
    id: 'ai-sandbox',
    terms: ['sandbox', 'sandboxes', 'microvm', 'firecracker', 'code execution', 'code interpreter', 'untrusted code', 'isolated environment', 'agent runtime', 'ai-generated code'],
    need: 'secure, fast sandboxes to run AI-generated code',
    roles: ['AI engineers building coding agents', 'Founders of AI agent startups', 'Platform / infra engineers'],
    pains: ['agent sandbox', 'run untrusted code', 'sandbox cold start', 'code interpreter api', 'secure code execution'],
    competitors: ['E2B', 'Modal', 'Daytona', 'Fly Machines', 'Runloop', 'Northflank'],
  },
  {
    id: 'llm-inference',
    terms: ['inference', 'serving', 'gpu', 'gpus', 'tokens per second', 'latency', 'vllm', 'kv cache', 'model hosting', 'open-source models', 'fine-tuning'],
    need: 'cheaper, faster LLM inference',
    roles: ['ML engineers', 'AI platform engineers', 'CTOs at AI startups'],
    pains: ['gpu costs', 'inference latency', 'self-host llm', 'openai bill', 'rate limits'],
    competitors: ['Together AI', 'Fireworks AI', 'Baseten', 'Replicate', 'Modal'],
  },
  {
    id: 'llm-observability',
    terms: ['observability', 'tracing', 'traces', 'evals', 'evaluation', 'prompt management', 'llm monitoring', 'hallucination'],
    need: 'to debug and evaluate LLM apps in production',
    roles: ['AI engineers shipping LLM apps', 'ML platform leads', 'Heads of AI'],
    pains: ['debug llm', 'llm evals', 'hallucinations in production', 'prompt regression', 'llm tracing'],
    competitors: ['LangSmith', 'Langfuse', 'Arize', 'Braintrust', 'Helicone'],
  },
  {
    id: 'vector-rag',
    terms: ['vector', 'vectors', 'embeddings', 'rag', 'retrieval', 'semantic search', 'vector database'],
    need: 'reliable retrieval for RAG',
    roles: ['AI engineers building RAG', 'Search / data engineers'],
    pains: ['rag accuracy', 'vector database cost', 'embedding search slow', 'pinecone alternative'],
    competitors: ['Pinecone', 'Weaviate', 'Qdrant', 'Chroma'],
  },
  {
    id: 'browser-agents',
    terms: ['browser automation', 'headless browser', 'browser agent', 'web agent', 'scraping', 'playwright', 'puppeteer'],
    need: 'reliable browsers for agents and scraping',
    roles: ['Engineers building web agents', 'Data / scraping engineers'],
    pains: ['headless browser blocked', 'captcha', 'playwright at scale', 'browser agent'],
    competitors: ['Browserbase', 'Browser Use', 'Steel', 'Apify'],
  },
  {
    id: 'gtm-sales',
    terms: ['outbound', 'leads', 'prospecting', 'sales', 'enrichment', 'crm', 'cold email', 'pipeline', 'gtm', 'buyer intent', 'intent signals'],
    need: 'to find and reach buyers showing intent',
    roles: ['Founders doing founder-led sales', 'SDR / BDR leads', 'Growth marketers'],
    pains: ['find leads', 'cold email reply rate', 'clay alternative', 'buyer intent signals', 'linkedin outreach'],
    competitors: ['Clay', 'Apollo', 'PumpGTM', 'Instantly', 'Lemlist'],
  },
  {
    id: 'auth',
    terms: ['authentication', 'auth', 'sso', 'login', 'user management', 'passwordless'],
    need: 'drop-in authentication',
    roles: ['Full-stack engineers', 'SaaS founders'],
    pains: ['auth0 pricing', 'add sso', 'enterprise sso', 'auth alternative'],
    competitors: ['Auth0', 'Clerk', 'WorkOS', 'Stytch'],
  },
  {
    id: 'billing',
    terms: ['payments', 'billing', 'subscriptions', 'invoicing', 'usage-based', 'metering', 'checkout'],
    need: 'simpler billing and payments',
    roles: ['SaaS founders', 'Finance / RevOps leads'],
    pains: ['usage based billing', 'stripe billing pain', 'subscription churn', 'invoicing'],
    competitors: ['Stripe', 'Paddle', 'Lemon Squeezy', 'Orb'],
  },
  {
    id: 'devtools-ci',
    terms: ['ci', 'ci/cd', 'build', 'deploy', 'deployments', 'preview environments', 'test runner', 'flaky tests'],
    need: 'faster builds and deploys',
    roles: ['DevOps / platform engineers', 'Engineering managers'],
    pains: ['slow ci', 'flaky tests', 'github actions cost', 'preview environments'],
    competitors: ['GitHub Actions', 'CircleCI', 'Vercel', 'Render'],
  },
];

export interface IcpResult {
  productName: string;
  icp: string;
  roles: string[];
  painKeywords: string[];
  keywords: string[];
  competitors: string[];
  categories: string[];
  /** Terms that drove the category choice, for "why". */
  evidence: string[];
  source: 'page' | 'description' | 'domain-only';
  url?: string;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countTerm(hay: string, term: string): number {
  return hay.match(new RegExp(`(?<![a-z0-9])${escapeRe(term)}(?![a-z0-9])`, 'g'))?.length ?? 0;
}

/** Strips scripts/styles/tags; keeps title, meta description and visible text. */
export function extractPageText(html: string): { title?: string; description?: string; text: string } {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim();
  const description =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)?.[1] ??
    html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i)?.[1];
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 20_000);
  return { title, description: description?.trim(), text };
}

function nameFromHost(host: string): string {
  const root = host.split('.').slice(0, -1).join('.') || host;
  const base = root.split('.').pop() ?? root;
  return base.charAt(0).toUpperCase() + base.slice(1);
}

function nameFromTitle(title: string): string {
  return title.split(/\s+[|\-–—:]\s+/)[0].trim().slice(0, 60);
}

/** Competitors the page names itself: "alternative to X", "X alternative", "vs X", "instead of X". */
export function explicitCompetitors(text: string): string[] {
  const out = new Set<string>();
  // A dot is only allowed between alphanumerics ("Fly.io"), so "Clay. Faster" stops at "Clay".
  const word = `[A-Z][A-Za-z0-9]*(?:\\.[A-Za-z0-9]+)*`;
  const name = `(${word}(?:\\s${word})?)`;
  for (const re of [
    new RegExp(`(?:alternative to|instead of|compared to|versus|vs\\.?)\\s+${name}`, 'g'),
    new RegExp(`${name}\\s+alternative`, 'g'),
  ]) {
    for (const m of text.matchAll(re)) out.add(m[1].replace(/[.]+$/, ''));
  }
  return [...out];
}

/** Pure inference from text. Exported for tests. */
export function inferIcpFromText(
  text: string,
  meta: { productName?: string; host?: string; source: IcpResult['source']; url?: string }
): IcpResult {
  const hay = `${text} ${meta.host ?? ''}`.toLowerCase();
  const scored = ICP_CATALOG.map((c) => {
    const hits = c.terms.map((t) => [t, countTerm(hay, t)] as const).filter(([, n]) => n > 0);
    return { c, score: hits.reduce((a, [, n]) => a + n, 0), hits: hits.map(([t]) => t) };
  })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  const top = scored[0];
  const picked = top ? scored.filter((x) => x === top || x.score >= top.score * 0.6).slice(0, 2) : [];
  const productName = meta.productName || (meta.host ? nameFromHost(meta.host) : text.split(/\s+/).slice(0, 3).join(' '));
  const self = productName.toLowerCase();
  const hostRoot = meta.host ? nameFromHost(meta.host).toLowerCase() : '';
  const notSelf = (c: string) => c.toLowerCase() !== self && c.toLowerCase() !== hostRoot && !self.includes(c.toLowerCase());

  const named = explicitCompetitors(text).filter(notSelf);
  const catalogMentioned = ICP_CATALOG.flatMap((c) => c.competitors).filter((c) => countTerm(hay, c.toLowerCase()) > 0);
  const competitors = [...new Set([...named, ...catalogMentioned, ...picked.flatMap((p) => p.c.competitors)])].filter(notSelf).slice(0, 6);

  if (picked.length === 0) {
    const kw = [meta.host ?? productName, `${productName} alternative`, ...competitors.map((c) => `${c} alternative`)].slice(0, 5);
    return {
      productName,
      icp: `Founders and engineering leads evaluating tools like ${productName}`,
      roles: ['Founders', 'Engineering leads'],
      painKeywords: competitors.map((c) => `${c} alternative`).slice(0, 4),
      keywords: kw,
      competitors,
      categories: [],
      evidence: ['no catalog category matched; generic ICP'],
      source: meta.source,
      url: meta.url,
    };
  }

  const roles = [...new Set(picked.flatMap((p) => p.c.roles))].slice(0, 4);
  const pains = [...new Set(picked.flatMap((p) => p.c.pains))].slice(0, 6);
  const keywords = [...new Set([...pains.slice(0, 4), ...competitors.slice(0, 2).map((c) => `${c} alternative`)])].slice(0, 6);
  return {
    productName,
    icp: `${roles.join('; ')} who need ${picked.map((p) => p.c.need).join(' and ')}`,
    roles,
    painKeywords: pains,
    keywords,
    competitors,
    categories: picked.map((p) => p.c.id),
    evidence: picked.map((p) => `${p.c.id}: ${p.hits.join(', ')} (score ${p.score})`),
    source: meta.source,
    url: meta.url,
  };
}

/** URL/domain -> fetch the page ($0) and infer; anything else is treated as a product description. */
export async function inferIcp(input: string): Promise<IcpResult> {
  const t = input.trim();
  if (!looksLikeDomain(t)) {
    return inferIcpFromText(t, { source: 'description' });
  }
  const url = /^https?:\/\//i.test(t) ? t : `https://${t}`;
  const host = new URL(url).hostname.replace(/^www\./, '');
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 steroidgtm' }, signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const page = extractPageText(await res.text());
      const text = [page.title, page.description, page.text].filter(Boolean).join(' ');
      if (text.trim().length > 0) {
        return inferIcpFromText(text, {
          productName: page.title ? nameFromTitle(page.title) : undefined,
          host,
          source: 'page',
          url,
        });
      }
    }
  } catch {
    /* offline or blocked: fall through */
  }
  return inferIcpFromText(host.replace(/[.-]/g, ' '), { host, source: 'domain-only', url });
}

/** Writes the inferred ICP into config + state (keywords, competitors, roles, pains). */
export function applyIcp(state: PipelineState, r: IcpResult): void {
  state.config.productName = r.productName;
  state.config.icp = r.icp;
  state.config.icpRoles = r.roles;
  state.config.painKeywords = r.painKeywords;
  if (r.keywords.length) state.config.keywords = r.keywords;
  if (r.competitors.length) state.config.competitors = r.competitors;
  saveConfig(state.config);
  saveState(state);
}

export function formatIcp(r: IcpResult, applied: boolean): string {
  return [
    `Auto-ICP for ${r.productName} (from ${r.source}${r.url ? `: ${r.url}` : ''})`,
    `ICP: ${r.icp}`,
    `Roles: ${r.roles.join(', ')}`,
    `Pain keywords: ${r.painKeywords.join(', ') || 'none'}`,
    `Scan keywords: ${r.keywords.join(', ')}`,
    `Competitors: ${r.competitors.join(', ') || 'none found'}`,
    `Why: ${r.evidence.join(' | ')}`,
    applied ? `Saved to config + state. Reply "scan" to find buyers.` : `Not saved (preview).`,
  ].join('\n');
}
