import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('radar.config.json uses FreeAPI channels and avoids X scraping', () => {
  const cfgPath = path.join(process.cwd(), 'radar.config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.deepEqual(cfg.freeChannels, ['reddit', 'youtube', 'tiktok']);
  assert.equal(cfg.outboundChannel, 'linkedin');
  assert.equal(cfg.autoEnrichMinScore, 8);
  assert.ok(Array.isArray(cfg.keywords) && cfg.keywords.length > 0);
});

test('.env.example includes Keiki and Monid keys', () => {
  const envExample = fs.readFileSync(path.join(process.cwd(), '.env.example'), 'utf8');
  assert.match(envExample, /KEIKI_API_KEY=/);
  assert.match(envExample, /KEIKI_SIGNING_SECRET=/);
  assert.match(envExample, /MONID_API_KEY=/);
});
