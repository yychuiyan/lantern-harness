import crypto from 'node:crypto';
import fs from 'node:fs';

import { spaceLocalFile } from '../session/space-layout.mjs';
import { PERF_RUNNER_CONTRACT_VERSION } from './contracts.mjs';

const MAX_RUN_BYTES = 5 * 1024 * 1024;

function folder(root) {
  return spaceLocalFile(root, 'perf-runner', 'runs');
}

export function perfRunFile(root, id) {
  if (!/^[a-f0-9-]{36}$/.test(String(id || ''))) {
    throw Object.assign(new Error('性能运行编号无效'), { statusCode: 400 });
  }
  return spaceLocalFile(root, 'perf-runner', 'runs', `${id}.json`);
}

export function savePerfRun(root, run) {
  const text = JSON.stringify(run, null, 2);
  if (Buffer.byteLength(text, 'utf8') > MAX_RUN_BYTES) {
    throw Object.assign(new Error('性能运行记录超过 5MB 上限'), {
      statusCode: 413,
      code: 'PERF_RUN_RECORD_TOO_LARGE',
    });
  }
  fs.mkdirSync(folder(root), { recursive: true });
  const target = perfRunFile(root, run.id);
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${text}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, target);
  return run;
}

export function readPerfRun(root, id) {
  try {
    const value = JSON.parse(fs.readFileSync(perfRunFile(root, id), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function listPerfRunRecords(root, options = {}) {
  const dir = folder(root);
  if (!fs.existsSync(dir)) return [];
  const status = String(options.status || '').trim();
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 100));
  const out = [];
  for (const name of fs
    .readdirSync(dir)
    .filter((item) => item.endsWith('.json'))
    .sort()
    .reverse()) {
    try {
      const run = JSON.parse(
        fs.readFileSync(spaceLocalFile(root, 'perf-runner', 'runs', name), 'utf8'),
      );
      if (!run || typeof run !== 'object' || Array.isArray(run)) continue;
      if (status && run.status !== status) continue;
      out.push(run);
    } catch {
      // 损坏的单条记录不应阻断历史列表。
    }
  }
  out.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  return out.slice(0, limit);
}

export function findPerfRunByIdempotencyKey(root, key) {
  const wanted = String(key || '').trim();
  if (!wanted) return null;
  return (
    listPerfRunRecords(root, { limit: 500 }).find((run) => run.idempotencyKey === wanted) || null
  );
}

export function createPerfRunRecord(root, scenario, idempotencyKey) {
  const now = new Date().toISOString();
  return savePerfRun(root, {
    contractVersion: PERF_RUNNER_CONTRACT_VERSION,
    version: 1,
    id: crypto.randomUUID(),
    idempotencyKey,
    name: scenario.name,
    status: 'queued',
    scenario,
    queueTaskId: '',
    createdAt: now,
    updatedAt: now,
    startedAt: '',
    finishedAt: '',
    durationMs: 0,
    progress: {
      elapsedMs: 0,
      startedRequests: 0,
      completedRequests: 0,
      successfulRequests: 0,
      failedRequests: 0,
      abortedRequests: 0,
      concurrency: scenario.load.concurrency,
    },
    metrics: null,
    thresholds: [],
    error: '',
    secretsReturned: false,
  });
}
