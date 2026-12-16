/**
 * Contact enrichment for a judged lead: who the author is, and how to reach them (X, LinkedIn, work email,
 * website, or a reply on the post itself).
 *
 * Waterfall, cheapest first; paid steps only inside max_usd (default 0):
 *   1. Identity, $0: resolveIdentity (identity.ts) reads the author's own public profile (GitHub, HN, Reddit) and
 *      the links they published. X authors: Monid's free X profile (bio, website).
 *   2. LinkedIn: a link the person published; else, when a real name is known, Monid free LinkedIn search, then
 *      Apify exact-name search ($0.008 per result, at most 3). A hit is accepted only if the name matches (and the
 *      company, when known); otherwise it is dropped rather than guessed.
 *   3. Work email: Monid free people/enrich, then Hunter by name + company ($0.0245, charged only when found),
 *      then anyapi from the LinkedIn URL ($0.012 per request), then outbound.dev ($0.02, only when found).
 *
 * Never used for outreach: emails from GitHub profiles or commits (GitHub's Acceptable Use Policies forbid
 * using GitHub data for unsolicited email). A GitHub author can always be answered on the issue itself.
 */
import { HOUR, cacheGet, cacheSet, cached, quotaBlock, recordUsage, QUOTA } from './apiCache';
import { companyCompatible, isRealName, linksFromText, namesMatch, resolveIdentity, type IdentityCard } from './identity';
import { createDefaultRegistry } from './providers';
import { monidRun, monidRunRaw } from './tools';
import type { PipelineState, SignalLead } from './types';

const DAY = 24 * HOUR;
/** Measured on Monid 2026-12-15 (listed prices can differ from what upstream routes charge). */
const PRICES = { linkedinPerResult: 0.008, linkedinMaxResults: 3, hunterEmail: 0.0245, apolloMatch: 0.026, anyapiEmail: 0.012 /* billed per call */, outboundEmail: 0.02 };

export type LinkedInMatch = 'self-linked' | 'name-matched' | 'none';

export interface ContactCard {
  name?: string;
  company?: string;
  /** Employees at their company (Apollo): buying power, a CTO at 600 people beats a freelancer. */
  companySize?: number;
  title?: string;
  confidence: 'high' | 'medium' | 'low';
  reasons: string[];
  x?: { url: string; handle: string; bio?: string; followers?: number };
  linkedin?: { url: string; match: LinkedInMatch; headline?: string };
  email?: { address: string; verified: boolean; via: string };
  website?: string;
  github?: string;
  /** Where to reply publicly (the post itself). Always present. */
  replyOn: string;
  /** Best channel to try first. */
  best: 'email' | 'linkedin' | 'x' | 'reply';
  steps: Array<{ step: string; result: string; costUsd: number }>;
  costUsd: number;
  enrichedAt: string;
}

const s = (v: unknown): string => (typeof v === 'string' ? v : '');
const n = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const o = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arrOf = (out: unknown): Record<string, unknown>[] => {
  if (Array.isArray(out)) return out.map(o);
  if (!out || typeof out !== 'object') return [];
  const r = out as Record<string, unknown>;
  for (const k of ['profiles', 'items', 'results', 'data', 'people', 'posts']) if (Array.isArray(r[k])) return (r[k] as unknown[]).map(o);
  return [];
};

/** t.co and similar shorteners: follow one redirect to see where the link really goes. Free. */
async function unshorten(url: string): Promise<string> {
  if (!/^https?:\/\/(t\.co|bit\.ly|lnkd\.in|buff\.ly)\//i.test(url)) return url;
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(6000) });
    return res.headers.get('location') || url;
  } catch {
    return url;
  }
}

function splitName(name: string): { first: string; last: string } {
  const parts = name.replace(/[^\p{L}\s'-]/gu, ' ').trim().split(/\s+/);
  return { first: parts[0] ?? '', last: parts.length > 1 ? parts[parts.length - 1] : '' };
}

function domainOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const h = new URL(url.startsWith('http') ? url : `https://${url}`).hostname.replace(/^www\./, '');
    if (/(github|gitlab|linkedin|twitter|x|medium|substack|youtube|notion|bsky|mastodon|linktr)\.(com|io|so|ee|app|social)$/.test(h) || /\.github\.io$/.test(h)) return undefined;
    return h;
  } catch {
    return undefined;
  }
}

interface Budget {
  left: number;
  spent: number;
}

function canSpend(b: Budget, usd: number): boolean {
  return b.left + 1e-9 >= usd;
}

function spend(b: Budget, usd: number): void {
  b.left -= usd;
  b.spent += usd;
}

/** A free Monid sft people call: cached, counted against the 30/day quota, errors reported not thrown. */
async function freePeople(endpoint: string, body: Record<string, unknown>): Promise<{ out: Record<string, unknown> | null; error?: string }> {
  const key = `enrich:sft:${endpoint}:${JSON.stringify(body).toLowerCase()}`;
  // Circuit breaker: during a Monid outage each call takes ~30 s to fail; skip the endpoint for 30 min instead.
  const outageKey = `outage:sft:${endpoint}`;
  if (cacheGet<boolean>(outageKey)) return { out: null, error: 'Monid free endpoint is down (outage); retrying in under 30 min' };
  try {
    const { value } = await cached(key, 7 * DAY, async () => {
      const bucket = `people:${endpoint}`;
      const block = quotaBlock(bucket, QUOTA.people);
      if (block) throw new Error(block);
      recordUsage(bucket);
      return monidRun('sft', endpoint, { body });
    });
    return { out: value };
  } catch (err) {
    if (/\b50[234]\b|timeout|aborted/i.test(String(err))) {
      cacheSet(outageKey, true, HOUR / 2);
      return { out: null, error: 'Monid free endpoint is down (outage)' };
    }
    return { out: null, error: String(err).slice(0, 120) };
  }
}

/** A paid Monid call: cached 30 days so the same lookup is never paid for twice. */
async function paid(
  provider: string,
  endpoint: string,
  body: Record<string, unknown>,
  where: 'body' | 'queryParams' = 'body'
): Promise<{ out: Record<string, unknown> | null; list: Record<string, unknown>[]; hit: boolean; error?: string }> {
  // Apify returns a list; early cache entries stored it as {} (bug), so Apify uses a new key. Other providers keep
  // theirs, so a refresh never pays again for a result we already have.
  const key = `${provider === 'apify' ? 'enrich2' : 'enrich'}:${provider}:${endpoint}:${JSON.stringify(body).toLowerCase()}`;
  try {
    const { value, hit } = await cached(key, 30 * DAY, () => monidRunRaw(provider, endpoint, { [where]: body }));
    return { out: Array.isArray(value) ? null : o(value), list: arrOf(value), hit };
  } catch (err) {
    return { out: null, list: [], hit: false, error: String(err).slice(0, 120) };
  }
}

function emailFrom(out: Record<string, unknown> | null): { address: string; verified: boolean } | null {
  if (!out) return null;
  const d = o(out.data);
  const cands = [out.email, out.workEmail, out.work_email, d.email, Array.isArray(out.emails) ? o(out.emails[0]).email ?? out.emails[0] : undefined];
  const address = cands.map(s).find((e) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(e));
  if (!address) return null;
  const status = [out.status, out.verification, o(out.verification).status, o(d.verification).status, d.status].map(s).find(Boolean)?.toLowerCase() ?? '';
  const score = typeof d.score === 'number' ? d.score : typeof out.score === 'number' ? out.score : 0;
  return { address, verified: out.verified === true || d.verified === true || status === 'valid' || status === 'deliverable' || score >= 90 };
}

function personOf(p: Record<string, unknown>): { name: string; headline: string; company: string; url: string } {
  const name = s(p.fullName) || s(p.full_name) || s(p.name) || `${s(p.firstName)} ${s(p.lastName)}`.trim();
  const pos = Array.isArray(p.currentPosition) ? o(p.currentPosition[0]) : o(p.currentPosition);
  const company = s(p.company) || s(p.currentCompany) || s(pos.companyName) || s(o(p.current_company).name) || s(o(Array.isArray(p.experience) ? p.experience[0] : null).companyName);
  return {
    name,
    headline: s(p.headline) || s(p.title) || s(p.occupation),
    company,
    url: s(p.linkedinUrl) || s(p.profileUrl) || s(p.linkedInUrl) || s(p.linkedin_url) || s(p.url) || (s(p.publicIdentifier) ? `https://www.linkedin.com/in/${s(p.publicIdentifier)}` : ''),
  };
}

/** Picks the search hit that is this person: same name, and compatible company when we know it. */
export function pickLinkedInMatch(
  hits: Array<{ name: string; headline: string; company: string; url: string }>,
  name: string,
  company?: string
): { name: string; headline: string; company: string; url: string } | null {
  for (const h of hits) {
    if (!/linkedin\.com\/in\//i.test(h.url)) continue;
    if (!namesMatch(name, h.name) && !namesMatch(h.name, name)) continue;
    if (company && !companyCompatible(company, `${h.company} ${h.headline}`)) continue;
    return h;
  }
  return null;
}

export async function enrichLead(lead: SignalLead, opts: { maxUsd?: number; state?: PipelineState } = {}): Promise<ContactCard> {
  const budget: Budget = { left: Math.max(0, opts.maxUsd ?? 0), spent: 0 };
  const steps: ContactCard['steps'] = [];
  const step = (name: string, result: string, costUsd = 0) => steps.push({ step: name, result, costUsd });

  // 1. Identity from the author's own profiles ($0).
  let card: IdentityCard | null = null;
  try {
    card = await resolveIdentity({ handle: lead.author, source: lead.source as never, url: lead.url }, { registry: opts.state ? createDefaultRegistry(opts.state.config) : undefined });
    step('identity', `${card.confidence}: ${card.name ?? 'no real name'}${card.company ? ` at ${card.company}` : ''}`);
  } catch (err) {
    step('identity', `failed: ${String(err).slice(0, 100)}`);
  }
  let name = card?.name && isRealName(card.name, lead.author) ? card.name : undefined;
  let company = card?.company?.replace(/^@/, '').trim() || undefined;
  const links = { ...(card?.links ?? {}) } as Record<string, string | undefined>;

  // X profile: the lead's own handle (X leads) or a handle the person published elsewhere.
  const xHandle = (lead.source as string) === 'x' ? lead.author.replace(/^@/, '') : links.x?.match(/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})/i)?.[1];
  let x: ContactCard['x'];
  if (xHandle) {
    // Errors are not cached (cached() only stores successful results), so a Monid hiccup is retried next time.
    const { value: prof } = await cached(`enrich:xprofile:${xHandle.toLowerCase()}`, 7 * DAY, () => monidRun('sft', '/free/x/profile', { body: { handle: xHandle } })).catch(() => ({ value: null }));
    const p = o(prof);
    x = { url: `https://x.com/${xHandle}`, handle: xHandle, bio: s(p.bio) || undefined, followers: n(p.followers) };
    step('x profile', p.bio ? `found (${n(p.followers) ?? '?'} followers)` : 'no profile data');
    if (!name && isRealName(s(p.displayName), xHandle)) name = s(p.displayName);
    for (const raw of [s(p.website), s(p.url).includes('x.com') ? '' : s(p.url), ...(s(p.bio).match(/https?:\/\/\S+/g) ?? [])].filter(Boolean)) {
      const url = await unshorten(raw);
      for (const l of linksFromText(url)) if (!links[l.field]) links[l.field] = l.url;
      if (!links.website && domainOf(url) && !/x\.com|twitter\.com/.test(url)) links.website = url;
    }
  }

  // 2. LinkedIn.
  let linkedin: ContactCard['linkedin'];
  if (links.linkedin && /linkedin\.com\/in\//i.test(links.linkedin)) {
    linkedin = { url: links.linkedin, match: 'self-linked' };
    step('linkedin', 'published by the person');
  } else if (name && card?.confidence !== 'low') {
    const free = await freePeople('/free/linkedin/search', { keywords: name, ...(company ? { company } : {}), limit: 5 });
    const hit = pickLinkedInMatch(arrOf(free.out).map(personOf), name, company);
    step('linkedin (free search)', hit ? `matched ${hit.url}` : free.error ?? 'no name match');
    if (hit) linkedin = { url: hit.url, match: 'name-matched', headline: hit.headline || undefined };
    if (hit?.company && !company) company = hit.company;
  } else {
    step('linkedin', name ? 'skipped: identity confidence is low' : 'skipped: no real name');
  }

  // 3. Work email (never from GitHub).
  let email: ContactCard['email'];
  const domain = domainOf(links.website);
  if (linkedin) {
    const f = await freePeople('/free/people/enrich', { url: linkedin.url });
    const fe = emailFrom(f.out);
    if (fe) email = { ...fe, via: 'Monid free' };
    step('email (Monid free)', fe ? fe.address : f.error ?? 'not found');
  }
  const hunterTried = new Set<string>();
  const tryHunter = async () => {
    if (email || !name || !(company || domain)) return;
    const q = { full_name: name, ...(company ? { company } : { domain: domain! }) };
    const qKey = JSON.stringify(q).toLowerCase();
    if (hunterTried.has(qKey)) return;
    hunterTried.add(qKey);
    if (canSpend(budget, PRICES.hunterEmail)) {
      const r = await paid('hunterio', '/email-finder', q, 'queryParams');
      const e = emailFrom(r.out);
      const cost = e && !r.hit ? PRICES.hunterEmail : 0; // charged only when found
      spend(budget, cost);
      if (e) email = { ...e, via: 'Hunter' };
      const hd = o(r.out?.data);
      const hli = s(hd.linkedin_url);
      if (!linkedin && hli && /linkedin\.com\/in\//i.test(hli) && namesMatch(name, `${s(hd.first_name)} ${s(hd.last_name)}`)) {
        linkedin = { url: hli, match: 'name-matched', headline: s(hd.position) || undefined };
        step('linkedin (from Hunter)', hli);
      }
      if (!x && s(hd.twitter)) x = { url: `https://x.com/${s(hd.twitter).replace(/^@/, '')}`, handle: s(hd.twitter).replace(/^@/, '') };
      step('email (Hunter, $0.0245 if found)', e ? e.address : r.error?.includes('429') ? 'rate-limited' : r.error ?? 'not found', cost);
    } else step('email (Hunter)', 'skipped: needs $0.025 of budget');
  };

  // Apollo people match ($0.026; a no-match is free). Gives email, LinkedIn, title and company size in one call.
  let companySize: number | undefined;
  let title: string | undefined;
  const apolloTried = new Set<string>();
  let apolloMatched = false; // one match per person: never pay Apollo twice for the same person
  const tryApollo = async () => {
    if (email || apolloMatched || !name || !(linkedin || company || domain)) return;
    const q: Record<string, unknown> = linkedin ? { linkedin_url: linkedin.url, name } : { name, ...(company ? { organization_name: company } : {}), ...(domain ? { domain } : {}) };
    const qKey = JSON.stringify(q).toLowerCase();
    if (apolloTried.has(qKey)) return;
    apolloTried.add(qKey);
    if (!canSpend(budget, PRICES.apolloMatch)) {
      step('email (Apollo)', 'skipped: needs $0.026 of budget');
      return;
    }
    const r = await paid('apollo', '/people/match', q, 'queryParams');
    const pr = o(r.out?.person);
    const matched = Boolean(pr.id || pr.name) && (linkedin ? true : namesMatch(name, s(pr.name) || `${s(pr.first_name)} ${s(pr.last_name)}`));
    const cost = matched && !r.hit ? PRICES.apolloMatch : 0; // Apollo bills a match, not a miss
    spend(budget, cost);
    if (!matched) {
      step('email (Apollo, $0.026 if matched)', r.error ?? 'no match', cost);
      return;
    }
    apolloMatched = true;
    const org = o(pr.organization);
    const addr = s(pr.email);
    if (addr && !/email_not_unlocked|domain\.com$/i.test(addr)) email = { address: addr, verified: s(pr.email_status) === 'verified', via: 'Apollo' };
    const pli = s(pr.linkedin_url);
    if (!linkedin && /linkedin\.com\/in\//i.test(pli)) linkedin = { url: pli, match: 'name-matched', headline: s(pr.headline) || s(pr.title) || undefined };
    if (!company && s(org.name)) company = s(org.name);
    const n = Number(org.estimated_num_employees);
    if (Number.isFinite(n) && n > 0) companySize = n;
    title = s(pr.title) || undefined;
    if (!x && s(pr.twitter_url)) {
      const h = s(pr.twitter_url).replace(/\/+$/, '').split('/').pop()!;
      x = { url: `https://x.com/${h}`, handle: h };
    }
    step('email (Apollo, $0.026 if matched)', `${email?.via === 'Apollo' ? email.address : 'matched, no email'}${companySize ? ` · ${companySize} employees` : ''}`, cost);
  };

  // Paid LinkedIn search, only when nothing cheaper found it. Exact first+last name; accepted only on a match.
  const searchLinkedInPaid = async () => {
    if (linkedin || !name || card?.confidence === 'low') return;
    const { first, last } = splitName(name);
    if (!last) return;
    const maxLi = PRICES.linkedinPerResult * PRICES.linkedinMaxResults;
    if (!canSpend(budget, maxLi)) {
      step('linkedin (Apify)', `skipped: needs $${maxLi.toFixed(3)} of budget`);
      return;
    }
    const r = await paid('apify', '/harvestapi/linkedin-profile-search-by-name', { profileScraperMode: 'Short', firstName: first, lastName: last, strictSearch: true, maxItems: PRICES.linkedinMaxResults });
    const hits = r.list.map(personOf);
    const cost = r.hit || r.error ? 0 : Number((Math.min(hits.length, PRICES.linkedinMaxResults) * PRICES.linkedinPerResult).toFixed(4));
    spend(budget, cost);
    const hit = pickLinkedInMatch(hits, name, company);
    step('linkedin (Apify name search, $0.008/result)', hit ? `matched ${hit.url}` : r.error ?? `${hits.length} same-name profiles, none matched${company ? ` ${company}` : ''}`, cost);
    if (hit) {
      linkedin = { url: hit.url, match: 'name-matched', headline: hit.headline || undefined };
      if (!company && hit.company) company = hit.company;
    }
  };

  // Cheapest first: Hunter bills only a found email; Apollo bills a match; Apify bills every result.
  await tryHunter();
  await tryApollo();
  await searchLinkedInPaid();
  await tryHunter(); // a company learned from LinkedIn gives Hunter a second chance
  await tryApollo();
  if (!email && linkedin) {
    if (canSpend(budget, PRICES.anyapiEmail)) {
      const r = await paid('anyapi', '/linkedin.email', { profileUrl: linkedin.url, max_cost_usd: PRICES.anyapiEmail });
      const e = emailFrom(r.out);
      const cost = r.hit || r.error ? 0 : PRICES.anyapiEmail; // billed even on not_found (measured 2026-12-16, despite its message)
      spend(budget, cost);
      if (e) email = { ...e, via: 'anyapi' };
      step('email (anyapi from LinkedIn, $0.012 per call)', e ? e.address : r.error ?? 'not found', cost);
    } else step('email (anyapi)', 'skipped: needs $0.012 of budget');
  }
  if (!email && name && (linkedin || company) && canSpend(budget, PRICES.outboundEmail)) {
    const body = linkedin ? { linkedinUrl: linkedin.url } : { fullName: name, companyName: company!, ...(domain ? { companyDomain: domain } : {}) };
    const r = await paid('outbound.dev', '/people/enrich/email', body);
    const e = emailFrom(r.out);
    const cost = e && !r.hit ? PRICES.outboundEmail : 0;
    spend(budget, cost);
    if (e) email = { ...e, via: 'outbound.dev' };
    step('email (outbound.dev, $0.02 if found)', e ? e.address : r.error?.includes('429') ? 'rate-limited by the provider' : r.error ?? 'not found', cost);
  }
  if (!email && !name) step('email', 'skipped: no real name (a handle is not enough to find an email)');

  const confidence = card?.confidence ?? 'low';
  const best: ContactCard['best'] = email?.verified ? 'email' : linkedin ? 'linkedin' : x ? 'x' : email ? 'email' : 'reply';
  return {
    name,
    company,
    companySize,
    title,
    confidence,
    reasons: card?.reasons ?? [],
    x,
    linkedin,
    email,
    website: links.website,
    github: links.github,
    replyOn: lead.url,
    best,
    steps,
    costUsd: Number(budget.spent.toFixed(4)),
    enrichedAt: new Date().toISOString(),
  };
}

/** Stores the card on the lead (lead.contact keeps the 3 fields other code reads). */
export function applyContact(lead: SignalLead, c: ContactCard): void {
  (lead as SignalLead & { contactCard?: ContactCard }).contactCard = c;
  lead.contact = {
    ...lead.contact,
    ...(c.email ? { email: c.email.address } : {}),
    ...(c.linkedin ? { linkedin: c.linkedin.url } : {}),
    ...(c.x ? { x: c.x.url } : {}),
  };
  if (lead.status === 'new') lead.status = 'enriched';
}

export function formatContact(lead: SignalLead, c: ContactCard): string {
  const lines = [`#${lead.index} ${lead.author} (${lead.source}): ${c.name ?? 'name unknown'}${c.company ? `, ${c.company}` : ''} [identity ${c.confidence}]`];
  if (c.email) lines.push(`  email: ${c.email.address} (${c.email.verified ? 'verified' : 'unverified'}, via ${c.email.via})`);
  if (c.linkedin) lines.push(`  linkedin: ${c.linkedin.url} (${c.linkedin.match})`);
  if (c.x) lines.push(`  x: ${c.x.url}${c.x.followers !== undefined ? ` (${c.x.followers} followers)` : ''}`);
  if (c.website) lines.push(`  website: ${c.website}`);
  lines.push(`  reply on post: ${c.replyOn}`, `  best channel: ${c.best} · cost $${c.costUsd}`);
  for (const s of c.steps) lines.push(`  - ${s.step}: ${s.result}${s.costUsd ? ` ($${s.costUsd})` : ''}`);
  return lines.join('\n');
}

/**
 * Enriches the best judged leads that have no contact card yet (or one older than 7 days), highest score first,
 * sharing one spending cap across all of them.
 */
export async function enrichTopLeads(
  state: PipelineState,
  opts: { limit?: number; minScore?: number; maxUsd?: number; indexes?: number[] } = {}
): Promise<Array<{ index: number; card: ContactCard }>> {
  const weekAgo = Date.now() - 7 * DAY;
  type L = SignalLead & { contactCard?: ContactCard; verdict?: string };
  const pool = (state.leads as L[])
    .filter((l) => l.status !== 'skipped' && (l.verdict === 'buyer' || l.verdict === 'evaluator'))
    .filter((l) => (opts.indexes?.length ? opts.indexes.includes(l.index) : (l.intentScore ?? 0) >= (opts.minScore ?? 6)))
    .filter((l) => opts.indexes?.length || !l.contactCard || Date.parse(l.contactCard.enrichedAt) < weekAgo)
    .sort((a, b) => (b.intentScore ?? 0) - (a.intentScore ?? 0))
    .slice(0, Math.min(25, opts.limit ?? 10));
  let left = Math.max(0, opts.maxUsd ?? 0);
  const out: Array<{ index: number; card: ContactCard }> = [];
  for (const l of pool) {
    const card = await enrichLead(l, { maxUsd: left, state });
    left = Math.max(0, left - card.costUsd);
    out.push({ index: l.index, card });
  }
  return out;
}
