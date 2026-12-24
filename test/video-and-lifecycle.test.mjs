import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { LifecycleManager } from '../src/lifecycle.mjs';
import { TOOLS } from '../src/server.mjs';

function mkLc(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-lc2-'));
  const browserConfig = path.join(root, 'browser-config');
  fs.mkdirSync(path.join(browserConfig, 'Downloads'), { recursive: true });
  const config = loadConfig({
    FLOW_BACKEND: 'playwright-cdp',
    FLOW_PORT: '0',
    FLOW_CLOUD_BROWSER_ENV_FILE: path.join(root, 'missing.env'),
    FLOW_BROWSER_CONFIG_DIR: browserConfig,
    FLOW_WORKSPACE_DIR: path.join(root, 'workspace'),
    FLOW_STATE_DIR: path.join(root, 'state'),
    FLOW_WORKSPACE_TTL_DAYS: '1',
    FLOW_TEMP_TTL_HOURS: '6',
    ...overrides,
  });
  return { root, config, lc: new LifecycleManager(config) };
}

test('updateImageDefaults always stamps fresh updatedAt', () => {
  const { root, lc } = mkLc();
  try {
    const stale = '2020-01-01T00:00:00.000Z';
    lc.updateImageDefaults({ resolution: '2K', updatedAt: stale });
    const saved = lc.loadState().imageDefaults;
    assert.equal(saved.resolution, '2K');
    assert.notEqual(saved.updatedAt, stale);
    assert.ok(Date.parse(saved.updatedAt) > Date.parse(stale));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('temp/ enforces independent 6h TTL and prunes empty subdirs while outputs/ keeps 24h TTL', () => {
  const { root, config, lc } = mkLc();
  try {
    const sub = path.join(config.tempDir, 'nested');
    fs.mkdirSync(sub, { recursive: true });
    const oldTemp = path.join(sub, 'inspect.jpg');
    const midOutput = path.join(config.outputsDir, 'final.jpg');
    fs.writeFileSync(oldTemp, 'tmp');
    fs.writeFileSync(midOutput, 'out');
    const tenHoursAgo = new Date(Date.now() - 10 * 3600 * 1000);
    fs.utimesSync(oldTemp, tenHoursAgo, tenHoursAgo);
    fs.utimesSync(midOutput, tenHoursAgo, tenHoursAgo);

    lc.runCleanup({ dryRun: false, scope: 'workspace' });
    assert.equal(fs.existsSync(oldTemp), false);
    assert.equal(fs.existsSync(sub), false);
    assert.equal(fs.existsSync(midOutput), true);
    assert.equal(lc.getStorageReport().policy.tempTtlHours, 6);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('startPeriodicMaintenance runs startup catch-up cleanup when lastCleanupAt is null', async () => {
  const { root, lc } = mkLc();
  try {
    assert.equal(lc.loadState().lastCleanupAt, null);
    lc.startPeriodicMaintenance({ startupDelayMs: 25 });
    await new Promise((r) => setTimeout(r, 80));
    lc.stopPeriodicMaintenance();
    assert.ok(lc.loadState().lastCleanupAt, 'expected lastCleanupAt to be populated');
  } finally {
    lc.stopPeriodicMaintenance();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('TOOLS exposes flow_generate_video with paid-credit guardrail default false', () => {
  const tool = TOOLS.find((t) => t.name === 'flow_generate_video');
  assert.ok(tool, 'flow_generate_video missing from TOOLS');
  assert.equal(tool.inputSchema.properties.allow_paid_credits.default, false);
  assert.deepEqual(tool.inputSchema.properties.aspect_ratio.enum, ['16:9', '9:16']);
});
