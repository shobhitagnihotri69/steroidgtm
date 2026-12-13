export type FreeChannel = 'reddit' | 'youtube' | 'tiktok' | 'hackernews' | 'github';

export interface RadarConfig {
  productName: string;
  icp: string;
  keywords: string[];
  competitors: string[];
  freeChannels: FreeChannel[];
  outboundChannel: 'linkedin';
  maxLeadsPerScan: number;
  autoEnrichMinScore?: number;
}

export interface MonidTraceStep {
  step: 'discover' | 'inspect' | 'run';
  channel: string;
  skill?: 'buyer-signals' | 'competitor-watch' | 'growth-teardown' | 'linkedin-enrich';
  provider?: string;
  endpoint?: string;
  costUsd: number;
  summary: string;
  timestamp: string;
}

export interface SignalLead {
  id: string;
  index: number;
  source: FreeChannel;
  author: string;
  title: string;
  snippet: string;
  url: string;
  intentScore: number;
  intentReason: string;
  linkedinProfile?: {
    name: string;
    headline: string;
    company: string;
    profileUrl: string;
  };
  draftReply: string;
  draftLinkedInDm: string;
  status: 'new' | 'enriched' | 'approved' | 'skipped';
  createdAt: string;
}

export interface PipelineState {
  config: RadarConfig;
  leads: SignalLead[];
  traces: MonidTraceStep[];
  totalSpentUsd?: number;
  lastScanAt?: string;
}
