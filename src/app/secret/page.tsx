'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';

interface AccessReq {
  email: string;
  status: 'pending' | 'approved' | 'revoked';
  requestedAt: string;
  updatedAt: string;
}

export default function SecretBoxLitePage() {
  const [email, setEmail] = useState('');
  const [auth, setAuth] = useState<{ authenticated: boolean; email?: string }>({ authenticated: false });
  const [msg, setMsg] = useState<string>('');
  const [busy, setBusy] = useState(false);

  const [adminSecret, setAdminSecret] = useState('');
  const [requests, setRequests] = useState<AccessReq[]>([]);
  const [adminErr, setAdminErr] = useState('');

  const [budgetUsd, setBudgetUsd] = useState<number>(1);
  const [cmd, setCmd] = useState('scan');
  const [cmdOut, setCmdOut] = useState('');

  const refreshSession = useCallback(async () => {
    try {
      const res = await fetch('/api/access', { cache: 'no-store' });
      const data = await res.json();
      setAuth({ authenticated: Boolean(data.authenticated), email: data.email });
    } catch {
      setAuth({ authenticated: false });
    }
  }, []);

  useEffect(() => {
    refreshSession();
  }, [refreshSession]);

  async function handleAccessAction(action: 'request' | 'login') {
    setBusy(true);
    setMsg('');
    try {
      const res = await fetch('/api/access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, email }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMsg(data.error ?? `Failed (${res.status})`);
      } else if (action === 'login') {
        setAuth({ authenticated: true, email: data.email });
        setMsg('Unlocked Secret BoxLite × Sandbox Radar.');
      } else {
        setMsg(data.message ?? 'Access request submitted.');
      }
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err));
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

  async function runBoxLiteCommand() {
    setBusy(true);
    setCmdOut('');
    try {
      const res = await fetch('/api/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: cmd }),
      });
      const data = await res.json();
      setCmdOut(data.reply ?? JSON.stringify(data, null, 2));
    } catch (err) {
      setCmdOut(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="min-h-screen bg-neutral-950 text-neutral-100 p-6 md:p-10">
      <div className="max-w-4xl mx-auto space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-neutral-800 pb-4">
          <div>
            <p className="text-xs uppercase tracking-widest text-amber-400 font-semibold">
              Gated Client #1 · BoxLite × Sandbox Radar
            </p>
            <h1 className="text-2xl font-bold mt-1">Secret GTM Workspace</h1>
          </div>
          <div className="flex items-center gap-3 text-sm">
            <Link href="/" className="px-3 py-1.5 rounded bg-neutral-900 border border-neutral-800 hover:border-neutral-700">
              Public SteroidGTM
            </Link>
            <a href="/SKILL.md" className="px-3 py-1.5 rounded bg-neutral-900 border border-neutral-800 hover:border-neutral-700">
              SKILL.md
            </a>
          </div>
        </header>

        {!auth.authenticated ? (
          <section className="rounded-xl border border-neutral-800 bg-neutral-900/60 p-6 space-y-4">
            <h2 className="text-lg font-semibold">Email Access Gate</h2>
            <p className="text-sm text-neutral-400">
              This workspace unlocks paid Monid enrichment &amp; the private BoxLite × Sandbox Radar pipeline.
              Request access with your email or log in once approved.
            </p>
            <div className="flex flex-col sm:flex-row gap-3">
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@company.com"
                className="flex-1 rounded-lg bg-neutral-950 border border-neutral-700 px-3 py-2 text-sm focus:outline-none focus:border-amber-400"
              />
              <button
                type="button"
                disabled={busy || !email.trim()}
                onClick={() => handleAccessAction('request')}
                className="px-4 py-2 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-sm font-medium disabled:opacity-50"
              >
                Request Access
              </button>
              <button
                type="button"
                disabled={busy || !email.trim()}
                onClick={() => handleAccessAction('login')}
                className="px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-neutral-950 text-sm font-semibold disabled:opacity-50"
              >
                Log In
              </button>
            </div>
            {msg && <p className="text-sm text-amber-300">{msg}</p>}
          </section>
        ) : (
          <section className="space-y-6">
            <div className="rounded-xl border border-emerald-800/60 bg-emerald-950/20 p-5 flex flex-wrap items-center justify-between gap-4">
              <div>
                <p className="text-xs text-emerald-400 uppercase tracking-wider font-semibold">Authenticated Session</p>
                <p className="text-sm text-neutral-200 mt-0.5">Signed in as <strong>{auth.email}</strong></p>
              </div>
              <div className="flex items-center gap-2 text-sm">
                <label className="text-neutral-400">Paid Monid Cap:</label>
                <select
                  value={budgetUsd}
                  onChange={(e) => setBudgetUsd(Number(e.target.value))}
                  className="rounded bg-neutral-900 border border-neutral-700 px-2 py-1 text-sm"
                >
                  <option value={0}>$0 (Free-first only)</option>
                  <option value={1}>$1 / run</option>
                  <option value={5}>$5 / run</option>
                </select>
              </div>
            </div>

            <div className="rounded-xl border border-neutral-800 bg-neutral-900/60 p-6 space-y-4">
              <h2 className="text-lg font-semibold">BoxLite × Sandbox Radar Runner</h2>
              <p className="text-xs text-neutral-400">
                Competitors tracked: E2B, InsForge, Modal, Daytona, microsandbox, Fly · 80% ICP Fit Gate active
              </p>
              <div className="flex flex-wrap gap-2">
                {['scan', 'icp', 'providers', 'status', 'who gh:octocat'].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setCmd(preset)}
                    className="px-2.5 py-1 rounded text-xs bg-neutral-800 hover:bg-neutral-700 text-neutral-200"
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
                  className="flex-1 rounded-lg bg-neutral-950 border border-neutral-700 px-3 py-2 text-sm font-mono"
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={runBoxLiteCommand}
                  className="px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-neutral-950 text-sm font-semibold disabled:opacity-50"
                >
                  {busy ? 'Running...' : 'Run'}
                </button>
              </div>
              {cmdOut && (
                <pre className="rounded-lg bg-neutral-950 border border-neutral-800 p-4 text-xs text-neutral-200 whitespace-pre-wrap overflow-x-auto">
                  {cmdOut}
                </pre>
              )}
            </div>
          </section>
        )}

        <details className="rounded-xl border border-neutral-800 bg-neutral-900/40 p-5">
          <summary className="cursor-pointer text-sm font-semibold text-neutral-300">
            Admin Approval Panel (Requires ADMIN_SECRET)
          </summary>
          <div className="mt-4 space-y-3">
            <div className="flex gap-2">
              <input
                type="password"
                value={adminSecret}
                onChange={(e) => setAdminSecret(e.target.value)}
                placeholder="Paste ADMIN_SECRET"
                className="flex-1 rounded-lg bg-neutral-950 border border-neutral-700 px-3 py-1.5 text-sm"
              />
              <button
                type="button"
                onClick={loadAdminRequests}
                className="px-3 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-sm"
              >
                Load Requests
              </button>
            </div>
            {adminErr && <p className="text-xs text-rose-400">{adminErr}</p>}
            {requests.length > 0 && (
              <ul className="divide-y divide-neutral-800 text-sm">
                {requests.map((r) => (
                  <li key={r.email} className="py-2 flex items-center justify-between gap-3">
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
                        className="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-xs font-medium"
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        onClick={() => updateRequest(r.email, 'revoke')}
                        className="px-2.5 py-1 rounded bg-rose-700 hover:bg-rose-600 text-xs font-medium"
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
