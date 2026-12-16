'use client';

/**
 * Sandbox Radar Console. Everything goes through /api/app, which checks auth on the server for every request.
 * The inbox, leads and verdicts are the same data every MCP-connected AI reads and writes (Connect tab).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import s from './console.module.css';

// ---------------------------------------------------------------------------
// types (mirror src/lib/tools.ts, inbox.ts, market.ts)
// ---------------------------------------------------------------------------

type Verdict = 'buyer' | 'evaluator' | 'creator' | 'noise';
type Source = 'competitors' | 'launch_threads' | 'hackernews' | 'github' | 'reddit' | 'x' | 'linkedin';

interface Lead {
  id: string;
  index: number;
  source: string;
  author: string;
  title: string;
  snippet: string;
  url: string;
  intentScore: number;
  intentReason: string;
  status: string;
  createdAt: string;
  verdict?: Verdict;
  tier?: number;
  judgedBy?: string;
  judgedAt?: string;
  postedAt?: string;
  notes?: string;
  contact?: { email?: string; linkedin?: string; x?: string };
  contactCard?: ContactCard;
}

/** Mirrors src/lib/enrich.ts */
interface ContactCard {
  name?: string;
  company?: string;
  confidence: 'high' | 'medium' | 'low';
  reasons: string[];
  x?: { url: string; handle: string; bio?: string; followers?: number };
  linkedin?: { url: string; match: 'self-linked' | 'name-matched' | 'none'; headline?: string };
  email?: { address: string; verified: boolean; via: string };
  companySize?: number;
  title?: string;
  website?: string;
  github?: string;
  replyOn: string;
  best: 'email' | 'linkedin' | 'x' | 'reply';
  steps: Array<{ step: string; result: string; costUsd: number }>;
  costUsd: number;
  enrichedAt: string;
}

interface InboxItem {
  source: Source;
  url: string;
  author: string;
  title: string;
  text: string;
  postedAt?: string;
  context?: string;
  likes?: number;
  comments?: number;
  phrase: string;
  hint: string | null;
  foundAt: string;
  priority: number;
  why: string[];
}

interface SweepLog {
  at: string;
  found: number;
  added: number;
  calls: number;
  cached: number;
  skipped: number;
  errors: number;
  spentUsd: number;
}

interface Usage {
  social: { hour: number; day: number; limitHour: number; limitDay: number };
  people: Record<string, { day: number; limitDay: number }>;
  cacheEntries: number;
}

interface Overview {
  totals: { leads: number; peak: number; newThisWeek: number; withEmail: number; judged: number };
  byVerdict: Record<string, number>;
  bySource: Record<string, number>;
  peak: Lead[];
  outbox: { pending: number; approved: number; sent: number; blocked: number };
  spentUsd: number;
  usage: Usage;
  walletUsd: number | null;
  inbox: { size: number; top: number };
  lastSweep: SweepLog | null;
  daily: Array<{ date: string; leads: number; found: number }>;
}

interface AppConfig {
  defaultPhrases: string[];
  sources: Source[];
  linkedinUsd: number;
  hasMonid: boolean;
  hasGithubToken: boolean;
  jobBoards: string[];
}

interface Company {
  id: number;
  name: string;
  website: string;
  segment: string;
  relevance: string;
  isolation: string;
  oss: string;
  repo: string;
  stars: number;
  starsGained: number;
  lastPushDays: number | null;
  discord: string;
  discordMembers: number;
  x: string;
  linkedin: string;
  ycBatch: string;
  teamSize: string;
  careers: string;
  openRoles: string[];
  people: Array<{ name: string; role?: string; linkedin?: string; x?: string; github?: string; confidence?: string }>;
  score: number;
  leadMentions: number;
  mentionedBy: number[];
}

interface Market {
  generatedAt: string | null;
  companies: Company[];
  activity: Array<{ date: string; type: string; company: string; text: string; url: string }>;
  error?: string;
}

interface Person {
  name: string;
  title?: string;
  headline?: string;
  company?: string;
  location?: string;
  linkedinUrl?: string;
}

interface OutboxItem {
  id: string;
  leadId: string;
  channel: string;
  to?: string;
  subject?: string;
  body: string;
  dueAt: string;
  status: string;
  blockReason?: string;
}

interface Signal {
  source: string;
  author: string;
  title: string;
  snippet: string;
  url: string;
}

type Notify = (text: string, kind?: 'ok' | 'error') => void;

// ---------------------------------------------------------------------------
// api
// ---------------------------------------------------------------------------

class Unauthorized extends Error {}

async function getView<T>(view: string, params = ''): Promise<T> {
  const res = await fetch(`/api/app?view=${view}${params}`, { cache: 'no-store' });
  if (res.status === 401) throw new Unauthorized('unauthorized');
  const body = await res.json();
  if (!body.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body as T;
}

async function act<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch('/api/app', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...payload }) });
  if (res.status === 401) throw new Unauthorized('unauthorized');
  const body = await res.json();
  if (!body.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body as T;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const SOURCE_LABEL: Record<string, string> = {
  competitors: 'Competitor users',
  launch_threads: 'HN launch threads',
  hackernews: 'Hacker News',
  github: 'GitHub',
  reddit: 'Reddit',
  x: 'X',
  linkedin: 'LinkedIn',
  youtube: 'YouTube',
  tiktok: 'TikTok',
  jobs: 'Jobs',
  web: 'Competitor customers',
};
const SHORT_SOURCE: Record<string, string> = { hackernews: 'HN', github: 'GH', reddit: 'Reddit', x: 'X', linkedin: 'in', competitors: 'GH', launch_threads: 'HN', web: 'Web' };
const TIER_BASE: Record<number, number> = { 1: 8, 2: 7, 3: 6, 4: 6, 5: 4 };
const TIER_LABEL: Record<number, string> = {
  1: 'Agent startup shipping code exec',
  2: 'Regulated / must self-host',
  3: 'Framework / harness maintainer',
  4: 'RL-env / eval builder',
  5: 'Individual developer',
};
const COMPETITOR_PHRASE = 'issue on a competitor repo';
const LAUNCH_THREAD_PHRASE = 'comment on a sandbox launch thread';

function ago(iso?: string | null): string {
  if (!iso) return '—';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const m = ms / 60_000;
  if (m < 1) return 'just now';
  if (m < 60) return `${Math.floor(m)}m ago`;
  if (m < 1440) return `${Math.floor(m / 60)}h ago`;
  const d = m / 1440;
  if (d < 60) return `${Math.floor(d)}d ago`;
  return iso.slice(0, 10);
}

function fmt(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

function rubricScore(tier: number, postedAt?: string): number {
  let sc = TIER_BASE[tier] ?? 5;
  const days = postedAt ? (Date.now() - Date.parse(postedAt)) / 86_400_000 : NaN;
  if (days <= 7) sc += 1;
  if (days > 30) sc -= 2;
  return Math.max(0, Math.min(10, sc));
}

function sourceKey(i: InboxItem): string {
  return i.phrase === COMPETITOR_PHRASE ? 'competitors' : i.phrase === LAUNCH_THREAD_PHRASE ? 'launch_threads' : i.source;
}

function isTyping(): boolean {
  const el = document.activeElement as HTMLElement | null;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}

function csvCell(v: unknown): string {
  const t = v === undefined || v === null ? '' : String(v);
  return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

function downloadCsv(name: string, rows: Array<Record<string, unknown>>) {
  if (!rows.length) return;
  const cols = Object.keys(rows[0]);
  const text = [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n');
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

const BUDGETS = [
  { usd: 0.05, label: 'Up to $0.05' },
  { usd: 0.1, label: 'Up to $0.10' },
  { usd: 0.25, label: 'Up to $0.25' },
  { usd: 0.5, label: 'Up to $0.50' },
  { usd: 1, label: 'Up to $1.00' },
  { usd: 0, label: 'Free sources only' },
];

function BudgetSelect({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  return (
    <select className={s.select} value={value} onChange={(e) => onChange(Number(e.target.value))} title="Most this lookup may spend. Cheapest provider first: Hunter $0.0245 and Apollo $0.026, charged only on a hit.">
      {BUDGETS.map((b) => (
        <option key={b.usd} value={b.usd}>
          {b.label}
        </option>
      ))}
    </select>
  );
}

/** Small reachability badges: which channels we have for this lead. */
function ContactIcons({ lead }: { lead: Lead }) {
  const c = lead.contactCard;
  const email = c?.email?.address ?? lead.contact?.email;
  const li = c?.linkedin?.url ?? lead.contact?.linkedin;
  const x = c?.x?.url ?? lead.contact?.x;
  if (!email && !li && !x) return c ? <span className={s.faint}>reply only</span> : null;
  return (
    <span className={s.reach}>
      {email && <span className={`${s.reachTag} ${c?.email?.verified ? s.reachOk : ''}`} title={email}>✉ email</span>}
      {li && <span className={s.reachTag} title={li}>in</span>}
      {x && <span className={s.reachTag} title={x}>𝕏</span>}
    </span>
  );
}

// ---------------------------------------------------------------------------
// small components
// ---------------------------------------------------------------------------

function ScorePill({ score, title }: { score: number; title?: string }) {
  return (
    <span className={`${s.score} ${score >= 8 ? s.scoreHot : score >= 6 ? s.scoreWarm : ''}`} title={title}>
      {score}
    </span>
  );
}

function VerdictChip({ v, tier }: { v?: string; tier?: number }) {
  const cls = v === 'buyer' ? s.buyer : v === 'evaluator' ? s.evaluator : v === 'creator' ? s.creator : s.noise;
  return (
    <span className={`${s.chip} ${cls}`}>
      {v ?? 'unjudged'}
      {tier ? ` · T${tier}` : ''}
    </span>
  );
}

function SourceTag({ source }: { source: string }) {
  return <span className={s.src}>{SOURCE_LABEL[source] ?? source}</span>;
}

function Meter({ label, used, limit, plain }: { label: string; used: number; limit: number; plain?: boolean }) {
  const pct = limit > 0 ? Math.min(100, (used / limit) * 100) : 0;
  return (
    <div className={s.meter}>
      <div className={s.meterTop}>
        <span>{label}</span>
        <span className={s.tabular}>
          {used}
          <span className={s.faint}> / {limit}</span>
        </span>
      </div>
      <div className={s.meterBar}>
        <div className={`${s.meterFill} ${plain ? '' : pct >= 100 ? s.meterFull : pct >= 75 ? s.meterWarn : ''}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function Notice({ kind, children }: { kind?: 'error' | 'ok'; children: React.ReactNode }) {
  return <div className={`${s.notice} ${kind === 'error' ? s.error : kind === 'ok' ? s.ok : ''}`}>{children}</div>;
}

function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd className={s.kbd}>{children}</kbd>;
}

function Empty({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className={s.empty}>
      <div className={s.emptyTitle}>{title}</div>
      {children && <div className={s.sub}>{children}</div>}
    </div>
  );
}

function Loading() {
  return (
    <div className={s.empty}>
      <span className={s.spinner} />
    </div>
  );
}

/** Leads added per day, 14 days. One series: no legend; hover a bar for the day's numbers. */
function DailyChart({ days }: { days: Overview['daily'] }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 560;
  const H = 150;
  const padL = 26;
  const padB = 22;
  const max = Math.max(4, ...days.map((d) => d.leads));
  const ticks = [0, Math.ceil(max / 2), max];
  const bw = (W - padL) / days.length;
  const barW = Math.max(6, Math.min(18, bw - 8));
  const y = (v: number) => H - padB - (v / max) * (H - padB - 8);
  const total = days.reduce((a, d) => a + d.leads, 0);
  const h = hover !== null ? days[hover] : null;
  return (
    <div className={s.chartWrap}>
      <svg viewBox={`0 0 ${W} ${H}`} className={s.chart} role="img" aria-label={`Leads added per day over 14 days: ${total} in total. ${days.map((d) => `${d.date}: ${d.leads}`).join(', ')}`}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={padL} x2={W} y1={y(t)} y2={y(t)} className={s.gridLine} />
            <text x={padL - 6} y={y(t) + 3} className={s.axisText} textAnchor="end">
              {t}
            </text>
          </g>
        ))}
        {days.map((d, i) => {
          const x = padL + i * bw + (bw - barW) / 2;
          const top = y(d.leads);
          const hgt = H - padB - top;
          return (
            <g key={d.date} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
              <rect x={padL + i * bw} y={0} width={bw} height={H - padB} fill="transparent" />
              {d.leads > 0 && (
                <path
                  d={`M${x},${H - padB} V${top + 4} Q${x},${top} ${x + 4},${top} H${x + barW - 4} Q${x + barW},${top} ${x + barW},${top + 4} V${H - padB} Z`}
                  className={hover === i ? s.barHover : s.bar}
                />
              )}
              {(i % 2 === 1 || days.length <= 7) && (
                <text x={padL + i * bw + bw / 2} y={H - 6} className={s.axisText} textAnchor="middle">
                  {d.date.slice(8)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <div className={s.chartTip} aria-live="polite">
        {h ? (
          <>
            <b>{new Date(`${h.date}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })}</b> · {h.leads} lead{h.leads === 1 ? '' : 's'} added · {h.found} posts found by sweeps
          </>
        ) : (
          <span className={s.faint}>Hover a day for details</span>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// login
// ---------------------------------------------------------------------------

function Login({ onDone }: { onDone: () => void }) {
  const [email, setEmail] = useState('');
  const [msg, setMsg] = useState<{ kind?: 'error' | 'ok'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [admin, setAdmin] = useState('');
  const [approveEmail, setApproveEmail] = useState('');

  async function access(action: 'login' | 'request') {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch('/api/access', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, email }) });
      const body = await res.json();
      if (action === 'login' && res.ok && body.ok) return onDone();
      if (action === 'request' && body.ok) setMsg({ kind: 'ok', text: 'Request sent. You can sign in once an admin approves it.' });
      else setMsg({ kind: 'error', text: body.error ?? `HTTP ${res.status}` });
    } catch (e) {
      setMsg({ kind: 'error', text: errText(e) });
    } finally {
      setBusy(false);
    }
  }

  async function approve() {
    setMsg(null);
    try {
      const res = await fetch('/api/access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin}` },
        body: JSON.stringify({ action: 'approve', email: approveEmail }),
      });
      const body = await res.json();
      setMsg(body.ok ? { kind: 'ok', text: `${approveEmail} approved.` } : { kind: 'error', text: body.error ?? `HTTP ${res.status}` });
    } catch (e) {
      setMsg({ kind: 'error', text: errText(e) });
    }
  }

  return (
    <div className={s.loginWrap}>
      <div className={s.loginCard}>
        <div className={s.logo}>
          <span className={s.logoDot} /> Sandbox Radar
        </div>
        <h1>Sign in</h1>
        <p className={s.sub}>Buyer signals, judged leads and the AI-sandbox market map for BoxLite. Access is approved per email.</p>
        <div className={s.stack}>
          <div>
            <label className={s.label} htmlFor="email">
              Work email
            </label>
            <input id="email" className={`${s.input} ${s.full}`} type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@company.com" onKeyDown={(e) => e.key === 'Enter' && access('login')} />
          </div>
          <div className={s.row}>
            <button className={`${s.btn} ${s.primary}`} disabled={busy || !email.trim()} onClick={() => access('login')}>
              Sign in
            </button>
            <button className={s.btn} disabled={busy || !email.trim()} onClick={() => access('request')}>
              Request access
            </button>
          </div>
          {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
          <details className={s.details}>
            <summary>Admin: approve an email</summary>
            <div className={s.stack} style={{ marginTop: 10 }}>
              <input className={s.input} type="password" placeholder="ADMIN_SECRET" value={admin} onChange={(e) => setAdmin(e.target.value)} />
              <input className={s.input} type="email" placeholder="email to approve" value={approveEmail} onChange={(e) => setApproveEmail(e.target.value)} />
              <button className={s.btn} disabled={!admin || !approveEmail} onClick={approve}>
                Approve
              </button>
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// overview
// ---------------------------------------------------------------------------

function OverviewTab({ data, onOpenLead, onGo, onSweep, sweeping }: { data: Overview | null; onOpenLead: (l: Lead) => void; onGo: (tab: TabId) => void; onSweep: () => void; sweeping: boolean }) {
  if (!data) return <Loading />;
  const v = data.byVerdict;
  const leads7 = data.daily.slice(-7).reduce((a, d) => a + d.leads, 0);
  return (
    <div className={s.grid}>
      {data.inbox.size > 0 && (
        <button className={s.callout} onClick={() => onGo('inbox')}>
          <div>
            <div className={s.calloutTitle}>
              {data.inbox.size} posts waiting in your inbox
              {data.inbox.top > 0 && <span className={s.calloutHot}> · {data.inbox.top} high priority</span>}
            </div>
            <div className={s.sub}>Judge them with the keyboard (about 3 seconds each), or ask your AI to clear the inbox.</div>
          </div>
          <span className={`${s.btn} ${s.primary}`}>Open inbox →</span>
        </button>
      )}

      <div className={s.kpis}>
        <Kpi label="Peak leads" value={data.totals.peak} hint="score 8+" />
        <Kpi label="Buyers" value={v.buyer ?? 0} hint="stated a current need" tone="green" />
        <Kpi label="Evaluators" value={v.evaluator ?? 0} hint="comparing or building" tone="blue" />
        <Kpi label="Added, 7 days" value={leads7} hint={`${data.totals.judged} posts judged in total`} />
        <Kpi label="With email" value={data.totals.withEmail} hint="ready to contact" />
        <Kpi label="Outbox" value={data.outbox.pending} hint="waiting for approval" />
      </div>

      <div className={s.two}>
        <div className={s.panel}>
          <div className={s.panelHead}>
            <div>
              <h2>Leads added per day</h2>
              <div className={s.sub}>Last 14 days, buyers and evaluators you or your AI saved</div>
            </div>
          </div>
          <DailyChart days={data.daily} />
        </div>

        <div className={s.panel}>
          <div className={s.panelHead}>
            <h2>Sweep</h2>
            <button className={`${s.btn} ${s.small}`} disabled={sweeping} onClick={onSweep}>
              {sweeping ? <span className={s.spinner} /> : 'Run now'}
            </button>
          </div>
          {data.lastSweep ? (
            <div className={s.kv} style={{ marginTop: 0 }}>
              <div>Last run</div>
              <div>{ago(data.lastSweep.at)}</div>
              <div>Result</div>
              <div>
                {data.lastSweep.added} new of {data.lastSweep.found} found
              </div>
              <div>Cost</div>
              <div>
                ${data.lastSweep.spentUsd.toFixed(2)} · {data.lastSweep.calls} calls, {data.lastSweep.cached} cached
              </div>
            </div>
          ) : (
            <div className={s.sub} style={{ marginBottom: 10 }}>
              Not run yet. A sweep searches 20 buyer phrases on every free source and fills the inbox. $0.
            </div>
          )}
          <Meter label="Monid social, this hour" used={data.usage.social.hour} limit={data.usage.social.limitHour} />
          <Meter label="Monid social, 24 h" used={data.usage.social.day} limit={data.usage.social.limitDay} />
          <Meter label="Work emails, 24 h" used={data.usage.people['/free/people/enrich']?.day ?? 0} limit={data.usage.people['/free/people/enrich']?.limitDay ?? 29} />
          <div className={s.faint} style={{ marginTop: 8 }}>
            Spent ${data.spentUsd.toFixed(4)} · Monid wallet {data.walletUsd === null ? 'not connected' : `$${data.walletUsd.toFixed(2)}`}
          </div>
        </div>
      </div>

      <div className={s.panel}>
        <div className={s.panelHead}>
          <h2>Peak leads</h2>
          <button className={`${s.btn} ${s.small}`} onClick={() => onGo('leads')}>
            All leads
          </button>
        </div>
        {data.peak.length === 0 ? (
          <Empty title="No peak leads yet">Run a sweep and judge the inbox.</Empty>
        ) : (
          <div className={s.feed}>
            {data.peak.map((l) => (
              <button key={l.id} className={s.feedItem} onClick={() => onOpenLead(l)}>
                <ScorePill score={l.intentScore} />
                <div className={s.feedBody}>
                  <div className={s.meta}>
                    <VerdictChip v={l.verdict} tier={l.tier} />
                    <SourceTag source={l.source} />
                    <span>{l.author}</span>
                    <span className={s.dot}>·</span>
                    <span>{ago(l.postedAt ?? l.createdAt)}</span>
                  </div>
                  <div className={s.feedTitle}>{l.title}</div>
                  <div className={s.clamp}>{l.intentReason}</div>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function Kpi({ label, value, hint, tone }: { label: string; value: number; hint: string; tone?: 'green' | 'blue' }) {
  return (
    <div className={s.kpi}>
      <div className={s.kpiLabel}>{label}</div>
      <div className={`${s.kpiValue} ${tone === 'green' ? s.toneGreen : tone === 'blue' ? s.toneBlue : ''}`}>{value}</div>
      <div className={s.kpiHint}>{hint}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// inbox (triage)
// ---------------------------------------------------------------------------

const VERDICT_KEYS: Record<string, Verdict> = { b: 'buyer', e: 'evaluator', c: 'creator', n: 'noise' };

function InboxTab({ config, notify, onChanged }: { config: AppConfig | null; notify: Notify; onChanged: () => void }) {
  const [items, setItems] = useState<InboxItem[] | null>(null);
  const [filter, setFilter] = useState<string>('');
  const [sel, setSel] = useState(0);
  const [tier, setTier] = useState(1);
  const [reason, setReason] = useState('');
  const [done, setDone] = useState(0);
  const [showSearch, setShowSearch] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const r = await getView<{ items: InboxItem[] }>('inbox');
      setItems(r.items);
    } catch (e) {
      notify(errText(e), 'error');
    }
  }, [notify]);

  useEffect(() => {
    load();
  }, [load]);

  const shown = useMemo(() => (items ?? []).filter((i) => !filter || sourceKey(i) === filter), [items, filter]);
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const i of items ?? []) c[sourceKey(i)] = (c[sourceKey(i)] ?? 0) + 1;
    return c;
  }, [items]);
  const cur = shown[Math.min(sel, shown.length - 1)];

  useEffect(() => {
    setReason('');
    setTier(cur?.source === 'github' ? 3 : 1);
  }, [cur?.url]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    listRef.current?.querySelector(`[data-sel="1"]`)?.scrollIntoView({ block: 'nearest' });
  }, [sel, filter]);

  const judge = useCallback(
    async (item: InboxItem, verdict: Verdict) => {
      const positive = verdict === 'buyer' || verdict === 'evaluator';
      const auto = verdict === 'creator' ? 'Makes content about sandboxes.' : verdict === 'noise' ? 'No sandbox need in the post.' : `Judged by hand: ${item.why.join(', ') || item.title.slice(0, 80)}.`;
      // Optimistic: drop it from the list now, restore it if the save fails.
      setItems((xs) => (xs ?? []).filter((x) => x.url !== item.url));
      setDone((d) => d + 1);
      try {
        await act('save_verdicts', {
          verdicts: [
            {
              url: item.url,
              verdict,
              tier: positive ? tier : undefined,
              score: positive ? rubricScore(tier, item.postedAt) : 0,
              reason: reason.trim() || auto,
              source: item.source,
              author: item.author,
              title: item.title,
              snippet: item.text,
              posted_at: item.postedAt,
              judged_by: 'human',
            },
          ],
        });
        if (positive) {
          notify(`Saved ${item.author || 'lead'} as ${verdict}`, 'ok');
          onChanged();
        }
      } catch (e) {
        setItems((xs) => [item, ...(xs ?? [])]);
        setDone((d) => d - 1);
        notify(errText(e), 'error');
      }
    },
    [tier, reason, notify, onChanged]
  );

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (isTyping() || e.metaKey || e.ctrlKey || e.altKey || !cur) return;
      const k = e.key.toLowerCase();
      if (k === 'j' || e.key === 'ArrowDown') {
        e.preventDefault();
        setSel((i) => Math.min(i + 1, shown.length - 1));
      } else if (k === 'k' || e.key === 'ArrowUp') {
        e.preventDefault();
        setSel((i) => Math.max(i - 1, 0));
      } else if (k === 'o') {
        window.open(cur.url, '_blank', 'noopener');
      } else if (/^[1-5]$/.test(k)) {
        setTier(Number(k));
      } else if (VERDICT_KEYS[k]) {
        e.preventDefault();
        judge(cur, VERDICT_KEYS[k]);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cur, shown.length, judge]);

  if (!items) return <Loading />;

  const filters = ['', 'launch_threads', 'hackernews', 'reddit', 'x', 'github', 'linkedin', 'competitors'].filter((f) => !f || counts[f]);

  return (
    <div className={s.grid}>
      <div className={s.toolbar}>
        <div className={s.segmented}>
          {filters.map((f) => (
            <button key={f || 'all'} className={`${s.seg} ${filter === f ? s.segOn : ''}`} onClick={() => { setFilter(f); setSel(0); }}>
              {f ? SOURCE_LABEL[f] : 'All'}
              <span className={s.count}>{f ? counts[f] : items.length}</span>
            </button>
          ))}
        </div>
        <div className={s.row}>
          {done > 0 && <span className={s.faint}>{done} judged this session</span>}
          <button className={`${s.btn} ${s.small}`} onClick={() => setShowSearch((v) => !v)}>
            {showSearch ? 'Close search' : 'Custom search'}
          </button>
        </div>
      </div>

      {showSearch && <CustomSearch config={config} notify={notify} onAdded={load} />}

      {shown.length === 0 ? (
        <div className={s.panel}>
          <Empty title={items.length ? 'Nothing in this filter' : 'Inbox zero'}>
            {items.length ? 'Pick another source.' : 'Run a sweep (top right) to find new posts. Repeat runs within 3 hours come from cache.'}
          </Empty>
        </div>
      ) : (
        <div className={s.triage}>
          <div className={s.queue} ref={listRef}>
            {shown.map((i, idx) => (
              <button key={i.url} data-sel={idx === sel ? '1' : '0'} className={`${s.qItem} ${idx === sel ? s.qOn : ''}`} onClick={() => setSel(idx)}>
                <span className={`${s.prio} ${i.priority >= 6 ? s.prioHot : i.priority >= 4 ? s.prioWarm : ''}`}>{i.priority}</span>
                <span className={s.qBody}>
                  <span className={s.qTitle}>{i.title || '(untitled)'}</span>
                  <span className={s.qMeta}>
                    {SHORT_SOURCE[sourceKey(i)] ?? i.source} · {i.author || 'unknown'} · {ago(i.postedAt)}
                  </span>
                </span>
              </button>
            ))}
          </div>

          {cur && (
            <div className={`${s.panel} ${s.focus}`}>
              <div className={s.meta}>
                <SourceTag source={sourceKey(cur)} />
                <span>{cur.author || 'unknown'}</span>
                <span className={s.dot}>·</span>
                <span>{ago(cur.postedAt)}</span>
                {cur.context && (
                  <>
                    <span className={s.dot}>·</span>
                    <span className={s.ellipsis}>{cur.context.slice(0, 80)}</span>
                  </>
                )}
              </div>
              <a className={s.focusTitle} href={cur.url} target="_blank" rel="noreferrer">
                {cur.title || '(untitled)'} ↗
              </a>
              {cur.why.length > 0 && (
                <div className={s.row} style={{ gap: 6, margin: '8px 0 4px' }}>
                  <span className={s.faint}>Triage {cur.priority}/10:</span>
                  {cur.why.map((w) => (
                    <span key={w} className={s.chip}>
                      {w}
                    </span>
                  ))}
                </div>
              )}
              {cur.text && cur.text !== cur.title && <div className={s.focusText}>{cur.text}</div>}
              <div className={s.faint} style={{ marginTop: 8 }}>
                Found by “{cur.phrase}”
                {cur.likes || cur.comments ? ` · ${cur.likes ?? 0} likes, ${cur.comments ?? 0} comments` : ''}
              </div>

              <div className={s.judgeBox}>
                <div className={s.row} style={{ gap: 6 }}>
                  <span className={s.label} style={{ margin: 0 }}>
                    Tier if buyer/evaluator
                  </span>
                  {[1, 2, 3, 4, 5].map((t) => (
                    <button key={t} className={`${s.tierBtn} ${tier === t ? s.tierOn : ''}`} onClick={() => setTier(t)} title={TIER_LABEL[t]}>
                      {t}
                    </button>
                  ))}
                  <span className={s.faint}>{TIER_LABEL[tier]} · score {rubricScore(tier, cur.postedAt)}</span>
                </div>
                <input className={`${s.input} ${s.full}`} placeholder="Reason (optional): quote their words" value={reason} onChange={(e) => setReason(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && (e.target as HTMLInputElement).blur()} />
                <div className={s.verdicts}>
                  <button className={`${s.vbig} ${s.vBuyer}`} onClick={() => judge(cur, 'buyer')}>
                    Buyer <Kbd>B</Kbd>
                  </button>
                  <button className={`${s.vbig} ${s.vEval}`} onClick={() => judge(cur, 'evaluator')}>
                    Evaluator <Kbd>E</Kbd>
                  </button>
                  <button className={`${s.vbig} ${s.vCreator}`} onClick={() => judge(cur, 'creator')}>
                    Creator <Kbd>C</Kbd>
                  </button>
                  <button className={`${s.vbig} ${s.vNoise}`} onClick={() => judge(cur, 'noise')}>
                    Noise <Kbd>N</Kbd>
                  </button>
                </div>
                <div className={s.faint}>
                  <Kbd>J</Kbd>/<Kbd>K</Kbd> move · <Kbd>1</Kbd>–<Kbd>5</Kbd> tier · <Kbd>O</Kbd> open post · creators are blocked for good, noise only hides the post
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function CustomSearch({ config, notify, onAdded }: { config: AppConfig | null; notify: Notify; onAdded: () => void }) {
  const [phrases, setPhrases] = useState('');
  const [sources, setSources] = useState<Source[]>(['hackernews', 'github', 'reddit', 'x']);
  const [days, setDays] = useState(30);
  const [maxUsd, setMaxUsd] = useState(0.01);
  const [busy, setBusy] = useState(false);

  async function run() {
    setBusy(true);
    try {
      const r = await act<{ added: number; found: number; spentUsd: number; skippedKnown: number }>('find_signals', {
        phrases: phrases.split('\n').map((p) => p.trim()).filter(Boolean),
        sources,
        days,
        limit: 8,
        maxUsd: sources.includes('linkedin') ? maxUsd : 0,
      });
      notify(`${r.added} new posts added to the inbox (${r.skippedKnown} already judged, $${r.spentUsd})`, 'ok');
      onAdded();
    } catch (e) {
      notify(errText(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.panel}>
      <div className={s.searchGrid}>
        <div>
          <label className={s.label}>Phrases, one per line, in buyer words</label>
          <textarea className={s.textarea} rows={4} value={phrases} onChange={(e) => setPhrases(e.target.value)} placeholder={(config?.defaultPhrases ?? []).slice(0, 3).join('\n')} />
        </div>
        <div className={s.stack}>
          <div className={s.row}>
            {(config?.sources ?? ['hackernews', 'github', 'reddit', 'x', 'linkedin']).map((src) => {
              const on = sources.includes(src);
              return (
                <label key={src} className={`${s.toggle} ${on ? s.toggleOn : ''}`}>
                  <input type="checkbox" checked={on} onChange={() => setSources((x) => (on ? x.filter((y) => y !== src) : [...x, src]))} />
                  {SOURCE_LABEL[src]}
                  {src === 'linkedin' ? ` $${config?.linkedinUsd ?? 0.00188}` : ''}
                </label>
              );
            })}
          </div>
          <div className={s.row}>
            <select className={s.select} value={days} onChange={(e) => setDays(Number(e.target.value))}>
              {[7, 14, 30, 60, 90].map((d) => (
                <option key={d} value={d}>
                  Last {d} days
                </option>
              ))}
            </select>
            {sources.includes('linkedin') && (
              <label className={s.row} style={{ gap: 6 }}>
                <span className={s.faint}>Max $</span>
                <input className={s.input} style={{ width: 80 }} type="number" step={0.005} min={0} value={maxUsd} onChange={(e) => setMaxUsd(Number(e.target.value))} />
              </label>
            )}
            <button className={`${s.btn} ${s.primary}`} disabled={busy || !sources.length || !phrases.trim()} onClick={run}>
              {busy ? <span className={s.spinner} /> : 'Search → inbox'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// leads
// ---------------------------------------------------------------------------

const BEST_LABEL: Record<ContactCard['best'], string> = { email: 'Email', linkedin: 'LinkedIn', x: 'X DM', reply: 'Reply on the post' };

function ContactSection({ lead, onChanged, notify }: { lead: Lead; onChanged: () => void; notify: Notify }) {
  const [budget, setBudget] = useState(0.1);
  const [busy, setBusy] = useState(false);
  const c = lead.contactCard;

  async function run() {
    setBusy(true);
    try {
      const r = await act<{ results: Array<{ card: ContactCard }>; spentUsd: number }>('enrich', { index: lead.index, maxUsd: budget });
      const card = r.results[0]?.card;
      notify(card ? `${card.email ? `Email found: ${card.email.address}` : card.linkedin ? 'LinkedIn found' : card.x ? 'X profile found' : 'No direct contact found; reply on the post'} · $${r.spentUsd}` : 'Nothing to enrich', card?.email || card?.linkedin ? 'ok' : undefined);
      onChanged();
    } catch (e) {
      notify(errText(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  const copy = (v: string) => {
    navigator.clipboard?.writeText(v);
    notify('Copied', 'ok');
  };

  return (
    <div className={s.section}>
      <div className={s.panelHead} style={{ marginBottom: 8 }}>
        <div className={s.label} style={{ margin: 0 }}>
          Contact
        </div>
        <div className={s.row} style={{ gap: 6 }}>
          <BudgetSelect value={budget} onChange={setBudget} />
          <button className={`${s.btn} ${s.small} ${c ? '' : s.primary}`} disabled={busy} onClick={run}>
            {busy ? <span className={s.spinner} /> : c ? 'Refresh' : 'Find contact'}
          </button>
        </div>
      </div>

      {!c ? (
        <div className={s.faint}>Finds their name, company, X, LinkedIn and work email. Cheapest provider first (Hunter, Apollo, …), charged only on a hit, within the cap.</div>
      ) : (
        <div className={s.contact}>
          <div className={s.contactWho}>
            <div>
              <div className={s.strong}>{c.name ?? lead.author}</div>
              <div className={s.sub}>{[c.title ?? c.linkedin?.headline, c.company, c.companySize ? `${fmt(c.companySize)} employees` : ''].filter(Boolean).join(' · ') || 'company unknown'}</div>
            </div>
            <span className={`${s.chip} ${c.confidence === 'high' ? s.buyer : c.confidence === 'medium' ? s.evaluator : ''}`} title={c.reasons.join('; ')}>
              identity {c.confidence}
            </span>
          </div>

          <div className={s.best}>
            Best channel: <b>{BEST_LABEL[c.best]}</b>
          </div>

          <div className={s.channels}>
            {c.email && (
              <div className={s.channel}>
                <span className={s.chLabel}>Email</span>
                <span className={s.chValue} title={`via ${c.email.via}`}>
                  {c.email.address}
                </span>
                <span className={s.row} style={{ gap: 4, flexWrap: 'nowrap' }}>
                  <span className={`${s.chip} ${c.email.verified ? s.buyer : ''}`}>{c.email.verified ? 'verified' : 'unverified'}</span>
                  <button className={`${s.btn} ${s.small} ${s.ghost}`} onClick={() => copy(c.email!.address)}>
                    Copy
                  </button>
                </span>
              </div>
            )}
            {c.linkedin && (
              <div className={s.channel}>
                <span className={s.chLabel}>LinkedIn</span>
                <a className={`${s.chValue} ${s.link}`} href={c.linkedin.url} target="_blank" rel="noreferrer">
                  {c.linkedin.url.replace(/^https?:\/\/(www\.)?linkedin\.com/, '')}
                </a>
                <span className={s.faint}>{c.linkedin.match === 'self-linked' ? 'they linked it' : 'name match'}</span>
              </div>
            )}
            {c.x && (
              <div className={s.channel}>
                <span className={s.chLabel}>X</span>
                <a className={`${s.chValue} ${s.link}`} href={c.x.url} target="_blank" rel="noreferrer">
                  @{c.x.handle}
                </a>
                <span className={s.faint}>{c.x.followers !== undefined ? `${fmt(c.x.followers)} followers` : ''}</span>
              </div>
            )}
            {c.website && (
              <div className={s.channel}>
                <span className={s.chLabel}>Website</span>
                <a className={`${s.chValue} ${s.link}`} href={c.website} target="_blank" rel="noreferrer">
                  {c.website.replace(/^https?:\/\//, '')}
                </a>
                <span />
              </div>
            )}
            <div className={s.channel}>
              <span className={s.chLabel}>Reply</span>
              <a className={`${s.chValue} ${s.link}`} href={c.replyOn} target="_blank" rel="noreferrer">
                on their post ↗
              </a>
              <span />
            </div>
          </div>
          {c.x?.bio && <div className={s.bio}>“{c.x.bio}”</div>}

          <details className={s.details}>
            <summary>
              How this was found · ${c.costUsd} · {ago(c.enrichedAt)}
            </summary>
            <ul className={s.steps}>
              {c.steps.map((st, i) => (
                <li key={i}>
                  <span className={s.faint}>{st.step}:</span> {st.result}
                  {st.costUsd ? <b> ${st.costUsd}</b> : null}
                </li>
              ))}
            </ul>
          </details>
        </div>
      )}
    </div>
  );
}

function LeadDrawer({ lead, onChanged, onClose, notify }: { lead: Lead; onChanged: () => void; onClose: () => void; notify: Notify }) {
  const [notes, setNotes] = useState(lead.notes ?? '');
  const [desc, setDesc] = useState('');
  const [people, setPeople] = useState<Person[] | null>(null);
  const [busy, setBusy] = useState('');

  useEffect(() => {
    setNotes(lead.notes ?? '');
    setPeople(null);
    const repoOwner = lead.source === 'github' ? lead.url.split('/')[3] : '';
    setDesc(repoOwner ? `founder or engineering lead at ${repoOwner}` : '');
  }, [lead]);

  async function update(p: Record<string, unknown>, msg = 'Saved') {
    setBusy('update');
    try {
      await act('update_lead', { index: lead.index, ...p });
      notify(msg, 'ok');
      onChanged();
    } catch (e) {
      notify(errText(e), 'error');
    } finally {
      setBusy('');
    }
  }

  async function search() {
    setBusy('people');
    try {
      const r = await act<{ people: Person[] }>('find_people', { description: desc, limit: 6 });
      setPeople(r.people);
    } catch (e) {
      notify(errText(e), 'error');
    } finally {
      setBusy('');
    }
  }

  async function email(p: Person) {
    if (!p.linkedinUrl) return;
    setBusy(p.linkedinUrl);
    try {
      const r = await act<{ email: string | null; verified: boolean }>('get_email', { linkedinUrl: p.linkedinUrl, index: lead.index });
      if (r.email) {
        notify(`${r.email} (${r.verified ? 'verified' : 'unverified'}) saved on this lead`, 'ok');
        onChanged();
      } else notify('No work email found');
    } catch (e) {
      notify(errText(e), 'error');
    } finally {
      setBusy('');
    }
  }

  return (
    <aside className={`${s.panel} ${s.drawer}`}>
      <div className={s.panelHead}>
        <div className={s.row} style={{ gap: 6 }}>
          <ScorePill score={lead.intentScore} />
          <VerdictChip v={lead.verdict} tier={lead.tier} />
          <SourceTag source={lead.source} />
        </div>
        <button className={`${s.btn} ${s.small} ${s.ghost}`} onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
      <a className={s.focusTitle} href={lead.url} target="_blank" rel="noreferrer">
        {lead.title} ↗
      </a>
      <div className={s.kv}>
        <div>Who</div>
        <div>{lead.author || '—'}</div>
        <div>Posted</div>
        <div>{ago(lead.postedAt ?? lead.createdAt)}</div>
        <div>Why</div>
        <div>{lead.intentReason}</div>
        <div>Judged by</div>
        <div>{lead.judgedBy ?? '—'}</div>
      </div>
      {lead.snippet && <div className={`${s.focusText} ${s.clamp6}`}>{lead.snippet}</div>}

      <ContactSection lead={lead} onChanged={onChanged} notify={notify} />

      <div className={s.section}>
        <div className={s.label}>Status</div>
        <div className={s.segmented}>
          {(['new', 'approved', 'skipped'] as const).map((st) => (
            <button key={st} className={`${s.seg} ${lead.status === st ? s.segOn : ''}`} disabled={!!busy} onClick={() => update({ status: st }, st === 'approved' ? 'Marked to contact' : st === 'skipped' ? 'Dropped' : 'Saved')}>
              {st === 'approved' ? 'To contact' : st === 'skipped' ? 'Dropped' : 'New'}
            </button>
          ))}
        </div>
      </div>

      <div className={s.section}>
        <div className={s.label}>Verdict and tier</div>
        <div className={s.row}>
          <select className={s.select} value={lead.verdict ?? ''} onChange={(e) => update({ verdict: e.target.value })}>
            <option value="buyer">Buyer</option>
            <option value="evaluator">Evaluator</option>
          </select>
          <select className={s.select} value={lead.tier ?? ''} onChange={(e) => update({ tier: Number(e.target.value) })}>
            <option value="" disabled>
              Tier
            </option>
            {[1, 2, 3, 4, 5].map((t) => (
              <option key={t} value={t}>
                T{t} {TIER_LABEL[t]}
              </option>
            ))}
          </select>
          <select className={s.select} value={lead.intentScore} onChange={(e) => update({ score: Number(e.target.value) })}>
            {Array.from({ length: 11 }, (_, i) => 10 - i).map((n) => (
              <option key={n} value={n}>
                Score {n}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className={s.section}>
        <div className={s.label}>Notes</div>
        <textarea className={s.textarea} rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="What to say, who to ask, what you learned" />
        {notes !== (lead.notes ?? '') && (
          <button className={`${s.btn} ${s.small}`} style={{ marginTop: 6 }} disabled={!!busy} onClick={() => update({ notes }, 'Notes saved')}>
            Save notes
          </button>
        )}
      </div>

      <div className={s.section}>
        <div className={s.label}>Someone else at their company? · free people search</div>
        <div className={s.row}>
          <input className={s.input} style={{ flex: 1 }} value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="e.g. CTO at Acme AI" onKeyDown={(e) => e.key === 'Enter' && desc.trim() && search()} />
          <button className={s.btn} disabled={!desc.trim() || !!busy} onClick={search}>
            {busy === 'people' ? <span className={s.spinner} /> : 'Search'}
          </button>
        </div>
        {people && people.length === 0 && <div className={s.faint} style={{ marginTop: 8 }}>No match. Try a broader description.</div>}
        {people?.map((p) => (
          <div key={(p.linkedinUrl ?? '') + p.name} className={s.person}>
            <div>
              <div className={s.strong}>{p.name}</div>
              <div className={s.sub}>{[p.title ?? p.headline, p.company, p.location].filter(Boolean).join(' · ')}</div>
            </div>
            <div className={s.row} style={{ gap: 6 }}>
              {p.linkedinUrl && (
                <a className={s.link} href={p.linkedinUrl} target="_blank" rel="noreferrer">
                  LinkedIn
                </a>
              )}
              <button className={`${s.btn} ${s.small}`} disabled={!p.linkedinUrl || !!busy} onClick={() => email(p)}>
                {busy === p.linkedinUrl ? <span className={s.spinner} /> : 'Email'}
              </button>
            </div>
          </div>
        ))}
      </div>
      <div className={s.faint} style={{ marginTop: 14 }}>
        You write the outreach. Keep it about their post and contact few people. Nothing is sent automatically.
      </div>
    </aside>
  );
}

function LeadsTab({ leads, onChanged, openLead, setOpenLead, notify }: { leads: Lead[] | null; onChanged: () => void; openLead: Lead | null; setOpenLead: (l: Lead | null) => void; notify: Notify }) {
  const bulkBudget = 0.5;
  const [bulkBusy, setBulkBusy] = useState(false);
  async function enrichTop() {
    setBulkBusy(true);
    notify('Finding contacts for the top leads without one…');
    try {
      const r = await act<{ enriched: number; spentUsd: number; results: Array<{ card: ContactCard }> }>('enrich', { minScore: 6, limit: 10, maxUsd: bulkBudget });
      const emails = r.results.filter((x) => x.card.email).length;
      const lis = r.results.filter((x) => x.card.linkedin).length;
      notify(r.enriched ? `${r.enriched} leads: ${emails} emails, ${lis} LinkedIn · $${r.spentUsd}` : 'Every lead scoring 6+ already has a recent contact card', 'ok');
      onChanged();
    } catch (e) {
      notify(errText(e), 'error');
    } finally {
      setBulkBusy(false);
    }
  }
  const [verdict, setVerdict] = useState('');
  const [source, setSource] = useState('');
  const [status, setStatus] = useState('open');
  const [minScore, setMinScore] = useState(0);
  const [q, setQ] = useState('');

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (leads ?? []).filter(
      (l) =>
        (!verdict || l.verdict === verdict) &&
        (!source || l.source === source) &&
        (status === 'all' || (status === 'open' ? l.status !== 'skipped' : l.status === status)) &&
        l.intentScore >= minScore &&
        (!needle || `${l.title} ${l.author} ${l.intentReason} ${l.notes ?? ''}`.toLowerCase().includes(needle))
    );
  }, [leads, verdict, source, status, minScore, q]);

  if (!leads) return <Loading />;
  const sources = [...new Set(leads.map((l) => l.source))];

  function exportCsv() {
    downloadCsv(
      `boxlite-leads-${new Date().toISOString().slice(0, 10)}.csv`,
      rows.map((l) => ({ index: l.index, score: l.intentScore, verdict: l.verdict ?? '', tier: l.tier ?? '', source: l.source, author: l.author, title: l.title, reason: l.intentReason, url: l.url, posted: (l.postedAt ?? '').slice(0, 10), status: l.status, name: l.contactCard?.name ?? '', company: l.contactCard?.company ?? '', company_size: l.contactCard?.companySize ?? '', job_title: l.contactCard?.title ?? '', email: l.contactCard?.email?.address ?? l.contact?.email ?? '', email_verified: l.contactCard?.email?.verified ?? '', linkedin: l.contactCard?.linkedin?.url ?? l.contact?.linkedin ?? '', x: l.contactCard?.x?.url ?? l.contact?.x ?? '', best_channel: l.contactCard?.best ?? '', notes: l.notes ?? '' }))
    );
  }

  const live = leads.filter((l) => l.status !== 'skipped');
  const presets: Array<{ id: string; label: string; count: number; on: boolean; apply: () => void }> = [
    { id: 'all', label: 'All leads', count: live.length, on: !verdict && !source && !minScore, apply: () => { setVerdict(''); setSource(''); setMinScore(0); } },
    { id: 'buyers', label: 'Buyers', count: live.filter((l) => l.verdict === 'buyer').length, on: verdict === 'buyer' && !source && !minScore, apply: () => { setVerdict('buyer'); setSource(''); setMinScore(0); } },
    { id: 'peak', label: 'Peak 8+', count: live.filter((l) => l.intentScore >= 8).length, on: minScore === 8 && !verdict && !source, apply: () => { setVerdict(''); setSource(''); setMinScore(8); } },
    { id: 'web', label: 'Competitor customers', count: live.filter((l) => l.source === 'web').length, on: source === 'web', apply: () => { setVerdict(''); setSource('web'); setMinScore(0); } },
    { id: 'hn', label: 'Hacker News', count: live.filter((l) => l.source === 'hackernews').length, on: source === 'hackernews', apply: () => { setVerdict(''); setSource('hackernews'); setMinScore(0); } },
  ];

  return (
    <div className={openLead ? s.split : s.grid}>
      <div className={s.panel}>
        <div className={s.presets}>
          {presets.map((p) => (
            <button key={p.id} className={`${s.preset} ${p.on ? s.presetOn : ''}`} onClick={p.apply}>
              <b>{p.count}</b>
              <span>{p.label}</span>
            </button>
          ))}
        </div>
        <div className={s.panelHead}>
          <h2>
            {rows.length} lead{rows.length === 1 ? '' : 's'}
          </h2>
          <div className={s.row}>
            <input className={s.input} placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} />
            <select className={s.select} value={verdict} onChange={(e) => setVerdict(e.target.value)}>
              <option value="">Any verdict</option>
              <option value="buyer">Buyers</option>
              <option value="evaluator">Evaluators</option>
            </select>
            <select className={s.select} value={source} onChange={(e) => setSource(e.target.value)}>
              <option value="">Any source</option>
              {sources.map((x) => (
                <option key={x} value={x}>
                  {SOURCE_LABEL[x] ?? x}
                </option>
              ))}
            </select>
            <select className={s.select} value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="open">Open</option>
              <option value="approved">To contact</option>
              <option value="new">New</option>
              <option value="skipped">Dropped</option>
              <option value="all">All</option>
            </select>
            <select className={s.select} value={minScore} onChange={(e) => setMinScore(Number(e.target.value))}>
              <option value={0}>Any score</option>
              <option value={6}>6+</option>
              <option value={8}>8+ peak</option>
            </select>
            <button className={`${s.btn} ${s.small}`} disabled={!rows.length} onClick={exportCsv}>
              Export CSV
            </button>
            <span className={s.divider} />
            <button className={`${s.btn} ${s.small} ${s.primary}`} disabled={bulkBusy} onClick={enrichTop} title="Top 10 leads scoring 6+ without a contact card (paid lookups stop at the shared spend cap)">
              {bulkBusy ? <span className={s.spinner} /> : 'Find contacts'}
            </button>
          </div>
        </div>
        {rows.length === 0 ? (
          <Empty title="No leads match" />
        ) : (
          <div className={s.tableWrap}>
            <table className={s.table}>
              <thead>
                <tr>
                  <th>Score</th>
                  <th>Lead</th>
                  <th>Verdict</th>
                  <th>Posted</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((l) => (
                  <tr key={l.id} className={`${s.clickRow} ${openLead?.id === l.id ? s.selected : ''}`} onClick={() => setOpenLead(l)}>
                    <td>
                      <ScorePill score={l.intentScore} />
                    </td>
                    <td style={{ minWidth: 260 }}>
                      <div className={s.strong}>{l.title}</div>
                      <div className={s.clamp}>
                        <span className={s.src}>{SHORT_SOURCE[l.source] ?? l.source}</span> {l.contactCard?.name ?? l.author}
                        {l.contactCard?.company ? ` · ${l.contactCard.company}` : ''}
                        {l.contactCard?.companySize ? ` (${fmt(l.contactCard.companySize)} ppl)` : ''} — {l.intentReason}
                      </div>
                      <ContactIcons lead={l} />
                    </td>
                    <td>
                      <VerdictChip v={l.verdict} tier={l.tier} />
                    </td>
                    <td className={s.faint} style={{ whiteSpace: 'nowrap' }}>
                      {ago(l.postedAt ?? l.createdAt)}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <span className={`${s.chip} ${l.status === 'approved' ? s.buyer : ''}`}>{l.status === 'approved' ? 'to contact' : l.status}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {openLead && <LeadDrawer lead={openLead} onChanged={onChanged} onClose={() => setOpenLead(null)} notify={notify} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// market
// ---------------------------------------------------------------------------

const SEGMENTS: Record<string, string> = {
  core: 'Agent sandbox',
  runtime: 'Runtime / isolation',
  computer: 'Computer-use',
  platform: 'Agent platform',
  local: 'Local-first',
  browser: 'Browser',
  unified: 'Unified API',
  gpu: 'GPU',
  dev: 'Dev environment',
};

function MarketTab({ market, leads, onOpenLead }: { market: Market | null; leads: Lead[] | null; onOpenLead: (l: Lead) => void }) {
  const [q, setQ] = useState('');
  const [seg, setSeg] = useState('');
  const [rel, setRel] = useState('core');
  const [sort, setSort] = useState<'score' | 'stars' | 'starsGained' | 'discordMembers' | 'leadMentions'>('score');
  const [flag, setFlag] = useState('');
  const [open, setOpen] = useState<Company | null>(null);

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (market?.companies ?? [])
      .filter((c) => (!rel || c.relevance === rel) && (!seg || c.segment === seg))
      .filter((c) => !needle || `${c.name} ${c.website} ${c.isolation}`.toLowerCase().includes(needle))
      .filter((c) => !flag || (flag === 'hiring' ? c.openRoles.length > 0 : flag === 'founders' ? c.people.length > 0 : flag === 'oss' ? Boolean(c.repo) : flag === 'mentioned' ? c.leadMentions > 0 : true))
      .sort((a, b) => (b[sort] as number) - (a[sort] as number));
  }, [market, q, seg, rel, sort, flag]);

  if (!market) return <Loading />;
  if (market.error) return <Notice kind="error">{market.error}</Notice>;

  const all = market.companies;
  const segs = [...new Set(all.map((c) => c.segment))].filter(Boolean);
  const byIndex = new Map((leads ?? []).map((l) => [l.index, l]));
  const named = all.filter((c) => c.leadMentions > 0).sort((a, b) => b.leadMentions - a.leadMentions).slice(0, 6);

  return (
    <div className={s.grid}>
      <div className={s.kpis}>
        <Kpi label="Companies tracked" value={all.length} hint={`${all.filter((c) => c.relevance === 'core').length} core sandbox players`} />
        <Kpi label="Open source" value={all.filter((c) => c.repo).length} hint="public repo" />
        <Kpi label="Hiring" value={all.filter((c) => c.openRoles.length).length} hint="open roles listed" />
        <Kpi label="Founders known" value={all.filter((c) => c.people.length).length} hint="YC pages, maintainers" />
        <Kpi label="Named by buyers" value={named.length ? all.filter((c) => c.leadMentions).length : 0} hint="in your judged leads" />
      </div>

      {named.length > 0 && (
        <div className={s.panel}>
          <div className={s.panelHead}>
            <div>
              <h2>Competitors your leads talk about</h2>
              <div className={s.sub}>What people say about each one: use it to pick your angle</div>
            </div>
          </div>
          <div className={s.compGrid}>
            {named.map((c) => (
              <div key={c.id} className={s.compCard}>
                <div className={s.compHead}>
                  <span className={s.strong}>{c.name.replace(/\s*\(.*\)/, '')}</span>
                  <span className={`${s.chip} ${s.buyer}`}>{c.leadMentions}</span>
                </div>
                {c.mentionedBy.slice(0, 3).map((i) => {
                  const l = byIndex.get(i);
                  return l ? (
                    <button key={i} className={s.compLead} onClick={() => onOpenLead(l)}>
                      <ScorePill score={l.intentScore} />
                      <span className={s.ellipsis}>{l.title}</span>
                    </button>
                  ) : null;
                })}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className={open ? s.split : s.grid}>
        <div className={s.panel}>
          <div className={s.panelHead}>
            <div>
              <h2>{rows.length} companies</h2>
              <div className={s.faint}>Sandbox Radar data · updated {ago(market.generatedAt)}</div>
            </div>
            <div className={s.row}>
              <input className={s.input} placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} />
              <select className={s.select} value={rel} onChange={(e) => setRel(e.target.value)}>
                <option value="core">Core</option>
                <option value="adjacent">Adjacent</option>
                <option value="">Core + adjacent</option>
              </select>
              <select className={s.select} value={seg} onChange={(e) => setSeg(e.target.value)}>
                <option value="">All segments</option>
                {segs.map((x) => (
                  <option key={x} value={x}>
                    {SEGMENTS[x] ?? x}
                  </option>
                ))}
              </select>
              <select className={s.select} value={flag} onChange={(e) => setFlag(e.target.value)}>
                <option value="">Any</option>
                <option value="mentioned">Named by leads</option>
                <option value="hiring">Hiring</option>
                <option value="founders">Founders known</option>
                <option value="oss">Open source</option>
              </select>
              <select className={s.select} value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
                <option value="score">Radar score</option>
                <option value="stars">GitHub stars</option>
                <option value="starsGained">Stars gained</option>
                <option value="discordMembers">Discord size</option>
                <option value="leadMentions">Lead mentions</option>
              </select>
            </div>
          </div>
          <div className={s.tableWrap} style={{ maxHeight: '68vh' }}>
            <table className={s.table}>
              <thead>
                <tr>
                  <th>Company</th>
                  <th>Segment</th>
                  <th className={s.num}>Stars</th>
                  <th className={s.num}>Discord</th>
                  <th>Hiring</th>
                  <th>People</th>
                  <th className={s.num}>Leads</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 300).map((c) => (
                  <tr key={c.id} className={`${s.clickRow} ${open?.id === c.id ? s.selected : ''}`} onClick={() => setOpen(c)}>
                    <td style={{ minWidth: 180 }}>
                      <div className={s.strong}>{c.name}</div>
                      <div className={s.faint}>{c.website.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '')}</div>
                    </td>
                    <td>
                      <div>{SEGMENTS[c.segment] ?? c.segment}</div>
                      <div className={s.faint}>{c.isolation}</div>
                    </td>
                    <td className={s.num}>
                      {c.stars ? fmt(c.stars) : '—'}
                      {c.starsGained > 0 && <div className={s.faint}>+{c.starsGained}</div>}
                    </td>
                    <td className={s.num}>{c.discordMembers ? fmt(c.discordMembers) : '—'}</td>
                    <td>{c.openRoles.length ? <span className={s.chip}>{c.openRoles.length} roles</span> : <span className={s.faint}>—</span>}</td>
                    <td>{c.people.length ? c.people.slice(0, 2).map((p) => p.name).join(', ') : <span className={s.faint}>—</span>}</td>
                    <td className={s.num}>{c.leadMentions ? <span className={`${s.chip} ${s.buyer}`}>{c.leadMentions}</span> : <span className={s.faint}>0</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rows.length > 300 && <div className={s.faint} style={{ marginTop: 8 }}>Showing 300 of {rows.length}. Narrow the filters to see the rest.</div>}
        </div>

        {open && (
          <aside className={`${s.panel} ${s.drawer}`}>
            <div className={s.panelHead}>
              <h2>{open.name}</h2>
              <button className={`${s.btn} ${s.small} ${s.ghost}`} onClick={() => setOpen(null)} aria-label="Close">
                ✕
              </button>
            </div>
            <div className={s.kv}>
              <div>Website</div>
              <div>
                {open.website ? (
                  <a className={s.link} href={open.website} target="_blank" rel="noreferrer">
                    {open.website.replace(/^https?:\/\//, '')}
                  </a>
                ) : (
                  '—'
                )}
              </div>
              <div>Segment</div>
              <div>
                {SEGMENTS[open.segment] ?? open.segment} ({open.relevance})
              </div>
              <div>Isolation</div>
              <div>{open.isolation || '—'}</div>
              <div>Open source</div>
              <div>
                {open.repo ? (
                  <a className={s.link} href={open.repo} target="_blank" rel="noreferrer">
                    {open.oss || 'repo'}
                  </a>
                ) : (
                  open.oss || '—'
                )}
              </div>
              <div>Stars</div>
              <div>
                {open.stars ? `${fmt(open.stars)} (+${open.starsGained})` : '—'}
                {open.lastPushDays !== null ? ` · pushed ${open.lastPushDays}d ago` : ''}
              </div>
              <div>Community</div>
              <div>
                {open.discord ? (
                  <a className={s.link} href={open.discord} target="_blank" rel="noreferrer">
                    Discord {open.discordMembers ? fmt(open.discordMembers) : ''}
                  </a>
                ) : (
                  '—'
                )}
              </div>
              <div>Social</div>
              <div className={s.row}>
                {open.x && (
                  <a className={s.link} href={open.x} target="_blank" rel="noreferrer">
                    X
                  </a>
                )}
                {open.linkedin && (
                  <a className={s.link} href={open.linkedin} target="_blank" rel="noreferrer">
                    LinkedIn
                  </a>
                )}
                {!open.x && !open.linkedin && '—'}
              </div>
              <div>YC / team</div>
              <div>{[open.ycBatch, open.teamSize && `${open.teamSize} people`].filter(Boolean).join(' · ') || '—'}</div>
            </div>
            {open.mentionedBy.length > 0 && (
              <div className={s.section}>
                <div className={s.label}>Leads that mention it</div>
                {open.mentionedBy.map((i) => {
                  const l = byIndex.get(i);
                  return l ? (
                    <button key={i} className={s.compLead} onClick={() => onOpenLead(l)}>
                      <ScorePill score={l.intentScore} />
                      <span className={s.ellipsis}>{l.title}</span>
                    </button>
                  ) : null;
                })}
              </div>
            )}
            {open.people.length > 0 && (
              <div className={s.section}>
                <div className={s.label}>People</div>
                {open.people.map((p) => (
                  <div key={p.name} className={s.person}>
                    <div>
                      <div className={s.strong}>{p.name}</div>
                      <div className={s.sub}>{[p.role, p.confidence && `${p.confidence} confidence`].filter(Boolean).join(' · ')}</div>
                    </div>
                    <div className={s.row} style={{ gap: 8 }}>
                      {p.linkedin && (
                        <a className={s.link} href={p.linkedin} target="_blank" rel="noreferrer">
                          LinkedIn
                        </a>
                      )}
                      {p.x && (
                        <a className={s.link} href={p.x} target="_blank" rel="noreferrer">
                          X
                        </a>
                      )}
                      {p.github && (
                        <a className={s.link} href={p.github} target="_blank" rel="noreferrer">
                          GitHub
                        </a>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {open.openRoles.length > 0 && (
              <div className={s.section}>
                <div className={s.label}>Open roles</div>
                <ul className={s.list}>
                  {open.openRoles.slice(0, 12).map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
                {open.careers && (
                  <a className={s.link} href={open.careers} target="_blank" rel="noreferrer">
                    Careers page ↗
                  </a>
                )}
              </div>
            )}
          </aside>
        )}
      </div>

      {market.activity.length > 0 && (
        <div className={s.panel}>
          <div className={s.panelHead}>
            <h2>Recent market activity</h2>
          </div>
          <div className={s.tableWrap}>
            <table className={s.table}>
              <tbody>
                {market.activity.slice(0, 25).map((a, i) => (
                  <tr key={i}>
                    <td className={s.faint} style={{ whiteSpace: 'nowrap' }}>
                      {a.date}
                    </td>
                    <td>
                      <span className={s.chip}>{a.type}</span>
                    </td>
                    <td className={s.strong} style={{ whiteSpace: 'nowrap' }}>
                      {a.company}
                    </td>
                    <td>
                      {a.url ? (
                        <a className={s.link} href={a.url} target="_blank" rel="noreferrer">
                          {a.text}
                        </a>
                      ) : (
                        a.text
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// accounts
// ---------------------------------------------------------------------------

function AccountsTab({ config, notify }: { config: AppConfig | null; notify: Notify }) {
  const [boards, setBoards] = useState('');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ imports: Signal[] | { error: string }; jobs: Signal[] | { error: string }; boards: string[] } | null>(null);

  async function run() {
    setBusy(true);
    try {
      setRes(await act('accounts', { boards }));
    } catch (e) {
      notify(errText(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  const list = (v: Signal[] | { error: string } | undefined, empty: string) => {
    if (!v) return null;
    if (!Array.isArray(v)) return <Notice>{v.error}</Notice>;
    if (!v.length) return <Empty title={empty} />;
    return (
      <div className={s.feed}>
        {v.map((x) => (
          <a key={x.url} className={s.feedItem} href={x.url} target="_blank" rel="noreferrer">
            <div className={s.feedBody}>
              <div className={s.feedTitle}>{x.title}</div>
              <div className={s.clamp}>{x.snippet}</div>
              <div className={s.faint}>{x.author}</div>
            </div>
          </a>
        ))}
      </div>
    );
  };

  return (
    <div className={s.grid}>
      <div className={s.panel}>
        <div className={s.panelHead}>
          <div>
            <h2>Account signals</h2>
            <div className={s.sub}>Company-level signals: organizations whose public code imports a competitor SDK, and companies hiring for agent-sandbox work.</div>
          </div>
        </div>
        <div className={s.row}>
          <input className={s.input} style={{ flex: 1, minWidth: 220 }} value={boards} onChange={(e) => setBoards(e.target.value)} placeholder="Extra job boards: ashby:acme, greenhouse:example, lever:company" />
          <button className={`${s.btn} ${s.primary}`} disabled={busy} onClick={run}>
            {busy ? <span className={s.spinner} /> : 'Scan accounts'}
          </button>
        </div>
        <div className={s.faint} style={{ marginTop: 8 }}>
          GitHub code search {config?.hasGithubToken ? 'ready' : 'needs GITHUB_TOKEN in .env'} · saved boards: {config?.jobBoards.length ? config.jobBoards.join(', ') : 'none (set JOB_BOARDS or add above)'}
        </div>
      </div>
      {res && (
        <div className={s.two}>
          <div className={s.panel}>
            <div className={s.panelHead}>
              <h2>Using a competitor SDK</h2>
            </div>
            {list(res.imports, 'No organizations found')}
          </div>
          <div className={s.panel}>
            <div className={s.panelHead}>
              <h2>Hiring for sandbox or agent infra</h2>
            </div>
            {list(res.jobs, 'No relevant postings on these boards')}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// outbox
// ---------------------------------------------------------------------------

function OutboxTab({ notify }: { notify: Notify }) {
  const [items, setItems] = useState<OutboxItem[] | null>(null);
  const [leadNames, setLeadNames] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      const r = await getView<{ outbox: OutboxItem[]; leads: Array<{ id: string; index: number; author: string; title: string }> }>('outbox');
      setItems(r.outbox);
      setLeadNames(Object.fromEntries(r.leads.map((l) => [l.id, `#${l.index} ${l.author}`])));
    } catch (e) {
      notify(errText(e), 'error');
    }
  }, [notify]);

  useEffect(() => {
    load();
  }, [load]);

  async function op(id: string, o: string) {
    try {
      await act('outbox', { id, op: o });
      await load();
    } catch (e) {
      notify(errText(e), 'error');
    }
  }

  if (!items) return <Loading />;
  return (
    <div className={s.panel}>
      <div className={s.panelHead}>
        <div>
          <h2>Outbox</h2>
          <div className={s.sub}>Every message waits for you. Approving never sends: you send it yourself, then mark it sent.</div>
        </div>
      </div>
      {items.length === 0 ? (
        <Empty title="Nothing waiting">
          Sequences are created from your AI: <code>sequence_create</code>, then <code>sequence_enroll</code> with lead numbers.
        </Empty>
      ) : (
        <div className={s.stack}>
          {items.map((m) => (
            <div key={m.id} className={s.card}>
              <div className={s.meta}>
                <span className={s.chip}>{m.status.replace('_', ' ')}</span>
                <span className={s.src}>{m.channel}</span>
                <span>{leadNames[m.leadId] ?? m.leadId}</span>
                {m.to && <span>→ {m.to}</span>}
                <span className={s.dot}>·</span>
                <span>due {ago(m.dueAt)}</span>
              </div>
              {m.subject && <div className={s.feedTitle}>{m.subject}</div>}
              <div className={s.focusText}>{m.body}</div>
              {m.blockReason && <div className={s.faint} style={{ marginTop: 6 }}>Blocked: {m.blockReason}</div>}
              <div className={s.row} style={{ marginTop: 10 }}>
                {m.status === 'pending_approval' && (
                  <button className={`${s.btn} ${s.small} ${s.primary}`} onClick={() => op(m.id, 'approve')}>
                    Approve
                  </button>
                )}
                {m.status === 'approved' && (
                  <button className={`${s.btn} ${s.small} ${s.primary}`} onClick={() => op(m.id, 'sent')}>
                    I sent it
                  </button>
                )}
                {m.status === 'blocked' && (
                  <button className={`${s.btn} ${s.small}`} onClick={() => op(m.id, 'retry')}>
                    Retry
                  </button>
                )}
                {['pending_approval', 'approved', 'blocked'].includes(m.status) && (
                  <button className={`${s.btn} ${s.small}`} onClick={() => op(m.id, 'reject')}>
                    Reject
                  </button>
                )}
                <button
                  className={`${s.btn} ${s.small} ${s.ghost}`}
                  onClick={() => {
                    navigator.clipboard?.writeText(m.subject ? `${m.subject}\n\n${m.body}` : m.body);
                    notify('Copied', 'ok');
                  }}
                >
                  Copy
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// connect
// ---------------------------------------------------------------------------

function Snippet({ title, note, code, notify }: { title: string; note?: string; code: string; notify: Notify }) {
  return (
    <div className={s.panel}>
      <div className={s.panelHead}>
        <h2>{title}</h2>
        <button
          className={`${s.btn} ${s.small} ${s.ghost}`}
          onClick={() => {
            navigator.clipboard?.writeText(code);
            notify('Copied', 'ok');
          }}
        >
          Copy
        </button>
      </div>
      {note && <div className={s.sub}>{note}</div>}
      <pre className={s.code}>{code}</pre>
    </div>
  );
}

function ConnectTab({ notify }: { notify: Notify }) {
  const [origin, setOrigin] = useState('https://<your-deploy>');
  useEffect(() => setOrigin(window.location.origin), []);
  const dir = '/ABS/PATH/keiki-radar-agent';
  return (
    <div className={s.grid}>
      <Notice>
        Every AI uses the same tools, the same buyer rubric and the same inbox as this console. Ask it: <b>“Run the peak_leads prompt”</b>. It sweeps, judges the inbox with the rubric, saves the verdicts here and shows you a table.
      </Notice>
      <div className={s.two}>
        <div className={s.grid}>
          <Snippet notify={notify} title="Claude Code" code={`claude mcp add steroidgtm -s user -- npm --prefix ${dir} run -s mcp`} />
          <Snippet notify={notify} title="Gemini CLI · Antigravity · Cursor" note="~/.gemini/settings.json, ~/.gemini/antigravity/mcp_config.json or .cursor/mcp.json" code={JSON.stringify({ mcpServers: { steroidgtm: { command: 'npm', args: ['--prefix', dir, 'run', '-s', 'mcp'] } } }, null, 2)} />
          <Snippet notify={notify} title="Codex CLI" note="~/.codex/config.toml" code={`[mcp_servers.steroidgtm]\ncommand = "npm"\nargs = ["--prefix", "${dir}", "run", "-s", "mcp"]`} />
        </div>
        <div className={s.grid}>
          <Snippet notify={notify} title="ChatGPT · claude.ai (hosted)" note="Connectors → custom MCP server. Needs MCP_SECRET on the deploy. Treat this URL like a password." code={`${origin}/api/mcp?key=<MCP_SECRET>`} />
          <Snippet notify={notify} title="Scheduled sweep (every 6 h, $0)" note="crontab -e on the machine that holds data/" code={`0 */6 * * * cd ${dir} && npm run -s sweep >> data/sweep.log 2>&1`} />
          <Snippet notify={notify} title="Then ask your AI" code={`Run the peak_leads prompt for BoxLite. Clear the inbox, free sources only, then show me the table.`} />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// app
// ---------------------------------------------------------------------------

type TabId = 'overview' | 'inbox' | 'leads' | 'market' | 'accounts' | 'outbox' | 'connect';
const TABS: Array<{ id: TabId; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'inbox', label: 'Inbox' },
  { id: 'leads', label: 'Leads' },
  { id: 'market', label: 'Market' },
  { id: 'accounts', label: 'Accounts' },
  { id: 'outbox', label: 'Outbox' },
  { id: 'connect', label: 'Connect AI' },
];

export default function ConsolePage() {
  const [auth, setAuth] = useState<'checking' | 'in' | 'out'>('checking');
  const [tab, setTab] = useState<TabId>('overview');
  const [overview, setOverview] = useState<Overview | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [leads, setLeads] = useState<Lead[] | null>(null);
  const [market, setMarket] = useState<Market | null>(null);
  const [openLead, setOpenLead] = useState<Lead | null>(null);
  const [toasts, setToasts] = useState<Array<{ id: number; text: string; kind?: 'ok' | 'error' }>>([]);
  const [sweeping, setSweeping] = useState(false);
  const [inboxKey, setInboxKey] = useState(0);

  const notify: Notify = useCallback((text, kind) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-2), { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 6000 : 2800);
  }, []);

  const guard = useCallback(
    async (fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (e) {
        if (e instanceof Unauthorized) setAuth('out');
        else notify(errText(e), 'error');
      }
    },
    [notify]
  );

  const refresh = useCallback(async () => {
    await guard(async () => {
      const [o, l] = await Promise.all([getView<Overview>('overview'), getView<{ leads: Lead[] }>('leads')]);
      setOverview(o);
      setLeads(l.leads);
      setOpenLead((cur) => (cur ? (l.leads.find((x) => x.id === cur.id) ?? null) : null));
      setAuth('in');
    });
  }, [guard]);

  const go = useCallback((t: TabId) => {
    setTab(t);
    window.history.replaceState(null, '', `?tab=${t}`);
  }, []);

  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t && TABS.some((x) => x.id === t)) setTab(t as TabId);
    refresh();
    guard(async () => setConfig(await getView<AppConfig>('config')));
  }, [refresh, guard]);

  useEffect(() => {
    if (tab === 'market' && !market && auth === 'in') guard(async () => setMarket(await getView<Market>('market')));
  }, [tab, market, auth, guard]);

  async function runSweep() {
    setSweeping(true);
    notify('Sweep started: 20 phrases on every free source, about 2 minutes');
    await guard(async () => {
      const r = await act<{ log: SweepLog; inboxSize: number; problems: string[] }>('sweep');
      notify(`Sweep done: ${r.log.added} new posts, inbox ${r.inboxSize}${r.problems.length ? ` (${r.problems.length} sources limited)` : ''}`, 'ok');
      setInboxKey((k) => k + 1);
      await refresh();
    });
    setSweeping(false);
  }

  if (auth === 'checking')
    return (
      <div className={s.root}>
        <div style={{ paddingTop: 120 }}>
          <Loading />
        </div>
      </div>
    );
  if (auth === 'out')
    return (
      <div className={s.root}>
        <Login
          onDone={() => {
            setAuth('checking');
            refresh();
          }}
        />
      </div>
    );

  const counts: Partial<Record<TabId, number>> = {
    inbox: overview?.inbox.size || undefined,
    leads: leads?.filter((l) => l.status !== 'skipped').length,
    outbox: overview?.outbox.pending || undefined,
  };

  return (
    <div className={s.root}>
      <header className={s.topbar}>
        <div className={s.topInner}>
          <div className={s.logo}>
            <span className={s.logoDot} /> Sandbox Radar
            <span className={s.logoSub}>for BoxLite</span>
          </div>
          <nav className={s.tabs}>
            {TABS.map((t) => (
              <button key={t.id} className={`${s.tab} ${tab === t.id ? s.tabActive : ''}`} onClick={() => go(t.id)}>
                {t.label}
                {counts[t.id] ? <span className={s.count}>{counts[t.id]}</span> : null}
              </button>
            ))}
          </nav>
          <div className={s.topActions}>
            {overview?.lastSweep && <span className={s.faint}>swept {ago(overview.lastSweep.at)}</span>}
            <button className={`${s.btn} ${s.primary} ${s.small}`} disabled={sweeping} onClick={runSweep}>
              {sweeping ? (
                <>
                  <span className={s.spinner} /> Sweeping
                </>
              ) : (
                'Sweep now'
              )}
            </button>
          </div>
        </div>
      </header>

      <main className={s.shell}>
        {tab === 'overview' && (
          <OverviewTab
            data={overview}
            onGo={go}
            onSweep={runSweep}
            sweeping={sweeping}
            onOpenLead={(l) => {
              setOpenLead(l);
              go('leads');
            }}
          />
        )}
        {tab === 'inbox' && <InboxTab key={inboxKey} config={config} notify={notify} onChanged={refresh} />}
        {tab === 'leads' && <LeadsTab leads={leads} onChanged={refresh} openLead={openLead} setOpenLead={setOpenLead} notify={notify} />}
        {tab === 'market' && (
          <MarketTab
            market={market}
            leads={leads}
            onOpenLead={(l) => {
              setOpenLead(l);
              go('leads');
            }}
          />
        )}
        {tab === 'accounts' && <AccountsTab config={config} notify={notify} />}
        {tab === 'outbox' && <OutboxTab notify={notify} />}
        {tab === 'connect' && <ConnectTab notify={notify} />}
      </main>

      <div className={s.toasts} aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`${s.toast} ${t.kind === 'error' ? s.toastErr : t.kind === 'ok' ? s.toastOk : ''}`}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}
