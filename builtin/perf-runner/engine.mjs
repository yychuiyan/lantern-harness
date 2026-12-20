import { performance } from 'node:perf_hooks';

import { API_RUNNER_CONTRACT_VERSION } from '../api-runner/contracts.mjs';
import { apiRuntimeEnvironment, executeApiScenario } from '../api-runner/engine.mjs';
import { normalizePerfScenario, PERF_RUNNER_LIMITS } from './contracts.mjs';
import { computePerfMetrics, finalizePerfResult } from './metrics.mjs';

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

function addCount(map, key, amount = 1) {
  map.set(key, (map.get(key) || 0) + amount);
}

function flowRequestReservation(request) {
  if (!request || typeof request !== 'object') return 0;
  const repeat = request.repeat || {};
  if (repeat.forEach) return 1;
  return Math.max(1, Number(repeat.count) || 1);
}

function minimumFlowRequests(steps) {
  return steps.reduce((total, request) => total + flowRequestReservation(request), 0);
}

function sanitizedMonitoringMessage(error) {
  const code = String(error?.code || error?.name || 'MONITORING_DELIVERY_FAILED');
  return code.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 100) || 'MONITORING_DELIVERY_FAILED';
}

function resolveMonitoringHeaders(headers, environment) {
  const resolved = {};
  for (const [name, rawValue] of Object.entries(headers || {})) {
    const value = String(rawValue ?? '');
    const reference = value.match(/^\{\{\s*env:([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/);
    if (reference) {
      const secret = environment?.[reference[1]];
      if (secret === undefined || secret === null || secret === '') {
        throw Object.assign(new Error(`监控环境变量 ${reference[1]} 未配置`), {
          code: 'MONITORING_ENV_MISSING',
        });
      }
      resolved[name] = String(secret);
    } else {
      resolved[name] = value;
    }
  }
  return resolved;
}

function metricMapToObject(map) {
  return Object.fromEntries(
    [...map.entries()].sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
  );
}

export async function executePerfScenario(input, options = {}) {
  const scenario = normalizePerfScenario(input);
  const root = options.root || process.cwd();
  const runtimeEnvironment = apiRuntimeEnvironment(root, options.environment);
  const load = scenario.load;
  const durationMs = load.durationSeconds * 1000;
  const rampUpMs = load.rampUpSeconds * 1000;
  const startAt = performance.now();
  const wallStartAt = Date.now();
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
    requests: scenario.steps,
    stopOnFailure: false,
  };
  const flowReservation = Math.max(1, minimumFlowRequests(scenario.steps));
  const latencies = [];
  const statusCodes = new Map();
  const errors = new Map();
  const stepAccumulators = new Map();
  const timeSeries = [];
  const monitoring = {
    enabled: scenario.monitoring.length > 0,
    endpoints: scenario.monitoring.length,
    deliveries: 0,
    failures: 0,
    errors: [],
  };
  const pendingMonitoring = new Set();
  const lastMonitoringAt = new Map();
  let reservedRequests = 0;
  let startedRequests = 0;
  let successfulRequests = 0;
  let failedRequests = 0;
  let abortedRequests = 0;
  let totalBytes = 0;
  let lastProgressAt = startAt;

  const snapshot = () => ({
    elapsedMs: Math.max(0, Math.round(performance.now() - startAt)),
    timestamp: new Date().toISOString(),
    startedRequests,
    completedRequests: successfulRequests + failedRequests,
    successfulRequests,
    failedRequests,
    abortedRequests,
    concurrency: load.concurrency,
  });

  const appendTimeSeries = () => {
    if (timeSeries.length >= PERF_RUNNER_LIMITS.maxTimeSeriesPoints) return null;
    const point = snapshot();
    timeSeries.push(point);
    return point;
  };

  const monitoringPayload = (point) => ({
    type: 'lantern.perf.sample',
    scenario: scenario.name,
    timestamp: point.timestamp,
    elapsedMs: point.elapsedMs,
    startedRequests: point.startedRequests,
    completedRequests: point.completedRequests,
    successfulRequests: point.successfulRequests,
    failedRequests: point.failedRequests,
    abortedRequests: point.abortedRequests,
    concurrency: point.concurrency,
  });

  const deliverMonitoring = async (endpoint, endpointIndex, point) => {
    try {
      const headers = resolveMonitoringHeaders(endpoint.headers, runtimeEnvironment);
      const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...headers,
        },
        body: JSON.stringify(monitoringPayload(point)),
        signal: AbortSignal.timeout(3000),
      });
      if (response.body) await response.body.cancel().catch(() => {});
      if (!response.ok) {
        throw Object.assign(new Error('监控接收端返回非成功状态'), {
          code: `MONITORING_HTTP_${response.status}`,
        });
      }
      monitoring.deliveries += 1;
      lastMonitoringAt.set(endpointIndex, startAt + (performance.now() - startAt));
    } catch (error) {
      monitoring.failures += 1;
      monitoring.errors.push({
        endpoint: endpointIndex + 1,
        code: sanitizedMonitoringMessage(error),
      });
    }
  };

  const scheduleMonitoring = (point, force = false) => {
    const now = performance.now();
    for (let index = 0; index < scenario.monitoring.length; index += 1) {
      const endpoint = scenario.monitoring[index];
      const previous = lastMonitoringAt.get(index) ?? startAt;
      if (!force && now - previous < endpoint.sampleIntervalMs) continue;
      lastMonitoringAt.set(index, now);
      const task = deliverMonitoring(endpoint, index, point);
      pendingMonitoring.add(task);
      task.finally(() => pendingMonitoring.delete(task)).catch(() => {});
    }
  };

  const sampler = setInterval(() => {
    const point = appendTimeSeries();
    if (!point) return;
    scheduleMonitoring(point);
    const now = performance.now();
    if (now - lastProgressAt >= 500) {
      lastProgressAt = now;
      Promise.resolve(options.onProgress?.(point)).catch(() => {});
    }
  }, 500);

  const ensureStepAccumulator = (step) => {
    const key = String(step.id || `${step.method || 'HTTP'} ${step.url || ''}`);
    if (!stepAccumulators.has(key)) {
      stepAccumulators.set(key, {
        id: step.id || key,
        name: step.name || step.id || key,
        method: step.method || '',
        latencies: [],
        requests: 0,
        successfulRequests: 0,
        failedRequests: 0,
        blockedRequests: 0,
        skippedRequests: 0,
        totalBytes: 0,
        statusCodes: new Map(),
        errors: new Map(),
      });
    }
    return stepAccumulators.get(key);
  };

  const recordSkippedStep = (step) => {
    if (!step?.skipped) return;
    ensureStepAccumulator(step).skippedRequests += 1;
  };

  const recordCompletedStep = (step) => {
    if (step?.skipped || !step?.method || step?.status === 'pending') return;
    startedRequests += 1;
    const accumulator = ensureStepAccumulator(step);
    accumulator.requests += 1;
    const latencyMs = Math.max(0, Number(step.latencyMs) || 0);
    latencies.push(latencyMs);
    accumulator.latencies.push(latencyMs);
    if (step.httpStatus !== undefined) {
      addCount(statusCodes, String(step.httpStatus));
      addCount(accumulator.statusCodes, String(step.httpStatus));
    }
    const bytes = Math.max(0, Number(step.response?.bytes) || 0);
    totalBytes += bytes;
    accumulator.totalBytes += bytes;
    if (step.status === 'passed') {
      successfulRequests += 1;
      accumulator.successfulRequests += 1;
      return;
    }
    if (step.status === 'blocked') {
      failedRequests += 1;
      accumulator.blockedRequests += 1;
      accumulator.failedRequests += 1;
    } else {
      failedRequests += 1;
      accumulator.failedRequests += 1;
    }
    const errorKey =
      step.errorCode ||
      (step.httpStatus !== undefined ? `unexpected_status_${step.httpStatus}` : 'PERF_STEP_FAILED');
    addCount(errors, errorKey);
    addCount(accumulator.errors, errorKey);
  };

  const workers = Array.from({ length: load.concurrency }, async (_item, workerIndex) => {
    const startDelay = load.concurrency > 1 ? rampUpMs * (workerIndex / (load.concurrency - 1)) : 0;
    await delay(startDelay, parentSignal);
    while (
      !parentSignal?.aborted &&
      !deadlineController.signal.aborted &&
      performance.now() < endAt
    ) {
      if (reservedRequests + flowReservation > load.maxRequests) break;
      reservedRequests += flowReservation;
      let reportedRequests = 0;
      try {
        await executeApiScenario(runtimeScenario, {
          root,
          environment: options.environment,
          signal,
          deadline: Date.now() + durationMs + PERF_RUNNER_LIMITS.gracefulStopMs + 1000,
          maxResponseBytes: PERF_RUNNER_LIMITS.maxResponseBytes,
          onStep: (step) => {
            recordSkippedStep(step);
            if (step?.skipped || !step?.method || step?.status === 'pending') return;
            reportedRequests += 1;
            recordCompletedStep(step);
          },
        });
      } catch (error) {
        if (parentSignal?.aborted) {
          startedRequests += 1;
          abortedRequests += 1;
          throw parentSignal.reason || error;
        }
        if (deadlineController.signal.aborted) {
          startedRequests += 1;
          abortedRequests += 1;
          break;
        }
        startedRequests += 1;
        failedRequests += 1;
        addCount(errors, String(error?.code || 'PERF_FLOW_FAILED'));
      }
      const point = appendTimeSeries();
      if (point) {
        scheduleMonitoring(point);
        const now = performance.now();
        if (now - lastProgressAt >= 500 || timeSeries.length === 1) {
          lastProgressAt = now;
          await options.onProgress?.(point);
        }
      }
    }
  });

  const settled = await Promise.allSettled(workers);
  clearTimeout(deadlineTimer);
  clearInterval(sampler);
  const finalPoint = appendTimeSeries() || snapshot();
  scheduleMonitoring(finalPoint, true);
  await Promise.allSettled([...pendingMonitoring]);
  await options.onProgress?.(finalPoint);

  const duration = Math.max(1, performance.now() - startAt);
  const baseResult = finalizePerfResult({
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
  const stepMetrics = [...stepAccumulators.values()].map((accumulator) => {
    const metrics = computePerfMetrics({
      latencies: accumulator.latencies,
      startedRequests: accumulator.requests,
      successfulRequests: accumulator.successfulRequests,
      failedRequests: accumulator.failedRequests,
      abortedRequests: 0,
      statusCodes: accumulator.statusCodes,
      errors: accumulator.errors,
      totalBytes: accumulator.totalBytes,
      durationMs: duration,
    });
    return {
      id: accumulator.id,
      name: accumulator.name,
      method: accumulator.method,
      requests: accumulator.requests,
      successfulRequests: accumulator.successfulRequests,
      failedRequests: accumulator.failedRequests,
      blockedRequests: accumulator.blockedRequests,
      skippedRequests: accumulator.skippedRequests,
      minLatencyMs: metrics.minLatencyMs,
      meanLatencyMs: metrics.meanLatencyMs,
      p95LatencyMs: metrics.p95LatencyMs,
      maxLatencyMs: metrics.maxLatencyMs,
      totalBytes: accumulator.totalBytes,
      statusCodes: metricMapToObject(accumulator.statusCodes),
      errors: metricMapToObject(accumulator.errors),
    };
  });
  const result = {
    ...baseResult,
    ...(monitoring.failures > 0
      ? {
          status: 'failed',
          monitoringErrors: monitoring.failures,
        }
      : {}),
    timeSeries,
    stepMetrics,
    monitoring: {
      ...monitoring,
      errors: [...monitoring.errors],
      startedAt: new Date(wallStartAt).toISOString(),
    },
  };
  const rejected = settled.find((item) => item.status === 'rejected');
  if (parentSignal?.aborted || rejected) {
    const reason = parentSignal?.reason || rejected?.reason || abortError('性能场景执行被停止');
    reason.partialResult = { ...result, status: 'cancelled' };
    throw reason;
  }
  return result;
}
