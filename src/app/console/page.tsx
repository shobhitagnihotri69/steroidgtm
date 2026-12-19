'use client';

import { useCallback, useEffect, useState } from 'react';
import type { DashboardSnapshot, ProviderView } from '@/lib/dashboard';
import type { OutboxItem, SequenceChannel, SignalLead } from '@/lib/types';

// ---------- design tokens (dark, clinical) ----------
const C = {
  bg: '#0a0d13',
  panel: '#10141c',
  raised: '#161b25',
  border: '#232a36',
  text: '#e6e9ef',
  muted: '#8b93a3',
  accent: '#5eead4',
  green: '#34d399',
  amber: '#fbbf24',
  red: '#f87171',
  blue: '#60a5fa',
  grey: '#6b7280',
};
const mono = 'ui-monospace, SFMono-Regular, Menlo, monospace';

type Tab = 'providers' | 'icp' | 'leads' | 'sequences' | 'queue';
const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'providers', label: 'Providers' },
  { id: 'icp', label: 'Auto-ICP' },
  { id: 'leads', label: 'Lead Pipeline' },
  { id: 'sequences', label: 'Sequences & A/B' },
  { id: 'queue', label: 'Approval Queue' },
];

// ---------- primitives ----------
function Badge({ color, children }: { color: string; children: React.ReactNode }) {
  return (
    <span style={{ border: `1px solid ${color}55`, background: `${color}1a`, color, fontSize: 11, fontWeight: 600, padding: '1px 7px', borderRadius: 4, whiteSpace: 'nowrap' }}>
      {children}
    </span>
  );
}

function Btn({
  onClick,
  disabled,
  tone = 'default',
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  tone?: 'default' | 'primary' | 'danger' | 'success';
  children: React.ReactNode;
}) {
  const color = tone === 'primary' ? C.accent : tone === 'danger' ? C.red : tone === 'success' ? C.green : C.muted;
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      style={{
        background: 'transparent',
        color: disabled ? C.grey : color,
        border: `1px solid ${disabled ? C.border : `${color}77`}`,
        borderRadius: 5,
        padding: '4px 10px',
        fontSize: 12,
        cursor: disabled ? 'not-allowed' : 'pointer',
        fontFamily: 'inherit',
      }}
    >
      {children}
    </button>
  );
}

const inputStyle: React.CSSProperties = {
  background: C.bg,
  color: C.text,
  border: `1px solid ${C.border}`,
  borderRadius: 5,
  padding: '6px 9px',
  fontSize: 13,
  fontFamily: 'inherit',
  boxSizing: 'border-box',
};

function Panel({ title, right, children }: { title: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section style={{ background: C.panel, border: `1px solid ${C.border}`, borderRadius: 8, marginBottom: 16 }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 14px', borderBottom: `1px solid ${C.border}` }}>
        <h2 style={{ margin: 0, fontSize: 13, fontWeight: 600, letterSpacing: 0.3, textTransform: 'uppercase', color: C.muted }}>{title}</h2>
        {right}
      </header>
      <div style={{ padding: 14, overflowX: 'auto' }}>{children}</div>
    </section>
  );
}

const th: React.CSSProperties = { textAlign: 'left', fontWeight: 500, color: C.muted, fontSize: 11, textTransform: 'uppercase', padding: '6px 8px', borderBottom: `1px solid ${C.border}` };
const td: React.CSSProperties = { padding: '8px', borderBottom: `1px solid ${C.border}`, fontSize: 13, verticalAlign: 'top' };

function confidenceBadge(lead: SignalLead) {
  const c = lead.linkedinProfile?.confidence;
  if (!c) return <Badge color={C.grey}>unresolved</Badge>;
  return <Badge color={c === 'high' ? C.green : c === 'medium' ? C.amber : C.red}>{c}</Badge>;
}

const STATUS_COLOR: Record<OutboxItem['status'], string> = {
  pending_approval: C.amber,
  approved: C.blue,
  sent: C.green,
  rejected: C.grey,
  blocked: C.red,
  cancelled: C.grey,
};

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

// ---------- page ----------
export default function CommandCenter() {
  const [snap, setSnap] = useState<DashboardSnapshot | null>(null);
  const [tab, setTab] = useState<Tab>('leads');
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<{ command: string; reply: string; error?: boolean } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      const data = (await res.json()) as DashboardSnapshot & { error?: string };
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      setSnap(data);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = useCallback(async (command: string) => {
    setBusy(true);
    try {
      const res = await fetch('/api/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command }),
      });
      const data = (await res.json()) as { reply?: string; state?: DashboardSnapshot; error?: string };
      if (data.state) setSnap(data.state);
      setLog({ command, reply: data.reply ?? data.error ?? `HTTP ${res.status}`, error: !res.ok });
    } catch (err) {
      setLog({ command, reply: err instanceof Error ? err.message : String(err), error: true });
    } finally {
      setBusy(false);
    }
  }, []);

  const openQueue = snap?.outbox.filter((m) => m.status === 'pending_approval' || m.status === 'approved' || m.status === 'blocked') ?? [];

  return (
    <div style={{ minHeight: '100vh', background: C.bg, color: C.text, fontSize: 14 }}>
      <header style={{ borderBottom: `1px solid ${C.border}`, padding: '14px 24px', display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
        <div style={{ fontWeight: 700, letterSpacing: 0.4 }}>
          <a href="/" style={{ color: C.text, textDecoration: 'none' }}>SteroidGTM</a> <span style={{ color: C.muted, fontWeight: 400 }}>· Command Console</span>
        </div>
        {snap && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Badge color={snap.monidConnected ? C.green : C.grey}>Monid {snap.monidConnected ? 'connected' : 'not connected'}</Badge>
            <Badge color={C.blue}>{snap.leads.length} leads</Badge>
            <Badge color={openQueue.length ? C.amber : C.grey}>{openQueue.length} awaiting action</Badge>
            <Badge color={C.muted}>spend ${snap.totalSpentUsd.toFixed(3)}</Badge>
          </div>
        )}
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 12 }}>
          <Btn onClick={() => void refresh()} disabled={busy}>Refresh</Btn>
          <a href="/" style={{ color: C.muted, fontSize: 12, alignSelf: 'center' }}>← Home</a>
          <a href="/simulator" style={{ color: C.muted, fontSize: 12, alignSelf: 'center' }}>iMessage simulator →</a>
        </div>
      </header>

      <nav style={{ display: 'flex', gap: 2, padding: '0 24px', borderBottom: `1px solid ${C.border}`, overflowX: 'auto', whiteSpace: 'nowrap' }}>
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            style={{
              background: 'transparent',
              border: 'none',
              borderBottom: `2px solid ${tab === t.id ? C.accent : 'transparent'}`,
              color: tab === t.id ? C.text : C.muted,
              padding: '10px 14px',
              cursor: 'pointer',
              fontSize: 13,
              fontFamily: 'inherit',
            }}
          >
            {t.label}
            {t.id === 'queue' && openQueue.length > 0 ? ` (${openQueue.length})` : ''}
          </button>
        ))}
      </nav>

      <main style={{ padding: 24, maxWidth: 1200, margin: '0 auto' }}>
        {loadError && <Panel title="Error">Could not load state: {loadError}</Panel>}
        {!snap && !loadError && <div style={{ color: C.muted }}>Loading…</div>}
        {snap && tab === 'providers' && <ProvidersTab providers={snap.providers} run={run} busy={busy} />}
        {snap && tab === 'icp' && <IcpTab snap={snap} run={run} busy={busy} />}
        {snap && tab === 'leads' && <LeadsTab snap={snap} run={run} busy={busy} />}
        {snap && tab === 'sequences' && <SequencesTab snap={snap} run={run} busy={busy} />}
        {snap && tab === 'queue' && <QueueTab snap={snap} items={openQueue} run={run} busy={busy} />}

        <Panel title={busy ? 'Running…' : 'Last command'}>
          {log ? (
            <>
              <div style={{ fontFamily: mono, fontSize: 12, color: C.accent, marginBottom: 8 }}>&gt; {log.command}</div>
              <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontFamily: mono, fontSize: 12, color: log.error ? C.red : C.text }}>{log.reply}</pre>
            </>
          ) : (
            <span style={{ color: C.muted }}>Command output appears here.</span>
          )}
        </Panel>
      </main>
    </div>
  );
}

interface TabProps {
  run: (command: string) => Promise<void>;
  busy: boolean;
}

// ---------- Providers ----------
function ProvidersTab({ providers, run, busy }: TabProps & { providers: ProviderView[] }) {
  return (
    <Panel title="Providers · run order: $0 first, then paid only within budget">
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr>
            <th style={th}>#</th>
            <th style={th}>Provider</th>
            <th style={th}>Cost</th>
            <th style={th}>Capabilities</th>
            <th style={th}>Status</th>
            <th style={th} />
          </tr>
        </thead>
        <tbody>
          {providers.map((p, i) => (
            <tr key={p.id}>
              <td style={{ ...td, color: C.muted, fontFamily: mono }}>{i + 1}</td>
              <td style={td}>
                <div style={{ fontFamily: mono }}>{p.id}</div>
                <div style={{ color: C.muted, fontSize: 12 }}>{p.name}</div>
              </td>
              <td style={td}>{p.costUsd === 0 ? <Badge color={C.green}>$0</Badge> : <Badge color={C.amber}>${p.costUsd}</Badge>}</td>
              <td style={td}>
                <div style={{ display: 'flex', gap: 4 }}>{p.capabilities.map((c) => <Badge key={c} color={C.blue}>{c}</Badge>)}</div>
              </td>
              <td style={td}>
                {!p.enabled ? <Badge color={C.grey}>disabled</Badge> : p.available ? <Badge color={C.green}>active</Badge> : <Badge color={C.amber}>unavailable</Badge>}
                {p.enabled && !p.available && p.requires && <div style={{ color: C.muted, fontSize: 11, marginTop: 4 }}>{p.requires}</div>}
              </td>
              <td style={{ ...td, textAlign: 'right' }}>
                <Btn disabled={busy} tone={p.enabled ? 'danger' : 'success'} onClick={() => void run(`providers ${p.enabled ? 'disable' : 'enable'} ${p.id}`)}>
                  {p.enabled ? 'Disable' : 'Enable'}
                </Btn>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  );
}

// ---------- Auto-ICP ----------
function IcpTab({ snap, run, busy }: TabProps & { snap: DashboardSnapshot }) {
  const [input, setInput] = useState('');
  const c = snap.config;
  const row = (label: string, value: React.ReactNode) => (
    <div style={{ display: 'grid', gridTemplateColumns: '140px 1fr', gap: 12, padding: '6px 0', borderBottom: `1px solid ${C.border}` }}>
      <div style={{ color: C.muted, fontSize: 12 }}>{label}</div>
      <div>{value}</div>
    </div>
  );
  const chips = (xs: string[] | undefined, color: string) =>
    xs && xs.length ? <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>{xs.map((x) => <Badge key={x} color={color}>{x}</Badge>)}</div> : <span style={{ color: C.muted }}>none</span>;
  return (
    <>
      <Panel title="Infer ICP from a URL or description">
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            style={{ ...inputStyle, flex: 1 }}
            value={input}
            placeholder="e2b.dev  or  “Fast microVM sandboxes for AI agents”"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && input.trim() && !busy) void run(`icp from ${input.trim()}`);
            }}
          />
          <Btn tone="primary" disabled={busy || !input.trim()} onClick={() => void run(`icp from ${input.trim()}`)}>
            Infer &amp; save
          </Btn>
        </div>
        <div style={{ color: C.muted, fontSize: 12, marginTop: 8 }}>Deterministic: same input, same ICP. URLs are fetched once ($0); offline falls back to the domain name.</div>
      </Panel>
      <Panel title="Current ICP">
        {row('Product', c.productName)}
        {row('ICP', c.icp)}
        {row('Roles', chips(c.icpRoles, C.blue))}
        {row('Pain keywords', chips(c.painKeywords, C.amber))}
        {row('Scan keywords', chips(c.keywords, C.accent))}
        {row('Competitors', chips(c.competitors, C.red))}
      </Panel>
    </>
  );
}

// ---------- Leads ----------
function LeadsTab({ snap, run, busy }: TabProps & { snap: DashboardSnapshot }) {
  const [q, setQ] = useState('');
  return (
    <Panel
      title={`Lead pipeline · last scan ${snap.lastScanAt ? new Date(snap.lastScanAt).toLocaleString() : 'never'}`}
      right={
        <div style={{ display: 'flex', gap: 6 }}>
          <input style={{ ...inputStyle, width: 220 }} placeholder={snap.config.keywords.join(', ')} value={q} onChange={(e) => setQ(e.target.value)} />
          <Btn tone="primary" disabled={busy} onClick={() => void run(q.trim() ? `scan ${q.trim()}` : 'scan')}>Scan ($0)</Btn>
        </div>
      }
    >
      {snap.leads.length === 0 ? (
        <div style={{ color: C.muted }}>No leads yet. Run a scan.</div>
      ) : (
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th style={th}>#</th>
              <th style={th}>Lead</th>
              <th style={th}>Intent</th>
              <th style={th}>Identity</th>
              <th style={th}>Status</th>
              <th style={th} />
            </tr>
          </thead>
          <tbody>
            {snap.leads.map((l) => (
              <tr key={l.id}>
                <td style={{ ...td, fontFamily: mono, color: C.muted }}>{l.index}</td>
                <td style={td}>
                  <div>
                    <Badge color={C.muted}>{l.source}</Badge> <span style={{ fontFamily: mono }}>{l.author}</span>
                  </div>
                  <a href={l.url} target="_blank" rel="noreferrer" style={{ color: C.blue, fontSize: 12 }}>
                    {l.title}
                  </a>
                  <div style={{ color: C.muted, fontSize: 11, marginTop: 2 }}>{l.intentReason}</div>
                </td>
                <td style={{ ...td, fontFamily: mono }}>{l.intentScore}/10</td>
                <td style={td}>
                  {confidenceBadge(l)}
                  {l.linkedinProfile && l.linkedinProfile.confidence !== 'low' && (
                    <div style={{ fontSize: 12, marginTop: 4 }}>
                      {l.linkedinProfile.name} · {l.linkedinProfile.company}
                      {l.linkedinProfile.verified && (
                        <>
                          {' '}
                          <a href={l.linkedinProfile.profileUrl} target="_blank" rel="noreferrer" style={{ color: C.blue }}>
                            LinkedIn
                          </a>
                        </>
                      )}
                    </div>
                  )}
                </td>
                <td style={td}>
                  <Badge color={l.status === 'approved' ? C.green : l.status === 'skipped' ? C.grey : l.status === 'enriched' ? C.blue : C.muted}>{l.status}</Badge>
                </td>
                <td style={{ ...td, textAlign: 'right', whiteSpace: 'nowrap' }}>
                  <div style={{ display: 'inline-flex', gap: 4 }}>
                    <Btn disabled={busy} onClick={() => void run(`who ${l.source}:${l.author}`)}>Who</Btn>
                    <Btn disabled={busy} tone="primary" onClick={() => void run(`enrich ${l.index}`)}>Enrich</Btn>
                    <Btn disabled={busy} tone="danger" onClick={() => void run(`skip ${l.index}`)}>Skip</Btn>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div style={{ color: C.muted, fontSize: 12, marginTop: 10 }}>
        “Who” shows the free identity card with evidence. “Enrich” only pays for LinkedIn at medium/high confidence. The identity card appears in Last command below. Paid lookups need access.
      </div>
    </Panel>
  );
}

// ---------- Sequences ----------
function SequencesTab({ snap, run, busy }: TabProps & { snap: DashboardSnapshot }) {
  const [name, setName] = useState('');
  const [spec, setSpec] = useState('');
  const [enroll, setEnroll] = useState<Record<string, string>>({});
  const create = () => {
    const n = name.trim().replace(/:/g, ' ');
    if (!n) return;
    void run(spec.trim() ? `seq create ${n}: ${spec.trim()}` : `seq create ${n}`);
  };
  return (
    <>
      <Panel title="New sequence">
        <div style={{ display: 'grid', gap: 8 }}>
          <input style={inputStyle} placeholder="Name, e.g. Sandbox launch" value={name} onChange={(e) => setName(e.target.value)} />
          <textarea
            style={{ ...inputStyle, minHeight: 90, fontFamily: mono, fontSize: 12 }}
            placeholder={'Optional, one step per line (blank = default 4-step email → LinkedIn → X → email):\nemail@0 Subject A :: Body A || Subject B :: Body B\nlinkedin@2 {{dm}}\nx@3 Variant A || Variant B'}
            value={spec}
            onChange={(e) => setSpec(e.target.value)}
          />
          <div>
            <Btn tone="primary" disabled={busy || !name.trim()} onClick={create}>Create sequence</Btn>
          </div>
        </div>
      </Panel>

      {snap.sequences.length === 0 && <div style={{ color: C.muted, marginBottom: 16 }}>No sequences yet.</div>}
      {snap.sequences.map((s) => (
        <Panel
          key={s.id}
          title={`${s.id} · ${s.name}`}
          right={
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                style={{ ...inputStyle, width: 130 }}
                placeholder="lead #s: 1,2,3"
                value={enroll[s.id] ?? ''}
                onChange={(e) => setEnroll({ ...enroll, [s.id]: e.target.value })}
              />
              <Btn
                tone="primary"
                disabled={busy || !/\d/.test(enroll[s.id] ?? '')}
                onClick={() => void run(`seq enroll ${s.id} ${(enroll[s.id] ?? '').replace(/[^\d,\s]/g, '')}`)}
              >
                Enroll
              </Btn>
            </div>
          }
        >
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
            <Badge color={C.blue}>{s.stats.enrolled} enrolled</Badge>
            <Badge color={C.accent}>{s.stats.active} active</Badge>
            <Badge color={C.green}>{s.stats.replied} replied</Badge>
            <Badge color={C.green}>{s.stats.meetings} meetings</Badge>
            <Badge color={C.amber}>{s.stats.pendingApproval} awaiting approval</Badge>
            <Badge color={C.red}>{s.stats.blocked} blocked</Badge>
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                <th style={th}>Step</th>
                <th style={th}>Channel</th>
                <th style={th}>Delay</th>
                <th style={th}>Variant</th>
                <th style={th}>Message</th>
                <th style={th}>Sent</th>
                <th style={th}>Reply rate</th>
                <th style={th}>Meeting rate</th>
              </tr>
            </thead>
            <tbody>
              {s.steps.flatMap((st) =>
                st.variants.map((v) => {
                  const vs = s.stats.variants.find((x) => x.stepId === st.id && x.variantId === v.id);
                  return (
                    <tr key={`${st.id}-${v.id}`}>
                      <td style={{ ...td, fontFamily: mono }}>{st.id}</td>
                      <td style={td}><ChannelBadge channel={st.channel} /></td>
                      <td style={{ ...td, fontFamily: mono }}>+{st.delayDays}d</td>
                      <td style={{ ...td, fontFamily: mono }}>{v.id}</td>
                      <td style={{ ...td, fontSize: 12, color: C.muted, maxWidth: 380 }}>
                        {v.subject && <div style={{ color: C.text }}>{v.subject}</div>}
                        {v.body}
                      </td>
                      <td style={{ ...td, fontFamily: mono }}>{vs?.sent ?? 0}</td>
                      <td style={{ ...td, fontFamily: mono }}>{vs ? `${pct(vs.replyRate)} (${vs.replies})` : '–'}</td>
                      <td style={{ ...td, fontFamily: mono }}>{vs ? `${pct(vs.meetingRate)} (${vs.meetings})` : '–'}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
          {s.stats.abVerdicts.length > 0 && (
            <div style={{ marginTop: 10 }}>
              {s.stats.abVerdicts.map((v) => (
                <div key={v} style={{ fontSize: 12, color: /wins/.test(v) ? C.green : C.muted, fontFamily: mono }}>A/B · {v}</div>
              ))}
            </div>
          )}
        </Panel>
      ))}
    </>
  );
}

function ChannelBadge({ channel }: { channel: SequenceChannel }) {
  return <Badge color={channel === 'email' ? C.blue : channel === 'linkedin' ? C.accent : C.text}>{channel}</Badge>;
}

// ---------- Approval queue ----------
function QueueTab({ snap, items, run, busy }: TabProps & { snap: DashboardSnapshot; items: OutboxItem[] }) {
  const [contact, setContact] = useState<Record<string, string>>({});
  const leadOf = (m: OutboxItem) => snap.leads.find((l) => l.id === m.leadId);
  return (
    <Panel title="Human-in-the-loop queue · nothing is sent automatically">
      <div style={{ color: C.muted, fontSize: 12, marginBottom: 12 }}>
        Approve → send it yourself on the channel → Mark sent. Low-confidence leads can’t be approved or marked sent. “Check due steps” queues the next cadence steps.
        <span style={{ marginLeft: 8 }}>
          <Btn disabled={busy} onClick={() => void run('queue')}>Check due steps</Btn>
        </span>
      </div>
      {items.length === 0 && <div style={{ color: C.muted }}>Nothing waiting.</div>}
      <div style={{ display: 'grid', gap: 10 }}>
        {items.map((m) => {
          const lead = leadOf(m);
          return (
            <div key={m.id} style={{ background: C.raised, border: `1px solid ${C.border}`, borderLeft: `3px solid ${STATUS_COLOR[m.status]}`, borderRadius: 6, padding: 12 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
                <span style={{ fontFamily: mono, color: C.muted }}>{m.id}</span>
                <Badge color={STATUS_COLOR[m.status]}>{m.status.replace('_', ' ')}</Badge>
                <ChannelBadge channel={m.channel} />
                <span style={{ fontSize: 12, color: C.muted }}>
                  {m.sequenceId} · step {m.stepId} · variant {m.variantId} · lead #{lead?.index ?? '?'} {lead?.linkedinProfile?.name ?? lead?.author}
                </span>
                {lead && confidenceBadge(lead)}
                <span style={{ marginLeft: 'auto', fontSize: 12, color: C.muted }}>to: {m.to ?? '—'}</span>
              </div>
              {m.subject && <div style={{ fontWeight: 600, marginBottom: 4 }}>{m.subject}</div>}
              <div style={{ whiteSpace: 'pre-wrap', fontSize: 13 }}>{m.body}</div>
              {m.blockReason && <div style={{ color: C.red, fontSize: 12, marginTop: 8 }}>Blocked: {m.blockReason}</div>}
              <div style={{ display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                {m.status === 'pending_approval' && <Btn tone="success" disabled={busy} onClick={() => void run(`q approve ${m.id}`)}>Approve</Btn>}
                {m.status === 'approved' && <Btn tone="primary" disabled={busy} onClick={() => void run(`q sent ${m.id}`)}>Mark sent</Btn>}
                {m.status === 'blocked' && lead && (
                  <>
                    <input
                      style={{ ...inputStyle, width: 220 }}
                      placeholder={`${m.channel} for lead #${lead.index}`}
                      value={contact[m.id] ?? ''}
                      onChange={(e) => setContact({ ...contact, [m.id]: e.target.value })}
                    />
                    <Btn
                      disabled={busy || !(contact[m.id] ?? '').trim() || /\s/.test((contact[m.id] ?? '').trim())}
                      onClick={() => void run(`contact ${lead.index} ${m.channel} ${(contact[m.id] ?? '').trim()}`)}
                    >
                      Save contact
                    </Btn>
                    <Btn disabled={busy} onClick={() => void run(`q retry ${m.id}`)}>Retry</Btn>
                  </>
                )}
                <Btn tone="danger" disabled={busy} onClick={() => void run(`q reject ${m.id}`)}>Reject</Btn>
                {lead && (m.status === 'approved' || m.status === 'pending_approval') && (
                  <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 4 }}>
                    <Btn disabled={busy} onClick={() => void run(`replied ${lead.index}`)}>Lead replied</Btn>
                    <Btn disabled={busy} onClick={() => void run(`meeting ${lead.index}`)}>Meeting booked</Btn>
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </Panel>
  );
}
