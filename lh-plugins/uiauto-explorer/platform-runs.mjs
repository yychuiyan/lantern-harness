import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { resolveOracleCredential } from '../../builtin/oracle/credential-resolver.mjs';
import { enqueueQueueTask, getQueueTask, requestQueueCancel } from '../../builtin/queue/client.mjs';
import { spaceLocalFile } from '../../builtin/session/space-layout.mjs';
import { guardCredentialExecution } from '../credential-governance/service.mjs';
import { createAppiumAdapter } from './appium-adapter.mjs';
import { openMiniProgramAdapter } from './miniprogram-adapter.mjs';

export const PLATFORM_RUN_VERSION = 1;
export const PLATFORM_BATCH_VERSION = 1;
export const PLATFORM_RUN_STATES = Object.freeze([
  'queued',
  'running',
  'cancelling',
  'passed',
  'pending_confirmation',
  'failed',
  'blocked',
  'cancelled',
  'interrupted',
]);
const TERMINAL = new Set([
  'passed',
  'pending_confirmation',
  'failed',
  'blocked',
  'cancelled',
  'interrupted',
]);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const SENSITIVE_KEY =
  /(?:password|passwd|pwd|token|api[-_]?key|secret|authorization|cookie|credential|private[-_]?key)/i;

function fail(message, statusCode = 400, code = 'PLATFORM_RUN_INVALID') {
  throw Object.assign(new Error(message), { statusCode, code });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function safeId(value, label = 'ID') {
  const id = clean(value, 160);
  if (!SAFE_ID.test(id)) fail(`${label} 不合法`);
  return id;
}

function cloneJson(value, depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('配置不能包含非有限数值');
    return value;
  }
  if (value === undefined) return null;
  if (depth > 12) fail('配置嵌套层级过深');
  if (Array.isArray(value)) return value.map((item) => cloneJson(item, depth + 1));
  if (!value || typeof value !== 'object') fail('配置只允许 JSON 数据');
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      key === '__proto__' ||
      key === 'constructor' ||
      key === 'prototype' ||
      SENSITIVE_KEY.test(key)
    ) {
      fail(`配置不允许敏感字段 ${key}`);
    }
    result[key] = cloneJson(item, depth + 1);
  }
  return result;
}

function runPaths(root) {
  const base = spaceLocalFile(path.resolve(root), 'uiauto', 'platform-runs');
  return {
    base,
    runs: path.join(base, 'runs'),
    batches: path.join(base, 'batches'),
    evidence: path.join(base, 'evidence'),
  };
}

function runFile(root, id) {
  return path.join(runPaths(root).runs, `${safeId(id, '运行 ID')}.json`);
}

function batchFile(root, id) {
  return path.join(runPaths(root).batches, `${safeId(id, '批次 ID')}.json`);
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function saveRun(root, run) {
  run.updatedAt = new Date().toISOString();
  writeJsonAtomic(runFile(root, run.id), run);
  return run;
}

function saveBatch(root, batch) {
  batch.updatedAt = new Date().toISOString();
  writeJsonAtomic(batchFile(root, batch.id), batch);
  return batch;
}

function listJson(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJson(path.join(directory, name)))
    .filter(Boolean);
}

function defaultActions(implementation) {
  return implementation === 'appium'
    ? ['tap', 'input', 'clear', 'back', 'snapshot', 'screenshot']
    : ['tap', 'input', 'clear', 'scroll', 'back', 'snapshot', 'screenshot'];
}

function normalizeTarget(input = {}) {
  const implementation = clean(input.implementation, 80);
  if (!['appium', 'miniprogram-automator'].includes(implementation)) {
    fail('平台运行只支持 appium 或 miniprogram-automator');
  }
  const allowedActions = [
    ...new Set(
      (Array.isArray(input.allowedActions) && input.allowedActions.length
        ? input.allowedActions
        : defaultActions(implementation)
      )
        .map((item) => clean(item, 40))
        .filter(Boolean),
    ),
  ].slice(0, 20);
  const config =
    implementation === 'appium'
      ? {
          serverUrl: clean(input.serverUrl, 2000),
          capabilities: cloneJson(input.capabilities || {}),
          timeoutMs: Math.max(100, Math.min(60_000, Number(input.timeoutMs) || 10_000)),
        }
      : {
          wsEndpoint: clean(input.wsEndpoint, 2000),
          projectPath: clean(input.projectPath, 2000),
          cliPath: clean(input.cliPath, 2000),
          port: Math.max(1, Math.min(65_535, Math.trunc(Number(input.port) || 9420))),
          trustProject: input.trustProject === true,
        };
  const material =
    implementation === 'appium'
      ? [implementation, config.serverUrl, config.capabilities]
      : [implementation, config.wsEndpoint, config.projectPath, config.port];
  const targetKey = crypto
    .createHash('sha256')
    .update(JSON.stringify(material))
    .digest('hex')
    .slice(0, 20);
  return {
    implementation,
    platform: implementation === 'appium' ? 'native-app' : 'mini-program',
    allowedActions,
    config,
    targetKey,
  };
}

function publicTarget(target) {
  if (target.implementation === 'appium') {
    let origin = '';
    try {
      origin = target.config.serverUrl ? new URL(target.config.serverUrl).origin : '';
    } catch {
      origin = '';
    }
    return {
      implementation: target.implementation,
      platform: target.platform,
      allowedActions: [...target.allowedActions],
      targetKey: target.targetKey,
      serverOrigin: origin,
    };
  }
  return {
    implementation: target.implementation,
    platform: target.platform,
    allowedActions: [...target.allowedActions],
    targetKey: target.targetKey,
    transport: target.config.wsEndpoint ? 'websocket' : 'devtools-launch',
  };
}

function normalizePlan(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 50) {
    fail('plan 必须包含 1-50 个步骤');
  }
  const ids = new Set();
  return input.map((raw, index) => {
    const id = safeId(raw?.id || `step_${index + 1}`, '步骤 ID');
    if (ids.has(id)) fail(`步骤 ID 重复：${id}`);
    ids.add(id);
    const type = clean(raw?.type, 40);
    if (!['snapshot', 'screenshot', 'action', 'assert_text'].includes(type)) {
      fail(`不支持的平台步骤类型：${type}`);
    }
    if (type === 'assert_text') {
      const expected = clean(raw?.expected, 500);
      if (!expected) fail(`步骤 ${id} 缺少断言文本 expected`);
      return { id, type, title: clean(raw?.title, 200), expected, status: 'pending' };
    }
    if (type !== 'action') {
      return { id, type, title: clean(raw?.title, 200), status: 'pending' };
    }
    const action = clean(raw?.action, 40);
    if (!action) fail(`步骤 ${id} 缺少 action`);
    const source = raw?.input && typeof raw.input === 'object' ? raw.input : raw;
    const inputValue = {};
    for (const key of [
      'locator',
      'selector',
      'url',
      'top',
      'durationMs',
      'startX',
      'startY',
      'endX',
      'endY',
      'appId',
      'delta',
    ]) {
      if (source[key] !== undefined) inputValue[key] = cloneJson(source[key]);
    }
    let textRef = '';
    if (action === 'input') {
      if (source.text !== undefined) {
        fail('平台运行不能保存明文 input.text；请改用 textRef="env:变量名"');
      }
      textRef = clean(source.textRef || raw?.textRef, 220);
      if (
        !/^(?:env:[A-Z][A-Z0-9_]{1,95}|secret:[A-Za-z0-9][A-Za-z0-9._:/@-]{0,159})$/.test(textRef)
      ) {
        fail('平台 input 步骤必须提供 env: 或 secret: textRef');
      }
    }
    return {
      id,
      type: 'action',
      title: clean(raw?.title || action, 200),
      action,
      input: inputValue,
      ...(textRef ? { textRef } : {}),
      status: 'pending',
    };
  });
}

function normalizeDraft(input = {}) {
  const target = normalizeTarget(input.target || input);
  const plan = normalizePlan(input.plan || input.steps);
  const lastAssertion = plan.findLastIndex((step) => step.type === 'assert_text');
  const lastAction = plan.findLastIndex((step) => step.type === 'action');
  if (lastAssertion >= 0 && lastAction > lastAssertion) fail('最后一个动作之后必须有业务断言');
  const caseKey = input.caseKey
    ? clean(input.caseKey, 160)
    : `${target.implementation}-${crypto.randomUUID().slice(0, 8)}`;
  if (!caseKey) fail('用例键不能为空');
  return {
    title: clean(input.title || `原生平台运行 · ${caseKey}`, 200),
    caseKey,
    projectId: clean(input.projectId || 'lantern', 240),
    environment: clean(input.environment || 'local', 120),
    version: clean(input.version, 200),
    roleId: clean(input.roleId || 'anonymous', 120),
    target,
    plan,
    resourceKeys: [`uiauto-platform:${target.targetKey}`],
  };
}

export function platformCaseId(targetOrRun, caseKey = '') {
  const target = targetOrRun?.target || targetOrRun;
  const key = caseKey || targetOrRun?.caseKey || 'case';
  return `platform:${target?.implementation || 'unknown'}:${key}`;
}

export function previewPlatformRun(input = {}) {
  const draft = normalizeDraft(input);
  return {
    version: PLATFORM_RUN_VERSION,
    target: publicTarget(draft.target),
    caseKey: draft.caseKey,
    caseId: platformCaseId(draft.target, draft.caseKey),
    title: draft.title,
    plan: structuredClone(draft.plan),
    resourceKeys: [...draft.resourceKeys],
    requiresRuntimeProbeAtExecution: true,
  };
}

function newRunRecord(draft, idempotencyKey, options = {}) {
  const createdAt = new Date().toISOString();
  return {
    version: PLATFORM_RUN_VERSION,
    id: `pr_${crypto.randomUUID().replaceAll('-', '')}`,
    idempotencyKey,
    batchId: options.batchId || '',
    runKind: options.runKind || 'standard',
    title: draft.title,
    caseKey: draft.caseKey,
    caseId: platformCaseId(draft.target, draft.caseKey),
    projectId: draft.projectId,
    environment: draft.environment,
    versionValue: draft.version,
    roleId: draft.roleId,
    target: structuredClone(draft.target),
    plan: structuredClone(draft.plan),
    steps: draft.plan.map((step) => ({
      id: step.id,
      type: step.type,
      title: step.title,
      action: step.action || '',
      status: 'pending',
    })),
    status: 'queued',
    progress: 0,
    currentStep: '',
    queueTaskId: '',
    evidence: [],
    cleanup: null,
    failureCategory: '',
    error: '',
    createdAt,
    startedAt: '',
    finishedAt: '',
    updatedAt: createdAt,
  };
}

function findRunByIdempotencyKey(root, idempotencyKey) {
  return listJson(runPaths(root).runs).find((run) => run.idempotencyKey === idempotencyKey) || null;
}

function publicEvidence(item) {
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    mediaType: item.mediaType,
    uri: item.uri,
    stepId: item.stepId || '',
    platformEvidenceKind: item.platformEvidenceKind || '',
    bytes: Number(item.bytes) || 0,
    sha256: item.sha256 || '',
    metadata: item.metadata && typeof item.metadata === 'object' ? { ...item.metadata } : {},
  };
}

export function publicPlatformRun(run) {
  return {
    version: run.version,
    id: run.id,
    jobId: run.queueTaskId ? `job_task_${run.queueTaskId}` : '',
    queueTaskId: run.queueTaskId || '',
    batchId: run.batchId || '',
    runKind: run.runKind || 'standard',
    title: run.title,
    caseKey: run.caseKey,
    caseId: run.caseId,
    projectId: run.projectId,
    environment: run.environment,
    versionValue: run.versionValue || '',
    roleId: run.roleId,
    target: publicTarget(run.target),
    status: run.status,
    progress: Number(run.progress) || 0,
    currentStep: run.currentStep || '',
    steps: Array.isArray(run.steps) ? structuredClone(run.steps) : [],
    evidence: (Array.isArray(run.evidence) ? run.evidence : []).map(publicEvidence),
    cleanup: run.cleanup ? structuredClone(run.cleanup) : null,
    failureCategory: run.failureCategory || '',
    error: run.error || '',
    durationMs: Number(run.durationMs) || 0,
    createdAt: run.createdAt,
    startedAt: run.startedAt || '',
    finishedAt: run.finishedAt || '',
    updatedAt: run.updatedAt,
    secretsReturned: false,
  };
}

function reconcile(root, input) {
  const run = structuredClone(input);
  // 历史版本只验证动作是否执行，不能当作业务断言通过。
  if (run.status === 'passed' && !run.plan?.some((step) => step.type === 'assert_text')) {
    run.status = 'pending_confirmation';
    run.error = '历史运行缺少业务断言，需重新验证';
    return run;
  }
  if (!run.queueTaskId || TERMINAL.has(run.status)) return run;
  const task = getQueueTask(root, run.queueTaskId);
  if (!task) return run;
  let changed = false;
  if (task.cancelRequested && ['queued', 'running'].includes(run.status)) {
    run.status = 'cancelling';
    changed = true;
  }
  if (task.state === 'running' && run.status === 'queued') {
    run.status = 'running';
    run.startedAt ||= task.startedAt || run.startedAt;
    changed = true;
  }
  if (task.state === 'cancelled') {
    run.status = 'cancelled';
    run.finishedAt ||= task.finishedAt || new Date().toISOString();
    run.error ||= '平台运行已取消';
    changed = true;
  } else if (['failed', 'blocked'].includes(task.state)) {
    run.status =
      task.lastError === 'lease_expired' && ['running', 'cancelling'].includes(run.status)
        ? 'interrupted'
        : task.state === 'blocked'
          ? 'blocked'
          : 'failed';
    run.error ||= task.lastError || '平台运行队列任务失败';
    run.failureCategory ||= run.status === 'interrupted' ? 'environment' : 'unknown';
    run.finishedAt ||= task.finishedAt || new Date().toISOString();
    changed = true;
  } else if (
    task.state === 'succeeded' &&
    ['queued', 'running', 'cancelling'].includes(run.status)
  ) {
    run.status = 'interrupted';
    run.failureCategory ||= 'unknown';
    run.error ||= '队列任务已结束，但平台运行没有完成结果写入';
    run.finishedAt ||= task.finishedAt || new Date().toISOString();
    changed = true;
  }
  if (changed) saveRun(root, run);
  return run;
}

export function readPlatformRun(root, id) {
  const stored = readJson(runFile(root, id));
  if (!stored?.id) fail('平台运行不存在', 404, 'PLATFORM_RUN_NOT_FOUND');
  const run = reconcile(root, stored);
  return run;
}

export function getPlatformRun(root, id) {
  return publicPlatformRun(readPlatformRun(root, id));
}

export function listPlatformRuns(root, options = {}) {
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 50));
  const offset = Math.max(0, Number(options.offset) || 0);
  const all = listJson(runPaths(root).runs)
    .map((run) => reconcile(root, run))
    .filter(
      (run) =>
        (!options.status || run.status === options.status) &&
        (!options.projectId || run.projectId === options.projectId) &&
        (!options.environment || run.environment === options.environment) &&
        (!options.caseKey || run.caseKey === options.caseKey),
    )
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  return {
    runs: all.slice(offset, offset + limit).map(publicPlatformRun),
    total: all.length,
    limit,
    offset,
    nextOffset: offset + Math.min(limit, all.length - offset) < all.length ? offset + limit : null,
  };
}

function enqueueRun(root, draft, idempotencyKey, options = {}) {
  const existing = findRunByIdempotencyKey(root, idempotencyKey);
  if (existing) {
    const current = reconcile(root, existing);
    return {
      run: current,
      task: current.queueTaskId ? getQueueTask(root, current.queueTaskId) : null,
      duplicate: true,
    };
  }
  let run = newRunRecord(draft, idempotencyKey, options);
  saveRun(root, run);
  try {
    const queued = enqueueQueueTask(root, {
      idempotencyKey: `platform-run:${run.id}`,
      kind: 'platform_run',
      resources: draft.resourceKeys,
      payload: { runId: run.id },
      projectId: draft.projectId,
      environment: draft.environment,
      role: draft.roleId,
      maxAttempts: 1,
    });
    run.queueTaskId = queued.task.id;
    saveRun(root, run);
    return { run, task: queued.task, duplicate: !queued.created };
  } catch (error) {
    run.status = 'blocked';
    run.failureCategory = 'environment';
    run.error = String(error?.message || error).slice(0, 1000);
    run.finishedAt = new Date().toISOString();
    saveRun(root, run);
    throw error;
  }
}

export function submitPlatformRun(root, input = {}) {
  const draft = normalizeDraft(input);
  const idempotencyKey =
    clean(input.idempotencyKey, 160) || `platform-ui-${crypto.randomUUID().replaceAll('-', '')}`;
  const existing = findRunByIdempotencyKey(root, idempotencyKey);
  if (!existing) {
    guardCredentialExecution(root, {
      executor: 'ui_automation',
      environment: input.credentialEnvironment || draft.environment,
      confirmCredentialUse: input.confirmCredentialUse === true,
    });
  }
  return enqueueRun(root, draft, idempotencyKey);
}

export function cancelPlatformRun(root, id) {
  const current = readPlatformRun(root, id);
  if (TERMINAL.has(current.status)) return publicPlatformRun(current);
  if (current.queueTaskId) requestQueueCancel(root, current.queueTaskId, '用户取消平台运行');
  current.status = 'cancelling';
  saveRun(root, current);
  return publicPlatformRun(current);
}

async function openRunAdapter(root, run, options = {}) {
  if (typeof options.adapterFactory === 'function') return options.adapterFactory(run.target, run);
  if (run.target.implementation === 'appium') {
    return createAppiumAdapter({
      ...run.target.config,
      allowedActions: run.target.allowedActions,
      fetchImpl: options.fetchImpl,
    });
  }
  return openMiniProgramAdapter({
    ...run.target.config,
    allowedActions: run.target.allowedActions,
    automator: options.automator,
    importImpl: options.importImpl,
    miniProgram: options.miniProgram,
    connection: options.connection,
  });
}

function evidenceId(step, index) {
  const suffix = clean(step.id, 60).replace(/[^A-Za-z0-9_-]/g, '_') || `step_${index + 1}`;
  return `ev_${index + 1}_${suffix}`.slice(0, 100);
}

function writeEvidenceFile(root, run, item, data) {
  const directory = path.join(runPaths(root).evidence, run.id);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const extension = item.kind === 'screenshot' ? 'png' : 'json';
  const file = path.join(directory, `${item.id}.${extension}`);
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, data, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
  }
  return `/__tb_uiauto/platform-runs/${encodeURIComponent(run.id)}/evidence/${encodeURIComponent(item.id)}`;
}

function screenshotEvidence(root, run, step, index, screenshot) {
  const bytes = Buffer.from(String(screenshot?.base64 || ''), 'base64');
  if (!bytes.length) fail('平台截图没有数据', 502, 'PLATFORM_SCREENSHOT_EMPTY');
  if (bytes.length > 16 * 1024 * 1024)
    fail('平台截图超过 16MB', 413, 'PLATFORM_SCREENSHOT_TOO_LARGE');
  const item = {
    id: evidenceId(step, index),
    kind: 'screenshot',
    title: `${step.title || step.id} 截图`,
    mediaType: screenshot?.mimeType || 'image/png',
    stepId: step.id,
    platformEvidenceKind: 'screenshot',
    bytes: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    metadata: { implementation: run.target.implementation, platform: run.target.platform },
  };
  item.uri = writeEvidenceFile(root, run, item, bytes);
  return item;
}

function snapshotEvidence(root, run, step, index, snapshot) {
  const payload = JSON.stringify(snapshot, null, 2);
  const bytes = Buffer.byteLength(payload);
  if (bytes > 4 * 1024 * 1024) fail('平台层级快照超过 4MB', 413, 'PLATFORM_SNAPSHOT_TOO_LARGE');
  const item = {
    id: evidenceId(step, index),
    kind: 'snapshot',
    title: `${step.title || step.id} 平台层级`,
    mediaType: 'application/json',
    stepId: step.id,
    platformEvidenceKind: clean(snapshot?.kind, 80) || 'snapshot',
    bytes,
    sha256: crypto.createHash('sha256').update(payload).digest('hex'),
    metadata: {
      implementation: run.target.implementation,
      platform: run.target.platform,
      format: clean(snapshot?.format, 60) || 'json',
      truncated: snapshot?.truncated === true,
    },
  };
  item.uri = writeEvidenceFile(root, run, item, payload);
  return item;
}

function classifyPlatformFailure(error) {
  const code = String(error?.code || '');
  const message = String(error?.message || error || '');
  if (
    /RUNTIME|UNAVAILABLE|NOT_PROBED|BLOCKED|REQUIRED|LOCAL_|NOT_READY/.test(code) ||
    /不可用|未配置|只允许回环|未在 allowedActions/.test(message)
  ) {
    return { status: 'blocked', category: 'environment' };
  }
  if (
    /ELEMENT|LOCATOR|NOT_FOUND|NOT_UNIQUE/.test(code.toUpperCase()) ||
    /元素不存在|找不到目标元素|定位.*失败|not found/i.test(message)
  ) {
    return { status: 'failed', category: 'locator' };
  }
  if (/TIMEOUT|ABORT/.test(code) || /timeout|timed out/i.test(message)) {
    return { status: 'failed', category: 'environment' };
  }
  return { status: 'failed', category: 'unknown' };
}

async function closeRunAdapter(run, adapter) {
  if (!adapter) return;
  try {
    const result = await adapter.close?.();
    run.cleanup = {
      closed: result?.closed !== false,
      status:
        result?.cleanup ||
        (result?.closed === false ? 'failed' : result?.alreadyClosed ? 'already_closed' : 'ok'),
      errorCode: result?.errorCode || '',
      at: new Date().toISOString(),
    };
  } catch (error) {
    run.cleanup = {
      closed: false,
      status: 'failed',
      errorCode: clean(error?.code || 'PLATFORM_CLEANUP_FAILED', 80),
      at: new Date().toISOString(),
    };
  }
}

async function report(context, run, percent, phase, message) {
  await context.reportProgress?.({
    progress: percent,
    phase,
    message: `${message} · ${run.title}`,
  });
}

export async function runQueuedPlatformRun(root, task, context = {}, options = {}) {
  const runId = clean(task?.payload?.runId, 80);
  const stored = runId ? readJson(runFile(root, runId)) : null;
  if (!stored?.id) {
    return {
      state: 'blocked',
      error: '平台运行记录不存在',
      result: { runId, status: 'blocked', evidence: [] },
    };
  }
  if (TERMINAL.has(stored.status)) {
    return {
      state: stored.status === 'blocked' ? 'blocked' : 'succeeded',
      result: {
        runId: stored.id,
        status: stored.status,
        evidence: (stored.evidence || []).map(publicEvidence),
        duplicate: true,
      },
    };
  }
  if (typeof options.isolationGate === 'function') {
    const gate = await options.isolationGate(stored);
    if (Array.isArray(gate) && gate.length) {
      stored.status = 'blocked';
      stored.failureCategory = 'data';
      stored.error = `平台用例已隔离：${gate[0].reason || gate[0].category || '隔离中'}`;
      stored.finishedAt = new Date().toISOString();
      saveRun(root, stored);
      return {
        state: 'blocked',
        error: stored.error,
        result: { runId: stored.id, status: 'blocked', evidence: [] },
      };
    }
  }
  const run = {
    ...stored,
    status: 'running',
    startedAt: stored.startedAt || new Date().toISOString(),
    finishedAt: '',
    error: '',
    failureCategory: '',
    evidence: [],
    cleanup: null,
    steps: stored.plan.map((step) => ({
      id: step.id,
      type: step.type,
      title: step.title || step.action || step.id,
      action: step.action || '',
      status: 'pending',
    })),
  };
  saveRun(root, run);
  let adapter = null;
  await report(context, run, 0, 'starting', '开始平台运行');
  try {
    adapter = await openRunAdapter(root, run, options);
    for (const [index, step] of run.plan.entries()) {
      if (context.signal?.aborted) {
        const reason =
          context.signal.reason ||
          Object.assign(new Error('平台运行已取消'), { code: 'PLATFORM_RUN_CANCELLED' });
        throw reason;
      }
      const entry = run.steps[index];
      run.currentStep = step.id;
      entry.status = 'running';
      entry.startedAt = new Date().toISOString();
      run.progress = Math.round((index / Math.max(1, run.plan.length)) * 100);
      saveRun(root, run);
      await report(
        context,
        run,
        run.progress,
        step.type,
        `执行步骤 ${index + 1}/${run.plan.length}`,
      );
      if (step.type === 'snapshot' || step.type === 'assert_text') {
        const snapshot = await adapter.snapshot();
        const item = snapshotEvidence(root, run, step, index, snapshot);
        run.evidence.push(item);
        entry.evidenceId = item.id;
        entry.evidenceKind = item.platformEvidenceKind;
        entry.bytes = item.bytes;
        if (step.type === 'assert_text') {
          if (snapshot?.truncated) {
            fail('平台快照已截断，无法可靠判定断言', 409, 'PLATFORM_ASSERT_BLOCKED');
          }
          const text =
            snapshot?.kind === 'ui-hierarchy'
              ? [
                  ...String(snapshot.content || '').matchAll(
                    /(?:^|\s)(?:text|label|content-desc|name|value)="([^"]*)"/g,
                  ),
                ]
                  .map((match) =>
                    match[1]
                      .replaceAll('&quot;', '"')
                      .replaceAll('&apos;', "'")
                      .replaceAll('&lt;', '<')
                      .replaceAll('&gt;', '>')
                      .replaceAll('&amp;', '&'),
                  )
                  .join('\n')
              : Array.isArray(snapshot?.nodes)
                ? snapshot.nodes.map((node) => String(node.text || '')).join('\n')
                : '';
          if (!text.includes(step.expected)) {
            fail('平台页面未包含预期文本', 409, 'PLATFORM_ASSERT_FAILED');
          }
          entry.result = { assertion: 'text_contains', passed: true };
        }
      } else if (step.type === 'screenshot') {
        const screenshot = await adapter.screenshot();
        const item = screenshotEvidence(root, run, step, index, screenshot);
        run.evidence.push(item);
        entry.evidenceId = item.id;
        entry.evidenceKind = 'screenshot';
        entry.bytes = item.bytes;
        entry.sha256 = item.sha256;
      } else {
        const input = structuredClone(step.input || {});
        if (step.action === 'input') {
          input.text = String(resolveOracleCredential(root, step.textRef));
        }
        const result = await adapter.action({ ...input, action: step.action });
        if (result?.ok === false) fail('平台动作返回失败', 409, 'PLATFORM_ACTION_FAILED');
        entry.result = cloneJson({
          action: result?.action || step.action,
          ok: result?.ok !== false,
          locator: result?.locator || null,
          selector: result?.selector || '',
          appId: result?.appId || '',
        });
      }
      entry.status = 'passed';
      entry.finishedAt = new Date().toISOString();
      run.progress = Math.round(((index + 1) / Math.max(1, run.plan.length)) * 100);
      saveRun(root, run);
    }
    await closeRunAdapter(run, adapter);
    adapter = null;
    run.status =
      run.cleanup?.closed === false
        ? 'blocked'
        : run.plan.some((step) => step.type === 'assert_text')
          ? 'passed'
          : 'pending_confirmation';
    run.failureCategory = run.status === 'blocked' ? 'environment' : '';
    run.error = run.status === 'blocked' ? '平台会话清理失败' : '';
    run.progress = 100;
    run.currentStep = '';
    run.finishedAt = new Date().toISOString();
    run.durationMs = Math.max(0, Date.parse(run.finishedAt) - Date.parse(run.startedAt));
    saveRun(root, run);
    await report(
      context,
      run,
      100,
      'completed',
      `平台运行${run.status === 'passed' ? '通过' : run.status === 'pending_confirmation' ? '完成，待确认' : '被阻断'}`,
    );
    return {
      state: run.status === 'blocked' ? 'blocked' : 'succeeded',
      ...(run.error ? { error: run.error } : {}),
      result: { runId: run.id, status: run.status, evidence: run.evidence.map(publicEvidence) },
    };
  } catch (error) {
    await closeRunAdapter(run, adapter);
    adapter = null;
    const cancelled =
      context.signal?.aborted ||
      error?.code === 'PLATFORM_RUN_CANCELLED' ||
      error?.code === 'QUEUE_CANCELLED';
    const leaseLost = context.signal?.reason?.code === 'LEASE_LOST' || error?.code === 'LEASE_LOST';
    if (cancelled) {
      run.status = 'cancelled';
      run.failureCategory = 'environment';
      run.error = '平台运行已取消';
    } else if (leaseLost) {
      run.status = 'interrupted';
      run.failureCategory = 'environment';
      run.error = '平台运行租约失效，客户端会话可能仍需回收';
    } else {
      const classified = classifyPlatformFailure(error);
      run.status = classified.status;
      run.failureCategory = classified.category;
      run.error = clean(error?.message || error, 1000);
    }
    const failedStep = run.steps.find((step) => step.status === 'running');
    if (failedStep) {
      failedStep.status = 'failed';
      failedStep.error = clean(error?.code || '', 80);
      failedStep.finishedAt = new Date().toISOString();
    }
    run.currentStep = '';
    run.finishedAt = new Date().toISOString();
    run.durationMs = Math.max(0, Date.parse(run.finishedAt) - Date.parse(run.startedAt));
    if (run.cleanup?.closed === false) {
      run.status = 'blocked';
      run.failureCategory = 'environment';
      run.error = `${run.error}${run.error ? '；' : ''}平台会话清理失败`;
    }
    saveRun(root, run);
    await report(context, run, 100, run.status, `平台运行${run.status}`);
    if (cancelled || leaseLost) throw context.signal?.reason || error;
    return {
      state: run.status === 'blocked' ? 'blocked' : 'succeeded',
      error: run.error,
      result: { runId: run.id, status: run.status, evidence: run.evidence.map(publicEvidence) },
    };
  }
}

function evidencePath(root, runId, evidenceIdValue) {
  const id = safeId(evidenceIdValue, '证据 ID');
  const run = readPlatformRun(root, runId);
  const item = run.evidence.find((evidence) => evidence.id === id);
  if (!item) fail('平台证据不存在', 404, 'PLATFORM_EVIDENCE_NOT_FOUND');
  const extension = item.kind === 'screenshot' ? 'png' : 'json';
  const file = path.join(runPaths(root).evidence, run.id, `${id}.${extension}`);
  if (!fs.existsSync(file)) fail('平台证据文件不存在', 404, 'PLATFORM_EVIDENCE_FILE_NOT_FOUND');
  return {
    file,
    mediaType: item.mediaType || (item.kind === 'screenshot' ? 'image/png' : 'application/json'),
  };
}

export function readPlatformRunEvidence(root, runId, evidenceIdValue) {
  const resolved = evidencePath(root, runId, evidenceIdValue);
  return {
    ...resolved,
    data: fs.readFileSync(resolved.file),
  };
}

function normalizeBatchCase(input, index, shared) {
  const raw = input && typeof input === 'object' ? input : {};
  return normalizeDraft({
    ...shared,
    ...raw,
    caseKey: raw.caseKey || `case-${index + 1}`,
    plan: raw.plan || raw.steps || shared.plan,
  });
}

function normalizeBatch(input = {}) {
  const casesInput = Array.isArray(input.cases) ? input.cases : [];
  if (casesInput.length < 1 || casesInput.length > 50) fail('平台批次 cases 必须包含 1-50 项');
  const shared = {
    target: input.target || input,
    projectId: input.projectId || 'lantern',
    environment: input.environment || 'local',
    version: input.version || '',
    roleId: input.roleId || 'anonymous',
    title: input.title || '平台自动化批次',
  };
  const cases = casesInput.map((item, index) => normalizeBatchCase(item, index, shared));
  const keys = new Set();
  for (const item of cases) {
    if (keys.has(item.caseKey)) fail(`平台批次 caseKey 重复：${item.caseKey}`);
    keys.add(item.caseKey);
  }
  return { ...shared, target: cases[0].target, cases };
}

function batchSummary(items = []) {
  const count = (status) => items.filter((item) => item.status === status).length;
  return {
    total: items.length,
    passed: count('passed'),
    failed: count('failed'),
    blocked: count('blocked'),
    cancelled: count('cancelled'),
    interrupted: count('interrupted'),
    pendingConfirmation: count('pending_confirmation'),
    running: count('running') + count('cancelling'),
    queued: count('queued'),
  };
}

function reconcileBatch(root, input) {
  const batch = structuredClone(input);
  batch.items = (batch.items || []).map((item) => {
    const stored = item.runId ? readJson(runFile(root, item.runId)) : null;
    const run = stored?.id ? reconcile(root, stored) : null;
    return {
      ...item,
      status: run?.status || item.status || 'queued',
      failureCategory: run?.failureCategory || '',
      error: run?.error || '',
      evidenceCount: Array.isArray(run?.evidence) ? run.evidence.length : 0,
      finishedAt: run?.finishedAt || '',
    };
  });
  batch.summary = batchSummary(batch.items);
  const active = batch.summary.running + batch.summary.queued;
  if (batch.cancelRequested && active === 0 && batch.summary.cancelled === batch.items.length) {
    batch.status = 'cancelled';
  } else if (active === 0) {
    batch.status = 'completed';
  } else if (batch.items.some((item) => ['running', 'cancelling'].includes(item.status))) {
    batch.status = 'running';
  } else {
    batch.status = 'queued';
  }
  saveBatch(root, batch);
  return batch;
}

export function previewPlatformBatch(input = {}) {
  const batch = normalizeBatch(input);
  return {
    version: PLATFORM_BATCH_VERSION,
    target: publicTarget(batch.target),
    title: batch.title,
    cases: batch.cases.map((item) => ({
      caseKey: item.caseKey,
      caseId: platformCaseId(item.target, item.caseKey),
      title: item.title,
      plan: structuredClone(item.plan),
    })),
    resourceKeys: [...new Set(batch.cases.flatMap((item) => item.resourceKeys))],
    requiresRuntimeProbeAtExecution: true,
  };
}

function publicBatch(batch) {
  return {
    version: batch.version,
    id: batch.id,
    title: batch.title,
    status: batch.status,
    target: publicTarget(batch.target),
    projectId: batch.projectId,
    environment: batch.environment,
    versionValue: batch.versionValue || '',
    summary: { ...batch.summary },
    items: structuredClone(batch.items),
    createdAt: batch.createdAt,
    startedAt: batch.startedAt || '',
    finishedAt: batch.finishedAt || '',
    updatedAt: batch.updatedAt,
    secretsReturned: false,
  };
}

function findBatchByIdempotencyKey(root, idempotencyKey) {
  return (
    listJson(runPaths(root).batches).find((batch) => batch.idempotencyKey === idempotencyKey) ||
    null
  );
}

export function submitPlatformBatch(root, input = {}) {
  const normalized = normalizeBatch(input);
  const idempotencyKey =
    clean(input.idempotencyKey, 160) || `platform-batch-${crypto.randomUUID().replaceAll('-', '')}`;
  const existing = findBatchByIdempotencyKey(root, idempotencyKey);
  if (existing) {
    const current = reconcileBatch(root, existing);
    return { batch: publicBatch(current), duplicate: true };
  }
  guardCredentialExecution(root, {
    executor: 'ui_automation',
    environment: input.credentialEnvironment || normalized.environment,
    confirmCredentialUse: input.confirmCredentialUse === true,
  });
  const createdAt = new Date().toISOString();
  let batch = {
    version: PLATFORM_BATCH_VERSION,
    id: `pb_${crypto.randomUUID().replaceAll('-', '')}`,
    idempotencyKey,
    title: normalized.title,
    target: structuredClone(normalized.target),
    projectId: normalized.projectId,
    environment: normalized.environment,
    versionValue: normalized.version,
    status: 'queued',
    cancelRequested: false,
    items: [],
    summary: {},
    createdAt,
    updatedAt: createdAt,
  };
  const runs = [];
  try {
    for (const [index, draft] of normalized.cases.entries()) {
      const queued = enqueueRun(root, draft, `${idempotencyKey}:case:${index + 1}`, {
        batchId: batch.id,
      });
      const run = queued.run;
      runs.push({ runId: run.id, queueTaskId: run.queueTaskId, automationCaseId: run.caseId });
      batch.items.push({
        caseKey: draft.caseKey,
        caseId: run.caseId,
        title: draft.title,
        runId: run.id,
        queueTaskId: run.queueTaskId,
        jobId: run.queueTaskId ? `job_task_${run.queueTaskId}` : '',
        status: run.status,
        failureCategory: '',
        error: '',
        evidenceCount: 0,
        finishedAt: '',
      });
    }
    batch.summary = batchSummary(batch.items);
    batch = saveBatch(root, batch);
    return { batch: publicBatch(batch), duplicate: false };
  } catch (error) {
    for (const item of runs) {
      if (item.queueTaskId) requestQueueCancel(root, item.queueTaskId, '平台批次创建失败');
    }
    batch.status = 'error';
    batch.error = clean(error?.message || error, 1000);
    batch = saveBatch(root, batch);
    throw error;
  }
}

export function readPlatformBatch(root, id) {
  const batch = readJson(batchFile(root, id));
  if (!batch?.id) fail('平台批次不存在', 404, 'PLATFORM_BATCH_NOT_FOUND');
  return reconcileBatch(root, batch);
}

export function getPlatformBatch(root, id) {
  return publicBatch(readPlatformBatch(root, id));
}

export function listPlatformBatches(root, options = {}) {
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 50));
  const offset = Math.max(0, Number(options.offset) || 0);
  const all = listJson(runPaths(root).batches)
    .map((batch) => reconcileBatch(root, batch))
    .filter(
      (batch) =>
        (!options.status || batch.status === options.status) &&
        (!options.projectId || batch.projectId === options.projectId),
    )
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  return {
    batches: all.slice(offset, offset + limit).map(publicBatch),
    total: all.length,
    limit,
    offset,
    nextOffset: offset + Math.min(limit, all.length - offset) < all.length ? offset + limit : null,
  };
}

export function cancelPlatformBatch(root, id, input = {}) {
  const batch = readPlatformBatch(root, id);
  batch.cancelRequested = true;
  if (['completed', 'cancelled', 'error'].includes(batch.status)) return publicBatch(batch);
  for (const item of batch.items) {
    if (item.runId) cancelPlatformRun(root, item.runId);
  }
  batch.status = 'running';
  saveBatch(root, batch);
  return publicBatch(reconcileBatch(root, batch));
}

export function rerunPlatformRunForReview(root, sourceRunId, input = {}) {
  const source = readPlatformRun(root, sourceRunId);
  const idempotencyKey =
    clean(input.idempotencyKey, 160) || `platform-review:${source.id}:${crypto.randomUUID()}`;
  const draft = normalizeDraft({
    title: input.title || `${source.title} · 复核重跑`,
    caseKey: source.caseKey,
    projectId: source.projectId,
    environment: source.environment,
    version: source.versionValue || '',
    roleId: source.roleId,
    target: {
      ...source.target.config,
      implementation: source.target.implementation,
      allowedActions: source.target.allowedActions,
    },
    plan: source.plan,
  });
  const queued = enqueueRun(root, draft, idempotencyKey, {
    runKind: 'review',
    batchId: clean(input.reviewTaskId || '', 160)
      ? `platform-review:${clean(input.reviewTaskId, 160)}`
      : '',
  });
  return {
    run: publicPlatformRun(queued.run),
    task: queued.task,
    duplicate: queued.duplicate,
  };
}

export function loadPlatformExecutionRecords(root, options = {}) {
  return listJson(runPaths(root).runs)
    .map((run) => reconcile(root, run))
    .filter((run) => TERMINAL.has(run.status))
    .filter((run) => options.includeReview === true || run.runKind !== 'review')
    .map((run) => ({
      id: `platform:${run.id}`,
      automationCaseId: run.caseId,
      title: run.title,
      batchId: run.batchId || `platform-run:${run.id}`,
      rootBatchId: run.batchId || `platform-run:${run.id}`,
      parentBatchId: '',
      generation: 0,
      runKind: run.runKind || 'standard',
      runId: run.id,
      status: run.status,
      outcome: run.status,
      failureCategory: run.failureCategory || (run.status === 'failed' ? 'unknown' : ''),
      startedAt: run.startedAt || run.createdAt,
      finishedAt: run.finishedAt || run.updatedAt,
      durationMs: Number(run.durationMs) || 0,
      reportUrl: '',
      error: run.error || '',
      selfHeal: { count: 0 },
      selfHealEvents: [],
      locator: {
        measured: false,
        resolvedHits: 0,
        primaryHits: 0,
        fallbackHits: 0,
        unresolved: 0,
      },
      projectId: run.projectId || '',
      roleId: run.roleId || '',
      environment: run.environment || '',
      version: run.versionValue || '',
      iterationFile: '',
      tag: run.target?.implementation || '',
      platform: run.target?.platform || '',
      platformImplementation: run.target?.implementation || '',
      platformRunId: run.id,
      platformBatchId: run.batchId || '',
    }));
}
