import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readImageDimensions } from '../src/image-meta.mjs';
import { loadConfig } from '../src/config.mjs';
import { LifecycleManager } from '../src/lifecycle.mjs';
import { detectFreshGeneratedTiles, normalizeFlowMediaKey } from '../src/backends/playwright-cloud-browser.mjs';

test('readImageDimensions parses real PNG and JPEG headers without external deps', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-meta-'));
  try {
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(13, 8);
    png.write('IHDR', 12, 'ascii');
    png.writeUInt32BE(2048, 16);
    png.writeUInt32BE(1152, 20);
    const pngPath = path.join(dir, 'sample.png');
    fs.writeFileSync(pngPath, png);
    assert.deepEqual(readImageDimensions(pngPath), { width: 2048, height: 1152, format: 'png' });

    const jpg = Buffer.from([
      0xff, 0xd8,
      0xff, 0xc0, 0x00, 0x0b, 0x08,
      0x02, 0x58,
      0x05, 0xb8,
      0x03, 0x01, 0x11, 0x00,
      0xff, 0xd9,
    ]);
    const jpgPath = path.join(dir, 'sample.jpg');
    fs.writeFileSync(jpgPath, jpg);
    assert.deepEqual(readImageDimensions(jpgPath), { width: 1464, height: 600, format: 'jpeg' });

    const badPath = path.join(dir, 'bad.txt');
    fs.writeFileSync(badPath, 'not an image');
    assert.equal(readImageDimensions(badPath), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('LifecycleManager preserves flow_helper.py during cleanup', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-helper-keep-'));
  try {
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
    });
    const lc = new LifecycleManager(config);
    const helper = path.join(config.workspaceDir, 'flow_helper.py');
    fs.writeFileSync(helper, '# helper');
    const oldTime = new Date(Date.now() - 30 * 86400 * 1000);
    fs.utimesSync(helper, oldTime, oldTime);

    lc.runCleanup({ aggressive: true });
    assert.equal(fs.existsSync(helper), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('detectFreshGeneratedTiles ignores mid-grid CDN URL size refreshes and only accepts real head additions', () => {
  assert.equal(
    normalizeFlowMediaKey('https://flow.google.com/asb/abc123=s512-rw'),
    normalizeFlowMediaKey('https://flow.google.com/asb/abc123=s1600-rw')
  );

  const before = [
    { index: 0, title: 'Tile A', src: 'https://flow.google.com/asb/aaa=s512-rw' },
    { index: 1, title: 'Tile B', src: 'https://flow.google.com/asb/bbb=s512-rw' },
    { index: 2, title: 'Tile C', src: 'https://flow.google.com/asb/ccc=s512-rw' },
  ];

  // Case 1: Same count, index 2 refreshed CDN URL -> must NOT trigger premature completion
  const midRefresh = [
    { index: 0, title: 'Tile A', src: 'https://flow.google.com/asb/aaa=s512-rw' },
    { index: 1, title: 'Tile B', src: 'https://flow.google.com/asb/bbb=s512-rw' },
    { index: 2, title: 'Tile C', src: 'https://flow.google.com/asb/ccc_refreshed=s1600-rw' },
  ];
  assert.deepEqual(detectFreshGeneratedTiles(before, midRefresh, 1, 60), []);

  // Case 2: Real new tile prepended at index 0 + unrelated index 3 refresh -> returns ONLY index 0
  const realNew = [
    { index: 0, title: 'Brand New', src: 'https://flow.google.com/asb/new999=s512-rw' },
    { index: 1, title: 'Tile A', src: 'https://flow.google.com/asb/aaa=s1600-rw' },
    { index: 2, title: 'Tile B', src: 'https://flow.google.com/asb/bbb=s512-rw' },
    { index: 3, title: 'Tile C', src: 'https://flow.google.com/asb/ccc_refreshed=s1600-rw' },
  ];
  const fresh = detectFreshGeneratedTiles(before, realNew, 1, 60);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].title, 'Brand New');

  // Case 3: At 60-tile cap, s512->s1600 upgrade at head is NOT new; brand-new image ID at head IS new
  const cappedBefore = Array.from({ length: 60 }, (_, i) => ({
    index: i,
    title: `T${i}`,
    src: `https://flow.google.com/asb/id_${i}=s512-rw`,
  }));
  const cappedSameRes = cappedBefore.map((t, i) => (i === 0 ? { ...t, src: 'https://flow.google.com/asb/id_0=s1600-rw' } : t));
  assert.deepEqual(detectFreshGeneratedTiles(cappedBefore, cappedSameRes, 1, 60), []);

  const cappedNew = [
    { index: 0, title: 'FreshAtCap', src: 'https://flow.google.com/asb/id_brand_new=s512-rw' },
    ...cappedBefore.slice(0, 59).map((t, i) => ({ ...t, index: i + 1 })),
  ];
  const freshAtCap = detectFreshGeneratedTiles(cappedBefore, cappedNew, 1, 60);
  assert.equal(freshAtCap.length, 1);
  assert.equal(freshAtCap[0].title, 'FreshAtCap');
});

test('a versioned edit can replace a reference in place without increasing the tile count', () => {
  const before = [
    { index: 0, mediaId: 'a', title: 'dup.jpg', version: 2 },
    { index: 1, mediaId: 'b', title: 'dup.jpg', version: 1 },
    { index: 2, mediaId: 'c', title: 'ref.png', version: 1 },
  ];
  const edit = { index: 2, mediaId: 'd', title: 'ref.png', version: 2 };
  assert.deepEqual(detectFreshGeneratedTiles(before, [before[0], before[1], edit]), [edit]);
  assert.deepEqual(detectFreshGeneratedTiles(before, [before[1], before[0], before[2]]), []);
  const next = { index: 0, mediaId: 'e', title: 'dup.jpg', version: 3 };
  assert.deepEqual(detectFreshGeneratedTiles(before, [next, before[1], edit], 2), [next, edit]);
  assert.deepEqual(detectFreshGeneratedTiles(before, [{ ...before[0], src: 'changed' }, ...before.slice(1)]), []);
});
