import crypto from 'node:crypto';
import fs from 'node:fs';

import { spaceLocalFile } from '../session/space-layout.mjs';
import { API_RUNNER_CONTRACT_VERSION } from './contracts.mjs';

const MAX_RUN_BYTES = 5 * 1024 * 1024;

function folder(root) {
  return spaceLocalFile(root, 'api-runner', 'runs');
}

export function apiRunFile(root, id) {
  if (!/^[a-f0-9-]{36}$/.test(String(id || ''))) {
    throw Object.assign(new Error('API 运行编号无效'), { statusCode: 400 });
  }
  return spaceLocalFile(root, 'api-runner', 'runs', `${id}.json`);
}

export function saveApiRun(root, run) {
  const text = JSON.stringify(run, null, 2);
  if (Buffer.byteLength(text, 'utf8') > MAX_RUN_BYTES) {
    throw Object.assign(new Error('API 运行记录超过 5MB 上限'), {
      statusCode: 413,
      code: 'API_RUN_RECORD_TOO_LARGE',
    });
  }
  fs.mkdirSync(folder(root), { recursive: true });
  const target = apiRunFile(root, run.id);
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${text}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, target);
  return run;
}

export function readApiRun(root, id) {
  try {
    const value = JSON.parse(fs.readFileSync(apiRunFile(root, id), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function listApiRunRecords(root, options = {}) {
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
        fs.readFileSync(spaceLocalFile(root, 'api-runner', 'runs', name), 'utf8'),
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

export function findApiRunByIdempotencyKey(root, key) {
  const wanted = String(key || '').trim();
  if (!wanted) return null;
  for (const run of listApiRunRecords(root, { limit: 500 })) {
    if (run.idempotencyKey === wanted) return run;
  }
  return null;
}

export function createApiRunRecord(root, scenario, idempotencyKey) {
  const now = new Date().toISOString();
  const run = {
    contractVersion: API_RUNNER_CONTRACT_VERSION,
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
    summary: {
      total: scenario.requests.length,
      passed: 0,
      failed: 0,
      blocked: 0,
      skipped: scenario.requests.length,
    },
    steps: scenario.requests.map((request) => ({
      id: request.id,
      name: request.name,
      method: request.method,
      url: request.url,
      status: 'pending',
      skipped: true,
    })),
    error: '',
    secretsReturned: false,
  };
  return saveApiRun(root, run);
}
