import crypto from 'node:crypto';

import { normalizePerfScenario } from '../../builtin/perf-runner/contracts.mjs';
import { executePerfScenario } from '../../builtin/perf-runner/engine.mjs';
import {
  createPerfRunRecord,
  findPerfRunByIdempotencyKey,
  listPerfRunRecords,
  readPerfRun,
  savePerfRun,
} from '../../builtin/perf-runner/store.mjs';
import { enqueueQueueTask, getQueueTask, requestQueueCancel } from '../../builtin/queue/client.mjs';
import { guardCredentialExecution } from '../credential-governance/service.mjs';

const TERMINAL = new Set(['passed', 'failed', 'blocked', 'cancelled', 'interrupted']);

function fail(message, statusCode = 400, code = 'PERF_RUN_REQUEST_INVALID') {
  throw Object.assign(new Error(message), { statusCode, code });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .trim()
    .slice(0, max);
}

function view(run) {
  return {
    ...run,
    secretsReturned: false,
  };
}

function persist(root, run) {
  run.updatedAt = new Date().toISOString();
  return savePerfRun(root, run);
}

function reconcile(root, input) {
  const run = { ...input };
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
    run.startedAt ||= String(task.startedAt || new Date().toISOString());
    changed = true;
  }
  if (task.state === 'cancelled') {
    run.status = 'cancelled';
    run.error ||= '性能运行已取消';
    run.finishedAt ||= String(task.finishedAt || new Date().toISOString());
    changed = true;
  } else if (['failed', 'blocked'].includes(task.state)) {
    run.status =
      task.lastError === 'lease_expired' && ['running', 'cancelling'].includes(run.status)
        ? 'interrupted'
        : task.state === 'blocked'
          ? 'blocked'
          : 'failed';
    run.error ||= task.lastError || '性能队列任务执行失败';
    run.finishedAt ||= String(task.finishedAt || new Date().toISOString());
    changed = true;
  } else if (
    task.state === 'succeeded' &&
    ['queued', 'running', 'cancelling'].includes(run.status)
  ) {
    run.status = 'interrupted';
    run.error = '队列任务已结束，但性能结果未完成写入';
    run.finishedAt ||= String(task.finishedAt || new Date().toISOString());
    changed = true;
  }
  if (changed) persist(root, run);
  return run;
}

export function previewPerfScenario(raw) {
  return normalizePerfScenario(raw);
}

export function submitPerfRun(root, raw = {}) {
  if (raw.confirmLoad !== true) {
    fail('提交性能负载前必须显式确认 confirmLoad=true', 400, 'PERF_LOAD_CONFIRMATION_REQUIRED');
  }
  const scenario = normalizePerfScenario(raw.scenario);
  const idempotencyKey =
    clean(raw.idempotencyKey, 120) || `perf-ui-${crypto.randomUUID().replaceAll('-', '')}`;
  const existing = findPerfRunByIdempotencyKey(root, idempotencyKey);
  if (existing) {
    const current = reconcile(root, existing);
    return {
      run: view(current),
      task: current.queueTaskId ? getQueueTask(root, current.queueTaskId) : null,
      duplicate: true,
    };
  }
  guardCredentialExecution(root, {
    executor: 'perf_run',
    environment: raw.credentialEnvironment ?? 'local',
    confirmCredentialUse: raw.confirmCredentialUse === true,
  });
  let run = createPerfRunRecord(root, scenario, idempotencyKey);
  try {
    const queued = enqueueQueueTask(root, {
      idempotencyKey: `perf-run:${run.id}`,
      kind: 'perf_run',
      resources: scenario.allowedOrigins.map((origin) => `api-origin:${origin}`),
      payload: { runId: run.id },
      maxAttempts: 1,
    });
    run.queueTaskId = queued.task.id;
    run = persist(root, run);
    return { run: view(run), task: queued.task, duplicate: !queued.created };
  } catch (error) {
    run.status = 'blocked';
    run.error = error instanceof Error ? error.message : String(error);
    run.finishedAt = new Date().toISOString();
    persist(root, run);
    throw error;
  }
}

export function getPerfRun(root, id) {
  const found = readPerfRun(root, id);
  if (!found) fail('性能运行不存在', 404, 'PERF_RUN_NOT_FOUND');
  return view(reconcile(root, found));
}

export function listPerfRuns(root, options = {}) {
  return listPerfRunRecords(root, options).map((run) => view(reconcile(root, run)));
}

export function cancelPerfRun(root, id) {
  const current = getPerfRun(root, id);
  if (TERMINAL.has(current.status)) return current;
  if (current.queueTaskId) {
    requestQueueCancel(root, current.queueTaskId, '用户取消性能运行');
  }
  const stored = readPerfRun(root, id);
  stored.status = 'cancelling';
  stored.updatedAt = new Date().toISOString();
  savePerfRun(root, stored);
  return view(stored);
}

async function report(context, run, progress, phase, message) {
  await context.reportProgress?.({
    progress,
    phase,
    message: `${message} · ${run.name}`,
  });
}

function durationSince(startedAt) {
  const start = new Date(startedAt).getTime();
  return Number.isFinite(start) ? Math.max(0, Date.now() - start) : 0;
}

function cancelledResult(error, signal) {
  return (
    error?.partialResult || signal?.reason?.partialResult || error?.reason?.partialResult || null
  );
}

export async function runQueuedPerfRun(root, task, context = {}) {
  const runId = clean(task?.payload?.runId, 80);
  const stored = runId ? readPerfRun(root, runId) : null;
  if (!stored) {
    return {
      state: 'blocked',
      error: '性能运行记录不存在',
      result: { runId, status: 'blocked' },
    };
  }
  if (TERMINAL.has(stored.status)) {
    return {
      state: 'succeeded',
      result: { runId: stored.id, status: stored.status, duplicate: true },
    };
  }
  const scenario = normalizePerfScenario(stored.scenario);
  const run = {
    ...stored,
    scenario,
    status: 'running',
    startedAt: stored.startedAt || new Date().toISOString(),
    finishedAt: '',
    error: '',
    metrics: null,
    thresholds: [],
  };
  persist(root, run);
  await report(context, run, 0, 'starting', '开始性能负载');

  try {
    const result = await executePerfScenario(scenario, {
      root,
      signal: context.signal,
      onProgress: async (progress) => {
        run.progress = progress;
        run.durationMs = durationSince(run.startedAt);
        persist(root, run);
        const percent = Math.min(
          99,
          Math.round((progress.elapsedMs / (scenario.load.durationSeconds * 1000)) * 100),
        );
        await report(
          context,
          run,
          percent,
          'load',
          `已完成 ${progress.completedRequests} 个请求，失败 ${progress.failedRequests} 个`,
        );
      },
    });
    run.status = result.status;
    run.metrics = result.metrics;
    run.thresholds = result.thresholds;
    run.timeSeries = Array.isArray(result.timeSeries) ? result.timeSeries : [];
    run.stepMetrics = Array.isArray(result.stepMetrics) ? result.stepMetrics : [];
    run.monitoring = result.monitoring || null;
    run.monitoringErrors = Number(result.monitoringErrors) || 0;
    run.progress = {
      elapsedMs: Math.round(result.metrics.durationMs),
      startedRequests: result.metrics.startedRequests,
      completedRequests: result.metrics.completedRequests,
      successfulRequests: result.metrics.successfulRequests,
      failedRequests: result.metrics.failedRequests,
      abortedRequests: result.metrics.abortedRequests,
      concurrency: scenario.load.concurrency,
    };
    run.durationMs = result.metrics.durationMs;
    run.finishedAt = result.finishedAt;
    const failedThresholds = result.thresholds.filter((item) => !item.passed).length;
    run.error =
      run.monitoringErrors > 0
        ? `监控 webhook 投递失败 ${run.monitoringErrors} 次`
        : result.status === 'passed'
          ? ''
          : failedThresholds
            ? `${failedThresholds} 条性能阈值未通过`
            : result.metrics.abortedRequests
              ? `${result.metrics.abortedRequests} 个请求在收尾期限内未完成`
              : '存在未通过预期状态码的请求';
    persist(root, run);
    await report(
      context,
      run,
      100,
      'completed',
      `性能场景${run.status === 'passed' ? '通过' : '失败'}`,
    );
    return {
      state: 'succeeded',
      result: {
        runId: run.id,
        status: run.status,
        metrics: run.metrics,
        durationMs: run.durationMs,
      },
    };
  } catch (error) {
    if (context.signal?.aborted || error?.code === 'PERF_RUN_CANCELLED') {
      const reason = context.signal?.reason || error;
      if (reason?.code === 'LEASE_LOST') throw reason;
      const partial = cancelledResult(error, context.signal);
      if (partial?.metrics) {
        run.metrics = partial.metrics;
        run.thresholds = partial.thresholds || [];
        run.progress = {
          elapsedMs: Math.round(partial.metrics.durationMs),
          startedRequests: partial.metrics.startedRequests,
          completedRequests: partial.metrics.completedRequests,
          successfulRequests: partial.metrics.successfulRequests,
          failedRequests: partial.metrics.failedRequests,
          abortedRequests: partial.metrics.abortedRequests,
          concurrency: scenario.load.concurrency,
        };
        run.durationMs = partial.metrics.durationMs;
        run.timeSeries = Array.isArray(partial.timeSeries) ? partial.timeSeries : [];
        run.stepMetrics = Array.isArray(partial.stepMetrics) ? partial.stepMetrics : [];
        run.monitoring = partial.monitoring || null;
        run.monitoringErrors = Number(partial.monitoringErrors) || 0;
      } else {
        run.durationMs = durationSince(run.startedAt);
      }
      run.status = 'cancelled';
      run.error = '性能运行已取消';
      run.finishedAt = new Date().toISOString();
      persist(root, run);
      await report(context, run, 100, 'cancelled', '性能运行已取消');
      throw reason;
    }
    run.status = 'blocked';
    run.error = error instanceof Error ? error.message : String(error);
    run.finishedAt = new Date().toISOString();
    run.durationMs = durationSince(run.startedAt);
    persist(root, run);
    await report(context, run, 100, 'blocked', '性能场景执行被阻断');
    return {
      state: 'blocked',
      error: run.error,
      result: { runId: run.id, status: run.status },
    };
  }
}
