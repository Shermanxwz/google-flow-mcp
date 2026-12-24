import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadConfig } from '../src/config.mjs';
import { LifecycleManager } from '../src/lifecycle.mjs';
import { assertLocal, inspectFile, unlinkExact } from '../src/maintenance-files.mjs';
import { watchDownload } from '../src/download-watch.mjs';

const day = 86400000;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = loadConfig({
    FLOW_STATE_DIR: path.join(root, 'state'), FLOW_WORKSPACE_DIR: path.join(root, 'workspace'),
    FLOW_BROWSER_CONFIG_DIR: path.join(root, 'browser'), FLOW_CLOUD_BROWSER_ENV_FILE: path.join(root, 'absent'),
  });
  fs.mkdirSync(cfg.browserDownloadsDir, { recursive: true });
  const lc = new LifecycleManager(cfg);
  function old(dir, name) {
    const p = path.join(dir, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'sample');
    fs.utimesSync(p, 1, 1);
    return p;
  }
  return { cfg, root, lc, old };
}

test('remote roots and nested same-device binds are rejected before I/O', () => {
  const table = '1 0 8:0 / / rw - ext4 /dev/root rw\n';
  for (const row of ['2 1 8:0 /backup /opt/demo/backup rw - ext4 /dev/root rw',
    '2 1 0:4 / /opt/demo rw - fuse.cloud cloud rw',
    '2 1 0:6 / /opt/demo/foo\\040bar rw - nfs cloud rw']) {
    assert.throws(() => assertLocal('/opt/demo', table + row), /UNSAFE_MOUNT/);
  }
  assert.throws(() => assertLocal('/mnt/external', table), /UNSAFE_DIRECTORY/);
  assert.throws(() => assertLocal('/srv/demo/CloudDrive2/files', table), /UNSAFE_DIRECTORY/);
});

test('a symlinked root blocks cleanup and reports an error without stamping success', t => {
  const { cfg, root, lc, old } = fixture(t);
  const file = old(root, 'outside/asset');
  fs.rmdirSync(cfg.tempDir);
  fs.symlinkSync(path.dirname(file), cfg.tempDir);
  assert.throws(() => lc.runCleanup(), /UNSAFE_DIRECTORY/);
  assert.equal(lc.loadState().lastCleanupAt, null);
  assert.equal(lc.getStorageReport().lastCleanupError.code, 'FLOW_UNSAFE_DIRECTORY');
  assert.equal(fs.existsSync(file), true);
  fs.unlinkSync(cfg.tempDir);
  fs.mkdirSync(cfg.tempDir);
  lc.runCleanup();
  assert.equal(lc.getStorageReport().lastCleanupError, null);
});

test('ignores nested keep marks, hard links, incomplete files and symlinks', t => {
  const { cfg, root, lc, old } = fixture(t);
  const a = old(cfg.outputsDir, 'keep/a.png');
  old(cfg.outputsDir, 'keep/.keep');
  const b = old(cfg.tempDir, 'working/file.part');
  const c = old(cfg.stagingDir, 'file.crdownload');
  const d = old(cfg.tempDir, 'alias');
  fs.linkSync(d, path.join(root, 'extra'));
  fs.symlinkSync(root, path.join(cfg.tempDir, 'loop'));
  const removed = old(cfg.outputsDir, 'other.png');
  const report = lc.runCleanup();
  assert.equal(report.removedFiles, 1);
  assert.equal(fs.existsSync(removed), false);
  for (const p of [a,b,c,d]) assert.ok(fs.existsSync(p));
});

test('a fresh file at a previously tracked name survives both legacy and identity receipts', t => {
  const { cfg, lc, old } = fixture(t);
  const legacy = old(cfg.browserDownloadsDir, 'legacy.png');
  const updated = old(cfg.browserDownloadsDir, 'new.png');
  lc.registerTrackedDownload(updated);
  const state = lc.loadState();
  state.trackedDownloads.push({ path: legacy, at: 2000 });
  lc.saveState(state);
  for (const file of [legacy, updated]) {
    fs.unlinkSync(file);
    fs.writeFileSync(file, 'replacement');
  }
  const report = lc.runCleanup({ nowMs: Date.now() + 20 * day });
  assert.equal(report.removedFiles, 0);
  assert.equal(lc.loadState().trackedDownloads.length, 0);
  for (const file of [legacy, updated]) assert.equal(fs.readFileSync(file, 'utf8'), 'replacement');
});

test('rejects a file replaced or pinned after preview', t => {
  const { cfg, old } = fixture(t);
  const file = old(cfg.tempDir, 'a.png');
  const row = inspectFile(cfg.tempDir, file);
  fs.writeFileSync(file, 'changed');
  assert.throws(() => unlinkExact(row), /FILE_CHANGED/);
  const updated = inspectFile(cfg.tempDir, file);
  fs.writeFileSync(path.join(cfg.tempDir, '.keep'), '');
  assert.throws(() => unlinkExact(updated), /FILE_CHANGED/);
  assert.ok(fs.existsSync(file));
});

test('never writes through a damaged state file or a linked runs log', t => {
  const { cfg, root, lc, old } = fixture(t);
  fs.writeFileSync(cfg.stateFile, '{truncated');
  const asset = old(cfg.tempDir, 'stale');
  assert.throws(() => lc.runCleanup());
  assert.equal(fs.readFileSync(cfg.stateFile, 'utf8'), '{truncated');
  fs.unlinkSync(cfg.stateFile);
  fs.symlinkSync(old(root, 'other'), cfg.runsLogFile);
  assert.throws(() => lc.runCleanup(), /UNSAFE_STATE_FILE/);
  assert.ok(fs.existsSync(asset));
});

test('a partial pass does not delay a full startup pass', t => {
  const { lc } = fixture(t);
  lc.runCleanup({ scope: 'staging' });
  assert.equal(lc.loadState().lastCleanupAt, null);
});

test('only a matching download from this page can remove a verified duplicate', t => {
  const { cfg, lc, old } = fixture(t);
  const page = new EventEmitter();
  const watch = watchDownload(page, cfg.browserDownloadsDir);
  const other = old(cfg.browserDownloadsDir, 'other.png');
  assert.equal(watch.ready(), null);
  page.emit('download', { suggestedFilename: () => 'flow.png' });
  assert.equal(watch.ready(), null);
  const output = old(cfg.browserDownloadsDir, 'flow.png');
  const item = watch.ready();
  watch.stop();
  assert.equal(page.listenerCount('download'), 0);
  assert.equal(item.path, output);
  const saved = lc.adoptDownloadedFile(item.path, item);
  assert.equal(saved.sourceRemoved, true);
  assert.ok(fs.existsSync(other) && fs.existsSync(saved.path));
  assert.equal(fs.existsSync(output), false);
});

test('a collision suffix permits copying without deleting the original or renamed download', t => {
  const { cfg, lc, old } = fixture(t);
  const page = new EventEmitter();
  const first = old(cfg.browserDownloadsDir, 'out.png');
  const watch = watchDownload(page, cfg.browserDownloadsDir);
  page.emit('download', { suggestedFilename: () => 'out.png' });
  const other = old(cfg.browserDownloadsDir, 'out (1).png');
  const item = watch.ready();
  watch.stop();
  assert.equal(item.path, other);
  assert.equal(lc.adoptDownloadedFile(item.path, item).sourceRemoved, false);
  assert.ok(fs.existsSync(first) && fs.existsSync(other));
});

test('unlink errors remain visible, preserve tracking, and recover on the next full pass', t => {
  const { cfg, lc, old } = fixture(t);
  const file = old(cfg.browserDownloadsDir, 'tracked.jpg');
  lc.registerTrackedDownload(file);
  const run = () => lc.runCleanup({ nowMs: Date.now() + 10 * day });
  const deny = t.mock.method(fs, 'unlinkSync', () => {
    throw Object.assign(new Error('fixture'), { code: 'EACCES' });
  });
  try {
    assert.throws(run, /fixture/);
    assert.equal(lc.getStorageReport().lastCleanupError.code, 'EACCES');
    assert.equal(lc.loadState().trackedDownloads.length, 1);
    assert.equal(lc.loadState().lastCleanupAt, null);
  } finally { deny.mock.restore(); }
  assert.equal(run().removedFiles, 1);
  assert.equal(fs.existsSync(file), false);
  assert.equal(lc.getStorageReport().lastCleanupError, null);
});

test('a tracked download below a replaced directory cannot reach outside Downloads', t => {
  const { cfg, lc, old } = fixture(t);
  const file = old(cfg.browserDownloadsDir, 'nested/old.png');
  lc.registerTrackedDownload(file);
  const elsewhere = path.join(cfg.workspaceDir, 'other');
  fs.renameSync(path.dirname(file), elsewhere);
  fs.symlinkSync(elsewhere, path.dirname(file));
  assert.throws(() => lc.runCleanup({ nowMs: Date.now() + 10 * day }), /UNSAFE_DIRECTORY/);
  assert.ok(fs.existsSync(path.join(elsewhere, 'old.png')));
});
