import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PlaywrightCloudBrowserBackend,
  chooseDownloadTier, selectMediaTile, settingsDifferences,
} from '../src/backends/playwright-cloud-browser.mjs';
import { TOOLS } from '../src/server.mjs';

test('download uses media IDs across reorders, refuses ambiguous titles and invalid indexes', () => {
  const v2 = { title: 'duplicate.png', mediaId: 'edited', version: 2, index: 1 };
  const tiles = [{ ...v2, mediaId: 'raw', version: 1, index: 0 }, v2];
  assert.equal(selectMediaTile(tiles, { match: 'duplicate' }).error, 'MEDIA_AMBIGUOUS');
  assert.equal(selectMediaTile(tiles, { index: 8 }).error, 'MEDIA_NOT_FOUND');
  assert.equal(selectMediaTile(tiles, { mediaId: 'gone', index: 0 }).error, 'MEDIA_NOT_FOUND');
  assert.equal(selectMediaTile(tiles, { mediaId: 'edited', index: 0 }).target, v2);
  assert.equal(selectMediaTile(tiles, { match: 'edited' }).target, v2);
  assert.equal(TOOLS.find(t => t.name === 'flow_download_media').inputSchema.properties.media_id.type, 'string');
});

test('original is never a paid tier and a missing requested size is not silently substituted', () => {
  const items = ['8K 已高清重塑', '2K 原始大小 (2K)', '4K Upscaled'];
  assert.equal(chooseDownloadTier(items).index, 1);
  assert.equal(chooseDownloadTier(items, '4k').error, 'PAID_UPSCALE_CONFIRMATION_REQUIRED');
  assert.equal(chooseDownloadTier(items, '8k', true).index, 0);
  assert.equal(chooseDownloadTier(items, '1k').error, 'DOWNLOAD_RESOLUTION_UNAVAILABLE');
  assert.equal(chooseDownloadTier(['4K 已高清重塑'], 'original', true).error, 'DOWNLOAD_RESOLUTION_UNAVAILABLE');
  assert.equal(chooseDownloadTier(['2K Original · 50 个点数']).error, 'PAID_UPSCALE_CONFIRMATION_REQUIRED');
  assert.equal(chooseDownloadTier(['2K Original · 0 credits']).index, 0);
});

test('settings readback normalizes translated fields but reports count/ratio drift', () => {
  const target = { model: 'Nano Banana 3', aspectRatio: '1:1', outputCount: 4, resolution: '2K', thinkingLevel: 'high' };
  const actual = { ...target, outputCount: 'x4', resolution: '2k', thinkingLevel: '高' };
  assert.deepEqual(settingsDifferences(target, actual), {});
  assert.deepEqual(settingsDifferences(target, { ...actual, aspectRatio: '16:9', outputCount: 'x1' }),
    { aspectRatio: '1:1', outputCount: 4 });
});

function backendFixture() {
  const backend = new PlaywrightCloudBrowserBackend({ defaultWaitTimeoutMs: 50 }, {
    loadState: () => ({ imageDefaults: { outputCount: 'x1', creditCostText: '生成将消耗 0 个点数' } }),
    updateImageDefaults() {},
  });
  backend._withFlowPage = fn => fn({}, {});
  backend._paceMutatingAction = backend._dismissOverlays = async () => {};
  backend._ensureDirectComposerMode = async () => ({
    hasTextbox: true, hasTrigger: true, textbox: { innerText: async () => '' },
  });
  return backend;
}

test('a missing live cost never falls back to cached free generation, and paid mode pauses before upload', async () => {
  const backend = backendFixture();
  let cost = '';
  backend._imageSettingsOnPage = async () => ({ ok: true, imageDefaults: { creditCostText: cost } });
  const args = { prompt: 'fixture', uploadLocalPaths: ['ref.png'] };
  assert.equal((await backend.generateImage(args)).error, 'GENERATION_COST_UNAVAILABLE');
  cost = '生成将消耗 24 个点数';
  assert.equal((await backend.generateImage(args)).error, 'PAID_GENERATION_CONFIRMATION_REQUIRED');
});

test('modern slash picker enters the requested mode without overwriting a shared browser draft', async () => {
  const backend = backendFixture();
  delete backend._ensureDirectComposerMode;
  backend._countComposerReferenceChips = async () => 0;
  const events = [];
  let draft = 'user text';
  const page = { locator(selector) {
    return {
      first() { return this; },
      count: async () => 0,
      isVisible: async () => /textbox|Agent settings/.test(selector),
      getAttribute: async () => 'Describe your goal',
      innerText: async () => draft,
      press: async key => events.push(key),
      filter({ hasText }) { events.push(hasText); return this; },
      click: async () => events.push('click'),
      waitFor: async () => {},
    };
  } };
  assert.equal((await backend._ensureDirectComposerMode(page)).error, 'COMPOSER_HAS_DRAFT');
  assert.deepEqual(events, []);
  draft = '';
  for (const mode of ['image', 'video', 'animate']) {
    const result = await backend._ensureDirectComposerMode(page, mode);
    assert.equal(result.hasTrigger, true);
    assert.deepEqual(events.splice(0), ['/', '/' + mode, 'click']);
  }
});

test('audit and download reveal hover-only actions, leaving the original tier untouched', async () => {
  const backend = backendFixture();
  const actions = [];
  const group = {
    nth() { return this; }, first() { return this; },
    evaluate: async () => actions.push('scroll'),
    hover: async () => actions.push('hover'),
    getAttribute: async () => 'ref.jpg',
    getByRole() { assert.deepEqual(actions.slice(0, 2), ['scroll', 'hover']); return this; },
    waitFor: async () => {},
    click: async () => actions.push('more'),
    filter() { return this; },
    allInnerTexts: async () => ['2K\n原始大小 (2K)', '4K\n已高清重塑'],
  };
  const page = { locator: () => group };
  const result = await backend._downloadControls(page, { domIndex: 0, title: 'ref.jpg' });
  assert.deepEqual(result.labels, ['2K 原始大小 (2K)', '4K 已高清重塑']);
  assert.deepEqual(actions, ['scroll', 'hover', 'more', 'hover']);
});

test('an unverified reference or vanished direct mode cannot submit a prompt', async () => {
  const backend = backendFixture();
  const direct = await backend._ensureDirectComposerMode();
  direct.trigger = { isVisible: async () => false };
  assert.equal((await backend._submitDirectPrompt({}, direct, 'x', 0)).error, 'DIRECT_MODE_LOST');
  direct.trigger.isVisible = async () => true;
  direct.textbox.click = async () => {};
  backend._countComposerReferenceChips = async () => 0;
  const page = { keyboard: { insertText: async () => {} } };
  assert.equal((await backend._submitDirectPrompt(page, direct, 'x', 1)).error, 'REFERENCE_COUNT_CHANGED');
});

test('reopening /image replays the saved size and count without persisting site defaults or stale costs', async () => {
  const backend = backendFixture();
  const saved = { aspectRatio: '1:1', outputCount: 'x4', resolution: '2K', model: 'Nano Banana 3', creditCostText: 'cached cost' };
  backend.lifecycle.loadState = () => ({ imageDefaults: saved });
  let writes = 0;
  backend.lifecycle.updateImageDefaults = () => { writes++; };
  backend._ensureDirectComposerMode = async () => ({ enteredCommand: true, hasTrigger: true });
  backend._exitDirectCommand = async () => {};
  backend._imageSettingsOnPage = async (_, direct, settings) => ({ ok: true, imageDefaults: settings });
  const read = await backend.configureImageSettings();
  assert.equal(read.imageDefaults.aspectRatio, '1:1');
  assert.equal(read.imageDefaults.outputCount, 4);
  assert.equal(read.imageDefaults.creditCostText, undefined);
  assert.equal(writes, 0);
  const change = await backend.configureImageSettings({ outputCount: 1 });
  assert.equal(change.imageDefaults.aspectRatio, '1:1');
  assert.equal(change.imageDefaults.outputCount, 1);
  assert.equal(writes, 1);
});
