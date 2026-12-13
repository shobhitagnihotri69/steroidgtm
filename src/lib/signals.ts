import { monidPost, normalizeItems, pickText } from './monid';
import type { MonidTraceStep } from './types';

/**
 * Company buying signals (Clay-style): tech stack + recent funding + open jobs for one domain,
 * with a 1-10 intent score where every point is tied to evidence a provider actually returned.
 */

export interface SignalsOptions {
  maxUsd?: number;
  /** Technologies that indicate a competitor's product; a match is a buying signal. */
  competitorTech?: string[];
  /** Injectable clock for tests. */
  now?: Date;
}

export interface SignalsResult {
  reply: string;
  traces: MonidTraceStep[];
  costUsd: number;
  score: number;
}

interface Candidate {
  provider: string;
  endpoint: string;
  listUsd: number; // list price from discover; used only if /inspect gives none
}

const TECH: Candidate = { provider: 'dataforseo', endpoint: '/domain/domain-technologies', listUsd: 0.012 };
const WEB_SEARCH: Candidate = { provider: 'context.dev', endpoint: '/web/search', listUsd: 0.002 };
const JOBS_BOARD: Candidate = { provider: 'wellfound', endpoint: '/get_company_jobs', listUsd: 0.02 };

const GTM_ROLE = /\b(sales|account executive|\bae\b|sdr|bdr|business development|devrel|developer (relations|advocate|advocacy|marketing)|developer experience|solutions? (engineer|architect)|growth|marketing|gtm|go[- ]to[- ]market|customer success|partnerships?|revenue)\b/i;

export function normalizeDomain(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split(/[/?#]/)[0]
    .replace(/:\d+$/, '');
}

function companyLabel(domain: string): string {
  const parts = domain.split('.');
  const label = parts.length > 1 ? parts[parts.length - 2] : parts[0];
  return label;
}

function usdFromPrice(price: unknown): number | null {
  if (typeof price === 'number') return price;
  const p = price as { amount?: unknown; flatFee?: unknown } | null | undefined;
  if (!p || typeof p !== 'object') return null;
  const a = p.amount;
  if (typeof a === 'number') return a;
  if (a && typeof a === 'object' && typeof (a as { value?: unknown }).value === 'number') return (a as { value: number }).value;
  return null;
}

function billedUsd(run: unknown, fallback: number): number {
  const r = run as { billing?: { reportedCost?: { value?: unknown; unit?: unknown } }; price?: unknown } | null;
  const rc = r?.billing?.reportedCost;
  if (rc && typeof rc.value === 'number') return rc.unit === 'MICRO_DOLLAR' ? rc.value / 1_000_000 : rc.value;
  return usdFromPrice(r?.price) ?? fallback;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Parses the first explicit date ("July 28, 2025", "Jul 2025", "2025-07-28") in text; null if none. */
export function parseDate(text: string): Date | null {
  const iso = text.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (iso) return new Date(Date.UTC(+iso[1], +iso[2] - 1, +iso[3]));
  const m = text.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(?:(\d{1,2})(?:st|nd|rd|th)?,?\s+)?(20\d{2})\b/i);
  if (m) return new Date(Date.UTC(+m[3], MONTHS.indexOf(m[1].toLowerCase()), m[2] ? +m[2] : 1));
  return null;
}

interface Reason {
  points: number;
  text: string;
  source: string;
}

function flattenTech(tree: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(tree)) {
    for (const v of tree) typeof v === 'string' ? out.add(v) : flattenTech(v, out);
  } else if (tree && typeof tree === 'object') {
    for (const v of Object.values(tree as Record<string, unknown>)) flattenTech(v, out);
  }
  return out;
}

interface SearchHit {
  url: string;
  title: string;
  description: string;
}

function searchHits(run: unknown): SearchHit[] {
  const out = (run as { output?: unknown } | null)?.output as { results?: unknown } | undefined;
  const list = Array.isArray(out?.results) ? (out!.results as Array<Record<string, unknown>>) : normalizeItems(out);
  return list
    .filter((r) => typeof r?.url === 'string')
    .map((r) => ({ url: String(r.url), title: pickText(r.title), description: pickText(r.description) }));
}

export async function companySignals(domainInput: string, opts: SignalsOptions = {}): Promise<SignalsResult> {
  const traces: MonidTraceStep[] = [];
  const domain = normalizeDomain(domainInput || '');
  const apiKey = process.env.MONID_API_KEY?.trim();

  if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
    return { reply: `signals: "${domainInput}" is not a valid domain. Usage: signals <domain>, e.g. signals e2b.dev`, traces, costUsd: 0, score: 0 };
  }
  if (!apiKey || apiKey === 'monid_live_...') {
    return {
      reply: `DEMO: MONID_API_KEY is not set, so no live lookups were made for ${domain}. Set it to get tech stack, funding and hiring signals. No data shown, cost $0.`,
      traces,
      costUsd: 0,
      score: 0,
    };
  }

  const maxUsd = opts.maxUsd ?? 0.08;
  const now = opts.now ?? new Date();
  const name = companyLabel(domain);
  let spent = 0;
  const notes: string[] = [];
  const reasons: Reason[] = [];
  const step = (s: Omit<MonidTraceStep, 'channel' | 'timestamp'>) =>
    traces.push({ channel: 'company-signals', timestamp: new Date().toISOString(), ...s });

  /** Inspect (free) for price, then run if budget allows. Returns the run or null (reason pushed to notes). */
  async function call(label: string, c: Candidate, input: Record<string, unknown>): Promise<unknown | null> {
    let price = c.listUsd;
    try {
      const spec = await monidPost<{ price?: unknown }>('/inspect', { provider: c.provider, endpoint: c.endpoint }, apiKey!);
      price = usdFromPrice(spec.price) ?? c.listUsd;
      step({ step: 'inspect', provider: c.provider, endpoint: c.endpoint, costUsd: 0, summary: `${label}: list price $${price}` });
    } catch (e) {
      step({ step: 'inspect', provider: c.provider, endpoint: c.endpoint, costUsd: 0, summary: `${label}: inspect failed, using list price $${price}` });
    }
    if (spent + price > maxUsd + 1e-9) {
      notes.push(`${label}: skipped, $${price.toFixed(3)} would exceed the $${maxUsd.toFixed(2)} budget`);
      step({ step: 'run', provider: c.provider, endpoint: c.endpoint, costUsd: 0, summary: `${label}: skipped (budget)` });
      return null;
    }
    try {
      const run = await monidPost<unknown>('/run', { provider: c.provider, endpoint: c.endpoint, input }, apiKey!);
      const cost = billedUsd(run, price);
      spent += cost;
      step({ step: 'run', provider: c.provider, endpoint: c.endpoint, costUsd: cost, summary: `${label}: ok` });
      return run;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      notes.push(`${label}: failed (${msg.slice(0, 120)})`);
      step({ step: 'run', provider: c.provider, endpoint: c.endpoint, costUsd: 0, summary: `${label}: failed` });
      return null;
    }
  }

  // ---- Funding (web search; Crunchbase profile only exposes presence flags, no amounts/dates) ----
  const lines: string[] = [];
  const fundRun = await call('Funding', WEB_SEARCH, {
    body: { query: `${name} ${domain} funding round raised`, numResults: 6, descriptionMaxCharacters: 300 },
  });
  if (fundRun) {
    const nameRe = new RegExp(`\\b${name.replace(/[^a-z0-9]/g, '')}\\b|${domain.replace(/\./g, '\\.')}`, 'i');
    const matches = searchHits(fundRun).filter((h) => {
      const t = `${h.title} ${h.description}`;
      return nameRe.test(t) && /\b(raise[sd]?|raising|funding|series [a-f]|seed)\b/i.test(t);
    });
    // prefer a result that states a date so recency is judged on evidence
    const hit = matches.find((h) => parseDate(`${h.title}. ${h.description}`)) ?? matches[0];
    if (hit) {
      const text = `${hit.title}. ${hit.description}`;
      const round = text.match(/\b(pre-seed|seed|series [a-f])\b/i)?.[0];
      const amount = text.match(/\$\s?\d+(?:\.\d+)?\s?(?:[MBK]\b|million|billion)/i)?.[0];
      const date = parseDate(text);
      const desc = [round, amount].filter(Boolean).join(' ') || 'funding mention';
      lines.push(`Funding: ${desc}${date ? ` (${date.toISOString().slice(0, 7)})` : ' (date not stated)'} - ${hit.url}`);
      const ageDays = date ? (now.getTime() - date.getTime()) / 86_400_000 : null;
      if (ageDays !== null && ageDays <= 365) reasons.push({ points: 3, text: `raised within 12 months (${desc})`, source: hit.url });
      else if (ageDays !== null) reasons.push({ points: 1, text: `has raised funding, but over 12 months ago (${desc})`, source: hit.url });
      else reasons.push({ points: 1, text: `funding mentioned, date unknown (${desc})`, source: hit.url });
    } else {
      lines.push('Funding: no funding announcement found in web results');
    }
  } else lines.push('Funding: not checked');

  // ---- Jobs: web search first (cheap), job-board endpoint only if it found no role evidence ----
  let roleCount: number | null = null;
  let jobTitles: string[] = [];
  let jobSource = '';
  const jobsRun = await call('Jobs', WEB_SEARCH, {
    body: { query: `${name} ${domain} careers open roles hiring`, numResults: 6, descriptionMaxCharacters: 300 },
  });
  if (jobsRun) {
    const hits = searchHits(jobsRun).filter((h) => new RegExp(`${name}|${domain.replace(/\./g, '\\.')}`, 'i').test(`${h.title} ${h.url}`));
    for (const h of hits) {
      const m = `${h.title} ${h.description}`.match(/\b(\d{1,3})\s+(?:open\s+)?(?:roles|jobs|positions|openings)\b/i);
      if (m && roleCount === null) {
        roleCount = +m[1];
        jobSource = h.url;
      }
      const open = h.description.match(/Open now:\s*(.+)/i);
      if (open) jobTitles.push(open[1].trim().slice(0, 80));
    }
    if (roleCount === null && hits.some((h) => /careers|jobs|ashbyhq|greenhouse|lever\.co/i.test(h.url))) {
      jobSource = hits.find((h) => /careers|jobs|ashbyhq|greenhouse|lever\.co/i.test(h.url))!.url;
    }
  }
  if (roleCount === null && !jobSource) {
    const board = await call('Jobs board', JOBS_BOARD, { queryParams: { company_slug: name } });
    if (board) {
      const items = normalizeItems((board as { output?: unknown }).output).filter((j) => j && typeof j === 'object');
      const titles = items.map((j) => pickText(j.title ?? j.job_title ?? j.name)).filter(Boolean);
      if (titles.length) {
        roleCount = titles.length;
        jobTitles = titles;
        jobSource = `wellfound.com/company/${name}`;
      }
    }
  }
  if (roleCount !== null || jobSource) {
    const titleInfo = jobTitles.slice(0, 3);
    lines.push(`Hiring: ${roleCount !== null ? `${roleCount} open roles` : 'careers page found, count not stated'}${titleInfo.length ? ` (e.g. ${titleInfo.join('; ')})` : ''} - ${jobSource}`);
    const gtm = jobTitles.filter((t) => GTM_ROLE.test(t));
    if (gtm.length) reasons.push({ points: 3, text: `hiring GTM roles (${gtm.slice(0, 3).join('; ')})`, source: jobSource });
    if (roleCount !== null && roleCount >= 10) reasons.push({ points: 2, text: `${roleCount} open roles, a fast-growing team`, source: jobSource });
    else if (roleCount !== null && roleCount >= 1) reasons.push({ points: 1, text: `${roleCount} open roles`, source: jobSource });
    else reasons.push({ points: 1, text: 'has an active careers page', source: jobSource });
  } else {
    lines.push('Hiring: no job postings found');
  }

  // ---- Tech stack ----
  const techRun = await call('Tech stack', TECH, { body: { target: domain } });
  if (techRun) {
    const items = normalizeItems((techRun as { output?: unknown }).output);
    const techs = [...flattenTech(items.map((i) => i.technologies))];
    if (techs.length) {
      lines.push(`Tech stack: ${techs.slice(0, 15).join(', ')} - dataforseo`);
      const comp = (opts.competitorTech ?? []).filter((c) => techs.some((t) => t.toLowerCase() === c.toLowerCase()));
      if (comp.length) reasons.push({ points: 2, text: `uses competitor tech (${comp.join(', ')})`, source: 'dataforseo /domain/domain-technologies' });
    } else {
      lines.push('Tech stack: nothing detected');
    }
  } else lines.push('Tech stack: not checked');

  const score = Math.max(1, Math.min(10, 1 + reasons.reduce((s, r) => s + r.points, 0)));
  const reasonLines = reasons.length
    ? reasons.map((r) => `  +${r.points} ${r.text} [${r.source}]`)
    : ['  no buying evidence found (base score 1)'];

  const reply = [
    `Buying signals for ${domain}`,
    ...lines,
    `Buying intent: ${score}/10`,
    ...reasonLines,
    ...(notes.length ? ['Notes:', ...notes.map((n) => `  ${n}`)] : []),
    `Cost: $${spent.toFixed(3)}`,
  ].join('\n');

  return { reply, traces, costUsd: Number(spent.toFixed(6)), score };
}
