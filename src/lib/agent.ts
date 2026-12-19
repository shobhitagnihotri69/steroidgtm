import fs from 'node:fs';
import { applyIcp, formatIcp, inferIcp } from './icp';
import { formatIdentityCard, parseHandle, resolveIdentity, type IdentityCard } from './identity';
import { createDefaultRegistry, formatProviders } from './providers';
import {
  approveItem,
  createSequence,
  enrollLeads,
  findLead,
  formatQueue,
  formatSequence,
  formatStats,
  markSent,
  parseSequenceSpec,
  recordOutcome,
  rejectItem,
  retryItem,
  sequenceStats,
  tick,
} from './sequences';
import { buildDemoSignals, runCompetitorWatch, runEnrichmentWaterfall, runGrowthTeardown, type LinkedInMatch } from './monid';
import { searchPeople } from './people';
import { researchCompany } from './research';
import { companySignals } from './signals';
import { enrichCompany, findEmail } from './waterfall';
import { findLeadByIndex, getOpenCrmPath, loadState, saveConfig, saveState } from './store';
import { filterSignals, summarizeDrops } from './intentFilter';
import type { FreeChannel, MonidTraceStep, PipelineState, RadarConfig, SignalLead } from './types';

function scoreSignal(
  raw: { source: string; author: string; title: string; snippet: string },
  config: RadarConfig
): { score: number; reason: string } {
  const hay = `${raw.title} ${raw.snippet}`.toLowerCase();
  let score = 2;
  const matched: string[] = [];

  for (const kw of config.keywords) {
    const k = kw.toLowerCase();
    if (hay.includes(k)) {
      score += 3;
      matched.push(kw);
      continue;
    }
    // partial credit: every word of the keyword appears (prefix match handles plurals)
    const words = k.split(/\s+/).filter((w) => w.length > 2); // ignore 'ai' etc. — too common to signal intent
    const hits = words.filter((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(hay));
    if (words.length > 1 && hits.length === words.length) {
      score += 2;
      matched.push(`~${kw}`);
    } else if (hits.length > 0) {
      score += 1;
    }
  }
  if (/^(ask hn|launch hn)/i.test(raw.title)) {
    score += 1;
    matched.push('hn-discussion');
  }
  for (const comp of config.competitors) {
    if (hay.includes(comp.toLowerCase())) {
      score += 2;
      matched.push(`competitor:${comp}`);
    }
  }
  for (const pain of config.painKeywords ?? []) {
    if (hay.includes(pain.toLowerCase())) {
      score += 2;
      matched.push(`pain:${pain}`);
    }
  }
  if (/(looking for|alternative|recommend|anyone using|ditch|replace|pricing|bill)/i.test(hay)) {
    score += 2;
    matched.push('buying-intent');
  }

  const clamped = Math.max(1, Math.min(10, score));
  const reason =
    matched.length > 0
      ? `Matched ${matched.join(', ')}`
      : `Topical ${raw.source} discussion relevant to ${config.productName}`;
  return { score: clamped, reason };
}

async function draftWithOptionalGemini(prompt: string): Promise<string | null> {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) return null;
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
        }),
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? null;
  } catch {
    return null;
  }
}

async function buildOutreachDrafts(
  raw: { source: string; author: string; title: string; snippet: string },
  config: RadarConfig
): Promise<{ draftReply: string; draftLinkedInDm: string }> {
  const who = raw.author.replace(/^[@u/]+/, '');
  const topic = config.keywords[0] ?? 'this workflow';
  const shortTitle = raw.title.replace(/\s*\(\d+★\)$/, '').slice(0, 70);
  const seenOn: Record<string, string> = {
    hackernews: `saw your HN post "${shortTitle}"`,
    github: `came across ${shortTitle} on GitHub`,
    reddit: `saw your Reddit post "${shortTitle}"`,
    youtube: `watched your video "${shortTitle}"`,
    tiktok: `saw your TikTok on ${topic}`,
  };
  const hook = seenOn[raw.source] ?? `saw your post "${shortTitle}"`;
  const fallbackReply = `Nice work — we're building in the same space (${topic}). Happy to compare notes or share what's worked for us.`;
  const fallbackDm = `Hey ${who}, ${hook}. I'm working on ${topic} too — how are you handling it today? Happy to swap notes.`;

  const aiText = await draftWithOptionalGemini(
    `Product: ${config.productName}\nICP: ${config.icp}\nSignal (${raw.source}) by ${raw.author}: ${raw.title}\n${raw.snippet}\n\nReturn exactly 2 lines:\nREPLY: <short helpful public reply under 35 words>\nDM: <short warm LinkedIn DM under 35 words>`
  );

  if (!aiText) return { draftReply: fallbackReply, draftLinkedInDm: fallbackDm };

  const replyMatch = aiText.match(/REPLY:\s*(.+)/i);
  const dmMatch = aiText.match(/DM:\s*(.+)/i);
  return {
    draftReply: replyMatch?.[1]?.trim() || fallbackReply,
    draftLinkedInDm: dmMatch?.[1]?.trim() || fallbackDm,
  };
}

const MATCH_LABEL: Record<LinkedInMatch, string> = {
  'self-linked': 'self-published link, verified',
  matched: 'name-verified match',
  unverified: 'no verified match',
  skipped: 'skipped: low identity confidence',
  demo: 'demo, not verified',
};

/** A lead counts as enriched only when we actually know who it is (or in demo mode). */
function isEnriched(match: LinkedInMatch): boolean {
  return match === 'self-linked' || match === 'matched' || match === 'demo';
}

/** Copies reachable addresses from a resolved identity onto the lead (never overwrites manual values). */
function fillContact(lead: SignalLead, identity: IdentityCard): void {
  if (identity.confidence === 'low') return;
  lead.contact ??= {};
  if (lead.linkedinProfile?.verified) lead.contact.linkedin ??= lead.linkedinProfile.profileUrl;
  if (identity.links.x) lead.contact.x ??= identity.links.x.replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, '@');
  if (identity.source === 'x') lead.contact.x ??= `@${identity.handle}`;
}

/**
 * ICP + sequence + outbox commands. Returns null when the text isn't one of them.
 * Every mutation is saved here.
 */
export async function handleGtmCommand(text: string, state: PipelineState, now = new Date()): Promise<string | null> {
  const lower = text.toLowerCase();

  if (lower === 'providers') {
    return formatProviders(createDefaultRegistry(state.config));
  }
  const prov = lower.match(/^providers\s+(enable|disable)\s+([a-z0-9-]+)$/);
  if (prov) {
    const registry = createDefaultRegistry(state.config);
    if (!registry.setEnabled(prov[2], prov[1] === 'enable')) {
      return `Unknown provider "${prov[2]}". Known: ${registry.list().map((p) => p.id).join(', ')}`;
    }
    state.config.disabledProviders = registry.disabledIds();
    saveConfig(state.config);
    saveState(state);
    return `${prov[1] === 'enable' ? 'Enabled' : 'Disabled'} ${prov[2]}.\n\n${formatProviders(registry)}`;
  }
  if (lower.startsWith('providers ')) return 'Usage: providers · providers enable <id> · providers disable <id>';

  const icpFrom = text.match(/^icp\s+from\s+([\s\S]+)$/i);
  if (icpFrom) {
    const r = await inferIcp(icpFrom[1]);
    applyIcp(state, r);
    return formatIcp(r, true);
  }

  if (lower === 'seq list') {
    const list = state.sequences ?? [];
    return list.length ? list.map(formatSequence).join('\n\n') : 'No sequences yet. Try "seq create Sandbox launch".';
  }

  const create = text.match(/^seq\s+create\s+([^:\n]+?)\s*(?::\s*([\s\S]+))?$/i);
  if (create) {
    try {
      const seq = createSequence(state, create[1], create[2] ? parseSequenceSpec(create[2]) : undefined, now);
      saveState(state);
      return `${formatSequence(seq)}\nEnroll leads: "seq enroll ${seq.id} 1,2,3".`;
    } catch (err) {
      return `Could not create sequence: ${(err as Error).message}`;
    }
  }

  const enroll = text.match(/^seq\s+enroll\s+(\S+)\s+([#\d,\s]+)$/i);
  if (enroll) {
    try {
      const refs = enroll[2].split(/[,\s]+/).filter(Boolean);
      const { enrolled, blocked } = enrollLeads(state, enroll[1], refs, now);
      const queued = tick(state, now);
      saveState(state);
      return [
        `Enrolled ${enrolled.length} lead(s) in ${enroll[1]}${enrolled.length ? ` (variants: ${enrolled.map((e) => `${state.leads.find((l) => l.id === e.leadId)?.index}:${Object.values(e.variants).join('')}`).join(', ')})` : ''}.`,
        ...blocked.map((b) => `Blocked #${b.lead}: ${b.reason}`),
        queued.length ? `${queued.length} message(s) queued. Reply "queue" to review.` : '',
      ].filter(Boolean).join('\n');
    } catch (err) {
      return (err as Error).message;
    }
  }

  const stats = text.match(/^seq\s+stats\s+(\S+)$/i);
  if (stats) {
    try {
      return formatStats(sequenceStats(state, stats[1]));
    } catch (err) {
      return (err as Error).message;
    }
  }
  if (lower === 'seq' || lower.startsWith('seq ')) {
    return 'Usage: seq create <name>[: spec] · seq list · seq enroll <seq> <#,#> · seq stats <seq>';
  }

  if (lower === 'queue') {
    const queued = tick(state, now);
    saveState(state);
    return `${queued.length ? `${queued.length} new message(s) became due.\n` : ''}${formatQueue(state)}`;
  }

  const q = lower.match(/^q\s+(approve|reject|sent|retry)\s+(m\d+)$/);
  if (q) {
    const [, action, id] = q;
    const res =
      action === 'approve' ? approveItem(state, id, now) : action === 'reject' ? rejectItem(state, id) : action === 'sent' ? markSent(state, id, now) : retryItem(state, id);
    if (!res.ok) {
      saveState(state); // retry may have refreshed the block reason
      return `Not done: ${res.error}`;
    }
    saveState(state);
    const m = res.item;
    if (action === 'approve') return `Approved ${id}. Send it yourself on ${m.channel} to ${m.to}, then reply "q sent ${id}".\n${m.subject ? `Subject: ${m.subject}\n` : ''}${m.body}`;
    if (action === 'sent') return `Marked ${id} sent. Next step is queued when it's due ("queue").`;
    if (action === 'retry') return `${id} is ready for approval: "q approve ${id}".`;
    return `Rejected ${id}; the sequence for that lead is stopped.`;
  }
  if (lower === 'q' || lower.startsWith('q ')) return 'Usage: q approve|reject|sent|retry <message id, e.g. m3>';

  const outcome = lower.match(/^(replied|reply|meeting)\s+#?(\d+)$/);
  if (outcome) {
    const kind = outcome[1] === 'meeting' ? 'meeting' : 'reply';
    const res = recordOutcome(state, Number(outcome[2]), kind, now);
    if (!res.ok) return `Not recorded: ${res.error}`;
    saveState(state);
    return `Recorded ${kind} for lead #${outcome[2]}; its sequence is stopped and the result is credited to the last message sent. "seq stats ${res.enrollment.sequenceId}" for A/B.`;
  }

  const contact = text.match(/^contact\s+#?(\d+)\s+(email|linkedin|x)\s+(\S+)$/i);
  if (contact) {
    const lead = findLead(state, Number(contact[1]));
    if (!lead) return `Lead #${contact[1]} not found.`;
    const field = contact[2].toLowerCase() as 'email' | 'linkedin' | 'x';
    const value = contact[3];
    if (field === 'email' && !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(value)) return `"${value}" doesn't look like an email address.`;
    lead.contact = { ...lead.contact, [field]: value };
    saveState(state);
    return `Saved ${field} for #${lead.index}: ${value}. Blocked messages can be retried with "q retry <id>".`;
  }
  if (lower === 'contact' || lower.startsWith('contact ')) return 'Usage: contact <#> email|linkedin|x <value>';

  return null;
}

export function formatLeadCard(lead: SignalLead): string {
  const li = lead.linkedinProfile
    ? `\n   LI: ${lead.linkedinProfile.name} (${lead.linkedinProfile.company})`
    : '';
  return `#${lead.index} [${lead.intentScore}/10 · ${lead.source.toUpperCase()} · ${lead.status}] ${lead.author}\n   ${lead.title}\n   ${lead.url}${li}${lead.draftLinkedInDm ? `\n   Draft DM: "${lead.draftLinkedInDm}"` : ''}`;
}

type RawLead = Omit<SignalLead, 'id' | 'index' | 'intentScore' | 'intentReason' | 'draftReply' | 'draftLinkedInDm' | 'status' | 'createdAt'>;
const LEAD_SOURCES = new Set<FreeChannel>(['reddit', 'youtube', 'tiktok', 'hackernews', 'github', 'jobs']);

/**
 * Runs every enabled $0 signal provider (registry order, disabled ones skipped), de-duplicates by URL.
 * Offline with no Monid key and zero results: labelled [sample] leads, same as before the registry.
 */
async function collectSignals(
  keywords: string[],
  config: RadarConfig
): Promise<{ mode: 'live' | 'demo'; rawLeads: RawLead[]; traces: MonidTraceStep[]; providerLine: string }> {
  const registry = createDefaultRegistry(config);
  const run = await registry.searchSignals(keywords); // maxUsd 0: free providers only
  const now = new Date().toISOString();
  const traces: MonidTraceStep[] = run.attempts.map((a) => ({
    step: 'run',
    channel: 'providers',
    provider: a.providerId,
    costUsd: a.status === 'skipped' ? 0 : a.costUsd,
    summary: `${a.status === 'error' ? 'Error on ' : ''}${a.providerId}: ${a.status}${a.detail ? ` (${a.detail})` : ''}`,
    timestamp: now,
  }));

  const seen = new Set<string>();
  let rawLeads: RawLead[] = [];
  for (const { value } of run.results) {
    for (const s of value) {
      if (!LEAD_SOURCES.has(s.source as FreeChannel) || seen.has(s.url)) continue;
      seen.add(s.url);
      rawLeads.push({ source: s.source as FreeChannel, author: s.author, title: s.title, snippet: s.snippet, url: s.url });
    }
  }

  const hasMonid = registry.get('monid-free')?.available?.() ?? false;
  const mode: 'live' | 'demo' = hasMonid ? 'live' : 'demo';
  if (rawLeads.length === 0 && !hasMonid && registry.isEnabled('monid-free')) {
    const monidChannels = config.freeChannels.filter((c) => c === 'reddit' || c === 'youtube' || c === 'tiktok');
    const demo = buildDemoSignals(keywords, monidChannels);
    rawLeads = demo.rawLeads.map((l) => ({ ...l, title: `[sample] ${l.title}` }));
    traces.push(...demo.traces);
  }

  // Octolens-style tagging; drops negative authors/terms and (by default) creator self-promo.
  const filtered = filterSignals(rawLeads, config);
  rawLeads = filtered.kept;
  const dropLine = summarizeDrops(filtered.dropped);

  const by = (s: string) => run.attempts.filter((a) => a.status === s).map((a) => a.providerId);
  const parts = [
    by('hit').length ? `hit ${by('hit').join('+')}` : '',
    by('miss').length ? `empty ${by('miss').join('+')}` : '',
    by('error').length ? `failed ${by('error').join('+')}` : '',
    by('skipped').length ? `skipped ${run.attempts.filter((a) => a.status === 'skipped').map((a) => `${a.providerId} (${a.detail})`).join(', ')}` : '',
  ].filter(Boolean);
  return {
    mode,
    rawLeads,
    traces,
    providerLine: `Providers ($0 first): ${parts.join(' · ') || 'none enabled'}${dropLine ? ` · filter: ${dropLine}` : ''}`,
  };
}

export async function runRadarScan(overrideQuery?: string): Promise<string> {
  const state = loadState();
  const keywords = overrideQuery
    ? overrideQuery.split(',').map((s) => s.trim()).filter(Boolean)
    : state.config.keywords;

  const { mode, rawLeads, traces, providerLine } = await collectSignals(keywords, state.config);
  const scored: SignalLead[] = [];

  // Score every signal first, then keep the top N, so Monid leads aren't dropped just because
  // the HN/GitHub results happen to come first in the list.
  const ranked = rawLeads
    .map((raw) => ({ raw, ...scoreSignal(raw, state.config) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, state.config.maxLeadsPerScan);

  for (let i = 0; i < ranked.length; i++) {
    const { raw, score, reason } = ranked[i];
    const { draftReply, draftLinkedInDm } = await buildOutreachDrafts(raw, state.config);
    scored.push({
      id: `${raw.source}-${Date.now()}-${i + 1}`,
      index: i + 1,
      ...raw,
      intentScore: score,
      intentReason: reason,
      draftReply,
      draftLinkedInDm,
      status: 'new',
      createdAt: new Date().toISOString(),
    });
  }

  scored.sort((a, b) => b.intentScore - a.intentScore);
  scored.forEach((l, idx) => {
    l.index = idx + 1;
  });

  state.traces = [...traces, ...state.traces].slice(0, 30);
  // A scan that found nothing (e.g. every source failed) must not wipe the existing pipeline.
  if (scored.length > 0) state.leads = scored;
  const scanCost = traces.reduce((acc, t) => acc + t.costUsd, 0);
  state.totalSpentUsd = Number(((state.totalSpentUsd ?? 0) + scanCost).toFixed(4));
  state.lastScanAt = new Date().toISOString();
  saveState(state);

  if (scored.length === 0) {
    return `Scanned ($0 providers, ${mode}), but found 0 matches for "${keywords.join(', ')}". Kept your existing ${state.leads.length} lead(s).\n${providerLine}`;
  }

  const bySource = new Map<string, number>();
  for (const l of scored) bySource.set(l.source, (bySource.get(l.source) ?? 0) + 1);
  const sourceLine = [...bySource.entries()].map(([src, n]) => `${src} ${n}`).join(', ');

  return [
    `Radar Scan · sources: ${sourceLine}`,
    providerLine,
    `Query: ${keywords.join(', ')}`,
    '',
    ...scored.map(formatLeadCard),
    '',
    `PumpGTM: from $75/mo per LinkedIn seat | SteroidGTM Monid spend: $${state.totalSpentUsd.toFixed(2)}`,
    `Reply: "enrich 1" · "approve 1" · "watch E2B" · "export"`,
  ].join('\n');
}

export async function handleImessageTurn(inputText: string): Promise<string> {
  const text = inputText.trim();
  const lower = text.toLowerCase();
  const state = loadState();

  if (lower === 'help' || lower === 'hi' || lower === 'hello' || lower === 'start') {
    return [
      `SteroidGTM (${state.config.productName}) — Keiki + Monid`,
      `Open-source alternative to the signal-finding + DM-drafting part of PumpGTM (from $75/mo per LinkedIn seat): $0 public + Monid free discovery, pay-per-call LinkedIn lookup only when you ask.`,
      '',
      `Commands:`,
      `• scan [keywords] — buyer signals: HN + GitHub ($0) + Monid Reddit/YT/TikTok`,
      `• enrich <domain> — company waterfall (cheapest provider first, stop at first hit)`,
      `• email <full name> <domain> — find + verify a work email`,
      `• signals <domain> — funding, hiring, tech stack + buying-intent score`,
      `• research <company>: <question> — web research with cited sources (Claygent-style)`,
      `• leads <title> at <domain> — people search via Monid (Apollo, $0)`,
      `• watch <competitor> — OpenGrowth competitor-watch`,
      `• teardown <url> — OpenGrowth growth-teardown + auto-setup ICP`,
      `• track <k1, k2> — update tracked keywords`,
      `• icp <description> — set your target buyer ICP`,
      `• who <handle> — free identity card with evidence + confidence (prefix: gh:, hn:, reddit:, x:, or paste a profile URL)`,
      `• enrich <#> — LinkedIn enrichment on lead # (only when identity confidence >= medium)`,
      `• waterfall — auto-enrich only hot leads (score >= ${state.config.autoEnrichMinScore ?? 8}/10)`,
      `• approve <#> / skip <#> — human-in-the-loop OpenCRM`,
      `• providers — list signal/identity providers ($0 first) · providers enable|disable <id>`,
      `• icp from <url or description> — auto-infer ICP roles, pain keywords + competitors and save them`,
      `• seq create <name>[: email@0 Subj :: Body || Subj B :: Body B ;; linkedin@2 ... ;; x@3 ...] — cadence with A/B variants (no spec = default 4-step)`,
      `• seq list · seq enroll <seq> <#,#> · seq stats <seq>`,
      `• queue — messages waiting for approval · q approve|reject|sent|retry <id>`,
      `• contact <#> email|linkedin|x <value> — where to reach a lead`,
      `• replied <#> / meeting <#> — record an outcome (stops the sequence, credits the A/B variant)`,
      `• export — send data/opencrm.md as an iMessage file`,
      `• status — show pipeline & Monid spend`,
    ].join('\n');
  }

  const gtm = await handleGtmCommand(text, state);
  if (gtm !== null) return gtm;

  if (lower.startsWith('track ')) {
    const kws = text.slice(6).split(',').map((s) => s.trim()).filter(Boolean);
    if (kws.length === 0) return 'Usage: track ai sandbox, microvm, e2b';
    state.config.keywords = kws;
    saveConfig(state.config);
    saveState(state);
    return `Updated tracked keywords to: ${kws.join(', ')}.\nReply "scan" to run FreeAPI discovery.`;
  }

  if (lower.startsWith('icp ')) {
    const icp = text.slice(4).trim();
    if (!icp) return 'Usage: icp Founders building AI agents who need fast sandboxes';
    state.config.icp = icp;
    saveConfig(state.config);
    saveState(state);
    return `Updated ICP to:\n"${icp}"\nReply "scan" to score leads against this ICP.`;
  }

  if (lower === 'scan' || lower.startsWith('scan ')) {
    const query = lower.startsWith('scan ') ? text.slice(5).trim() : undefined;
    return await runRadarScan(query);
  }

  if (lower.startsWith('watch ')) {
    const comp = text.slice(6).trim();
    if (!comp) return 'Usage: watch E2B';
    const { brief, trace } = await runCompetitorWatch(comp);
    state.traces = [trace, ...state.traces].slice(0, 30);
    state.totalSpentUsd = Number(((state.totalSpentUsd ?? 0) + trace.costUsd).toFixed(4));
    saveState(state);
    return `${brief}\n\nPumpGTM: from $75/mo per LinkedIn seat | SteroidGTM Monid spend: $${state.totalSpentUsd.toFixed(2)}`;
  }

  if (lower.startsWith('teardown ') || lower.startsWith('setup ')) {
    const targetUrl = text.replace(/^(teardown|setup)\s+/i, '').trim();
    if (!targetUrl) return 'Usage: teardown https://boxlite.dev';
    const res = await runGrowthTeardown(targetUrl);
    state.config.icp = res.icp;
    state.config.keywords = res.keywords;
    saveConfig(state.config);
    state.traces = [res.trace, ...state.traces].slice(0, 30);
    state.totalSpentUsd = Number(((state.totalSpentUsd ?? 0) + res.trace.costUsd).toFixed(4));
    saveState(state);
    return [
      `OpenGrowth · Growth Teardown (${res.mode.toUpperCase()}): ${targetUrl}`,
      `Auto-configured ICP: ${res.icp}`,
      `Keywords: ${res.keywords.join(', ')}`,
      '',
      ...res.plays,
      '',
      `Reply "scan" to find live buyer signals for these plays.`,
    ].join('\n');
  }

  if (lower === 'export') {
    saveState(state);
    const mdPath = getOpenCrmPath();
    const preview = fs.existsSync(mdPath) ? fs.readFileSync(mdPath, 'utf8').slice(0, 700) : 'No OpenCRM file yet.';
    return `Exported opencrm.md (${state.leads.length} leads).\n\n${preview}`;
  }

  if (lower === 'waterfall' || lower === 'enrich-hot') {
    const minScore = state.config.autoEnrichMinScore ?? 8;
    const hotLeads = state.leads.filter((l) => l.intentScore >= minScore && l.status === 'new');
    if (hotLeads.length === 0) {
      return `Waterfall: 0 un-enriched leads with intent >= ${minScore}/10. Reply "scan" first or "enrich 1" manually.`;
    }
    const enrichedNames: string[] = [];
    for (const lead of hotLeads) {
      const { profile, traces, match, identity } = await runEnrichmentWaterfall(lead, createDefaultRegistry(state.config));
      lead.linkedinProfile = profile;
      fillContact(lead, identity);
      if (isEnriched(match)) lead.status = 'enriched';
      state.traces = [...traces, ...state.traces].slice(0, 30);
      const cost = traces.reduce((acc, t) => acc + t.costUsd, 0);
      state.totalSpentUsd = Number(((state.totalSpentUsd ?? 0) + cost).toFixed(4));
      enrichedNames.push(`#${lead.index} ${profile.name} (${lead.intentScore}/10, ${MATCH_LABEL[match]}) -> ${profile.profileUrl}`);
    }
    saveState(state);
    return [
      `Waterfall Complete (free identity first -> paid LinkedIn only at confidence >= medium, intent >= ${minScore}/10):`,
      ...enrichedNames,
      `Skipped ${state.leads.length - hotLeads.length} lower-intent lead(s) to save credits.`,
      `PumpGTM: from $75/mo per LinkedIn seat | SteroidGTM Monid spend: $${(state.totalSpentUsd ?? 0).toFixed(2)}`,
    ].join('\n');
  }

  const enrichMatch = lower.match(/^enrich\s+#?(\d+)$/);
  if (enrichMatch) {
    const idx = Number(enrichMatch[1]);
    const lead = findLeadByIndex(state.leads, idx);
    if (!lead) return `Lead #${idx} not found. Reply "scan" or "status".`;
    const { profile, traces, match, identity } = await runEnrichmentWaterfall(lead, createDefaultRegistry(state.config));
    lead.linkedinProfile = profile;
    fillContact(lead, identity);
    if (isEnriched(match)) lead.status = 'enriched';
    state.traces = [...traces, ...state.traces].slice(0, 30);
    const cost = traces.reduce((a, t) => a + t.costUsd, 0);
    state.totalSpentUsd = Number(((state.totalSpentUsd ?? 0) + cost).toFixed(4));
    saveState(state);
    const header = !process.env.MONID_API_KEY?.trim()
      ? `#${idx} (DEMO: no MONID_API_KEY, no paid lookup was run):`
      : `#${idx} LinkedIn via Monid (${MATCH_LABEL[match]}):`;
    return [
      header,
      `Identity confidence: ${identity.confidence.toUpperCase()} (${identity.reasons.join('; ')})`,
      `${profile.name} — ${profile.headline} @ ${profile.company}`,
      `${profile.profileUrl}`,
      '',
      ...(identity.confidence === 'low'
        ? [`Outreach blocked at low confidence. Reply "who ${identity.source}:${identity.handle}" for the evidence.`]
        : [`Ready LinkedIn DM:\n"${lead.draftLinkedInDm}"`, '', `Reply "approve ${idx}" to mark ready for outbound or "skip ${idx}".`]),
      `Cost: $${cost.toFixed(3)}`,
    ].join('\n');
  }

  const whoMatch = text.match(/^who\s+(.+)$/i);
  if (whoMatch) {
    const { handle, source } = parseHandle(whoMatch[1]);
    if (!handle) return 'Usage: who <handle>  e.g. who gh:torvalds · who hn:pg · who x:@user · who https://github.com/user';
    const card = await resolveIdentity({ handle, source }, { registry: createDefaultRegistry(state.config) });
    state.traces = [...card.traces, ...state.traces].slice(0, 30);
    state.totalSpentUsd = Number(((state.totalSpentUsd ?? 0) + card.costUsd).toFixed(4));
    saveState(state);
    return formatIdentityCard(card);
  }
  if (lower === 'who') return 'Usage: who <handle>  e.g. who gh:torvalds · who hn:pg · who x:@user · who https://github.com/user';

  const approveMatch = lower.match(/^approve\s+#?(\d+)(\s+force)?$/);
  if (approveMatch) {
    const idx = Number(approveMatch[1]);
    const lead = findLeadByIndex(state.leads, idx);
    if (!lead) return `Lead #${idx} not found.`;
    if (lead.linkedinProfile?.confidence === 'low' && !approveMatch[2]) {
      return `Not approved: #${idx} (${lead.author}) has LOW identity confidence, so we don't know who you'd be messaging.\nReply "who ${lead.source}:${lead.author}" to see the evidence, or "approve ${idx} force" if you verified it yourself.`;
    }
    lead.status = 'approved';
    saveState(state);
    return `Approved #${idx} (${lead.author}) in data/opencrm.md!\nSend this LinkedIn DM:\n"${lead.draftLinkedInDm}"`;
  }

  const skipMatch = lower.match(/^skip\s+#?(\d+)$/);
  if (skipMatch) {
    const idx = Number(skipMatch[1]);
    const lead = findLeadByIndex(state.leads, idx);
    if (!lead) return `Lead #${idx} not found.`;
    lead.status = 'skipped';
    saveState(state);
    return `Skipped #${idx} (${lead.author}) in data/opencrm.md.`;
  }

  const companyMatch = text.match(/^enrich\s+((?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+\/?)$/i);
  if (companyMatch) {
    const res = await enrichCompany(companyMatch[1].replace(/^https?:\/\//i, '').replace(/\/$/, ''));
    state.traces = [...res.traces, ...state.traces].slice(0, 30);
    state.totalSpentUsd = Number(((state.totalSpentUsd ?? 0) + res.costUsd).toFixed(4));
    saveState(state);
    return res.reply;
  }

  const emailMatch = text.match(/^email\s+(.+?)\s+((?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i);
  if (emailMatch) {
    const res = await findEmail(emailMatch[1].trim(), emailMatch[2].replace(/^https?:\/\//i, ''));
    state.traces = [...res.traces, ...state.traces].slice(0, 30);
    state.totalSpentUsd = Number(((state.totalSpentUsd ?? 0) + res.costUsd).toFixed(4));
    saveState(state);
    return res.reply;
  }
  if (lower === 'email' || lower.startsWith('email ')) return 'Usage: email <full name> <domain>  e.g. email Patrick Collison stripe.com';

  const signalsMatch = text.match(/^signals\s+(\S+)$/i);
  if (signalsMatch) {
    const res = await companySignals(signalsMatch[1].trim());
    state.traces = [...res.traces, ...state.traces].slice(0, 30);
    state.totalSpentUsd = Number(((state.totalSpentUsd ?? 0) + res.costUsd).toFixed(4));
    saveState(state);
    return res.reply;
  }
  if (lower === 'signals' || lower.startsWith('signals ')) return 'Usage: signals <domain>  e.g. signals e2b.dev';

  const researchMatch = text.match(/^research\s+([^:]+):\s*(.+)$/i);
  if (researchMatch) {
    const res = await researchCompany(researchMatch[1].trim(), researchMatch[2].trim());
    state.traces = [...res.traces, ...state.traces].slice(0, 30);
    state.totalSpentUsd = Number(((state.totalSpentUsd ?? 0) + res.costUsd).toFixed(4));
    saveState(state);
    return res.reply;
  }
  if (lower === 'research' || lower.startsWith('research ')) return 'Usage: research <company or domain>: <question>  e.g. research stripe.com: what did they launch recently';

  const leadsMatch = text.match(/^leads\s+(.+?)\s+at\s+(.+)$/i);
  if (leadsMatch) {
    const res = await searchPeople(leadsMatch[1].trim(), leadsMatch[2].trim());
    state.traces = [...res.traces, ...state.traces].slice(0, 30);
    state.totalSpentUsd = Number(((state.totalSpentUsd ?? 0) + res.costUsd).toFixed(4));
    saveState(state);
    return res.reply;
  }
  if (lower === 'leads' || lower.startsWith('leads ')) return 'Usage: leads <job title> at <company domain or industry>  e.g. leads founder at e2b.dev';

  if (lower === 'status') {
    if (state.leads.length === 0) {
      return `ICP: ${state.config.icp}\nKeywords: ${state.config.keywords.join(', ')}\nLeads: 0. Reply "scan" to start.`;
    }
    return [
      `Pipeline (${state.leads.length} leads · last scan: ${state.lastScanAt ?? 'never'}):`,
      ...state.leads.map(formatLeadCard),
    ].join('\n\n');
  }

  // Natural language fallback: treat any free-form question as an ad-hoc scan
  return await runRadarScan(text);
}
