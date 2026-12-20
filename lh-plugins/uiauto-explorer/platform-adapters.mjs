/**
 * 跨平台 UI 自动化适配层契约与真实能力矩阵。
 *
 * 本模块发布能力、依赖、边界和运行时探测结果。Appium 与小程序适配器
 * 只有在显式配置并通过探测后才标记 available；默认保持不可用，避免把
 * Playwright 或外部工具安装包误当成已经就绪的运行时。
 */

import { probeAppiumAdapter } from './appium-adapter.mjs';
import { probeMiniProgramAdapter } from './miniprogram-adapter.mjs';

export const PLATFORM_ADAPTER_CONTRACT_VERSION = 1;

export const PLATFORM_FAMILIES = Object.freeze([
  'browser',
  'mobile-web',
  'native-app',
  'mini-program',
]);

export const PLATFORM_FAMILY_LABELS = Object.freeze({
  browser: '桌面 Web 浏览器',
  'mobile-web': '移动 Web',
  'native-app': '原生 App',
  'mini-program': '小程序',
});

export const PLATFORM_ADAPTER_STATUSES = Object.freeze(['available', 'planned', 'unavailable']);

export const PLATFORM_CAPABILITIES = Object.freeze([
  'observe',
  'snapshot',
  'semantic-locators',
  'semantic-actions',
  'visual-capture',
  'visual-anchor',
  'visual-object',
  'network-control',
  'console-capture',
  'trace',
  'script-generation',
  'matrix',
  'upload-download',
  'native-ui-hierarchy',
  'device-control',
  'video-evidence',
]);

export const PLATFORM_EVIDENCE_KINDS = Object.freeze([
  'dom-snapshot',
  'accessibility-tree',
  'ui-hierarchy',
  'component-tree',
  'screenshot',
  'visual-object',
  'trace',
  'video',
  'network',
  'console',
  'device-log',
]);

export const PLATFORM_SCRIPT_TARGETS = Object.freeze([
  'playwright-typescript',
  'playwright-python',
  'appium-javascript',
  'appium-python',
  'miniprogram-automator-javascript',
]);

const SAFE_ID = /^[a-z0-9][a-z0-9-]{1,79}$/;
const SAFE_TARGET = /^[a-z0-9][a-z0-9-]{1,79}$/;

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function fail(message, code = 'PLATFORM_ADAPTER_MANIFEST_INVALID') {
  throw Object.assign(new Error(message), { statusCode: 400, code });
}

function uniqueList(values, allowed, label) {
  if (!Array.isArray(values) || !values.length) fail(`适配器必须声明 ${label}`);
  const result = [];
  for (const value of values) {
    const item = clean(value, 80);
    if (!allowed.includes(item)) fail(`${label}包含未知值：${item || '空值'}`);
    if (!result.includes(item)) result.push(item);
  }
  if (!result.length) fail(`适配器必须声明 ${label}`);
  return result;
}

function runtimeView(raw) {
  if (!raw || typeof raw !== 'object') fail('适配器缺少 runtime');
  const kind = clean(raw.kind, 40);
  if (!['node-package', 'external-command', 'hosted-service'].includes(kind)) {
    fail('runtime.kind 只能是 node-package / external-command / hosted-service');
  }
  return {
    kind,
    name: clean(raw.name, 120),
    package: clean(raw.package, 160),
    command: clean(raw.command, 160),
    protocol: clean(raw.protocol, 80),
  };
}

function dependencyView(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 20)
    .map((item) => ({
      name: clean(item?.name, 120),
      kind: ['package', 'driver', 'sdk', 'device', 'service', 'credential'].includes(item?.kind)
        ? item.kind
        : 'package',
      required: item?.required !== false,
      purpose: clean(item?.purpose, 300),
      installed: item?.installed === true,
    }))
    .filter((item) => item.name);
}

/**
 * 校验并归一化适配器 Manifest。
 * available 只能表示“Lantern 已有可执行适配器”；计划中和缺少运行时都必须 false。
 */
export function normalizePlatformAdapterManifest(raw = {}) {
  const id = clean(raw.id, 80);
  if (!SAFE_ID.test(id)) fail('适配器 id 必须是小写字母、数字和连字符');
  const family = clean(raw.family, 40);
  if (!PLATFORM_FAMILIES.includes(family)) fail('适配器 family 不合法');
  const status = clean(raw.status, 40);
  if (!PLATFORM_ADAPTER_STATUSES.includes(status)) fail('适配器 status 不合法');
  const available = raw.available === true;
  if (available !== (status === 'available')) {
    fail('仅 status=available 的适配器可以声明 available=true');
  }
  const implementation = clean(raw.implementation, 120);
  if (!implementation) fail('适配器缺少 implementation');
  const label = clean(raw.label, 160) || implementation;
  const runtime = runtimeView(raw.runtime);
  const capabilities = uniqueList(raw.capabilities, PLATFORM_CAPABILITIES, 'capabilities');
  const evidenceKinds = uniqueList(raw.evidenceKinds, PLATFORM_EVIDENCE_KINDS, 'evidenceKinds');
  const scriptTargets = Array.isArray(raw.scriptTargets)
    ? raw.scriptTargets
        .map((value) => clean(value, 80))
        .filter((value) => SAFE_TARGET.test(value))
        .filter((value, index, list) => list.indexOf(value) === index)
        .slice(0, 20)
    : [];
  const dependencies = dependencyView(raw.dependencies);
  const unavailableReason = clean(raw.unavailableReason, 120);
  if (!available && !unavailableReason) {
    fail('不可用适配器必须提供 unavailableReason');
  }
  return {
    contractVersion: PLATFORM_ADAPTER_CONTRACT_VERSION,
    id,
    label,
    family,
    status,
    available,
    implementation,
    realDevice: raw.realDevice === true,
    emulation: raw.emulation === true,
    runtime,
    dependencies,
    capabilities,
    evidenceKinds,
    scriptTargets,
    unavailableReason,
    limitations: Array.isArray(raw.limitations)
      ? raw.limitations
          .map((item) => clean(item, 400))
          .filter(Boolean)
          .slice(0, 20)
      : [],
  };
}

const BUILTIN_ADAPTER_MANIFESTS = Object.freeze([
  {
    id: 'playwright-browser',
    label: 'Playwright Web 浏览器',
    family: 'browser',
    status: 'available',
    available: true,
    implementation: 'playwright',
    realDevice: false,
    emulation: false,
    runtime: { kind: 'node-package', name: 'Playwright', package: 'playwright' },
    dependencies: [
      {
        name: 'playwright',
        kind: 'package',
        required: true,
        purpose: '浏览器探索、项目运行、截图和矩阵执行',
        installed: true,
      },
    ],
    capabilities: [
      'observe',
      'snapshot',
      'semantic-locators',
      'semantic-actions',
      'visual-capture',
      'visual-anchor',
      'visual-object',
      'network-control',
      'console-capture',
      'trace',
      'script-generation',
      'matrix',
      'upload-download',
    ],
    evidenceKinds: [
      'dom-snapshot',
      'accessibility-tree',
      'screenshot',
      'visual-object',
      'trace',
      'network',
      'console',
    ],
    scriptTargets: ['playwright-typescript', 'playwright-python'],
    limitations: [
      '只覆盖 Chromium / Firefox / WebKit 浏览器内核，不代表原生 App。',
      '跨域 iframe 和浏览器厂商私有能力仍按现有动作与来源策略限制。',
    ],
  },
  {
    id: 'playwright-mobile-emulation',
    label: 'Playwright 移动 Web 模拟',
    family: 'mobile-web',
    status: 'available',
    available: true,
    implementation: 'playwright-mobile-emulation',
    realDevice: false,
    emulation: true,
    runtime: { kind: 'node-package', name: 'Playwright', package: 'playwright' },
    dependencies: [
      {
        name: 'playwright',
        kind: 'package',
        required: true,
        purpose: 'viewport、UA、触控和移动设备描述符模拟',
        installed: true,
      },
    ],
    capabilities: [
      'observe',
      'snapshot',
      'semantic-locators',
      'semantic-actions',
      'visual-capture',
      'visual-anchor',
      'visual-object',
      'network-control',
      'console-capture',
      'trace',
      'script-generation',
      'matrix',
      'upload-download',
    ],
    evidenceKinds: [
      'dom-snapshot',
      'accessibility-tree',
      'screenshot',
      'visual-object',
      'trace',
      'network',
      'console',
    ],
    scriptTargets: ['playwright-typescript', 'playwright-python'],
    limitations: [
      '仅模拟移动 Web 视口、UA、触控和缩放，不是真机或系统服务证据。',
      '不能据此声明定位、相机、推送、安装包或厂商浏览器兼容性已经覆盖。',
    ],
  },
  {
    id: 'appium-native',
    label: 'Appium 原生 App 适配器',
    family: 'native-app',
    status: 'unavailable',
    available: false,
    implementation: 'appium',
    realDevice: true,
    emulation: true,
    runtime: {
      kind: 'external-command',
      name: 'Appium Server',
      command: 'appium',
      protocol: 'webdriver',
    },
    dependencies: [
      {
        name: 'appium',
        kind: 'service',
        required: true,
        purpose: 'WebDriver 协议和会话管理',
      },
      {
        name: 'UiAutomator2 driver',
        kind: 'driver',
        required: true,
        purpose: 'Android UI 层级和动作',
      },
      {
        name: 'XCUITest driver',
        kind: 'driver',
        required: true,
        purpose: 'iOS UI 层级和动作',
      },
      {
        name: 'device or emulator',
        kind: 'device',
        required: true,
        purpose: '真实设备、模拟器或云设备',
      },
    ],
    capabilities: [
      'observe',
      'snapshot',
      'semantic-locators',
      'semantic-actions',
      'visual-capture',
      'visual-object',
      'trace',
      'script-generation',
      'upload-download',
      'native-ui-hierarchy',
      'device-control',
      'video-evidence',
    ],
    evidenceKinds: ['ui-hierarchy', 'screenshot', 'visual-object', 'trace', 'video', 'device-log'],
    scriptTargets: ['appium-javascript', 'appium-python'],
    unavailableReason: 'APPIUM_RUNTIME_NOT_PROBED',
    limitations: [
      '适配器与 W3C WebDriver 会话、层级快照、截图、受控动作和脚本生成已实现；使用前必须连接回环地址上的 Appium Server 并显式授权动作。',
      '不会把 Playwright 或普通项目运行记录当成原生 App 执行证据。',
    ],
  },
  {
    id: 'wechat-miniprogram-automator',
    label: '微信小程序开发者工具适配器',
    family: 'mini-program',
    status: 'unavailable',
    available: false,
    implementation: 'miniprogram-automator',
    realDevice: false,
    emulation: true,
    runtime: {
      kind: 'node-package',
      name: 'miniprogram-automator',
      package: 'miniprogram-automator',
      protocol: 'devtools-automation',
    },
    dependencies: [
      {
        name: '微信开发者工具',
        kind: 'service',
        required: true,
        purpose: '打开项目并提供自动化端口',
      },
      {
        name: 'miniprogram-automator',
        kind: 'package',
        required: true,
        purpose: '连接开发者工具并读取组件树 / 页面',
      },
      {
        name: '小程序项目与测试账号',
        kind: 'credential',
        required: true,
        purpose: '项目路径、构建产物与登录身份',
      },
    ],
    capabilities: [
      'observe',
      'snapshot',
      'semantic-locators',
      'semantic-actions',
      'visual-capture',
      'visual-object',
      'trace',
      'script-generation',
    ],
    evidenceKinds: ['component-tree', 'screenshot', 'visual-object', 'trace', 'device-log'],
    scriptTargets: ['miniprogram-automator-javascript'],
    unavailableReason: 'MINIPROGRAM_RUNTIME_NOT_PROBED',
    limitations: [
      '适配器已通过 miniprogram-automator 接入受控连接、组件树、截图、动作与脚本生成；使用前必须配置本机开发者工具项目或回环自动化端口。',
      '开发者工具模拟结果不代表真机微信版本、系统权限或支付等外部能力已覆盖。',
    ],
  },
]);

function manifestWithProbe(manifest, probe) {
  if (!probe) return manifest;
  const available = probe.available === true;
  return normalizePlatformAdapterManifest({
    ...manifest,
    status: available ? 'available' : 'unavailable',
    available,
    unavailableReason: available ? '' : clean(probe.reason || 'RUNTIME_UNAVAILABLE', 120),
  });
}

export function listPlatformAdapters(options = {}) {
  return BUILTIN_ADAPTER_MANIFESTS.map((manifest) =>
    manifestWithProbe(manifest, options.probes?.[manifest.id]),
  );
}

export function getPlatformAdapter(id, options = {}) {
  const wanted = clean(id, 80);
  const adapter = listPlatformAdapters(options).find((item) => item.id === wanted);
  if (!adapter) {
    throw Object.assign(new Error('平台适配器不存在'), {
      statusCode: 404,
      code: 'PLATFORM_ADAPTER_NOT_FOUND',
    });
  }
  return adapter;
}

/** 返回真实可用矩阵；未实现适配器不会被包装成 available。 */
export function getPlatformCapabilityMatrix({ family = '', probes = {} } = {}) {
  const wantedFamily = clean(family, 40);
  if (wantedFamily && !PLATFORM_FAMILIES.includes(wantedFamily)) {
    throw Object.assign(new Error('平台 family 不合法'), {
      statusCode: 400,
      code: 'PLATFORM_FAMILY_INVALID',
    });
  }
  const allAdapters = listPlatformAdapters({ probes });
  const adapters = wantedFamily
    ? allAdapters.filter((adapter) => adapter.family === wantedFamily)
    : allAdapters;
  const families = PLATFORM_FAMILIES.filter((item) => !wantedFamily || item === wantedFamily).map(
    (id) => {
      const items = adapters.filter((adapter) => adapter.family === id);
      const available = items.some((adapter) => adapter.available);
      return {
        id,
        label: PLATFORM_FAMILY_LABELS[id],
        available,
        adapterIds: items.map((adapter) => adapter.id),
        availableAdapterIds: items
          .filter((adapter) => adapter.available)
          .map((adapter) => adapter.id),
        plannedAdapterIds: items
          .filter((adapter) => adapter.status === 'planned')
          .map((adapter) => adapter.id),
        unavailableAdapterIds: items
          .filter((adapter) => adapter.status === 'unavailable')
          .map((adapter) => adapter.id),
        limitations: items.flatMap((adapter) => adapter.limitations).slice(0, 20),
      };
    },
  );
  return {
    contractVersion: PLATFORM_ADAPTER_CONTRACT_VERSION,
    families,
    adapters,
    summary: {
      totalFamilies: families.length,
      availableFamilies: families.filter((item) => item.available).length,
      unavailableFamilies: families.filter((item) => !item.available).length,
      availableAdapters: adapters.filter((item) => item.available).length,
      plannedAdapters: adapters.filter((item) => item.status === 'planned').length,
      unavailableAdapters: adapters.filter((item) => item.status === 'unavailable').length,
      executionWriteEnabled: false,
    },
  };
}

export function platformAdapterContractSummary() {
  return {
    version: PLATFORM_ADAPTER_CONTRACT_VERSION,
    families: [...PLATFORM_FAMILIES],
    statuses: [...PLATFORM_ADAPTER_STATUSES],
    capabilities: [...PLATFORM_CAPABILITIES],
    evidenceKinds: [...PLATFORM_EVIDENCE_KINDS],
    scriptTargets: [...PLATFORM_SCRIPT_TARGETS],
    executionWriteEnabled: false,
  };
}

export async function probePlatformAdapter(id, options = {}) {
  const wanted = clean(id, 80);
  const base = getPlatformAdapter(wanted);
  if (base.id === 'appium-native') {
    const probe = await probeAppiumAdapter(options);
    return { adapter: manifestWithProbe(base, probe), probe };
  }
  if (base.id === 'wechat-miniprogram-automator') {
    const probe = await probeMiniProgramAdapter(options);
    return { adapter: manifestWithProbe(base, probe), probe };
  }
  return {
    adapter: base,
    probe: { available: base.available, status: base.status, reason: base.unavailableReason },
  };
}
