import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadConfig } from '../src/config.mjs';
import { LifecycleManager } from '../src/lifecycle.mjs';
import {
  ADD_MEDIA_BTN_SELECTORS,
  UPLOAD_MEDIA_ITEM_SELECTORS,
  buildFlowOutputUrls,
  isPaidUpscaleOption,
  parseAccountCreditsText,
  parseCreditCost,
} from '../src/backends/playwright-cloud-browser.mjs';
import { createBackend, createHttpServer, TOOLS } from '../src/server.mjs';

function makeTempConfig(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'google-flow-mcp-test-'));
  const browserConfig = path.join(root, 'browser-config');
  fs.mkdirSync(path.join(browserConfig, 'Downloads'), { recursive: true });
  return {
    root,
    config: loadConfig({
      FLOW_BACKEND: 'playwright-cdp',
      FLOW_PORT: '0',
      FLOW_CLOUD_BROWSER_ENV_FILE: path.join(root, 'missing.env'),
      FLOW_BROWSER_CONFIG_DIR: browserConfig,
      FLOW_WORKSPACE_DIR: path.join(root, 'workspace'),
      FLOW_STATE_DIR: path.join(root, 'state'),
      FLOW_STAGING_TTL_HOURS: '1',
      FLOW_DOWNLOAD_TTL_DAYS: '1',
      FLOW_WORKSPACE_TTL_DAYS: '1',
      FLOW_WORKSPACE_MAX_MB: '64',
      FLOW_MAX_RUNS_LOG_ENTRIES: '50',
      ...overrides,
    }),
  };
}

test('LifecycleManager enforces TTL, protects keep/AGENTS.md and personal Downloads, and compacts runs log', () => {
  const { root, config } = makeTempConfig();
  try {
    const lc = new LifecycleManager(config);
    const now = Date.now();
    const oldMs = now - 3 * 24 * 3600 * 1000;

    // 1. Expired staging file
    const staleStage = path.join(config.stagingDir, 'old-stage.png');
    fs.writeFileSync(staleStage, Buffer.alloc(1024, 1));
    fs.utimesSync(staleStage, oldMs / 1000, oldMs / 1000);

    // 2. Tracked Flow download (expired) vs untracked personal download (must survive!)
    const trackedDl = path.join(config.browserDownloadsDir, 'flow-gen.png');
    const personalDl = path.join(config.browserDownloadsDir, 'personal-invoice.pdf');
    fs.writeFileSync(trackedDl, Buffer.alloc(2048, 2));
    fs.writeFileSync(personalDl, Buffer.alloc(4096, 3));
    fs.utimesSync(trackedDl, (oldMs - 1000) / 1000, (oldMs - 1000) / 1000);
    const st = lc.loadState();
    st.trackedDownloads.push({ path: trackedDl, at: oldMs });
    lc.saveState(st);

    // 3. Expired workspace output vs protected keep/ and AGENTS.md
    fs.mkdirSync(config.keepDir, { recursive: true });
    const expiredOut = path.join(config.outputsDir, 'old-out.png');
    const freshOut = path.join(config.outputsDir, 'fresh-out.png');
    const keptAsset = path.join(config.keepDir, 'hero-final.png');
    const agentsMd = path.join(config.workspaceDir, 'AGENTS.md');
    fs.writeFileSync(expiredOut, Buffer.alloc(3072, 4));
    fs.utimesSync(expiredOut, oldMs / 1000, oldMs / 1000);
    fs.writeFileSync(freshOut, Buffer.alloc(1024, 5));
    fs.writeFileSync(keptAsset, Buffer.alloc(2048, 6));
    fs.utimesSync(keptAsset, oldMs / 1000, oldMs / 1000);
    fs.writeFileSync(agentsMd, '# Keep me\n');

    // 4. Oversized runs log (60 lines > 50 limit)
    for (let i = 0; i < 60; i += 1) {
      lc.recordRun({ action: 'test', idx: i });
    }

    // Dry run must NOT delete anything
    const dry = lc.runCleanup({ dryRun: true, scope: 'all', nowMs: now });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.removedFiles, 3);
    assert.equal(dry.details.logsCompacted.removedEntries, 10);
    assert.equal(fs.existsSync(staleStage), true);
    assert.equal(fs.existsSync(trackedDl), true);
    assert.equal(fs.existsSync(expiredOut), true);

    // Real cleanup removes only expired managed artifacts
    const real = lc.runCleanup({ dryRun: false, scope: 'all', nowMs: now });
    assert.equal(real.removedFiles, 3);
    assert.equal(fs.existsSync(staleStage), false);
    assert.equal(fs.existsSync(trackedDl), false);
    assert.equal(fs.existsSync(expiredOut), false);
    assert.equal(fs.existsSync(personalDl), true, 'personal non-Flow downloads must never be touched');
    assert.equal(fs.existsSync(freshOut), true);
    assert.equal(fs.existsSync(keptAsset), true, 'keep/ deliverables must never be pruned');
    assert.equal(fs.existsSync(agentsMd), true);

    const remainingLines = fs.readFileSync(config.runsLogFile, 'utf8').trim().split('\n');
    assert.equal(remainingLines.length, 50);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Pluggable backend switches cleanly to official-api adapter', async () => {
  const { root, config } = makeTempConfig({ FLOW_BACKEND: 'official-api' });
  try {
    const lc = new LifecycleManager(config);
    const backend = createBackend(config, lc);
    assert.equal(backend.id, 'official-api');
    assert.equal(backend.capabilities.officialApi, true);
    const st = await backend.getStatus();
    assert.equal(st.backend, 'official-api');
    assert.equal(st.configured, false);
    const sendRes = await backend.sendAgentPrompt({ prompt: 'test' });
    assert.equal(sendRes.error, 'OFFICIAL_FLOW_API_NOT_CONFIGURED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Streamable HTTP MCP serves healthz, tools/list, and zero-wake flow_cleanup cleanly', async () => {
  const { root, config } = makeTempConfig({ FLOW_BACKEND: 'official-api' });
  const lc = new LifecycleManager(config);
  const backend = createBackend(config, lc);
  const httpServer = createHttpServer({ config, lifecycle: lc, backend });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await (await fetch(`${base}/healthz`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'google-flow-mcp');

    const postRpc = async (method, params = {}, id = 1) => {
      const resp = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      assert.equal(resp.status, 200);
      return resp.json();
    };

    const listRes = await postRpc('tools/list', {}, 1);
    const tools = listRes.result?.tools || [];
    const names = tools.map((t) => t.name);
    assert.equal(names.length, TOOLS.length);
    assert.ok(names.includes('flow_generate_image'));
    assert.ok(names.includes('flow_manage_asset'));
    assert.ok(names.includes('flow_mask_edit'));
    assert.ok(names.includes('flow_agent_send'));
    assert.ok(names.includes('flow_cleanup'));
    assert.ok(names.includes('flow_sleep'));

    const maskTool = tools.find((t) => t.name === 'flow_mask_edit');
    assert.equal(maskTool?.inputSchema?.properties?.allow_paid_credits?.default, false);
    assert.equal(config.minGenerationIntervalMs, 8_000);
    assert.equal(config.generationJitterMs, 4_000);
    assert.equal(config.allowFetchFallback, false);

    // Oversized /settings payload (> 64KB) must return 413 PAYLOAD_TOO_LARGE
    const bigRes = await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'x'.repeat(70_000) }),
    });
    assert.equal(bigRes.status, 413);
    const bigJson = await bigRes.json();
    assert.equal(bigJson.error, 'PAYLOAD_TOO_LARGE');

    const cleanupRes = await postRpc('tools/call', { name: 'flow_cleanup', arguments: { dry_run: true, scope: 'all' } }, 2);
    const payload = JSON.parse(cleanupRes.result.content[0].text);
    assert.equal(payload.ok, true);
    assert.equal(payload.dryRun, true);
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Account credits parser and paid-upscale guardrail handle Chinese and English Flow UI', () => {
  const zh = parseAccountCreditsText(`close\nAlex Example\nowner@example.com\nULTRA\n切换账号\nmovie_filter_auto\n10,050 个 Google Flow 点数\n重置时间：1月4日12:21\n可见水印`);
  assert.equal(zh.credits, 10050);
  assert.equal(zh.planTier, 'ULTRA');
  assert.equal(zh.accountEmail, 'owner@example.com');
  assert.match(zh.resetText, /1月4日/);
  assert.equal(zh.visibleWatermarkListed, true);

  const en = parseAccountCreditsText(`PRO\nuser@example.com\n2,400 Google Flow credits\nResets Feb 1, 00:00`);
  assert.equal(en.credits, 2400);
  assert.equal(en.planTier, 'PRO');
  assert.equal(en.accountEmail, 'user@example.com');

  assert.equal(isPaidUpscaleOption('2K 原始大小 (2K)'), false);
  assert.equal(isPaidUpscaleOption('1080p Upscaled'), false);
  assert.equal(isPaidUpscaleOption('4K 已高清重塑'), true);
  assert.equal(isPaidUpscaleOption('8K 已高清重塑'), true);
  assert.equal(isPaidUpscaleOption('4K Upscaled · 50 credits'), true);

  assert.equal(parseCreditCost('生成将消耗 0 个点数'), 0);
  assert.equal(parseCreditCost('Generating will use 20 credits'), 20);
  assert.equal(parseCreditCost('生成将消耗 1,200 个点数'), 1200);
  assert.equal(parseCreditCost(''), null);
});

test('Public OAuth 2.1 endpoint serves RFC 9728 metadata and enforces Bearer introspection', async () => {
  const { root, config } = makeTempConfig({ FLOW_BACKEND: 'official-api' });
  const lc = new LifecycleManager(config);
  const backend = createBackend(config, lc);
  const oauthConfig = {
    public_url: 'https://api.example.com/google-flow/mcp',
    metadata_url: 'https://api.example.com/.well-known/oauth-protected-resource/google-flow/mcp',
    issuer: 'https://api.example.com/memorybridge-auth/realms/memorybridge',
    introspection_endpoint: 'http://127.0.0.1:18080/introspect',
    introspection_client_id: 'google-flow-mcp-resource-server',
    introspection_client_secret: 'test-secret',
    allowed_subjects: ['owner-sub-1'],
    required_scope: 'google_flow',
  };
  const mockFetch = async (_url, opts) => {
    const body = String(opts?.body || '');
    const good = body.includes('token=good-token');
    return {
      ok: true,
      json: async () => good ? {
        active: true,
        iss: oauthConfig.issuer,
        sub: 'owner-sub-1',
        aud: [oauthConfig.public_url],
        scope: 'openid google_flow',
        exp: Math.floor(Date.now() / 1000) + 300,
      } : { active: false },
    };
  };
  const httpServer = createHttpServer({ config, lifecycle: lc, backend, oauthConfig, fetchImpl: mockFetch });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const meta = await (await fetch(`${base}/.well-known/oauth-protected-resource/google-flow/mcp`)).json();
    assert.equal(meta.resource, oauthConfig.public_url);
    assert.deepEqual(meta.scopes_supported, ['google_flow', 'offline_access']);

    const unauth = await fetch(`${base}/google-flow/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get('www-authenticate') || '', /resource_metadata=/);

    const authOk = await fetch(`${base}/google-flow/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer good-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(authOk.status, 200);
    const data = await authOk.json();
    assert.equal((data.result?.tools || []).length, TOOLS.length);
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('_ensureProjectGridView navigates to pinnedProjectUrl then config.pinnedFlowUrl', async () => {
  const { root, config } = makeTempConfig({ FLOW_PINNED_URL: 'https://flow.google.com/project/fallback-id' });
  const lc = new LifecycleManager(config);
  const backend = createBackend(config, lc);
  const visited = [];
  let gridVisible = false;
  const fakePage = {
    keyboard: { async press() {} },
    locator() {
      const loc = {
        first() { return loc; },
        async isVisible() { return gridVisible; },
        async click() {},
        async count() { return 0; },
      };
      return loc;
    },
    async goto(url) {
      visited.push(url);
      gridVisible = true;
    },
  };

  try {
    // 1. Falls back to config.pinnedFlowUrl when state has no custom pinned project.
    assert.equal(await backend._ensureProjectGridView(fakePage), true);
    assert.deepEqual(visited, ['https://flow.google.com/project/fallback-id']);

    // 2. Prefers lifecycle.loadState().pinnedProjectUrl when set.
    visited.length = 0;
    gridVisible = false;
    lc.updatePinnedProject('https://flow.google.com/project/saved-id', 'Saved');
    assert.equal(await backend._ensureProjectGridView(fakePage), true);
    assert.deepEqual(visited, ['https://flow.google.com/project/saved-id']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('_ensureProjectGridView and _uploadOneFileOnPage support new composer add-asset UI without reloading', async () => {
  const { root, config } = makeTempConfig({ FLOW_PINNED_URL: 'https://flow.google.com/project/fallback-id' });
  const sampleFile = path.join(root, 'silver-ref.png');
  fs.writeFileSync(sampleFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const lc = new LifecycleManager(config);
  const backend = createBackend(config, lc);
  const clicked = [];
  const uploadedPaths = [];
  let gotoCount = 0;
  let pickerOpen = false;
  let tileCount = 0;

  // Stub tile reader so upload finishes immediately without waiting 30s
  backend._readMediaTiles = async () => (
    tileCount === 0
      ? [{ title: 'old.png', src: 'https://example.com/old.png' }]
      : [
          { title: 'silver-ref.png', src: 'https://example.com/silver-ref.png' },
          { title: 'old.png', src: 'https://example.com/old.png' },
        ]
  );

  const fakePage = {
    keyboard: {
      async press(key) {
        if (key === 'Escape') pickerOpen = false;
      },
    },
    locator(selector) {
      const loc = {
        first() { return loc; },
        async isVisible() {
          if (selector === 'button[aria-label="在提示框中添加素材"], button[aria-label*="Add" i][aria-label*="prompt" i]') {
            return true;
          }
          if (selector === '.cdk-overlay-pane button:has-text("上传媒体")') {
            return pickerOpen;
          }
          return false;
        },
        async click() {
          clicked.push(selector);
          if (selector === 'button[aria-label="在提示框中添加素材"], button[aria-label*="Add" i][aria-label*="prompt" i]') {
            pickerOpen = true;
          } else if (selector === '.cdk-overlay-pane button:has-text("上传媒体")') {
            tileCount = 1;
          }
        },
        async count() { return 0; },
      };
      return loc;
    },
    async waitForEvent(eventName) {
      assert.equal(eventName, 'filechooser');
      return {
        async setFiles(p) {
          uploadedPaths.push(p);
        },
      };
    },
    async goto() {
      gotoCount += 1;
    },
  };

  try {
    assert.ok(ADD_MEDIA_BTN_SELECTORS.some((s) => s.includes('在提示框中添加素材')));
    assert.ok(UPLOAD_MEDIA_ITEM_SELECTORS.some((s) => s.includes('上传媒体')));
    assert.ok(!UPLOAD_MEDIA_ITEM_SELECTORS.some((s) => s.includes('上传的内容')));

    assert.equal(await backend._ensureProjectGridView(fakePage), true);
    assert.equal(gotoCount, 0);

    const res = await backend._uploadOneFileOnPage(fakePage, sampleFile);
    assert.equal(res.baseName, 'silver-ref.png');
    assert.equal(res.uploadedTile?.title, 'silver-ref.png');
    assert.deepEqual(uploadedPaths, [sampleFile]);
    assert.equal(gotoCount, 0);
    assert.equal(pickerOpen, false, 'asset picker overlay must be dismissed after upload');
    assert.deepEqual(clicked, [
      'button[aria-label="在提示框中添加素材"], button[aria-label*="Add" i][aria-label*="prompt" i]',
      '.cdk-overlay-pane button:has-text("上传媒体")',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('buildFlowOutputUrls emits file_url, preview_url and download_url only for direct outputs files', () => {
  const outputsDir = '/var/lib/google-flow-mcp/workspace/outputs';
  const inside = `${outputsDir}/silver (1).jpg`;
  assert.deepEqual(buildFlowOutputUrls(inside, outputsDir), {
    file_url: 'file:///var/lib/google-flow-mcp/workspace/outputs/silver%20(1).jpg',
    preview_url: '/api/flow/outputs/silver%20(1).jpg',
    download_url: '/api/flow/outputs/silver%20(1).jpg?download=1',
  });
  assert.deepEqual(buildFlowOutputUrls(`${outputsDir}/sub/a.jpg`, outputsDir), {
    file_url: 'file:///var/lib/google-flow-mcp/workspace/outputs/sub/a.jpg',
  });
  assert.deepEqual(buildFlowOutputUrls('/tmp/other.jpg', outputsDir), {
    file_url: 'file:///tmp/other.jpg',
  });
  assert.deepEqual(buildFlowOutputUrls('', outputsDir), {});
});


test('Flow Home only matches a project card after a title was explicitly saved', async t => {
  const { chromium } = await import('playwright-core');
  const { root, config } = makeTempConfig({ FLOW_PINNED_URL: 'https://flow.google.com/' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lc = new LifecycleManager(config);
  const backend = createBackend(config, lc);
  const requested = [];
  let url = 'https://flow.google.com/';
  const page = {
    url: () => url, async bringToFront() {}, async title() { return 'Demo'; },
    async evaluate(fn, name) { requested.push(name); return 'https://flow.google.com/project/demo'; },
    async goto(next) { url = next; },
  };
  const browser = { contexts: () => [{ pages: () => [page] }], async close() {} };
  t.mock.method(chromium, 'connectOverCDP', async () => browser);
  t.mock.method(backend, '_detectHumanTakeover', async () => ({ needed: false }));
  t.mock.method(backend, '_waitForFlowReady', async () => {});
  t.mock.method(lc, 'loadState', () => ({}));
  assert.equal(await backend._withFlowPage(async p => p.url()), 'https://flow.google.com/');
  assert.deepEqual(requested, []);
  lc.loadState.mock.mockImplementation(() => ({ lastProjectTitle: 'Google Flow - Demo' }));
  assert.equal(await backend._withFlowPage(async p => p.url()), 'https://flow.google.com/project/demo');
  assert.deepEqual(requested, ['demo']);
});
