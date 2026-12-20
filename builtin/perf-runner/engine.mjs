import { performance } from 'node:perf_hooks';

import { API_RUNNER_CONTRACT_VERSION } from '../api-runner/contracts.mjs';
import { createApiExecutionContext, executePreparedRequest } from '../api-runner/engine.mjs';
import { normalizePerfScenario, PERF_RUNNER_LIMITS } from './contracts.mjs';
import { finalizePerfResult } from './metrics.mjs';

function abortError(message, code = 'PERF_RUN_CANCELLED') {
  return Object.assign(new Error(message), { code });
}

function delay(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || abortError('性能运行已停止'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason || abortError('性能运行已停止'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function addCount(map, key) {
  map.set(key, (map.get(key) || 0) + 1);
}

function expectedStatus(scenario, status) {
  if (scenario.expectedStatuses.length) return scenario.expectedStatuses.includes(status);
  return status >= 200 && status < 300;
}

export async function executePerfScenario(input, options = {}) {
  const scenario = normalizePerfScenario(input);
  const load = scenario.load;
  const durationMs = load.durationSeconds * 1000;
  const rampUpMs = load.rampUpSeconds * 1000;
  const startAt = performance.now();
  const endAt = startAt + durationMs;
  const parentSignal = options.signal;
  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(() => {
    deadlineController.abort(abortError('性能运行达到持续时长后的收尾上限', 'PERF_LOAD_DEADLINE'));
  }, durationMs + PERF_RUNNER_LIMITS.gracefulStopMs);
  const signal = parentSignal
    ? AbortSignal.any([parentSignal, deadlineController.signal])
    : deadlineController.signal;
  const runtimeScenario = {
    contractVersion: API_RUNNER_CONTRACT_VERSION,
    name: scenario.name,
    baseURL: scenario.baseURL,
    allowedOrigins: scenario.allowedOrigins,
    variables: scenario.variables,
    maxElapsedMs: durationMs + PERF_RUNNER_LIMITS.gracefulStopMs,
    requests: [scenario.target],
  };
  const context = createApiExecutionContext(runtimeScenario, {
    root: options.root || process.cwd(),
    environment: options.environment,
    signal,
    // 让性能执行器自己的收尾信号先于 API 单请求超时触发，避免同一截止时刻出现竞态。
    deadline: Date.now() + durationMs + PERF_RUNNER_LIMITS.gracefulStopMs + 1000,
    maxResponseBytes: PERF_RUNNER_LIMITS.maxResponseBytes,
  });
  const latencies = [];
  const statusCodes = new Map();
  const errors = new Map();
  let slots = 0;
  let startedRequests = 0;
  let successfulRequests = 0;
  let failedRequests = 0;
  let abortedRequests = 0;
  let totalBytes = 0;
  let lastProgressAt = startAt;

  const snapshot = () => ({
    elapsedMs: Math.max(0, Math.round(performance.now() - startAt)),
    startedRequests,
    completedRequests: successfulRequests + failedRequests,
    successfulRequests,
    failedRequests,
    abortedRequests,
    concurrency: load.concurrency,
  });

  const emitProgress = async (force = false) => {
    const now = performance.now();
    if (!force && now - lastProgressAt < 500) return;
    lastProgressAt = now;
    await options.onProgress?.(snapshot());
  };

  const workers = Array.from({ length: load.concurrency }, async (_item, workerIndex) => {
    const startDelay = load.concurrency > 1 ? rampUpMs * (workerIndex / (load.concurrency - 1)) : 0;
    await delay(startDelay, parentSignal);
    while (
      !parentSignal?.aborted &&
      !deadlineController.signal.aborted &&
      performance.now() < endAt
    ) {
      if (slots >= load.maxRequests) break;
      slots += 1;
      startedRequests += 1;
      const requestStartedAt = performance.now();
      try {
        const exchange = await executePreparedRequest(scenario.target, context);
        const latencyMs = Math.max(0, performance.now() - requestStartedAt);
        latencies.push(latencyMs);
        totalBytes += exchange.response.bytes;
        const status = exchange.response.status;
        addCount(statusCodes, String(status));
        if (expectedStatus(scenario, status)) {
          successfulRequests += 1;
        } else {
          failedRequests += 1;
          addCount(errors, `unexpected_status_${status}`);
        }
      } catch (error) {
        if (parentSignal?.aborted) {
          abortedRequests += 1;
          throw parentSignal.reason || error;
        }
        if (deadlineController.signal.aborted) {
          abortedRequests += 1;
          break;
        }
        latencies.push(Math.max(0, performance.now() - requestStartedAt));
        failedRequests += 1;
        addCount(errors, String(error?.code || 'PERF_REQUEST_FAILED'));
      }
      await emitProgress();
    }
  });

  const settled = await Promise.allSettled(workers);
  clearTimeout(deadlineTimer);
  const duration = Math.max(1, performance.now() - startAt);
  const result = finalizePerfResult({
    latencies,
    startedRequests,
    successfulRequests,
    failedRequests,
    abortedRequests,
    statusCodes,
    errors,
    totalBytes,
    durationMs: duration,
    thresholds: scenario.thresholds,
  });
  await emitProgress(true);
  const rejected = settled.find((item) => item.status === 'rejected');
  if (parentSignal?.aborted || rejected) {
    const reason = parentSignal?.reason || rejected?.reason || abortError('性能场景执行被停止');
    reason.partialResult = { ...result, status: 'cancelled' };
    throw reason;
  }
  return result;
}
