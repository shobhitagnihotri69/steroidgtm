// Clay-style enrichment waterfall on Monid: cheapest provider first, fall back only on a miss,
// stop at the first hit, and report source + cost. Inputs are mapped from each endpoint's
// /v1/inspect schema (not hard-coded), and no provider is called if its list price exceeds the
// remaining budget.
import { monidPost, pickText } from './monid';
import type { MonidTraceStep } from './types';

export interface WaterfallOpts {
  maxUsd?: number;
}

export interface WaterfallResult {
  reply: string;
  traces: MonidTraceStep[];
  costUsd: number;
  data: Record<string, unknown> | null;
}

interface Provider {
  provider: string;
  endpoint: string;
  /** Fallback list price (USD) if /inspect does not report one. */
  listUsd: number;
  /** Extra inputs, applied only where the inspected schema has a matching property. */
  extra?: Record<string, unknown>;
}

const COMPANY_PROVIDERS: Provider[] = [
  { provider: 'datalegion', endpoint: '/company/enrich/base', listUsd: 0.01 },
  { provider: 'apollo', endpoint: '/organizations/enrich', listUsd: 0.026 },
  // akta bills per section; "location" is one of the cheapest ($0.025) so it matches the budget tier.
  { provider: 'akta', endpoint: '/v1/company/enrichment', listUsd: 0.025, extra: { sections: ['location'] } },
];

const EMAIL_PROVIDERS: Provider[] = [
  { provider: 'anyapi', endpoint: '/email_finding.quickenrich', listUsd: 0.0072, extra: { route: 'quickenrich' } },
  { provider: 'outbound.dev', endpoint: '/people/enrich/email', listUsd: 0.02 },
];
const VERIFY_PROVIDER: Provider = { provider: 'reversecontact', endpoint: '/v2/contact/email/verify', listUsd: 0.005 };

const DEFAULT_MAX_USD = 0.1;

type Json = Record<string, unknown>;
type Slot = 'body' | 'queryParams' | 'pathParams';

interface Inspected {
  schemas: Partial<Record<Slot, Json>>;
  priceUsd: number | null;
}

interface RunResult {
  status?: string;
  output?: unknown;
  price?: { amount?: { value?: number } };
  billing?: { reportedCost?: unknown } & Json;
}

function getKey(): string | null {
  const key = process.env.MONID_API_KEY?.trim();
  return !key || key === 'monid_live_...' ? null : key;
}

const fmt = (n: number) => `$${Number(n.toFixed(4))}`;
const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '');

// ---------- schema-driven input mapping ----------

/** Candidate property lists for a schema: top-level, or each anyOf/oneOf branch. */
function branches(schema: Json): Json[] {
  const alts = (schema.anyOf ?? schema.oneOf) as Json[] | undefined;
  if (!Array.isArray(alts)) return [schema];
  // Merge shared top-level props/required into each branch.
  return alts.map((b) => ({
    ...b,
    properties: { ...((schema.properties as Json) ?? {}), ...((b.properties as Json) ?? {}) },
    required: [...((schema.required as string[]) ?? []), ...((b.required as string[]) ?? [])],
  }));
}

export interface Facts {
  domain?: string;
  fullName?: string;
  firstName?: string;
  lastName?: string;
  companyName?: string;
  email?: string;
}

/** Map known facts onto a schema's property names. Returns null if required keys cannot be filled. */
export function mapInput(schema: Json, facts: Facts, extra: Json = {}): Json | null {
  let best: Json | null = null;
  for (const br of branches(schema)) {
    const props = Object.keys((br.properties as Json) ?? {});
    const required = (br.required as string[]) ?? [];
    const out: Json = {};
    const keyOf = (re: RegExp) => props.filter((p) => re.test(norm(p)));
    const hasDomainKey = keyOf(/^(domain|companydomain|emaildomain)$/).length > 0;

    for (const p of props) {
      const n = norm(p);
      if (facts.domain && /^(domain|companydomain)$/.test(n)) out[p] = facts.domain;
      else if (facts.domain && !hasDomainKey && /^(website|company|url|companyurl|companywebsite)$/.test(n)) out[p] = `https://${facts.domain}`;
      else if (facts.email && n === 'email') out[p] = facts.email;
      else if (facts.companyName && /^(companyname|employer|organization)$/.test(n)) out[p] = facts.companyName;
      else if (facts.firstName && /^firstname$/.test(n)) out[p] = facts.firstName;
      else if (facts.lastName && /^lastname$/.test(n)) out[p] = facts.lastName;
      else if (facts.fullName && /^(fullname|personname)$/.test(n)) out[p] = facts.fullName;
      else if (n in normKeys(extra)) out[p] = normKeys(extra)[n];
    }
    // Prefer fullName over first/last when the branch offers it (avoid redundant fields).
    if (out[props.find((p) => norm(p) === 'fullname') ?? ''] !== undefined) {
      for (const p of props) if (/^(firstname|lastname)$/.test(norm(p)) && !required.includes(p)) delete out[p];
    }
    // When the schema has a plain `name` and no domain key at all, fall back to the company name.
    if (!hasDomainKey && props.includes('name') && facts.companyName) out.name = facts.companyName;
    if (required.every((r) => out[r] !== undefined)) {
      if (!best || Object.keys(out).length > Object.keys(best).length) best = out;
    }
  }
  return best && Object.keys(best).length > 0 ? best : null;
}

function normKeys(o: Json): Json {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [norm(k), v]));
}

async function inspect(p: Provider, apiKey: string): Promise<Inspected> {
  const spec = await monidPost<{
    input?: Partial<Record<Slot, Json>>;
    price?: { amount?: { value?: number } };
  }>('/inspect', { provider: p.provider, endpoint: p.endpoint }, apiKey);
  const price = spec.price?.amount?.value;
  return { schemas: spec.input ?? {}, priceUsd: typeof price === 'number' ? price : null };
}

/** Billed cost of a settled run in USD. reportedCost is MICRO_DOLLAR (1e-6 USD) when unit-tagged. */
export function runCostUsd(run: RunResult, hit: boolean, listUsd: number): number {
  const rc = run.billing?.reportedCost;
  const unitOf = (u: unknown) => String(u ?? '').toUpperCase();
  if (rc && typeof rc === 'object') {
    const o = rc as Json;
    const v = o.value ?? o.amount;
    if (typeof v === 'number') return unitOf(o.unit) === 'MICRO_DOLLAR' ? v / 1e6 : unitOf(o.unit) === 'USD' ? v : v / 1e6;
  }
  if (typeof rc === 'number') {
    const unit = unitOf((run.billing as Json | undefined)?.unit ?? (run.billing as Json | undefined)?.costUnit);
    return unit === 'USD' ? rc : rc / 1e6;
  }
  const price = run.price?.amount?.value;
  if (hit) return typeof price === 'number' ? price : listUsd;
  return 0;
}

// ---------- tolerant field extraction ----------

/** Breadth-first search (depth<=4) for the first non-empty value under any of the given key names. */
export function findField(root: unknown, names: string[], pred: (v: unknown) => boolean = isTextish): unknown {
  const want = new Set(names.map(norm));
  const queue: Array<{ v: unknown; d: number }> = [{ v: root, d: 0 }];
  while (queue.length) {
    const { v, d } = queue.shift()!;
    if (Array.isArray(v)) {
      if (d < 4) for (const x of v.slice(0, 5)) queue.push({ v: x, d: d + 1 });
    } else if (v && typeof v === 'object') {
      const entries = Object.entries(v as Json);
      for (const [k, val] of entries) if (want.has(norm(k)) && pred(val)) return val;
      if (d < 4) for (const [, val] of entries) if (val && typeof val === 'object') queue.push({ v: val, d: d + 1 });
    }
  }
  return undefined;
}

const isTextish = (v: unknown) =>
  isPlain(v) || (!!v && typeof v === 'object' && !Array.isArray(v) && typeof (v as Json).cleaned === 'string');
const isPlain = (v: unknown) => (typeof v === 'string' && v.trim() !== '') || (typeof v === 'number' && Number.isFinite(v));
const asText = (v: unknown): string | undefined => {
  if (v == null) return undefined;
  if (typeof v === 'string') return v.trim() || undefined;
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) return v.map((x) => asText(x)).filter(Boolean).slice(0, 4).join(', ') || undefined;
  const o = v as Json;
  for (const k of ['cleaned', 'value', 'display']) if (typeof o[k] === 'string' && (o[k] as string).trim()) return (o[k] as string).trim();
  return pickText(v) || undefined;
};
const titleCase = (s: string) => (s === s.toLowerCase() ? s.replace(/\b[a-z]/g, (c) => c.toUpperCase()) : s);

function placeOf(loc: unknown): string | undefined {
  if (!loc || typeof loc !== 'object') return asText(loc);
  const o = loc as Json;
  const parts = [o.city ?? o.locality, o.state ?? o.region, o.country ?? o.countryName].map((x) => asText(x)).filter(Boolean) as string[];
  return parts.length ? titleCase(parts.join(', ')) : undefined;
}

interface CompanyFacts {
  name?: string;
  domain?: string;
  industry?: string;
  employees?: string;
  location?: string;
  founded?: string;
  linkedin?: string;
  funding?: string;
  tech?: string;
}

const titleCaseOpt = (s?: string) => (s ? titleCase(s) : s);

function extractCompany(output: unknown, domain: string): CompanyFacts {
  const f = (names: string[], pred?: (v: unknown) => boolean) => asText(findField(output, names, pred));
  const anyVal = (v: unknown) => v != null && v !== '' && !(Array.isArray(v) && v.length === 0);
  const locs = findField(output, ['locations'], (v) => Array.isArray(v) && v.length > 0);
  const primaryLoc = Array.isArray(locs) ? ((locs as Json[]).find((l) => l?.primary === true) ?? locs[0]) : undefined;
  let location: string | undefined = primaryLoc ? placeOf(primaryLoc) : undefined;
  if (!location) location = f(['headquarters', 'hq', 'location', 'formattedAddress', 'address'], (v) => isPlain(v) || (!!v && typeof v === 'object' && !Array.isArray(v)));
  if (!location) {
    const city = f(['city', 'locality']);
    const region = f(['state', 'region']);
    const country = f(['country', 'countryName']);
    location = [city, region, country].filter(Boolean).join(', ') || undefined;
  }
  return {
    name: titleCaseOpt(f(['name', 'companyName', 'legalName'])),
    domain,
    industry: titleCaseOpt(f(['industry', 'primaryIndustry', 'industries', 'industryName'])),
    employees: f(['estimatedNumEmployees', 'employeeCount', 'employees', 'numEmployees', 'companySize', 'size', 'headcount', 'headcountBand'], anyVal),
    location,
    founded: f(['foundedYear', 'founded', 'yearFounded', 'founding_year']),
    linkedin: f(['linkedinUrl', 'linkedin_url', 'linkedin', 'companyLinkedinUrl']),
    funding: f(['totalFunding', 'totalFundingPrinted', 'latestFundingStage', 'fundingStage', 'funding']),
    tech: f(['technologies', 'techStack', 'technologyNames', 'currentTechnologies'], (v) => Array.isArray(v) && v.length > 0),
  };
}

const companyHit = (c: CompanyFacts) => !!(c.name || c.industry || c.employees || c.location || c.founded || c.linkedin);

// ---------- core runner ----------

interface Attempt {
  hit: boolean;
  skipped?: 'budget' | 'noinput';
  error?: string;
  costUsd: number;
  output?: unknown;
}

function trace(p: Provider, step: MonidTraceStep['step'], costUsd: number, summary: string, channel: string): MonidTraceStep {
  return { step, channel, provider: p.provider, endpoint: p.endpoint, costUsd, summary, timestamp: new Date().toISOString() };
}

/** inspect -> budget check -> run. Never throws; failures become misses with cost 0. */
async function attempt(
  p: Provider,
  facts: Facts,
  remaining: number,
  apiKey: string,
  channel: string,
  isHit: (output: unknown) => boolean,
  traces: MonidTraceStep[]
): Promise<Attempt> {
  let spec: Inspected;
  try {
    spec = await inspect(p, apiKey);
    traces.push(trace(p, 'inspect', 0, `Inspected ${p.provider}:${p.endpoint}`, channel));
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    traces.push(trace(p, 'inspect', 0, `Inspect failed for ${p.provider}: ${error}`, channel));
    return { hit: false, error, costUsd: 0 };
  }
  const list = spec.priceUsd ?? p.listUsd;
  if (list > remaining + 1e-9) {
    traces.push(trace(p, 'run', 0, `Skipped ${p.provider}: list price ${fmt(list)} exceeds remaining budget ${fmt(Math.max(remaining, 0))}`, channel));
    return { hit: false, skipped: 'budget', costUsd: 0 };
  }
  const input: Partial<Record<Slot, Json>> = {};
  let mapped = false;
  for (const slot of ['body', 'queryParams', 'pathParams'] as Slot[]) {
    const schema = spec.schemas[slot];
    if (!schema) continue;
    const m = mapInput(schema, facts, p.extra);
    if (m) {
      input[slot] = m;
      mapped = true;
    }
  }
  if (!mapped) {
    traces.push(trace(p, 'run', 0, `Skipped ${p.provider}: could not map inputs from its schema`, channel));
    return { hit: false, skipped: 'noinput', costUsd: 0 };
  }
  try {
    const run = await monidPost<RunResult>('/run', { provider: p.provider, endpoint: p.endpoint, input }, apiKey);
    const hit = isHit(run.output);
    const cost = runCostUsd(run, hit, list);
    traces.push(trace(p, 'run', cost, `${p.provider}:${p.endpoint} ${hit ? 'hit' : 'miss'} (${fmt(cost)})`, channel));
    return { hit, costUsd: cost, output: run.output };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    // Provider no-match errors (404) are free; treat all run errors as a miss billed at $0.
    traces.push(trace(p, 'run', 0, `${p.provider}:${p.endpoint} miss/error: ${error.slice(0, 120)} ($0)`, channel));
    return { hit: false, error, costUsd: 0 };
  }
}

const label = (p: Provider, a: Attempt) =>
  `${p.provider}(${a.hit ? 'hit' : a.skipped === 'budget' ? 'skipped: budget' : a.skipped ? 'skipped' : a.error && !/HTTP 404/.test(a.error) ? 'miss: error' : 'miss'})`;

function demoReply(what: string, plan: Provider[]): string {
  const steps = plan.map((p) => `${p.provider} ${p.endpoint} (${fmt(p.listUsd)})`).join(' -> ');
  return `DEMO (MONID_API_KEY not set, no providers were called, no data fabricated)\nWould ${what} via waterfall: ${steps}.\nSource: none · cost $0`;
}

// ---------- enrichCompany ----------

export function cleanDomain(input: string): string {
  return input.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
}

export async function enrichCompany(domainInput: string, opts: WaterfallOpts = {}): Promise<WaterfallResult> {
  const domain = cleanDomain(domainInput);
  const apiKey = getKey();
  if (!apiKey) {
    return {
      reply: demoReply(`enrich company "${domain}"`, COMPANY_PROVIDERS),
      traces: [],
      costUsd: 0,
      data: null,
    };
  }
  const maxUsd = opts.maxUsd ?? DEFAULT_MAX_USD;
  const traces: MonidTraceStep[] = [];
  const tried: string[] = [];
  let spent = 0;
  let found: { p: Provider; c: CompanyFacts } | null = null;

  for (const p of COMPANY_PROVIDERS) {
    let parsed: CompanyFacts | null = null;
    const a = await attempt(p, { domain }, maxUsd - spent, apiKey, 'enrichment', (out) => {
      parsed = extractCompany(out, domain);
      return companyHit(parsed);
    }, traces);
    spent += a.costUsd;
    tried.push(label(p, a));
    if (a.hit && parsed) {
      found = { p, c: parsed };
      break;
    }
  }

  if (!found) {
    return {
      reply: `No company data found for ${domain}.\nSource: none · cost ${fmt(spent)} · tried: ${tried.join(' → ')}`,
      traces,
      costUsd: spent,
      data: null,
    };
  }
  const c = found.c;
  const lines = [
    `${c.name ?? domain} (${domain})`,
    c.industry && `Industry: ${c.industry}`,
    c.employees && `Employees: ${c.employees}`,
    c.location && `Location: ${c.location}`,
    c.founded && `Founded: ${c.founded}`,
    c.linkedin && `LinkedIn: ${c.linkedin}`,
    c.funding && `Funding: ${c.funding}`,
    c.tech && `Tech: ${c.tech}`,
    `Source: ${found.p.provider} · cost ${fmt(spent)} · tried: ${tried.join(' → ')}`,
  ].filter(Boolean);
  const data: Json = { ...c, source: found.p.provider, costUsd: spent };
  return { reply: lines.join('\n'), traces, costUsd: spent, data };
}

// ---------- findEmail ----------

const EMAIL_RE = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

export function extractEmail(output: unknown): string | undefined {
  const direct = findField(output, ['email', 'primaryEmail', 'workEmail', 'address'], (v) => typeof v === 'string' && EMAIL_RE.test(v));
  if (typeof direct === 'string') return direct.match(EMAIL_RE)![0].toLowerCase();
  // outbound.dev: `found` / `emails` may hold the address in a nested object or array.
  const m = JSON.stringify(output ?? '').match(EMAIL_RE);
  return m ? m[0].toLowerCase() : undefined;
}

const VERDICTS = new Set(['valid', 'risky', 'invalid', 'unknown']);

/** reversecontact nests the verdict at output.data.result.status; the outer status is "succeeded". */
export function extractVerdict(output: unknown): string | undefined {
  const v = findField(output, ['verdict', 'status'], (x) => typeof x === 'string' && VERDICTS.has(x.toLowerCase()));
  return typeof v === 'string' ? v.toLowerCase() : undefined;
}

export async function findEmail(fullName: string, domainInput: string, opts: WaterfallOpts = {}): Promise<WaterfallResult> {
  const domain = cleanDomain(domainInput);
  const name = fullName.trim().replace(/\s+/g, ' ');
  const parts = name.split(' ');
  const facts: Facts = {
    domain,
    fullName: name,
    firstName: parts[0],
    lastName: parts.length > 1 ? parts[parts.length - 1] : undefined,
    // Some endpoints require a company name; the domain label is the best we can derive without a lookup.
    companyName: domain.split('.')[0].replace(/^./, (ch) => ch.toUpperCase()),
  };
  const apiKey = getKey();
  if (!apiKey) {
    return {
      reply: demoReply(`find the email for "${name}" at ${domain} and verify it`, [...EMAIL_PROVIDERS, VERIFY_PROVIDER]),
      traces: [],
      costUsd: 0,
      data: null,
    };
  }
  const maxUsd = opts.maxUsd ?? DEFAULT_MAX_USD;
  const traces: MonidTraceStep[] = [];
  const tried: string[] = [];
  let spent = 0;
  let email: string | undefined;
  let source: Provider | undefined;

  for (const p of EMAIL_PROVIDERS) {
    const a = await attempt(p, facts, maxUsd - spent, apiKey, 'enrichment', (out) => !!extractEmail(out), traces);
    spent += a.costUsd;
    tried.push(label(p, a));
    if (a.hit) {
      email = extractEmail(a.output);
      source = p;
      break;
    }
  }

  if (!email || !source) {
    return {
      reply: `No email found for ${name} at ${domain}.\nSource: none · cost ${fmt(spent)} · tried: ${tried.join(' → ')}`,
      traces,
      costUsd: spent,
      data: null,
    };
  }

  let verdict = 'unverified';
  const v = await attempt(VERIFY_PROVIDER, { email }, maxUsd - spent, apiKey, 'enrichment', (out) => !!extractVerdict(out), traces);
  spent += v.costUsd;
  if (v.hit) verdict = extractVerdict(v.output) ?? 'unknown';
  else if (v.skipped === 'budget') verdict = 'unverified (budget)';
  else verdict = 'unverified (verification failed)';

  const reply = [
    `${name} @ ${domain}`,
    `Email: ${email}`,
    `Verdict: ${verdict}`,
    `Source: ${source.provider} · total cost ${fmt(spent)} · tried: ${tried.join(' → ')} · verify: ${VERIFY_PROVIDER.provider}`,
  ].join('\n');
  return { reply, traces, costUsd: spent, data: { name, domain, email, verdict, source: source.provider, costUsd: spent } };
}
