import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MINIPROGRAM_ADAPTER_VERSION = 1;

const SAFE_ACTIONS = new Set([
  'tap',
  'input',
  'clear',
  'scroll',
  'back',
  'navigateTo',
  'redirectTo',
  'reLaunch',
  'switchTab',
  'snapshot',
  'screenshot',
]);
const DEFAULT_ACTIONS = ['tap', 'input', 'clear', 'scroll', 'back', 'snapshot', 'screenshot'];
const COMPONENT_SELECTOR =
  /^[a-z][a-z0-9-]*(?:(?:#[\w-]+)|(?:\.[\w-]+)|(?:\[[a-z0-9-]+(?:=(?:"[^"]{1,100}"|'[^']{1,100}'|[^\]\s]{1,100}))?\])|(?:\s+[a-z][a-z0-9-]*(?:(?:#[\w-]+)|(?:\.[\w-]+)|(?:\[[a-z0-9-]+(?:=(?:"[^"]{1,100}"|'[^']{1,100}'|[^\]\s]{1,100}))?\])*))*)*$/i;

function fail(message, code = 'MINIPROGRAM_ADAPTER_INVALID', statusCode = 400) {
  throw Object.assign(new Error(message), { code, statusCode });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function loopbackWebSocket(raw) {
  let url;
  try {
    url = new URL(clean(raw, 2000));
  } catch {
    fail('wsEndpoint 不合法', 'MINIPROGRAM_WS_ENDPOINT_INVALID');
  }
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password) {
    fail('wsEndpoint 只支持不含账号密码的 WebSocket 地址', 'MINIPROGRAM_WS_ENDPOINT_INVALID');
  }
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)) {
    fail(
      '个人本机边界只允许连接回环地址上的开发者工具自动化端口',
      'MINIPROGRAM_LOCAL_DEVTOOLS_REQUIRED',
    );
  }
  return url.toString();
}

async function loadAutomator(options = {}) {
  if (options.automator) return options.automator;
  try {
    const importer = options.importImpl || ((name) => import(/* @vite-ignore */ name));
    const loaded = await importer('miniprogram-automator');
    return loaded?.default || loaded;
  } catch {
    return null;
  }
}

export async function probeMiniProgramAdapter(options = {}) {
  const automator = await loadAutomator(options);
  if (!automator) {
    return {
      available: false,
      status: 'unavailable',
      reason: 'MINIPROGRAM_AUTOMATOR_PACKAGE_MISSING',
      missing: ['miniprogram-automator'],
    };
  }
  const wsEndpoint = clean(options.wsEndpoint, 2000);
  if (wsEndpoint) {
    try {
      loopbackWebSocket(wsEndpoint);
    } catch (error) {
      return {
        available: false,
        status: 'unavailable',
        reason: clean(error.code, 80),
        missing: ['wsEndpoint'],
      };
    }
    return { available: true, status: 'available', mode: 'connect', wsEndpoint };
  }
  const projectPath = path.resolve(clean(options.projectPath, 2000));
  const cliPath = path.resolve(clean(options.cliPath, 2000));
  const missing = [];
  if (
    !clean(options.projectPath, 2000) ||
    !fs.existsSync(projectPath) ||
    !fs.statSync(projectPath).isDirectory()
  ) {
    missing.push('projectPath');
  }
  if (!clean(options.cliPath, 2000) || !fs.existsSync(cliPath) || !fs.statSync(cliPath).isFile()) {
    missing.push('cliPath');
  }
  if (missing.length) {
    return {
      available: false,
      status: 'unavailable',
      reason: 'MINIPROGRAM_DEVTOOLS_CONFIG_REQUIRED',
      missing,
    };
  }
  return {
    available: true,
    status: 'available',
    mode: 'launch',
    projectPath,
    port: Math.max(1, Math.min(65_535, Math.trunc(Number(options.port) || 9420))),
  };
}

export async function openMiniProgramAdapter(options = {}) {
  const probe = await probeMiniProgramAdapter(options);
  if (!probe.available) {
    fail(`微信小程序开发者工具适配器不可用：${probe.reason}`, probe.reason, 409);
  }
  const automator = await loadAutomator(options);
  const allowedActions = new Set(
    (Array.isArray(options.allowedActions) ? options.allowedActions : DEFAULT_ACTIONS)
      .map((item) => clean(item, 40))
      .filter((item) => SAFE_ACTIONS.has(item)),
  );
  let miniProgram;
  let connection;
  try {
    if (options.miniProgram) {
      miniProgram = options.miniProgram;
      connection = options.connection || null;
    } else if (probe.mode === 'connect') {
      connection = await automator.connect({ wsEndpoint: probe.wsEndpoint });
      miniProgram = connection;
    } else {
      if (options.trustProject !== true) {
        fail(
          '启动开发者工具项目必须显式传入 trustProject=true',
          'MINIPROGRAM_PROJECT_TRUST_REQUIRED',
          409,
        );
      }
      connection = await automator.launch({
        cliPath: path.resolve(options.cliPath),
        projectPath: path.resolve(options.projectPath),
        port: Math.max(1, Math.min(65_535, Math.trunc(Number(options.port) || 9420))),
        trustProject: true,
      });
      miniProgram = connection;
    }
  } catch (error) {
    if (error?.code) throw error;
    fail(
      `连接微信开发者工具失败：${clean(error?.message, 300)}`,
      'MINIPROGRAM_CONNECT_FAILED',
      502,
    );
  }
  let closed = false;

  const guardAction = (action) => {
    if (!SAFE_ACTIONS.has(action) || !allowedActions.has(action)) {
      fail(
        `小程序动作 ${action || '(空)'} 未在 allowedActions 中授权`,
        'MINIPROGRAM_ACTION_BLOCKED',
        403,
      );
    }
  };
  const currentPage = async () => {
    const page = await miniProgram.currentPage?.();
    if (!page) fail('开发者工具没有当前页面', 'MINIPROGRAM_PAGE_UNAVAILABLE', 502);
    return page;
  };
  const read = async (fn) => {
    try {
      const value = await fn();
      return value === undefined || value === null ? '' : value;
    } catch {
      return '';
    }
  };
  const locate = async (selector) => {
    const normalized = clean(selector, 300);
    if (!COMPONENT_SELECTOR.test(normalized)) {
      fail(
        '小程序定位器只支持稳定的组件选择器、ID、class 或 data-* 属性',
        'MINIPROGRAM_LOCATOR_INVALID',
      );
    }
    const page = await currentPage();
    const nodes = await page.$$(normalized);
    if (!Array.isArray(nodes) || nodes.length !== 1) {
      fail(
        `小程序定位器必须唯一命中，当前命中 ${Array.isArray(nodes) ? nodes.length : 0} 个`,
        'MINIPROGRAM_LOCATOR_NOT_UNIQUE',
        409,
      );
    }
    return nodes[0];
  };

  return {
    contractVersion: MINIPROGRAM_ADAPTER_VERSION,
    platform: 'mini-program',
    implementation: 'miniprogram-automator',
    available: true,
    allowedActions: [...allowedActions],
    async snapshot() {
      guardAction('snapshot');
      const page = await currentPage();
      const selectors = ['view', 'text', 'button', 'input', 'scroll-view', 'swiper', 'image'];
      const nodes = [];
      for (const selector of selectors) {
        const found = await page.$$(selector).catch(() => []);
        for (const element of Array.isArray(found) ? found : []) {
          if (nodes.length >= 300) break;
          nodes.push({
            tag: clean(await read(() => element.tagName()), 80),
            id: clean(await read(() => element.attribute('id')), 120),
            className: clean(await read(() => element.attribute('class')), 200),
            dataTestId: clean(
              await read(
                () => element.attribute('data-testid') || element.attribute('data-test-id'),
              ),
              160,
            ),
            text: clean(await read(() => element.text()), 300),
            visible: (await read(() => element.visible?.())) !== false,
          });
        }
      }
      return {
        kind: 'component-tree',
        page: {
          path: clean(await read(() => page.path || page.route), 300),
          query: (await read(() => page.query)) || {},
        },
        nodes,
        truncated: nodes.length >= 300,
      };
    },
    async screenshot() {
      guardAction('screenshot');
      if (typeof miniProgram.screenshot !== 'function') {
        fail('当前开发者工具桥不支持截图', 'MINIPROGRAM_SCREENSHOT_UNAVAILABLE', 501);
      }
      const temp = path.join(
        os.tmpdir(),
        `lantern-miniprogram-${process.pid}-${crypto.randomBytes(5).toString('hex')}.png`,
      );
      try {
        const direct = await miniProgram.screenshot({ path: temp });
        const data = fs.existsSync(temp)
          ? fs.readFileSync(temp)
          : Buffer.isBuffer(direct)
            ? direct
            : typeof direct === 'string'
              ? Buffer.from(direct.replace(/^data:image\/png;base64,/, ''), 'base64')
              : Buffer.alloc(0);
        if (!data.length) fail('开发者工具没有返回截图数据', 'MINIPROGRAM_SCREENSHOT_EMPTY', 502);
        return {
          kind: 'screenshot',
          mimeType: 'image/png',
          base64: data.toString('base64'),
          bytes: data.length,
          sha256: crypto.createHash('sha256').update(data).digest('hex'),
        };
      } finally {
        fs.rmSync(temp, { force: true });
      }
    },
    async action(input = {}) {
      const action = clean(input.action, 40);
      guardAction(action);
      if (['back', 'navigateTo', 'redirectTo', 'reLaunch', 'switchTab'].includes(action)) {
        const url = clean(input.url, 500);
        if (action === 'back') await miniProgram.navigateBack(input.delta || 1);
        else {
          if (!url.startsWith('/') || url.startsWith('//')) {
            fail('小程序导航 URL 必须以 / 开头且不能是协议相对地址', 'MINIPROGRAM_URL_INVALID');
          }
          await miniProgram[action](url);
        }
        return { action, ...(action === 'back' ? {} : { url }), ok: true };
      }
      if (action === 'scroll') {
        const top = Math.max(0, Math.min(1_000_000, Number(input.top) || 0));
        const duration = Math.max(0, Math.min(5000, Number(input.durationMs) || 300));
        await miniProgram.pageScrollTo(top, duration);
        return { action, top, durationMs: duration, ok: true };
      }
      const element = await locate(input.selector);
      if (action === 'tap') await element.tap();
      else if (action === 'input') await element.input(String(input.text ?? ''));
      else if (action === 'clear') await element.input('');
      return {
        action,
        ok: true,
        selector: clean(input.selector, 300),
      };
    },
    async close() {
      if (closed) return { closed: true, alreadyClosed: true };
      closed = true;
      let cleanup = 'ok';
      try {
        await miniProgram?.close?.();
      } catch {
        cleanup = 'failed';
      }
      try {
        if (connection && connection !== miniProgram) await connection.close?.();
      } catch {
        cleanup = 'failed';
      }
      return cleanup === 'ok'
        ? { closed: true, cleanup }
        : { closed: false, cleanup, errorCode: 'MINIPROGRAM_CONNECTION_CLEANUP_FAILED' };
    },
  };
}

export function emitMiniProgramScript(actions = []) {
  if (!Array.isArray(actions)) fail('actions 必须是数组');
  if (actions.length > 100) fail('单次最多生成 100 个小程序动作');
  const lines = [
    "const automator = require('miniprogram-automator');",
    'const miniProgram = await automator.connect({ wsEndpoint: process.env.MINIPROGRAM_WS_ENDPOINT });',
    'const page = await miniProgram.currentPage();',
  ];
  actions.forEach((item, index) => {
    const action = clean(item?.action, 40);
    if (!SAFE_ACTIONS.has(action) || action === 'snapshot' || action === 'screenshot') return;
    if (['back', 'navigateTo', 'redirectTo', 'reLaunch', 'switchTab'].includes(action)) {
      if (action === 'back') lines.push('await miniProgram.navigateBack(1);');
      else {
        const url = clean(item?.url, 500);
        if (!url.startsWith('/') || url.startsWith('//')) fail('小程序导航 URL 不合法');
        lines.push(`await miniProgram.${action}(${JSON.stringify(url)});`);
      }
      return;
    }
    if (action === 'scroll') {
      lines.push(
        `await miniProgram.pageScrollTo(${Math.max(0, Number(item?.top) || 0)}, ${Math.max(0, Number(item?.durationMs) || 300)});`,
      );
      return;
    }
    const selector = clean(item?.selector, 300);
    if (!COMPONENT_SELECTOR.test(selector)) fail('小程序定位器不合法');
    lines.push(`const element${index + 1} = (await page.$$(${JSON.stringify(selector)}))[0];`);
    if (action === 'tap') lines.push(`await element${index + 1}.tap();`);
    if (action === 'input') {
      lineForInput(lines, index, item);
    }
    if (action === 'clear') lines.push(`await element${index + 1}.input('');`);
  });
  lines.push('await miniProgram.close();');
  return lines.join('\n');
}

function lineForInput(lines, index, item) {
  const envName = clean(item?.envName, 80) || `LANT_INPUT_${index + 1}`;
  if (item?.sensitive === true || item?.text === undefined) {
    lines.push(`await element${index + 1}.input(process.env[${JSON.stringify(envName)}] || '');`);
  } else {
    lines.push(`await element${index + 1}.input(${JSON.stringify(String(item.text))});`);
  }
}
