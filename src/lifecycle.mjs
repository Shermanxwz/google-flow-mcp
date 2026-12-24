import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertLocal, inspectFile, inventory, removeEmpty, unlinkExact } from './maintenance-files.mjs';

const PROTECTED_BASENAMES = new Set(['AGENTS.md', 'README.md', '.gitkeep', 'flow_helper.py']);

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function isInsideDir(targetPath, rootDir) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function checkedStateFile(config, file) {
  const row = inspectFile(config.stateDir, file, { respectKeep: false });
  if (!row && fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error('FLOW_UNSAFE_STATE_FILE');
  return row;
}

function errorName(error) {
  const name = error?.code || error?.message;
  return typeof name === 'string' && /^[A-Z0-9_]{2,50}$/.test(name) ? name : 'FLOW_MAINTENANCE_FAILED';
}

export function sanitizeSlug(raw, fallback = 'flow-asset') {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
  return cleaned || fallback;
}

export class LifecycleManager {
  constructor(config) {
    this.config = config;
    this._timer = null;
    this.lastCleanupError = null;
    for (const dir of [config.stateDir, config.outputsDir, config.tempDir]) assertLocal(dir);
    ensureDir(config.stateDir);
    ensureDir(config.stagingDir);
    ensureDir(config.workspaceDir);
    ensureDir(config.outputsDir);
    ensureDir(config.tempDir);
  }

  loadState({ strict = false } = {}) {
    try {
      checkedStateFile(this.config, this.config.stateFile);
      const parsed = JSON.parse(fs.readFileSync(this.config.stateFile, 'utf8'));
      if (strict && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
          ('trackedDownloads' in parsed && !Array.isArray(parsed.trackedDownloads)))) {
        throw new Error('FLOW_INVALID_STATE');
      }
      return {
        ...(strict ? parsed : {}),
        version: 1,
        pinnedProjectUrl: parsed.pinnedProjectUrl || this.config.pinnedFlowUrl,
        lastProjectTitle: parsed.lastProjectTitle || '',
        accountCredits: parsed.accountCredits && typeof parsed.accountCredits === 'object' ? parsed.accountCredits : null,
        imageDefaults: parsed.imageDefaults && typeof parsed.imageDefaults === 'object' ? parsed.imageDefaults : null,
        knownProjects: Array.isArray(parsed.knownProjects) ? parsed.knownProjects : [],
        trackedDownloads: Array.isArray(parsed.trackedDownloads) ? parsed.trackedDownloads : [],
        createdTabUrls: Array.isArray(parsed.createdTabUrls) ? parsed.createdTabUrls : [],
        lastCleanupAt: parsed.lastCleanupAt || null,
        lastCleanupSummary: parsed.lastCleanupSummary || null,
      };
    } catch (error) {
      if (strict && error.code !== 'ENOENT') throw error;
      return {
        version: 1,
        pinnedProjectUrl: this.config.pinnedFlowUrl,
        lastProjectTitle: '',
        accountCredits: null,
        imageDefaults: null,
        knownProjects: [],
        trackedDownloads: [],
        createdTabUrls: [],
        lastCleanupAt: null,
        lastCleanupSummary: null,
      };
    }
  }

  saveState(state) {
    checkedStateFile(this.config, this.config.stateFile);
    ensureDir(this.config.stateDir);
    const tmp = `${this.config.stateFile}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, this.config.stateFile);
  }

  updatePinnedProject(url, title = '') {
    if (!url || !/^https:\/\/flow\.google\.com\//i.test(url)) return;
    const state = this.loadState();
    state.pinnedProjectUrl = url;
    if (title) state.lastProjectTitle = title;
    this.saveState(state);
  }

  updateAccountCredits(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    const state = this.loadState();
    state.accountCredits = {
      ...(state.accountCredits || {}),
      ...snapshot,
      updatedAt: snapshot.updatedAt || new Date().toISOString(),
    };
    this.saveState(state);
  }

  updateImageDefaults(defaults) {
    if (!defaults || typeof defaults !== 'object') return;
    const state = this.loadState();
    state.imageDefaults = {
      ...(state.imageDefaults || {}),
      ...defaults,
      updatedAt: new Date().toISOString(),
    };
    this.saveState(state);
  }

  updateKnownProjects(projects) {
    if (!Array.isArray(projects) || projects.length === 0) return;
    const state = this.loadState();
    const cleaned = [];
    const seen = new Set();
    for (const p of projects) {
      const url = String(p?.url || '').trim();
      const name = String(p?.name || '').trim();
      const id = String(p?.id || '').trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      cleaned.push({ id, name: name || id || url, url });
    }
    if (cleaned.length > 0) {
      state.knownProjects = cleaned.slice(0, 40);
      this.saveState(state);
    }
  }

  registerTrackedDownload(filePath) {
    if (!filePath) return;
    const resolved = path.resolve(filePath);
    const row = inspectFile(this.config.browserDownloadsDir, resolved);
    if (!row) return;
    const state = this.loadState({ strict: true });
    state.trackedDownloads = state.trackedDownloads.filter(item => item?.path !== resolved).slice(-499);
    state.trackedDownloads.push({ path: resolved, at: Date.now(), identity: row.identity });
    this.saveState(state);
  }

  recordRun(entry) {
    try {
      ensureDir(this.config.stateDir);
      const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
      fs.appendFileSync(this.config.runsLogFile, `${line}\n`, 'utf8');
    } catch {
      // Telemetry is best-effort.
    }
  }

  buildOutputPath({ destDir = '', baseName = 'flow-asset', ext = '.png' } = {}) {
    const targetDir = destDir ? path.resolve(destDir) : this.config.outputsDir;
    ensureDir(targetDir);
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const slug = sanitizeSlug(baseName);
    const normalizedExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
    return path.join(targetDir, `${ts}-${slug}${normalizedExt}`);
  }

  adoptDownloadedFile(sourcePath, { destDir = '', baseName = '', removeSource = true, expectedIdentity = '' } = {}) {
    const src = path.resolve(sourcePath);
    const managed = isInsideDir(src, this.config.browserDownloadsDir);
    const original = inspectFile(managed ? this.config.browserDownloadsDir : path.dirname(src), src);
    if (!original || (expectedIdentity && expectedIdentity !== original.identity)) throw new Error('FLOW_UNSAFE_DOWNLOAD');
    const ext = path.extname(src) || '.png';
    const rawName = baseName || path.basename(src, ext);
    let dest = this.buildOutputPath({ destDir, baseName: rawName, ext });
    if (fs.lstatSync(dest, { throwIfNoEntry: false })) {
      dest = path.join(path.dirname(dest), crypto.randomUUID() + ext);
    }
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    const stat = fs.lstatSync(dest);
    if (!stat.isFile() || stat.size !== original.size) throw new Error('FLOW_COPY_CHANGED');
    let sourceRemoved = false;
    if (removeSource && managed && expectedIdentity) {
      try {
        unlinkExact(original);
        sourceRemoved = true;
      } catch (error) {
        // Retry only an unchanged duplicate. Never register a replacement by path.
        if (inspectFile(original.root, src)?.identity === original.identity) this.registerTrackedDownload(src);
        console.warn('[flow] download cleanup deferred', errorName(error));
      }
    }
    return { path: dest, size: stat.size, sourceRemoved };
  }

  getStorageReport() {
    try {
      return this._storageReport();
    } catch (error) {
      return { ok: false, error: errorName(error), lastCleanupError: this.lastCleanupError };
    }
  }

  _storageReport() {
    const stagingFiles = inventory(this.config.stagingDir, { reportOnly: true });
    const outputFiles = inventory(this.config.outputsDir, { reportOnly: true });
    const tempFiles = inventory(this.config.tempDir, { reportOnly: true });
    const keepFiles = inventory(this.config.keepDir, { reportOnly: true });
    const state = this.loadState({ strict: true });
    assertLocal(this.config.browserDownloadsDir);
    const trackedExisting = state.trackedDownloads.filter(d =>
      inspectFile(this.config.browserDownloadsDir, d?.path, { checkMount: false }));

    const sumBytes = (arr) => arr.reduce((acc, f) => acc + f.size, 0);
    let runsLines = 0;
    let runsBytes = 0;
    const log = checkedStateFile(this.config, this.config.runsLogFile);
    if (log) {
      runsBytes = log.size;
      if (runsBytes > 32 * 1024 * 1024) throw new Error('FLOW_LOG_LIMIT');
      runsLines = fs.readFileSync(this.config.runsLogFile, 'utf8').split(/\r?\n/).filter(Boolean).length;
    }

    return {
      ok: !this.lastCleanupError,
      lastCleanupError: this.lastCleanupError,
      workspaceDir: this.config.workspaceDir,
      staging: { files: stagingFiles.length, bytes: sumBytes(stagingFiles) },
      outputs: { files: outputFiles.length, bytes: sumBytes(outputFiles) },
      temp: { files: tempFiles.length, bytes: sumBytes(tempFiles) },
      keepProtected: { files: keepFiles.length, bytes: sumBytes(keepFiles) },
      trackedBrowserDownloads: trackedExisting.length,
      runsLog: { entries: runsLines, bytes: runsBytes },
      policy: {
        stagingTtlHours: this.config.stagingTtlHours,
        tempTtlHours: this.config.tempTtlHours,
        downloadTtlDays: this.config.downloadTtlDays,
        workspaceTtlDays: this.config.workspaceTtlDays,
        workspaceMaxMb: this.config.workspaceMaxMb,
        maxRunsLogEntries: this.config.maxRunsLogEntries,
      },
      lastCleanupAt: state.lastCleanupAt,
    };
  }

  runCleanup(options = {}) {
    try {
      const report = this._cleanup(options);
      if (!report.dryRun && report.scope === 'all') this.lastCleanupError = null;
      return report;
    } catch (error) {
      if (!options.dryRun) this.lastCleanupError = { at: new Date().toISOString(), code: errorName(error) };
      throw error;
    }
  }

  _cleanup({ dryRun = false, scope = 'all', nowMs = Date.now() } = {}) {
    const scopes = new Set(scope === 'all' ? ['staging', 'downloads', 'workspace', 'logs'] : [scope]);
    const summary = {
      ok: true,
      dryRun: Boolean(dryRun),
      scope,
      at: new Date(nowMs).toISOString(),
      removedFiles: 0,
      reclaimedBytes: 0,
      details: {
        staging: { removed: 0, bytes: 0 },
        downloads: { removed: 0, bytes: 0 },
        workspaceTtl: { removed: 0, bytes: 0 },
        workspaceQuota: { removed: 0, bytes: 0 },
        logsCompacted: { removedEntries: 0, reclaimedBytes: 0 },
      },
      candidates: [],
    };

    const deadline = Date.now() + 10_000;
    const state = this.loadState({ strict: true });
    if (scopes.has('downloads')) assertLocal(this.config.browserDownloadsDir);
    if (scopes.has('workspace')) {
      assertLocal(this.config.tempDir);
      assertLocal(this.config.outputsDir);
    }
    if (scopes.has('logs')) checkedStateFile(this.config, this.config.runsLogFile);
    const removeItem = (bucket, file, reason) => {
      if (Date.now() > deadline) throw new Error('FLOW_CLEANUP_LIMIT');
      if (!dryRun) unlinkExact(file);
      summary.candidates.push({ bucket, path: file.path, reason, bytes: file.size });
      summary.details[bucket].removed += 1;
      summary.details[bucket].bytes += file.size;
      summary.removedFiles += 1;
      summary.reclaimedBytes += file.size;
    };

    // 1. Staging files TTL
    if (scopes.has('staging')) {
      const cutoff = nowMs - this.config.stagingTtlHours * 3600 * 1000;
      for (const f of inventory(this.config.stagingDir, { keep: this.config.keepDir })) {
        if (!PROTECTED_BASENAMES.has(f.name) && f.mtimeMs <= cutoff) {
          removeItem('staging', f, 'staging_ttl_expired');
        }
      }
    }

    // 2. Tracked Flow browser downloads TTL (never touches non-Flow personal downloads)
    if (scopes.has('downloads')) {
      const cutoff = nowMs - this.config.downloadTtlDays * 24 * 3600 * 1000;
      const kept = [];
      for (const item of state.trackedDownloads) {
        const p = item?.path;
        if (typeof p !== 'string' || !isInsideDir(p, this.config.browserDownloadsDir)) continue;
        const file = inspectFile(this.config.browserDownloadsDir, p, { checkMount: false });
        if (!file || PROTECTED_BASENAMES.has(file.name) || !Number.isFinite(item.at)) continue;
        // Old records had no identity. A later write invalidates their claim on this name.
        if (item.identity ? item.identity !== file.identity : !(item.at >= file.mtimeMs)) continue;
        if (Math.max(item.at, file.mtimeMs) <= cutoff) {
          removeItem('downloads', file, 'tracked_download_ttl_expired');
        } else {
          kept.push(item);
        }
      }
      if (!dryRun) {
        state.trackedDownloads = kept;
      }
    }

    // 3. Workspace outputs (workspaceTtlDays) + temp (tempTtlHours) TTL & LRU disk quota
    if (scopes.has('workspace')) {
      const tempCutoff = nowMs - (this.config.tempTtlHours || 6) * 3600 * 1000;
      const outputCutoff = nowMs - this.config.workspaceTtlDays * 24 * 3600 * 1000;
      const dirs = [];
      const tempFiles = inventory(this.config.tempDir, { keep: this.config.keepDir, dirs });
      const outputFiles = inventory(this.config.outputsDir, { keep: this.config.keepDir });
      const survivors = [];

      for (const f of tempFiles) {
        if (PROTECTED_BASENAMES.has(f.name) || isInsideDir(f.path, this.config.keepDir)) continue;
        if (f.mtimeMs <= tempCutoff) {
          removeItem('workspaceTtl', f, 'temp_ttl_expired');
        } else {
          survivors.push(f);
        }
      }
      for (const f of outputFiles) {
        if (PROTECTED_BASENAMES.has(f.name) || isInsideDir(f.path, this.config.keepDir)) continue;
        if (f.mtimeMs <= outputCutoff) {
          removeItem('workspaceTtl', f, 'workspace_ttl_expired');
        } else {
          survivors.push(f);
        }
      }
      const maxBytes = this.config.workspaceMaxMb * 1024 * 1024;
      let totalBytes = survivors.reduce((acc, f) => acc + f.size, 0);
      if (totalBytes > maxBytes) {
        survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const f of survivors) {
          if (totalBytes <= maxBytes) break;
          removeItem('workspaceQuota', f, 'workspace_quota_lru');
          totalBytes -= f.size;
        }
      }
      if (!dryRun) removeEmpty(this.config.tempDir, dirs);
    }

    // 4. Compact bounded runs.jsonl
    const log = scopes.has('logs') && checkedStateFile(this.config, this.config.runsLogFile);
    if (log) {
      if (log.size > 32 * 1024 * 1024) throw new Error('FLOW_LOG_LIMIT');
      const raw = fs.readFileSync(this.config.runsLogFile, 'utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean);
      const maxEntries = this.config.maxRunsLogEntries;
      if (lines.length > maxEntries) {
        const kept = lines.slice(-maxEntries);
        const nextRaw = `${kept.join('\n')}\n`;
        const reclaimed = Math.max(0, Buffer.byteLength(raw) - Buffer.byteLength(nextRaw));
        summary.details.logsCompacted = {
          removedEntries: lines.length - kept.length,
          reclaimedBytes: reclaimed,
        };
        summary.reclaimedBytes += reclaimed;
        if (!dryRun) {
          const tmp = `${this.config.runsLogFile}.${crypto.randomUUID()}.tmp`;
          fs.writeFileSync(tmp, nextRaw, { flag: 'wx', mode: 0o600 });
          try {
            if (checkedStateFile(this.config, log.path)?.identity !== log.identity) throw new Error('FLOW_LOG_CHANGED');
            fs.renameSync(tmp, log.path);
          } finally {
            fs.rmSync(tmp, { force: true });
          }
        }
      }
    }

    if (!dryRun) {
      if (scope === 'all') state.lastCleanupAt = summary.at;
      state.lastCleanupSummary = {
        removedFiles: summary.removedFiles,
        reclaimedBytes: summary.reclaimedBytes,
        details: summary.details,
      };
      this.saveState(state);
    }

    if (summary.candidates.length > 50) {
      summary.candidatesTruncated = summary.candidates.length - 50;
      summary.candidates = summary.candidates.slice(0, 50);
    }
    return summary;
  }

  startPeriodicMaintenance({ startupDelayMs = 30_000 } = {}) {
    if (this._timer) return;
    const maybeStartupCatchup = () => {
      try {
        const st = this.loadState();
        const lastMs = st.lastCleanupAt ? Date.parse(st.lastCleanupAt) : 0;
        if (!Number.isFinite(lastMs) || !lastMs || Date.now() - lastMs >= this.config.cleanupIntervalMs) {
          this.runCleanup({ dryRun: false, scope: 'all' });
        }
      } catch (error) {
        console.warn('[flow] background maintenance incomplete', errorName(error));
      }
    };
    this._startupTimer = setTimeout(maybeStartupCatchup, Math.max(0, startupDelayMs));
    this._startupTimer.unref?.();
    this._timer = setInterval(() => {
      try {
        this.runCleanup({ dryRun: false, scope: 'all' });
      } catch (error) {
        console.warn('[flow] background maintenance incomplete', errorName(error));
      }
    }, this.config.cleanupIntervalMs);
    this._timer.unref?.();
  }

  stopPeriodicMaintenance() {
    if (this._startupTimer) {
      clearTimeout(this._startupTimer);
      this._startupTimer = null;
    }
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}
