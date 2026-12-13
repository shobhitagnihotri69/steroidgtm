import fs from 'node:fs';
import { runCompetitorWatch, runEnrichmentWaterfall, runGrowthTeardown, scanFreeSignals } from './monid';
import { searchPeople } from './people';
import { researchCompany } from './research';
import { companySignals } from './signals';
import { enrichCompany, findEmail } from './waterfall';
import { findLeadByIndex, getOpenCrmPath, loadState, saveConfig, saveState } from './store';
import type { RadarConfig, SignalLead } from './types';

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

export function formatLeadCard(lead: SignalLead): string {
  const li = lead.linkedinProfile
    ? `\n   LI: ${lead.linkedinProfile.name} (${lead.linkedinProfile.company})`
    : '';
  return `#${lead.index} [${lead.intentScore}/10 · ${lead.source.toUpperCase()} · ${lead.status}] ${lead.author}\n   ${lead.title}\n   ${lead.url}${li}\n   Draft DM: "${lead.draftLinkedInDm}"`;
}

export async function runRadarScan(overrideQuery?: string): Promise<string> {
  const state = loadState();
  const keywords = overrideQuery
    ? overrideQuery.split(',').map((s) => s.trim()).filter(Boolean)
    : state.config.keywords;

  const { mode, rawLeads, traces } = await scanFreeSignals(keywords, state.config.freeChannels);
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
    return `Scanned ${state.config.freeChannels.join(', ')} via Monid FreeAPI (${mode}), but found 0 matches for "${keywords.join(', ')}". Kept your existing ${state.leads.length} lead(s).`;
  }

  const bySource = new Map<string, number>();
  for (const l of scored) bySource.set(l.source, (bySource.get(l.source) ?? 0) + 1);
  const sourceLine = [...bySource.entries()].map(([src, n]) => `${src} ${n}`).join(', ');
  const monidLine =
    mode === 'live'
      ? (() => {
          const failed = traces.filter((t) => t.step === 'run' && /^Error on /.test(t.summary)).map((t) => t.channel);
          const ok = state.config.freeChannels.filter((c) => !failed.includes(c));
          return failed.length === 0
            ? `Monid: live (${state.config.freeChannels.join('+')})`
            : `Monid: live ${ok.length ? ok.join('+') : 'none'} · failed ${failed.join('+')} (see traces)`;
        })()
      : `Monid: not connected — set MONID_API_KEY for ${state.config.freeChannels.join('+')}`;

  return [
    `Radar Scan · sources: ${sourceLine}`,
    monidLine,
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
      `• enrich <#> — targeted LinkedIn enrichment on lead #`,
      `• waterfall — auto-enrich only hot leads (score >= ${state.config.autoEnrichMinScore ?? 8}/10)`,
      `• approve <#> / skip <#> — human-in-the-loop OpenCRM`,
      `• export — send data/opencrm.md as an iMessage file`,
      `• status — show pipeline & Monid spend`,
    ].join('\n');
  }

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
      const { profile, traces } = await runEnrichmentWaterfall(lead);
      lead.linkedinProfile = profile;
      lead.status = 'enriched';
      state.traces = [...traces, ...state.traces].slice(0, 30);
      const cost = traces.reduce((acc, t) => acc + t.costUsd, 0);
      state.totalSpentUsd = Number(((state.totalSpentUsd ?? 0) + cost).toFixed(4));
      enrichedNames.push(`#${lead.index} ${profile.name} (${lead.intentScore}/10) -> ${profile.profileUrl}`);
    }
    saveState(state);
    return [
      `Waterfall Complete (Tier 1 $0.00 -> Tier 2 LinkedIn for >= ${minScore}/10):`,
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
    const { profile, traces } = await runEnrichmentWaterfall(lead);
    const trace = traces[traces.length - 1];
    lead.linkedinProfile = profile;
    lead.status = 'enriched';
    state.traces = [...traces, ...state.traces].slice(0, 30);
    state.totalSpentUsd = Number(((state.totalSpentUsd ?? 0) + traces.reduce((a, t) => a + t.costUsd, 0)).toFixed(4));
    saveState(state);
    void trace;
    return [
      process.env.MONID_API_KEY?.trim()
        ? `Enriched #${idx} on LinkedIn via Monid:`
        : `#${idx} (DEMO: no MONID_API_KEY, sample profile + LinkedIn search link):`,
      `${profile.name} — ${profile.headline} @ ${profile.company}`,
      `${profile.profileUrl}`,
      '',
      `Ready LinkedIn DM:\n"${lead.draftLinkedInDm}"`,
      '',
      `Reply "approve ${idx}" to mark ready for outbound or "skip ${idx}".`,
    ].join('\n');
  }

  const approveMatch = lower.match(/^approve\s+#?(\d+)$/);
  if (approveMatch) {
    const idx = Number(approveMatch[1]);
    const lead = findLeadByIndex(state.leads, idx);
    if (!lead) return `Lead #${idx} not found.`;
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
