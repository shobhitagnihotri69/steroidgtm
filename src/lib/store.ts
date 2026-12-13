import fs from 'node:fs';
import path from 'node:path';
import type { PipelineState, RadarConfig, SignalLead } from './types';

const ROOT = process.cwd();
const DEFAULT_CONFIG_PATH = path.join(ROOT, 'radar.config.json');
const IS_VERCEL = Boolean(process.env.VERCEL);
const DATA_DIR = IS_VERCEL ? path.join('/tmp', 'steroidgtm') : path.join(ROOT, 'data');
const RUNTIME_CONFIG_PATH = IS_VERCEL ? path.join(DATA_DIR, 'radar.config.json') : DEFAULT_CONFIG_PATH;
const STATE_PATH = path.join(DATA_DIR, 'state.json');
const OPENCRM_PATH = path.join(DATA_DIR, 'opencrm.md');

export function getOpenCrmPath(): string {
  return OPENCRM_PATH;
}

export function loadConfig(): RadarConfig {
  const targetPath = fs.existsSync(RUNTIME_CONFIG_PATH) ? RUNTIME_CONFIG_PATH : DEFAULT_CONFIG_PATH;
  const raw = fs.readFileSync(targetPath, 'utf8');
  return JSON.parse(raw) as RadarConfig;
}

export function saveConfig(config: RadarConfig): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(RUNTIME_CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf8');
}

export function loadState(): PipelineState {
  const config = loadConfig();
  if (!fs.existsSync(STATE_PATH)) {
    return { config, leads: [], traces: [] };
  }
  const parsed = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) as PipelineState;
  return { ...parsed, config };
}

function renderOpenCrmMarkdown(state: PipelineState): string {
  const lines: string[] = [
    `# OpenCRM Pipeline — ${state.config.productName}`,
    '',
    `- **ICP:** ${state.config.icp}`,
    `- **Free Discovery Channels:** ${state.config.freeChannels.join(', ')} ($0 via Monid FreeAPI)`,
    `- **Targeted Outbound Channel:** ${state.config.outboundChannel}`,
    `- **Last Scan:** ${state.lastScanAt ?? 'never'}`,
    '',
    '## Leads',
    '',
  ];

  if (state.leads.length === 0) {
    lines.push('_No leads scanned yet. Text `scan` in iMessage to run Monid FreeAPI discovery._');
  } else {
    for (const lead of state.leads) {
      lines.push(
        `### #${lead.index} [${lead.status.toUpperCase()}] (${lead.intentScore}/10) — ${lead.source.toUpperCase()} · ${lead.author}`,
        `- **Title:** ${lead.title}`,
        `- **URL:** ${lead.url}`,
        `- **Why:** ${lead.intentReason}`,
        lead.linkedinProfile
          ? `- **LinkedIn:** ${lead.linkedinProfile.name} (${lead.linkedinProfile.headline} @ ${lead.linkedinProfile.company}) — ${lead.linkedinProfile.profileUrl}`
          : `- **LinkedIn:** _Not enriched yet (reply \`enrich ${lead.index}\`)_`,
        `- **Draft Reply:** ${lead.draftReply}`,
        `- **Draft LinkedIn DM:** ${lead.draftLinkedInDm}`,
        ''
      );
    }
  }

  return lines.join('\n');
}

export function saveState(state: PipelineState): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.writeFileSync(OPENCRM_PATH, renderOpenCrmMarkdown(state), 'utf8');
}

export function findLeadByIndex(leads: SignalLead[], idx: number): SignalLead | undefined {
  return leads.find((l) => l.index === idx);
}
