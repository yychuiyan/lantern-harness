import crypto from 'node:crypto';

import { requireOracleId } from './contracts.mjs';

export const FIXTURE_LEDGER_VERSION = 1;
export const CLEANUP_ACTIONS = Object.freeze(['delete', 'http', 'sql', 'file', 'custom']);
export const CLEANUP_ENTRY_STATUSES = Object.freeze([
  'pending',
  'running',
  'succeeded',
  'compensated',
  'failed',
  'blocked',
]);

function text(value, label, max = 200) {
  const result = String(value ?? '').trim();
  if (!result || result.length > max || /[\u0000-\u001f\u007f]/.test(result)) {
    throw new Error(`${label} 不合法`);
  }
  return result;
}

function slug(value, fallback = 'scope') {
  const result = String(value || '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 16)
    .toLowerCase();
  return result || fallback;
}

function cloneJson(value, depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('清理参数不能包含非有限数值');
    return value;
  }
  if (value === undefined) return undefined;
  if (depth > 10) throw new Error('清理参数嵌套层级过深');
  if (Array.isArray(value)) return value.map((item) => cloneJson(item, depth + 1));
  if (!value || typeof value !== 'object') throw new Error('清理参数只允许 JSON 数据');
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error('清理参数字段名不合法');
    }
    if (/(?:password|passwd|token|api[-_]?key|secret|authorization|cookie|credential)/i.test(key)) {
      throw new Error('清理账本不能保存明文凭证');
    }
    if (item !== undefined) result[key] = cloneJson(item, depth + 1);
  }
  return result;
}

/**
 * 命名空间由项目、运行与稳定哈希组成；中文等项目名不会产生空命名空间。
 */
export function createFixtureNamespace(input = {}) {
  const projectId = text(input.projectId, '项目 ID', 240);
  const runId = text(input.runId, '运行 ID', 240);
  const digest = crypto.createHash('sha256').update(`${projectId}\u0000${runId}`).digest('hex');
  const name = [
    'lt',
    slug(projectId, 'project'),
    slug(runId, 'run').slice(0, 10),
    digest.slice(0, 12),
  ].join('_');
  return Object.freeze({
    version: 1,
    projectId,
    runId,
    key: digest.slice(0, 16),
    name,
  });
}

export function createFixtureIdFactory(namespace, startAt = 0) {
  if (!namespace?.key || !namespace?.name) throw new Error('测试数据命名空间不合法');
  let sequence = Math.max(0, Math.floor(Number(startAt) || 0));
  return {
    next(kind = 'record', hint = '') {
      sequence += 1;
      const kindPart = slug(kind, 'record');
      const hintPart = slug(hint, '');
      const suffix = hintPart ? `_${hintPart}` : '';
      return `fx_${namespace.key.slice(0, 8)}_${sequence.toString(36)}_${kindPart}${suffix}`.slice(
        0,
        120,
      );
    },
    position: () => sequence,
  };
}

function normalizeAction(input, label) {
  if (!input || typeof input !== 'object') throw new Error(`${label} 不合法`);
  const action = String(input.action || '');
  if (!CLEANUP_ACTIONS.includes(action)) throw new Error(`${label} 动作不合法`);
  return {
    action,
    providerId: requireOracleId(input.providerId, `${label} Provider ID`),
    target: cloneJson(input.target || {}),
  };
}

export function createFixtureLedger(input = {}, now = new Date()) {
  const namespace = input.namespace;
  if (!namespace?.name || !namespace?.key) throw new Error('测试数据命名空间不合法');
  const runId = text(input.runId || namespace.runId, '运行 ID', 240);
  if (runId !== namespace.runId) throw new Error('运行 ID 与命名空间不一致');
  const time = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(time.getTime())) throw new Error('清理账本创建时间不合法');
  return {
    version: FIXTURE_LEDGER_VERSION,
    runId,
    namespace: { ...namespace },
    createdAt: time.toISOString(),
    updatedAt: time.toISOString(),
    nextSeq: 1,
    entries: [],
  };
}

export function registerFixtureResource(ledger, input = {}, now = new Date()) {
  if (!ledger || ledger.version !== FIXTURE_LEDGER_VERSION || !Array.isArray(ledger.entries)) {
    throw new Error('清理账本不合法');
  }
  const providerId = requireOracleId(input.providerId, 'Provider ID');
  const resourceType = requireOracleId(input.resourceType, '资源类型');
  const resourceId = text(input.resourceId, '资源 ID', 300);
  if (
    ledger.entries.some(
      (entry) =>
        entry.providerId === providerId &&
        entry.resourceType === resourceType &&
        entry.resourceId === resourceId,
    )
  ) {
    throw new Error('同一资源已经登记清理账本');
  }
  const time = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(time.getTime())) throw new Error('清理账本更新时间不合法');
  const seq = ledger.nextSeq;
  const entry = {
    id: input.id ? requireOracleId(input.id, '清理项 ID') : `cleanup_${seq}`,
    seq,
    providerId,
    resourceType,
    resourceId,
    cleanup: normalizeAction(input.cleanup, '清理动作'),
    compensation: input.compensation ? normalizeAction(input.compensation, '补偿动作') : null,
    status: 'pending',
    attempts: 0,
    createdAt: time.toISOString(),
    updatedAt: time.toISOString(),
    completedAt: '',
    lastError: null,
    compensationError: null,
  };
  if (ledger.entries.some((item) => item.id === entry.id)) throw new Error('清理项 ID 已存在');
  ledger.entries.push(entry);
  ledger.nextSeq = seq + 1;
  ledger.updatedAt = time.toISOString();
  return structuredClone(entry);
}

export function restoreFixtureLedger(snapshot) {
  if (
    !snapshot ||
    snapshot.version !== FIXTURE_LEDGER_VERSION ||
    !Array.isArray(snapshot.entries) ||
    !snapshot.namespace?.name
  ) {
    throw new Error('清理账本快照不合法');
  }
  const ledger = structuredClone(snapshot);
  for (const entry of ledger.entries) {
    if (entry.status === 'running') {
      entry.status = 'pending';
      entry.lastError = {
        class: 'execution_interrupted',
        message: '上一次清理在执行中中断，恢复后重新执行',
        retryable: true,
      };
    }
  }
  return ledger;
}

function failure(error, timmedOut, aborted) {
  return {
    class: aborted ? 'execution_interrupted' : timmedOut ? 'cleanup_timeout' : 'cleanup_failed',
    message: String(error?.message || error || '清理失败').slice(0, 1000),
    retryable: error?.retryable !== false,
  };
}

function runAction(fn, descriptor, entry, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error('清理被中断');
      error.code = 'ABORTED';
      reject(error);
      return;
    }
    let settled = false;
    let timer;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      callback(value);
    };
    const onAbort = () => {
      const error = new Error('清理被中断');
      error.code = 'ABORTED';
      finish(reject, error);
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      const error = new Error(`清理动作超过 ${timeoutMs}ms`);
      error.code = 'CLEANUP_TIMEOUT';
      finish(reject, error);
    }, timeoutMs);
    Promise.resolve()
      .then(() =>
        fn(descriptor, {
          entryId: entry.id,
          providerId: entry.providerId,
          resourceType: entry.resourceType,
          resourceId: entry.resourceId,
          signal,
        }),
      )
      .then(
        (value) => finish(resolve, value),
        (error) => finish(reject, error),
      );
  });
}

function classifyFailure(error) {
  const aborted = error?.code === 'ABORTED' || error?.name === 'AbortError';
  const timedOut = error?.code === 'CLEANUP_TIMEOUT' || error?.code === 'ETIMEDOUT';
  return failure(error, timedOut, aborted);
}

/**
 * 逆序执行账本。断言失败、超时或执行中断都不影响调用此函数；可重复执行未完成项。
 */
export async function cleanupFixtureLedger(ledger, options = {}) {
  if (!ledger || ledger.version !== FIXTURE_LEDGER_VERSION || !Array.isArray(ledger.entries)) {
    throw new Error('清理账本不合法');
  }
  if (typeof options.cleanup !== 'function') throw new Error('缺少清理执行器');
  const timeoutMs = Math.max(1, Math.min(120_000, Number(options.timeoutMs) || 30_000));
  const maxAttempts = Math.max(1, Math.min(20, Number(options.maxAttempts) || 3));
  const signal = options.signal;
  const now = typeof options.now === 'function' ? options.now : () => new Date();

  const ordered = [...ledger.entries].reverse();
  for (const entry of ordered) {
    if (['succeeded', 'compensated'].includes(entry.status)) continue;
    if (entry.attempts >= maxAttempts) {
      entry.status = 'failed';
      continue;
    }
    if (signal?.aborted) {
      entry.status = 'blocked';
      entry.lastError = {
        class: 'execution_interrupted',
        message: '清理尚未完成',
        retryable: true,
      };
      entry.updatedAt = now().toISOString();
      continue;
    }
    entry.attempts += 1;
    entry.status = 'running';
    entry.updatedAt = now().toISOString();
    try {
      await runAction(options.cleanup, entry.cleanup, entry, timeoutMs, signal);
      entry.status = 'succeeded';
      entry.completedAt = now().toISOString();
      entry.updatedAt = entry.completedAt;
      entry.lastError = null;
    } catch (cleanupError) {
      entry.lastError = classifyFailure(cleanupError);
      if (entry.compensation && typeof options.compensate === 'function') {
        try {
          await runAction(options.compensate, entry.compensation, entry, timeoutMs, signal);
          entry.status = 'compensated';
          entry.completedAt = now().toISOString();
          entry.updatedAt = entry.completedAt;
          entry.compensationError = null;
        } catch (compensationError) {
          entry.status = 'failed';
          entry.updatedAt = now().toISOString();
          entry.compensationError = classifyFailure(compensationError);
        }
      } else {
        entry.status = 'failed';
        entry.updatedAt = now().toISOString();
      }
    }
  }
  ledger.updatedAt = now().toISOString();
  return cleanupLedgerSummary(ledger);
}

export function cleanupLedgerSummary(ledger) {
  const entries = Array.isArray(ledger?.entries) ? ledger.entries : [];
  const count = (status) => entries.filter((entry) => entry.status === status).length;
  const failed = entries.filter((entry) => entry.status === 'failed');
  const blocked = entries.filter((entry) => entry.status === 'blocked');
  const pending = entries.filter((entry) => entry.status === 'pending');
  const warnings = [
    ...failed.map((entry) => ({
      code:
        entry.compensation && !entry.compensationError
          ? 'compensation_attempted'
          : 'resource_not_cleaned',
      entryId: entry.id,
      resourceId: entry.resourceId,
      message: entry.compensationError
        ? `清理与补偿均失败：${entry.compensationError.message}`
        : `资源未能清理：${entry.lastError?.message || '未知原因'}`,
    })),
    ...blocked.map((entry) => ({
      code: 'cleanup_interrupted',
      entryId: entry.id,
      resourceId: entry.resourceId,
      message: entry.lastError?.message || '清理被中断',
    })),
    ...pending.map((entry) => ({
      code: 'cleanup_pending',
      entryId: entry.id,
      resourceId: entry.resourceId,
      message: '资源尚未清理',
    })),
  ];
  return {
    total: entries.length,
    succeeded: count('succeeded'),
    compensated: count('compensated'),
    failed: failed.length,
    blocked: blocked.length,
    pending: pending.length,
    unresolved: failed.length + blocked.length + pending.length,
    clean: failed.length + blocked.length + pending.length === 0,
    warnings,
  };
}
