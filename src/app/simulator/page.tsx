'use client';

import { useEffect, useRef, useState } from 'react';
import type { MonidTraceStep, PipelineState } from '@/lib/types';

interface ChatMsg {
  role: 'user' | 'agent';
  text: string;
}

const FLOW: { label: string; cmd: string }[] = [
  { label: '1 · scan', cmd: 'scan' },
  { label: '2 · approve 1', cmd: 'approve 1' },
  { label: '3 · signals e2b.dev', cmd: 'signals e2b.dev' },
  { label: '4 · leads founder at e2b.dev', cmd: 'leads founder at e2b.dev' },
  { label: '5 · enrich stripe.com', cmd: 'enrich stripe.com' },
  { label: '6 · email Patrick Collison stripe.com', cmd: 'email Patrick Collison stripe.com' },
  { label: '7 · research stripe.com', cmd: 'research stripe.com: what did they launch recently' },
  { label: '8 · export', cmd: 'export' },
];
const EXTRA = ['help', 'status', 'enrich 1', 'watch E2B'];
/** Buttons whose command is refused for public visitors (mirrors src/lib/commandPolicy.ts). */
const NEEDS_ACCESS = /^(signals|leads|enrich|email|research|watch)\s/;

const C = {
  bg: '#111827',
  panel: '#0b0f17',
  border: '#1f2937',
  text: '#f9fafb',
  muted: '#9ca3af',
  green: '#34d399',
  red: '#f87171',
  amber: '#fbbf24',
  blue: '#0a84ff',
  grey: '#6b7280',
};

type TraceKind = 'error' | 'demo' | 'paid' | 'free';

function classify(t: MonidTraceStep): TraceKind {
  if (/^Error on/.test(t.summary)) return 'error';
  if (/^\s*\[(demo|sample)\]/i.test(t.summary) || /\[(demo|sample)\]/i.test(t.summary)) return 'demo';
  return t.costUsd > 0 ? 'paid' : 'free';
}

const KIND_STYLE: Record<TraceKind, { border: string; head: string; text: string; opacity: number }> = {
  error: { border: '#7f1d1d', head: C.red, text: '#fecaca', opacity: 1 },
  demo: { border: '#374151', head: C.grey, text: C.grey, opacity: 0.7 },
  paid: { border: '#78350f', head: C.amber, text: '#e5e7eb', opacity: 1 },
  free: { border: '#065f46', head: C.green, text: '#e5e7eb', opacity: 1 },
};

function Badge({ bg, fg, children }: { bg: string; fg: string; children: React.ReactNode }) {
  return (
    <span style={{ background: bg, color: fg, fontSize: 12, fontWeight: 700, padding: '2px 8px', borderRadius: 999, letterSpacing: 0.4 }}>
      {children}
    </span>
  );
}

export default function HomePage() {
  const [messages, setMessages] = useState<ChatMsg[]>([
    {
      role: 'agent',
      text: 'SteroidGTM is ready. Text "scan" to find buyer signals for $0, "status" to see the pipeline, or "help" for every command. Buttons marked 🔒 are paid lookups and need access.',
    },
  ]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [state, setState] = useState<PipelineState | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetch('/api/demo')
      .then((r) => r.json())
      .then((d: PipelineState) => setState(d))
      .catch(() => {});
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, loading]);

  useEffect(() => {
    if (!loading) return;
    setElapsed(0);
    const start = Date.now();
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 500);
    return () => clearInterval(id);
  }, [loading]);

  async function send(text: string) {
    const trimmed = text.trim();
    if (!trimmed || loading) return;
    setMessages((prev) => [...prev, { role: 'user', text: trimmed }]);
    setInput('');
    setPending(trimmed);
    setLoading(true);
    try {
      const res = await fetch('/api/demo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: trimmed }),
      });
      const data = (await res.json().catch(() => ({}))) as { reply?: string; state?: PipelineState; error?: string };
      // A paid command without access comes back as 403 with a readable "Needs access" reply: show it in the chat.
      if (!data.reply) throw new Error(data.error ?? `HTTP ${res.status}`);
      setMessages((prev) => [...prev, { role: 'agent', text: data.reply ?? '' }]);
      if (data.state) setState(data.state);
    } catch (err) {
      setMessages((prev) => [...prev, { role: 'agent', text: `Error: ${err instanceof Error ? err.message : String(err)}` }]);
    } finally {
      setLoading(false);
      setPending('');
    }
  }

  const spent = state?.totalSpentUsd ?? 0;
  const traces = state?.traces ?? [];
  const demoCount = traces.filter((t) => classify(t) === 'demo').length;
  const sampleLeads = (state?.leads ?? []).filter((l) => /\[sample\]/i.test(l.title)).length;

  const btn = (active: boolean): React.CSSProperties => ({
    background: active ? C.border : '#1f2937',
    color: '#e5e7eb',
    border: '1px solid #374151',
    borderRadius: 999,
    padding: '8px 16px',
    fontSize: 15,
    fontWeight: 600,
    cursor: loading ? 'not-allowed' : 'pointer',
    opacity: loading ? 0.5 : 1,
  });

  return (
    <main style={{ maxWidth: 1760, margin: '0 auto', padding: 24, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 520px), 1fr))', gap: 24 }}>
      <style>{`
        @keyframes sgtm-dot { 0%, 80%, 100% { opacity: .25; transform: translateY(0); } 40% { opacity: 1; transform: translateY(-3px); } }
        @keyframes sgtm-bar { 0% { transform: translateX(-100%); } 100% { transform: translateX(250%); } }
      `}</style>

      <section style={{ background: C.bg, borderRadius: 24, border: `1px solid ${C.border}`, display: 'flex', flexDirection: 'column', height: '92vh' }}>
        <header style={{ padding: '16px 22px', borderBottom: `1px solid ${C.border}`, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 20 }}>SteroidGTM · iMessage Agent</div>
            <div style={{ fontSize: 14, color: C.muted }}>Browser preview of the Keiki iMessage agent · $0 discovery first</div>
            <nav style={{ display: 'flex', gap: 14, marginTop: 4, fontSize: 13 }}>
              <a href="/" style={{ color: C.muted }}>← Home</a>
              <a href="/console" style={{ color: C.muted }}>Command Console →</a>
            </nav>
          </div>
          <span style={{ fontSize: 13, background: '#065f46', color: '#a7f3d0', padding: '6px 12px', borderRadius: 999, whiteSpace: 'nowrap' }}>
            Open-source alternative to PumpGTM's signal-finding + DM drafting
          </span>
        </header>

        <div style={{ flex: 1, overflowY: 'auto', padding: 20, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {messages.map((m, i) => (
            <div
              key={i}
              style={{
                alignSelf: m.role === 'user' ? 'flex-end' : 'flex-start',
                maxWidth: '80%',
                background: m.role === 'user' ? C.blue : '#262b36',
                color: C.text,
                padding: '12px 18px',
                borderRadius: 22,
                borderBottomRightRadius: m.role === 'user' ? 6 : 22,
                borderBottomLeftRadius: m.role === 'agent' ? 6 : 22,
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
                fontSize: 17,
                lineHeight: 1.45,
              }}
            >
              {m.text}
            </div>
          ))}
          {loading && (
            <div style={{ alignSelf: 'flex-start', maxWidth: '80%' }}>
              <div style={{ background: '#262b36', borderRadius: 22, borderBottomLeftRadius: 6, padding: '14px 20px', display: 'inline-flex', gap: 6 }}>
                {[0, 1, 2].map((d) => (
                  <span
                    key={d}
                    style={{ width: 9, height: 9, borderRadius: '50%', background: '#9ca3af', animation: `sgtm-dot 1.2s ${d * 0.18}s infinite` }}
                  />
                ))}
              </div>
              <div style={{ fontSize: 14, color: C.muted, marginTop: 6, marginLeft: 6 }}>
                Running &quot;{pending}&quot; via Monid... {elapsed}s {elapsed > 5 ? '(live API calls can take up to ~45s)' : ''}
              </div>
            </div>
          )}
          <div ref={endRef} />
        </div>

        {loading && (
          <div style={{ height: 3, background: C.border, overflow: 'hidden' }}>
            <div style={{ height: '100%', width: '40%', background: C.blue, animation: 'sgtm-bar 1.2s linear infinite' }} />
          </div>
        )}

        <div style={{ padding: '10px 18px', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', borderTop: `1px solid ${C.border}` }}>
          {FLOW.map((f) => (
            <button key={f.cmd} disabled={loading} onClick={() => void send(f.cmd)} style={{ ...btn(false), background: '#0a2a52', borderColor: C.blue }}>
              {f.label}
              {NEEDS_ACCESS.test(f.cmd) ? ' 🔒' : ''}
            </button>
          ))}
          <span style={{ width: 1, height: 24, background: '#374151', margin: '0 4px' }} />
          {EXTRA.map((cmd) => (
            <button key={cmd} disabled={loading} onClick={() => void send(cmd)} style={btn(false)}>
              {cmd}
              {NEEDS_ACCESS.test(cmd) ? ' 🔒' : ''}
            </button>
          ))}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void send(input);
          }}
          style={{ padding: 16, display: 'flex', gap: 10, borderTop: `1px solid ${C.border}` }}
        >
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={loading}
            placeholder='Text your GTM agent (e.g. "scan ai sandbox")...'
            style={{ flex: 1, background: C.panel, color: C.text, border: '1px solid #374151', borderRadius: 999, padding: '12px 18px', fontSize: 17, outline: 'none' }}
          />
          <button
            type="submit"
            disabled={loading}
            style={{ background: C.blue, color: '#fff', border: 'none', borderRadius: 999, padding: '12px 24px', fontSize: 17, fontWeight: 600, cursor: loading ? 'not-allowed' : 'pointer', opacity: loading ? 0.6 : 1 }}
          >
            {loading ? '...' : 'Send'}
          </button>
        </form>
      </section>

      <section style={{ display: 'flex', flexDirection: 'column', gap: 16, height: '92vh', overflowY: 'auto' }}>
        <div style={{ background: C.bg, borderRadius: 18, border: `1px solid ${C.border}`, padding: '18px 20px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-around', alignItems: 'center', gap: 16, textAlign: 'center' }}>
            <div>
              <div style={{ fontSize: 13, color: C.muted, textTransform: 'uppercase', letterSpacing: 1 }}>PumpGTM: from</div>
              <div style={{ fontSize: 34, fontWeight: 800, color: C.red }}>$75/mo <span style={{ display: 'block', fontSize: 15, fontWeight: 600 }}>per LinkedIn seat</span></div>
            </div>
            <div style={{ fontSize: 22, color: C.grey }}>vs</div>
            <div>
              <div style={{ fontSize: 13, color: C.muted, textTransform: 'uppercase', letterSpacing: 1 }}>SteroidGTM Monid spend</div>
              <div style={{ fontSize: 34, fontWeight: 800, color: C.green }}>${spent.toFixed(2)}</div>
            </div>
          </div>
        </div>

        <div style={{ background: C.bg, borderRadius: 18, border: `1px solid ${C.border}`, padding: 18 }}>
          <h2 style={{ margin: '0 0 8px', fontSize: 18 }}>Niche Config <code style={{ fontSize: 14, color: C.muted }}>radar.config.json</code></h2>
          <div style={{ fontSize: 15, color: C.muted, lineHeight: 1.6 }}>
            <div><strong>Product:</strong> {state?.config.productName ?? 'Loading...'}</div>
            <div><strong>ICP:</strong> {state?.config.icp ?? '...'}</div>
            <div><strong>FreeAPI ($0):</strong> {state?.config.freeChannels.join(', ') ?? 'reddit, youtube, tiktok'}</div>
            <div><strong>Targeted Outbound:</strong> {state?.config.outboundChannel ?? 'linkedin'}</div>
            <div><strong>Leads:</strong> {state?.leads.length ?? 0}</div>
          </div>
        </div>

        <div style={{ background: C.bg, borderRadius: 18, border: `1px solid ${C.border}`, padding: 18, flex: 1 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
            <h2 style={{ margin: 0, fontSize: 18 }}>Monid Discover → Inspect → Run Trace</h2>
            <div style={{ display: 'flex', gap: 6 }}>
              <Badge bg="#064e3b" fg="#6ee7b7">$0 free</Badge>
              <Badge bg="#78350f" fg="#fde68a">paid</Badge>
              <Badge bg="#7f1d1d" fg="#fecaca">error</Badge>
              <Badge bg="#374151" fg="#9ca3af">demo</Badge>
            </div>
          </div>

          {(demoCount > 0 || sampleLeads > 0) && (
            <div style={{ fontSize: 14, color: '#d1d5db', background: '#1f2937', border: '1px dashed #6b7280', borderRadius: 10, padding: '8px 12px', marginBottom: 10 }}>
              Some items below are DEMO / sample data (greyed), not live results.
              {sampleLeads > 0 ? ` ${sampleLeads} sample lead(s).` : ''}
            </div>
          )}

          {traces.length ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {traces.slice(0, 12).map((t, i) => {
                const kind = classify(t);
                const s = KIND_STYLE[kind];
                return (
                  <div key={i} style={{ fontSize: 15, background: C.panel, padding: 12, borderRadius: 12, border: `1px solid ${s.border}`, opacity: s.opacity }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, color: s.head, fontWeight: 700 }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        {t.step.toUpperCase()} · {t.channel}
                        {kind === 'demo' && <Badge bg="#374151" fg="#d1d5db">demo</Badge>}
                        {kind === 'error' && <Badge bg="#7f1d1d" fg="#fecaca">error</Badge>}
                      </span>
                      <span>{t.costUsd > 0 ? `$${t.costUsd.toFixed(2)}` : '$0 free'}</span>
                    </div>
                    <div style={{ color: s.text, marginTop: 5, overflowWrap: 'anywhere' }}>{t.summary}</div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div style={{ fontSize: 15, color: '#6b7280' }}>Run &quot;scan&quot; to see live Monid FreeAPI + LinkedIn traces.</div>
          )}
        </div>
      </section>
    </main>
  );
}
