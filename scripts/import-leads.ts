// Imports judged leads from another AI session (Claude app, ChatGPT, Gemini) into SteroidGTM.
// Usage: npm run -s import-leads -- <file.json|file.csv> [--dry-run] [--judged-by claude-app]
// Accepts a JSON array (or {leads: [...]}) or a CSV with a header row. Column names are matched loosely:
// url/link, verdict, tier, score/intent_score, reason/why, source, author/who/handle, title, snippet, posted_at/date.
// Rows go through the same saveVerdicts() as the MCP save_leads tool, so duplicates (same URL) update, not repeat.
// With UPSTASH_REDIS_REST_URL/TOKEN set, the live site's database is updated too.
import fs from 'node:fs';
import { loadState, saveState, withPersistentState } from '../src/lib/store';
import { saveVerdicts, type VerdictInput } from '../src/lib/tools';

const ALIASES: Record<keyof VerdictInput, string[]> = {
  url: ['url', 'link', 'post', 'post_url', 'source_url'],
  verdict: ['verdict', 'label', 'class', 'type'],
  score: ['score', 'intent_score', 'intentscore', 'rating'],
  tier: ['tier', 'icp_tier'],
  reason: ['reason', 'why', 'intent_reason', 'rationale', 'notes'],
  source: ['source', 'channel', 'platform', 'site'],
  author: ['author', 'who', 'handle', 'user', 'username', 'name'],
  title: ['title', 'headline', 'post_title'],
  snippet: ['snippet', 'quote', 'text', 'excerpt'],
  posted_at: ['posted_at', 'postedat', 'date', 'posted', 'created_at'],
  judged_by: ['judged_by', 'judgedby', 'model'],
};

function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') row.push(cell), (cell = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell), rows.push(row), (row = []), (cell = '');
    } else cell += c;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  const [head, ...body] = rows.filter((r) => r.some((x) => x.trim()));
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] ?? '').trim()])));
}

export function normalizeRow(raw: Record<string, unknown>, judgedBy: string): VerdictInput {
  const lower = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.toLowerCase().replace(/[\s-]+/g, '_'), v]));
  const pick = (k: keyof VerdictInput) => {
    for (const a of ALIASES[k]) if (lower[a] !== undefined && lower[a] !== '') return lower[a];
    return undefined;
  };
  const num = (v: unknown) => (v === undefined || v === '' ? undefined : Number(String(v).replace(/[^\d.]/g, '')) || undefined);
  const verdict = String(pick('verdict') ?? '').toLowerCase().trim();
  const url = String(pick('url') ?? '').trim();
  const reason = String(pick('reason') ?? '');
  const snippet = pick('snippet') ? String(pick('snippet')) : undefined;
  const fromUrl = /news\.ycombinator\.com/.test(url) ? 'hackernews' : /github\.com/.test(url) ? 'github' : /reddit\.com/.test(url) ? 'reddit' : /(x|twitter)\.com/.test(url) ? 'x' : /linkedin\.com/.test(url) ? 'linkedin' : /youtube\.com|youtu\.be/.test(url) ? 'youtube' : /tiktok\.com/.test(url) ? 'tiktok' : url ? 'web' : undefined;
  // A lead needs a title: fall back to the quote, then the reason.
  const title = String(pick('title') ?? snippet ?? reason).replace(/\s+/g, ' ').trim().slice(0, 140) || undefined;
  return {
    url,
    verdict: (['buyer', 'evaluator', 'creator', 'noise'].find((v) => verdict.startsWith(v)) ?? verdict) as VerdictInput['verdict'],
    score: num(pick('score')),
    tier: num(String(pick('tier') ?? '').replace(/^t/i, '')),
    reason,
    source: pick('source') ? String(pick('source')).toLowerCase().replace(/^(hn|hacker news)$/, 'hackernews').replace(/^twitter$/, 'x') : fromUrl,
    author: pick('author') ? String(pick('author')).replace(/^@/, '') : undefined,
    title,
    snippet,
    posted_at: pick('posted_at') ? String(pick('posted_at')) : undefined,
    judged_by: String(pick('judged_by') ?? judgedBy),
  };
}

export function readRows(file: string): Record<string, unknown>[] {
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  if (/^\s*[[{]/.test(text)) {
    const j = JSON.parse(text) as unknown;
    const arr = Array.isArray(j) ? j : ((j as { leads?: unknown[] }).leads ?? []);
    return arr as Record<string, unknown>[];
  }
  return parseCsv(text);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  const dry = args.includes('--dry-run');
  const jb = args.includes('--judged-by') ? args[args.indexOf('--judged-by') + 1] : 'claude-app';
  if (!file) throw new Error('usage: npm run -s import-leads -- <file.json|file.csv> [--dry-run] [--judged-by name]');
  const rows = readRows(file).map((r) => normalizeRow(r, jb));
  const bad = rows.filter((r) => !r.url || !['buyer', 'evaluator', 'creator', 'noise'].includes(r.verdict));
  console.log(`${rows.length} rows read; ${bad.length} unusable (missing url or verdict)`);
  for (const b of bad.slice(0, 5)) console.log('  unusable:', JSON.stringify(b).slice(0, 160));
  if (dry) {
    const s = loadState();
    const r = saveVerdicts(s, rows);
    console.log(`dry run: would save ${r.saved} new, update ${r.updated}; total leads would be ${s.leads.length}`);
    if (r.errors.length) console.log("errors:", r.errors.slice(0, 10));
    return;
  }
  const { result, state } = await withPersistentState(async () => {
    const s = loadState();
    const r = saveVerdicts(s, rows);
    saveState(s);
    return r;
  });
  console.log(`saved ${result.saved} new, updated ${result.updated}; total leads now ${state.leads.length}`);
  if (result.errors.length) console.log('errors:', result.errors.slice(0, 10));
}

if (process.argv[1]?.includes('import-leads')) main().catch((e) => {
  console.error(String(e));
  process.exit(1);
});
