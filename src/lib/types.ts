/** 'jobs' = public job-board postings (company-level signal, no person behind it). */
export type FreeChannel = 'reddit' | 'youtube' | 'tiktok' | 'hackernews' | 'github' | 'jobs' | 'web';

export type IntentTag = 'buy_intent' | 'competitor_mention' | 'bug_report' | 'question' | 'self_promo';

export interface JobBoardRef {
  provider: 'ashby' | 'greenhouse' | 'lever';
  /** Board slug, e.g. "acme" for jobs.ashbyhq.com/acme or boards.greenhouse.io/acme. */
  slug: string;
  /** Display name; defaults to the slug. */
  company?: string;
}

/** How sure we are that a handle maps to a real, identifiable person. Paid lookups and outreach require >= medium. */
export type Confidence = 'high' | 'medium' | 'low';

export interface RadarConfig {
  productName: string;
  icp: string;
  keywords: string[];
  competitors: string[];
  freeChannels: FreeChannel[];
  outboundChannel: 'linkedin';
  maxLeadsPerScan: number;
  autoEnrichMinScore?: number;
  /** Set by `icp from`: buyer roles and pain phrases used for scoring and drafting. */
  icpRoles?: string[];
  painKeywords?: string[];
  /** Provider ids turned off with "providers disable <id>". */
  disabledProviders?: string[];
  /** Authors whose signals are always dropped (case-insensitive, leading @ / u/ ignored). */
  negativeAuthors?: string[];
  /** Signals whose title/snippet contain any of these phrases are dropped. */
  negativeTerms?: string[];
  /** Keep self-promo / creator content instead of dropping it (default false). */
  keepSelfPromo?: boolean;
  /** Public Ashby / Greenhouse / Lever boards scanned by the job-boards provider. */
  jobBoards?: JobBoardRef[];
  /** Packages searched by github-imports (default: e2b, @e2b/code-interpreter, daytona, modal). */
  competitorPackages?: string[];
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
  /** Octolens-style tag from intentFilter.ts; absent on leads saved before tagging existed. */
  intentTag?: IntentTag;
  linkedinProfile?: {
    name: string;
    headline: string;
    company: string;
    profileUrl: string;
    /** Identity confidence behind this profile; absent on leads saved before identity resolution existed. */
    confidence?: Confidence;
    /** True only when the LinkedIn result was verified against the resolved name (or self-linked by the person). */
    verified?: boolean;
  };
  draftReply: string;
  draftLinkedInDm: string;
  status: 'new' | 'enriched' | 'approved' | 'skipped';
  createdAt: string;
  /** Where we can reach this person. Filled by enrichment or the `contact` command; used by sequences. */
  contact?: { email?: string; linkedin?: string; x?: string };
}

// ---------- Sequences (multi-channel cadences with A/B variants) ----------
export type SequenceChannel = 'email' | 'linkedin' | 'x';

export interface SequenceVariant {
  id: string; // 'A', 'B', ...
  subject?: string; // email only
  body: string;
}

export interface SequenceStep {
  id: number; // 1-based
  channel: SequenceChannel;
  /** Days after the previous step was sent (step 1: days after enrollment). */
  delayDays: number;
  variants: SequenceVariant[];
}

export interface Sequence {
  id: string; // 's1'
  name: string;
  steps: SequenceStep[];
  createdAt: string;
}

export type EnrollmentStatus = 'active' | 'replied' | 'meeting' | 'stopped' | 'completed';

export interface Enrollment {
  id: string; // 'e1'
  sequenceId: string;
  leadId: string;
  /** 0-based index of the next step to queue. */
  stepIndex: number;
  /** Variant chosen per step id, fixed at enrollment so A/B attribution is stable. */
  variants: Record<number, string>;
  status: EnrollmentStatus;
  enrolledAt: string;
  nextDueAt: string;
  outcomeAt?: string;
}

export type OutboxStatus = 'pending_approval' | 'approved' | 'sent' | 'rejected' | 'blocked' | 'cancelled';

export interface OutboxItem {
  id: string; // 'm1'
  enrollmentId: string;
  sequenceId: string;
  leadId: string;
  stepId: number;
  channel: SequenceChannel;
  variantId: string;
  to?: string;
  subject?: string;
  body: string;
  dueAt: string;
  status: OutboxStatus;
  blockReason?: string;
  approvedAt?: string;
  sentAt?: string;
}

export type AccessStatus = 'pending' | 'approved' | 'revoked';

export interface AccessRequest {
  email: string;
  status: AccessStatus;
  requestedAt: string;
  updatedAt: string;
}

export interface PipelineState {
  /** Email-gated access requests, keyed by normalized email. */
  accessRequests?: Record<string, AccessRequest>;
  config: RadarConfig;
  leads: SignalLead[];
  traces: MonidTraceStep[];
  totalSpentUsd?: number;
  lastScanAt?: string;
  sequences?: Sequence[];
  enrollments?: Enrollment[];
  outbox?: OutboxItem[];
  /** Monotonic counters for short ids (s1, e1, m1). */
  counters?: { sequence?: number; enrollment?: number; outbox?: number };
}
