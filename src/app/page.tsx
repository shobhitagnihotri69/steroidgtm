'use client';

/**
 * Landing page. Live numbers come from /api/state (the same shared, seeded pipeline as /secret, /simulator and
 * /console; public callers get the sanitized snapshot). The Command Center that used to live here is at /console.
 */
import { useCallback, useEffect, useState } from 'react';
import type { SignalLead } from '@/lib/types';
import s from './landing.module.css';

/** Lead as stored after save_leads: SignalLead plus the AI verdict (mirrors JudgedLead in src/lib/tools.ts). */
type Lead = SignalLead & { verdict?: 'buyer' | 'evaluator' | 'creator' | 'noise'; tier?: number };

interface Stats {
  total: number;
  peak: number;
  buyers: number;
  evaluators: number;
  judged: number;
  lastScanAt?: string;
}

/** Same rules as the /secret overview: skipped leads don't count, peak = score >= 8 (the 80% gate). */
function computeStats(leads: Lead[], lastScanAt?: string): Stats {
  const live = leads.filter((l) => l.status !== 'skipped');
  return {
    total: live.length,
    peak: live.filter((l) => (l.intentScore ?? 0) >= 8).length,
    buyers: live.filter((l) => l.verdict === 'buyer').length,
    evaluators: live.filter((l) => l.verdict === 'evaluator').length,
    judged: leads.filter((l) => l.verdict).length,
    lastScanAt,
  };
}

const STEPS: Array<{ title: string; tag: string; points: string[] }> = [
  {
    title: 'Monid',
    tag: '$0-first signals + waterfall',
    points: ['Hacker News, GitHub, Reddit, X for $0', 'Paid sources only inside your max_usd', 'Cached and quota-aware'],
  },
  {
    title: 'Any AI Judge',
    tag: 'Rubric scoring + 80% gate',
    points: ['Claude, Gemini, Codex, Cursor via MCP', 'buyer / evaluator / creator / noise', 'Only score ≥ 8/10 moves on'],
  },
  {
    title: 'Enrich',
    tag: 'Verified email / LinkedIn / X',
    points: ['Cheapest provider first', 'Billed only on a hit', 'Low-confidence identities blocked'],
  },
  {
    title: 'Keiki iMessage',
    tag: 'Text it like a teammate',
    points: ['👍 tapback when it gets your command', 'Typing indicator while it works', 'Nothing sends without your approval'],
  },
];

export default function Landing() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mcpUrl, setMcpUrl] = useState('/api/mcp');
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      const data = (await res.json()) as { leads?: Lead[]; lastScanAt?: string; error?: string };
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      setStats(computeStats(data.leads ?? [], data.lastScanAt));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    setMcpUrl(`${window.location.origin}/api/mcp`);
    void load();
    const id = window.setInterval(() => void load(), 60_000);
    return () => window.clearInterval(id);
  }, [load]);

  const copyMcp = async () => {
    try {
      await navigator.clipboard.writeText(mcpUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked: the URL is still visible to select by hand */
    }
  };

  const kpi = (label: string, value: number | undefined, hint: string, tone?: string) => (
    <div className={s.kpi}>
      <div className={s.kpiLabel}>{label}</div>
      <div className={`${s.kpiValue} ${tone ?? ''}`}>{value === undefined ? <span className={s.skeleton} aria-label="loading" /> : value}</div>
      <div className={s.kpiHint}>{hint}</div>
    </div>
  );

  return (
    <div className={s.root}>
      <header className={s.topbar}>
        <div className={s.topInner}>
          <a href="/" className={s.logo}>
            <span className={s.logoDot} />
            SteroidGTM
          </a>
          <nav className={s.nav}>
            <a className={s.navLink} href="#pipeline">Pipeline</a>
            <a className={s.navLink} href="#how">How it works</a>
            <a className={s.navLink} href="/simulator">Simulator</a>
            <a className={s.navLink} href="/console">Console</a>
            <a className={s.navLink} href="/secret">Sandbox Radar →</a>
          </nav>
        </div>
      </header>

      <main className={s.shell}>
        {/* ---------- hero ---------- */}
        <section className={s.hero}>
          <span className={s.eyebrow}>
            <span className={s.pulse} />
            Live pipeline · built on Keiki + Monid
          </span>
          <h1 className={s.title}>
            SteroidGTM: <span className={s.titleAccent}>the GTM agent you text.</span>
          </h1>
          <p className={s.lede}>
            Text it a product. It finds people asking for it in their own words, has <b>any AI</b> judge them against your
            rubric, enriches the ones worth reaching, and drafts the message. <b>Discovery starts at $0</b>, each enriched
            contact costs <b>cents</b>, and nothing is sent until you approve it.
          </p>
          <div className={s.ctaRow}>
            <a className={`${s.btn} ${s.primary}`} href="/secret">Open Sandbox Radar →</a>
            <a className={s.btn} href="/simulator">Try the iMessage simulator</a>
          </div>
          <div className={s.compare}>
            <div className={`${s.priceCard} ${s.priceWin}`}>
              <div className={s.priceValue}>$0</div>
              <div className={s.priceLabel}>signal discovery (free sources first)</div>
            </div>
            <div className={`${s.priceCard} ${s.priceWin}`}>
              <div className={s.priceValue}>$0.0x</div>
              <div className={s.priceLabel}>per enriched contact, billed on a hit</div>
            </div>
            <div className={`${s.priceCard} ${s.priceOld}`}>
              <div className={s.priceValue}>$75–$500</div>
              <div className={s.priceLabel}>per seat per month for typical GTM tools</div>
            </div>
          </div>
        </section>

        {/* ---------- live stats ---------- */}
        <section id="pipeline" className={s.section}>
          <div className={s.sectionHead}>
            <h2>Live pipeline</h2>
            <span className={s.faint}>
              From <code>/api/state</code>
              {stats?.lastScanAt ? ` · last scan ${new Date(stats.lastScanAt).toLocaleString()}` : ''}
            </span>
          </div>
          <div className={s.kpis}>
            {kpi('Total leads', stats?.total, 'active, not skipped')}
            {kpi('Peak leads', stats?.peak, 'score ≥ 8/10', s.toneAccent)}
            {kpi('Buyers', stats?.buyers, 'stated, current need', s.toneGreen)}
            {kpi('Evaluators', stats?.evaluators, 'comparing or building', s.toneTeal)}
            {kpi('Judged', stats?.judged, 'verdicts saved by an AI')}
          </div>
          {error && <div className={s.notice}>Couldn’t load live stats ({error}). The pipeline is still browsable in Sandbox Radar.</div>}
        </section>

        {/* ---------- architecture ---------- */}
        <section id="how" className={s.section}>
          <div className={s.sectionHead}>
            <h2>How it works</h2>
            <span className={s.sub}>Four steps, one shared pipeline. Every AI and every screen sees the same leads.</span>
          </div>
          <div className={s.flow}>
            {STEPS.map((st, i) => (
              <FlowStep key={st.title} n={i + 1} step={st} last={i === STEPS.length - 1} />
            ))}
          </div>
        </section>

        {/* ---------- CTAs ---------- */}
        <section className={s.section}>
          <div className={s.sectionHead}>
            <h2>Open it</h2>
          </div>
          <div className={s.cards}>
            <a className={`${s.card} ${s.cardHot}`} href="/secret">
              <span className={s.cardTitle}>Sandbox Radar <span aria-hidden>→</span></span>
              <span className={s.cardPath}>/secret</span>
              <span className={s.cardBody}>Inbox triage, judged leads, contacts and the competitor market, all in one place.</span>
            </a>
            <a className={s.card} href="/simulator">
              <span className={s.cardTitle}>iMessage Simulator <span aria-hidden>→</span></span>
              <span className={s.cardPath}>/simulator</span>
              <span className={s.cardBody}>Text the agent in your browser, the same way you would over Keiki iMessage.</span>
            </a>
            <a className={s.card} href="/console">
              <span className={s.cardTitle}>Command Console <span aria-hidden>→</span></span>
              <span className={s.cardPath}>/console</span>
              <span className={s.cardBody}>Providers, auto-ICP, sequences with A/B tests, and the approval queue.</span>
            </a>
            <div className={s.card}>
              <span className={s.cardTitle}>MCP Endpoint</span>
              <span className={s.cardPath}>/api/mcp</span>
              <span className={s.cardBody}>Connect Claude, Gemini, Codex or Cursor. Your AI is the judge.</span>
              <div className={s.mcpRow}>
                <span className={s.mcpUrl} title={mcpUrl}>{mcpUrl}</span>
                <button type="button" className={s.copy} onClick={() => void copyMcp()}>
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>
          </div>
        </section>

        <footer className={s.footer}>
          <span>SteroidGTM · open-source GTM agent on Keiki + Monid</span>
          <span>Human-approved outreach only. Nothing is sent automatically.</span>
        </footer>
      </main>
    </div>
  );
}

function FlowStep({ n, step, last }: { n: number; step: (typeof STEPS)[number]; last: boolean }) {
  return (
    <>
      <div className={s.step}>
        <span className={s.stepNum}>{n}</span>
        <span className={s.stepTitle}>{step.title}</span>
        <span className={s.stepTag}>{step.tag}</span>
        <ul className={s.stepList}>
          {step.points.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      </div>
      {!last && (
        <span className={s.arrow} aria-hidden>
          →
        </span>
      )}
    </>
  );
}
