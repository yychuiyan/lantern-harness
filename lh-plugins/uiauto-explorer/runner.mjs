/**
 * 浏览器探索子进程（由 lh-uiauto.mjs 拉起，一行一个 JSON 命令）。
 *
 * 为什么单开进程：
 * - 浏览器和 Playwright 都从「被挂载的项目」里解析，不污染 harness 自身依赖
 * - 崩溃 / 卡住只影响当前会话，SIGTERM 就能清干净
 *
 * 协议：
 *   启动参数 argv[2] = { projectDir, shotDir, baseURL, headed, storageState, slowMo }
 *   父 → 子：{ id, cmd, args }
 *   子 → 父：{ type: 'ready' } / { type: 'closed' } / { id, ok, result } / { id, ok: false, error }
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';

import {
  takeSnapshot,
  describeElement,
  nextSnapshotGeneration,
  refMatchesSnapshotGeneration,
} from './snapshot.mjs';
import { probeLocators } from './locators.mjs';
import { installNavigationGuard, normalizeAllowedOrigins } from './navigation-guard.mjs';
import { createNetworkSimulationController } from './network-simulation.mjs';
import { requireRuntimeAction } from './actions.mjs';
import {
  normalizeDialogPolicy,
  resolveApprovedUploadFiles,
  safeDownloadFileName,
} from './action-policy.mjs';

const config = (() => {
  try {
    return JSON.parse(process.argv[2] || '{}');
  } catch {
    return {};
  }
})();

const projectDir = path.resolve(config.projectDir || '.');
const shotDir = path.resolve(config.shotDir || path.join(projectDir, '.lantern-shots'));
const storageState = config.storageState ? path.resolve(projectDir, config.storageState) : '';
const slowMo = Number.isFinite(Number(config.slowMo)) ? Number(config.slowMo) : 120;
const strictRefs = config.strictRefs === true;

fs.mkdirSync(shotDir, { recursive: true });

/** 被挂载项目里的 Playwright（优先 playwright，其次 @playwright/test） */
function loadPlaywright() {
  const requireFromProject = createRequire(path.join(projectDir, 'package.json'));
  for (const name of ['playwright', '@playwright/test']) {
    try {
      const mod = requireFromProject(name);
      if (mod && mod.chromium) return { mod, name };
    } catch {
      // 继续试下一个
    }
  }
  return null;
}

let browser = null;
let context = null;
let page = null;
/** 主动关闭（收到 close 命令 / SIGTERM）时不要上报「浏览器被用户关了」 */
let closing = false;
let shotSeq = 0;
let lastAction = '';
let blockedSeq = 0;
let navigationGuard = null;
let networkSimulation = null;
let currentSnapshotGeneration = '';
const pages = new Map();
const pageIds = new WeakMap();
let pageSeq = 0;
let activePageId = '';
const frames = new Map();
const frameIds = new WeakMap();
let frameSeq = 0;
let activeFrame = null;
let nextDialogPolicy = 'dismiss';
let nextDialogText = '';
let dialogSeq = 0;
const dialogLog = [];
const consoleLog = [];
const networkLog = [];
const networkSimulationLog = [];
const navigationBlockedLog = [];

function remember(list, entry, max = 120) {
  list.push(entry);
  if (list.length > max) list.shift();
}

function activatePage(target) {
  const id = pageIds.get(target) || '';
  if (!id || target.isClosed()) return;
  page = target;
  activePageId = id;
  activeFrame = registerFrame(target.mainFrame());
}

function currentPageId() {
  return page ? pageIds.get(page) || activePageId : activePageId;
}

async function pageViews() {
  const items = [];
  for (const [id, item] of pages) {
    if (item.isClosed()) continue;
    items.push({
      id,
      active: id === currentPageId(),
      url: item.url(),
      title: await item.title().catch(() => ''),
      frames: item.frames().length,
    });
  }
  return items;
}

function registerFrame(frame) {
  const existing = frameIds.get(frame);
  if (existing) return existing;
  frameSeq += 1;
  const id = `fr${frameSeq}`;
  frames.set(id, frame);
  frameIds.set(frame, id);
  frame.once('detached', () => {
    if (frames.get(id) === frame) frames.delete(id);
    if (activeFrame === frame) activeFrame = null;
  });
  return id;
}

function frameAlive(frame) {
  try {
    if (!frame || !frame.page || frame.page().isClosed()) return false;
    return frame.page().frames().includes(frame);
  } catch {
    return false;
  }
}

async function refreshFrames(target) {
  for (const [id, frame] of frames) {
    if (!frameAlive(frame)) frames.delete(id);
  }
  for (const frame of target.frames()) {
    const id = registerFrame(frame);
    await frame
      .evaluate((frameId) => {
        window.__lanternFrameId = frameId;
      }, id)
      .catch(() => undefined);
  }
  if (!frameAlive(activeFrame) || activeFrame.page() !== target) {
    activeFrame = target.mainFrame();
    registerFrame(activeFrame);
  }
}

function frameViews() {
  const items = [];
  for (const [id, frame] of frames) {
    if (!frameAlive(frame) || frame.page() !== page) continue;
    items.push({
      id,
      pageId: currentPageId(),
      name: frame.name(),
      url: frame.url(),
      main: frame === page.mainFrame(),
      active: frame === activeFrame,
    });
  }
  return items;
}

function executionFrame(frameRef = '') {
  const requested = String(frameRef || '');
  if (requested) {
    const frame = frames.get(requested);
    if (!frameAlive(frame) || frame.page() !== page) {
      throw new Error(`frameRef ${requested} 不存在或不属于当前页面`);
    }
    activeFrame = frame;
    return frame;
  }
  if (!frameAlive(activeFrame) || activeFrame.page() !== page) {
    activeFrame = page.mainFrame();
    registerFrame(activeFrame);
  }
  return activeFrame;
}

async function registerPage(target) {
  const existing = pageIds.get(target);
  if (existing) return existing;
  pageSeq += 1;
  const id = `pg${pageSeq}`;
  pages.set(id, target);
  pageIds.set(target, id);
  activatePage(target);
  await navigationGuard?.guardPage(target);
  target.setDefaultTimeout(15000);
  await target
    .addInitScript(
      ({ pageId }) => {
        window.__lanternPageId = pageId;
        try {
          const next = Number(window.sessionStorage.getItem('__lantern_doc') || '0') + 1;
          window.sessionStorage.setItem('__lantern_doc', String(next));
          window.__lanternRefPrefix = `${pageId}-d${next}-`;
        } catch {
          window.__lanternRefPrefix = `${pageId}-d${Date.now().toString(36)}-`;
        }
      },
      { pageId: id },
    )
    .catch(() => undefined);
  await target
    .evaluate((pageId) => {
      window.__lanternPageId = pageId;
      window.__lanternRefPrefix = `${pageId}-d0-`;
    }, id)
    .catch(() => undefined);
  target.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      remember(consoleLog, { type: message.type(), text: message.text().slice(0, 500) });
    }
  });
  target.on('pageerror', (error) => {
    remember(consoleLog, { type: 'pageerror', text: String(error).slice(0, 500) });
  });
  target.on('response', (response) => {
    if (response.status() >= 400) {
      remember(networkLog, {
        status: response.status(),
        url: response.url().slice(0, 300),
        method: response.request().method(),
      });
    }
  });
  target.on('requestfailed', (request) => {
    remember(networkLog, {
      status: 0,
      url: request.url().slice(0, 300),
      method: request.method(),
      failure: request.failure()?.errorText ?? 'failed',
    });
  });
  target.on('framenavigated', (frame) => {
    const frameId = registerFrame(frame);
    void frame
      .evaluate((value) => {
        window.__lanternFrameId = value;
      }, frameId)
      .catch(() => undefined);
  });
  target.on('dialog', async (dialog) => {
    const policy = nextDialogPolicy;
    const text = nextDialogText;
    nextDialogPolicy = 'dismiss';
    nextDialogText = '';
    dialogSeq += 1;
    dialogLog.push({
      seq: dialogSeq,
      at: new Date().toISOString(),
      pageId: id,
      type: dialog.type(),
      message: dialog.message(),
      policy,
    });
    try {
      if (policy === 'accept') await dialog.accept(text);
      else await dialog.dismiss();
    } catch {
      // 对话框可能已被页面导航关闭
    }
  });
  target.on('close', () => {
    pages.delete(id);
    if (activePageId === id) {
      const nextPage = [...pages.values()].find((item) => !item.isClosed());
      if (nextPage) activatePage(nextPage);
      else {
        page = null;
        activePageId = '';
      }
    }
  });
  await refreshFrames(target);
  return id;
}

async function settle(ms) {
  const wait = Number.isFinite(Number(ms)) ? Number(ms) : 260;
  if (wait > 0) await page.waitForTimeout(wait);
}

function describeError(err) {
  const message = err instanceof Error ? err.message : String(err);
  return message.split('\n').slice(0, 6).join('\n');
}

function rememberBlockedNavigation(entry) {
  blockedSeq += 1;
  const logged = { ...entry, seq: blockedSeq };
  remember(navigationBlockedLog, logged);
  remember(networkLog, {
    status: 0,
    url: logged.url,
    method: 'GET',
    failure: '跨域导航已拦截',
    blocked: true,
    source: logged.source,
  });
  return logged;
}

function blockedSince(seq) {
  return navigationBlockedLog.filter((entry) => entry.seq > seq);
}

function navigationFailure(error, seq) {
  const blocked = blockedSince(seq);
  if (!blocked.length) return error;
  const targets = [...new Set(blocked.map((entry) => entry.url))].slice(0, 3).join('、');
  return new Error(`跨域导航已拦截：${targets}`);
}

async function resolveRef(ref, frame = activeFrame || page?.mainFrame()) {
  if (
    strictRefs &&
    currentSnapshotGeneration &&
    !refMatchesSnapshotGeneration(ref, currentSnapshotGeneration)
  ) {
    throw new Error(`ref ${ref} 已过期（属于旧快照），请重新获取快照`);
  }
  const handle = await frame.evaluateHandle((key) => {
    const store = window.__lanternRefs;
    return store ? (store.get(key) ?? null) : null;
  }, ref);
  const element = handle.asElement();
  if (!element) {
    await handle.dispose().catch(() => undefined);
    throw new Error(`ref ${ref} 已失效（元素不在页面上），请先重新获取快照`);
  }
  return element;
}

async function snapshotResult(options = {}) {
  const frame = executionFrame(options.frameRef);
  const frameId = registerFrame(frame);
  await frame
    .evaluate((value) => {
      window.__lanternFrameId = value;
    }, frameId)
    .catch(() => undefined);
  const targetRef = String(options.targetRef ?? '');
  if (
    strictRefs &&
    targetRef &&
    currentSnapshotGeneration &&
    !refMatchesSnapshotGeneration(targetRef, currentSnapshotGeneration)
  ) {
    throw new Error(`targetRef ${targetRef} 已过期（属于旧快照），请重新获取快照`);
  }
  const generation = nextSnapshotGeneration(currentSnapshotGeneration);
  const snapshot = await takeSnapshot(frame, {
    maxNodes: options.maxNodes ?? 400,
    maxText: options.maxText ?? 80,
    maxDepth: options.depth ?? 6,
    targetRef,
    includeBoxes: Boolean(options.boxes),
    strictRefs,
    generation,
  });
  currentSnapshotGeneration = generation;
  return {
    url: snapshot.url,
    title: snapshot.title,
    count: snapshot.count,
    truncated: snapshot.truncated,
    snapshot: snapshot.text || '（页面上没有可交互元素）',
    generation,
    strictRefs,
    pageId: currentPageId(),
    frameId,
    frames: frameViews(),
    pages: await pageViews(),
    items: snapshot.items,
  };
}

async function ensurePage() {
  if (!page) throw new Error('浏览器还没打开页面，请先调用 ui_browser_open');
  return page;
}

const handlers = {
  async open(args) {
    const url = String(args.url || '/').trim() || '/';
    const beforeBlocked = blockedSeq;
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    } catch (error) {
      throw navigationFailure(error, beforeBlocked);
    }
    await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => undefined);
    await settle(args.settle ?? 400);
    const blocked = blockedSince(beforeBlocked);
    if (blocked.length) throw navigationFailure(new Error('页面访问被拦截'), beforeBlocked);
    lastAction = `打开 ${url}`;
    return snapshotResult(args);
  },

  async snapshot(args) {
    await ensurePage();
    return snapshotResult(args);
  },

  async action(args) {
    await ensurePage();
    const action = String(args.action || '');
    const ref = String(args.ref || '');
    const note = String(args.note || '');
    const definition = requireRuntimeAction(action);
    const beforeBlocked = blockedSeq;
    const beforeDialogSeq = dialogSeq;
    let label = '';
    const actionFrame = executionFrame(args.frameRef);
    const element = ref ? await resolveRef(ref, actionFrame) : null;
    let targetElement = null;
    const artifacts = [];
    nextDialogPolicy = normalizeDialogPolicy(args.dialogPolicy);
    nextDialogText =
      nextDialogPolicy === 'accept' && typeof args.dialogText === 'string'
        ? args.dialogText.slice(0, 1000)
        : '';
    try {
      if (definition.locatorRequired && !element) {
        throw new Error(`动作 ${action} 需要元素 ref`);
      }
      if (action === 'switchPage') {
        const targetId = String(args.pageId || '');
        const target = pages.get(targetId);
        if (!target || target.isClosed()) throw new Error(`页面句柄不存在：${targetId}`);
        activatePage(target);
        label = `切换到页面 ${targetId}`;
      } else if (action === 'closePage') {
        const targetId = String(args.pageId || currentPageId());
        const target = pages.get(targetId);
        if (!target || target.isClosed()) throw new Error(`页面句柄不存在：${targetId}`);
        if (pages.size <= 1) throw new Error('不能关闭最后一个页面');
        await target.close();
        label = `关闭页面 ${targetId}`;
      } else if (action === 'click') {
        await element.click({ timeout: 15000 });
        label = '点击';
      } else if (action === 'dblclick') {
        await element.dblclick({ timeout: 15000 });
        label = '双击';
      } else if (action === 'rightclick') {
        await element.click({ button: 'right', timeout: 15000 });
        label = '右键点击';
      } else if (action === 'fill') {
        await element.fill(String(args.text ?? ''), { timeout: 15000 });
        label = `填写「${String(args.text ?? '').slice(0, 40)}」`;
      } else if (action === 'select') {
        const values = Array.isArray(args.values)
          ? args.values.map(String).filter(Boolean)
          : String(args.value ?? '')
            ? [String(args.value)]
            : [];
        if (!values.length) throw new Error('select 需要 value 或 values');
        await element.selectOption(values);
        label = `选择「${values.join('、').slice(0, 40)}」`;
      } else if (action === 'hover') {
        await element.hover({ timeout: 15000 });
        label = '悬停';
      } else if (action === 'expect') {
        const state = String(args.state || 'visible') === 'hidden' ? 'hidden' : 'visible';
        const text = String(args.text || '');
        await element.waitForElementState(state, { timeout: 15000 });
        if (text && state === 'visible') {
          await actionFrame.waitForFunction(
            ({ ref, expected }) => {
              const target = window.__lanternRefs?.get(ref);
              return Boolean(target && String(target.textContent || '').includes(expected));
            },
            { ref, expected: text },
            { timeout: 15000 },
          );
        }
        label = text
          ? `断言包含「${text.slice(0, 40)}」`
          : `断言元素${state === 'hidden' ? '隐藏' : '可见'}`;
      } else if (action === 'press') {
        const key = String(args.key || 'Enter');
        if (element) await element.press(key, { timeout: 15000 });
        else await page.keyboard.press(key);
        label = `按键 ${key}`;
      } else if (action === 'check') {
        await element.check({ timeout: 15000 });
        label = '勾选';
      } else if (action === 'uncheck') {
        await element.uncheck({ timeout: 15000 });
        label = '取消勾选';
      } else if (action === 'scroll') {
        await page.mouse.wheel(0, Number(args.value) || 600);
        label = '滚动页面';
      } else if (action === 'back') {
        await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 });
        label = '后退';
      } else if (action === 'reload') {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 });
        label = '刷新页面';
      } else if (action === 'drag') {
        const targetRef = String(args.targetRef || '');
        if (!targetRef) throw new Error('drag 需要 targetRef');
        targetElement = await resolveRef(targetRef, actionFrame);
        await element.dragTo(targetElement, { timeout: 15000 });
        label = `拖拽 ${ref} → ${targetRef}`;
      } else if (action === 'upload') {
        const inputFiles = Array.isArray(args.files) ? args.files.map(String).filter(Boolean) : [];
        const files = resolveApprovedUploadFiles(projectDir, inputFiles);
        await element.setInputFiles(files, { timeout: 15000 });
        label = `上传 ${files
          .map((file) => path.basename(file))
          .join('、')
          .slice(0, 60)}`;
      } else if (action === 'download') {
        const downloads = path.join(path.dirname(shotDir), 'downloads');
        fs.mkdirSync(downloads, { recursive: true });
        const timeout = Math.max(1000, Math.min(60000, Number(args.timeout) || 30000));
        const [download] = await Promise.all([
          page.waitForEvent('download', { timeout }),
          element.click({ timeout: 15000 }),
        ]);
        const raw = String(download.suggestedFilename() || 'download.bin');
        const file = safeDownloadFileName(raw);
        const abs = path.join(downloads, path.basename(file));
        await download.saveAs(abs);
        artifacts.push({
          kind: 'download',
          file: path.basename(abs),
          bytes: fs.statSync(abs).size,
        });
        label = `下载 ${file}`;
      } else {
        throw new Error(`不支持的动作：${action}（需要人工接管，不要重复尝试）`);
      }
    } catch (error) {
      throw navigationFailure(error, beforeBlocked);
    } finally {
      if (element) await element.dispose().catch(() => undefined);
      if (targetElement) await targetElement.dispose().catch(() => undefined);
      nextDialogPolicy = 'dismiss';
      nextDialogText = '';
    }

    await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => undefined);
    await settle(args.settle ?? 300);
    const blocked = blockedSince(beforeBlocked);
    if (blocked.length) throw navigationFailure(new Error('页面操作触发了跨域导航'), beforeBlocked);
    lastAction = note ? `${label}（${note}）` : label;
    if (args.snapshot === false) {
      return {
        action: lastAction,
        url: page.url(),
        title: await page.title(),
        snapshot: '',
        artifacts,
        dialogs: dialogLog.filter((item) => item.seq > beforeDialogSeq),
        pageId: currentPageId(),
        pages: await pageViews(),
      };
    }
    return {
      action: lastAction,
      artifacts,
      dialogs: dialogLog.filter((item) => item.seq > beforeDialogSeq),
      ...(await snapshotResult(args)),
    };
  },

  async probe(args) {
    await ensurePage();
    const frame = executionFrame(args.frameRef);
    const ref = String(args.ref || '');
    if (!ref) throw new Error('缺少 ref');
    if (
      strictRefs &&
      currentSnapshotGeneration &&
      !refMatchesSnapshotGeneration(ref, currentSnapshotGeneration)
    ) {
      throw new Error(`ref ${ref} 已过期（属于旧快照），请重新获取快照`);
    }
    const result = await probeLocators(frame, { describeElement }, ref);
    return {
      ref,
      element: result.element,
      recommended: result.recommended,
      alternatives: result.alternatives || [],
      semantic: result.semantic || null,
      confidence: result.confidence,
      fragile: Boolean(result.fragile),
      warning: result.warning || '',
      candidates: result.candidates.slice(0, 6).map((item) => ({
        locator: item.locator,
        source: item.source,
        count: item.count,
        unique: item.unique,
        same: item.same,
        stability: item.stability,
      })),
    };
  },

  async waitFor(args) {
    await ensurePage();
    const frame = executionFrame(args.frameRef);
    const text = String(args.text || '').trim();
    const timeout = Math.max(1000, Math.min(60000, Number(args.timeout) || 15000));
    if (text) {
      await frame.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout });
      lastAction = `等待出现「${text.slice(0, 40)}」`;
    } else {
      const ms = Math.max(0, Math.min(15000, Number(args.ms) || 500));
      await settle(ms);
      lastAction = `等待 ${ms}ms`;
    }
    return { action: lastAction, ...(await snapshotResult(args)) };
  },

  async screenshot(args) {
    await ensurePage();
    if (args.stabilize === true) {
      await page
        .evaluate(async () => {
          if (document.fonts?.ready) {
            await Promise.race([
              document.fonts.ready,
              new Promise((resolve) => setTimeout(resolve, 1500)),
            ]);
          }
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
        })
        .catch(() => {});
    }
    shotSeq += 1;
    const raw = String(args.label || `step-${shotSeq}`);
    const name = `${String(shotSeq).padStart(2, '0')}-${raw
      .replace(/[^\w.-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)}.png`;
    const abs = path.join(shotDir, name);
    const screenshotOptions = {
      path: abs,
      fullPage: Boolean(args.fullPage),
    };
    if (args.animations === 'allow' || args.animations === 'disabled') {
      screenshotOptions.animations = args.animations;
    }
    if (args.caret === 'initial' || args.caret === 'hide') {
      screenshotOptions.caret = args.caret;
    }
    if (args.scale === 'css' || args.scale === 'device') {
      screenshotOptions.scale = args.scale;
    }
    if (args.clip && typeof args.clip === 'object') {
      const x = Number(args.clip.x);
      const y = Number(args.clip.y);
      const width = Number(args.clip.width);
      const height = Number(args.clip.height);
      if (
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Number.isFinite(width) &&
        Number.isFinite(height) &&
        x >= 0 &&
        y >= 0 &&
        width >= 1 &&
        height >= 1
      ) {
        screenshotOptions.clip = { x, y, width, height };
        screenshotOptions.fullPage = false;
      }
    }
    await page.screenshot(screenshotOptions);
    return {
      file: name,
      bytes: fs.statSync(abs).size,
      url: page.url(),
      title: await page.title(),
      viewport: page.viewportSize(),
    };
  },

  async console() {
    return { messages: consoleLog.slice(-40) };
  },

  async network() {
    return {
      requests: networkLog.slice(-40),
      blockedNavigations: navigationBlockedLog.slice(-40),
      simulations: networkSimulationLog.slice(-40),
      simulationManifest: networkSimulation?.manifest() || null,
    };
  },

  async configureNetwork(args) {
    if (!networkSimulation) throw new Error('网络模拟控制器尚未启动');
    const manifest = await networkSimulation.update(Array.isArray(args.rules) ? args.rules : []);
    return {
      manifest,
      rules: networkSimulation.rules(),
    };
  },

  async state() {
    await ensurePage();
    return { url: page.url(), title: await page.title(), lastAction };
  },

  async close() {
    // 回包后立刻关；不要只靠外层 .then，避免父进程哨兵 id / 并发命令时漏关
    void Promise.resolve().then(() => shutdown());
    return { closed: true };
  },
};

async function start() {
  const loaded = loadPlaywright();
  if (!loaded) {
    throw new Error(
      '没有在被挂载项目里找到 playwright / @playwright/test，请先在该项目安装依赖（npm i -D @playwright/test）',
    );
  }
  const { chromium } = loaded.mod;
  browser = await chromium.launch({ headless: !config.headed, slowMo });
  // 用户手动关掉浏览器窗口（或进程崩了）时，主进程必须知道：
  // 否则这边继续等命令、模型那边一路重试，最后只能看到一串
  // 「Target page, context or browser has been closed」。
  browser.on('disconnected', () => {
    if (closing) return;
    closing = true;
    try {
      process.stdout.write(`${JSON.stringify({ type: 'closed', reason: 'browser-closed' })}\n`);
    } catch {
      // 管道已断就算了
    }
    // 给主进程一点时间读到最后一行，然后退出；不留在后台当僵尸
    setTimeout(() => process.exit(0), 50);
  });
  const allowedOrigins = normalizeAllowedOrigins(config.allowedOrigins);
  const contextOptions = {
    viewport: { width: 1440, height: 900 },
    ...(allowedOrigins.length ? { serviceWorkers: 'block' } : {}),
  };
  if (config.baseURL) contextOptions.baseURL = String(config.baseURL);
  if (storageState && fs.existsSync(storageState)) contextOptions.storageState = storageState;
  context = await browser.newContext(contextOptions);
  if (allowedOrigins.length) {
    navigationGuard = await installNavigationGuard(context, allowedOrigins, {
      onBlocked: rememberBlockedNavigation,
      onError: (error) => {
        remember(consoleLog, {
          type: 'navigation-guard',
          text: describeError(error).slice(0, 500),
        });
      },
    });
  }
  networkSimulation = createNetworkSimulationController(
    context,
    Array.isArray(config.networkRules) ? config.networkRules : [],
    {
      allowedOrigins,
      onDecision: (entry) => remember(networkSimulationLog, entry),
      onError: (error) => {
        remember(consoleLog, {
          type: 'network-simulation',
          text: describeError(error).slice(0, 500),
        });
      },
    },
  );
  await networkSimulation.start();
  page = await context.newPage();
  await registerPage(page);
  context.on('page', (opened) => {
    void registerPage(opened).catch((error) => {
      remember(consoleLog, {
        type: 'page-handle',
        text: `登记新页面失败：${describeError(error).slice(0, 300)}`,
      });
    });
  });

  process.stdout.write(`${JSON.stringify({ type: 'ready', playwright: loaded.name })}\n`);
}

async function shutdown() {
  closing = true;
  await networkSimulation?.dispose().catch(() => undefined);
  await navigationGuard?.dispose().catch(() => undefined);
  try {
    await context?.close();
  } catch {
    // ignore
  }
  try {
    await browser?.close();
  } catch {
    // ignore
  }
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.stdin.on('close', () => void shutdown());

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  const { id, cmd, args } = message || {};
  // 主动关窗优先：父进程可能用哨兵 id（如 -1），不能按 !id 直接丢弃
  if (cmd === 'close') {
    if (id != null && id !== '') {
      try {
        process.stdout.write(`${JSON.stringify({ id, ok: true, result: { closed: true } })}\n`);
      } catch {
        // 管道已断
      }
    }
    void shutdown();
    return;
  }
  if (id == null || id === '') return;
  const handler = handlers[cmd];
  if (!handler) {
    process.stdout.write(
      `${JSON.stringify({ id, ok: false, error: `未知命令：${String(cmd)}` })}\n`,
    );
    return;
  }
  Promise.resolve()
    .then(() => handler(args || {}))
    .then((result) => {
      process.stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`);
    })
    .catch((err) => {
      process.stdout.write(`${JSON.stringify({ id, ok: false, error: describeError(err) })}\n`);
    });
});

start().catch((err) => {
  process.stdout.write(`${JSON.stringify({ type: 'fatal', error: describeError(err) })}\n`);
  setTimeout(() => process.exit(1), 50);
});
