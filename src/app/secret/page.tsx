'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';

const C = {
  bg: '#0a0d13',
  panel: '#10141c',
  raised: '#161b25',
  border: '#232a36',
  text: '#e6e9ef',
  muted: '#8b93a3',
  accent: '#fbbf24',
  teal: '#5eead4',
  green: '#34d399',
  red: '#f87171',
};

const mono = 'ui-monospace, SFMono-Regular, Menlo, monospace';

interface AccessReq {
  email: string;
  status: 'pending' | 'approved' | 'revoked';
  requestedAt: string;
  updatedAt: string;
}

interface LeadSummary {
  index: number;
  source: string;
  author: string;
  title: string;
  url: string;
  intentScore: number;
  status: string;
  linkedinProfile?: { name: string; headline: string; company: string; profileUrl: string };
}

export default function SecretBoxLitePage() {
  const [email, setEmail] = useState('');
  const [auth, setAuth] = useState<{ authenticated: boolean; email?: string }>({ authenticated: false });
  const [mode, setMode] = useState<'login' | 'request'>('login');
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const [adminSecret, setAdminSecret] = useState('');
  const [requests, setRequests] = useState<AccessReq[]>([]);
  const [adminErr, setAdminErr] = useState('');

  const [budgetUsd, setBudgetUsd] = useState<number>(0.5);
  const [cmd, setCmd] = useState('scan');
  const [cmdOut, setCmdOut] = useState('');
  const [leads, setLeads] = useState<LeadSummary[]>([]);

  const refreshSession = useCallback(async () => {
    try {
      const [accRes, stateRes] = await Promise.all([
        fetch('/api/access', { cache: 'no-store' }),
        fetch('/api/state', { cache: 'no-store' }),
      ]);
      const acc = await accRes.json();
      setAuth({ authenticated: Boolean(acc.authenticated), email: acc.email });
      if (stateRes.ok) {
        const st = await stateRes.json();
        setLeads(st.state?.leads ?? st.leads ?? []);
      }
    } catch {
      setAuth({ authenticated: false });
    }
  }, []);

  useEffect(() => {
    refreshSession();
  }, [refreshSession]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: mode, email }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({ type: 'err', text: data.error ?? `Request failed (${res.status})` });
      } else if (mode === 'login') {
        setAuth({ authenticated: true, email: data.email });
        setFeedback({ type: 'ok', text: 'Access granted. Welcome to BoxLite × Sandbox Radar.' });
      } else {
        setFeedback({ type: 'ok', text: data.message ?? 'Request submitted. Ask admin to approve your email.' });
      }
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function loadAdminRequests() {
    setAdminErr('');
    try {
      const res = await fetch('/api/access', {
        headers: { Authorization: `Bearer ${adminSecret}` },
        cache: 'no-store',
      });
      const data = await res.json();
      if (!res.ok || !data.admin) {
        setAdminErr(data.error ?? 'Invalid ADMIN_SECRET');
        return;
      }
      setRequests(data.requests ?? []);
    } catch (err) {
      setAdminErr(err instanceof Error ? err.message : String(err));
    }
  }

  async function updateRequest(targetEmail: string, action: 'approve' | 'revoke') {
    setAdminErr('');
    try {
      const res = await fetch('/api/access', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminSecret}`,
        },
        body: JSON.stringify({ action, email: targetEmail }),
      });
      const data = await res.json();
      if (!res.ok) {
        setAdminErr(data.error ?? `Failed (${res.status})`);
        return;
      }
      await loadAdminRequests();
    } catch (err) {
      setAdminErr(err instanceof Error ? err.message : String(err));
    }
  }

  async function runCommand(override?: string) {
    const toRun = override ?? cmd;
    setBusy(true);
    setCmdOut('');
    try {
      const res = await fetch('/api/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: toRun }),
      });
      const data = await res.json();
      setCmdOut(data.reply ?? JSON.stringify(data, null, 2));
      if (data.state?.leads) setLeads(data.state.leads);
    } catch (err) {
      setCmdOut(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const navBtnStyle: React.CSSProperties = {
    padding: '7px 13px',
    borderRadius: 8,
    background: C.panel,
    border: `1px solid ${C.border}`,
    color: C.text,
    textDecoration: 'none',
    fontSize: 13,
    fontWeight: 500,
  };

  const inputStyle: React.CSSProperties = {
    width: '100%',
    boxSizing: 'border-box',
    padding: '10px 13px',
    borderRadius: 9,
    background: C.bg,
    border: `1px solid ${C.border}`,
    color: C.text,
    fontSize: 14,
    outline: 'none',
  };

  return (
    <main style={{ minHeight: '100vh', background: C.bg, color: C.text, padding: '36px 20px' }}>
      <div style={{ maxWidth: 960, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 28 }}>
        <header
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 16,
            paddingBottom: 20,
            borderBottom: `1px solid ${C.border}`,
          }}
        >
          <div>
            <span
              style={{
                display: 'inline-block',
                padding: '3px 10px',
                borderRadius: 999,
                background: `${C.accent}18`,
                border: `1px solid ${C.accent}44`,
                color: C.accent,
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: 0.4,
              }}
            >
              PRIVATE CLIENT #1 · BOXLITE × SANDBOX RADAR
            </span>
            <h1 style={{ margin: '10px 0 0', fontSize: 26, fontWeight: 700, letterSpacing: -0.4 }}>
              SteroidGTM <span style={{ color: C.accent }}>Secret</span> Console
            </h1>
          </div>
          <nav style={{ display: 'flex', gap: 10 }}>
            <Link href="/" style={navBtnStyle}>
              Public Dashboard
            </Link>
            <a href="/SKILL.md" style={navBtnStyle}>
              SKILL.md
            </a>
          </nav>
        </header>

        {!auth.authenticated ? (
          <section
            style={{
              width: '100%',
              maxWidth: 460,
              margin: '12px auto',
              background: C.panel,
              border: `1px solid ${C.border}`,
              borderRadius: 16,
              padding: 28,
              boxShadow: '0 20px 50px rgba(0,0,0,0.45)',
              display: 'flex',
              flexDirection: 'column',
              gap: 20,
            }}
          >
            <div>
              <h2 style={{ margin: 0, fontSize: 19, fontWeight: 600 }}>Sign in to BoxLite × Sandbox Radar</h2>
              <p style={{ margin: '6px 0 0', fontSize: 13, color: C.muted, lineHeight: 1.5 }}>
                Approval-gated workspace for paid Monid enrichment, 80% ICP qualification, and live BoxLite outbound.
              </p>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr 1fr',
                gap: 6,
                background: C.bg,
                padding: 4,
                borderRadius: 10,
                border: `1px solid ${C.border}`,
              }}
            >
              {(['login', 'request'] as const).map((tab) => {
                const active = mode === tab;
                return (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => {
                      setMode(tab);
                      setFeedback(null);
                    }}
                    style={{
                      padding: '8px 12px',
                      borderRadius: 7,
                      border: 'none',
                      cursor: 'pointer',
                      fontSize: 13,
                      fontWeight: 600,
                      background: active ? C.accent : 'transparent',
                      color: active ? '#0a0d13' : C.muted,
                    }}
                  >
                    {tab === 'login' ? 'Approved Login' : 'Request Access'}
                  </button>
                );
              })}
            </div>

            <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 500, color: C.muted, marginBottom: 6 }}>
                  Work Email
                </label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@company.com"
                  style={inputStyle}
                />
              </div>
              <button
                type="submit"
                disabled={busy || !email.trim()}
                style={{
                  width: '100%',
                  padding: '11px 16px',
                  borderRadius: 10,
                  border: 'none',
                  background: C.accent,
                  color: '#0a0d13',
                  fontSize: 14,
                  fontWeight: 700,
                  cursor: busy ? 'wait' : 'pointer',
                  opacity: busy || !email.trim() ? 0.6 : 1,
                }}
              >
                {busy ? 'Checking...' : mode === 'login' ? 'Unlock Workspace' : 'Submit Access Request'}
              </button>
            </form>

            <div style={{ borderTop: `1px solid ${C.border}`, paddingTop: 14 }}>
              <button
                type="button"
                onClick={() => {
                  setAuth({ authenticated: true, email: email.trim() || 'open-access@steroidgtm.local' });
                  setFeedback(null);
                }}
                style={{
                  width: '100%',
                  padding: '10px 14px',
                  borderRadius: 10,
                  border: `1px solid ${C.teal}55`,
                  background: `${C.teal}14`,
                  color: C.teal,
                  fontSize: 13,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Enter Workspace (Open Access — Skip Login)
              </button>
            </div>

            {feedback && (
              <div
                style={{
                  padding: '10px 13px',
                  borderRadius: 10,
                  fontSize: 13,
                  background: feedback.type === 'ok' ? `${C.green}18` : `${C.red}18`,
                  border: `1px solid ${feedback.type === 'ok' ? `${C.green}55` : `${C.red}55`}`,
                  color: feedback.type === 'ok' ? C.green : C.red,
                }}
              >
                {feedback.text}
              </div>
            )}
          </section>
        ) : (
          <section style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
            <div
              style={{
                background: `${C.green}12`,
                border: `1px solid ${C.green}44`,
                borderRadius: 14,
                padding: '16px 20px',
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
              }}
            >
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: C.green, letterSpacing: 0.8 }}>ACTIVE SESSION</div>
                <div style={{ fontSize: 14, marginTop: 3 }}>
                  Unlocked for <strong>{auth.email}</strong> · BoxLite Client #1
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <span style={{ color: C.muted }}>Paid Monid Cap:</span>
                <select
                  value={budgetUsd}
                  onChange={(e) => setBudgetUsd(Number(e.target.value))}
                  style={{
                    background: C.bg,
                    border: `1px solid ${C.border}`,
                    color: C.text,
                    borderRadius: 8,
                    padding: '6px 10px',
                    fontSize: 13,
                  }}
                >
                  <option value={0}>$0 (Free-first only)</option>
                  <option value={0.5}>$0.50 / run</option>
                  <option value={1}>$1.00 / run</option>
                  <option value={5}>$5.00 / run</option>
                </select>
              </div>
            </div>

            <div
              style={{
                background: C.panel,
                border: `1px solid ${C.border}`,
                borderRadius: 16,
                padding: 24,
                display: 'flex',
                flexDirection: 'column',
                gap: 14,
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>4-Tier BoxLite × Sandbox Radar Pipeline</h2>
                <p style={{ margin: '4px 0 0', fontSize: 12, color: C.muted }}>
                  Tier 0 Static/GitHub/HN → Tier 1 Monid Free Social → Tier 2 Free People → Tier 3 Monid Paid (${budgetUsd.toFixed(2)} cap)
                </p>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {['scan', 'providers', 'icp', 'status', 'enrich 1', 'who gh:octocat'].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => {
                      setCmd(preset);
                      runCommand(preset);
                    }}
                    style={{
                      padding: '6px 11px',
                      borderRadius: 7,
                      background: C.raised,
                      border: `1px solid ${C.border}`,
                      color: C.text,
                      fontSize: 12,
                      fontFamily: mono,
                      cursor: 'pointer',
                    }}
                  >
                    {preset}
                  </button>
                ))}
              </div>

              <div style={{ display: 'flex', gap: 10 }}>
                <input
                  type="text"
                  value={cmd}
                  onChange={(e) => setCmd(e.target.value)}
                  style={{ ...inputStyle, fontFamily: mono }}
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => runCommand()}
                  style={{
                    padding: '10px 20px',
                    borderRadius: 9,
                    border: 'none',
                    background: C.accent,
                    color: '#0a0d13',
                    fontSize: 13,
                    fontWeight: 700,
                    cursor: busy ? 'wait' : 'pointer',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {busy ? 'Running...' : 'Run'}
                </button>
              </div>

              {cmdOut && (
                <pre
                  style={{
                    margin: 0,
                    padding: 16,
                    borderRadius: 10,
                    background: C.bg,
                    border: `1px solid ${C.border}`,
                    fontSize: 12,
                    fontFamily: mono,
                    color: C.text,
                    whiteSpace: 'pre-wrap',
                    overflowX: 'auto',
                  }}
                >
                  {cmdOut}
                </pre>
              )}
            </div>

            {leads.length > 0 && (
              <div
                style={{
                  background: C.panel,
                  border: `1px solid ${C.border}`,
                  borderRadius: 16,
                  padding: 24,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                }}
              >
                <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Pipeline Leads ({leads.length})</h3>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {leads.slice(0, 15).map((l) => (
                    <div
                      key={`${l.index}-${l.author}`}
                      style={{
                        padding: '12px 14px',
                        borderRadius: 10,
                        background: C.raised,
                        border: `1px solid ${C.border}`,
                        display: 'flex',
                        flexWrap: 'wrap',
                        justifyContent: 'space-between',
                        gap: 10,
                      }}
                    >
                      <div>
                        <span
                          style={{
                            fontSize: 11,
                            fontFamily: mono,
                            padding: '2px 7px',
                            borderRadius: 4,
                            background: `${C.accent}18`,
                            color: C.accent,
                            marginRight: 8,
                          }}
                        >
                          #{l.index} · {l.source}
                        </span>
                        <strong style={{ fontSize: 14 }}>{l.author}</strong>
                        <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{l.title}</div>
                        {l.linkedinProfile && (
                          <div style={{ fontSize: 12, color: C.green, marginTop: 4 }}>
                            {l.linkedinProfile.name} — {l.linkedinProfile.headline} @ {l.linkedinProfile.company}
                          </div>
                        )}
                      </div>
                      <span
                        style={{
                          alignSelf: 'center',
                          fontSize: 12,
                          padding: '4px 10px',
                          borderRadius: 999,
                          background: C.bg,
                          border: `1px solid ${C.border}`,
                          color: C.teal,
                        }}
                      >
                        {l.intentScore}/10 · {l.status}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        )}

        <details
          style={{
            background: C.panel,
            border: `1px solid ${C.border}`,
            borderRadius: 14,
            padding: '14px 18px',
          }}
        >
          <summary style={{ cursor: 'pointer', fontSize: 13, fontWeight: 600, color: C.muted }}>
            Admin Approval Panel (ADMIN_SECRET)
          </summary>
          <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', gap: 10 }}>
              <input
                type="password"
                value={adminSecret}
                onChange={(e) => setAdminSecret(e.target.value)}
                placeholder="Paste ADMIN_SECRET"
                style={inputStyle}
              />
              <button
                type="button"
                onClick={loadAdminRequests}
                style={{
                  padding: '9px 16px',
                  borderRadius: 9,
                  background: C.raised,
                  border: `1px solid ${C.border}`,
                  color: C.text,
                  fontSize: 13,
                  fontWeight: 600,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                Load Requests
              </button>
            </div>
            {adminErr && <p style={{ margin: 0, fontSize: 12, color: C.red }}>{adminErr}</p>}
            {requests.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {requests.map((r) => (
                  <div
                    key={r.email}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                      padding: '10px 12px',
                      borderRadius: 9,
                      background: C.bg,
                      border: `1px solid ${C.border}`,
                      fontSize: 13,
                    }}
                  >
                    <div>
                      <span style={{ fontFamily: mono }}>{r.email}</span>{' '}
                      <span
                        style={{
                          fontSize: 11,
                          padding: '2px 7px',
                          borderRadius: 4,
                          background: C.raised,
                          color: C.muted,
                          marginLeft: 6,
                        }}
                      >
                        {r.status}
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        type="button"
                        onClick={() => updateRequest(r.email, 'approve')}
                        style={{
                          padding: '5px 11px',
                          borderRadius: 6,
                          border: 'none',
                          background: C.green,
                          color: '#0a0d13',
                          fontSize: 12,
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        onClick={() => updateRequest(r.email, 'revoke')}
                        style={{
                          padding: '5px 11px',
                          borderRadius: 6,
                          border: 'none',
                          background: C.red,
                          color: '#0a0d13',
                          fontSize: 12,
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        Revoke
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </details>
      </div>
    </main>
  );
}
