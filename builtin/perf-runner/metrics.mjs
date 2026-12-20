import { PERF_RUNNER_CONTRACT_VERSION } from './contracts.mjs';

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function statusMapToObject(map) {
  return Object.fromEntries(
    [...map.entries()].sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
  );
}

export function computePerfMetrics(input = {}) {
  const latencies = (Array.isArray(input.latencies) ? input.latencies : [])
    .map(Number)
    .filter((value) => Number.isFinite(value) && value >= 0)
    .sort((left, right) => left - right);
  const startedRequests = Math.max(0, Math.trunc(Number(input.startedRequests) || 0));
  const successfulRequests = Math.max(0, Math.trunc(Number(input.successfulRequests) || 0));
  const failedRequests = Math.max(0, Math.trunc(Number(input.failedRequests) || 0));
  const abortedRequests = Math.max(0, Math.trunc(Number(input.abortedRequests) || 0));
  const completedRequests = successfulRequests + failedRequests;
  const durationMs = Math.max(1, Number(input.durationMs) || 1);
  const totalBytes = Math.max(0, Number(input.totalBytes) || 0);
  const successRate = completedRequests ? successfulRequests / completedRequests : 0;
  const errorRate = completedRequests ? failedRequests / completedRequests : 0;
  const meanLatencyMs = latencies.length
    ? latencies.reduce((total, value) => total + value, 0) / latencies.length
    : 0;
  return {
    contractVersion: PERF_RUNNER_CONTRACT_VERSION,
    durationMs: round(durationMs),
    startedRequests,
    completedRequests,
    successfulRequests,
    failedRequests,
    abortedRequests,
    requestsPerSecond: round(completedRequests / (durationMs / 1000)),
    bytesPerSecond: round(totalBytes / (durationMs / 1000)),
    totalBytes: Math.round(totalBytes),
    successRate: round(successRate, 6),
    errorRate: round(errorRate, 6),
    minLatencyMs: round(latencies[0] || 0),
    meanLatencyMs: round(meanLatencyMs),
    p50LatencyMs: round(percentile(latencies, 50)),
    p90LatencyMs: round(percentile(latencies, 90)),
    p95LatencyMs: round(percentile(latencies, 95)),
    p99LatencyMs: round(percentile(latencies, 99)),
    maxLatencyMs: round(latencies.at(-1) || 0),
    statusCodes: statusMapToObject(input.statusCodes || new Map()),
    errors: statusMapToObject(input.errors || new Map()),
  };
}

function compare(actual, operator, expected) {
  if (operator === 'less_than') return actual < expected;
  if (operator === 'less_than_or_equal') return actual <= expected;
  if (operator === 'greater_than') return actual > expected;
  if (operator === 'greater_than_or_equal') return actual >= expected;
  if (operator === 'equals') return actual === expected;
  if (operator === 'not_equals') return actual !== expected;
  return false;
}

export function evaluatePerfThresholds(thresholds, metrics) {
  return thresholds.map((threshold, index) => {
    const actual = Number(metrics[threshold.type]);
    const value = Number.isFinite(actual) ? actual : 0;
    const passed = compare(value, threshold.operator, threshold.value);
    return {
      index: index + 1,
      type: threshold.type,
      operator: threshold.operator,
      expected: threshold.value,
      actual: value,
      passed,
      message: passed
        ? ''
        : `${threshold.type} ${value} 不满足 ${threshold.operator} ${threshold.value}`,
    };
  });
}

export function finalizePerfResult(input) {
  const metrics = computePerfMetrics(input);
  const thresholds = evaluatePerfThresholds(input.thresholds || [], metrics);
  const hasErrorTolerance = thresholds.some(
    (item) => item.type === 'errorRate' || item.type === 'successRate',
  );
  const passed =
    metrics.completedRequests > 0 &&
    thresholds.length > 0 &&
    thresholds.every((item) => item.passed) &&
    (hasErrorTolerance || metrics.failedRequests === 0) &&
    metrics.abortedRequests === 0;
  return {
    status: passed ? 'passed' : 'failed',
    metrics,
    thresholds,
    finishedAt: new Date().toISOString(),
  };
}
