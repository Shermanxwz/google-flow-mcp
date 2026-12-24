import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { watchDownload } from '../download-watch.mjs';
import { FlowBackend } from './base.mjs';
import { readImageDimensions } from '../image-meta.mjs';

const FLOW_HOST_RE = /^https:\/\/flow\.google\.com(?:\/|$)/i;
const GOOGLE_AUTH_RE = /^https:\/\/(?:accounts\.google\.com|myaccount\.google\.com|consent\.google\.com)/i;
const CAPTCHA_TEXT_RE = /(?:verify you are human|confirm you'?re not a robot|i'?m not a robot|unusual traffic|complete the captcha|security check required|人机身份验证|请完成安全验证|请证明您不是机器人)/i;

export const ADD_MEDIA_BTN_SELECTORS = [
  'button[aria-label="添加媒体菜单"], button[aria-label*="Add media" i]',
  'button[aria-label="在提示框中添加素材"], button[aria-label*="Add" i][aria-label*="prompt" i]',
];
const ADD_MEDIA_BTN_SELECTOR = ADD_MEDIA_BTN_SELECTORS.join(', ');
export const UPLOAD_MEDIA_ITEM_SELECTORS = [
  '.cdk-overlay-pane button:has-text("上传媒体")',
  '.cdk-overlay-pane button:has-text("Upload media")',
  '[role="menuitem"]:has-text("上传")',
  '[role="menuitem"]:has-text("Upload")',
];
const COMPOSER_TEXTBOX_SELECTOR = 'div[role="textbox"][aria-label="您希望创作什么？"], div[role="textbox"][aria-label*="创作"], div[role="textbox"][aria-label*="create" i], div[role="textbox"][aria-label*="描述您的目标"], div[role="textbox"][aria-label*="Describe your goal" i], [role="textbox"][contenteditable="true"]';

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extFromContentType(ct, fallback = '.png') {
  const lower = String(ct || '').toLowerCase();
  if (lower.includes('image/jpeg') || lower.includes('image/jpg')) return '.jpg';
  if (lower.includes('image/webp')) return '.webp';
  if (lower.includes('image/png')) return '.png';
  if (lower.includes('video/mp4')) return '.mp4';
  if (lower.includes('video/webm')) return '.webm';
  return fallback;
}

function sniffMediaExt(buf, fallback = '.png') {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return fallback;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return '.mp4';
  return fallback;
}

function looksLikeHtml(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return true;
  const head = buf.subarray(0, 128).toString('utf8').trimStart().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
}

export function parseAccountCreditsText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  let credits = null;
  let creditsText = '';
  for (const line of lines) {
    const m = line.match(/([\d,]+)\s*(?:个\s*)?(?:Google\s*Flow\s*)?(?:点数|credits?)/i);
    if (m) {
      const n = Number.parseInt(m[1].replace(/,/g, ''), 10);
      if (Number.isFinite(n)) {
        credits = n;
        creditsText = line;
        break;
      }
    }
  }

  let planTier = '';
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (['ULTRA', 'PRO', 'PLUS', 'FREE', 'AI ULTRA', 'AI PRO'].includes(upper)) {
      planTier = upper.replace(/^AI\s+/, '');
      break;
    }
  }

  const emailMatch = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  const accountEmail = emailMatch ? emailMatch[0] : '';

  const resetLine = lines.find((l) => /(?:重置时间|resets?|renews?|刷新时间)/i.test(l)) || '';
  const hasVisibleWatermark = lines.some((l) => /可见水印|visible watermark/i.test(l));

  if (credits === null && !planTier && !accountEmail) return null;
  return {
    credits,
    creditsText: creditsText || (credits !== null ? `${credits.toLocaleString('en-US')} credits` : ''),
    planTier,
    accountEmail,
    resetText: resetLine,
    visibleWatermarkListed: hasVisibleWatermark,
    updatedAt: new Date().toISOString(),
    source: 'live_account_dialog',
  };
}

export function isPaidUpscaleOption(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  if (/[1-9][\d,]*\s*(?:个\s*)?(?:credits?|点数)/i.test(clean)) return true;
  if (/[248]k/i.test(clean) && /重塑|超分|upscal|enhanc/i.test(clean)) return true;
  return /[48]k/i.test(clean) && !/原始|original/i.test(clean);
}

export function chooseDownloadTier(labels, resolution = 'original', allowPaid = false) {
  const tiers = labels.map((label, index) => ({ label, index, paid: isPaidUpscaleOption(label) }));
  const req = resolution.toLowerCase();
  const original = tiers.find(t => /原始|original/i.test(t.label));
  const tier = req === 'original'
    ? original || tiers.find(t => !t.paid && /2k|1080p|720p/i.test(t.label))
    : tiers.find(t => t.label.toLowerCase().includes(req));
  if (!tier) return { error: 'DOWNLOAD_RESOLUTION_UNAVAILABLE' };
  if (tier.paid && (!allowPaid || req === 'original')) {
    return { error: 'PAID_UPSCALE_CONFIRMATION_REQUIRED', optionText: tier.label };
  }
  return { index: tier.index, label: tier.label };
}

export function selectMediaTile(tiles, { mediaId, match, index = 0 }) {
  const needle = String(match || '').trim().toLowerCase();
  const id = mediaId || (needle && tiles.some(t => t.mediaId === needle) ? needle : '');
  const hits = id ? tiles.filter(t => t.mediaId === id)
    : needle ? tiles.filter(t => t.title.toLowerCase().includes(needle))
    : tiles.filter(t => t.index === index);
  if (hits.length === 1) return { target: hits[0] };
  return {
    error: hits.length ? 'MEDIA_AMBIGUOUS' : 'MEDIA_NOT_FOUND',
    availableTitles: (hits.length ? hits : tiles).slice(0, 12).map(({ index, mediaId, title, version, type }) =>
      ({ index, mediaId, title, version, type })),
  };
}

export function parseCreditCost(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const m = clean.match(/(?:生成将消耗|(?:Generating )?will (?:use|cost))\s*([\d,]+)\s*(?:个\s*)?(?:点数|credits?)/i);
  if (!m) return null;
  const n = Number.parseInt(m[1].replace(/,/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

export function buildFlowOutputUrls(savedPath, outputsDir) {
  if (!savedPath) return {};
  const resolved = path.resolve(String(savedPath));
  const out = { file_url: pathToFileURL(resolved).href };
  const root = path.resolve(String(outputsDir || ''));
  if (!outputsDir || !root) return out;
  const rel = path.relative(root, resolved);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && path.basename(rel) === rel) {
    const encoded = encodeURIComponent(rel);
    out.preview_url = `/api/flow/outputs/${encoded}`;
    out.download_url = `/api/flow/outputs/${encoded}?download=1`;
  }
  return out;
}

export function normalizeFlowMediaKey(src) {
  const clean = String(src || '').trim();
  if (!clean) return '';
  return clean.replace(/=s\d+[^\s?&#]*$/i, '').replace(/=w\d+-h\d+[^\s?&#]*$/i, '');
}

export function detectFreshGeneratedTiles(beforeMedia = [], finalMedia = [], expectedOutputs = 1, maxLimit = 60) {
  const before = Array.isArray(beforeMedia) ? beforeMedia : [];
  const after = Array.isArray(finalMedia) ? finalMedia : [];
  if (after.length === 0) return [];

  const key = m => m.mediaId || normalizeFlowMediaKey(m.src);
  const beforeKeys = new Set(before.map(key).filter(Boolean));
  const beforeVersions = new Map();
  for (const tile of before) {
    if (tile.title) beforeVersions.set(tile.title, Math.max(beforeVersions.get(tile.title) || 1, tile.version || 1));
  }
  const delta = after.length - before.length;
  const headWindow = Math.max(delta, Number(expectedOutputs) || 1);
  return after.filter((m, idx) => {
    // A generated edit can replace its reference in place, even deep in the grid.
    const prev = beforeVersions.get(m.title);
    if (prev && m.version > prev && m.mediaId) return true;
    // Virtual scrolling can evict the last row when results are prepended.
    if (idx < headWindow && m.mediaId && !beforeKeys.has(m.mediaId) && before[0]?.mediaId &&
        after.slice(idx + 1, headWindow + 1).some(t => t.mediaId === before[0].mediaId)) return true;
    if (delta <= 0 && before.length < maxLimit) return false;
    return (m.index ?? idx) < headWindow && Boolean(key(m)) && !beforeKeys.has(key(m));
  });
}

const REMOVE_COMMAND = 'button[aria-label="移除命令"], button[aria-label="Remove command" i]';
const levelNames = { '低': 'low', '中': 'medium', '高': 'high', '深入透彻': 'deep', thorough: 'deep' };

export function effectiveImageSettings(saved, overrides) {
  const model = overrides.model || saved.model;
  const nb3 = /nano\s*banana\s*3/i.test(model || '');
  return {
    model,
    aspectRatio: overrides.aspectRatio || saved.aspectRatio,
    outputCount: Number(overrides.outputCount) || Number(String(saved.outputCount || '').replace(/^x/i, '')) || 0,
    resolution: overrides.resolution || (nb3 ? saved.resolution : ''),
    thinkingLevel: overrides.thinkingLevel || (nb3 ? saved.thinkingLevel : ''),
  };
}

export function settingsDifferences(requested, observed) {
  const normalize = (key, value) => {
    const text = String(value || '').trim().toLowerCase();
    if (key === 'thinkingLevel') return levelNames[text] || text;
    return key === 'outputCount' ? text.replace(/^x/, '') : text;
  };
  return Object.fromEntries(Object.entries(requested).filter(([key, value]) =>
    value && normalize(key, value) !== normalize(key, observed?.[key])));
}

export class PlaywrightCloudBrowserBackend extends FlowBackend {
  constructor(config, lifecycle) {
    super(config, lifecycle);
    this._queue = Promise.resolve();
    this._lastMutatingAt = 0;
    this._lastGenerationAt = 0;
  }

  get id() {
    return 'playwright-cdp';
  }

  get capabilities() {
    return {
      officialApi: false,
      browserHumanTakeover: true,
      supportsSleep: true,
      supportsProjects: true,
      supportsAgentChat: true,
      supportsUpload: true,
      supportsDownload: true,
    };
  }

  _enqueue(fn) {
    const next = this._queue.then(fn, fn);
    this._queue = next.catch(() => {});
    return next;
  }

  async _paceMutatingAction(kind = 'action') {
    const now = Date.now();
    if (kind === 'generation') {
      const jitter = this.config.generationJitterMs > 0
        ? Math.floor(Math.random() * (this.config.generationJitterMs + 1))
        : 0;
      const targetGap = Math.max(this.config.minActionIntervalMs, this.config.minGenerationIntervalMs) + jitter;
      const waitGen = this._lastGenerationAt > 0 ? targetGap - (now - this._lastGenerationAt) : 0;
      const waitAct = this._lastMutatingAt > 0 ? this.config.minActionIntervalMs - (now - this._lastMutatingAt) : 0;
      const wait = Math.max(0, waitGen, waitAct);
      if (wait > 0) await sleepMs(wait);
      const ts = Date.now();
      this._lastMutatingAt = ts;
      this._lastGenerationAt = ts;
      return;
    }
    const jitter = Math.floor(Math.random() * 600);
    const wait = this._lastMutatingAt > 0
      ? (this.config.minActionIntervalMs + jitter) - (now - this._lastMutatingAt)
      : 0;
    if (wait > 0) await sleepMs(wait);
    this._lastMutatingAt = Date.now();
  }

  async _callCloudBrowserAdmin(method, pathname, timeoutMs = 15_000) {
    if (!this.config.cloudBrowserAdminUrl || !this.config.cloudBrowserAdminToken) return null;
    try {
      const resp = await fetch(`${this.config.cloudBrowserAdminUrl}${pathname}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.config.cloudBrowserAdminToken}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) return null;
      return await resp.json().catch(() => null);
    } catch {
      return null;
    }
  }

  async _detectHumanTakeover(page) {
    const url = page.url();
    if (GOOGLE_AUTH_RE.test(url)) {
      return {
        needed: true,
        reason: 'google_login_required',
        url,
        message: `Google Flow 需要登录或账号验证。请打开云端浏览器（${this.config.cloudBrowserUrl}）完成登录后告知我继续。`,
      };
    }
    const probe = await page.evaluate(() => {
      const bodyText = (document.body?.innerText || '').slice(0, 3000);
      const hasCaptchaFrame = [...document.querySelectorAll('iframe')].some((f) => {
        const src = String(f.src || '').toLowerCase();
        if (!/(?:recaptcha|turnstile|hcaptcha|challenge)/.test(src)) return false;
        // Ignore invisible background reCAPTCHA v3 anchor badges.
        if (src.includes('/anchor') && !src.includes('/bframe')) return false;
        const r = f.getBoundingClientRect();
        const cs = getComputedStyle(f);
        if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return false;
        return r.width > 120 && r.height > 120;
      });
      const hasSignInBtn = [...document.querySelectorAll('a, button')].some((el) =>
        /^(sign in|登录|使用 google 账号登录|continue with google)$/i.test((el.innerText || '').trim())
      );
      const hasAccountBadge = Boolean(
        document.querySelector('button[aria-label*="账号详情"], a[aria-label*="Google 账号"], a[aria-label*="Google Account"]')
      );
      return { bodyText, hasCaptchaFrame, hasSignInBtn, hasAccountBadge };
    }).catch(() => ({ bodyText: '', hasCaptchaFrame: false, hasSignInBtn: false, hasAccountBadge: false }));

    if (probe.hasCaptchaFrame || CAPTCHA_TEXT_RE.test(probe.bodyText)) {
      return {
        needed: true,
        reason: 'captcha_or_verification',
        url,
        message: `检测到人机验证/安全校验。按合规要求不会自动绕过，请打开云端浏览器（${this.config.cloudBrowserUrl}）手动完成后再继续。`,
      };
    }
    if (probe.hasSignInBtn && !probe.hasAccountBadge) {
      return {
        needed: true,
        reason: 'flow_sign_in_required',
        url,
        message: `Google Flow 当前未登录。请打开云端浏览器（${this.config.cloudBrowserUrl}）完成登录，完成后我即可无缝接管。`,
      };
    }
    return { needed: false };
  }

  async _waitForFlowReady(page, { requireProject = true, timeoutMs = 15_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const url = page.url();
      if (GOOGLE_AUTH_RE.test(url)) return;
      const ready = await page.evaluate(({ needProject, addMediaSel }) => {
        const bodyText = (document.body?.innerText || '').slice(0, 1200);
        if (/(?:verify you are human|confirm you'?re not a robot|unusual traffic|人机身份验证|安全验证)/i.test(bodyText)) {
          return true;
        }
        const hasSignIn = [...document.querySelectorAll('a, button')].some((el) =>
          /^(sign in|登录|使用 google 账号登录|continue with google)$/i.test((el.innerText || '').trim())
        );
        if (hasSignIn) return true;
        if (needProject && location.pathname.includes('/project/')) {
          return Boolean(
            document.querySelector('[role="group"] img') ||
            document.querySelector('div[role="textbox"][contenteditable="true"]') ||
            document.querySelector(addMediaSel)
          );
        }
        return Boolean(
          document.querySelector('a[href*="/project/"]') ||
          document.querySelector('[role="group"] img') ||
          document.querySelector('div[role="textbox"][contenteditable="true"]')
        );
      }, { needProject: requireProject, addMediaSel: ADD_MEDIA_BTN_SELECTOR }).catch(() => false);
      if (ready) return;
      await sleepMs(450);
    }
  }

  async _withFlowPage(fn, { allowNavigateIfMissing = true, requireProject = true } = {}) {
    return this._enqueue(async () => {
      const browser = await chromium.connectOverCDP(this.config.cdpEndpoint, {
        timeout: this.config.cdpTimeoutMs,
      });
      try {
        const contexts = browser.contexts();
        const context = contexts[0] || (await browser.newContext());
        const pages = context.pages();
        const state = this.lifecycle.loadState();
        const pinnedTarget = state.pinnedProjectUrl || this.config.pinnedFlowUrl;
        const pinnedProjectId = (pinnedTarget.match(/\/project\/([a-z0-9-]+)/i) || [])[1] || '';

        // Prefer the exact pinned project tab first, then any open Flow project tab, then any Flow tab.
        let page = (pinnedProjectId && pages.find((p) => FLOW_HOST_RE.test(p.url()) && p.url().includes(`/project/${pinnedProjectId}`)))
          || pages.find((p) => FLOW_HOST_RE.test(p.url()) && p.url().includes('/project/'))
          || pages.find((p) => FLOW_HOST_RE.test(p.url()));
        let createdNewTab = false;
        let navigated = false;
        if (!page && allowNavigateIfMissing) {
          // Reuse an about:blank / newtab if available instead of spawning tab clutter.
          const blank = pages.find((p) => p.url() === 'about:blank' || p.url() === 'chrome://newtab/');
          page = blank || (await context.newPage());
          createdNewTab = !blank;
          await page.goto(pinnedTarget, { waitUntil: 'domcontentloaded', timeout: 30_000 });
          navigated = true;
        }

        if (!page) {
          return {
            ok: false,
            error: 'NO_FLOW_TAB',
            cloudBrowserUrl: this.config.cloudBrowserUrl,
            message: `云端浏览器当前未打开 Google Flow 页面。请调用 flow_status(wake=true) 或在 ${this.config.cloudBrowserUrl} 打开 flow.google.com。`,
          };
        }

        await page.bringToFront().catch(() => {});

        // If the Flow tab is sitting on Flow Home (not inside a /project/...) and the operation
        // needs a project workspace, automatically land on the pinned project.
        if (requireProject && FLOW_HOST_RE.test(page.url()) && !page.url().includes('/project/')) {
          if (pinnedTarget.includes('/project/')) {
            await page.goto(pinnedTarget, { waitUntil: 'domcontentloaded', timeout: 30_000 });
            navigated = true;
          }
        }

        if (navigated) {
          await this._waitForFlowReady(page, { requireProject, timeoutMs: 15_000 });
        }

        // Secondary fallback: if still on Flow Home despite wanting a project, locate the pinned project card by name.
        if (requireProject && FLOW_HOST_RE.test(page.url()) && !page.url().includes('/project/')) {
          const fallbackName = String(state.lastProjectTitle || '')
            .replace(/^Google Flow\s*-\s*/i, '')
            .trim()
            .toLowerCase();
          if (fallbackName) {
            const matchedUrl = await page.evaluate((needle) => {
              const links = [...document.querySelectorAll('a[href*="/project/"]')];
              const match = links.find((a) => (a.innerText || a.getAttribute('aria-label') || '').toLowerCase().includes(needle));
              return match ? match.href : '';
            }, fallbackName).catch(() => '');
            if (matchedUrl) {
              await page.goto(matchedUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
              await this._waitForFlowReady(page, { requireProject: true, timeoutMs: 15_000 });
            }
          }
        }

        const gate = await this._detectHumanTakeover(page);
        if (gate.needed) {
          return {
            ok: false,
            needsHumanTakeover: true,
            reason: gate.reason,
            currentUrl: gate.url,
            cloudBrowserUrl: this.config.cloudBrowserUrl,
            message: gate.message,
          };
        }

        const currentUrl = page.url();
        const title = await page.title().catch(() => '');
        if (FLOW_HOST_RE.test(currentUrl) && currentUrl.includes('/project/')) {
          this.lifecycle.updatePinnedProject(currentUrl, title);
        }

        return await fn(page, { context, createdNewTab });
      } finally {
        // Disconnect CDP client cleanly WITHOUT closing Chrome or user tabs,
        // preserving cloud-browser-gateway's 0 MB idle auto-sleep.
        await browser.close().catch(() => {});
      }
    });
  }

  async _dismissOverlays(page) {
    const overlaySel = '.cdk-overlay-backdrop, [role="listbox"]:visible, [role="menu"]:visible';
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press('Escape').catch(() => {});
      await sleepMs(160);
      const count = await page.locator(overlaySel).count().catch(() => 0);
      if (count === 0) return;
      const backdrop = page.locator('.cdk-overlay-backdrop').last();
      if (await backdrop.isVisible().catch(() => false)) {
        await backdrop.click({ position: { x: 4, y: 4 }, force: true, timeout: 1500 }).catch(() => {});
        await sleepMs(180);
      } else {
        await page.mouse.click(8, 8).catch(() => {});
        await sleepMs(160);
      }
      const remaining = await page.locator(overlaySel).count().catch(() => 0);
      if (remaining === 0) return;
    }
  }

  async _findVisibleLocator(page, selectors, timeoutMs = 0) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (true) {
      for (const sel of selectors) {
        const loc = page.locator(sel).first();
        if (await loc.isVisible().catch(() => false)) {
          return loc;
        }
      }
      if (Date.now() >= deadline) return null;
      await sleepMs(200);
    }
  }

  async _ensureProjectGridView(page) {
    if (await this._findVisibleLocator(page, ADD_MEDIA_BTN_SELECTORS)) return true;
    await this._dismissOverlays(page);
    if (await this._findVisibleLocator(page, ADD_MEDIA_BTN_SELECTORS)) return true;
    const backBtn = page.locator('button[aria-label="返回"], button[aria-label="Back"], button[aria-label="关闭"], button[aria-label="Close"]').first();
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click({ force: true, timeout: 3000 }).catch(() => {});
      await sleepMs(600);
      if (await this._findVisibleLocator(page, ADD_MEDIA_BTN_SELECTORS)) return true;
    }
    const pinnedUrl = this.lifecycle.loadState().pinnedProjectUrl || this.config.pinnedFlowUrl;
    if (pinnedUrl) {
      await page.goto(pinnedUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {});
      await sleepMs(1_200);
    }
    return Boolean(await this._findVisibleLocator(page, ADD_MEDIA_BTN_SELECTORS));
  }

  async _ensureAgentPanelOpen(page) {
    const textbox = page.locator(COMPOSER_TEXTBOX_SELECTOR).first();
    if (await textbox.isVisible().catch(() => false)) return textbox;

    // If the right panel is currently showing "智能体设置" / "Agent settings", toggle back to chat.
    const settingsBtn = page.locator('button[aria-label="智能体设置"], button[aria-label*="Agent settings" i], button[aria-label="返回"], button[aria-label="Back"]').first();
    if (await settingsBtn.isVisible().catch(() => false)) {
      await settingsBtn.click({ force: true, timeout: 3000 }).catch(() => {});
      await sleepMs(450);
      if (await textbox.isVisible().catch(() => false)) return textbox;
    }

    // Try opening the collapsed agent sidebar button if present.
    const openBtn = page.locator(
      'button[aria-label*="智能体"], button[aria-label*="Agent" i], button[aria-label*="会话"], button[aria-label*="Chat" i], button:has-text("spark")'
    ).first();
    if (await openBtn.isVisible().catch(() => false)) {
      await openBtn.click({ force: true, timeout: 3000 }).catch(() => {});
      await sleepMs(450);
    }
    return textbox;
  }

  async _readMediaTiles(page, limit = 30) {
    return page.evaluate((maxItems) => {
      const groups = [...document.querySelectorAll('[role="group"]')];
      const items = [];
      for (let i = 0; i < groups.length && items.length < maxItems; i += 1) {
        const g = groups[i];
        const img = g.querySelector('img[data-media-id]') || g.querySelector('img');
        const rect = g.getBoundingClientRect();
        if (!img || rect.width < 40 || rect.height < 40) continue;
        const aria = (g.getAttribute('aria-label') || '').trim();
        const alt = (img.getAttribute('alt') || '').trim();
        const isVideo = Boolean(
          g.querySelector('video') ||
          /视频|video/i.test(alt) ||
          (g.innerText || '').includes('play_circle')
        );
        const mediaId = img.getAttribute('data-media-id') || '';
        const badge = g.querySelector('flow-tile-version-badge, [aria-label*="个版本"], [aria-label*="versions" i]');
        const version = Number((badge?.innerText || g.innerText || '').match(/^\s*V(\d+)\s*$/im)?.[1]
          || badge?.getAttribute('aria-label')?.match(/(\d+)\s*(?:个版本|versions)/i)?.[1]) || 1;
        const hasStacks = version > 1 || (g.innerText || '').includes('stacks');
        const src = img.currentSrc || img.src || '';
        items.push({
          index: items.length,
          domIndex: i,
          mediaId,
          version,
          title: aria || `item-${items.length}`,
          type: isVideo ? 'video' : 'image',
          hasStacks,
          width: img.naturalWidth || 0,
          height: img.naturalHeight || 0,
          src,
        });
      }
      return items;
    }, limit);
  }

  async _readAgentTranscript(page, limit = 20) {
    return page.evaluate((maxItems) => {
      const sep = document.querySelector('[role="separator"][aria-label*="智能体"], [role="separator"][aria-label*="Agent" i]');
      const panel = sep?.parentElement || document.querySelector('div[role="textbox"][contenteditable="true"]')?.closest('div')?.parentElement?.parentElement?.parentElement;
      if (!panel) return { panelOpen: false, sessionTitle: '', messages: [], generating: false };

      const heading = panel.querySelector('h2');
      const sessionTitle = (heading?.innerText || '').trim();
      const panelText = (panel.innerText || '').trim();

      // Detect active generation indicator inside panel or media grid
      const generating = Boolean(
        panel.querySelector('[role="progressbar"], mat-progress-spinner, mat-spinner, [aria-busy="true"]') ||
        document.querySelector('[role="progressbar"], [aria-label*="正在生成"], [aria-label*="Generating" i]') ||
        panel.querySelector('button[aria-label*="停止"], button[aria-label*="Stop" i]')
      );

      // Extract distinct readable text blocks above the composer
      const composer = panel.querySelector('div[role="textbox"][contenteditable="true"]');
      const composerTop = composer ? composer.getBoundingClientRect().top : Infinity;
      const headerBottom = heading ? heading.getBoundingClientRect().bottom + 12 : 0;

      const blocks = [];
      const seen = new Set();
      const walker = document.createTreeWalker(panel, NodeFilter.SHOW_ELEMENT);
      let node;
      while ((node = walker.nextNode())) {
        if (node.tagName === 'BUTTON' || node.tagName === 'IMG' || node.tagName === 'SVG') continue;
        const rect = node.getBoundingClientRect();
        if (rect.height < 14 || rect.top < headerBottom || rect.bottom > composerTop - 8) continue;
        // Prefer leaf-ish paragraph/heading/message containers
        const hasBlockChild = [...node.children].some((c) => ['P', 'DIV', 'LI', 'PRE', 'H3', 'H4'].includes(c.tagName));
        if (hasBlockChild) continue;
        const text = (node.innerText || '').trim();
        if (!text || text.length < 2) continue;
        if (/^(spark|forum|settings_2|right_panel_close|add|arrow_forward)$/.test(text)) continue;
        if (seen.has(text)) continue;
        seen.add(text);
        blocks.push(text);
      }

      return {
        panelOpen: true,
        sessionTitle,
        generating,
        messages: blocks.slice(-maxItems),
        rawCharCount: panelText.length,
      };
    }, limit);
  }

  async _readAccountCreditsOnPage(page) {
    const readOpenDialog = async () => page.evaluate(() => {
      const nodes = [...document.querySelectorAll('[role="dialog"], .cdk-overlay-pane, [data-radix-popper-content-wrapper]')];
      for (const n of nodes) {
        const r = n.getBoundingClientRect();
        const txt = (n.innerText || '').trim();
        if (r.width > 80 && r.height > 80 && /(?:点数|credits?|ULTRA|PRO|@)/i.test(txt)) {
          return txt;
        }
      }
      return '';
    }).catch(() => '');

    const closeDialog = async () => {
      const closeBtn = page.locator('[role="dialog"] button:has-text("close"), [role="dialog"] button[aria-label="关闭"], [role="dialog"] button[aria-label="Close"]').first();
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click({ force: true, timeout: 2_000 }).catch(() => {});
      } else {
        await page.keyboard.press('Escape').catch(() => {});
      }
      await sleepMs(350);
    };

    try {
      let dialogText = await readOpenDialog();
      let parsed = dialogText ? parseAccountCreditsText(dialogText) : null;
      if (!parsed || parsed.credits === null) {
        await this._dismissOverlays(page);
        await sleepMs(250);
        const trigger = page.locator(
          'div[role="button"][aria-label="账号详情"], div[role="button"][aria-label*="Account details" i], button[aria-label="账号详情"], button[aria-label*="Account details" i]'
        ).first();
        if (await trigger.isVisible().catch(() => false)) {
          await trigger.click({ force: true, timeout: 4_000 });
        } else {
          const avatarPos = await page.evaluate(() => {
            const el = document.querySelector('.header-user-button, a[aria-label*="Google 账号"], a[aria-label*="Google Account"]');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            if (r.width < 10 || r.height < 10) return null;
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          });
          if (!avatarPos) return this.lifecycle.loadState().accountCredits || null;
          await page.mouse.click(avatarPos.x, avatarPos.y);
        }

        const deadline = Date.now() + 3_500;
        while (Date.now() < deadline) {
          await sleepMs(250);
          dialogText = await readOpenDialog();
          if (dialogText) {
            parsed = parseAccountCreditsText(dialogText);
            if (parsed && parsed.credits !== null) break;
          }
        }
      }

      await closeDialog();

      if (parsed && parsed.credits !== null) {
        this.lifecycle.updateAccountCredits(parsed);
        return parsed;
      }
      return this.lifecycle.loadState().accountCredits || parsed || null;
    } catch {
      await closeDialog();
      return this.lifecycle.loadState().accountCredits || null;
    }
  }

  async _navigateAgentSettings(page, openImageDefaults = false) {
    const openSettingsBtn = page.locator('button[aria-label="智能体设置"], button[aria-label*="Agent settings" i]').first();
    if (await openSettingsBtn.isVisible().catch(() => false)) {
      await openSettingsBtn.click({ force: true, timeout: 4_000 });
      await sleepMs(500);
    }
    if (openImageDefaults) {
      const imgRow = page.getByText(/图片默认设置|Image defaults/i).first();
      if (await imgRow.isVisible().catch(() => false)) {
        await imgRow.click({ force: true, timeout: 4_000 });
        await sleepMs(500);
      }
    }
  }

  async _returnToAgentChat(page) {
    const close = page.getByRole('dialog').filter({ hasText: /图片默认设置|Image defaults|智能体设置|Agent settings/i })
      .getByRole('button', { name: /^(关闭|Close)$/i }).last();
    if (await close.isVisible()) {
      await close.click({ timeout: 3000 });
      await close.waitFor({ state: 'hidden', timeout: 3000 });
      return;
    }
    for (let i = 0; i < 3; i += 1) {
      const backBtn = page.locator('button[aria-label="返回"], button[aria-label="Back"]').first();
      if (!(await backBtn.isVisible().catch(() => false))) break;
      await backBtn.click({ force: true, timeout: 3_000 }).catch(() => {});
      await sleepMs(350);
    }
  }

  async _readImageDefaultsOnPanel(page) {
    return page.evaluate(() => {
      const candidates = [...document.querySelectorAll('.cdk-overlay-pane, [role="dialog"], [role="menu"], aside, section, div')].filter((el) => {
        const r = el.getBoundingClientRect();
        const t = el.innerText || '';
        return r.width >= 200 && r.width <= 680 && r.height >= 160 && /(?:Nano Banana|图片默认设置|Image defaults|选择模型系列|Select model)/i.test(t);
      });
      // Prefer the tightest matching container (smallest area) so we don't grab <body>.
      candidates.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return (ra.width * ra.height) - (rb.width * rb.height);
      });
      const panel = candidates.find(el => el.querySelector('[role="radio"]') &&
        el.querySelector('button[aria-label^="宽高比"], button[aria-label*="Aspect ratio" i]')) || candidates[0];
      if (!panel) return null;
      const rawText = (panel.innerText || '').trim();
      const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const models = [];
      let selectedModel = '';
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i] === 'radio_button_checked' || lines[i] === 'radio_button_unchecked') {
          const name = (lines[i + 1] || '').replace(/^🍌\s*/, '').trim();
          if (name) {
            models.push({ name, selected: lines[i] === 'radio_button_checked', deprecated: /leaving\s+|停用/i.test(name + (lines[i + 2] || '')) });
            if (lines[i] === 'radio_button_checked') selectedModel = name;
          }
        }
      }
      if (!selectedModel) {
        const modelBtn = panel.querySelector('button[aria-label="选择模型系列"], button[aria-label*="Select model" i]');
        if (modelBtn) {
          selectedModel = (modelBtn.innerText || '').replace(/arrow_drop_down/g, '').replace(/^🍌\s*/, '').replace(/\s+/g, ' ').trim();
        }
      }
      const ratioBtn = panel.querySelector('button[aria-label^="宽高比"], button[aria-label*="Aspect ratio" i]');
      const ratioLabel = (ratioBtn?.getAttribute('aria-label') || ratioBtn?.innerText || '').trim();
      const ratioMatch = ratioLabel.match(/(\d+:\d+)/);
      const checkedRadios = [...panel.querySelectorAll('button[role="radio"][aria-checked="true"], [role="radio"][aria-checked="true"]')]
        .map((b) => (b.innerText || '').replace(/\s+/g, ' ').trim());
      const allRadios = [...panel.querySelectorAll('button[role="radio"], [role="radio"]')]
        .map((b) => ({ text: (b.innerText || '').replace(/\s+/g, ' ').trim(), checked: b.getAttribute('aria-checked') === 'true' }));
      const costLine = lines.find((l) => /(?:生成将消耗|will (?:use|cost))/i.test(l)) || '';
      return {
        model: selectedModel,
        availableModels: models,
        aspectRatio: ratioMatch ? ratioMatch[1] : '',
        outputCount: checkedRadios.find((t) => /^x[1-4]$/i.test(t)) || '',
        resolution: checkedRadios.find((t) => /^[1248]k$/i.test(t)) || '',
        thinkingLevel: checkedRadios.find((t) => /^(低|中|高|深入透彻|low|medium|high|deep|thorough)$/i.test(t)) || '',
        creditCostText: costLine,
        radios: allRadios,
      };
    });
  }

  async _selectAspectRatioOnPage(page, targetRatio) {
    const clean = String(targetRatio || '').trim();
    if (!clean) return false;
    const ratioBtn = page.locator('button[aria-label^="宽高比"], button[aria-label*="Aspect ratio" i]').first();
    if (!(await ratioBtn.isVisible().catch(() => false))) return false;
    await ratioBtn.click({ force: true, timeout: 4_000 });
    await sleepMs(400);
    const exactRe = new RegExp(`^\\s*${clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\b|\\s|$)`, 'i');
    const items = page.locator('[role="menuitemradio"], [role="option"], [role="menuitem"], mat-option');
    const count = await items.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const it = items.nth(i);
      const txt = (await it.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      if (exactRe.test(txt)) {
        await it.click({ force: true, timeout: 4_000 });
        await sleepMs(350);
        return true;
      }
    }
    await page.keyboard.press('Escape').catch(() => {});
    await sleepMs(200);
    return false;
  }

  async _applySettingsControlsInActiveSurface(page, { model = '', aspectRatio = '', outputCount = 0, resolution = '', thinkingLevel = '', isTriggerPopover = false } = {}) {
    const applied = {};

    // Ensure Image mode radio is selected inside Settings trigger popover.
    if (isTriggerPopover) {
      const imgRadio = page.locator('.cdk-overlay-pane button[role="radio"]:has-text("图片"), .cdk-overlay-pane button[role="radio"]:has-text("Image")').first();
      if (await imgRadio.isVisible().catch(() => false)) {
        const checked = await imgRadio.getAttribute('aria-checked').catch(() => '');
        if (checked !== 'true') {
          await imgRadio.click({ force: true, timeout: 3_000 });
          await sleepMs(350);
        }
      }
    }

    if (model && String(model).trim()) {
      const needle = String(model).trim();
      const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const modelRe = new RegExp(escaped, 'i');
      const modelDropdown = page.locator('button[aria-label="选择模型系列"], button[aria-label*="Select model" i]').first();
      if (isTriggerPopover && await modelDropdown.isVisible().catch(() => false)) {
        await modelDropdown.click({ force: true, timeout: 4_000 });
        await sleepMs(400);
        const opts = page.locator('[role="option"], [role="menuitem"], [role="menuitemradio"], mat-option');
        const cnt = await opts.count().catch(() => 0);
        for (let i = 0; i < cnt; i += 1) {
          const opt = opts.nth(i);
          const txt = (await opt.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
          if (modelRe.test(txt)) {
            await opt.click({ force: true, timeout: 4_000 });
            await sleepMs(350);
            applied.model = needle;
            break;
          }
        }
        if (!applied.model) {
          await page.keyboard.press('Escape').catch(() => {});
          await sleepMs(200);
        }
      } else {
        const modelRow = page.getByText(modelRe).first();
        if (await modelRow.isVisible().catch(() => false)) {
          await modelRow.click({ force: true, timeout: 4_000 });
          await sleepMs(350);
          applied.model = needle;
        }
      }
    }

    if (aspectRatio && String(aspectRatio).trim()) {
      if (await this._selectAspectRatioOnPage(page, aspectRatio)) {
        applied.aspectRatio = String(aspectRatio).trim();
      }
    }

    const nCount = Number(outputCount) || 0;
    if (nCount >= 1 && nCount <= 4) {
      const scope = isTriggerPopover ? '.cdk-overlay-pane ' : '';
      const countBtn = page.locator(`${scope}button[role="radio"]:has-text("x${nCount}"), ${scope}[role="radio"]:has-text("x${nCount}")`).first();
      if (await countBtn.isVisible().catch(() => false)) {
        await countBtn.click({ force: true, timeout: 3_000 });
        await sleepMs(250);
        applied.outputCount = `x${nCount}`;
      }
    }

    if (resolution && /^[12]k$/i.test(String(resolution).trim())) {
      const targetRes = String(resolution).trim().toUpperCase();
      const scope = isTriggerPopover ? '.cdk-overlay-pane ' : '';
      const resBtn = page.locator(`${scope}button[role="radio"]:has-text("${targetRes}"), ${scope}[role="radio"]:has-text("${targetRes}")`).first();
      if (await resBtn.isVisible().catch(() => false)) {
        await resBtn.click({ force: true, timeout: 3_000 });
        await sleepMs(250);
        applied.resolution = targetRes;
      }
    }

    if (thinkingLevel && String(thinkingLevel).trim()) {
      const map = {
        low: /^(?:低|low)$/i,
        medium: /^(?:中|medium)$/i,
        high: /^(?:高|high)$/i,
        deep: /^(?:深入透彻|deep|thorough)$/i,
        低: /^(?:低|low)$/i,
        中: /^(?:中|medium)$/i,
        高: /^(?:高|high)$/i,
        深入透彻: /^(?:深入透彻|deep|thorough)$/i,
      };
      const key = String(thinkingLevel).trim().toLowerCase();
      const re = map[key] || map[String(thinkingLevel).trim()];
      if (re) {
        const scope = isTriggerPopover ? '.cdk-overlay-pane ' : '';
        const radios = page.locator(`${scope}button[role="radio"], ${scope}[role="radio"]`);
        const cnt = await radios.count().catch(() => 0);
        for (let i = 0; i < cnt; i += 1) {
          const btn = radios.nth(i);
          const txt = (await btn.innerText().catch(() => '')).trim();
          if (re.test(txt)) {
            await btn.click({ force: true, timeout: 3_000 });
            await sleepMs(250);
            applied.thinkingLevel = txt;
            break;
          }
        }
      }
    }

    const snapshot = await this._readImageDefaultsOnPanel(page);
    return { applied, snapshot };
  }

  async getCachedStatusSnapshot() {
    const adminStatus = await this._callCloudBrowserAdmin('GET', '/internal/status', 3_000);
    const state = this.lifecycle.loadState();
    return {
      ok: true,
      backend: this.id,
      capabilities: this.capabilities,
      cloudBrowser: {
        running: Boolean(adminStatus?.running),
        url: this.config.cloudBrowserUrl,
        idleSleepMode: adminStatus?.running === false ? '0MB_sleeping' : 'active',
        activeViewers: adminStatus?.activeViewers || 0,
        activeCdp: adminStatus?.activeCdp || 0,
      },
      pinnedProjectUrl: state.pinnedProjectUrl,
      lastProjectTitle: state.lastProjectTitle,
      knownProjects: state.knownProjects || [],
      accountCredits: state.accountCredits || null,
      imageDefaults: state.imageDefaults || null,
      wokeBrowser: false,
      cachedOnly: true,
    };
  }

  async getStatus({ wake = false, includeCredits = true } = {}) {
    const adminStatus = await this._callCloudBrowserAdmin('GET', '/internal/status', 4_000);
    const storage = this.lifecycle.getStorageReport();
    const state = this.lifecycle.loadState();

    // Zero-wake fast path when browser is asleep and caller did not ask to wake it.
    if (adminStatus && adminStatus.running === false && !wake) {
      return {
        ok: true,
        backend: this.id,
        capabilities: this.capabilities,
        cloudBrowser: {
          running: false,
          url: this.config.cloudBrowserUrl,
          idleSleepMode: '0MB_sleeping',
          activeViewers: adminStatus.activeViewers || 0,
          activeCdp: adminStatus.activeCdp || 0,
        },
        pinnedProjectUrl: state.pinnedProjectUrl,
        lastProjectTitle: state.lastProjectTitle,
        accountCredits: state.accountCredits || null,
        imageDefaults: state.imageDefaults || null,
        wokeBrowser: false,
        storage,
      };
    }

    const live = await this._withFlowPage(async (page) => {
      const info = await page.evaluate(() => {
        const h1 = document.querySelector('h1');
        const h1Text = (h1?.innerText || h1?.textContent || '').trim();
        const titleClean = (document.title || '').replace(/^Google Flow\s*-\s*/i, '').trim();
        const acct = document.querySelector('a[aria-label*="Google 账号"], a[aria-label*="Google Account"], div[aria-label*="账号详情"], button[aria-label*="账号详情"]');
        const textbox = document.querySelector('div[role="textbox"][aria-label*="创作"], div[role="textbox"][aria-label*="create" i], div[role="textbox"][contenteditable="true"]');
        return {
          url: location.href,
          title: document.title,
          projectTitle: h1Text || titleClean,
          accountLabel: (acct?.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim(),
          agentPanelOpen: Boolean(textbox && textbox.getBoundingClientRect().width > 0),
          mediaCount: document.querySelectorAll('[role="group"] img').length,
        };
      });
      const transcript = await this._readAgentTranscript(page, 6);
      const accountCredits = includeCredits ? await this._readAccountCreditsOnPage(page) : (this.lifecycle.loadState().accountCredits || null);
      return {
        ok: true,
        live: { ...info, sessionTitle: transcript.sessionTitle, generating: transcript.generating },
        accountCredits,
      };
    }, { allowNavigateIfMissing: true });

    if (!live.ok) {
      return { ...live, backend: this.id, cloudBrowser: adminStatus, accountCredits: state.accountCredits || null, storage };
    }
    const freshState = this.lifecycle.loadState();
    return {
      ok: true,
      backend: this.id,
      capabilities: this.capabilities,
      cloudBrowser: {
        running: true,
        url: this.config.cloudBrowserUrl,
        ...(adminStatus || {}),
      },
      flow: live.live,
      accountCredits: live.accountCredits || freshState.accountCredits || null,
      imageDefaults: freshState.imageDefaults || null,
      storage,
    };
  }

  async _exitDirectCommand(page) {
    const remove = page.locator(REMOVE_COMMAND).first();
    if (await remove.isVisible()) {
      await remove.click({ timeout: 3000 });
      await remove.waitFor({ state: 'hidden', timeout: 3000 });
    }
  }

  async _ensureDirectComposerMode(page, mode = 'image') {
    // 1. If the right-side Flow Agent sidebar is expanded, close it so the floating bottom composer appears.
    const closeBtns = page.locator('button[aria-label="关闭"], button[aria-label="Close"]');
    const closeCount = await closeBtns.count().catch(() => 0);
    for (let i = 0; i < closeCount; i += 1) {
      const btn = closeBtns.nth(i);
      const txt = (await btn.innerText().catch(() => '')).trim();
      if (/right_panel_close/i.test(txt) && await btn.isVisible().catch(() => false)) {
        await btn.click({ force: true, timeout: 3_000 }).catch(() => {});
        await sleepMs(600);
        break;
      }
    }

    // 2. If the bottom composer's "Flow 智能体" / "Flow Agent" toggle is ON (aria-pressed="true"), switch it OFF.
    const agentToggle = page.locator('button[aria-label="Flow 智能体"], button[aria-label="Flow Agent"]').first();
    if (await agentToggle.isVisible().catch(() => false)) {
      const pressed = await agentToggle.getAttribute('aria-pressed').catch(() => '');
      if (pressed === 'true') {
        await agentToggle.click({ force: true, timeout: 3_000 }).catch(() => {});
        await sleepMs(550);
      }
    }

    const textbox = page.locator(COMPOSER_TEXTBOX_SELECTOR).first();
    const trigger = page.locator('button[aria-label="设置触发器"], button[aria-label*="Settings trigger" i]').first();
    const hasTextbox = await textbox.isVisible();
    const result = { textbox, trigger, hasTextbox, hasTrigger: await trigger.isVisible() };
    if (!hasTextbox) return result;
    const remove = page.locator(REMOVE_COMMAND).first();
    const agent = page.locator('button[aria-label*="智能体设置"], button[aria-label*="Agent settings" i]').first();
    const modern = await remove.isVisible() || await agent.isVisible();
    if (!modern) return result;

    // Flow now starts in agent chat. Only the slash command exposes the live
    // direct settings and cost. Never replace a draft in the shared browser.
    const current = await textbox.getAttribute('aria-label') || '';
    if (await remove.isVisible() && result.hasTrigger) {
      const frames = await page.locator('flow-base-prompt-box button').filter({ hasText: /^(开始|Start)$/i }).first().isVisible();
      if (mode === 'animate' && frames || mode === 'video' && !frames && /视频|video/i.test(current)
          || mode === 'image' && /图片|image/i.test(current)) return result;
    }
    if ((await textbox.innerText()).trim() || await this._countComposerReferenceChips(page)) {
      return { ...result, hasTrigger: false, error: 'COMPOSER_HAS_DRAFT' };
    }
    await this._exitDirectCommand(page);
    const command = '/' + mode;
    await textbox.press('/');
    try {
      await page.locator('.cdk-overlay-pane button').filter({ hasText: command }).first().click({ timeout: 3000 });
      await trigger.waitFor({ state: 'visible', timeout: 3000 });
      return { ...result, hasTrigger: true, enteredCommand: true };
    } catch {
      await this._dismissOverlays(page);
      if ((await textbox.innerText()).trim() === '/') await textbox.fill('');
      return { ...result, hasTrigger: false, error: 'DIRECT_COMMAND_NOT_FOUND' };
    }
  }

  async _imageSettingsOnPage(page, direct, requested, { requireDirect = false } = {}) {
    if (direct.error && (requireDirect || direct.error !== 'DIRECT_COMMAND_NOT_FOUND')) {
      return { ok: false, error: direct.error };
    }
    const isTriggerPopover = direct.hasTrigger;
    if (!isTriggerPopover && requireDirect) return { ok: false, error: 'DIRECT_SETTINGS_UNAVAILABLE' };
    try {
      if (isTriggerPopover) {
        await direct.trigger.click({ timeout: 4_000 });
        await sleepMs(450);
      } else {
        await this._navigateAgentSettings(page, true);
      }
      const current = await this._readImageDefaultsOnPanel(page);
      const changes = settingsDifferences(requested, current);
      // A model switch may reset other controls even when they used to match.
      const { applied, snapshot } = await this._applySettingsControlsInActiveSurface(page, {
        ...(changes.model ? requested : changes), isTriggerPopover,
      });
      const missing = settingsDifferences(requested, snapshot);
      if (!snapshot?.model || !snapshot.aspectRatio || !snapshot.outputCount || Object.keys(missing).length) {
        return { ok: false, error: 'IMAGE_SETTINGS_NOT_APPLIED', missing, observed: snapshot };
      }
      return { ok: true, applied, imageDefaults: snapshot,
        syncedSurfaces: [isTriggerPopover ? 'composer_trigger' : 'agent_defaults'] };
    } finally {
      if (isTriggerPopover) await this._dismissOverlays(page);
      else await this._returnToAgentChat(page);
    }
  }

  async configureImageSettings({ model = '', aspectRatio = '', outputCount = 0, resolution = '', thinkingLevel = '' } = {}) {
    return this._withFlowPage(async (page) => {
      await this._dismissOverlays(page);
      const direct = await this._ensureDirectComposerMode(page);
      try {
        // Fresh /image commands reset to the site default (often 16:9), even
        // after a successful x4 or 1:1 selection on the previous command.
        const overrides = { model, aspectRatio, outputCount, resolution, thinkingLevel };
        const saved = this.lifecycle.loadState().imageDefaults || {};
        const requested = direct.enteredCommand ? effectiveImageSettings(saved, overrides) : overrides;
        const result = await this._imageSettingsOnPage(page, direct, requested);
        if (result.ok && (Object.values(overrides).some(Boolean) || !saved.model)) {
          this.lifecycle.updateImageDefaults(result.imageDefaults);
        }
        return result;
      } finally {
        if (direct.enteredCommand) await this._exitDirectCommand(page);
      }
    });
  }

  async _submitDirectPrompt(page, direct, prompt, expectedChips) {
    await this._dismissOverlays(page);
    if ((await direct.textbox.innerText()).trim()) return { ok: false, error: 'COMPOSER_HAS_DRAFT' };
    if (!await direct.trigger.isVisible()) return { ok: false, error: 'DIRECT_MODE_LOST' };
    await direct.textbox.click();
    await page.keyboard.insertText(prompt);
    await sleepMs(300);
    const chips = await this._countComposerReferenceChips(page);
    if (chips !== expectedChips) return { ok: false, error: 'REFERENCE_COUNT_CHANGED', expectedChips, chips };
    if (!await direct.trigger.isVisible()) return { ok: false, error: 'DIRECT_MODE_LOST' };
    const sendBtn = page.getByRole('button', { name: /^(开始生成|Start generation|Generate)$/i }).last();
    if (!await sendBtn.isVisible() || !await sendBtn.isEnabled()) {
      return { ok: false, error: 'GENERATE_BUTTON_UNAVAILABLE' };
    }
    await sendBtn.click({ timeout: 4000 });
    return { ok: true };
  }

  async generateImage({
    prompt,
    uploadLocalPaths = [],
    attachAssetNames = [],
    model = '',
    aspectRatio = '',
    outputCount = 0,
    resolution = '',
    thinkingLevel = '',
    allowPaidCredits = false,
    waitForCompletion = true,
    timeoutMs = this.config.defaultWaitTimeoutMs,
  } = {}) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      return { ok: false, error: 'EMPTY_PROMPT', message: 'prompt 不能为空。' };
    }

    await this._paceMutatingAction('generation');
    return this._withFlowPage(async (page) => {
      const startedAt = Date.now();
      await this._dismissOverlays(page);
      const direct = await this._ensureDirectComposerMode(page);
      if (!direct.hasTextbox) {
        return {
          ok: false,
          error: 'DIRECT_COMPOSER_NOT_FOUND',
          cloudBrowserUrl: this.config.cloudBrowserUrl,
          message: '未能切入 Google Flow 底部直出提示框，请在云端浏览器确认当前处于项目页。',
        };
      }

      if (direct.error) return { ok: false, error: direct.error };
      if ((await direct.textbox.innerText()).trim()) return { ok: false, error: 'COMPOSER_HAS_DRAFT' };
      const saved = this.lifecycle.loadState().imageDefaults || {};
      const requested = effectiveImageSettings(saved, { model, aspectRatio, outputCount, resolution, thinkingLevel });
      const settings = await this._imageSettingsOnPage(page, direct, requested, { requireDirect: true });
      if (!settings.ok) return settings;
      const { applied: appliedSettings, imageDefaults: liveSettings } = settings;
      const creditCostText = liveSettings.creditCostText || '';
      const creditCost = parseCreditCost(creditCostText);
      if (creditCost === null) return { ok: false, error: 'GENERATION_COST_UNAVAILABLE', liveSettings };

      if (creditCost > 0 && !allowPaidCredits) {
        return {
          ok: false,
          error: 'PAID_GENERATION_CONFIRMATION_REQUIRED',
          creditCost,
          creditCostText,
          currentSettings: {
            model: liveSettings.model || '',
            aspectRatio: liveSettings.aspectRatio || '',
            outputCount: liveSettings.outputCount || '',
            resolution: liveSettings.resolution || '',
            thinkingLevel: liveSettings.thinkingLevel || '',
          },
          message: `本次直出生图预计消耗 ${creditCost} 点（${creditCostText}）。请先向用户确认，用户同意后再传 allow_paid_credits=true 执行。`,
        };
      }

      // 2. Clear any stale reference chips, then upload & attach requested reference images (recommended <= 3)
      await this._clearComposerReferenceChips(page);
      const uploaded = [];
      const attached = [];
      const uploadedTiles = new Map();
      const toAttach = [...(Array.isArray(attachAssetNames) ? attachAssetNames : [])];
      for (const p of Array.isArray(uploadLocalPaths) ? uploadLocalPaths : []) {
        const previous = await this._countComposerReferenceChips(page);
        const { uploadedTile } = await this._uploadOneFileOnPage(page, p);
        uploaded.push(uploadedTile.title);
        if (await this._countComposerReferenceChips(page) > previous) {
          attached.push(uploadedTile.title);
        } else {
          uploadedTiles.set(toAttach.length, uploadedTile);
          toAttach.push(uploadedTile.title);
        }
      }
      const failedAttach = [];
      for (const [i, name] of toAttach.entries()) {
        const tile = uploadedTiles.get(i);
        const ok = tile?.mediaId ? await this._attachTile(page, tile)
          : await this._attachAssetToPromptOnPage(page, name);
        if (ok) attached.push(name);
        else failedAttach.push(name);
      }
      if (failedAttach.length > 0) {
        await this._dismissOverlays(page);
        await this._clearComposerReferenceChips(page);
        return {
          ok: false,
          error: 'REFERENCE_ATTACH_FAILED',
          requested: toAttach,
          attached,
          failed: failedAttach,
          message: `参考图挂载失败（已中止生成，禁止静默降级为纯文生图）：${failedAttach.join(', ')}`,
        };
      }

      // 3. Snapshot baseline tiles before clicking "开始生成"
      const beforeMedia = await this._readMediaTiles(page, 60);
      const expectedOutputs = Math.max(
        1,
        Number(outputCount) || Number(String(liveSettings.outputCount || '1').replace(/[^0-9]/g, '')) || 1
      );

      // 4. Insert clean prompt into direct composer textbox & submit
      const submitted = await this._submitDirectPrompt(page, direct, cleanPrompt, attached.length);
      if (!submitted.ok) return submitted;

      this.lifecycle.recordRun({
        action: 'direct_generate_image',
        resolution: liveSettings.resolution,
        thinkingLevel: liveSettings.thinkingLevel,
        model: liveSettings.model || model || '',
        aspectRatio: liveSettings.aspectRatio || aspectRatio || '',
        outputCount: expectedOutputs,
        creditCost,
        promptPreview: cleanPrompt.slice(0, 140),
        uploadedCount: uploaded.length,
        attachedCount: attached.length,
      });

      if (!waitForCompletion) {
        return {
          ok: true,
          mode: 'direct_composer',
          dispatched: true,
          creditCost,
          creditCostText,
          appliedSettings,
          uploaded,
          attached,
          baselineMediaCount: beforeMedia.length,
          baselineMedia: beforeMedia.map(({ mediaId, title, version }) => ({ mediaId, title, version })),
          settings: liveSettings,
          message: '直出生图指令已提交至 Google Flow（未等待完成，可用 flow_list_media 查询进度）。',
        };
      }

      // 5. Calmly poll until all rendered tile(s) settle and progress spinners disappear
      const maxWait = Math.max(15_000, Math.min(300_000, Number(timeoutMs) || this.config.defaultWaitTimeoutMs));
      const deadline = Date.now() + maxWait;
      let sawActivity = false;
      let completed = false;
      let stableTicks = 0;
      let lastDigest = '';
      let finalMedia = beforeMedia;

      while (Date.now() < deadline) {
        await sleepMs(2_500);
        const gate = await this._detectHumanTakeover(page);
        if (gate.needed) {
          return {
            ok: false,
            needsHumanTakeover: true,
            reason: gate.reason,
            cloudBrowserUrl: this.config.cloudBrowserUrl,
            message: gate.message,
          };
        }

        const isBusy = await page.evaluate(() => {
          if (document.querySelector('[role="progressbar"], mat-progress-spinner, mat-spinner, [aria-busy="true"], [aria-label*="正在生成"], [aria-label*="Generating" i]')) {
            return true;
          }
          // Detect in-progress generation skeleton/percentage tiles at the head of the media grid.
          const groups = Array.from(document.querySelectorAll('[role="group"]')).slice(0, 6);
          for (const g of groups) {
            const rect = g.getBoundingClientRect();
            if (rect.width < 80 || rect.height < 80) continue;
            const txt = (g.innerText || '').trim();
            if (/\b\d{1,3}%|正在生成|Generating/i.test(txt)) return true;
            const img = g.querySelector('img');
            const vid = g.querySelector('video');
            if (!img && !vid && g.matches('flow-grid-tile-container')) return true;
          }
          return false;
        }).catch(() => false);
        finalMedia = await this._readMediaTiles(page, 60);
        const freshTiles = detectFreshGeneratedTiles(beforeMedia, finalMedia, expectedOutputs, 60);
        if (isBusy || freshTiles.length > 0) sawActivity = true;

        const digest = JSON.stringify(freshTiles.map(t => [t.mediaId || t.src, t.version, isBusy]));
        if (sawActivity && !isBusy && freshTiles.length >= expectedOutputs && digest === lastDigest) {
          stableTicks += 1;
          if (stableTicks >= 2) { completed = true; break; }
        } else {
          stableTicks = 0;
        }
        lastDigest = digest;
      }

      const newMedia = detectFreshGeneratedTiles(beforeMedia, finalMedia, expectedOutputs, 60)
        .map(({ domIndex: _d, ...rest }) => rest);
      const accountCredits = await this._readAccountCreditsOnPage(page);

      return {
        ok: true,
        mode: 'direct_composer',
        completed,
        expectedOutputs,
        timedOut: !completed,
        elapsedMs: Date.now() - startedAt,
        creditCost,
        creditCostText,
        settings: {
          model: liveSettings.model || '',
          aspectRatio: liveSettings.aspectRatio || '',
          outputCount: liveSettings.outputCount || `x${expectedOutputs}`,
          resolution: liveSettings.resolution || '',
          thinkingLevel: liveSettings.thinkingLevel || '',
        },
        uploaded,
        attached,
        newMediaCount: newMedia.length,
        newMedia,
        totalMediaCount: finalMedia.length,
        accountCredits,
      };
    });
  }

  async _configureVideoSettingsOnPage(page, {
    videoMode = 'ingredients',
    model = '',
    aspectRatio = '16:9',
    resolution = '720p',
    outputCount = 1,
  } = {}) {
    await this._dismissOverlays(page);
    const trigger = page.locator('button[aria-label="设置触发器"], button[aria-label*="Settings trigger" i]').first();
    await trigger.waitFor({ state: 'visible', timeout: 8_000 });
    await trigger.click();
    await sleepMs(450);

    const clickRadio = async (patterns) => {
      const radios = page.locator('[role="radio"]');
      const count = await radios.count().catch(() => 0);
      for (let i = 0; i < count; i += 1) {
        const r = radios.nth(i);
        const txt = ((await r.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
        if (patterns.some((re) => re.test(txt))) {
          if ((await r.getAttribute('aria-checked').catch(() => '')) !== 'true') {
            await r.click({ force: true, timeout: 3_000 }).catch(() => {});
            await sleepMs(350);
          }
          return txt;
        }
      }
      return '';
    };

    // 1. Switch to Video mode
    await clickRadio([/视频/, /video/i]);

    // 2. Sub-mode: frames (帧) vs ingredients (素材)
    if (String(videoMode).toLowerCase() === 'frames') {
      await clickRadio([/帧/, /frames?/i]);
    } else {
      await clickRadio([/素材/, /ingredients?/i]);
    }

    // 3. Aspect ratio (16:9 or 9:16)
    if (aspectRatio) {
      const esc = String(aspectRatio).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      await clickRadio([new RegExp(esc, 'i')]);
    }

    // 4. Optional model override
    if (model && String(model).trim()) {
      const wantModel = String(model).trim().toLowerCase();
      const modelBtn = page.locator('button[aria-label="选择模型系列"], button[aria-label*="model" i]').first();
      if (await modelBtn.isVisible().catch(() => false)) {
        const cur = ((await modelBtn.innerText().catch(() => '')) || '').toLowerCase();
        if (!cur.includes(wantModel)) {
          await modelBtn.click({ force: true, timeout: 3_000 }).catch(() => {});
          await sleepMs(400);
          const opts = page.locator('[role="menuitem"], [role="option"]');
          const oc = await opts.count().catch(() => 0);
          for (let i = 0; i < oc; i += 1) {
            const opt = opts.nth(i);
            const t = ((await opt.innerText().catch(() => '')) || '').trim();
            if (t.toLowerCase().includes(wantModel)) {
              await opt.click({ force: true, timeout: 3_000 }).catch(() => {});
              await sleepMs(450);
              break;
            }
          }
        }
      }
    }

    // 5. Resolution (360p / 720p / 1080p)
    if (resolution) {
      const esc = String(resolution).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      await clickRadio([new RegExp(`\\b${esc}\\b`, 'i')]);
    }

    // 6. Output count (x1..x4)
    const cnt = Math.max(1, Math.min(4, Number(outputCount) || 1));
    await clickRadio([new RegExp(`^x${cnt}$`, 'i')]);
    await sleepMs(300);

    // 7. Read live state & credit cost text inside settings popover
    const live = await page.evaluate(() => {
      const pop = document.querySelector('[role="menu"], [role="dialog"], .cdk-overlay-pane') || document.body;
      const text = (pop.innerText || '').replace(/\s+/g, ' ').trim();
      const checked = [...pop.querySelectorAll('[role="radio"][aria-checked="true"]')]
        .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim());
      const modelBtn = pop.querySelector('button[aria-label="选择模型系列"], button[aria-label*="model" i]');
      const modelText = (modelBtn?.innerText || '').replace(/arrow_drop_down/gi, '').replace(/\s+/g, ' ').trim();
      const costMatch = text.match(/生成将消耗\s*[\d,]+\s*个点数|will\s+(?:use|cost)\s*[\d,]+\s*credits?/i);
      return {
        model: modelText,
        checked,
        creditCostText: costMatch ? costMatch[0] : '',
        rawSummary: text.slice(0, 300),
      };
    });

    await this._dismissOverlays(page);
    return live;
  }

  async _restoreImageModeRadio(page) {
    try {
      if (await page.locator(REMOVE_COMMAND).first().isVisible()) {
        await this._exitDirectCommand(page);
        return;
      }
      const trigger = page.locator('button[aria-label="设置触发器"], button[aria-label*="Settings trigger" i]').first();
      if (!(await trigger.isVisible().catch(() => false))) return;
      await trigger.click();
      await sleepMs(350);
      const imgRadio = page.locator('[role="radio"]:has-text("图片"), [role="radio"]:has-text("Image")').first();
      if (await imgRadio.isVisible().catch(() => false)) {
        await imgRadio.click({ force: true, timeout: 3_000 }).catch(() => {});
        await sleepMs(250);
      }
      await this._dismissOverlays(page);
    } catch {}
  }

  async generateVideo({
    prompt,
    videoMode = 'ingredients',
    uploadLocalPaths = [],
    attachAssetNames = [],
    model = '',
    aspectRatio = '16:9',
    resolution = '720p',
    outputCount = 1,
    allowPaidCredits = false,
    waitForCompletion = true,
    timeoutMs = 240_000,
  } = {}) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      return { ok: false, error: 'EMPTY_PROMPT', message: 'prompt is required.' };
    }
    await this._paceMutatingAction('generation');

    return this._withFlowPage(async (page) => {
      const direct = await this._ensureDirectComposerMode(page, videoMode === 'frames' ? 'animate' : 'video');
      if (direct.error) return { ok: false, error: direct.error };
      if (direct.hasTextbox && (await direct.textbox.innerText()).trim()) return { ok: false, error: 'COMPOSER_HAS_DRAFT' };
      if (!direct.hasTextbox || !direct.hasTrigger) {
        return {
          ok: false,
          error: 'DIRECT_COMPOSER_NOT_FOUND',
          message: '未能进入 Google Flow 底部直出视频模式，请先在云端浏览器确认已打开项目页面。',
        };
      }

      // 1. Configure Video mode & read real-time credit cost
      const liveSettings = await this._configureVideoSettingsOnPage(page, {
        videoMode,
        model,
        aspectRatio,
        resolution,
        outputCount,
      });
      const creditCostText = liveSettings.creditCostText || '';
      const creditCost = parseCreditCost(creditCostText);

      if (creditCost === null) {
        await this._restoreImageModeRadio(page);
        return { ok: false, error: 'GENERATION_COST_UNAVAILABLE', liveSettings };
      }
      if (creditCost > 0 && !allowPaidCredits) {
        await this._restoreImageModeRadio(page);
        return {
          ok: false,
          needsCreditConfirmation: true,
          creditCost,
          creditCostText: creditCostText || `生成将消耗 ${creditCost} 个点数`,
          liveSettings,
          message: `Google Flow 实时提示视频生成将消耗 ${creditCost} 个点数（${liveSettings.model || '当前视频模型'} · ${resolution} · ${aspectRatio}）。已暂停执行；请确认后再传 allow_paid_credits=true 继续。`,
        };
      }

      // 2. Clear stale reference chips, then upload & attach reference images/keyframes (no silent fallback)
      await this._clearComposerReferenceChips(page);
      const isFramesMode = String(videoMode || '').toLowerCase() === 'frames';
      const uploaded = [];
      const toAttach = [...(Array.isArray(attachAssetNames) ? attachAssetNames : [])];
      for (const pPath of Array.isArray(uploadLocalPaths) ? uploadLocalPaths : []) {
        const res = await this._uploadOneFileOnPage(page, pPath);
        uploaded.push(res.uploadedTile?.title || res.baseName);
        toAttach.push(res.uploadedTile?.title || res.baseName);
      }
      const attached = [];
      const failedAttach = [];
      for (let idx = 0; idx < toAttach.length; idx += 1) {
        const name = toAttach[idx];
        const frameSlot = isFramesMode ? (idx === 0 ? 'start' : idx === 1 ? 'end' : '') : '';
        const ok = await this._attachAssetToPromptOnPage(page, name, { frameSlot });
        if (ok) attached.push(name);
        else failedAttach.push(name);
      }
      if (failedAttach.length > 0) {
        await this._dismissOverlays(page);
        await this._clearComposerReferenceChips(page);
        await this._restoreImageModeRadio(page);
        return {
          ok: false,
          error: 'REFERENCE_ATTACH_FAILED',
          requested: toAttach,
          attached,
          failed: failedAttach,
          message: `视频参考图/首尾帧挂载失败（已中止生成，禁止静默降级为纯文生视频）：${failedAttach.join(', ')}`,
        };
      }

      // 3. Baseline tiles before clicking Start generation
      const beforeMedia = await this._readMediaTiles(page, 60);
      const expectedOutputs = Math.max(1, Math.min(4, Number(outputCount) || 1));

      // 4. Insert prompt & submit
      const submitted = await this._submitDirectPrompt(page, direct, cleanPrompt, attached.length);
      if (!submitted.ok) return submitted;

      this.lifecycle.recordRun({
        action: 'direct_generate_video',
        videoMode,
        model: liveSettings.model || model || '',
        aspectRatio,
        resolution,
        outputCount: expectedOutputs,
        creditCost,
        promptPreview: cleanPrompt.slice(0, 140),
        uploadedCount: uploaded.length,
        attachedCount: attached.length,
      });

      if (!waitForCompletion) {
        await this._restoreImageModeRadio(page);
        return {
          ok: true,
          mode: 'direct_composer_video',
          dispatched: true,
          creditCost,
          creditCostText,
          liveSettings,
          uploaded,
          attached,
          baselineMediaCount: beforeMedia.length,
          message: '直出视频指令已提交至 Google Flow（未等待完成，可用 flow_list_media 查询进度）。',
        };
      }

      // 5. Calmly poll until video render settles (default up to 4 min)
      const maxWait = Math.max(30_000, Math.min(480_000, Number(timeoutMs) || 240_000));
      const deadline = Date.now() + maxWait;
      let sawActivity = false;
      let stableTicks = 0;
      let lastDigest = '';
      let finalMedia = beforeMedia;

      while (Date.now() < deadline) {
        await sleepMs(3_500);
        const gate = await this._detectHumanTakeover(page);
        if (gate.needed) {
          await this._restoreImageModeRadio(page);
          return {
            ok: false,
            needsHumanTakeover: true,
            reason: gate.reason,
            cloudBrowserUrl: this.config.cloudBrowserUrl,
            message: gate.message,
          };
        }

        const isBusy = await page.evaluate(() => {
          if (document.querySelector('[role="progressbar"], mat-progress-spinner, mat-spinner, [aria-busy="true"], [aria-label*="正在生成"], [aria-label*="Generating" i]')) {
            return true;
          }
          const groups = [...document.querySelectorAll('[role="group"]')].slice(0, 6);
          for (const g of groups) {
            const rect = g.getBoundingClientRect();
            if (rect.width < 80 || rect.height < 80) continue;
            const txt = (g.innerText || '').trim();
            if (/\b\d{1,3}%|生成中|队列中|排队中|正在生成|Generating|Queued/i.test(txt)) return true;
            const img = g.querySelector('img');
            const vid = g.querySelector('video');
            if (!img && !vid && g.matches('flow-grid-tile-container')) return true;
          }
          return false;
        }).catch(() => false);

        const curMedia = await this._readMediaTiles(page, 60);
        const added = detectFreshGeneratedTiles(beforeMedia, curMedia, expectedOutputs, 60);
        const digest = `${isBusy}|${curMedia.length}|${added.length}|${curMedia.slice(0, 4).map((m) => m.title).join('|')}`;
        if (isBusy || added.length > 0) sawActivity = true;

        if (sawActivity && !isBusy && added.length >= expectedOutputs) {
          if (digest === lastDigest) {
            stableTicks += 1;
            if (stableTicks >= 2) {
              finalMedia = curMedia;
              break;
            }
          } else {
            stableTicks = 0;
          }
        } else {
          stableTicks = 0;
        }
        lastDigest = digest;
        finalMedia = curMedia;
      }

      const newMedia = detectFreshGeneratedTiles(beforeMedia, finalMedia, expectedOutputs, 60)
        .map(({ domIndex: _d, ...rest }) => rest);
      const accountCredits = await this._readAccountCreditsOnPage(page);
      await this._restoreImageModeRadio(page);

      return {
        ok: true,
        mode: 'direct_composer_video',
        completed: stableTicks >= 2 && newMedia.length >= expectedOutputs,
        expectedOutputs,
        creditCost,
        creditCostText,
        liveSettings,
        uploaded,
        attached,
        newMediaCount: newMedia.length,
        newMedia,
        accountCredits,
      };
    });
  }

  async manageAsset({ action = 'favorite', index = 0, match = '', newName = '' } = {}) {
    const cleanAction = String(action || '').trim().toLowerCase();
    if (!['rename', 'favorite', 'trash', 'reuse_prompt'].includes(cleanAction)) {
      return { ok: false, error: 'INVALID_ACTION', message: 'action 必须是 rename / favorite / trash / reuse_prompt 之一。' };
    }
    if (cleanAction === 'rename' && !String(newName || '').trim()) {
      return { ok: false, error: 'MISSING_NEW_NAME', message: 'rename 操作必须提供 new_name。' };
    }

    await this._paceMutatingAction();
    return this._withFlowPage(async (page) => {
      await this._dismissOverlays(page);
      const tiles = await this._readMediaTiles(page, 60);
      if (!tiles.length) {
        return { ok: false, error: 'NO_MEDIA_FOUND', message: '当前 Flow 项目中没有可管理的素材。' };
      }

      const { target, ...failure } = selectMediaTile(tiles, { index, match });
      if (!target) return { ok: false, ...failure };
      const tileGroup = await this._hoverMediaTile(page, target);
      const moreBtn = tileGroup.getByRole('button', { name: /^(更多选项|More options)$/i }).first();
      await moreBtn.click({ timeout: 4_000 });
      await sleepMs(400);

      const menuMap = {
        favorite: ['收藏', '取消收藏', 'Favorite', 'Unfavorite'],
        rename: ['重命名', 'Rename'],
        trash: ['移至回收站', 'Move to trash'],
        reuse_prompt: ['重复使用提示', 'Reuse prompt'],
      };
      const labels = menuMap[cleanAction];
      let clickedLabel = '';
      for (const lbl of labels) {
        const item = page.locator(`[role="menuitem"]:has-text("${lbl}")`).first();
        if (await item.isVisible().catch(() => false)) {
          await item.click({ force: true, timeout: 4_000 });
          clickedLabel = lbl;
          await sleepMs(450);
          break;
        }
      }
      if (!clickedLabel) {
        await this._dismissOverlays(page);
        return { ok: false, error: 'MENU_ITEM_NOT_FOUND', action: cleanAction, title: target.title };
      }

      if (cleanAction === 'rename') {
        const cleanNewName = String(newName).trim();
        const dialogInput = page.locator('[role="dialog"] input:visible, [role="dialog"] textarea:visible, .cdk-overlay-container input:visible, .cdk-overlay-container textarea:visible').first();
        const tileInput = tileGroup.locator('input:visible, textarea:visible').first();
        let targetInput = null;
        if (await dialogInput.isVisible().catch(() => false)) {
          targetInput = dialogInput;
        } else if (await tileInput.isVisible().catch(() => false)) {
          targetInput = tileInput;
        }

        if (targetInput) {
          await targetInput.fill(cleanNewName);
          await sleepMs(200);
          const confirmBtn = page.locator('[role="dialog"] button:has-text("保存"), [role="dialog"] button:has-text("确定"), [role="dialog"] button:has-text("重命名"), [role="dialog"] button:has-text("Save"), [role="dialog"] button:has-text("Rename")').last();
          if (await confirmBtn.isVisible().catch(() => false)) {
            await confirmBtn.click({ force: true, timeout: 4_000 });
          } else {
            await targetInput.press('Enter').catch(() => page.keyboard.press('Enter'));
          }
          await sleepMs(600);
        } else {
          const safeActive = await page.evaluate(() => {
            const el = document.activeElement;
            if (!el) return false;
            const tag = (el.tagName || '').toUpperCase();
            if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
            if (el.closest('header, nav, [role="banner"]')) return false;
            const label = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('placeholder') || '')).toLowerCase();
            if (/project|项目|title|标题/.test(label)) return false;
            return true;
          }).catch(() => false);
          if (!safeActive) {
            await this._dismissOverlays(page);
            return {
              ok: false,
              error: 'RENAME_INPUT_NOT_FOUND',
              title: target.title,
              message: '未检测到素材重命名输入框（已阻止误改左上角项目标题）。',
            };
          }
          await page.keyboard.press('Control+A').catch(() => {});
          await page.keyboard.insertText(cleanNewName);
          await page.keyboard.press('Enter');
          await sleepMs(600);
        }
      } else if (cleanAction === 'trash') {
        // Handle optional confirmation dialog if Flow prompts one.
        const confirmTrash = page.locator('[role="dialog"] button:has-text("移至回收站"), [role="dialog"] button:has-text("删除"), [role="dialog"] button:has-text("Move to trash"), [role="dialog"] button:has-text("Delete")').last();
        if (await confirmTrash.isVisible().catch(() => false)) {
          await confirmTrash.click({ force: true, timeout: 4_000 });
          await sleepMs(500);
        }
      }

      await this._dismissOverlays(page);
      this.lifecycle.recordRun({ action: `manage_${cleanAction}`, title: target.title, newName: cleanAction === 'rename' ? String(newName).trim() : undefined });
      return {
        ok: true,
        action: cleanAction,
        clickedMenu: clickedLabel,
        previousTitle: target.title,
        newName: cleanAction === 'rename' ? String(newName).trim() : undefined,
      };
    });
  }

  async openBuiltInTool({ tool = 'Mask Magic' } = {}) {
    const cleanTool = String(tool || 'Mask Magic').trim();
    return this._withFlowPage(async (page) => {
      await this._dismissOverlays(page);
      const state = this.lifecycle.loadState();
      const baseProject = (page.url().match(/^(https:\/\/flow\.google\.com\/project\/[a-z0-9-]+)/i) || [])[1]
        || (String(state.pinnedProjectUrl || '').match(/^(https:\/\/flow\.google\.com\/project\/[a-z0-9-]+)/i) || [])[1]
        || '';

      if (!baseProject) {
        return { ok: false, error: 'NO_PROJECT_URL', message: '未定位到当前 Google Flow 项目地址。' };
      }

      if (/^(?:project|home|back|返回项目)$/i.test(cleanTool)) {
        await page.goto(baseProject, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await this._waitForFlowReady(page, { requireProject: true, timeoutMs: 12_000 });
        return { ok: true, action: 'back_to_project', url: page.url(), cloudBrowserUrl: this.config.cloudBrowserUrl };
      }

      await page.goto(`${baseProject}/tools`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await sleepMs(1_600);

      // Switch to Templates tab where Mask Magic / Mockup / Shot Explorer / Whisk / Image Editor live.
      const tplTab = page.locator(
        '[role="radio"]:has-text("模板"), [role="radio"]:has-text("Templates"), button:has-text("模板"), button:has-text("Templates"), [role="tab"]:has-text("模板"), [role="tab"]:has-text("Templates")'
      ).first();
      if (await tplTab.isVisible().catch(() => false)) {
        await tplTab.click({ force: true, timeout: 4_000 }).catch(() => {});
        await sleepMs(1_200);
      }

      const escaped = cleanTool.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const card = page.getByText(new RegExp(escaped, 'i')).first();
      if (!(await card.isVisible().catch(() => false))) {
        return {
          ok: false,
          error: 'TOOL_NOT_FOUND',
          tool: cleanTool,
          url: page.url(),
          cloudBrowserUrl: this.config.cloudBrowserUrl,
          message: `在 Flow 工具模板页未找到「${cleanTool}」，可在云端浏览器手动查看当前工具列表。`,
        };
      }

      await card.click({ force: true, timeout: 5_000 });
      await sleepMs(1_800);
      await page.bringToFront().catch(() => {});
      return {
        ok: true,
        tool: cleanTool,
        url: page.url(),
        cloudBrowserUrl: this.config.cloudBrowserUrl,
        message: `已在云端浏览器打开 Google Flow 官方工具「${cleanTool}」（${this.config.cloudBrowserUrl}）。`,
      };
    });
  }

  async _waitForMaskMagicApplet(page, timeoutMs = 25_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (const cf of page.frames()) {
        if (cf === page.mainFrame()) continue;
        const u = cf.url();
        if (!u.includes('usercontent.goog') && !u.startsWith('blob:')) continue;
        const ready = await cf.evaluate(() => {
          const txt = document.body?.innerText || '';
          const hasControls = document.querySelectorAll('button').length >= 4;
          return hasControls && !txt.includes('LOADING SMART SELECTION AI');
        }).catch(() => false);
        if (ready) return cf;
      }
      await sleepMs(600);
    }
    return null;
  }

  async runMaskMagicEdit({
    prompt = '',
    localPath = '',
    match = '',
    index = 0,
    selectionMode = 'smart',
    maskPoints = [],
    brushStrokes = [],
    brushBoxes = [],
    brushSize = 0,
    engine = 'NANO BANANA PRO',
    allowPaidCredits = false,
    dryRunMaskOnly = false,
    destDir = '',
    timeoutMs = this.config.defaultWaitTimeoutMs,
  } = {}) {
    const cleanPrompt = String(prompt || '').trim();
    if (!dryRunMaskOnly && !cleanPrompt) {
      return { ok: false, error: 'EMPTY_PROMPT', message: '执行 Mask Magic 局部重绘时 prompt 不能为空。' };
    }
    const mode = String(selectionMode || 'smart').trim().toLowerCase() === 'brush' ? 'brush' : 'smart';
    const hasMaskInput =
      (Array.isArray(maskPoints) && maskPoints.length > 0) ||
      (Array.isArray(brushStrokes) && brushStrokes.length > 0) ||
      (Array.isArray(brushBoxes) && brushBoxes.length > 0);
    if (!hasMaskInput) {
      return {
        ok: false,
        error: 'MISSING_MASK_COORDINATES',
        message: '请提供归一化坐标 mask_points（SMART 点选，0~1）或 brush_boxes / brush_strokes（BRUSH 涂抹，0~1）。',
      };
    }

    await this._paceMutatingAction(dryRunMaskOnly ? 'action' : 'generation');
    return this._withFlowPage(async (page, { context }) => {
      const startedAt = Date.now();
      await this._dismissOverlays(page);
      const state = this.lifecycle.loadState();
      const baseProject = (page.url().match(/^(https:\/\/flow\.google\.com\/project\/[a-z0-9-]+)/i) || [])[1]
        || (String(state.pinnedProjectUrl || '').match(/^(https:\/\/flow\.google\.com\/project\/[a-z0-9-]+)/i) || [])[1]
        || '';
      if (!baseProject) {
        return { ok: false, error: 'NO_PROJECT_URL', message: '未定位到当前 Google Flow 项目地址。' };
      }

      // 1. If a local host file was supplied, upload it into the project first so OPEN GALLERY finds it deterministically.
      let targetMatch = String(match || '').trim();
      let uploadedTitle = '';
      if (localPath && String(localPath).trim()) {
        const up = await this._uploadOneFileOnPage(page, localPath);
        uploadedTitle = up.uploadedTile?.title || up.baseName;
        targetMatch = uploadedTitle;
      }

      const cdp = await context.newCDPSession(page).catch(() => null);
      if (cdp) {
        await cdp.send('Browser.setDownloadBehavior', {
          behavior: 'allow',
          downloadPath: '/config/Downloads',
          eventsEnabled: true,
        }).catch(() => {});
      }

      try {
        // 2. Open official Mask Magic tool via Templates tab (resilient even if tool UUID ever changes).
        await page.goto(`${baseProject}/tools`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await sleepMs(1_400);
        const tplTab = page.locator(
          '[role="radio"]:has-text("模板"), [role="radio"]:has-text("Templates"), button:has-text("模板"), button:has-text("Templates"), [role="tab"]:has-text("模板"), [role="tab"]:has-text("Templates")'
        ).first();
        if (await tplTab.isVisible().catch(() => false)) {
          await tplTab.click({ force: true, timeout: 4_000 }).catch(() => {});
          await sleepMs(1_100);
        }
        const maskCard = page.getByText(/Mask Magic/i).first();
        if (!(await maskCard.isVisible().catch(() => false))) {
          return { ok: false, error: 'MASK_MAGIC_NOT_FOUND', message: '未在 Flow 工具模板中找到 Mask Magic。' };
        }
        await maskCard.click({ force: true, timeout: 5_000 });

        // 3. Wait for compiled Mask Magic applet + Smart Selection AI initialization
        const applet = await this._waitForMaskMagicApplet(page, 28_000);
        if (!applet) {
          return { ok: false, error: 'MASK_MAGIC_APPLET_TIMEOUT', message: 'Mask Magic 智能分割组件加载超时，请稍后重试。' };
        }

        // 4. Select AI Engine inside Mask Magic via native <select> option selection
        const engineSel = applet.locator('select').first();
        if (await engineSel.isVisible().catch(() => false) && engine) {
          const wantedEngine = String(engine).trim().toUpperCase();
          const matchedVal = await engineSel.evaluate((sel, want) => {
            const opt = [...sel.options].find((o) => o.text.toUpperCase().includes(want) || o.value.toUpperCase().includes(want));
            return opt ? opt.value : '';
          }, wantedEngine).catch(() => '');
          if (matchedVal) {
            await engineSel.selectOption(matchedVal, { timeout: 3_000 }).catch(() => {});
          }
          await sleepMs(250);
        }

        // 5. Load target image via OPEN GALLERY / NEW IMAGE -> native Flow Select Media dialog
        const openGalBtn = applet.locator('button:has-text("OPEN GALLERY"), button:has-text("NEW IMAGE")').first();
        await openGalBtn.click({ force: true, timeout: 5_000 });
        await sleepMs(1_200);

        const dialog = page.locator('[role="dialog"], .cdk-overlay-pane').filter({ has: page.locator('img') }).first();
        await dialog.waitFor({ state: 'visible', timeout: 8_000 });
        const galleryPicked = await page.evaluate(({ needle, idx }) => {
          const dlg = [...document.querySelectorAll('[role="dialog"], .cdk-overlay-pane')]
            .find((el) => el.querySelectorAll('img').length > 0);
          if (!dlg) return { ok: false };
          const items = [...dlg.querySelectorAll('button, [role="option"], [role="listitem"], div')]
            .filter((el) => {
              const img = el.querySelector('img');
              const r = el.getBoundingClientRect();
              return img && r.width > 40 && r.width < 420 && r.height > 40 && r.height < 420 && el.querySelectorAll('img').length === 1;
            });
          if (!items.length) {
            const imgs = [...dlg.querySelectorAll('img')];
            const pickImg = imgs[Math.max(0, Math.min(imgs.length - 1, idx))];
            if (!pickImg) return { ok: false };
            const r = pickImg.getBoundingClientRect();
            return { ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2, label: pickImg.alt || '' };
          }
          let chosen = null;
          if (needle) {
            const low = needle.toLowerCase();
            chosen = items.find((el) => ((el.innerText || el.getAttribute('aria-label') || el.querySelector('img')?.alt || '').toLowerCase().includes(low))) || null;
          }
          if (!chosen) chosen = items[Math.max(0, Math.min(items.length - 1, idx))];
          const r = chosen.getBoundingClientRect();
          return { ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2, label: (chosen.innerText || '').trim().slice(0, 80) };
        }, { needle: targetMatch, idx: Math.max(0, Number(index) || 0) });

        if (!galleryPicked?.ok) {
          await this._dismissOverlays(page);
          return { ok: false, error: 'GALLERY_IMAGE_NOT_FOUND', targetMatch, message: '在 Mask Magic 媒体选择器中未找到目标图片。' };
        }
        await page.mouse.click(galleryPicked.x, galleryPicked.y);

        // Wait until Mask Magic base image canvas (canvas[0]) renders & settles
        const canvasDeadline = Date.now() + 20_000;
        let canvasBox = null;
        while (Date.now() < canvasDeadline) {
          await sleepMs(600);
          const canvasLoc = applet.locator('canvas').first();
          const box = await canvasLoc.boundingBox().catch(() => null);
          const readyText = await applet.evaluate(() => document.body?.innerText || '').catch(() => '');
          if (box && box.width > 80 && box.height > 80 && !readyText.includes('WAITING FOR IMAGE') && !readyText.includes('OPENING GALLERY')) {
            canvasBox = box;
            break;
          }
        }
        if (!canvasBox) {
          return { ok: false, error: 'MASK_MAGIC_CANVAS_NOT_READY', message: '目标图片未能成功载入 Mask Magic 画布。' };
        }
        await sleepMs(600);

        // Always start from a clean mask canvas via native UI click, then restore top scroll so canvas stays centered
        const clrBtn = applet.locator('button:has-text("CLR MASK")').first();
        if (await clrBtn.count().catch(() => 0)) {
          await clrBtn.click({ timeout: 3_000 }).catch(() => {});
          await sleepMs(250);
        }
        await applet.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
        await sleepMs(150);

        // Helper to measure exact painted pixel coverage (%) on any canvas layer:
        // canvas[0] = base image, canvas[1] = committed mask, canvas[2] = SMART hover preview mask
        const readCanvasCoveragePct = (canvasIndex = 1) => applet.evaluate((idx) => {
          const cs = [...document.querySelectorAll('canvas')];
          const targetCanvas = cs[idx];
          if (!targetCanvas || targetCanvas.width < 10 || targetCanvas.height < 10) return 0;
          try {
            const d = targetCanvas.getContext('2d').getImageData(0, 0, targetCanvas.width, targetCanvas.height).data;
            let nz = 0;
            let tot = 0;
            const step = Math.max(1, Math.floor(targetCanvas.width / 128));
            for (let y = 0; y < targetCanvas.height; y += step) {
              for (let x = 0; x < targetCanvas.width; x += step) {
                tot += 1;
                if (d[(y * targetCanvas.width + x) * 4 + 3] > 10) nz += 1;
              }
            }
            return Math.round((nz / Math.max(1, tot)) * 1000) / 10;
          } catch {
            return 0;
          }
        }, canvasIndex).catch(() => 0);

        // 6. Select SMART or BRUSH mode cleanly via native UI click + scroll reset
        const modeBtn = applet.locator(`button:has-text("${mode === 'brush' ? 'BRUSH' : 'SMART'}")`).first();
        if (await modeBtn.count().catch(() => 0)) {
          await modeBtn.click({ timeout: 3_000 }).catch(() => {});
          await sleepMs(350);
        }

        // In BRUSH mode, configure Mask Magic's native brush SIZE slider via Playwright's native range fill
        let appliedBrushSize = null;
        if (mode === 'brush') {
          const desiredSize = Math.max(
            4,
            Math.min(
              100,
              Number(brushSize) || (Array.isArray(brushBoxes) && brushBoxes.length > 0 ? 70 : 36)
            )
          );
          const slider = applet.locator('input[type="range"]').first();
          if (await slider.count().catch(() => 0)) {
            await slider.fill(String(desiredSize), { timeout: 3_000 }).catch(() => {});
            appliedBrushSize = await slider.inputValue().then((v) => Number(v) || desiredSize).catch(() => desiredSize);
          }
          await sleepMs(200);
        }

        // Restore viewport scroll to top before measuring canvasBox so the entire canvas is visible and unobstructed
        await applet.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
        await sleepMs(200);

        // Refresh canvasBox right before painting/clicking
        const freshBox = await applet.locator('canvas').first().boundingBox().catch(() => null);
        if (freshBox && freshBox.width > 80) canvasBox = freshBox;

        const clamp01 = (v) => Math.max(0.02, Math.min(0.98, Number(v) || 0.5));
        const toAbs = (pt) => ({
          x: canvasBox.x + canvasBox.width * clamp01(pt.x),
          y: canvasBox.y + canvasBox.height * clamp01(pt.y),
        });

        let appliedActions = 0;
        if (mode === 'smart') {
          for (const pt of Array.isArray(maskPoints) ? maskPoints.slice(0, 12) : []) {
            const p = toAbs(pt);
            // Mask Magic SMART mode computes SAM segmentation on mousemove hover (canvas[2])
            // and commits that hovered silhouette onto canvas[1] on mouse click!
            await page.mouse.move(p.x, p.y, { steps: 10 });
            const hoverEnd = Date.now() + 3_200;
            while (Date.now() < hoverEnd) {
              await sleepMs(350);
              const hoverPct = await readCanvasCoveragePct(2);
              if (hoverPct > 0) break;
            }
            const prevPct = await readCanvasCoveragePct(1);
            await page.mouse.down();
            await sleepMs(120);
            await page.mouse.up();
            appliedActions += 1;
            const commitEnd = Date.now() + 2_500;
            while (Date.now() < commitEnd) {
              await sleepMs(350);
              const curPct = await readCanvasCoveragePct(1);
              if (curPct !== prevPct) break;
            }
          }
        } else {
          // Sweep each brush_box as ONE continuous serpentine drag (mouse.down once -> smooth dense zig-zag -> mouse.up once)
          // so the floating ENTER COMMAND... popover never pops up mid-box and strokes leave zero polka-dot gaps!
          for (const b of Array.isArray(brushBoxes) ? brushBoxes.slice(0, 6) : []) {
            const x1 = clamp01(b.x1);
            const y1 = clamp01(b.y1);
            const x2 = clamp01(b.x2);
            const y2 = clamp01(b.y2);
            const minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
            const minY = Math.min(y1, y2), maxY = Math.max(y1, y2);
            const rows = Math.max(3, Math.min(14, Math.ceil((maxY - minY) * 20)));
            const start0 = toAbs({ x: minX, y: minY });
            await page.mouse.move(start0.x, start0.y, { steps: 4 });
            await page.mouse.down();
            for (let r = 0; r < rows; r += 1) {
              const frac = rows === 1 ? 0.5 : r / (rows - 1);
              const y = minY + (maxY - minY) * frac;
              const rowStart = toAbs({ x: r % 2 === 0 ? minX : maxX, y });
              const rowEnd = toAbs({ x: r % 2 === 0 ? maxX : minX, y });
              await page.mouse.move(rowStart.x, rowStart.y, { steps: 4 });
              await page.mouse.move(rowEnd.x, rowEnd.y, { steps: 28 });
            }
            await page.mouse.up();
            appliedActions += 1;
            await sleepMs(200);
          }
          for (const stroke of Array.isArray(brushStrokes) ? brushStrokes.slice(0, 8) : []) {
            if (!Array.isArray(stroke) || stroke.length < 2) continue;
            const first = toAbs(stroke[0]);
            await page.mouse.move(first.x, first.y, { steps: 4 });
            await page.mouse.down();
            for (let i = 1; i < stroke.length; i += 1) {
              const next = toAbs(stroke[i]);
              await page.mouse.move(next.x, next.y, { steps: 18 });
            }
            await page.mouse.up();
            appliedActions += 1;
            await sleepMs(160);
          }
        }

        const maskCoveragePct = await readCanvasCoveragePct(1);

        // Composite base image (canvas[0]) + bright magenta-tinted mask (canvas[1]) offscreen so preview is
        // 100% unobstructed by the floating ENTER COMMAND... popover and unmistakable even on white backgrounds!
        const maskPreviewPath = this.lifecycle.buildOutputPath({
          destDir: this.config.tempDir,
          baseName: 'mask-magic-preview',
          ext: '.png',
        });
        const previewB64 = await applet.evaluate(() => {
          const cs = [...document.querySelectorAll('canvas')];
          const base = cs[0];
          const mask = cs[1];
          if (!base || base.width < 10 || base.height < 10) return '';
          try {
            const maxDim = 768;
            const scale = Math.min(1, maxDim / Math.max(base.width, base.height));
            const w = Math.max(1, Math.round(base.width * scale));
            const h = Math.max(1, Math.round(base.height * scale));
            const out = document.createElement('canvas');
            out.width = w;
            out.height = h;
            const g = out.getContext('2d');
            g.drawImage(base, 0, 0, w, h);
            if (mask && mask.width > 0 && mask.height > 0) {
              const tint = document.createElement('canvas');
              tint.width = w;
              tint.height = h;
              const tg = tint.getContext('2d');
              tg.drawImage(mask, 0, 0, w, h);
              tg.globalCompositeOperation = 'source-in';
              tg.fillStyle = 'rgba(255, 0, 128, 0.55)';
              tg.fillRect(0, 0, w, h);
              g.drawImage(tint, 0, 0);
            }
            return out.toDataURL('image/png').split(',')[1] || '';
          } catch {
            return '';
          }
        }).catch(() => '');
        if (previewB64) {
          fs.writeFileSync(maskPreviewPath, Buffer.from(previewB64, 'base64'));
        } else {
          await applet.locator('canvas').first().screenshot({ path: maskPreviewPath }).catch(() => {});
        }

        if (dryRunMaskOnly) {
          return {
            ok: true,
            dryRunMaskOnly: true,
            mode,
            appliedActions,
            appliedBrushSize,
            maskCoveragePct,
            uploadedTitle: uploadedTitle || undefined,
            maskPreviewPath,
            message: maskCoveragePct > 0
              ? `已完成 Mask Magic 蒙版预览（蒙版覆盖率 ${maskCoveragePct}%，未点击 GO 生成）。品红高亮区域即为将被局部重绘的部分，未高亮部分将 100% 锁死不动。`
              : '蒙版预览已生成，但当前蒙版覆盖率为 0%（SMART 模式点击纯色背景可能无法识别为独立前景物体）。建议改用 selection_mode="brush" + brush_boxes 框涂目标背景区域，或将 SMART 点坐标落在实际物体上。',
          };
        }

        if (maskCoveragePct <= 0) {
          return {
            ok: false,
            error: 'EMPTY_MASK_SELECTED',
            mode,
            appliedActions,
            maskCoveragePct: 0,
            maskPreviewPath,
            message: '当前蒙版覆盖率为 0%（已自动拦截，未点击 GO 扣点）。若要修改空白/纯色背景，请改用 selection_mode="brush" 传入 brush_boxes；若使用 SMART 模式，请将 mask_points 落在具体前景元素上。',
          };
        }

        // Hard credit guardrail: Google Flow warns that built-in tools like Mask Magic may consume credits.
        // Pause before clicking GO unless the caller explicitly passes allow_paid_credits=true!
        const creditNotice = await page.evaluate(() => {
          const txt = (document.body?.innerText || '').replace(/\s+/g, ' ');
          const m = txt.match(/此工具可能会消耗点数|this tool may use credits|may consume credits|生成将消耗\s*[\d,]+\s*(?:个\s*)?点数/i);
          return m ? m[0] : '';
        }).catch(() => '');
        if (!allowPaidCredits) {
          return {
            ok: false,
            error: 'PAID_MASK_EDIT_CONFIRMATION_REQUIRED',
            mode,
            engine,
            appliedActions,
            appliedBrushSize,
            maskCoveragePct,
            maskPreviewPath,
            creditNotice: creditNotice || '此工具可能会消耗点数',
            message: `Mask Magic 蒙版已就绪（覆盖率 ${maskCoveragePct}%，预览图：${maskPreviewPath}），但官方页脚提示「${creditNotice || '此工具可能会消耗点数'}」。已按合规护栏暂停点击 GO；请先查看蒙版预览并向用户确认消耗，确认后再传 allow_paid_credits=true 执行。`,
          };
        }

        // 7. Fill ENTER COMMAND... prompt and click GO
        const cmdInput = applet.locator('input[placeholder*="ENTER COMMAND" i], input[type="text"], textarea').first();
        await cmdInput.waitFor({ state: 'visible', timeout: 8_000 });
        await cmdInput.fill(cleanPrompt);
        await sleepMs(250);

        const undoBtn = applet.locator('button:has-text("UNDO")').first();
        const undoDisabledBefore = await undoBtn.isDisabled().catch(() => true);
        const goBtn = applet.locator('button:has-text("GO")').first();
        await goBtn.click({ force: true, timeout: 5_000 });

        this.lifecycle.recordRun({
          action: 'mask_magic_edit',
          mode,
          engine,
          appliedActions,
          maskCoveragePct,
          promptPreview: cleanPrompt.slice(0, 140),
        });

        // 8. Calmly wait until Mask Magic completes generation (UNDO enabled or status settles back to READY/DONE)
        const maxWait = Math.max(20_000, Math.min(240_000, Number(timeoutMs) || this.config.defaultWaitTimeoutMs));
        const genDeadline = Date.now() + maxWait;
        let sawBusy = false;
        let completed = false;
        while (Date.now() < genDeadline) {
          await sleepMs(2_000);
          const gate = await this._detectHumanTakeover(page);
          if (gate.needed) {
            return {
              ok: false,
              needsHumanTakeover: true,
              reason: gate.reason,
              cloudBrowserUrl: this.config.cloudBrowserUrl,
              message: gate.message,
            };
          }
          const st = await applet.evaluate(() => {
            const txt = (document.body?.innerText || '').toUpperCase();
            const undo = [...document.querySelectorAll('button')].find((b) => (b.innerText || '').trim().toUpperCase() === 'UNDO');
            const go = [...document.querySelectorAll('button')].find((b) => (b.innerText || '').trim().toUpperCase() === 'GO');
            return {
              busy: /GENERAT|PROCESS|THINK|RENDER|WORKING|RUNNING|EDITING|WAIT/.test(txt) || Boolean(go?.disabled),
              undoEnabled: Boolean(undo && !undo.disabled),
              hasError: /ERROR|FAILED/.test(txt),
            };
          }).catch(() => ({ busy: false, undoEnabled: false, hasError: false }));

          if (st.busy) sawBusy = true;
          if (st.hasError && !st.busy) {
            return { ok: false, error: 'MASK_MAGIC_GENERATION_ERROR', maskPreviewPath, message: 'Mask Magic 局部重绘返回错误，请调整提示词或蒙版重试。' };
          }
          if ((sawBusy && !st.busy) || (undoDisabledBefore && st.undoEnabled && !st.busy)) {
            completed = true;
            await sleepMs(1_000);
            break;
          }
        }

        // 9. Click EXPORT to download the edited image cleanly into outputs/
        const exportBtn = applet.locator('button:has-text("EXPORT")').first();
        let savedPath = '';
        let exportMethod = '';
        if (await exportBtn.isVisible().catch(() => false)) {
          const download = watchDownload(page, this.config.browserDownloadsDir);
          try {
            await exportBtn.click({ force: true, timeout: 5_000 });
            const dlDeadline = Date.now() + 14_000;
            while (Date.now() < dlDeadline) {
              await sleepMs(500);
              const item = download.ready();
              if (!item) continue;
              const adopted = this.lifecycle.adoptDownloadedFile(item.path, {
                destDir,
                baseName: `mask-magic-${targetMatch || 'edit'}`,
                removeSource: item.removeSource,
                expectedIdentity: item.expectedIdentity,
              });
              savedPath = adopted.path;
              exportMethod = 'mask_magic_export_download';
              break;
            }
          } finally {
            download.stop();
          }
        }

        // Fallback: extract full-resolution base canvas[0] PNG if EXPORT saved internally without browser file download
        if (!savedPath) {
          const dataUrl = await applet.evaluate(() => {
            const base = document.querySelectorAll('canvas')[0];
            if (base && base.width >= 100 && base.height >= 100) {
              try { return base.toDataURL('image/png'); } catch { /* tainted */ }
            }
            return '';
          }).catch(() => '');
          if (dataUrl && dataUrl.startsWith('data:image/')) {
            const b64 = dataUrl.split(',')[1];
            const outPath = this.lifecycle.buildOutputPath({ destDir, baseName: `mask-magic-${targetMatch || 'edit'}`, ext: '.png' });
            fs.writeFileSync(outPath, Buffer.from(b64, 'base64'));
            savedPath = outPath;
            exportMethod = 'mask_magic_canvas_capture';
          }
        }

        const stat = savedPath && fs.existsSync(savedPath) ? fs.statSync(savedPath) : null;
        return {
          ok: Boolean(savedPath),
          completed,
          elapsedMs: Date.now() - startedAt,
          mode,
          engine,
          appliedActions,
          appliedBrushSize,
          maskCoveragePct,
          exportMethod,
          path: savedPath || null,
          ...(savedPath ? buildFlowOutputUrls(savedPath, this.config.outputsDir) : {}),
          bytes: stat ? stat.size : 0,
          maskPreviewPath,
        };
      } finally {
        if (cdp) await cdp.detach().catch(() => {});
        // Always navigate cleanly back to the pinned Flow project so Chrome never stays stranded on /tool/.
        await page.goto(baseProject, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
        await sleepMs(900);
        await this._readAccountCreditsOnPage(page).catch(() => {});
      }
    });
  }

  async auditUi() {
    return this._withFlowPage(async (page) => {
      await this._dismissOverlays(page);
      const originalUrl = page.url();
      const accountCredits = await this._readAccountCreditsOnPage(page);

      // Do not overwrite the direct command defaults with the independent agent defaults.
      const trigger = page.locator('button[aria-label="设置触发器"], button[aria-label*="Settings trigger" i]').first();
      const image = await this._imageSettingsOnPage(page, { trigger, hasTrigger: await trigger.isVisible() }, {});
      const imageDefaults = image.imageDefaults || image.observed || null;

      // 2. Inspect download submenu tiers on the newest media item without downloading
      let downloadTiers = [];
      const [first] = await this._readMediaTiles(page, 1);
      let downloadError = '';
      if (first) {
        try {
          const controls = await this._downloadControls(page, first);
          downloadTiers = controls.labels;
        } catch (error) {
          downloadError = error.message.split('\n')[0];
        } finally {
          await this._dismissOverlays(page);
        }
      }

      // 3. Read sidebar nav items & check latest changelogs link
      const navItems = await page.evaluate(() => {
        return [...document.querySelectorAll('nav a, nav button')]
          .map((el) => (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .slice(0, 20);
      }).catch(() => []);

      return {
        ok: !image.error && !downloadError,
        auditedAt: new Date().toISOString(),
        readOnlyZeroCredits: true,
        projectUrl: originalUrl,
        changelogsUrl: 'https://flow.google.com/changelogs',
        accountCredits,
        imageDefaults,
        settingsSurface: image.syncedSurfaces?.[0] || '',
        settingsError: image.error || '',
        downloadError,
        downloadTiers: downloadTiers.map((label) => ({ label, paidOrUpscaled: isPaidUpscaleOption(label) })),
        navItems,
      };
    });
  }

  async listOrOpenProjects({ action = 'list', project = '' } = {}) {
    return this._withFlowPage(async (page) => {
      await this._dismissOverlays(page);
      const originalUrl = page.url();

      if (action === 'open' && /^https:\/\/flow\.google\.com\/project\//i.test(project)) {
        await page.goto(project, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await sleepMs(1_500);
        const title = await page.title().catch(() => '');
        this.lifecycle.updatePinnedProject(page.url(), title);
        return { ok: true, action: 'open', url: page.url(), title };
      }

      // Navigate to Flow Home to read project cards.
      const homeBtn = page.locator('button[aria-label="首页"], button[aria-label="Home"]').first();
      if (await homeBtn.isVisible().catch(() => false)) {
        await homeBtn.click();
        await sleepMs(1_200);
      } else if (!/^https:\/\/flow\.google\.com\/?$/i.test(page.url())) {
        await page.goto('https://flow.google.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await sleepMs(1_500);
      }

      const projects = await page.evaluate(() => {
        const links = [...document.querySelectorAll('a[href*="/project/"]')];
        const out = [];
        const seen = new Set();
        for (const a of links) {
          const href = String(a.href || '');
          const idMatch = href.match(/^https:\/\/flow\.google\.com\/project\/([a-z0-9-]+)(?:\/|\?|$)/i);
          if (!idMatch) continue;
          const cleanUrl = `https://flow.google.com/project/${idMatch[1]}`;
          if (seen.has(cleanUrl)) continue;
          seen.add(cleanUrl);
          // The anchor itself often has aria-label "打开项目"/"Open project"; climb to its card to extract the real title.
          let label = (a.innerText || '').replace(/\s+/g, ' ').trim();
          if (!label || /^(?:打开项目|open project)$/i.test(label)) {
            const card = a.closest('[role="listitem"], article, li, mat-card, .project-card') || a.parentElement?.parentElement || a.parentElement;
            const rawLines = ((card?.innerText || '').split(/\r?\n/)).map((l) => l.trim()).filter(Boolean);
            const cleaned = rawLines.filter((l) => !/^(?:more_vert|更多选项|打开项目|open project|edit|delete|share|photo_library|movie|image|videocam|\d+\s*(?:月|日|小时|分钟|天|ago|items?))$/i.test(l));
            label = cleaned[0] || '';
          }
          out.push({ id: idMatch[1], name: label || `Project ${idMatch[1].slice(0, 8)}`, url: cleanUrl });
        }
        return out;
      });
      if (projects.length > 0) {
        this.lifecycle.updateKnownProjects(projects);
      }

      if (action === 'open' && project) {
        const needle = project.trim().toLowerCase();
        const found = projects.find(
          (p) => p.name.toLowerCase().includes(needle) || p.id.toLowerCase() === needle
        );
        if (found) {
          await page.goto(found.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
          await sleepMs(1_500);
          const title = await page.title().catch(() => '');
          this.lifecycle.updatePinnedProject(page.url(), title);
          return { ok: true, action: 'open', project: found, url: page.url(), title };
        }
        // Restore original project tab if not found.
        if (originalUrl.includes('/project/')) {
          await page.goto(originalUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
        }
        return { ok: false, error: 'PROJECT_NOT_FOUND', query: project, availableProjects: projects };
      }

      // Restore user's pinned project tab after listing so we don't leave them on home screen.
      if (originalUrl.includes('/project/')) {
        await page.goto(originalUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
        await sleepMs(800);
      }
      return { ok: true, action: 'list', currentProjectUrl: originalUrl, projects };
    }, { requireProject: false });
  }

  async listMedia({ filter = 'all', limit = 24 } = {}) {
    return this._withFlowPage(async (page) => {
      await this._dismissOverlays(page);
      const filterMap = {
        all: ['所有媒体', 'All media'],
        images: ['图片', 'Images'],
        videos: ['视频', 'Videos'],
        uploads: ['上传的内容', 'Uploads'],
      };
      const labels = filterMap[filter];
      if (labels) {
        for (const label of labels) {
          const btn = page.locator(`nav button:has-text("${label}"), button[aria-label="${label}"]`).first();
          if (await btn.isVisible().catch(() => false)) {
            await btn.click({ force: true, timeout: 3000 }).catch(() => {});
            await sleepMs(400);
            break;
          }
        }
      }

      const items = await this._readMediaTiles(page, Math.max(1, Math.min(60, Number(limit) || 24)));
      const { rawH1, docTitle } = await page.evaluate(() => ({
        rawH1: (document.querySelector('h1')?.textContent || '').trim(),
        docTitle: (document.title || '').trim(),
      })).catch(() => ({ rawH1: '', docTitle: '' }));
      const projectTitle = rawH1 || docTitle.replace(/^Google Flow\s*-\s*/i, '').trim();
      return {
        ok: true,
        projectTitle: projectTitle.trim(),
        url: page.url(),
        filter,
        count: items.length,
        items: items.map(({ domIndex: _d, ...rest }) => rest),
      };
    });
  }

  async _uploadOneFileOnPage(page, localPath) {
    const resolved = path.resolve(String(localPath || '').trim());
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`Local file does not exist: ${resolved}`);
    }
    const baseName = path.basename(resolved);
    const beforeTiles = await this._readMediaTiles(page, 60);
    const beforeKeys = new Set(beforeTiles.map(t => t.mediaId || normalizeFlowMediaKey(t.src)));

    await this._ensureProjectGridView(page);
    await this._dismissOverlays(page);
    const addMediaBtn = await this._findVisibleLocator(page, ADD_MEDIA_BTN_SELECTORS, 10_000);
    if (!addMediaBtn) {
      throw new Error(`Timeout 10000ms exceeded: waiting for add media button (${ADD_MEDIA_BTN_SELECTOR})`);
    }
    await addMediaBtn.click();
    await sleepMs(300);

    const uploadItem = await this._findVisibleLocator(page, UPLOAD_MEDIA_ITEM_SELECTORS, 8_000);
    if (!uploadItem) {
      await this._dismissOverlays(page);
      throw new Error(`Timeout 8000ms exceeded: waiting for upload media button (${UPLOAD_MEDIA_ITEM_SELECTORS.join(', ')})`);
    }

    const [fileChooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 10_000 }),
      uploadItem.click(),
    ]);
    await fileChooser.setFiles(resolved);

    // Wait for uploaded asset to show up in media grid
    const deadline = Date.now() + 30_000;
    let uploadedTile = null;
    while (Date.now() < deadline) {
      await sleepMs(1_200);
      const afterTiles = await this._readMediaTiles(page, 60);
      uploadedTile = afterTiles.find(t => t.title === baseName &&
        !beforeKeys.has(t.mediaId || normalizeFlowMediaKey(t.src)));
      if (uploadedTile) break;
    }
    if (!uploadedTile) {
      await this._dismissOverlays(page);
      throw new Error('UPLOAD_NOT_VERIFIED: ' + baseName);
    }

    await this._dismissOverlays(page);
    this.lifecycle.recordRun({ action: 'upload', localPath: resolved, uploadedTitle: uploadedTile?.title || baseName });
    return { baseName, uploadedTile };
  }

  async _countComposerReferenceChips(page) {
    return page.evaluate(() => {
      const tb = document.querySelector(
        'div[role="textbox"][aria-label*="创作"], div[role="textbox"][aria-label*="create" i], div[role="textbox"][aria-label*="输入"], [role="textbox"][contenteditable="true"]'
      );
      if (!tb) return 0;
      const chipImgSel = 'img.chip-image, [class*="chip"] img, [class*="ingredient"] img, [class*="attachment"] img';
      const slotBtnSel = 'button[aria-label="图片素材"], button[aria-label="视频素材"], button[aria-label*="Image asset" i], button[aria-label*="Video asset" i]';
      let box = tb;
      for (let i = 0; i < 6 && box.parentElement; i += 1) {
        const parent = box.parentElement;
        const tag = (parent.tagName || '').toUpperCase();
        if (tag === 'MAIN' || tag === 'BODY' || tag === 'HTML') break;
        box = parent;
        if (box.querySelector(`${chipImgSel}, ${slotBtnSel}`)) {
          break;
        }
      }
      const imgCount = Array.from(box.querySelectorAll(chipImgSel)).filter((img) => {
        const r = img.getBoundingClientRect();
        return r.width > 8 && r.height > 8 && r.width <= 180 && r.height <= 180;
      }).length;
      const slotBtnCount = Array.from(box.querySelectorAll(slotBtnSel)).filter((btn) => {
        const r = btn.getBoundingClientRect();
        return r.width > 8 && r.height > 8;
      }).length;
      return Math.max(imgCount, slotBtnCount);
    }).catch(() => 0);
  }

  async _waitForComposerChipIncrease(page, beforeCount, timeoutMs = 2_500) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const cur = await this._countComposerReferenceChips(page);
      if (cur > beforeCount) return cur;
      await sleepMs(200);
    }
    return this._countComposerReferenceChips(page);
  }

  async _clearComposerReferenceChips(page) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const count = await this._countComposerReferenceChips(page);
      if (count === 0) return 0;
      const clicked = await page.evaluate(() => {
        const tb = document.querySelector(
          'div[role="textbox"][aria-label*="创作"], div[role="textbox"][aria-label*="create" i], div[role="textbox"][aria-label*="输入"], [role="textbox"][contenteditable="true"]'
        );
        if (!tb) return false;
        const chipImgSel = 'img.chip-image, [class*="chip"] img, [class*="ingredient"] img, [class*="attachment"] img';
        const slotBtnSel = 'button[aria-label="图片素材"], button[aria-label="视频素材"], button[aria-label*="Image asset" i], button[aria-label*="Video asset" i]';
        let box = tb;
        for (let i = 0; i < 6 && box.parentElement; i += 1) {
          const parent = box.parentElement;
          const tag = (parent.tagName || '').toUpperCase();
          if (tag === 'MAIN' || tag === 'BODY' || tag === 'HTML') break;
          box = parent;
          if (box.querySelector(`${chipImgSel}, ${slotBtnSel}`)) {
            break;
          }
        }
        // Clearing the whole prompt also exits /image or /video. Remove just the attachment.
        const chip = box.querySelector('button.chip-container:has(img.chip-image)');
        if (chip) {
          chip.click();
          return true;
        }
        // Prefer explicit composer clear button ("清除提示") or per-chip remove button.
        const clearPromptBtn = box.querySelector('button[aria-label="清除提示"], button[aria-label*="Clear prompt" i]');
        if (clearPromptBtn) {
          clearPromptBtn.click();
          return true;
        }
        const chipImgs = Array.from(box.querySelectorAll(chipImgSel));
        for (const img of chipImgs) {
          const chipRoot = img.closest('[class*="chip"], [class*="ingredient"], [class*="attachment"]') || img.parentElement;
          const btn = chipRoot?.querySelector('button');
          if (btn) {
            btn.click();
            return true;
          }
        }
        const slotBtn = box.querySelector(slotBtnSel);
        if (slotBtn) {
          slotBtn.click();
          return true;
        }
        const fallbackBtn = Array.from(box.querySelectorAll('button')).find((b) =>
          /^(cancel|close)$/i.test((b.innerText || '').trim()) ||
          /移除|删除|清除|remove|clear|delete/i.test(b.getAttribute('aria-label') || '')
        );
        if (fallbackBtn) {
          fallbackBtn.click();
          return true;
        }
        return false;
      }).catch(() => false);
      if (!clicked) break;
      await sleepMs(250);
    }
    return this._countComposerReferenceChips(page);
  }

  async _attachAssetToPromptOnPage(page, assetName, { frameSlot = '' } = {}) {
    const rawNeedle = String(assetName || '').trim();
    const needle = rawNeedle.replace(/…+$/g, '').trim();
    if (!needle) return false;
    const needleLower = needle.toLowerCase();

    await this._dismissOverlays(page);
    if (!frameSlot) {
      const visible = await this._readMediaTiles(page, 60);
      const match = selectMediaTile(visible, { match: needle });
      if (match.error === 'MEDIA_AMBIGUOUS') return false;
      if (match.target?.mediaId === needleLower) return this._attachTile(page, match.target);
    }
    const beforeChips = await this._countComposerReferenceChips(page);

    // Choose the exact picker trigger: Start/End slot buttons in Video Frames mode, or "+" in Image/Ingredients mode.
    let triggerBtn = null;
    if (frameSlot === 'start') {
      const btn = page.locator('button:has-text("开始"), button:has-text("Start")').first();
      if (await btn.isVisible().catch(() => false)) triggerBtn = btn;
    } else if (frameSlot === 'end') {
      const btn = page.locator('button:has-text("结束"), button:has-text("End")').first();
      if (await btn.isVisible().catch(() => false)) triggerBtn = btn;
    } else {
      const addBtn = page.locator('button[aria-label="在提示框中添加素材"], button[aria-label*="Add" i][aria-label*="prompt" i]').first();
      if (await addBtn.isVisible().catch(() => false)) {
        triggerBtn = addBtn;
      } else {
        // Auto-detect Video Frames mode slots if caller didn't pass frameSlot explicitly.
        const startBtn = page.locator('button:has-text("开始"), button:has-text("Start")').first();
        const endBtn = page.locator('button:has-text("结束"), button:has-text("End")').first();
        if (await startBtn.isVisible().catch(() => false)) triggerBtn = startBtn;
        else if (await endBtn.isVisible().catch(() => false)) triggerBtn = endBtn;
      }
    }

    if (triggerBtn) {
      await triggerBtn.click({ force: true });
      await sleepMs(500);

      const findMatchingOption = async () => {
        const options = page.locator('.cdk-overlay-pane [role="listbox"] [role="option"], [role="listbox"] [role="option"]');
        const count = await options.count();
        for (let i = 0; i < count; i += 1) {
          const opt = options.nth(i);
          const text = (await opt.innerText().catch(() => '')).trim().toLowerCase();
          if (text.includes(needleLower)) return opt;
        }
        return null;
      };

      let matchedOpt = await findMatchingOption();
      if (!matchedOpt) {
        const searchInput = page.locator(
          '.cdk-overlay-pane input[placeholder*="搜索"], .cdk-overlay-pane input[aria-label*="搜索"], .cdk-overlay-pane input[placeholder*="Search" i], .cdk-overlay-pane input[aria-label*="Search" i]'
        ).first();
        if (await searchInput.isVisible().catch(() => false)) {
          await searchInput.fill(needle).catch(() => {});
          await sleepMs(500);
          matchedOpt = await findMatchingOption();
        }
      }

      if (matchedOpt) {
        await matchedOpt.click();
        await sleepMs(400);
        // Google Flow's asset picker selects/previews on option click and requires clicking "添加到提示" / "Add to prompt" when present.
        const confirmBtn = page.locator(
          '.cdk-overlay-pane button:has-text("添加到提示"), .cdk-overlay-pane button:has-text("Add to prompt")'
        ).last();
        if (await confirmBtn.isVisible().catch(() => false)) {
          await confirmBtn.click({ timeout: 4_000 });
          await sleepMs(450);
        }
        await this._dismissOverlays(page);
        const afterChips = await this._waitForComposerChipIncrease(page, beforeChips);
        if (afterChips > beforeChips) return true;
      } else {
        await this._dismissOverlays(page);
      }
    }

    const tiles = await this._readMediaTiles(page, 60);
    const { target } = selectMediaTile(tiles, { match: needle });
    return target ? this._attachTile(page, target) : false;
  }

  async _attachTile(page, target) {
    const beforeChips = await this._countComposerReferenceChips(page);
    try {
      const g = await this._hoverMediaTile(page, target);
      await g.getByRole('button', { name: /^(更多选项|More options)$/i }).first().click({ timeout: 3000 });
      const item = page.locator('[role="menuitem"]:visible').filter({ hasText: /添加到提示|Add to prompt/i }).first();
      await item.click({ timeout: 3000 });
      return (await this._waitForComposerChipIncrease(page, beforeChips)) > beforeChips;
    } catch {
      return false;
    } finally {
      await this._dismissOverlays(page);
    }
  }

  async uploadMedia({ localPath, attachToPrompt = false } = {}) {
    await this._paceMutatingAction();
    return this._withFlowPage(async (page) => {
      const before = await this._countComposerReferenceChips(page);
      const { baseName, uploadedTile } = await this._uploadOneFileOnPage(page, localPath);
      let attached = (await this._countComposerReferenceChips(page)) > before;
      if (attachToPrompt && !attached) {
        attached = uploadedTile.mediaId ? await this._attachTile(page, uploadedTile)
          : await this._attachAssetToPromptOnPage(page, uploadedTile.title);
      }
      return {
        ok: true,
        fileName: baseName,
        uploadedTile: { index: uploadedTile.index, mediaId: uploadedTile.mediaId, version: uploadedTile.version,
          title: uploadedTile.title, type: uploadedTile.type },
        attachedToPrompt: attached,
      };
    });
  }

  async getConversation({ limit = 20 } = {}) {
    return this._withFlowPage(async (page) => {
      await this._dismissOverlays(page);
      const transcript = await this._readAgentTranscript(page, Math.max(1, Math.min(60, Number(limit) || 20)));
      return {
        ok: true,
        url: page.url(),
        ...transcript,
      };
    });
  }

  async sendAgentPrompt({
    prompt,
    uploadLocalPaths = [],
    attachAssetNames = [],
    waitForCompletion = true,
    timeoutMs = this.config.defaultWaitTimeoutMs,
  } = {}) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      return { ok: false, error: 'EMPTY_PROMPT', message: 'prompt 不能为空。' };
    }

    await this._paceMutatingAction('generation');
    return this._withFlowPage(async (page) => {
      const startedAt = Date.now();
      await this._dismissOverlays(page);
      await this._exitDirectCommand(page);
      const textbox = await this._ensureAgentPanelOpen(page);
      if (!(await textbox.isVisible().catch(() => false))) {
        return {
          ok: false,
          error: 'AGENT_PANEL_NOT_FOUND',
          cloudBrowserUrl: this.config.cloudBrowserUrl,
          message: '未找到 Google Flow 右侧智能体输入框，请在云端浏览器确认当前处于项目页。',
        };
      }

      // 1. Optional upload + attach local reference files
      const uploaded = [];
      const toAttach = [...(Array.isArray(attachAssetNames) ? attachAssetNames : [])];
      for (const p of Array.isArray(uploadLocalPaths) ? uploadLocalPaths : []) {
        const res = await this._uploadOneFileOnPage(page, p);
        uploaded.push(res.uploadedTile?.title || res.baseName);
        toAttach.push(res.uploadedTile?.title || res.baseName);
      }

      const attached = [];
      const failedAttach = [];
      for (const name of toAttach) {
        const ok = await this._attachAssetToPromptOnPage(page, name);
        if (ok) attached.push(name);
        else failedAttach.push(name);
      }
      if (failedAttach.length > 0) {
        await this._dismissOverlays(page);
        return {
          ok: false,
          error: 'REFERENCE_ATTACH_FAILED',
          requested: toAttach,
          attached,
          failed: failedAttach,
          message: `参考图挂载失败（已中止发送，禁止静默降级为纯文本）：${failedAttach.join(', ')}`,
        };
      }

      // 2. Capture baseline before sending
      const beforeMedia = await this._readMediaTiles(page, 60);
      const beforeTranscript = await this._readAgentTranscript(page, 40);

      // 3. Focus textbox, insert prompt cleanly, and click "开始生成"
      await textbox.click();
      await sleepMs(150);
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await page.keyboard.insertText(cleanPrompt);
      await sleepMs(350);

      const sendBtn = page.locator(
        'button[aria-label="开始生成"], button[aria-label*="生成"], button[aria-label*="Send" i], button[aria-label*="Generate" i]'
      ).last();
      await sendBtn.waitFor({ state: 'visible', timeout: 8_000 });
      const isDisabled = await sendBtn.isDisabled().catch(() => false);
      if (isDisabled) {
        await page.keyboard.press('Enter');
      } else {
        await sendBtn.click();
      }

      this.lifecycle.recordRun({
        action: 'agent_send',
        promptPreview: cleanPrompt.slice(0, 140),
        uploadedCount: uploaded.length,
        attachedCount: attached.length,
      });

      if (!waitForCompletion) {
        return {
          ok: true,
          dispatched: true,
          uploaded,
          attached,
          baselineMediaCount: beforeMedia.length,
          message: '指令已发送至 Google Flow 官方智能体（未等待完成，可用 flow_agent_history / flow_list_media 查询进度）。',
        };
      }

      // 4. Calmly poll until generation settles or timeout
      const maxWait = Math.max(15_000, Math.min(300_000, Number(timeoutMs) || this.config.defaultWaitTimeoutMs));
      const deadline = Date.now() + maxWait;
      let sawActivity = false;
      let stableTicks = 0;
      let lastDigest = '';
      let finalTranscript = beforeTranscript;
      let finalMedia = beforeMedia;

      while (Date.now() < deadline) {
        await sleepMs(2_500);
        const gate = await this._detectHumanTakeover(page);
        if (gate.needed) {
          return {
            ok: false,
            needsHumanTakeover: true,
            reason: gate.reason,
            cloudBrowserUrl: this.config.cloudBrowserUrl,
            message: gate.message,
          };
        }

        finalTranscript = await this._readAgentTranscript(page, 40);
        finalMedia = await this._readMediaTiles(page, 60);
        const newMediaCount = detectFreshGeneratedTiles(beforeMedia, finalMedia).length;
        const transcriptChanged =
          finalTranscript.rawCharCount !== beforeTranscript.rawCharCount ||
          finalTranscript.messages.length !== beforeTranscript.messages.length;

        if (finalTranscript.generating || newMediaCount > 0 || transcriptChanged) {
          sawActivity = true;
        }

        const digest = `${finalTranscript.generating}|${finalTranscript.rawCharCount}|${finalMedia.length}|${newMediaCount}`;
        if (sawActivity && !finalTranscript.generating && digest === lastDigest) {
          stableTicks += 1;
          if (stableTicks >= 2) break; // Stable for ~5 seconds after generation ended
        } else {
          stableTicks = 0;
        }
        lastDigest = digest;
      }

      const newMedia = detectFreshGeneratedTiles(beforeMedia, finalMedia)
        .map(({ domIndex: _d, ...rest }) => rest);
      const beforeSet = new Set(beforeTranscript.messages);
      const newMessages = finalTranscript.messages.filter((m) => !beforeSet.has(m) && m !== cleanPrompt);
      const accountCredits = await this._readAccountCreditsOnPage(page);

      return {
        ok: true,
        completed: !finalTranscript.generating,
        elapsedMs: Date.now() - startedAt,
        uploaded,
        attached,
        sessionTitle: finalTranscript.sessionTitle,
        agentMessages: newMessages.length ? newMessages : finalTranscript.messages.slice(-4),
        newMediaCount: newMedia.length,
        newMedia,
        totalMediaCount: finalMedia.length,
        accountCredits,
      };
    });
  }

  async _hoverMediaTile(page, target) {
    const groups = page.locator('[role="group"]');
    const group = target.mediaId && /^[\w-]+$/.test(target.mediaId)
      ? groups.filter({ has: page.locator('img[data-media-id="' + target.mediaId + '"]') }).last()
      : groups.nth(target.domIndex);
    await group.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }), undefined, { timeout: 3_000 });
    await group.hover({ position: { x: 20, y: 40 }, timeout: 3_000 });
    const title = (await group.getAttribute('aria-label') || '').trim();
    if (!target.mediaId && title && title !== target.title) {
      throw new Error('MEDIA_TILE_CHANGED');
    }
    return group;
  }

  // Modern Flow mounts the actions on hover. Prefer the labelled resolution menu,
  // which is also safe to inspect during an audit without starting a download.
  async _downloadControls(page, target) {
    const group = await this._hoverMediaTile(page, target);
    const more = group.getByRole('button', { name: /^(更多选项|More options)$/i }).first();
    const direct = group.getByRole('button', { name: /^(下载|Download)$/i }).first();
    const visible = async (loc, timeout = 1800) =>
      loc.waitFor({ state: 'visible', timeout }).then(() => true, () => false);
    if (await visible(more)) {
      await more.click({ timeout: 3_000 });
      const entry = page.locator('[role="menuitem"]:visible').filter({ hasText: /下载|download/i }).first();
      if (await visible(entry)) {
        await entry.hover({ timeout: 3_000 });
        const tiers = page.locator('[role="menuitem"]:visible').filter({
          hasText: /原始|original|[1248]k\b|1080p|720p|270p|重塑|upscal/i,
        });
        if (await visible(tiers.first())) {
          const labels = (await tiers.allInnerTexts()).map(t => t.replace(/\s+/g, ' ').trim());
          return { tiers, labels };
        }
        if (!await entry.getAttribute('aria-haspopup')) return { direct: entry, labels: [] };
      }
      await this._dismissOverlays(page);
      await this._hoverMediaTile(page, target);
    }
    if (await visible(direct)) return { direct, labels: [] };
    throw new Error('DOWNLOAD_CONTROLS_NOT_FOUND');
  }

  async downloadMedia({ index = 0, mediaId = '', match = '', resolution = 'original', allowPaidUpscale = false, destDir = '' } = {}) {
    return this._withFlowPage(async (page, { context }) => {
      await this._dismissOverlays(page);
      const tiles = await this._readMediaTiles(page, 60);
      if (!tiles.length) return { ok: false, error: 'NO_MEDIA_FOUND' };
      const { target, ...failure } = selectMediaTile(tiles, { mediaId, match, index });
      if (!target) return { ok: false, ...failure };

      let savedPath = '';
      let method = 'ui_download';
      let stage = 'tile_controls';
      let cdp, download, optionText;
      const details = { mediaId: target.mediaId, version: target.version, title: target.title, requestedResolution: resolution };
      try {
        const { direct, tiers, labels } = await this._downloadControls(page, target);
        let button = direct;
        stage = 'resolution';
        if (tiers) {
          const choice = chooseDownloadTier(labels, resolution, allowPaidUpscale);
          if (choice.error) return { ok: false, ...details, stage, ...choice, availableOptions: labels };
          button = tiers.nth(choice.index);
          optionText = choice.label;
          if ((await button.innerText()).replace(/\s+/g, ' ').trim() !== optionText) {
            return { ok: false, ...details, stage, error: 'DOWNLOAD_OPTIONS_CHANGED' };
          }
        } else if (resolution !== 'original') {
          return { ok: false, ...details, stage, error: 'DOWNLOAD_RESOLUTION_UNAVAILABLE' };
        }

        stage = 'download_directory';
        cdp = await context.newCDPSession(page);
        await cdp.send('Browser.setDownloadBehavior', {
          behavior: 'allow', downloadPath: '/config/Downloads', eventsEnabled: true,
        });
        download = watchDownload(page, this.config.browserDownloadsDir);
        stage = 'download_click';
        await button.click({ timeout: 4000 });
        stage = 'download_event';
        const deadline = Date.now() + 25_000;
        while (Date.now() < deadline) {
          await sleepMs(350);
          const item = download.ready();
          if (!item) continue;
          stage = 'validate_file';
          const dims = target.type === 'image' ? readImageDimensions(item.path) : null;
          if (target.type === 'image' && (!dims?.width || !dims?.height)) {
            return { ok: false, ...details, stage, error: 'INVALID_IMAGE_DOWNLOAD' };
          }
          stage = 'adopt_file';
          const adopted = this.lifecycle.adoptDownloadedFile(item.path, {
            destDir,
            baseName: path.parse(target.title).name,
            removeSource: item.removeSource,
            expectedIdentity: item.expectedIdentity,
          });
          savedPath = adopted.path;
          method = 'ui_download_adopted';
          break;
        }
      } catch (err) {
        return { ok: false, ...details, error: 'DOWNLOAD_FAILED', stage,
          reason: String(err.message || err).split('\n')[0].slice(0, 180) };
      } finally {
        download?.stop();
        if (cdp) await cdp.detach().catch(() => {});
        await this._dismissOverlays(page);
      }

      // Optional fallback (disabled by default for strict official-UI-only compliance; enable via FLOW_ALLOW_FETCH_FALLBACK=true)
      if (!savedPath && this.config.allowFetchFallback && resolution === 'original' &&
          !target.mediaId && !/=(?:s|w)\d+/i.test(target.src) && target.src && /^https?:\/\//i.test(target.src)) {
        const fetched = await page.evaluate(async (assetUrl) => {
          const resp = await fetch(assetUrl, { credentials: 'include' });
          if (!resp.ok) return { ok: false, status: resp.status };
          const ct = resp.headers.get('content-type') || '';
          const ab = await resp.arrayBuffer();
          const bytes = new Uint8Array(ab);
          let binary = '';
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
          }
          return { ok: true, contentType: ct, b64: btoa(binary) };
        }, target.src);

        if (fetched?.ok && fetched.b64) {
          const buf = Buffer.from(fetched.b64, 'base64');
          if (!looksLikeHtml(buf)) {
            const ext = sniffMediaExt(buf, extFromContentType(fetched.contentType, target.type === 'video' ? '.mp4' : '.png'));
            const outPath = this.lifecycle.buildOutputPath({ destDir, baseName: target.title, ext });
            fs.writeFileSync(outPath, buf);
            savedPath = outPath;
            method = 'authenticated_asset_fetch';
          }
        }
      }

      if (!savedPath) {
        return {
          ok: false,
          error: 'DOWNLOAD_FAILED',
          ...details, stage, optionText,
          message: '未能捕获下载文件，请检查云端浏览器中该素材是否仍在渲染中。',
        };
      }

      const stat = fs.statSync(savedPath);
      this.lifecycle.recordRun({
        action: 'download',
        ...details, optionText,
        method,
        path: savedPath,
        bytes: stat.size,
      });

      const realDims = readImageDimensions(savedPath);
      return {
        ok: true,
        method,
        ...details, optionText,
        type: target.type,
        path: savedPath,
        ...buildFlowOutputUrls(savedPath, this.config.outputsDir),
        bytes: stat.size,
        width: realDims?.width ?? target.width,
        height: realDims?.height ?? target.height,
        format: realDims?.format ?? null,
        dimensionsSource: realDims ? 'file_header' : 'tile_fallback',
      };
    });
  }

  async openPinnedProject() {
    const live = await this._withFlowPage(async (page) => {
      await page.bringToFront().catch(() => {});
      const title = await page.title().catch(() => '');
      return {
        ok: true,
        url: page.url(),
        title,
        cloudBrowserUrl: this.config.cloudBrowserUrl,
      };
    }, { allowNavigateIfMissing: true, requireProject: true });
    return live;
  }

  async sleep() {
    const res = await this._callCloudBrowserAdmin('POST', '/internal/sleep', 25_000);
    if (!res) {
      return {
        ok: false,
        error: 'CLOUD_BROWSER_SLEEP_UNAVAILABLE',
        message: '未能调用云端浏览器休眠接口（可能已处于休眠状态或缺少管理令牌）。',
      };
    }
    return { ok: true, cloudBrowser: res, message: '云端浏览器已进入 0 MB 休眠状态，下次调用 Flow 工具会自动唤醒。' };
  }
}
