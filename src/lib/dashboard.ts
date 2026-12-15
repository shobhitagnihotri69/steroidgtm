/**
 * Read model for the Command Center UI (/api/state, /api/command). Server-only (reads state.json).
 * The page imports these types only.
 */
import { createDefaultRegistry, type ProviderCapability } from './providers';
import { sequenceStats, type SequenceStats } from './sequences';
import { loadState } from './store';
import type { OutboxItem, PipelineState, RadarConfig, Sequence, SignalLead } from './types';

export interface ProviderView {
  id: string;
  name: string;
  costUsd: number;
  capabilities: ProviderCapability[];
  enabled: boolean;
  available: boolean;
  requires?: string;
}

export interface DashboardSnapshot {
  config: RadarConfig;
  leads: SignalLead[];
  providers: ProviderView[];
  sequences: Array<Sequence & { stats: SequenceStats }>;
  outbox: OutboxItem[];
  totalSpentUsd: number;
  lastScanAt?: string;
  monidConnected: boolean;
}

export function buildSnapshot(state: PipelineState = loadState()): DashboardSnapshot {
  const registry = createDefaultRegistry(state.config);
  return {
    config: state.config,
    leads: state.leads,
    providers: registry.list().map((p) => ({
      id: p.id,
      name: p.name,
      costUsd: p.costUsd,
      capabilities: p.capabilities,
      enabled: p.enabled,
      available: p.available ? p.available() : true,
      requires: p.requires,
    })),
    sequences: (state.sequences ?? []).map((s) => ({ ...s, stats: sequenceStats(state, s.id) })),
    outbox: state.outbox ?? [],
    totalSpentUsd: state.totalSpentUsd ?? 0,
    lastScanAt: state.lastScanAt,
    monidConnected: registry.get('monid-free')?.available?.() ?? false,
  };
}
