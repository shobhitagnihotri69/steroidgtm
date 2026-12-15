'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';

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

  return (
    <main className="min-h-screen bg-[#07090d] text-neutral-100 px-6 py-10">
      <div className="max-w-5xl mx-auto space-y-8">
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-neutral-800/80 pb-5">
          <div>
            <div className="inline-flex items-center gap-2 px-2.5 py-0.5 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs font-medium">
              Private Client #1 · BoxLite × Sandbox Radar
            </div>
            <h1 className="text-3xl font-bold tracking-tight mt-2">
              SteroidGTM <span className="text-amber-400">Secret</span> Console
            </h1>
          </div>
          <nav className="flex items-center gap-2.5 text-sm">
            <Link href="/" className="px-3.5 py-2 rounded-lg bg-neutral-900 border border-neutral-800 hover:border-neutral-600 transition">
              Public Dashboard
            </Link>
            <a href="/SKILL.md" className="px-3.5 py-2 rounded-lg bg-neutral-900 border border-neutral-800 hover:border-neutral-600 transition">
              SKILL.md
            </a>
          </nav>
        </header>

        {!auth.authenticated ? (
          <section className="max-w-lg mx-auto rounded-2xl border border-neutral-800 bg-neutral-900/70 backdrop-blur p-7 shadow-2xl space-y-6">
            <div className="space-y-1.5">
              <h2 className="text-xl font-semibold">Sign in to BoxLite × Sandbox Radar</h2>
              <p className="text-sm text-neutral-400">
                Protected workspace for paid Monid enrichment, 80% ICP qualification, and live BoxLite outbound.
              </p>
            </div>

            <div className="grid grid-cols-2 rounded-xl bg-neutral-950 p-1 border border-neutral-800 text-sm">
              <button
                type="button"
                onClick={() => { setMode('login'); setFeedback(null); }}
                className={`py-2 rounded-lg font-medium transition ${
                  mode === 'login' ? 'bg-amber-500 text-neutral-950' : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                Approved Login
              </button>
              <button
                type="button"
                onClick={() => { setMode('request'); setFeedback(null); }}
                className={`py-2 rounded-lg font-medium transition ${
                  mode === 'request' ? 'bg-amber-500 text-neutral-950' : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                Request Access
              </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-neutral-400 mb-1.5">Work Email</label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@company.com"
                  className="w-full rounded-xl bg-neutral-950 border border-neutral-700 px-4 py-2.5 text-sm focus:outline-none focus:border-amber-400"
                />
              </div>
              <button
                type="submit"
                disabled={busy || !email.trim()}
                className="w-full py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-neutral-950 font-semibold text-sm transition disabled:opacity-50"
              >
                {busy ? 'Checking...' : mode === 'login' ? 'Unlock Workspace' : 'Submit Access Request'}
              </button>
            </form>

            {feedback && (
              <div
                className={`rounded-xl px-4 py-3 text-sm border ${
                  feedback.type === 'ok'
                    ? 'bg-emerald-950/40 border-emerald-700/50 text-emerald-300'
                    : 'bg-rose-950/40 border-rose-700/50 text-rose-300'
                }`}
              >
                {feedback.text}
              </div>
            )}
          </section>
        ) : (
          <section className="space-y-6">
            <div className="rounded-2xl border border-emerald-800/50 bg-emerald-950/20 p-5 flex flex-wrap items-center justify-between gap-4">
              <div>
                <p className="text-xs text-emerald-400 uppercase tracking-wider font-semibold">Active Session</p>
                <p className="text-sm text-neutral-200 mt-0.5">
                  Unlocked for <strong>{auth.email}</strong> · BoxLite Client #1
                </p>
              </div>
              <div className="flex items-center gap-2.5 text-sm">
                <label className="text-neutral-400">Paid Monid Cap:</label>
                <select
                  value={budgetUsd}
                  onChange={(e) => setBudgetUsd(Number(e.target.value))}
                  className="rounded-lg bg-neutral-950 border border-neutral-700 px-3 py-1.5 text-sm"
                >
                  <option value={0}>$0 (Free-first only)</option>
                  <option value={0.5}>$0.50 / run</option>
                  <option value={1}>$1.00 / run</option>
                  <option value={5}>$5.00 / run</option>
                </select>
              </div>
            </div>

            <div className="rounded-2xl border border-neutral-800 bg-neutral-900/60 p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-lg font-semibold">4-Tier BoxLite × Sandbox Radar Pipeline</h2>
                  <p className="text-xs text-neutral-400 mt-0.5">
                    Tier 0 Static/GitHub/HN → Tier 1 Monid Free Social → Tier 2 Free People → Tier 3 Monid Paid (${budgetUsd.toFixed(2)} cap)
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                {['scan', 'providers', 'icp', 'status', 'enrich 1', 'who gh:octocat'].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => { setCmd(preset); runCommand(preset); }}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium bg-neutral-800 hover:bg-neutral-700 text-neutral-200 transition"
                  >
                    {preset}
                  </button>
                ))}
              </div>

              <div className="flex gap-2">
                <input
                  type="text"
                  value={cmd}
                  onChange={(e) => setCmd(e.target.value)}
                  className="flex-1 rounded-xl bg-neutral-950 border border-neutral-700 px-3.5 py-2 text-sm font-mono focus:outline-none focus:border-amber-400"
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => runCommand()}
                  className="px-5 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-neutral-950 text-sm font-semibold transition disabled:opacity-50"
                >
                  {busy ? 'Running...' : 'Run'}
                </button>
              </div>

              {cmdOut && (
                <pre className="rounded-xl bg-neutral-950 border border-neutral-800 p-4 text-xs text-neutral-200 whitespace-pre-wrap overflow-x-auto">
                  {cmdOut}
                </pre>
              )}
            </div>

            {leads.length > 0 && (
              <div className="rounded-2xl border border-neutral-800 bg-neutral-900/60 p-6 space-y-3">
                <h3 className="text-base font-semibold">Pipeline Leads ({leads.length})</h3>
                <div className="divide-y divide-neutral-800 text-sm">
                  {leads.slice(0, 15).map((l) => (
                    <div key={`${l.index}-${l.author}`} className="py-3 flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="text-xs font-mono px-2 py-0.5 rounded bg-neutral-800 text-amber-300 mr-2">
                          #{l.index} · {l.source}
                        </span>
                        <span className="font-medium">{l.author}</span>
                        <p className="text-xs text-neutral-400 mt-1">{l.title}</p>
                        {l.linkedinProfile && (
                          <p className="text-xs text-emerald-400 mt-0.5">
                            {l.linkedinProfile.name} — {l.linkedinProfile.headline} @ {l.linkedinProfile.company}
                          </p>
                        )}
                      </div>
                      <span className="text-xs px-2.5 py-1 rounded-full bg-neutral-800 text-neutral-300">
                        {l.intentScore}/10 · {l.status}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        )}

        <details className="rounded-2xl border border-neutral-800 bg-neutral-900/40 p-5">
          <summary className="cursor-pointer text-sm font-semibold text-neutral-300">
            Admin Approval Panel (ADMIN_SECRET)
          </summary>
          <div className="mt-4 space-y-3">
            <div className="flex gap-2">
              <input
                type="password"
                value={adminSecret}
                onChange={(e) => setAdminSecret(e.target.value)}
                placeholder="Paste ADMIN_SECRET"
                className="flex-1 rounded-xl bg-neutral-950 border border-neutral-700 px-3.5 py-2 text-sm"
              />
              <button
                type="button"
                onClick={loadAdminRequests}
                className="px-4 py-2 rounded-xl bg-neutral-800 hover:bg-neutral-700 text-sm font-medium"
              >
                Load Requests
              </button>
            </div>
            {adminErr && <p className="text-xs text-rose-400">{adminErr}</p>}
            {requests.length > 0 && (
              <ul className="divide-y divide-neutral-800 text-sm">
                {requests.map((r) => (
                  <li key={r.email} className="py-2.5 flex items-center justify-between gap-3">
                    <div>
                      <span className="font-mono">{r.email}</span>{' '}
                      <span className="text-xs px-2 py-0.5 rounded bg-neutral-800 text-neutral-300">
                        {r.status}
                      </span>
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => updateRequest(r.email, 'approve')}
                        className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium"
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        onClick={() => updateRequest(r.email, 'revoke')}
                        className="px-3 py-1 rounded-lg bg-rose-700 hover:bg-rose-600 text-xs font-medium"
                      >
                        Revoke
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </details>
      </div>
    </main>
  );
}
