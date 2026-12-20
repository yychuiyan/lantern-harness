/**
 * Playwright 跨浏览器 / 响应式视口 / 设备矩阵。
 *
 * 每个目标使用独立的临时配置、进程、JSON 报告和日志。临时配置只复用项目
 * 的 Playwright 配置对象，不改项目正式配置；浏览器未安装时返回可解释阻断，
 * 不自动下载浏览器。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { chromium, devices as playwrightDevices, firefox, webkit } from 'playwright';

import { parsePlaywrightReport } from '../uiauto-adapters/playwright.mjs';

export const MATRIX_CONTRACT_VERSION = 1;
export const MATRIX_STORE_VERSION = 1;
export const MATRIX_BROWSERS = Object.freeze(['chromium', 'firefox', 'webkit']);
export const MATRIX_RUN_STATES = Object.freeze([
  'running',
  'passed',
  'failed',
  'partial',
  'blocked',
  'stopped',
  'interrupted',
]);
export const MATRIX_TARGET_STATES = Object.freeze([
  'pending',
  'running',
  'passed',
  'failed',
  'blocked',
  'timed_out',
  'stopped',
  'skipped',
]);

export const MATRIX_MAX_TARGETS = 24;
export const MATRIX_DEFAULT_TIMEOUT_MS = 180_000;
export const MATRIX_MIN_TIMEOUT_MS = 10_000;
export const MATRIX_MAX_TIMEOUT_MS = 600_000;
const MAX_CAPTURED_LOG = 4 * 1024 * 1024;
const MAX_LOG_TAIL = 16_000;
const MAX_TESTS_PER_TARGET = 2000;

const PLAYWRIGHT_CONFIG_FILES = [
  'playwright.config.ts',
  'playwright.config.js',
  'playwright.config.mjs',
  'playwright.config.cjs',
  'playwright.config.mts',
  'playwright.config.cts',
];

const BUILTIN_BROWSER_TYPES = { chromium, firefox, webkit };
const ACTIVE = new Map();

const RAW_PROFILES = Object.freeze([
  {
    id: 'desktop-browsers',
    name: '桌面三浏览器',
    description: '同一用例在 Chromium、Firefox、WebKit 的 1280×800 桌面视口运行。',
    targets: [
      {
        id: 'chromium-desktop',
        name: 'Chromium 桌面',
        browser: 'chromium',
        viewport: { width: 1280, height: 800 },
      },
      {
        id: 'firefox-desktop',
        name: 'Firefox 桌面',
        browser: 'firefox',
        viewport: { width: 1280, height: 800 },
      },
      {
        id: 'webkit-desktop',
        name: 'WebKit 桌面',
        browser: 'webkit',
        viewport: { width: 1280, height: 800 },
      },
    ],
  },
  {
    id: 'responsive-viewports',
    name: '响应式视口',
    description: '在 Chromium 的窄屏手机、平板和宽屏桌面视口运行响应式检查。',
    targets: [
      {
        id: 'mobile-375',
        name: '手机 375×667',
        browser: 'chromium',
        viewport: { width: 375, height: 667 },
        isMobile: true,
        hasTouch: true,
      },
      {
        id: 'tablet-768',
        name: '平板 768×1024',
        browser: 'chromium',
        viewport: { width: 768, height: 1024 },
        hasTouch: true,
      },
      {
        id: 'desktop-1440',
        name: '桌面 1440×900',
        browser: 'chromium',
        viewport: { width: 1440, height: 900 },
      },
    ],
  },
  {
    id: 'device-matrix',
    name: '典型设备',
    description: '使用 Playwright 内置设备描述运行 Pixel 7、iPhone 13 和 iPad Pro 11。',
    targets: [
      { id: 'pixel-7', name: 'Pixel 7', device: 'Pixel 7' },
      { id: 'iphone-13', name: 'iPhone 13', device: 'iPhone 13' },
      { id: 'ipad-pro-11', name: 'iPad Pro 11', device: 'iPad Pro 11' },
    ],
  },
]);

function fail(message, statusCode = 400, code = 'MATRIX_INPUT_INVALID') {
  throw Object.assign(new Error(message), { statusCode, code });
}

function limitedText(value, max = 500) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim()
    .slice(0, max);
}

function safeTargetId(value) {
  return limitedText(value, 64)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function positiveInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(number)));
}

function normalizeViewport(value, fallback) {
  const source =
    value && typeof value === 'object'
      ? value
      : fallback && typeof fallback === 'object'
        ? fallback
        : { width: 1280, height: 800 };
  const width = Number(source.width);
  const height = Number(source.height);
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 240 ||
    width > 3840 ||
    height < 240 ||
    height > 2160
  ) {
    fail('viewport 宽高必须是 240–3840 × 240–2160 的整数', 400, 'MATRIX_VIEWPORT_INVALID');
  }
  return { width, height };
}

function targetFingerprint(target) {
  const stable = {
    browser: target.browser,
    device: target.device,
    viewport: target.viewport,
    locale: target.locale,
    timezoneId: target.timezoneId,
    colorScheme: target.colorScheme,
    reducedMotion: target.reducedMotion,
    isMobile: target.isMobile,
    hasTouch: target.hasTouch,
    deviceScaleFactor: target.deviceScaleFactor,
    userAgent: target.userAgent,
  };
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 16);
}

export function normalizeMatrixTarget(raw, index = 0, deviceCatalog = playwrightDevices) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('矩阵目标必须是对象', 400, 'MATRIX_TARGET_INVALID');
  }
  const deviceName = limitedText(raw.device, 120);
  const device = deviceName ? deviceCatalog?.[deviceName] : null;
  if (deviceName && !device) {
    fail(`未知的 Playwright 设备：${deviceName}`, 400, 'MATRIX_DEVICE_UNKNOWN');
  }
  const requestedBrowser = limitedText(raw.browser, 40).toLowerCase();
  const browser = requestedBrowser || limitedText(device?.defaultBrowserType, 40) || 'chromium';
  if (!MATRIX_BROWSERS.includes(browser)) {
    fail(`browser 只能是 ${MATRIX_BROWSERS.join(' / ')}`, 400, 'MATRIX_BROWSER_INVALID');
  }
  const viewport = normalizeViewport(raw.viewport, device?.viewport);
  const locale = limitedText(raw.locale ?? device?.locale, 40);
  const timezoneId = limitedText(raw.timezoneId, 80);
  const colorScheme = limitedText(raw.colorScheme, 40);
  const reducedMotion = limitedText(raw.reducedMotion, 40);
  if (colorScheme && !['light', 'dark', 'no-preference'].includes(colorScheme)) {
    fail('colorScheme 只能是 light / dark / no-preference', 400, 'MATRIX_OPTION_INVALID');
  }
  if (reducedMotion && !['reduce', 'no-preference'].includes(reducedMotion)) {
    fail('reducedMotion 只能是 reduce / no-preference', 400, 'MATRIX_OPTION_INVALID');
  }
  const deviceScaleFactor =
    raw.deviceScaleFactor === undefined
      ? Number(device?.deviceScaleFactor || 1)
      : Number(raw.deviceScaleFactor);
  if (!Number.isFinite(deviceScaleFactor) || deviceScaleFactor < 1 || deviceScaleFactor > 4) {
    fail('deviceScaleFactor 必须在 1–4 之间', 400, 'MATRIX_OPTION_INVALID');
  }
  const isMobile = typeof raw.isMobile === 'boolean' ? raw.isMobile : Boolean(device?.isMobile);
  const hasTouch = typeof raw.hasTouch === 'boolean' ? raw.hasTouch : Boolean(device?.hasTouch);
  const target = {
    id:
      safeTargetId(raw.id) ||
      safeTargetId(
        [browser, deviceName, `${viewport.width}x${viewport.height}`].filter(Boolean).join('-'),
      ) ||
      `target-${index + 1}`,
    name:
      limitedText(raw.name, 100) || deviceName || `${browser} ${viewport.width}×${viewport.height}`,
    browser,
    device: deviceName,
    viewport,
    locale,
    timezoneId,
    colorScheme,
    reducedMotion,
    isMobile,
    hasTouch,
    deviceScaleFactor,
    userAgent: limitedText(device?.userAgent, 2000),
  };
  return { ...target, fingerprint: targetFingerprint(target) };
}

export function listMatrixProfiles(deviceCatalog = playwrightDevices) {
  const profiles = RAW_PROFILES.map((profile) => ({
    id: profile.id,
    name: profile.name,
    description: profile.description,
    targets: profile.targets.map((target, index) =>
      normalizeMatrixTarget(target, index, deviceCatalog),
    ),
  }));
  return {
    contractVersion: MATRIX_CONTRACT_VERSION,
    browsers: [...MATRIX_BROWSERS],
    limits: {
      maxTargets: MATRIX_MAX_TARGETS,
      timeoutMs: { min: MATRIX_MIN_TIMEOUT_MS, max: MATRIX_MAX_TIMEOUT_MS },
    },
    profiles,
  };
}

export function normalizeMatrixRequest(raw = {}, deviceCatalog = playwrightDevices) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('矩阵请求必须是对象', 400, 'MATRIX_REQUEST_INVALID');
  }
  const profileIds = Array.isArray(raw.profileIds)
    ? [...new Set(raw.profileIds.map((item) => limitedText(item, 80)).filter(Boolean))]
    : [];
  const explicitTargets = Array.isArray(raw.targets) ? raw.targets : [];
  if (!profileIds.length && !explicitTargets.length) profileIds.push('desktop-browsers');
  const profiles = listMatrixProfiles(deviceCatalog).profiles;
  const byId = new Map(profiles.map((profile) => [profile.id, profile]));
  const unknown = profileIds.find((id) => !byId.has(id));
  if (unknown) {
    fail(`未知的矩阵预设：${unknown}`, 400, 'MATRIX_PROFILE_UNKNOWN');
  }
  const rawTargets = [
    ...profileIds.flatMap((id) => byId.get(id)?.targets || []),
    ...explicitTargets,
  ];
  const seenFingerprint = new Set();
  const seenId = new Map();
  const targets = [];
  for (const item of rawTargets) {
    const target = normalizeMatrixTarget(item, targets.length, deviceCatalog);
    if (seenFingerprint.has(target.fingerprint)) continue;
    seenFingerprint.add(target.fingerprint);
    const count = (seenId.get(target.id) || 0) + 1;
    seenId.set(target.id, count);
    if (count > 1) target.id = `${target.id}-${count}`;
    targets.push(target);
    if (targets.length > MATRIX_MAX_TARGETS) {
      fail(`矩阵目标不能超过 ${MATRIX_MAX_TARGETS} 个`, 400, 'MATRIX_TOO_MANY_TARGETS');
    }
  }
  if (!targets.length) fail('没有可运行的矩阵目标', 400, 'MATRIX_TARGETS_EMPTY');
  const timeoutMs = Number(raw.timeoutMs ?? MATRIX_DEFAULT_TIMEOUT_MS);
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs < MATRIX_MIN_TIMEOUT_MS ||
    timeoutMs > MATRIX_MAX_TIMEOUT_MS
  ) {
    fail(
      `timeoutMs 必须在 ${MATRIX_MIN_TIMEOUT_MS}–${MATRIX_MAX_TIMEOUT_MS} 之间`,
      400,
      'MATRIX_TIMEOUT_INVALID',
    );
  }
  const file = limitedText(raw.file, 1024)
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '');
  if (
    file &&
    (path.isAbsolute(file) || /^[a-zA-Z]:/.test(file) || file.split('/').includes('..'))
  ) {
    fail('file 必须是项目内的相对路径', 400, 'MATRIX_FILE_INVALID');
  }
  return {
    projectId: limitedText(raw.projectId, 64),
    file,
    grep: limitedText(raw.grep, 500),
    profileIds,
    targets,
    timeoutMs: Math.trunc(timeoutMs),
  };
}

function normalizeOutcomeStatus(status) {
  const value = String(status || '').toLowerCase();
  if (['passed', 'expected', 'flaky'].includes(value))
    return value === 'flaky' ? 'flaky' : 'passed';
  if (['skipped', 'interrupted'].includes(value)) return 'skipped';
  return 'failed';
}

function testKey(test) {
  return `${limitedText(test.file, 1024)}::${limitedText(test.title, 1000)}`;
}

function normalizeReportTests(tests) {
  const result = [];
  const seen = new Map();
  for (const test of Array.isArray(tests) ? tests : []) {
    if (!test || typeof test !== 'object') continue;
    const baseKey = testKey(test);
    const count = (seen.get(baseKey) || 0) + 1;
    seen.set(baseKey, count);
    const key = count === 1 ? baseKey : `${baseKey}#${count}`;
    result.push({
      key,
      title: limitedText(test.title, 1000),
      file: limitedText(test.file, 1024).replace(/\\/g, '/'),
      status: normalizeOutcomeStatus(test.status),
      durationMs: positiveInt(test.durationMs, 0, 0, Number.MAX_SAFE_INTEGER),
      error: limitedText(Array.isArray(test.errors) ? test.errors[0] : '', 2000),
    });
    if (result.length >= MAX_TESTS_PER_TARGET) break;
  }
  return result;
}

function emptySummary() {
  return {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    flaky: 0,
    durationMs: 0,
  };
}

function resultView(result) {
  return {
    targetId: result.targetId,
    name: result.name,
    browser: result.browser,
    device: result.device,
    viewport: result.viewport,
    fingerprint: result.fingerprint,
    status: result.status,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    startedAt: result.startedAt,
    finishedAt: result.finishedAt,
    summary: result.summary,
    diagnostics: result.diagnostics,
    tests: result.tests,
    artifacts: result.artifacts,
  };
}

function targetResult(target) {
  return {
    targetId: target.id,
    name: target.name,
    browser: target.browser,
    device: target.device,
    viewport: target.viewport,
    fingerprint: target.fingerprint,
    status: 'pending',
    exitCode: null,
    durationMs: 0,
    startedAt: '',
    finishedAt: '',
    summary: emptySummary(),
    diagnostics: [],
    tests: [],
    artifacts: {},
  };
}

function testOutcomeMap(result) {
  const outcomes = new Map();
  for (const test of Array.isArray(result?.tests) ? result.tests : []) {
    outcomes.set(test.key, test);
  }
  return outcomes;
}

/** 单次矩阵内：把“所有可执行目标都失败”和“部分目标失败”分开。 */
export function analyzeMatrixResults(results = []) {
  const usable = (Array.isArray(results) ? results : []).filter((result) =>
    ['passed', 'failed', 'timed_out'].includes(result?.status),
  );
  const byTest = new Map();
  for (const result of usable) {
    for (const [key, test] of testOutcomeMap(result)) {
      const entry = byTest.get(key) || {
        key,
        title: test.title,
        file: test.file,
        passedTargets: [],
        failedTargets: [],
        skippedTargets: [],
        flakyTargets: [],
      };
      if (test.status === 'passed') entry.passedTargets.push(result.targetId);
      else if (test.status === 'failed') entry.failedTargets.push(result.targetId);
      else if (test.status === 'flaky') entry.flakyTargets.push(result.targetId);
      else entry.skippedTargets.push(result.targetId);
      byTest.set(key, entry);
    }
  }
  const targetSpecificFailures = [];
  const consistentFailures = [];
  const incompleteFailures = [];
  let passedEverywhere = 0;
  for (const entry of byTest.values()) {
    if (entry.passedTargets.length && entry.failedTargets.length) {
      targetSpecificFailures.push(entry);
    } else if (entry.failedTargets.length >= usable.length && usable.length > 0) {
      consistentFailures.push(entry);
    } else if (entry.failedTargets.length) {
      incompleteFailures.push(entry);
    } else if (entry.passedTargets.length === usable.length && usable.length > 0) {
      passedEverywhere += 1;
    }
  }
  return {
    summary: {
      executedTargets: usable.length,
      passedEverywhere,
      consistentFailures: consistentFailures.length,
      targetSpecificFailures: targetSpecificFailures.length,
      incompleteFailures: incompleteFailures.length,
    },
    targetSpecificFailures,
    consistentFailures,
    incompleteFailures,
  };
}

function runSummary(run) {
  const results = Array.isArray(run.results) ? run.results : [];
  const count = (status) => results.filter((item) => item.status === status).length;
  const summary = {
    targets: results.length,
    passedTargets: count('passed'),
    failedTargets: count('failed'),
    timedOutTargets: count('timed_out'),
    blockedTargets: count('blocked'),
    stoppedTargets: count('stopped'),
    skippedTargets: count('skipped'),
    tests: 0,
    passedTests: 0,
    failedTests: 0,
    skippedTests: 0,
    flakyTests: 0,
    durationMs: 0,
  };
  for (const result of results) {
    summary.tests += Number(result.summary?.total || 0);
    summary.passedTests += Number(result.summary?.passed || 0);
    summary.failedTests += Number(result.summary?.failed || 0);
    summary.skippedTests += Number(result.summary?.skipped || 0);
    summary.flakyTests += Number(result.summary?.flaky || 0);
    summary.durationMs += Number(result.durationMs || 0);
  }
  return summary;
}

function deriveRunStatus(run) {
  if (run.stopRequested) return 'stopped';
  const statuses = (run.results || []).map((item) => item.status);
  if (statuses.some((status) => status === 'failed' || status === 'timed_out')) return 'failed';
  if (statuses.some((status) => status === 'blocked')) {
    return statuses.some((status) => status === 'passed') ? 'partial' : 'blocked';
  }
  if (statuses.length && statuses.every((status) => status === 'passed')) return 'passed';
  if (statuses.some((status) => status === 'stopped' || status === 'skipped')) return 'stopped';
  return 'failed';
}

function matrixDir(baseDir, runId) {
  const root = path.resolve(baseDir);
  const dir = path.resolve(root, 'runs', runId);
  if (!dir.startsWith(`${root}${path.sep}`)) {
    fail('矩阵运行路径不合法', 400, 'MATRIX_RUN_ID_INVALID');
  }
  return dir;
}

function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function writeRun(baseDir, run) {
  run.summary = runSummary(run);
  run.analysis = analyzeMatrixResults(run.results);
  atomicJson(path.join(matrixDir(baseDir, run.id), 'run.json'), run);
}

function validRun(record) {
  return Boolean(
    record &&
    record.version === MATRIX_STORE_VERSION &&
    record.contractVersion === MATRIX_CONTRACT_VERSION &&
    typeof record.id === 'string' &&
    Array.isArray(record.targets) &&
    Array.isArray(record.results),
  );
}

function readRunFile(baseDir, runId) {
  const id = limitedText(runId, 80);
  if (!/^mx_[a-z0-9_-]+$/.test(id)) return null;
  const file = path.join(matrixDir(baseDir, id), 'run.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return validRun(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function reconcileAbandoned(baseDir) {
  const runsDir = path.join(path.resolve(baseDir), 'runs');
  let names = [];
  try {
    names = fs.readdirSync(runsDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (ACTIVE.has(name)) continue;
    const run = readRunFile(baseDir, name);
    if (!run || run.status !== 'running') continue;
    const now = new Date().toISOString();
    for (const result of run.results) {
      if (!['pending', 'running'].includes(result.status)) continue;
      result.status = 'blocked';
      result.finishedAt = now;
      result.diagnostics.push({
        code: 'MATRIX_RUN_INTERRUPTED',
        message: '服务在矩阵运行期间退出，该目标没有完成；请重新发起运行。',
      });
      result.artifacts = result.artifacts || {};
    }
    run.status = 'interrupted';
    run.finishedAt = now;
    writeRun(baseDir, run);
  }
}

export function matrixRunSummary(run) {
  if (!run) return null;
  return {
    ...run,
    results: (run.results || []).map((result) => {
      const { tests: _tests, logTail: _logTail, ...summary } = result;
      return summary;
    }),
  };
}

export function getMatrixRun(baseDir, runId) {
  reconcileAbandoned(baseDir);
  const run = readRunFile(baseDir, runId);
  if (!run) fail('矩阵运行记录不存在', 404, 'MATRIX_RUN_NOT_FOUND');
  return run;
}

export function listMatrixRuns(
  baseDir,
  { projectId = '', status = '', limit = 20, offset = 0 } = {},
) {
  reconcileAbandoned(baseDir);
  const filterProject = limitedText(projectId, 64);
  const filterStatus = limitedText(status, 40);
  if (filterStatus && !MATRIX_RUN_STATES.includes(filterStatus)) {
    fail('矩阵运行状态不合法', 400, 'MATRIX_STATUS_INVALID');
  }
  const pageLimit = positiveInt(limit, 20, 1, 100);
  const pageOffset = positiveInt(offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const runsDir = path.join(path.resolve(baseDir), 'runs');
  let names = [];
  try {
    names = fs.readdirSync(runsDir).filter((name) => name.startsWith('mx_'));
  } catch {
    // 尚无运行记录
  }
  const all = names
    .map((name) => readRunFile(baseDir, name))
    .filter((run) => run && (!filterProject || run.projectId === filterProject))
    .filter((run) => !filterStatus || run.status === filterStatus)
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  return {
    runs: all.slice(pageOffset, pageOffset + pageLimit).map(matrixRunSummary),
    total: all.length,
    limit: pageLimit,
    offset: pageOffset,
    nextOffset: pageOffset + pageLimit < all.length ? pageOffset + pageLimit : null,
  };
}

/** 只删除用户明确确认且已过保留期的非活动矩阵目录。 */
export function pruneMatrixRuns(baseDir, { retainDays, confirm } = {}) {
  if (confirm !== true) {
    fail('清理矩阵记录必须显式确认 confirm=true', 400, 'MATRIX_PRUNE_CONFIRM_REQUIRED');
  }
  const days = Number(retainDays);
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    fail('retainDays 必须是 1–3650 的整数', 400, 'MATRIX_PRUNE_RETENTION_INVALID');
  }
  reconcileAbandoned(baseDir);
  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
  const cutoff = new Date(cutoffMs).toISOString();
  const runsDir = path.join(path.resolve(baseDir), 'runs');
  let names = [];
  try {
    names = fs.readdirSync(runsDir).filter((name) => name.startsWith('mx_'));
  } catch {
    // 尚无运行记录
  }
  let removed = 0;
  let skippedActive = 0;
  let skippedInvalid = 0;
  for (const id of names) {
    if (ACTIVE.has(id)) {
      skippedActive += 1;
      continue;
    }
    const run = readRunFile(baseDir, id);
    if (!run) {
      skippedInvalid += 1;
      continue;
    }
    const timestamp = Date.parse(run.finishedAt || run.createdAt);
    if (!Number.isFinite(timestamp) || timestamp >= cutoffMs) continue;
    fs.rmSync(matrixDir(baseDir, id), { recursive: true, force: true });
    removed += 1;
  }
  return { retainDays: days, cutoff, removed, skippedActive, skippedInvalid };
}

function findPlaywrightConfig(projectDir) {
  return PLAYWRIGHT_CONFIG_FILES.find((name) => fs.existsSync(path.join(projectDir, name))) || '';
}

function resolveProjectPath(projectDir, value) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.startsWith('file://') ||
    path.isAbsolute(value)
  ) {
    return value;
  }
  return path.resolve(projectDir, value);
}

function normalizeConfigPaths(base, projectDir, outputDir, reportAbs) {
  const {
    projects: _projects,
    testDir,
    outputDir: _outputDir,
    reporter: _reporter,
    globalSetup,
    globalTeardown,
    webServer,
    use,
    ...rest
  } = base || {};
  const normalizedUse = { ...(use && typeof use === 'object' ? use : {}) };
  if (typeof normalizedUse.storageState === 'string') {
    normalizedUse.storageState = resolveProjectPath(projectDir, normalizedUse.storageState);
  } else if (normalizedUse.storageState && typeof normalizedUse.storageState === 'object') {
    normalizedUse.storageState = {
      ...normalizedUse.storageState,
      path: resolveProjectPath(projectDir, normalizedUse.storageState.path),
    };
  }
  const normalizeServer = (server) => {
    if (!server || typeof server !== 'object') return server;
    return {
      ...server,
      cwd: path.resolve(projectDir, typeof server.cwd === 'string' ? server.cwd : '.'),
    };
  };
  return {
    ...rest,
    testDir: path.resolve(projectDir, typeof testDir === 'string' ? testDir : 'tests'),
    outputDir,
    reporter: [['line'], ['json', { outputFile: reportAbs }]],
    ...(globalSetup ? { globalSetup: resolveProjectPath(projectDir, globalSetup) } : {}),
    ...(globalTeardown ? { globalTeardown: resolveProjectPath(projectDir, globalTeardown) } : {}),
    ...(webServer
      ? {
          webServer: Array.isArray(webServer)
            ? webServer.map(normalizeServer)
            : normalizeServer(webServer),
        }
      : {}),
    use: normalizedUse,
  };
}

function targetUse(target) {
  const use = {
    browserName: target.browser,
    headless: true,
    viewport: target.viewport,
    deviceScaleFactor: target.deviceScaleFactor,
    isMobile: target.isMobile,
    hasTouch: target.hasTouch,
  };
  if (target.locale) use.locale = target.locale;
  if (target.timezoneId) use.timezoneId = target.timezoneId;
  if (target.colorScheme) use.colorScheme = target.colorScheme;
  if (target.reducedMotion) use.reducedMotion = target.reducedMotion;
  if (target.userAgent) use.userAgent = target.userAgent;
  return use;
}

function buildMatrixConfigSource({ projectDir, baseConfig, target, outputDir, reportAbs }) {
  const normalized = normalizeConfigPaths(baseConfig, projectDir, outputDir, reportAbs);
  const importLine = baseConfig
    ? `import imported from ${JSON.stringify(
        `${pathToFileURL(path.join(projectDir, baseConfig)).href}?lantern-matrix=${encodeURIComponent(
          path.basename(outputDir),
        )}`,
      )};`
    : 'const imported = {};';
  return `${importLine}
import path from 'node:path';

const resolved = await Promise.resolve(imported);
const source = resolved && typeof resolved === 'object' ? resolved : {};
const normalized = ${JSON.stringify(normalized)};
const projectDir = ${JSON.stringify(projectDir)};
const sourceProject =
  Array.isArray(source.projects) && source.projects.length === 1 ? source.projects[0] : null;
const projectUse = sourceProject?.use && typeof sourceProject.use === 'object'
  ? { ...sourceProject.use }
  : {};
if (typeof projectUse.storageState === 'string' && !path.isAbsolute(projectUse.storageState)) {
  projectUse.storageState = path.resolve(projectDir, projectUse.storageState);
}
const use = {
  ...(normalized.use && typeof normalized.use === 'object' ? normalized.use : {}),
  ...projectUse,
  ...${JSON.stringify(targetUse(target))},
};

export default {
  ...normalized,
  use,
  projects: [{
    name: ${JSON.stringify(target.id)},
    use,
  }],
};
`;
}

function findPlaywrightCommand(projectDir) {
  const bin = process.platform === 'win32' ? 'playwright.cmd' : 'playwright';
  const local = path.join(projectDir, 'node_modules', '.bin', bin);
  if (fs.existsSync(local)) return { command: local, prefix: [] };
  return {
    command: process.platform === 'win32' ? 'npx.cmd' : 'npx',
    prefix: ['--no-install', 'playwright'],
  };
}

function bundledBrowserType(browser) {
  return BUILTIN_BROWSER_TYPES[browser];
}

function projectPlaywright(projectDir) {
  try {
    const requireFromProject = createRequire(path.join(projectDir, 'package.json'));
    return requireFromProject('playwright');
  } catch {
    return null;
  }
}

function installHint(browser) {
  return `npx playwright install ${browser}`;
}

export function detectMatrixBrowser(projectDir, browser) {
  const installCommand = installHint(browser);
  try {
    const pkg = projectPlaywright(projectDir);
    const browserType = pkg?.[browser] || bundledBrowserType(browser);
    const executablePath = browserType?.executablePath?.() || '';
    if (executablePath && fs.existsSync(executablePath)) {
      return { available: true, executablePath, installCommand };
    }
    return {
      available: false,
      executablePath,
      installCommand,
      diagnostic: {
        code: 'BROWSER_NOT_INSTALLED',
        message: `Playwright ${browser} 浏览器未安装。请在项目目录执行：${installCommand}`,
      },
    };
  } catch (error) {
    return {
      available: false,
      executablePath: '',
      installCommand,
      diagnostic: {
        code: 'BROWSER_CHECK_FAILED',
        message: `无法检查 ${browser} 浏览器安装状态：${
          error instanceof Error ? error.message : String(error)
        }`,
      },
    };
  }
}

function killChild(child, signal) {
  const pid = child?.pid;
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      if (signal === 'SIGKILL') {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        child.kill();
      }
    } else {
      process.kill(-pid, signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      // 进程已退出
    }
  }
}

function runTargetProcess({ command, args, cwd, outputDir, timeoutMs, entry }) {
  const logAbs = path.join(outputDir, 'process.log');
  fs.mkdirSync(outputDir, { recursive: true });
  let output = '';
  let timedOut = false;
  let stopped = false;
  let spawnError = '';
  const startedAt = Date.now();
  const childEnv = { ...process.env, PLAYWRIGHT_HTML_OPEN: 'never' };
  delete childEnv.NO_COLOR;
  delete childEnv.FORCE_COLOR;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolve({
        exitCode: -1,
        output: `启动失败：${error instanceof Error ? error.message : String(error)}`,
        durationMs: 0,
        timedOut: false,
        stopped: entry.stopRequested,
        spawnError: error instanceof Error ? error.message : String(error),
        logAbs,
      });
      return;
    }
    entry.child = child;
    const append = (chunk) => {
      output += String(chunk ?? '');
      if (output.length > MAX_CAPTURED_LOG) output = output.slice(-MAX_CAPTURED_LOG);
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (error) => {
      spawnError = error instanceof Error ? error.message : String(error);
      append(`\n[lantern] ${spawnError}`);
    });
    const timeout = setTimeout(() => {
      timedOut = true;
      entry.killTimer = setTimeout(() => killChild(child, 'SIGKILL'), 1500);
      entry.killTimer.unref?.();
      killChild(child, 'SIGTERM');
      entry.child = null;
    }, timeoutMs);
    timeout.unref?.();
    child.on('close', (code) => {
      clearTimeout(timeout);
      if (entry.killTimer) clearTimeout(entry.killTimer);
      entry.killTimer = null;
      entry.child = null;
      stopped = entry.stopRequested;
      try {
        fs.writeFileSync(logAbs, output, 'utf8');
      } catch {
        // 日志写盘失败不覆盖进程结果
      }
      resolve({
        exitCode: code ?? -1,
        output,
        durationMs: Date.now() - startedAt,
        timedOut,
        stopped,
        spawnError,
        logAbs,
      });
    });
  });
}

function missingBrowserFromOutput(output) {
  return /Executable doesn't exist|browserType\.launch.*missing|Please run the following command to download new browsers|Looks like Playwright was just installed or updated/i.test(
    String(output || ''),
  );
}

async function runOneTarget({ baseDir, project, run, target }) {
  const result = run.results.find((item) => item.targetId === target.id);
  if (!result) return;
  const entry = ACTIVE.get(run.id);
  const startedAt = new Date().toISOString();
  run.stopRequested = Boolean(entry?.stopRequested);
  result.status = 'running';
  result.startedAt = startedAt;
  writeRun(baseDir, run);
  if (entry?.stopRequested) {
    result.status = 'stopped';
    result.diagnostics.push({
      code: 'MATRIX_RUN_STOPPED',
      message: '用户在目标开始前停止了矩阵运行。',
    });
    result.finishedAt = new Date().toISOString();
    return;
  }
  const availability =
    typeof entry?.detectBrowser === 'function'
      ? entry.detectBrowser(project.dir, target.browser)
      : detectMatrixBrowser(project.dir, target.browser);
  if (!availability?.available) {
    result.status = 'blocked';
    result.finishedAt = new Date().toISOString();
    result.diagnostics.push(
      availability?.diagnostic || {
        code: 'BROWSER_NOT_INSTALLED',
        message: `Playwright ${target.browser} 浏览器不可用`,
      },
    );
    return;
  }

  const outputDir = path.join(matrixDir(baseDir, run.id), 'targets', target.id);
  const reportAbs = path.join(outputDir, 'report.json');
  const configAbs = path.join(outputDir, 'matrix.config.mjs');
  fs.mkdirSync(outputDir, { recursive: true });
  const baseConfig = entry?.baseConfig || '';
  const source = buildMatrixConfigSource({
    projectDir: project.dir,
    baseConfig,
    target,
    outputDir: path.join(outputDir, 'test-results'),
    reportAbs,
  });
  fs.writeFileSync(configAbs, source, 'utf8');
  const command = findPlaywrightCommand(project.dir);
  const args = [...command.prefix, 'test'];
  if (run.file) args.push(run.file);
  if (run.grep) args.push('--grep', run.grep);
  args.push('--config', configAbs, '--workers=1');
  const processResult = await runTargetProcess({
    command: command.command,
    args,
    cwd: project.dir,
    outputDir,
    timeoutMs: run.timeoutMs,
    entry,
  });
  result.exitCode = processResult.exitCode;
  result.durationMs = processResult.durationMs;
  result.finishedAt = new Date().toISOString();
  result.artifacts = {
    report: `targets/${target.id}/report.json`,
    log: `targets/${target.id}/process.log`,
    config: `targets/${target.id}/matrix.config.mjs`,
  };
  result.logTail = processResult.output.slice(-MAX_LOG_TAIL);

  if (processResult.stopped) {
    result.status = 'stopped';
    result.diagnostics.push({
      code: 'MATRIX_RUN_STOPPED',
      message: '用户停止了矩阵运行，当前目标进程已终止。',
    });
    return;
  }
  if (processResult.timedOut) {
    result.status = 'timed_out';
    result.diagnostics.push({
      code: 'MATRIX_TARGET_TIMEOUT',
      message: `目标在 ${run.timeoutMs}ms 内没有结束，已停止该目标进程。`,
    });
    return;
  }
  if (missingBrowserFromOutput(processResult.output)) {
    result.status = 'blocked';
    result.diagnostics.push({
      code: 'BROWSER_NOT_INSTALLED',
      message: `Playwright ${target.browser} 浏览器启动失败。请在项目目录执行：${installHint(
        target.browser,
      )}`,
    });
    return;
  }
  if (processResult.spawnError) {
    result.status = 'failed';
    result.diagnostics.push({
      code: 'MATRIX_PROCESS_START_FAILED',
      message: `矩阵目标进程启动失败：${processResult.spawnError}`,
    });
    return;
  }
  let rawReport = null;
  try {
    rawReport = reportAbs ? JSON.parse(fs.readFileSync(reportAbs, 'utf8')) : null;
  } catch {
    // 无报告时以退出码和诊断解释
  }
  if (!rawReport) {
    result.status = 'failed';
    result.diagnostics.push({
      code: 'MATRIX_REPORT_MISSING',
      message: `Playwright 没有生成 JSON 报告，退出码 ${processResult.exitCode}。`,
    });
    return;
  }
  const parsed = parsePlaywrightReport(rawReport);
  result.summary = {
    total: Number(parsed.total || 0),
    passed: Number(parsed.passed || 0),
    failed: Number(parsed.failed || 0),
    skipped: Number(parsed.skipped || 0),
    flaky: Number(parsed.flaky || 0),
    durationMs: Number(parsed.durationMs || processResult.durationMs || 0),
  };
  result.tests = normalizeReportTests(parsed.tests);
  if (parsed.tests.length > MAX_TESTS_PER_TARGET) result.testsTruncated = true;
  if (!result.summary.total) {
    result.status = 'failed';
    result.diagnostics.push({
      code: 'MATRIX_NO_TESTS',
      message: '目标文件在当前项目配置下没有发现可运行测试。',
    });
    return;
  }
  result.status = processResult.exitCode === 0 && result.summary.failed === 0 ? 'passed' : 'failed';
  if (result.status === 'failed') {
    for (const message of parsed.errors || []) {
      if (!message) continue;
      result.diagnostics.push({
        code: 'MATRIX_PLAYWRIGHT_ERROR',
        message: limitedText(message, 2000),
      });
      if (result.diagnostics.length >= 12) break;
    }
  }
}

async function executeMatrixRun(baseDir, project, run, deviceCatalog) {
  const entry = ACTIVE.get(run.id);
  if (!entry) return;
  try {
    for (let index = 0; index < run.targets.length; index += 1) {
      const target = run.targets[index];
      if (entry.stopRequested) break;
      await runOneTarget({ baseDir, project, run, target });
      writeRun(baseDir, run);
      if (entry.stopRequested) break;
    }
    const stoppedAt = new Date().toISOString();
    for (const result of run.results) {
      if (!['pending', 'running'].includes(result.status)) continue;
      result.status = entry.stopRequested ? 'stopped' : 'skipped';
      result.finishedAt = stoppedAt;
      result.diagnostics.push({
        code: entry.stopRequested ? 'MATRIX_RUN_STOPPED' : 'MATRIX_RUN_INCOMPLETE',
        message: entry.stopRequested
          ? '用户在矩阵运行完成前停止了任务。'
          : '该目标没有执行，请查看前序目标诊断。',
      });
    }
    run.stopRequested = entry.stopRequested;
    run.finishedAt = stoppedAt;
    run.status = deriveRunStatus(run);
    writeRun(baseDir, run);
  } catch (error) {
    const now = new Date().toISOString();
    for (const result of run.results) {
      if (!['pending', 'running'].includes(result.status)) continue;
      result.status = 'failed';
      result.finishedAt = now;
      result.diagnostics.push({
        code: 'MATRIX_RUNNER_ERROR',
        message: error instanceof Error ? error.message : String(error),
      });
    }
    run.finishedAt = now;
    run.status = 'failed';
    writeRun(baseDir, run);
  } finally {
    ACTIVE.delete(run.id);
  }
}

/**
 * 创建矩阵运行并立即返回；后台按目标串行执行。
 *
 * 测试可注入 detectBrowser 替换浏览器探测；正常 HTTP / MCP 路径不暴露该参数。
 */
export function startMatrixRun({
  baseDir,
  project,
  request,
  detectBrowser,
  deviceCatalog = playwrightDevices,
}) {
  if (!project?.id || !project?.dir) {
    fail('项目不存在', 404, 'MATRIX_PROJECT_NOT_FOUND');
  }
  if (!fs.existsSync(project.dir) || !fs.statSync(project.dir).isDirectory()) {
    fail('项目目录不存在，请先重新指定项目目录', 400, 'MATRIX_PROJECT_DIR_MISSING');
  }
  const normalized = normalizeMatrixRequest({ ...request, projectId: project.id }, deviceCatalog);
  for (const active of ACTIVE.values()) {
    if (active.projectId === normalized.projectId) {
      fail('该项目已有矩阵运行，请等待完成或先停止', 409, 'MATRIX_PROJECT_BUSY');
    }
  }
  if (normalized.file) {
    const fileAbs = path.resolve(project.dir, normalized.file);
    if (!fileAbs.startsWith(`${path.resolve(project.dir)}${path.sep}`) || !fs.existsSync(fileAbs)) {
      fail('测试文件不存在或不在项目目录内', 400, 'MATRIX_FILE_NOT_FOUND');
    }
  }
  const now = new Date().toISOString();
  const id = `mx_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
  const baseConfig = findPlaywrightConfig(project.dir);
  const run = {
    version: MATRIX_STORE_VERSION,
    contractVersion: MATRIX_CONTRACT_VERSION,
    id,
    projectId: project.id,
    projectName: limitedText(project.name, 160),
    framework: limitedText(project.framework, 40),
    createdAt: now,
    startedAt: now,
    finishedAt: '',
    status: 'running',
    stopRequested: false,
    file: normalized.file,
    grep: normalized.grep,
    timeoutMs: normalized.timeoutMs,
    profileIds: normalized.profileIds,
    targets: normalized.targets,
    results: normalized.targets.map(targetResult),
    summary: null,
    analysis: null,
  };
  writeRun(baseDir, run);
  ACTIVE.set(id, {
    projectId: project.id,
    stopRequested: false,
    child: null,
    killTimer: null,
    baseConfig,
    detectBrowser: typeof detectBrowser === 'function' ? detectBrowser : null,
  });
  queueMicrotask(() => {
    void executeMatrixRun(baseDir, project, run, deviceCatalog);
  });
  return {
    run: matrixRunSummary(run),
  };
}

export function stopMatrixRun(baseDir, runId) {
  const id = limitedText(runId, 80);
  if (!id) fail('缺少 runId', 400, 'MATRIX_RUN_ID_REQUIRED');
  const entry = ACTIVE.get(id);
  if (!entry) {
    const run = readRunFile(baseDir, id);
    if (!run) fail('矩阵运行记录不存在', 404, 'MATRIX_RUN_NOT_FOUND');
    return { stopped: false, run: matrixRunSummary(run) };
  }
  entry.stopRequested = true;
  if (entry.child) {
    killChild(entry.child, 'SIGTERM');
    entry.killTimer = setTimeout(() => {
      if (entry.child) killChild(entry.child, 'SIGKILL');
    }, 1500);
    entry.killTimer.unref?.();
  }
  const run = readRunFile(baseDir, id);
  if (run) {
    run.stopRequested = true;
    for (const result of run.results) {
      if (result.status === 'running') {
        result.diagnostics.push({
          code: 'MATRIX_STOP_REQUESTED',
          message: '已请求停止当前目标。',
        });
      }
    }
    writeRun(baseDir, run);
  }
  return { stopped: true, run: matrixRunSummary(run || getMatrixRun(baseDir, id)) };
}

export function stopAllMatrixRuns() {
  for (const entry of ACTIVE.values()) {
    entry.stopRequested = true;
    if (!entry.child) continue;
    killChild(entry.child, 'SIGTERM');
  }
}

function resultsByTarget(run) {
  return new Map((run?.results || []).map((result) => [result.targetId, result]));
}

function compareTargetTests(baseline, candidate) {
  if (
    ['blocked', 'timed_out', 'stopped', 'skipped', 'pending', 'running'].includes(
      baseline?.status,
    ) ||
    ['blocked', 'timed_out', 'stopped', 'skipped', 'pending', 'running'].includes(candidate?.status)
  ) {
    return [];
  }
  const before = testOutcomeMap(baseline);
  const after = testOutcomeMap(candidate);
  const keys = new Set([...before.keys(), ...after.keys()]);
  const changes = [];
  for (const key of keys) {
    const oldTest = before.get(key);
    const newTest = after.get(key);
    const oldFailed = oldTest?.status === 'failed';
    const newFailed = newTest?.status === 'failed';
    let classification = '';
    if (oldFailed && !newFailed) classification = newTest ? 'recovered' : 'removed_failure';
    else if (!oldFailed && newFailed) classification = oldTest ? 'regressed' : 'new_failure';
    else if (oldFailed && newFailed) classification = 'still_failing';
    if (!classification) continue;
    changes.push({
      targetId: candidate?.targetId || baseline?.targetId || '',
      key,
      title: newTest?.title || oldTest?.title || '',
      file: newTest?.file || oldTest?.file || '',
      classification,
      baselineStatus: oldTest?.status || 'missing',
      candidateStatus: newTest?.status || 'missing',
    });
  }
  return changes;
}

/** 比较两次矩阵运行，输出目标变化与逐用例恢复 / 回归 / 持续失败。 */
export function compareMatrixRuns(baseline, candidate) {
  if (!validRun(baseline) || !validRun(candidate)) {
    fail('矩阵比较需要有效的 baseline 与 candidate 运行记录', 400, 'MATRIX_COMPARE_INVALID');
  }
  const before = resultsByTarget(baseline);
  const after = resultsByTarget(candidate);
  const ids = [...new Set([...before.keys(), ...after.keys()])];
  const targetChanges = [];
  const testTransitions = [];
  for (const id of ids) {
    const oldResult = before.get(id);
    const newResult = after.get(id);
    if (!oldResult || !newResult) {
      targetChanges.push({
        targetId: id,
        name: newResult?.name || oldResult?.name || id,
        browser: newResult?.browser || oldResult?.browser || '',
        classification: oldResult ? 'removed_target' : 'added_target',
        baselineStatus: oldResult?.status || 'missing',
        candidateStatus: newResult?.status || 'missing',
        configurationChanged: false,
      });
      continue;
    }
    const changed = oldResult.fingerprint !== newResult.fingerprint;
    targetChanges.push({
      targetId: id,
      name: newResult.name,
      browser: newResult.browser,
      classification: changed
        ? 'configuration_changed'
        : oldResult.status !== newResult.status
          ? 'status_changed'
          : 'unchanged',
      baselineStatus: oldResult.status,
      candidateStatus: newResult.status,
      configurationChanged: changed,
      baselineFingerprint: oldResult.fingerprint,
      candidateFingerprint: newResult.fingerprint,
    });
    testTransitions.push(...compareTargetTests(oldResult, newResult));
  }
  const countTransition = (name) =>
    testTransitions.filter((transition) => transition.classification === name).length;
  const countTarget = (name) =>
    targetChanges.filter((target) => target.classification === name).length;
  return {
    contractVersion: MATRIX_CONTRACT_VERSION,
    baseline: {
      id: baseline.id,
      status: baseline.status,
      createdAt: baseline.createdAt,
      file: baseline.file,
      grep: baseline.grep,
    },
    candidate: {
      id: candidate.id,
      status: candidate.status,
      createdAt: candidate.createdAt,
      file: candidate.file,
      grep: candidate.grep,
    },
    summary: {
      addedTargets: countTarget('added_target'),
      removedTargets: countTarget('removed_target'),
      changedTargets: countTarget('configuration_changed') + countTarget('status_changed'),
      regressedTests: countTransition('regressed'),
      newFailureTests: countTransition('new_failure'),
      recoveredTests: countTransition('recovered'),
      removedFailureTests: countTransition('removed_failure'),
      stillFailingTests: countTransition('still_failing'),
    },
    targetChanges,
    testTransitions,
  };
}

export function matrixContractSummary() {
  return {
    version: MATRIX_CONTRACT_VERSION,
    browsers: [...MATRIX_BROWSERS],
    runStates: [...MATRIX_RUN_STATES],
    targetStates: [...MATRIX_TARGET_STATES],
    profiles: RAW_PROFILES.map((profile) => ({
      id: profile.id,
      targets: profile.targets.map((target) => target.id),
    })),
    comparisonClassifications: [
      'added_target',
      'removed_target',
      'configuration_changed',
      'status_changed',
      'unchanged',
    ],
    testTransitionClassifications: [
      'regressed',
      'new_failure',
      'recovered',
      'removed_failure',
      'still_failing',
    ],
  };
}
