// Claygent-style research: `research <company or domain>: <question>`
// web search (+ page text) -> optional scrape -> answer with cited URLs.
import { monidPost, normalizeItems } from './monid';
import type { MonidTraceStep } from './types';

export interface ResearchResult {
  reply: string;
  traces: MonidTraceStep[];
  costUsd: number;
}

interface Source {
  url: string;
  title: string;
  text: string;
}

const SEARCH_PRICE_PER_CREDIT = 0.002;
const FALLBACK_SEARCH_COST = 0.001389;
const SCRAPE_COST = 0.0005;
const MAX_SOURCES = 3;
const MAX_CHARS_PER_SOURCE = 6000;
const MAX_REPLY = 900;

const STOP = new Set(
  'a an the and or of to in on for with is are was were be been it its this that what which who how when where why did do does they their them has have had at by from as about new recently'.split(' ')
);

function now(): string {
  return new Date().toISOString();
}

function usd(n: number): string {
  return `$${n.toFixed(n < 0.01 ? 4 : 3)}`;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function cleanMarkdown(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[#*_>`|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function reportedCost(run: unknown): number | null {
  const r = run as Record<string, unknown> | null;
  if (!r || typeof r !== 'object') return null;
  const rc = (r.billing as { reportedCost?: { value?: unknown; unit?: unknown; currency?: unknown } } | undefined)?.reportedCost;
  if (rc && typeof rc.value === 'number') {
    const unit = String(rc.unit ?? '').toLowerCase();
    if (unit.includes('micro')) return rc.value / 1e6; // e.g. unit "micro-usd"
    if (unit.includes('cent')) return rc.value / 100;
    if (unit.includes('milli')) return rc.value / 1000;
    return rc.value;
  }
  for (const k of ['costUsd', 'cost', 'totalCost', 'chargedUsd']) {
    if (typeof r[k] === 'number') return r[k] as number;
  }
  const c = r.cost as { amount?: unknown; usd?: unknown } | undefined;
  if (c && typeof c === 'object') {
    if (typeof c.usd === 'number') return c.usd;
    if (typeof c.amount === 'number') return c.amount;
  }
  return null;
}

function toSources(raw: unknown): Source[] {
  const out: Source[] = [];
  for (const item of normalizeItems(raw)) {
    const it = item as Record<string, unknown>;
    const url = str(it.url) || str(it.link);
    if (!/^https?:\/\//i.test(url)) continue;
    const mdField = it.markdown as unknown;
    const md =
      str(mdField) ||
      str((mdField as { markdown?: unknown } | null)?.markdown) ||
      str(it.content) ||
      str(it.text);
    const snippet = str(it.description) || str(it.snippet);
    const text = cleanMarkdown(md ? `${snippet}. ${md}` : snippet).slice(0, MAX_CHARS_PER_SOURCE);
    out.push({ url, title: str(it.title) || url, text });
    if (out.length >= MAX_SOURCES + 2) break;
  }
  return out;
}

function keywords(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9][a-z0-9.-]*/g) ?? []).filter((w) => w.length > 2 && !STOP.has(w))
    .map((w) => w.replace(/(ing|ed|es|s)$/, ''));
}

function splitSentences(text: string): string[] {
  return (text.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) ?? []).map((s) => s.trim()).filter((s) => s.length >= 30 && s.length <= 400);
}

/** Extractive answer: top sentences by keyword overlap with the question; each tagged with its source number. */
export function extractiveAnswer(question: string, target: string, sources: Source[], n = 3): { line: string; used: number[] } {
  const qk = new Set(keywords(question));
  const tk = new Set(keywords(target));
  const scored: Array<{ s: string; i: number; score: number }> = [];
  sources.forEach((src, i) => {
    // Only keep sentences that name the target (e.g. "stripe"), so another company's news is never attributed to it.
    const nameWords = target.toLowerCase().replace(/^https?:\/\//, '').split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !['com', 'io', 'dev', 'ai', 'co', 'org', 'net', 'app', 'www', 'https', 'http'].includes(w));
    for (const s of splitSentences(src.text)) {
      const words = new Set(keywords(s));
      const lowerS = s.toLowerCase();
      if (nameWords.length > 0 && !nameWords.some((w) => new RegExp(`\\b${w}`).test(lowerS))) continue;
      let score = 0;
      for (const w of words) {
        if (qk.has(w)) score += 2;
        else if (tk.has(w)) score += 0.25;
      }
      if (score >= 2) scored.push({ s, i, score: score / Math.sqrt(words.size + 4) });
    }
  });
  scored.sort((a, b) => b.score - a.score);
  const picked: typeof scored = [];
  for (const c of scored) {
    const key = c.s.slice(0, 60);
    if (picked.some((p) => p.s.slice(0, 60) === key || p.s.includes(c.s.slice(0, 80)) || c.s.includes(p.s.slice(0, 80)))) continue;
    picked.push(c);
    if (picked.length >= n) break;
  }
  if (picked.length === 0) return { line: '', used: [] };
  const line = picked.map((p) => `${p.s.length > 220 ? p.s.slice(0, 217) + '...' : p.s} [${p.i + 1}]`).join(' ');
  return { line, used: [...new Set(picked.map((p) => p.i))] };
}

async function llmAnswer(target: string, question: string, sources: Source[]): Promise<string | null> {
  const gemini = process.env.GEMINI_API_KEY?.trim();
  const openai = process.env.OPENAI_API_KEY?.trim();
  if (!gemini && !openai) return null;
  const docs = sources.map((s, i) => `[${i + 1}] ${s.url}\n${s.text.slice(0, 3500)}`).join('\n\n');
  const prompt =
    `Answer the question about "${target}" using ONLY the sources below. Cite sources inline as [1], [2]. ` +
    `If the sources do not contain the answer, say so. No outside knowledge. Max 450 characters, plain text.\n\n` +
    `Question: ${question}\n\nSources:\n${docs}`;
  try {
    if (gemini) {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(gemini)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
        }
      );
      if (!res.ok) return null;
      const data = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? null;
    }
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${openai}` },
      body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: prompt }] }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return data.choices?.[0]?.message?.content?.trim() ?? null;
  } catch {
    return null;
  }
}

function formatReply(answer: string, sources: Source[], used: number[], cost: number, prefix = ''): string {
  const idx = used.length ? used : sources.map((_, i) => i);
  const footer = `\ncost ${usd(cost)}`;
  const srcLines = idx.map((i) => `[${i + 1}] ${sources[i].url.replace(/^https?:\/\//, '')}`);
  let src = srcLines.length ? '\n\nSources:\n' + srcLines.join('\n') : '';
  let body = prefix + answer;
  const room = MAX_REPLY - footer.length;
  while (body.length + src.length > room && srcLines.length > 1 && src.includes('\n[')) {
    srcLines.pop();
    src = '\n\nSources:\n' + srcLines.join('\n');
  }
  if (body.length + src.length > room) body = body.slice(0, Math.max(40, room - src.length - 3)) + '...';
  return body + src + footer;
}

export async function researchCompany(
  target: string,
  question: string,
  opts: { maxUsd?: number } = {}
): Promise<ResearchResult> {
  const maxUsd = opts.maxUsd ?? 0.05;
  const traces: MonidTraceStep[] = [];
  const apiKey = process.env.MONID_API_KEY?.trim();
  if (!apiKey || apiKey === 'monid_live_...') {
    return {
      reply: `DEMO: no MONID_API_KEY set, so I did not search the web for "${target}". Add the key to run live research. cost $0`,
      traces,
      costUsd: 0,
    };
  }

  const query = `${target} ${question}`.trim().slice(0, 480);
  let spent = 0;
  const trace = (t: Omit<MonidTraceStep, 'timestamp' | 'channel'>) =>
    traces.push({ channel: 'research', timestamp: now(), ...t });

  // 1. Search (context.dev with inline markdown, fallback everyinfra)
  let sources: Source[] = [];
  const searchCost = SEARCH_PRICE_PER_CREDIT * (1 + MAX_SOURCES);
  if (spent + searchCost <= maxUsd) {
    try {
      let input: Record<string, unknown> = {
        query,
        numResults: MAX_SOURCES + 2,
        markdownOptions: { enabled: true, useMainContentOnly: true },
      };
      try {
        const spec = await monidPost<{ input?: { body?: { properties?: Record<string, unknown> } } }>(
          '/inspect',
          { provider: 'context.dev', endpoint: '/web/search' },
          apiKey
        );
        trace({ step: 'inspect', provider: 'context.dev', endpoint: '/web/search', costUsd: 0, summary: 'inspected web search schema' });
        const props = spec.input?.body?.properties;
        if (props && !('markdownOptions' in props)) delete input.markdownOptions;
        if (props && !('numResults' in props)) delete input.numResults;
      } catch {
        /* keep default input */
      }
      // keep within budget: 1 credit per 10 results + 1 per markdown result
      input = { ...input, numResults: MAX_SOURCES };
      const run = await monidPost<unknown>('/run', { provider: 'context.dev', endpoint: '/web/search', input: { body: input } }, apiKey);
      sources = toSources(run);
      const c = reportedCost(run) ?? searchCost;
      spent += c;
      trace({ step: 'run', provider: 'context.dev', endpoint: '/web/search', costUsd: c, summary: `search returned ${sources.length} results` });
    } catch (e) {
      trace({ step: 'run', provider: 'context.dev', endpoint: '/web/search', costUsd: 0, summary: `search failed: ${(e as Error).message.slice(0, 120)}` });
    }
  }
  if (sources.length === 0 && spent + FALLBACK_SEARCH_COST <= maxUsd) {
    try {
      const run = await monidPost<unknown>(
        '/run',
        { provider: 'everyinfra', endpoint: '/web/search', input: { body: { keyword: query, limit: 5 } } },
        apiKey
      );
      sources = toSources(run);
      const c = reportedCost(run) ?? FALLBACK_SEARCH_COST;
      spent += c;
      trace({ step: 'run', provider: 'everyinfra', endpoint: '/web/search', costUsd: c, summary: `fallback search returned ${sources.length} results` });
    } catch (e) {
      trace({ step: 'run', provider: 'everyinfra', endpoint: '/web/search', costUsd: 0, summary: `fallback search failed: ${(e as Error).message.slice(0, 120)}` });
    }
  }

  // 2. Scrape top results lacking page text
  sources = sources.slice(0, MAX_SOURCES);
  for (const src of sources) {
    if (src.text.length >= 200) continue;
    if (spent + SCRAPE_COST > maxUsd) break;
    try {
      const run = await monidPost<unknown>(
        '/run',
        { provider: 'anyapi', endpoint: '/web.scrape', input: { body: { url: src.url, formats: ['markdown'] } } },
        apiKey
      );
      const item = (normalizeItems(run)[0] ?? {}) as Record<string, unknown>;
      const md = str(item.markdown) || str(item.content);
      if (md) src.text = cleanMarkdown(md).slice(0, MAX_CHARS_PER_SOURCE);
      const c = reportedCost(run) ?? SCRAPE_COST;
      spent += c;
      trace({ step: 'run', provider: 'anyapi', endpoint: '/web.scrape', costUsd: c, summary: `scraped ${src.url}` });
    } catch (e) {
      trace({ step: 'run', provider: 'anyapi', endpoint: '/web.scrape', costUsd: 0, summary: `scrape failed ${src.url}: ${(e as Error).message.slice(0, 100)}` });
    }
  }

  const usable = sources.filter((s) => s.text.length > 0);
  if (usable.length === 0) {
    return {
      reply: formatReply(`I could not find readable pages for "${target}: ${question}".`, [], [], spent),
      traces,
      costUsd: spent,
    };
  }

  // 3. Answer
  const llm = await llmAnswer(target, question, usable);
  if (llm) {
    const cited = [...llm.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]) - 1).filter((i) => i >= 0 && i < usable.length);
    return { reply: formatReply(llm.replace(/\s+/g, ' '), usable, [...new Set(cited)], spent), traces, costUsd: spent };
  }
  const ext = extractiveAnswer(question, target, usable);
  if (!ext.line) {
    return {
      reply: formatReply('Found pages but no sentence matching your question. Sources to read:', usable, [], spent),
      traces,
      costUsd: spent,
    };
  }
  return { reply: formatReply(ext.line, usable, ext.used, spent), traces, costUsd: spent };
}
