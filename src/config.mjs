import fs from 'node:fs';
import path from 'node:path';

function parseEnvFile(filePath) {
  const out = {};
  if (!filePath) return out;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      let v = trimmed.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      out[k] = v;
    }
  } catch {
    // Missing or unreadable env file degrades gracefully.
  }
  return out;
}

function intEnv(env, key, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[key];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function loadConfig(env = process.env) {
  const cloudBrowserEnvFile = String(env.FLOW_CLOUD_BROWSER_ENV_FILE || '').trim();
  const cbEnv = parseEnvFile(cloudBrowserEnvFile);
  const cdpPort = cbEnv.CB_CDP_PORT || '19222';
  const adminPort = cbEnv.CB_ADMIN_PORT || '18926';
  const browserConfigDir = String(env.FLOW_BROWSER_CONFIG_DIR || cbEnv.CB_CONFIG_DIR || '/opt/cloud-browser/config').trim();
  const workspaceDir = path.resolve(String(env.FLOW_WORKSPACE_DIR || '/var/lib/google-flow-mcp/workspace').trim());
  const stateDir = path.resolve(String(env.FLOW_STATE_DIR || '/var/lib/google-flow-mcp').trim());

  return Object.freeze({
    backend: String(env.FLOW_BACKEND || 'playwright-cdp').trim().toLowerCase(),
    host: String(env.FLOW_HOST || '127.0.0.1').trim(),
    port: intEnv(env, 'FLOW_PORT', 18940, { min: 1024, max: 65535 }),
    cdpEndpoint: String(env.FLOW_CDP_ENDPOINT || `http://127.0.0.1:${cdpPort}`).trim().replace(/\/+$/, ''),
    cdpTimeoutMs: intEnv(env, 'FLOW_CDP_TIMEOUT_MS', 45_000, { min: 5_000, max: 180_000 }),
    cloudBrowserUrl: String(env.FLOW_CLOUD_BROWSER_URL || 'https://browser.example.com').trim().replace(/\/+$/, ''),
    cloudBrowserAdminUrl: String(env.FLOW_CLOUD_BROWSER_ADMIN_URL || `http://127.0.0.1:${adminPort}`).trim().replace(/\/+$/, ''),
    cloudBrowserAdminToken: String(env.FLOW_CLOUD_BROWSER_ADMIN_TOKEN || cbEnv.CB_INTERNAL_TOKEN || '').trim(),
    browserConfigDir,
    browserDownloadsDir: path.join(browserConfigDir, 'Downloads'),
    pinnedFlowUrl: String(env.FLOW_PINNED_URL || 'https://flow.google.com/').trim(),
    workspaceDir,
    outputsDir: path.join(workspaceDir, 'outputs'),
    keepDir: path.resolve(String(env.FLOW_KEEP_DIR || `${workspaceDir}-keep`).trim()),
    tempDir: path.join(workspaceDir, 'temp'),
    stateDir,
    stagingDir: path.join(stateDir, 'staging'),
    stateFile: path.join(stateDir, 'state.json'),
    runsLogFile: path.join(stateDir, 'runs.jsonl'),
    minActionIntervalMs: intEnv(env, 'FLOW_MIN_ACTION_INTERVAL_MS', 3_000, { min: 500, max: 60_000 }),
    minGenerationIntervalMs: intEnv(env, 'FLOW_MIN_GENERATION_INTERVAL_MS', 8_000, { min: 2_000, max: 60_000 }),
    generationJitterMs: intEnv(env, 'FLOW_GENERATION_JITTER_MS', 4_000, { min: 0, max: 15_000 }),
    allowFetchFallback: String(env.FLOW_ALLOW_FETCH_FALLBACK || '').trim().toLowerCase() === 'true',
    defaultWaitTimeoutMs: intEnv(env, 'FLOW_WAIT_TIMEOUT_MS', 120_000, { min: 10_000, max: 600_000 }),
    stagingTtlHours: intEnv(env, 'FLOW_STAGING_TTL_HOURS', 6, { min: 1, max: 168 }),
    tempTtlHours: intEnv(env, 'FLOW_TEMP_TTL_HOURS', 6, { min: 1, max: 168 }),
    downloadTtlDays: intEnv(env, 'FLOW_DOWNLOAD_TTL_DAYS', 7, { min: 1, max: 90 }),
    workspaceTtlDays: intEnv(env, 'FLOW_WORKSPACE_TTL_DAYS', 14, { min: 1, max: 365 }),
    workspaceMaxMb: intEnv(env, 'FLOW_WORKSPACE_MAX_MB', 1024, { min: 64, max: 20_480 }),
    maxRunsLogEntries: intEnv(env, 'FLOW_MAX_RUNS_LOG_ENTRIES', 500, { min: 50, max: 5_000 }),
    cleanupIntervalMs: intEnv(env, 'FLOW_CLEANUP_INTERVAL_MS', 6 * 60 * 60 * 1000, { min: 60_000, max: 7 * 24 * 60 * 60 * 1000 }),
    officialApiBaseUrl: String(env.FLOW_OFFICIAL_API_BASE_URL || '').trim().replace(/\/+$/, ''),
    officialApiKey: String(env.FLOW_OFFICIAL_API_KEY || '').trim(),
    oauthConfigFile: String(env.FLOW_OAUTH_CONFIG_FILE || '/etc/google-flow-mcp/oauth.json').trim(),
  });
}
