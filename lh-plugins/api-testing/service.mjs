import crypto from 'node:crypto';

import { normalizeApiScenario } from '../../builtin/api-runner/contracts.mjs';
import { executeApiScenario } from '../../builtin/api-runner/engine.mjs';
import {
  createApiRunRecord,
  findApiRunByIdempotencyKey,
  listApiRunRecords,
  readApiRun,
  saveApiRun,
} from '../../builtin/api-runner/store.mjs';
import { enqueueQueueTask, getQueueTask, requestQueueCancel } from '../../builtin/queue/client.mjs';
import { guardCredentialExecution } from '../credential-governance/service.mjs';

const TERMINAL = new Set(['passed', 'failed', 'blocked', 'cancelled', 'interrupted']);

function fail(message, statusCode = 400, code = 'API_RUN_REQUEST_INVALID') {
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

function initialSteps(scenario) {
  return scenario.requests.map((request) => ({
    id: request.id,
    name: request.name,
    method: request.method,
    url: request.url,
    status: 'pending',
    skipped: true,
  }));
}

function summaryFor(steps, scenario) {
  return {
    total: scenario.requests.length,
    passed: steps.filter((step) => step.status === 'passed').length,
    failed: steps.filter((step) => step.status === 'failed').length,
    blocked: steps.filter((step) => step.status === 'blocked').length,
    skipped: steps.filter((step) => step.status === 'pending' || step.skipped).length,
  };
}

function persist(root, run) {
  run.updatedAt = new Date().toISOString();
  return saveApiRun(root, run);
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
    run.error ||= 'API 运行已取消';
    run.finishedAt ||= String(task.finishedAt || new Date().toISOString());
    changed = true;
  } else if (['failed', 'blocked'].includes(task.state)) {
    run.status =
      task.lastError === 'lease_expired' && ['running', 'cancelling'].includes(run.status)
        ? 'interrupted'
        : task.state === 'blocked'
          ? 'blocked'
          : 'failed';
    run.error ||= task.lastError || 'API 队列任务执行失败';
    run.finishedAt ||= String(task.finishedAt || new Date().toISOString());
    changed = true;
  } else if (
    task.state === 'succeeded' &&
    ['queued', 'running', 'cancelling'].includes(run.status)
  ) {
    run.status = 'interrupted';
    run.error = '队列任务已结束，但运行结果未完成写入';
    run.finishedAt ||= String(task.finishedAt || new Date().toISOString());
    changed = true;
  }
  if (changed) {
    run.summary = summaryFor(run.steps || [], run.scenario);
    persist(root, run);
  }
  return run;
}

export function previewApiRun(raw) {
  return normalizeApiScenario(raw);
}

export function submitApiRun(root, raw = {}) {
  const scenario = normalizeApiScenario(raw.scenario);
  const idempotencyKey =
    clean(raw.idempotencyKey, 120) || `api-ui-${crypto.randomUUID().replaceAll('-', '')}`;
  const existing = findApiRunByIdempotencyKey(root, idempotencyKey);
  if (existing) {
    const current = reconcile(root, existing);
    return {
      run: view(current),
      task: current.queueTaskId ? getQueueTask(root, current.queueTaskId) : null,
      duplicate: true,
    };
  }
  guardCredentialExecution(root, {
    executor: 'api_run',
    environment: raw.credentialEnvironment ?? 'local',
    confirmCredentialUse: raw.confirmCredentialUse === true,
  });
  let run = createApiRunRecord(root, scenario, idempotencyKey);
  try {
    const queued = enqueueQueueTask(root, {
      idempotencyKey: `api-run:${run.id}`,
      kind: 'api_run',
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

export function getApiRun(root, id) {
  const found = readApiRun(root, id);
  if (!found) fail('API 运行不存在', 404, 'API_RUN_NOT_FOUND');
  return view(reconcile(root, found));
}

export function listApiRuns(root, options = {}) {
  return listApiRunRecords(root, options).map((run) => view(reconcile(root, run)));
}

export function cancelApiRun(root, id) {
  const current = getApiRun(root, id);
  if (TERMINAL.has(current.status)) return current;
  if (current.queueTaskId) requestQueueCancel(root, current.queueTaskId, '用户取消 API 运行');
  const stored = readApiRun(root, id);
  stored.status = 'cancelling';
  stored.updatedAt = new Date().toISOString();
  saveApiRun(root, stored);
  return view(stored);
}

async function report(context, run, progress, phase, message) {
  await context.reportProgress?.({
    progress,
    phase,
    message: `${message} · ${run.name}`,
  });
}

export async function runQueuedApiRun(root, task, context = {}) {
  const runId = clean(task?.payload?.runId, 80);
  const stored = runId ? readApiRun(root, runId) : null;
  if (!stored) {
    return {
      state: 'blocked',
      error: 'API 运行记录不存在',
      result: { runId, status: 'blocked' },
    };
  }
  if (TERMINAL.has(stored.status)) {
    return {
      state: 'succeeded',
      result: { runId: stored.id, status: stored.status, duplicate: true },
    };
  }
  const scenario = normalizeApiScenario(stored.scenario);
  const run = {
    ...stored,
    scenario,
    status: 'running',
    startedAt: stored.startedAt || new Date().toISOString(),
    finishedAt: '',
    error: '',
    steps: initialSteps(scenario),
    summary: summaryFor(initialSteps(scenario), scenario),
  };
  persist(root, run);
  await report(context, run, 0, 'starting', '开始执行 API 场景');

  try {
    const result = await executeApiScenario(scenario, {
      root,
      signal: context.signal,
      onStep: async (step, done) => {
        const index = run.steps.findIndex((item) => item.id === step.id);
        if (index >= 0) run.steps[index] = step;
        else run.steps.push(step);
        run.summary = summaryFor(run.steps, run.scenario);
        run.durationMs = Date.now() - new Date(run.startedAt).getTime();
        persist(root, run);
        await report(
          context,
          run,
          Math.min(99, Math.round((done / Math.max(1, run.scenario.requests.length)) * 100)),
          'request',
          `已完成 ${done}/${run.scenario.requests.length} 个请求`,
        );
      },
    });
    run.status = result.status;
    run.summary = result.summary;
    run.steps = result.steps;
    run.durationMs = result.durationMs;
    run.finishedAt = result.finishedAt;
    run.error =
      result.status === 'passed'
        ? ''
        : result.summary.blocked
          ? `${result.summary.blocked} 个请求被安全策略阻断`
          : `${result.summary.failed} 个请求未通过断言或执行失败`;
    persist(root, run);
    await report(
      context,
      run,
      100,
      'completed',
      `API 场景${run.status === 'passed' ? '通过' : '失败'}`,
    );
    return {
      state: 'succeeded',
      result: {
        runId: run.id,
        status: run.status,
        summary: run.summary,
        durationMs: run.durationMs,
      },
    };
  } catch (error) {
    if (context.signal?.aborted) {
      const reason = context.signal.reason || error;
      if (reason?.code === 'LEASE_LOST') throw reason;
      run.status = 'cancelled';
      run.error = 'API 场景运行已停止';
      run.finishedAt = new Date().toISOString();
      run.durationMs = Date.now() - new Date(run.startedAt).getTime();
      run.summary = summaryFor(run.steps, run.scenario);
      persist(root, run);
      throw reason;
    }
    run.status = 'blocked';
    run.error = error instanceof Error ? error.message : String(error);
    run.finishedAt = new Date().toISOString();
    run.durationMs = Date.now() - new Date(run.startedAt).getTime();
    run.summary = summaryFor(run.steps, run.scenario);
    persist(root, run);
    await report(context, run, 100, 'blocked', 'API 场景执行被阻断');
    return {
      state: 'blocked',
      error: run.error,
      result: { runId: run.id, status: run.status, summary: run.summary },
    };
  }
}
