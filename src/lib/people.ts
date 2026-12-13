import { monidPost, normalizeItems, pickText } from './monid';
import type { MonidTraceStep } from './types';

export interface PersonResult {
  name: string;
  title?: string;
  company?: string;
  linkedinUrl?: string;
  domain?: string;
}

export interface SearchPeopleResult {
  reply: string;
  traces: MonidTraceStep[];
  costUsd: number;
  people: PersonResult[];
}

const APOLLO = { provider: 'apollo', endpoint: '/mixed_people/api_search' };
const HINT = 'Free search masks last names. Know the full name? Reply "email <full name> <domain>"';

interface Candidate {
  provider: string;
  endpoint: string;
}

interface InspectSpec {
  provider?: string;
  endpoint?: string;
  input?: { body?: unknown; queryParams?: unknown };
  price?: unknown;
  notes?: unknown;
}

type Props = Record<string, { type?: string }>;

function getKey(): string | null {
  const key = process.env.MONID_API_KEY?.trim();
  if (!key || key === 'monid_live_...') return null;
  return key;
}

/** Returns the per-call USD price, or null when it can't be determined. PER_RESULT is multiplied by `results`. */
export function priceFromSpec(price: unknown, results = 1): number | null {
  if (typeof price === 'number') return price;
  if (!price || typeof price !== 'object') return null;
  const p = price as { type?: string; amount?: unknown };
  let v: number | null = null;
  if (typeof p.amount === 'number') v = p.amount;
  else if (p.amount && typeof p.amount === 'object' && typeof (p.amount as { value?: unknown }).value === 'number') {
    v = (p.amount as { value: number }).value;
  }
  if (v === null) return null;
  return p.type === 'PER_RESULT' ? v * results : v;
}

/** True for "e2b.dev", "https://www.e2b.dev/about"; false for "AI infrastructure". */
export function looksLikeDomain(target: string): boolean {
  const t = target.trim();
  if (!t || /\s/.test(t)) return false;
  return /^(https?:\/\/)?(www\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(:\d+)?([/?#].*)?$/i.test(t);
}

export function cleanDomain(target: string): string {
  return target.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/[/?#:].*$/, '').toLowerCase();
}

function propsOf(schema: unknown): Props {
  const p = (schema as { properties?: Props } | null | undefined)?.properties;
  return p && typeof p === 'object' ? p : {};
}

/** Maps our values onto the endpoint's real field names (from /inspect). Returns the /run `input`. */
export function buildPeopleInput(
  spec: InspectSpec,
  v: { title: string; domain?: string; keywords?: string; limit: number }
): Record<string, unknown> | null {
  const where: 'body' | 'queryParams' | null = spec.input?.queryParams ? 'queryParams' : spec.input?.body ? 'body' : null;
  if (!where) return null;
  const props = propsOf(spec.input?.[where]);
  const out: Record<string, unknown> = {};
  const set = (key: string, val: unknown) => {
    out[key] = props[key]?.type === 'array' || key.endsWith('[]') ? (Array.isArray(val) ? val : [val]) : val;
  };
  let titleSet = false;
  let domainSet = false;
  let kwSet = false;
  let limitSet = false;
  for (const key of Object.keys(props)) {
    if (!titleSet && /^(person_)?titles?(\[\])?$|^job_?titles?(\[\])?$|^person_titles/i.test(key)) {
      set(key, v.title);
      titleSet = true;
    } else if (
      !domainSet &&
      v.domain &&
      /^(q_)?organization_?domains?(_list)?(\[\])?$|^(company_?)?domains?(\[\])?$/i.test(key)
    ) {
      set(key, v.domain);
      domainSet = true;
    } else if (!kwSet && v.keywords && /^(q_keywords|keywords?|query|q)$/i.test(key)) {
      set(key, v.keywords);
      kwSet = true;
    } else if (!limitSet && /^(per_page|limit|page_size|max_results|count|num_results)$/i.test(key)) {
      out[key] = v.limit;
      limitSet = true;
    }
  }
  if (!titleSet) {
    // No title field: fall back to keywords carrying the title text.
    const kw = Object.keys(props).find((k) => /^(q_keywords|keywords?|query|q)$/i.test(k));
    if (!kw) return null;
    out[kw] = [v.title, v.keywords].filter(Boolean).join(' ');
  }
  if (v.domain && !domainSet) {
    // No domain filter available: use the domain as a keyword rather than silently ignoring it.
    const kw = Object.keys(props).find((k) => /^(q_keywords|keywords?|query|q)$/i.test(k));
    if (!kw) return null;
    out[kw] = [out[kw], v.domain].filter(Boolean).join(' ');
  }
  return { [where]: out };
}

function extractPeopleRaw(output: unknown): Array<Record<string, unknown>> {
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const o = output as Record<string, unknown>;
    const inner = 'output' in o && ('runId' in o || 'status' in o) ? o.output : o;
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      const io = inner as Record<string, unknown>;
      for (const k of ['people', 'contacts', 'persons', 'profiles', 'results', 'data', 'items']) {
        if (Array.isArray(io[k])) return (io[k] as unknown[]).filter((x): x is Record<string, unknown> => !!x && typeof x === 'object');
      }
    }
  }
  return normalizeItems(output).filter((x) => x && typeof x === 'object' && Object.keys(x).length > 0);
}

function str(val: unknown): string | undefined {
  const s = pickText(val, '');
  return s || undefined;
}

export function mapPerson(raw: Record<string, unknown>, domain?: string): PersonResult | null {
  const org = raw.organization ?? raw.company ?? raw.employer;
  const full = str(raw.name ?? raw.full_name ?? raw.fullName);
  const first = str(raw.first_name ?? raw.firstName);
  // Apollo free search returns only `last_name_obfuscated` (e.g. "Ro***n"); report it as-is.
  const last = str(raw.last_name ?? raw.lastName ?? raw.last_name_obfuscated);
  const name = full ?? [first, last].filter(Boolean).join(' ');
  if (!name) return null;
  const orgName =
    typeof org === 'object' && org
      ? str((org as Record<string, unknown>).name)
      : str(org) ?? str(raw.organization_name ?? raw.company_name ?? raw.companyName);
  const linkedin = str(raw.linkedin_url ?? raw.linkedinUrl ?? raw.linkedin ?? raw.profileUrl);
  const p: PersonResult = { name };
  const title = str(raw.title ?? raw.headline ?? raw.job_title ?? raw.jobTitle);
  if (title) p.title = title;
  if (orgName) p.company = orgName;
  if (linkedin) p.linkedinUrl = linkedin;
  if (domain) p.domain = domain;
  return p;
}

function trace(
  step: MonidTraceStep['step'],
  summary: string,
  costUsd: number,
  c?: Partial<Candidate>
): MonidTraceStep {
  return {
    step,
    channel: 'apollo-people',
    provider: c?.provider,
    endpoint: c?.endpoint,
    costUsd,
    summary,
    timestamp: new Date().toISOString(),
  };
}

function formatReply(
  titleQuery: string,
  target: string,
  people: PersonResult[],
  via: string,
  costUsd: number,
  note?: string
): string {
  if (people.length === 0) {
    return [`No people found for "${titleQuery}" at ${target} (via ${via}).`, 'Try a broader title or a different company/industry.'].join('\n');
  }
  const lines = people.map((p, i) => {
    const head = `${i + 1}. ${p.name}${p.title ? `, ${p.title}` : ''}${p.company ? ` @ ${p.company}` : ''}`;
    return p.linkedinUrl ? `${head}\n   ${p.linkedinUrl}` : head;
  });
  const masked = people.some((p) => /\*/.test(p.name));
  const noLi = people.every((p) => !p.linkedinUrl);
  const caveats: string[] = [];
  if (masked) caveats.push('last names are masked by the free search');
  if (noLi) caveats.push('no LinkedIn URL returned');
  return [
    `Top ${people.length} for "${titleQuery}" at ${target} (${via}, $${costUsd.toFixed(2)}):`,
    ...lines,
    ...(caveats.length ? [`Note: ${caveats.join('; ')}.`] : []),
    ...(note ? [note] : []),
    HINT,
  ].join('\n');
}

export async function searchPeople(
  titleQuery: string,
  target: string,
  opts: { limit?: number; maxUsd?: number } = {}
): Promise<SearchPeopleResult> {
  const limit = Math.max(1, Math.min(opts.limit ?? 5, 25));
  const maxUsd = opts.maxUsd ?? 0.03;
  const title = titleQuery.trim();
  const tgt = target.trim();
  const apiKey = getKey();

  if (!apiKey) {
    return {
      reply: `DEMO: no MONID_API_KEY set, so no people search was run. Set MONID_API_KEY to find "${title}" at ${tgt}.\n${HINT}`,
      traces: [trace('run', `[Demo] Skipped people search for "${title}" at ${tgt} (no MONID_API_KEY)`, 0)],
      costUsd: 0,
      people: [],
    };
  }

  const isDomain = looksLikeDomain(tgt);
  const domain = isDomain ? cleanDomain(tgt) : undefined;
  const values = { title, domain, keywords: isDomain ? undefined : tgt, limit };
  const traces: MonidTraceStep[] = [];

  const tryInspect = async (c: Candidate): Promise<{ spec: InspectSpec; price: number | null } | null> => {
    try {
      const spec = await monidPost<InspectSpec>('/inspect', { provider: c.provider, endpoint: c.endpoint }, apiKey);
      const price = priceFromSpec(spec.price, limit);
      traces.push(
        trace('inspect', `Inspected ${c.provider}:${c.endpoint} (price ${price === null ? 'unknown' : `$${price}`})`, 0, c)
      );
      return { spec, price };
    } catch (err) {
      traces.push(trace('inspect', `Inspect ${c.provider}:${c.endpoint} failed: ${errMsg(err)}`, 0, c));
      return null;
    }
  };

  let chosen: Candidate = APOLLO;
  let inspected = await tryInspect(chosen);
  let input = inspected ? buildPeopleInput(inspected.spec, values) : null;

  if (!inspected || !input) {
    // Fallback: discover the cheapest people-search endpoint.
    try {
      const disc = await monidPost<{ results?: Array<Record<string, unknown>>; tools?: Array<Record<string, unknown>> }>(
        '/discover',
        { query: 'people search by job title and company' },
        apiKey
      );
      const items = (disc.results ?? disc.tools ?? []).filter(
        (i) => typeof i.provider === 'string' && typeof i.endpoint === 'string' && !(i.provider === APOLLO.provider && i.endpoint === APOLLO.endpoint)
      );
      const priced = items
        .map((i) => ({ c: { provider: i.provider as string, endpoint: i.endpoint as string }, p: priceFromSpec(i.price ?? i.cost, limit) }))
        .filter((x): x is { c: Candidate; p: number } => x.p !== null)
        .sort((a, b) => a.p - b.p);
      traces.push(trace('discover', `Discovered ${items.length} alternative people-search endpoint(s)`, 0));
      for (const { c } of priced.slice(0, 3)) {
        const ins = await tryInspect(c);
        const inp = ins ? buildPeopleInput(ins.spec, values) : null;
        if (ins && inp) {
          chosen = c;
          inspected = ins;
          input = inp;
          break;
        }
      }
    } catch (err) {
      traces.push(trace('discover', `Discover failed: ${errMsg(err)}`, 0));
    }
  }

  if (!inspected || !input) {
    return {
      reply: `Couldn't find a usable people-search endpoint on Monid right now. Try again later.\n${HINT}`,
      traces,
      costUsd: 0,
      people: [],
    };
  }

  const price = inspected.price;
  if (price === null || price > maxUsd) {
    traces.push(trace('run', `Skipped ${chosen.provider}:${chosen.endpoint}: price ${price === null ? 'unknown' : `$${price}`} exceeds cap $${maxUsd}`, 0, chosen));
    return {
      reply: `People search skipped: ${chosen.provider}:${chosen.endpoint} costs ${price === null ? 'an unknown amount' : `$${price}`} (cap $${maxUsd}).`,
      traces,
      costUsd: 0,
      people: [],
    };
  }

  let runRes: unknown;
  try {
    runRes = await monidPost<unknown>('/run', { provider: chosen.provider, endpoint: chosen.endpoint, input }, apiKey);
  } catch (err) {
    traces.push(trace('run', `Run failed: ${errMsg(err)}`, 0, chosen));
    return { reply: `People search failed: ${errMsg(err)}`, traces, costUsd: 0, people: [] };
  }

  const people = extractPeopleRaw(runRes)
    .map((r) => mapPerson(r, domain))
    .filter((p): p is PersonResult => p !== null)
    .slice(0, limit);
  const costUsd = price;
  const via = `${chosen.provider}${chosen.provider === APOLLO.provider ? '' : ` ${chosen.endpoint}`} via Monid`;
  traces.push(trace('run', `Found ${people.length} people for "${title}" at ${tgt} via ${chosen.provider}:${chosen.endpoint}`, costUsd, chosen));

  return { reply: formatReply(title, tgt, people, via, costUsd), traces, costUsd, people };
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
