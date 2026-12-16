import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { redactOracleValue } from '../oracle/redaction.mjs';
import { spaceLocalFile } from '../session/space-layout.mjs';
import {
  QUEUE_CONTRACT_VERSION,
  QUEUE_TERMINAL_STATES,
  QUEUE_TASK_KINDS,
  QUEUE_TASK_STATES,
  normalizeTaskRequirements,
  normalizeWorkerCapabilities,
  workerMatchesTask,
} from './contracts.mjs';

export const QUEUE_STORE_VERSION = 1;
const DEFAULT_LEASE_MS = 60_000;
const MAX_LEASE_MS = 10 * 60_000;
const DEFAULT_WORKER_TIMEOUT_MS = 30_000;
const MAX_WORKER_TIMEOUT_MS = 5 * 60_000;
const MAX_PAYLOAD_BYTES = 256 * 1024;
const SENSITIVE_KEY =
  /(?:password|passwd|pwd|token|api[-_]?key|secret|authorization|cookie|credential|private[-_]?key)/i;

function queueError(code, message, statusCode = 409, details = undefined) {
  return Object.assign(new Error(message), { code, statusCode, details });
}

function nowMs(value) {
  const time = value === undefined ? Date.now() : new Date(value).getTime();
  if (!Number.isFinite(time)) throw new Error('队列时间不合法');
  return time;
}

function iso(ms) {
  return ms ? new Date(Number(ms)).toISOString() : '';
}

function safeId(value, label, max = 120) {
  const id = String(value ?? '').trim();
  if (!id || id.length > max || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new Error(`${label} 不合法`);
  }
  return id;
}

function plainText(value, max = 200) {
  return String(value ?? '')
    .trim()
    .slice(0, max);
}

function uniqueStrings(value, label, maxItems = 100, maxLength = 200) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${label} 必须是数组`);
  const items = [...new Set(value.map((item) => String(item ?? '').trim()).filter(Boolean))];
  if (items.length > maxItems || items.some((item) => item.length > maxLength)) {
    throw new Error(`${label} 数量或长度超限`);
  }
  return items;
}

function assertNoSensitive(value, pathLabel = 'payload') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSensitive(item, `${pathLabel}[${index}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error(`${pathLabel} 字段不合法`);
    }
    if (SENSITIVE_KEY.test(key)) {
      throw new Error(`${pathLabel}.${key} 不允许包含凭证字段，请改传凭证引用`);
    }
    assertNoSensitive(item, `${pathLabel}.${key}`);
  }
}

function jsonText(value, label, options = {}) {
  if (value === undefined) return 'null';
  if (options.rejectSecrets) assertNoSensitive(value, label);
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new Error(`${label} 不是可序列化 JSON`);
  }
  const maxBytes = options.maxBytes || MAX_PAYLOAD_BYTES;
  if (Buffer.byteLength(text) > maxBytes) throw new Error(`${label} 超过 ${maxBytes} 字节`);
  return text;
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function normalizeWorkerId(value) {
  return safeId(value, 'Worker ID', 120);
}

function taskView(row) {
  if (!row) return null;
  return {
    contractVersion: QUEUE_CONTRACT_VERSION,
    id: row.id,
    idempotencyKey: row.idempotency_key,
    kind: row.kind,
    state: row.state,
    priority: Number(row.priority) || 0,
    projectId: row.project_id || '',
    environment: row.environment || '',
    role: row.role || '',
    build: row.build || '',
    requirements: parseJson(row.requirements, {}),
    resources: parseJson(row.resources, []),
    payload: parseJson(row.payload, {}),
    result: row.result ? parseJson(row.result, null) : null,
    attempts: Number(row.attempts) || 0,
    maxAttempts: Number(row.max_attempts) || 0,
    workerId: row.worker_id || '',
    leaseId: row.lease_id || '',
    leaseExpiresAt: iso(row.lease_expires_at),
    cancelRequested: row.cancel_requested === 1,
    lastError: row.last_error || '',
    progress: Number(row.progress) || 0,
    phase: row.phase || '',
    eventSeq: Number(row.event_seq) || 0,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    startedAt: iso(row.started_at),
    finishedAt: iso(row.finished_at),
  };
}

function workerView(row) {
  if (!row) return null;
  return {
    contractVersion: QUEUE_CONTRACT_VERSION,
    workerId: row.worker_id,
    capabilities: parseJson(row.capabilities, {}),
    maxConcurrency: Number(row.max_concurrency) || 1,
    status: row.status,
    lastHeartbeatAt: iso(row.last_heartbeat_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function eventView(row) {
  return {
    contractVersion: QUEUE_CONTRACT_VERSION,
    taskId: row.task_id,
    seq: Number(row.seq) || 0,
    at: iso(row.at),
    type: row.type,
    data: parseJson(row.data, {}),
  };
}

export function queueDatabasePath(root) {
  return spaceLocalFile(path.resolve(root), 'queue', 'queue.sqlite');
}

export function openQueueStore(root, options = {}) {
  const databasePath = options.path ? path.resolve(options.path) : queueDatabasePath(root);
  fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      state TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      project_id TEXT NOT NULL DEFAULT '',
      environment TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT '',
      build TEXT NOT NULL DEFAULT '',
      requirements TEXT NOT NULL DEFAULT '{}',
      resources TEXT NOT NULL DEFAULT '[]',
      payload TEXT NOT NULL DEFAULT '{}',
      result TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      worker_id TEXT NOT NULL DEFAULT '',
      lease_id TEXT NOT NULL DEFAULT '',
      lease_expires_at INTEGER NOT NULL DEFAULT 0,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      progress INTEGER NOT NULL DEFAULT 0,
      phase TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      started_at INTEGER NOT NULL DEFAULT 0,
      finished_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_queue_tasks_state_priority
      ON tasks(state, priority DESC, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_queue_tasks_worker_state
      ON tasks(worker_id, state);
    CREATE TABLE IF NOT EXISTS workers (
      worker_id TEXT PRIMARY KEY,
      capabilities TEXT NOT NULL DEFAULT '{}',
      max_concurrency INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active',
      last_heartbeat_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_events (
      task_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      at INTEGER NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY(task_id, seq),
      FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );
  `);

  function transaction(task) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = task();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw error;
    }
  }

  function event(taskId, type, data = {}, at = nowMs()) {
    const next =
      Number(
        db
          .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM task_events WHERE task_id = ?')
          .get(taskId)?.seq,
      ) || 1;
    db.prepare('INSERT INTO task_events (task_id, seq, at, type, data) VALUES (?, ?, ?, ?, ?)').run(
      taskId,
      next,
      at,
      String(type).slice(0, 120),
      jsonText(redactOracleValue(data), 'event', { maxBytes: 64 * 1024 }),
    );
    return { taskId, seq: next, at: iso(at), type, data };
  }

  function getTask(taskId) {
    return taskView(
      db
        .prepare(
          `SELECT t.*,
            (SELECT COALESCE(MAX(seq), 0) FROM task_events e WHERE e.task_id = t.id) AS event_seq
           FROM tasks t WHERE t.id = ?`,
        )
        .get(safeId(taskId, 'Task ID')),
    );
  }

  function getWorker(workerId) {
    return workerView(
      db.prepare('SELECT * FROM workers WHERE worker_id = ?').get(normalizeWorkerId(workerId)),
    );
  }

  function enqueueTask(input = {}, enqueueOptions = {}) {
    const at = nowMs(enqueueOptions.now);
    const idempotencyKey = safeId(input.idempotencyKey, '幂等键', 160);
    const kind = String(input.kind || 'custom');
    if (!QUEUE_TASK_KINDS.includes(kind)) throw new Error('队列任务类型不合法');
    const requirements = normalizeTaskRequirements(input.requirements || {});
    const resources = uniqueStrings(input.resources, '任务资源键');
    const payload = input.payload && typeof input.payload === 'object' ? input.payload : {};
    const payloadText = jsonText(payload, 'payload', { rejectSecrets: true });
    return transaction(() => {
      const existing = db
        .prepare('SELECT * FROM tasks WHERE idempotency_key = ?')
        .get(idempotencyKey);
      if (existing) return { created: false, task: taskView(existing) };
      const id = `task_${at.toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
      const maxAttempts = Math.max(1, Math.min(20, Number(input.maxAttempts) || 3));
      const priority = Math.max(-1000, Math.min(1000, Number(input.priority) || 0));
      db.prepare(
        `INSERT INTO tasks (
          id, idempotency_key, kind, state, priority, project_id, environment, role, build,
          requirements, resources, payload, max_attempts, created_at, updated_at
        ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        idempotencyKey,
        kind,
        priority,
        plainText(input.projectId, 120),
        plainText(input.environment, 120),
        plainText(input.role, 120),
        plainText(input.build, 200),
        jsonText(requirements, 'requirements'),
        jsonText(resources, 'resources'),
        payloadText,
        maxAttempts,
        at,
        at,
      );
      event(id, 'task.enqueued', { kind, resources }, at);
      return { created: true, task: getTask(id) };
    });
  }

  function registerWorker(input = {}, workerOptions = {}) {
    const at = nowMs(workerOptions.now);
    const workerId = normalizeWorkerId(input.workerId);
    const capabilities = normalizeWorkerCapabilities(input.capabilities || {});
    const maxConcurrency = Math.max(1, Math.min(64, Number(input.maxConcurrency) || 1));
    const status = input.status === 'disabled' ? 'disabled' : 'active';
    db.prepare(
      `INSERT INTO workers (
        worker_id, capabilities, max_concurrency, status, last_heartbeat_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(worker_id) DO UPDATE SET
        capabilities = excluded.capabilities,
        max_concurrency = excluded.max_concurrency,
        status = excluded.status,
        last_heartbeat_at = excluded.last_heartbeat_at,
        updated_at = excluded.updated_at`,
    ).run(workerId, jsonText(capabilities, 'capabilities'), maxConcurrency, status, at, at, at);
    return getWorker(workerId);
  }

  function heartbeatWorker(workerIdInput, heartbeatOptions = {}) {
    const at = nowMs(heartbeatOptions.now);
    const workerId = normalizeWorkerId(workerIdInput);
    const row = db.prepare('SELECT * FROM workers WHERE worker_id = ?').get(workerId);
    if (!row) throw queueError('WORKER_NOT_FOUND', 'Worker 尚未注册', 404);
    if (row.status !== 'active') {
      throw queueError('WORKER_DISABLED', 'Worker 已停用', 409);
    }
    db.prepare('UPDATE workers SET last_heartbeat_at = ?, updated_at = ? WHERE worker_id = ?').run(
      at,
      at,
      workerId,
    );
    return getWorker(workerId);
  }

  function reclaimExpiredLeasesInternal(at) {
    const expired = db
      .prepare(
        `SELECT * FROM tasks
         WHERE state IN ('running', 'cancelling')
           AND lease_expires_at > 0 AND lease_expires_at <= ?
         ORDER BY lease_expires_at ASC`,
      )
      .all(at);
    for (const row of expired) {
      if (row.cancel_requested === 1 || row.state === 'cancelling') {
        db.prepare(
          `UPDATE tasks SET state = 'cancelled', worker_id = '', lease_id = '',
            lease_expires_at = 0, last_error = 'lease_expired_after_cancel',
            finished_at = ?, updated_at = ? WHERE id = ?`,
        ).run(at, at, row.id);
        event(row.id, 'task.cancelled', { reason: 'lease_expired_after_cancel' }, at);
      } else if (Number(row.attempts) >= Number(row.max_attempts)) {
        db.prepare(
          `UPDATE tasks SET state = 'failed', worker_id = '', lease_id = '',
            lease_expires_at = 0, last_error = 'lease_expired', finished_at = ?, updated_at = ?
           WHERE id = ?`,
        ).run(at, at, row.id);
        event(row.id, 'task.failed', { reason: 'lease_expired', attempts: row.attempts }, at);
      } else {
        db.prepare(
          `UPDATE tasks SET state = 'queued', worker_id = '', lease_id = '',
            lease_expires_at = 0, last_error = 'lease_expired', updated_at = ?
           WHERE id = ?`,
        ).run(at, row.id);
        event(row.id, 'task.lease_expired', { previousWorkerId: row.worker_id }, at);
      }
    }
    return expired.length;
  }

  function reclaimExpiredLeases(reclaimOptions = {}) {
    const at = nowMs(reclaimOptions.now);
    return transaction(() => reclaimExpiredLeasesInternal(at));
  }

  function claimNext(workerIdInput, claimOptions = {}) {
    const at = nowMs(claimOptions.now);
    const workerId = normalizeWorkerId(workerIdInput);
    const leaseMs = Math.max(
      1000,
      Math.min(MAX_LEASE_MS, Number(claimOptions.leaseMs) || DEFAULT_LEASE_MS),
    );
    const workerTimeoutMs = Math.max(
      1000,
      Math.min(
        MAX_WORKER_TIMEOUT_MS,
        Number(claimOptions.workerTimeoutMs) || DEFAULT_WORKER_TIMEOUT_MS,
      ),
    );
    return transaction(() => {
      reclaimExpiredLeasesInternal(at);
      const worker = db.prepare('SELECT * FROM workers WHERE worker_id = ?').get(workerId);
      if (!worker) throw queueError('WORKER_NOT_FOUND', 'Worker 尚未注册', 404);
      if (worker.status !== 'active') return null;
      if (at - Number(worker.last_heartbeat_at) > workerTimeoutMs) {
        throw queueError('WORKER_STALE', 'Worker 心跳已超时', 409);
      }
      const runningByWorker = Number(
        db
          .prepare(
            `SELECT COUNT(*) AS count FROM tasks
             WHERE worker_id = ? AND state IN ('running', 'cancelling')`,
          )
          .get(workerId)?.count || 0,
      );
      if (runningByWorker >= Number(worker.max_concurrency)) return null;
      const capabilities = parseJson(worker.capabilities, {});
      const running = db
        .prepare(`SELECT resources FROM tasks WHERE state IN ('running', 'cancelling')`)
        .all();
      const lockedResources = new Set(running.flatMap((row) => parseJson(row.resources, [])));
      const requestedKinds =
        claimOptions.kinds === undefined
          ? null
          : [...new Set((claimOptions.kinds || []).map((kind) => String(kind || '')))].filter(
              (kind) => QUEUE_TASK_KINDS.includes(kind),
            );
      if (requestedKinds && requestedKinds.length === 0) return null;
      const candidates = db
        .prepare(
          `SELECT * FROM tasks WHERE state = 'queued'
           ${requestedKinds ? `AND kind IN (${requestedKinds.map(() => '?').join(', ')})` : ''}
           ORDER BY priority DESC, created_at ASC LIMIT 500`,
        )
        .all(...(requestedKinds || []));
      const chosen = candidates.find((row) => {
        const requirements = parseJson(row.requirements, {});
        if (!workerMatchesTask(capabilities, requirements)) return false;
        const resources = parseJson(row.resources, []);
        return !resources.some((resource) => lockedResources.has(resource));
      });
      if (!chosen) return null;
      const leaseId = `lease_${crypto.randomBytes(10).toString('hex')}`;
      const leaseExpiresAt = at + leaseMs;
      const nextAttempt = Number(chosen.attempts) + 1;
      db.prepare(
        `UPDATE tasks SET state = 'running', worker_id = ?, lease_id = ?, lease_expires_at = ?,
          attempts = ?, started_at = CASE WHEN started_at = 0 THEN ? ELSE started_at END,
          last_error = '', updated_at = ? WHERE id = ?`,
      ).run(workerId, leaseId, leaseExpiresAt, nextAttempt, at, at, chosen.id);
      db.prepare(
        'UPDATE workers SET last_heartbeat_at = ?, updated_at = ? WHERE worker_id = ?',
      ).run(at, at, workerId);
      event(chosen.id, 'task.claimed', { workerId, leaseId, attempt: nextAttempt }, at);
      return getTask(chosen.id);
    });
  }

  function validateLease(taskId, workerIdInput, leaseId) {
    const id = safeId(taskId, 'Task ID');
    const workerId = normalizeWorkerId(workerIdInput);
    const lease = safeId(leaseId, '租约 ID', 160);
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    if (!row) throw queueError('TASK_NOT_FOUND', '队列任务不存在', 404);
    if (
      !['running', 'cancelling'].includes(row.state) ||
      row.worker_id !== workerId ||
      row.lease_id !== lease
    ) {
      throw queueError('LEASE_LOST', '任务租约已失效', 409, {
        taskId: id,
        currentState: row.state,
      });
    }
    return { row, id, workerId, lease };
  }

  function heartbeatLease(taskId, workerId, leaseId, heartbeatOptions = {}) {
    const at = nowMs(heartbeatOptions.now);
    const leaseMs = Math.max(
      1000,
      Math.min(MAX_LEASE_MS, Number(heartbeatOptions.leaseMs) || DEFAULT_LEASE_MS),
    );
    return transaction(() => {
      const { row, id, workerId: worker } = validateLease(taskId, workerId, leaseId);
      const expires = at + leaseMs;
      db.prepare(`UPDATE tasks SET lease_expires_at = ?, updated_at = ? WHERE id = ?`).run(
        expires,
        at,
        id,
      );
      db.prepare(
        'UPDATE workers SET last_heartbeat_at = ?, updated_at = ? WHERE worker_id = ?',
      ).run(at, at, worker);
      return {
        task: getTask(id),
        cancelRequested: row.cancel_requested === 1 || row.state === 'cancelling',
      };
    });
  }

  function reportProgress(taskId, workerId, leaseId, input = {}, progressOptions = {}) {
    const at = nowMs(progressOptions.now);
    return transaction(() => {
      const { id } = validateLease(taskId, workerId, leaseId);
      const progress = Math.max(0, Math.min(100, Number(input.progress) || 0));
      const phase = plainText(input.phase, 120);
      db.prepare('UPDATE tasks SET progress = ?, phase = ?, updated_at = ? WHERE id = ?').run(
        progress,
        phase,
        at,
        id,
      );
      event(
        id,
        'task.progress',
        {
          progress,
          phase,
          message: plainText(input.message, 1000),
        },
        at,
      );
      return getTask(id);
    });
  }

  function completeTask(taskId, workerId, leaseId, input = {}, completeOptions = {}) {
    const at = nowMs(completeOptions.now);
    const requested = String(input.state || 'succeeded');
    if (!['succeeded', 'failed', 'blocked'].includes(requested)) {
      throw new Error('任务完成状态不合法');
    }
    return transaction(() => {
      const { row, id } = validateLease(taskId, workerId, leaseId);
      const cancelled = row.cancel_requested === 1 || row.state === 'cancelling';
      const state = cancelled ? 'cancelled' : requested;
      const result = redactOracleValue(input.result ?? null);
      const resultText = result === null ? '' : jsonText(result, 'result');
      const errorText = cancelled ? '任务在完成前收到取消请求' : plainText(input.error || '', 2000);
      db.prepare(
        `UPDATE tasks SET state = ?, result = ?, last_error = ?, progress = 100,
          worker_id = '', lease_id = '', lease_expires_at = 0, finished_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(state, resultText, errorText, at, at, id);
      event(id, `task.${state}`, { error: errorText }, at);
      return getTask(id);
    });
  }

  function requestCancel(taskId, input = {}, cancelOptions = {}) {
    const at = nowMs(cancelOptions.now);
    return transaction(() => {
      const id = safeId(taskId, 'Task ID');
      const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
      if (!row) throw queueError('TASK_NOT_FOUND', '队列任务不存在', 404);
      if (QUEUE_TERMINAL_STATES.has(row.state)) return getTask(id);
      if (row.state === 'queued') {
        db.prepare(
          `UPDATE tasks SET state = 'cancelled', cancel_requested = 1,
            last_error = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
        ).run(plainText(input.reason || 'cancelled', 1000), at, at, id);
        event(id, 'task.cancelled', { reason: plainText(input.reason || 'cancelled', 1000) }, at);
      } else if (row.state === 'running') {
        db.prepare(
          `UPDATE tasks SET state = 'cancelling', cancel_requested = 1,
            last_error = ?, updated_at = ? WHERE id = ?`,
        ).run(plainText(input.reason || 'cancelled', 1000), at, id);
        event(
          id,
          'task.cancel_requested',
          {
            reason: plainText(input.reason || 'cancelled', 1000),
            workerId: row.worker_id,
          },
          at,
        );
      }
      return getTask(id);
    });
  }

  function acknowledgeCancel(taskId, workerId, leaseId, ackOptions = {}) {
    const at = nowMs(ackOptions.now);
    return transaction(() => {
      const { row, id } = validateLease(taskId, workerId, leaseId);
      if (row.cancel_requested !== 1 && row.state !== 'cancelling') {
        throw queueError('CANCEL_NOT_REQUESTED', '任务没有待确认的取消请求', 409);
      }
      db.prepare(
        `UPDATE tasks SET state = 'cancelled', worker_id = '', lease_id = '',
          lease_expires_at = 0, finished_at = ?, updated_at = ? WHERE id = ?`,
      ).run(at, at, id);
      event(id, 'task.cancelled', { reason: 'worker_acknowledged' }, at);
      return getTask(id);
    });
  }

  function releaseLease(taskId, workerId, leaseId, releaseOptions = {}) {
    const at = nowMs(releaseOptions.now);
    return transaction(() => {
      const { row, id } = validateLease(taskId, workerId, leaseId);
      if (row.cancel_requested === 1 || row.state === 'cancelling') {
        db.prepare(
          `UPDATE tasks SET state = 'cancelled', worker_id = '', lease_id = '',
            lease_expires_at = 0, finished_at = ?, updated_at = ? WHERE id = ?`,
        ).run(at, at, id);
        event(id, 'task.cancelled', { reason: 'released_after_cancel' }, at);
      } else {
        db.prepare(
          `UPDATE tasks SET state = 'queued', worker_id = '', lease_id = '',
            lease_expires_at = 0, last_error = ?, updated_at = ? WHERE id = ?`,
        ).run(plainText(releaseOptions.reason || 'released', 1000), at, id);
        event(
          id,
          'task.released',
          { reason: plainText(releaseOptions.reason || 'released', 1000) },
          at,
        );
      }
      return getTask(id);
    });
  }

  function listTasks(filters = {}) {
    const conditions = [];
    const params = [];
    for (const [field, column] of [
      ['state', 't.state'],
      ['kind', 't.kind'],
      ['projectId', 't.project_id'],
      ['environment', 't.environment'],
      ['workerId', 't.worker_id'],
    ]) {
      if (filters[field]) {
        conditions.push(`${column} = ?`);
        params.push(String(filters[field]));
      }
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, Number(filters.limit) || 100));
    params.push(limit);
    return db
      .prepare(
        `SELECT t.*,
          (SELECT COALESCE(MAX(seq), 0) FROM task_events e WHERE e.task_id = t.id) AS event_seq
         FROM tasks t ${where}
         ORDER BY t.created_at DESC LIMIT ?`,
      )
      .all(...params)
      .map(taskView);
  }

  function listEvents(taskId, filters = {}) {
    const id = safeId(taskId, 'Task ID');
    const afterSeq = Math.max(0, Number(filters.afterSeq) || 0);
    const limit = Math.max(1, Math.min(500, Number(filters.limit) || 100));
    return db
      .prepare(
        `SELECT * FROM task_events WHERE task_id = ? AND seq > ?
         ORDER BY seq ASC LIMIT ?`,
      )
      .all(id, afterSeq, limit)
      .map(eventView);
  }

  function listWorkers() {
    return db.prepare('SELECT * FROM workers ORDER BY worker_id ASC').all().map(workerView);
  }

  function overview() {
    const counts = Object.fromEntries([...QUEUE_TASK_STATES].map((state) => [state, 0]));
    for (const row of db
      .prepare('SELECT state, COUNT(*) AS count FROM tasks GROUP BY state')
      .all()) {
      if (row.state in counts) counts[row.state] = Number(row.count) || 0;
    }
    return {
      contractVersion: QUEUE_CONTRACT_VERSION,
      counts,
      total: Object.values(counts).reduce((sum, value) => sum + value, 0),
      workers: listWorkers().length,
      databasePath,
    };
  }

  return {
    version: QUEUE_STORE_VERSION,
    databasePath,
    enqueueTask,
    registerWorker,
    heartbeatWorker,
    claimNext,
    reclaimExpiredLeases,
    heartbeatLease,
    reportProgress,
    completeTask,
    requestCancel,
    acknowledgeCancel,
    releaseLease,
    getTask,
    getWorker,
    listTasks,
    listEvents,
    listWorkers,
    overview,
    close: () => db.close(),
  };
}
