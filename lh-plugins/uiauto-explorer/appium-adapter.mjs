import crypto from 'node:crypto';

export const APPIUM_ADAPTER_VERSION = 1;

const SAFE_CAPABILITIES = new Set([
  'platformName',
  'appium:automationName',
  'appium:deviceName',
  'appium:platformVersion',
  'appium:udid',
  'appium:app',
  'appium:appPackage',
  'appium:appActivity',
  'appium:bundleId',
  'appium:noReset',
  'appium:fullReset',
  'appium:autoGrantPermissions',
  'appium:newCommandTimeout',
]);
const SAFE_ACTIONS = new Set([
  'tap',
  'input',
  'clear',
  'back',
  'swipe',
  'launchApp',
  'terminateApp',
  'snapshot',
  'screenshot',
]);
const STRATEGIES = new Map([
  ['accessibility id', 'accessibility id'],
  ['id', 'id'],
  ['xpath', 'xpath'],
  ['class name', 'class name'],
  ['android uiautomator', '-android uiautomator'],
  ['ios predicate', '-ios predicate string'],
  ['ios class chain', '-ios class chain'],
]);
const ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';

function fail(message, code = 'APPIUM_ADAPTER_INVALID', statusCode = 400) {
  throw Object.assign(new Error(message), { code, statusCode });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function loopbackUrl(raw) {
  let url;
  try {
    url = new URL(clean(raw, 2000));
  } catch {
    fail('Appium serverUrl 不合法', 'APPIUM_SERVER_URL_INVALID');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    fail('Appium serverUrl 只支持不含账号密码的 HTTP / HTTPS', 'APPIUM_SERVER_URL_INVALID');
  }
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)) {
    fail('个人本机边界只允许连接回环地址上的 Appium Server', 'APPIUM_LOCAL_SERVER_REQUIRED');
  }
  return url.toString().replace(/\/+$/, '');
}

function timeoutSignal(ms = 10_000, parent) {
  const timeout = AbortSignal.timeout(Math.max(100, Math.min(60_000, Number(ms) || 10_000)));
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

function responseError(body, status) {
  const message = clean(
    body?.value?.message || body?.value?.error || body?.message || `Appium 返回 HTTP ${status}`,
    500,
  );
  return Object.assign(new Error(message), {
    code: clean(body?.value?.error || `APPIUM_HTTP_${status}`, 80),
    statusCode: status >= 400 && status < 500 ? status : 502,
  });
}

async function requestJson({
  serverUrl,
  fetchImpl = fetch,
  method = 'GET',
  path,
  body,
  timeoutMs,
}) {
  const response = await fetchImpl(`${serverUrl}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: timeoutSignal(timeoutMs),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw responseError(payload, response.status);
  return payload || {};
}

export async function probeAppiumAdapter(options = {}) {
  if (!clean(options.serverUrl, 2000)) {
    return {
      available: false,
      status: 'unavailable',
      reason: 'APPIUM_SERVER_URL_REQUIRED',
      missing: ['serverUrl'],
    };
  }
  let serverUrl;
  try {
    serverUrl = loopbackUrl(options.serverUrl);
  } catch (error) {
    return {
      available: false,
      status: 'unavailable',
      reason: clean(error.code || 'APPIUM_SERVER_URL_INVALID', 80),
      missing: ['serverUrl'],
    };
  }
  try {
    const status = await requestJson({
      serverUrl,
      fetchImpl: options.fetchImpl,
      path: '/status',
      timeoutMs: options.timeoutMs || 3000,
    });
    const ready = status?.value?.ready !== false;
    return ready
      ? {
          available: true,
          status: 'available',
          serverUrl,
          build: clean(status?.value?.build?.version, 80),
        }
      : {
          available: false,
          status: 'unavailable',
          reason: 'APPIUM_SERVER_NOT_READY',
          serverUrl,
        };
  } catch (error) {
    return {
      available: false,
      status: 'unavailable',
      reason: clean(error?.code || 'APPIUM_SERVER_UNREACHABLE', 80),
      serverUrl,
    };
  }
}

export function normalizeAppiumCapabilities(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('Appium capabilities 必须是对象');
  }
  const capabilities = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!SAFE_CAPABILITIES.has(name)) {
      fail(`Appium capability 不在受控白名单：${name}`, 'APPIUM_CAPABILITY_BLOCKED');
    }
    if (/(?:password|token|secret|cookie)/i.test(name)) {
      fail(`Appium capability 不允许包含凭据字段：${name}`, 'APPIUM_CAPABILITY_SECRET_BLOCKED');
    }
    if (typeof value === 'string' && /[\r\n]/.test(value)) {
      fail(`Appium capability ${name} 不能包含换行`);
    }
    capabilities[name] =
      typeof value === 'string'
        ? clean(value, /app$|appPackage|bundleId/.test(name) ? 2000 : 300)
        : value;
  }
  if (!capabilities.platformName) fail('Appium capabilities 必须包含 platformName');
  if (!capabilities['appium:automationName']) {
    capabilities['appium:automationName'] =
      String(capabilities.platformName).toLowerCase() === 'ios' ? 'XCUITest' : 'UiAutomator2';
  }
  return capabilities;
}

export function normalizeAppiumLocator(raw = {}) {
  const input =
    typeof raw === 'string'
      ? { strategy: 'accessibility id', value: raw }
      : raw && typeof raw === 'object'
        ? raw
        : {};
  const strategy = STRATEGIES.get(clean(input.strategy || 'accessibility id', 60).toLowerCase());
  const value = clean(input.value, 1000);
  if (!strategy) fail('Appium 定位策略不在白名单', 'APPIUM_LOCATOR_STRATEGY_BLOCKED');
  if (!value) fail('Appium 定位值不能为空', 'APPIUM_LOCATOR_EMPTY');
  return { strategy, value };
}

function normalizeSwipe(raw = {}) {
  const number = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(0, Math.min(10_000, Math.round(parsed))) : fallback;
  };
  return {
    startX: number(raw.startX, 500),
    startY: number(raw.startY, 1500),
    endX: number(raw.endX, 500),
    endY: number(raw.endY, 500),
    durationMs: Math.max(100, Math.min(5000, number(raw.durationMs, 500))),
  };
}

async function elementId(serverUrl, sessionId, locator, fetchImpl, timeoutMs) {
  const payload = await requestJson({
    serverUrl,
    fetchImpl,
    method: 'POST',
    path: `/session/${encodeURIComponent(sessionId)}/element`,
    body: { using: locator.strategy, value: locator.value },
    timeoutMs,
  });
  const value = payload?.value;
  const id =
    typeof value === 'string'
      ? value
      : value?.[ELEMENT_KEY] || value?.ELEMENT || value?.['element-6066-11e4-a52e-4f735466cecf'];
  if (!id) fail('Appium 没有找到目标元素', 'APPIUM_ELEMENT_NOT_FOUND', 404);
  return String(id);
}

export async function createAppiumAdapter(options = {}) {
  const probe = await probeAppiumAdapter(options);
  if (!probe.available) {
    fail(
      probe.reason === 'APPIUM_SERVER_URL_REQUIRED'
        ? 'Appium 尚未配置 serverUrl'
        : `Appium 运行时不可用：${probe.reason}`,
      probe.reason,
      409,
    );
  }
  const capabilities = normalizeAppiumCapabilities(options.capabilities);
  const allowedActions = new Set(
    (Array.isArray(options.allowedActions)
      ? options.allowedActions
      : ['tap', 'input', 'clear', 'back', 'snapshot', 'screenshot']
    )
      .map((item) => clean(item, 40))
      .filter((item) => SAFE_ACTIONS.has(item)),
  );
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs || 10_000;
  const serverUrl = probe.serverUrl;
  const created = await requestJson({
    serverUrl,
    fetchImpl,
    method: 'POST',
    path: '/session',
    body: { capabilities: { alwaysMatch: capabilities, firstMatch: [{}] } },
    timeoutMs: Math.max(timeoutMs, 30_000),
  });
  const sessionId = clean(created?.value?.sessionId || created?.sessionId, 160);
  if (!sessionId) fail('Appium 没有返回 sessionId', 'APPIUM_SESSION_INVALID', 502);
  let closed = false;

  const guardAction = (action) => {
    if (!SAFE_ACTIONS.has(action) || !allowedActions.has(action)) {
      fail(
        `Appium 动作 ${action || '(空)'} 未在 allowedActions 中授权`,
        'APPIUM_ACTION_BLOCKED',
        403,
      );
    }
  };

  return {
    contractVersion: APPIUM_ADAPTER_VERSION,
    platform: 'native-app',
    implementation: 'appium',
    available: true,
    sessionId,
    allowedActions: [...allowedActions],
    async snapshot() {
      guardAction('snapshot');
      const payload = await requestJson({
        serverUrl,
        fetchImpl,
        path: `/session/${encodeURIComponent(sessionId)}/source`,
        timeoutMs,
      });
      const content = String(payload?.value ?? '');
      return {
        kind: 'ui-hierarchy',
        format: 'xml',
        content: content.slice(0, 2_000_000),
        truncated: content.length > 2_000_000,
        length: content.length,
      };
    },
    async screenshot() {
      guardAction('screenshot');
      const payload = await requestJson({
        serverUrl,
        fetchImpl,
        path: `/session/${encodeURIComponent(sessionId)}/screenshot`,
        timeoutMs,
      });
      const base64 = String(payload?.value ?? '');
      if (!base64) fail('Appium 没有返回截图数据', 'APPIUM_SCREENSHOT_EMPTY', 502);
      const bytes = Buffer.from(base64, 'base64');
      return {
        kind: 'screenshot',
        mimeType: 'image/png',
        base64,
        bytes: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      };
    },
    async action(input = {}) {
      const action = clean(input.action, 40);
      guardAction(action);
      if (action === 'back') {
        await requestJson({
          serverUrl,
          fetchImpl,
          method: 'POST',
          path: `/session/${encodeURIComponent(sessionId)}/back`,
          body: {},
          timeoutMs,
        });
        return { action, ok: true };
      }
      if (action === 'launchApp' || action === 'terminateApp') {
        const appId = clean(
          input.appId || capabilities['appium:appPackage'] || capabilities['appium:bundleId'],
          300,
        );
        if (!appId) fail('launchApp / terminateApp 需要 appId', 'APPIUM_APP_ID_REQUIRED');
        await requestJson({
          serverUrl,
          fetchImpl,
          method: 'POST',
          path: `/session/${encodeURIComponent(sessionId)}/execute/sync`,
          body: {
            script: action === 'launchApp' ? 'mobile: activateApp' : 'mobile: terminateApp',
            args: [{ appId }],
          },
          timeoutMs,
        });
        return { action, appId, ok: true };
      }
      if (action === 'swipe') {
        const swipe = normalizeSwipe(input);
        await requestJson({
          serverUrl,
          fetchImpl,
          method: 'POST',
          path: `/session/${encodeURIComponent(sessionId)}/actions`,
          body: {
            actions: [
              {
                type: 'pointer',
                id: 'finger1',
                parameters: { pointerType: 'touch' },
                actions: [
                  { type: 'pointerMove', duration: 0, x: swipe.startX, y: swipe.startY },
                  { type: 'pointerDown', button: 0 },
                  {
                    type: 'pointerMove',
                    duration: swipe.durationMs,
                    x: swipe.endX,
                    y: swipe.endY,
                  },
                  { type: 'pointerUp', button: 0 },
                ],
              },
            ],
          },
          timeoutMs,
        });
        return { action, ok: true };
      }
      const locator = normalizeAppiumLocator(input.locator);
      const id = await elementId(serverUrl, sessionId, locator, fetchImpl, timeoutMs);
      if (action === 'tap') {
        await requestJson({
          serverUrl,
          fetchImpl,
          method: 'POST',
          path: `/session/${encodeURIComponent(sessionId)}/element/${encodeURIComponent(id)}/click`,
          body: {},
          timeoutMs,
        });
      } else if (action === 'clear') {
        await requestJson({
          serverUrl,
          fetchImpl,
          method: 'POST',
          path: `/session/${encodeURIComponent(sessionId)}/element/${encodeURIComponent(id)}/clear`,
          body: {},
          timeoutMs,
        });
      } else if (action === 'input') {
        const value = String(input.text ?? '');
        if (value.length > 10_000) fail('Appium 输入文本超过 10,000 字符上限');
        await requestJson({
          serverUrl,
          fetchImpl,
          method: 'POST',
          path: `/session/${encodeURIComponent(sessionId)}/element/${encodeURIComponent(id)}/value`,
          body: { text: value, value: [...value] },
          timeoutMs,
        });
      }
      return {
        action,
        ok: true,
        locator: { strategy: locator.strategy, value: locator.value },
      };
    },
    async close() {
      if (closed) return { closed: true, alreadyClosed: true };
      closed = true;
      try {
        await requestJson({
          serverUrl,
          fetchImpl,
          method: 'DELETE',
          path: `/session/${encodeURIComponent(sessionId)}`,
          timeoutMs,
        });
        return { closed: true, cleanup: 'ok' };
      } catch (error) {
        return {
          closed: false,
          cleanup: 'failed',
          errorCode: clean(error?.code || 'APPIUM_SESSION_CLEANUP_FAILED', 80),
        };
      }
    },
  };
}

export function emitAppiumScript(actions = [], language = 'python') {
  if (!Array.isArray(actions)) fail('actions 必须是数组');
  if (actions.length > 100) fail('单次最多生成 100 个 Appium 动作');
  const python = language === 'python';
  const javascript = language === 'javascript' || language === 'js';
  if (!python && !javascript) fail('Appium 脚本目标只支持 python 或 javascript');
  const lines = python
    ? [
        'from appium import webdriver',
        'from appium.webdriver.common.appiumby import AppiumBy',
        '',
        'driver = webdriver.Remote("http://127.0.0.1:4723", options={})',
      ]
    : [
        "const { remote } = require('webdriverio');",
        '',
        "const driver = await remote({ hostname: '127.0.0.1', port: 4723, capabilities: {} });",
      ];
  const strategy = (name) => {
    if (python) {
      const map = {
        'accessibility id': 'AppiumBy.ACCESSIBILITY_ID',
        id: 'AppiumBy.ID',
        xpath: 'AppiumBy.XPATH',
        'class name': 'AppiumBy.CLASS_NAME',
        'android uiautomator': 'AppiumBy.ANDROID_UIAUTOMATOR',
        'ios predicate': 'AppiumBy.IOS_PREDICATE',
        'ios class chain': 'AppiumBy.IOS_CLASS_CHAIN',
      };
      return map[name] || 'AppiumBy.ACCESSIBILITY_ID';
    }
    return JSON.stringify(name);
  };
  actions.forEach((item, index) => {
    const action = clean(item?.action, 40);
    if (!SAFE_ACTIONS.has(action) || action === 'snapshot' || action === 'screenshot') return;
    if (action === 'back') {
      lines.push(python ? 'driver.back()' : 'await driver.back();');
      return;
    }
    if (action === 'swipe') {
      const swipe = normalizeSwipe(item);
      lines.push(
        python
          ? `driver.swipe(${swipe.startX}, ${swipe.startY}, ${swipe.endX}, ${swipe.endY}, ${swipe.durationMs})`
          : `await driver.performActions([{ type: 'pointer', id: 'finger1', parameters: { pointerType: 'touch' }, actions: [{ type: 'pointerMove', duration: 0, x: ${swipe.startX}, y: ${swipe.startY} }, { type: 'pointerDown', button: 0 }, { type: 'pointerMove', duration: ${swipe.durationMs}, x: ${swipe.endX}, y: ${swipe.endY} }, { type: 'pointerUp', button: 0 }] }]);`,
      );
      return;
    }
    const locator = normalizeAppiumLocator(item?.locator);
    const target = python
      ? `driver.find_element(${strategy(locator.strategy)}, ${JSON.stringify(locator.value)})`
      : `await driver.$(${JSON.stringify(`${locator.strategy}=${locator.value}`)})`;
    if (action === 'tap') lines.push(python ? `${target}.click()` : `await ${target}.click();`);
    if (action === 'clear')
      lines.push(python ? `${target}.clear()` : `await ${target}.clearValue();`);
    if (action === 'input') {
      const envName = clean(item?.envName, 80) || `LANT_INPUT_${index + 1}`;
      if (item?.sensitive === true || item?.text === undefined) {
        lines.push(
          python
            ? `import os\n${target}.send_keys(os.environ[${JSON.stringify(envName)}])`
            : `${target}.setValue(process.env[${JSON.stringify(envName)}] || '');`,
        );
      } else {
        lines.push(
          python
            ? `${target}.send_keys(${JSON.stringify(String(item.text))})`
            : `${target}.setValue(${JSON.stringify(String(item.text))});`,
        );
      }
    }
  });
  lines.push(python ? 'driver.quit()' : 'await driver.deleteSession();');
  return lines.join('\n');
}
