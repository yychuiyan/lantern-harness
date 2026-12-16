import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { normalizeBatchShardPolicy } from './batch-shards.mjs';
import { getBatch, startBatch, stopBatch } from './service.mjs';
import { listBatches } from './store.mjs';

export const TRIGGER_KINDS = Object.freeze(['manual', 'api', 'ci', 'schedule']);
export const TRIGGER_CONCURRENCY_POLICIES = Object.freeze(['queue', 'skip', 'replace']);

const SCHEDULERS = new Map();
const DEFAULT_SCHEDULER_POLL_MS = 15_000;

const fail = (message, statusCode = 400) => {
  throw Object.assign(new Error(message), { statusCode });
};
const clean = (value, max = 500) =>
  String(value ?? '')
    .trim()
    .slice(0, max);
const rootDir = (root) => path.join(path.resolve(root), '.lantern', 'local', 'case-automation');
const stateFile = (root) => path.join(rootDir(root), 'triggers.json');
const invocationsDir = (root) => path.join(rootDir(root), 'trigger-invocations');

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function readState(root) {
  const value = readJson(stateFile(root), null);
  if (!value || typeof value !== 'object') {
    return { version: 1, revision: 0, items: [], updatedAt: '' };
  }
  return {
    version: 1,
    revision: Math.max(0, Number(value.revision) || 0),
    items: Array.isArray(value.items) ? value.items : [],
    updatedAt: String(value.updatedAt || ''),
  };
}

function commitState(root, state) {
  state.revision = Math.max(0, Number(state.revision) || 0) + 1;
  state.updatedAt = new Date().toISOString();
  writeJson(stateFile(root), state);
  return state;
}

function requireRevision(state, expectedRevision, update) {
  if (expectedRevision === undefined || expectedRevision === null || expectedRevision === '') {
    if (update) fail('更新或删除触发器必须提供 expectedRevision', 409);
    return;
  }
  if (Number(expectedRevision) !== state.revision) {
    fail('触发器配置已变化，请重新读取后再保存', 409);
  }
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function createToken() {
  const token = `ltr_${crypto.randomBytes(24).toString('base64url')}`;
  return { token, tokenHash: tokenHash(token), tokenPrefix: token.slice(0, 10) };
}

function verifyToken(trigger, token) {
  if (!trigger.tokenHash || !token) return false;
  const expected = Buffer.from(String(trigger.tokenHash), 'hex');
  const actual = Buffer.from(tokenHash(token), 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function sanitizeTrigger(trigger) {
  const { tokenHash: _tokenHash, ...safe } = trigger;
  return {
    ...safe,
    tokenConfigured: Boolean(trigger.tokenHash),
  };
}

function normalizeSchedule(input, existing, nowMs) {
  const rawMinutes = Math.trunc(Number(input?.everyMinutes));
  if (!Number.isFinite(rawMinutes) || rawMinutes <= 0) {
    fail('定时触发必须提供 1–10080 分钟的 everyMinutes');
  }
  const everyMinutes = Math.max(1, Math.min(10_080, rawMinutes));
  let startAt = '';
  if (input?.startAt) {
    const time = new Date(input.startAt);
    if (!Number.isFinite(time.getTime())) fail('startAt 必须是有效的日期时间');
    startAt = time.toISOString();
  }
  const intervalMs = everyMinutes * 60_000;
  const previousSchedule = existing?.schedule || null;
  const scheduleChanged =
    !previousSchedule ||
    Number(previousSchedule.everyMinutes) !== everyMinutes ||
    String(previousSchedule.startAt || '') !== startAt;
  let nextRunAt = clean(existing?.nextRunAt, 40);
  if (scheduleChanged || !nextRunAt || new Date(nextRunAt).getTime() <= nowMs) {
    let next = startAt ? new Date(startAt).getTime() : nowMs + intervalMs;
    if (startAt && next < nowMs) {
      const missed = Math.floor((nowMs - next) / intervalMs) + 1;
      next += missed * intervalMs;
    }
    nextRunAt = new Date(next).toISOString();
  }
  return { everyMinutes, startAt, nextRunAt };
}

function normalizeTriggerInput(raw, existing, nowMs) {
  if (raw.kind !== undefined && !TRIGGER_KINDS.includes(raw.kind)) {
    fail(`触发器类型只支持 ${TRIGGER_KINDS.join(' / ')}`);
  }
  if (
    raw.concurrencyPolicy !== undefined &&
    !TRIGGER_CONCURRENCY_POLICIES.includes(raw.concurrencyPolicy)
  ) {
    fail(`并发策略只支持 ${TRIGGER_CONCURRENCY_POLICIES.join(' / ')}`);
  }
  const kind = TRIGGER_KINDS.includes(raw.kind) ? raw.kind : existing?.kind || 'manual';
  const name = clean(raw.name ?? existing?.name, 200);
  if (!name) fail('触发器名称不能为空');
  const ids = [
    ...new Set(
      (Array.isArray(raw.automationCaseIds)
        ? raw.automationCaseIds
        : existing?.automationCaseIds || []
      )
        .map((item) => clean(item, 200))
        .filter(Boolean),
    ),
  ];
  if (!ids.length) fail('触发器至少需要选择一条自动化用例');
  if (ids.length > 500) fail('单个触发器最多选择 500 条自动化用例');
  const concurrencyPolicy = TRIGGER_CONCURRENCY_POLICIES.includes(raw.concurrencyPolicy)
    ? raw.concurrencyPolicy
    : existing?.concurrencyPolicy || 'queue';
  const enabled = raw.enabled === undefined ? (existing?.enabled ?? true) : raw.enabled === true;
  const shardPolicy = normalizeBatchShardPolicy(raw.shardPolicy ?? existing?.shardPolicy);
  const schedule =
    kind === 'schedule'
      ? normalizeSchedule(raw.schedule ?? existing?.schedule, existing, nowMs)
      : null;
  return {
    kind,
    name,
    enabled,
    automationCaseIds: ids,
    env: clean(raw.env ?? existing?.env, 80),
    shardPolicy,
    concurrencyPolicy,
    schedule,
  };
}

export function listTriggers(root, raw = {}) {
  const state = readState(root);
  const limit = Math.max(1, Math.min(100, Number(raw.limit) || 20));
  const offset = Math.max(0, Number(raw.offset) || 0);
  const kind = clean(raw.kind, 40);
  const enabled =
    raw.enabled === undefined || raw.enabled === ''
      ? null
      : raw.enabled === true || raw.enabled === 'true';
  const items = state.items
    .filter((item) => !kind || item.kind === kind)
    .filter((item) => enabled === null || item.enabled === enabled)
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
    .map(sanitizeTrigger);
  return {
    revision: state.revision,
    triggers: items.slice(offset, offset + limit),
    total: items.length,
    limit,
    offset,
    nextOffset: offset + limit < items.length ? offset + limit : null,
  };
}

export function getTrigger(root, id) {
  const state = readState(root);
  const trigger = state.items.find((item) => item.id === id);
  if (!trigger) fail('触发器不存在', 404);
  return { revision: state.revision, trigger: sanitizeTrigger(trigger) };
}

export function saveTrigger(root, raw = {}) {
  const state = readState(root);
  const id = clean(raw.id, 120);
  const existing = id ? state.items.find((item) => item.id === id) : null;
  if (id && !existing) fail('触发器不存在', 404);
  requireRevision(state, raw.expectedRevision, Boolean(id));
  const nowMs = Date.now();
  const normalized = normalizeTriggerInput(raw, existing, nowMs);
  const secret =
    normalized.kind === 'api' || normalized.kind === 'ci'
      ? existing?.tokenHash
        ? { tokenHash: existing.tokenHash, tokenPrefix: existing.tokenPrefix }
        : createToken()
      : { tokenHash: '', tokenPrefix: '' };
  const trigger = {
    id: existing?.id || crypto.randomUUID(),
    ...normalized,
    nextRunAt: normalized.schedule?.nextRunAt || '',
    tokenHash: secret.tokenHash,
    tokenPrefix: secret.tokenPrefix,
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastTriggeredAt: existing?.lastTriggeredAt || '',
    lastScheduledAt: existing?.lastScheduledAt || '',
    lastStatus: existing?.lastStatus || '',
  };
  state.items = existing
    ? state.items.map((item) => (item.id === trigger.id ? trigger : item))
    : [...state.items, trigger];
  commitState(root, state);
  return {
    revision: state.revision,
    trigger: sanitizeTrigger(trigger),
    ...(secret.token ? { token: secret.token } : {}),
  };
}

export function rotateTriggerToken(root, id, raw = {}) {
  const state = readState(root);
  const index = state.items.findIndex((item) => item.id === id);
  if (index < 0) fail('触发器不存在', 404);
  const existing = state.items[index];
  if (!['api', 'ci'].includes(existing.kind)) fail('只有 API 或 CI 触发器可以生成令牌');
  requireRevision(state, raw.expectedRevision, true);
  const secret = createToken();
  const next = {
    ...existing,
    tokenHash: secret.tokenHash,
    tokenPrefix: secret.tokenPrefix,
    updatedAt: new Date().toISOString(),
  };
  state.items[index] = next;
  commitState(root, state);
  return { revision: state.revision, trigger: sanitizeTrigger(next), token: secret.token };
}

export function deleteTrigger(root, id, raw = {}) {
  const state = readState(root);
  const existing = state.items.find((item) => item.id === id);
  if (!existing) fail('触发器不存在', 404);
  requireRevision(state, raw.expectedRevision, true);
  state.items = state.items.filter((item) => item.id !== id);
  commitState(root, state);
  return { revision: state.revision, deletedId: id };
}

function invocationPath(root, triggerId, source, idempotencyKey) {
  const digest = crypto
    .createHash('sha256')
    .update(`${triggerId}\0${source}\0${idempotencyKey}`)
    .digest('hex');
  return path.join(invocationsDir(root), `${digest}.json`);
}

function recordInvocation(root, invocation) {
  writeJson(
    invocationPath(root, invocation.triggerId, invocation.source, invocation.idempotencyKey),
    {
      version: 1,
      ...invocation,
    },
  );
  return invocation;
}

function existingInvocation(root, triggerId, source, key) {
  return readJson(invocationPath(root, triggerId, source, key), null);
}

function activeBatchesForTrigger(root, triggerId) {
  return listBatches(root)
    .filter((batch) => batch.trigger?.id === triggerId)
    .map((batch) => getBatch(root, batch.id))
    .filter((batch) => ['pending', 'running'].includes(batch.status));
}

function touchTrigger(root, id, patch) {
  const state = readState(root);
  const index = state.items.findIndex((item) => item.id === id);
  if (index < 0) return null;
  state.items[index] = {
    ...state.items[index],
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  commitState(root, state);
  return state.items[index];
}

function dispatchResult(root, invocation, duplicate = false) {
  const batch = invocation.batchId ? getBatch(root, invocation.batchId) : null;
  return {
    duplicate,
    dispatched: invocation.status === 'accepted',
    skipped: invocation.status === 'skipped',
    invocation,
    batch,
  };
}

export function dispatchTrigger(root, id, options = {}) {
  const state = readState(root);
  const trigger = state.items.find((item) => item.id === id);
  if (!trigger) fail('触发器不存在', 404);
  const external = options.external === true;
  if (external && !verifyToken(trigger, options.token)) {
    fail('触发器令牌无效', 401);
  }
  if (!trigger.enabled) fail('触发器已停用', 409);
  const source = external ? trigger.kind : clean(options.source, 40) || trigger.kind;
  if (!TRIGGER_KINDS.includes(source)) fail('触发来源不合法');
  let idempotencyKey = clean(options.idempotencyKey, 120);
  if (external && !idempotencyKey) fail('API / CI 触发必须提供幂等键');
  if (!idempotencyKey) {
    idempotencyKey = `manual:${new Date().toISOString()}:${crypto.randomBytes(4).toString('hex')}`;
  }
  const previous = existingInvocation(root, trigger.id, source, idempotencyKey);
  if (previous && previous.status !== 'rejected') {
    return dispatchResult(root, previous, true);
  }
  const requestedAt = new Date().toISOString();
  const invocationId = crypto.randomUUID();
  const active = activeBatchesForTrigger(root, trigger.id);
  if (trigger.concurrencyPolicy === 'skip' && active.length) {
    const invocation = recordInvocation(root, {
      id: invocationId,
      triggerId: trigger.id,
      triggerKind: trigger.kind,
      triggerName: trigger.name,
      source,
      idempotencyKey,
      requestedAt,
      status: 'skipped',
      reason: '已有活动批次，按 skip 策略跳过',
      batchId: '',
      activeBatchIds: active.map((batch) => batch.id),
    });
    touchTrigger(root, trigger.id, {
      lastTriggeredAt: requestedAt,
      lastStatus: 'skipped',
    });
    return dispatchResult(root, invocation);
  }
  const replacedBatchIds = [];
  if (trigger.concurrencyPolicy === 'replace') {
    for (const batch of active) {
      stopBatch(root, batch.id);
      replacedBatchIds.push(batch.id);
    }
  }
  const digest = crypto
    .createHash('sha256')
    .update(`${source}\0${idempotencyKey}`)
    .digest('hex')
    .slice(0, 32);
  try {
    const batch = startBatch(root, {
      automationCaseIds: trigger.automationCaseIds,
      env: trigger.env,
      shardPolicy: trigger.shardPolicy,
      idempotencyKey: `trigger:${trigger.id}:${digest}`,
      trigger: {
        kind: external ? trigger.kind : source,
        id: trigger.id,
        name: trigger.name,
        source,
        invocationId,
        requestedAt,
      },
    });
    const invocation = recordInvocation(root, {
      id: invocationId,
      triggerId: trigger.id,
      triggerKind: trigger.kind,
      triggerName: trigger.name,
      source,
      idempotencyKey,
      requestedAt,
      status: 'accepted',
      reason: '',
      batchId: batch.id,
      replacedBatchIds,
      activeBatchIds: [],
    });
    touchTrigger(root, trigger.id, {
      lastTriggeredAt: requestedAt,
      lastStatus: 'accepted',
    });
    return dispatchResult(root, invocation);
  } catch (error) {
    recordInvocation(root, {
      id: invocationId,
      triggerId: trigger.id,
      triggerKind: trigger.kind,
      triggerName: trigger.name,
      source,
      idempotencyKey,
      requestedAt,
      status: 'rejected',
      reason: String(error?.message || error),
      batchId: '',
      replacedBatchIds,
      activeBatchIds: [],
    });
    touchTrigger(root, trigger.id, {
      lastTriggeredAt: requestedAt,
      lastStatus: 'rejected',
    });
    throw error;
  }
}

export function runTriggerNow(root, id, options = {}) {
  return dispatchTrigger(root, id, {
    source: options.source || 'manual',
    idempotencyKey: options.idempotencyKey,
    external: false,
  });
}

export function dispatchExternalTrigger(root, id, options = {}) {
  return dispatchTrigger(root, id, {
    source: options.source,
    idempotencyKey: options.idempotencyKey,
    token: options.token,
    external: true,
  });
}

export function listTriggerRuns(root, raw = {}) {
  const dir = invocationsDir(root);
  const limit = Math.max(1, Math.min(100, Number(raw.limit) || 20));
  const offset = Math.max(0, Number(raw.offset) || 0);
  const triggerId = clean(raw.triggerId, 120);
  const status = clean(raw.status, 40);
  const items = fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => readJson(path.join(dir, name), null))
        .filter(Boolean)
        .filter((item) => !triggerId || item.triggerId === triggerId)
        .filter((item) => !status || item.status === status)
        .sort((left, right) => String(right.requestedAt).localeCompare(String(left.requestedAt)))
    : [];
  const invocations = items.slice(offset, offset + limit);
  return {
    invocations,
    total: items.length,
    limit,
    offset,
    nextOffset: offset + invocations.length < items.length ? offset + invocations.length : null,
  };
}

function nextScheduleAfter(item, nowMs) {
  const intervalMs = Math.max(1, Number(item.schedule?.everyMinutes) || 1) * 60_000;
  let time = new Date(item.nextRunAt).getTime();
  if (!Number.isFinite(time)) time = nowMs;
  do {
    time += intervalMs;
  } while (time <= nowMs);
  return new Date(time).toISOString();
}

export function runDueTriggers(root, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const nowMs = now.getTime();
  const due = readState(root).items.filter(
    (item) =>
      item.kind === 'schedule' &&
      item.enabled &&
      item.nextRunAt &&
      new Date(item.nextRunAt).getTime() <= nowMs,
  );
  const results = [];
  for (const initial of due) {
    const current = readState(root).items.find((item) => item.id === initial.id);
    if (!current?.enabled || current.kind !== 'schedule') continue;
    const scheduledAt = current.nextRunAt;
    const nextRunAt = nextScheduleAfter(current, nowMs);
    try {
      const result = dispatchTrigger(root, current.id, {
        source: 'schedule',
        idempotencyKey: `schedule:${scheduledAt}`,
      });
      results.push({ triggerId: current.id, scheduledAt, nextRunAt, ...result });
    } catch (error) {
      results.push({
        triggerId: current.id,
        scheduledAt,
        nextRunAt,
        error: String(error?.message || error),
      });
    }
    const latest = readState(root);
    const index = latest.items.findIndex((item) => item.id === current.id);
    if (index >= 0) {
      latest.items[index] = {
        ...latest.items[index],
        nextRunAt,
        schedule: latest.items[index].schedule
          ? { ...latest.items[index].schedule, nextRunAt }
          : null,
        lastScheduledAt: scheduledAt,
        updatedAt: new Date().toISOString(),
      };
      commitState(root, latest);
    }
  }
  return results;
}

export function getTriggerSchedulerStatus(root) {
  const scheduler = SCHEDULERS.get(root);
  return scheduler
    ? {
        started: true,
        pollMs: scheduler.pollMs,
        lastTickAt: scheduler.lastTickAt,
        lastError: scheduler.lastError,
      }
    : { started: false, pollMs: 0, lastTickAt: '', lastError: '' };
}

export function startTriggerScheduler(root = '', options = {}) {
  if (!root) return getTriggerSchedulerStatus(root);
  const existing = SCHEDULERS.get(root);
  if (existing) return getTriggerSchedulerStatus(root);
  const pollMs = Math.max(25, Number(options.pollMs) || DEFAULT_SCHEDULER_POLL_MS);
  const runtime = {
    pollMs,
    lastTickAt: '',
    lastError: '',
    ticking: false,
    timer: null,
  };
  const tick = () => {
    if (runtime.ticking) return;
    runtime.ticking = true;
    try {
      runDueTriggers(root, { now: new Date() });
      runtime.lastTickAt = new Date().toISOString();
      runtime.lastError = '';
    } catch (error) {
      runtime.lastError = String(error?.message || error);
    } finally {
      runtime.ticking = false;
    }
  };
  runtime.timer = setInterval(tick, pollMs);
  runtime.timer.unref?.();
  SCHEDULERS.set(root, runtime);
  queueMicrotask(tick);
  return getTriggerSchedulerStatus(root);
}

export function stopTriggerScheduler(root) {
  const runtime = SCHEDULERS.get(root);
  if (runtime?.timer) clearInterval(runtime.timer);
  SCHEDULERS.delete(root);
  return getTriggerSchedulerStatus(root);
}

export function stopAllTriggerSchedulers() {
  for (const runtime of SCHEDULERS.values()) {
    if (runtime.timer) clearInterval(runtime.timer);
  }
  SCHEDULERS.clear();
}
