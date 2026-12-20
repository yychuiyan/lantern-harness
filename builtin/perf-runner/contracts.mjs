import { normalizeApiScenario } from '../api-runner/contracts.mjs';

export const PERF_RUNNER_CONTRACT_VERSION = 1;

export const PERF_RUN_STATUSES = Object.freeze([
  'queued',
  'running',
  'cancelling',
  'passed',
  'failed',
  'blocked',
  'cancelled',
  'interrupted',
]);

export const PERF_METRIC_NAMES = Object.freeze([
  'durationMs',
  'requestsPerSecond',
  'bytesPerSecond',
  'totalBytes',
  'successRate',
  'errorRate',
  'startedRequests',
  'completedRequests',
  'successfulRequests',
  'failedRequests',
  'abortedRequests',
  'minLatencyMs',
  'meanLatencyMs',
  'p50LatencyMs',
  'p90LatencyMs',
  'p95LatencyMs',
  'p99LatencyMs',
  'maxLatencyMs',
  'statusCodes',
  'errors',
]);

export const PERF_THRESHOLD_TYPES = Object.freeze([
  'errorRate',
  'successRate',
  'requestsPerSecond',
  'meanLatencyMs',
  'p50LatencyMs',
  'p90LatencyMs',
  'p95LatencyMs',
  'p99LatencyMs',
  'maxLatencyMs',
  'failedRequests',
  'completedRequests',
]);

export const PERF_THRESHOLD_OPERATORS = Object.freeze([
  'less_than',
  'less_than_or_equal',
  'greater_than',
  'greater_than_or_equal',
  'equals',
  'not_equals',
]);

export const PERF_RUNNER_LIMITS = Object.freeze({
  minConcurrency: 1,
  maxConcurrency: 100,
  minDurationSeconds: 1,
  maxDurationSeconds: 3600,
  maxRequests: 200_000,
  maxThresholds: 30,
  maxResponseBytes: 64 * 1024,
  gracefulStopMs: 2000,
  maxSteps: 50,
  maxMonitoringEndpoints: 4,
  maxTimeSeriesPoints: 7201,
});

export const PERF_RUNNER_SAMPLE_SCENARIO = Object.freeze({
  name: '健康接口 5 并发',
  baseURL: 'http://127.0.0.1:3000',
  target: {
    method: 'GET',
    url: '/health',
    headers: {
      Authorization: 'Bearer {{env:API_TOKEN}}',
    },
  },
  load: {
    concurrency: 5,
    durationSeconds: 10,
    rampUpSeconds: 2,
    maxRequests: 10000,
  },
  thresholds: [
    { type: 'errorRate', operator: 'less_than_or_equal', value: 0.01 },
    { type: 'p95LatencyMs', operator: 'less_than', value: 500 },
  ],
});

const RATE_THRESHOLDS = new Set(['errorRate', 'successRate']);

function fail(message, statusCode = 400, code = 'PERF_SCENARIO_INVALID') {
  throw Object.assign(new Error(message), { statusCode, code });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function numberInRange(value, label, min, max, integer = false) {
  const number = Number(value);
  if (
    !Number.isFinite(number) ||
    number < min ||
    number > max ||
    (integer && !Number.isInteger(number))
  ) {
    fail(`${label} 必须在 ${min}–${max} 之间${integer ? '，且为整数' : ''}`);
  }
  return number;
}

function normalizeExpectedStatuses(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail('expectedStatuses 必须是 HTTP 状态码数组');
  if (value.length > 100) fail('expectedStatuses 最多包含 100 个状态码');
  const statuses = value.map((item) => {
    const status = Number(item);
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      fail(`expectedStatuses 包含无效状态码：${item}`);
    }
    return status;
  });
  return [...new Set(statuses)].sort((left, right) => left - right);
}

function normalizeLoad(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('load 必须是对象，并明确 concurrency 与 durationSeconds');
  }
  const concurrency = numberInRange(
    raw.concurrency,
    'load.concurrency',
    PERF_RUNNER_LIMITS.minConcurrency,
    PERF_RUNNER_LIMITS.maxConcurrency,
    true,
  );
  const durationSeconds = numberInRange(
    raw.durationSeconds,
    'load.durationSeconds',
    PERF_RUNNER_LIMITS.minDurationSeconds,
    PERF_RUNNER_LIMITS.maxDurationSeconds,
  );
  const rampUpSeconds = numberInRange(
    raw.rampUpSeconds ?? 0,
    'load.rampUpSeconds',
    0,
    durationSeconds,
  );
  if (rampUpSeconds >= durationSeconds) {
    fail('load.rampUpSeconds 必须小于 load.durationSeconds');
  }
  const maxRequests = numberInRange(
    raw.maxRequests ?? 100_000,
    'load.maxRequests',
    1,
    PERF_RUNNER_LIMITS.maxRequests,
    true,
  );
  return {
    concurrency,
    durationSeconds,
    rampUpSeconds,
    maxRequests,
  };
}

function normalizeThresholds(raw) {
  if (!Array.isArray(raw) || !raw.length) fail('thresholds 必须是非空数组');
  if (raw.length > PERF_RUNNER_LIMITS.maxThresholds) {
    fail(`thresholds 最多 ${PERF_RUNNER_LIMITS.maxThresholds} 条`);
  }
  return raw.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail(`第 ${index + 1} 条阈值必须是对象`);
    }
    const type = clean(item.type, 60);
    if (!PERF_THRESHOLD_TYPES.includes(type)) fail(`第 ${index + 1} 条阈值类型不支持：${type}`);
    const operator = clean(item.operator || 'less_than_or_equal', 60);
    if (!PERF_THRESHOLD_OPERATORS.includes(operator)) {
      fail(`第 ${index + 1} 条阈值操作符不支持：${operator}`);
    }
    const value = Number(item.value);
    if (!Number.isFinite(value) || value < 0) {
      fail(`第 ${index + 1} 条阈值 value 必须是非负有限数字`);
    }
    if (RATE_THRESHOLDS.has(type) && value > 1) {
      fail(`${type} 阈值必须使用 0–1 比例，例如 1% 写 0.01`);
    }
    return { type, operator, value };
  });
}

function normalizeMonitoring(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail('monitoring 必须是数组');
  if (raw.length > PERF_RUNNER_LIMITS.maxMonitoringEndpoints) {
    fail(`monitoring 最多 ${PERF_RUNNER_LIMITS.maxMonitoringEndpoints} 项`);
  }
  return raw.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail(`第 ${index + 1} 个 monitoring 配置必须是对象`);
    }
    const rawUrl = clean(item.url, 2000);
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      fail(`第 ${index + 1} 个 monitoring.url 不合法`);
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      fail('monitoring.url 只支持不含账号密码的 HTTP / HTTPS');
    }
    const headers =
      item.headers && typeof item.headers === 'object' && !Array.isArray(item.headers)
        ? item.headers
        : {};
    if (Object.keys(headers).length > 20) fail('monitoring.headers 最多 20 项');
    for (const [name, value] of Object.entries(headers)) {
      const text = clean(value, 4000);
      if (/[\r\n]/.test(text)) fail(`monitoring header ${name} 不能包含换行`);
      if (
        /(?:authorization|token|secret|password|api[-_]?key|cookie)/i.test(name) &&
        !/^\{\{\s*env:[A-Za-z_][A-Za-z0-9_]*\s*\}\}$/.test(text)
      ) {
        fail(`监控请求头 ${name} 必须使用 {{env:NAME}} 引用`);
      }
      headers[name] = text;
    }
    return {
      type: clean(item.type, 30) || 'webhook',
      url: url.toString(),
      headers,
      sampleIntervalMs: numberInRange(
        item.sampleIntervalMs ?? 1000,
        'monitoring.sampleIntervalMs',
        500,
        10_000,
        true,
      ),
    };
  });
}

function defaultPerfAssertions(expectedStatuses) {
  const statuses = expectedStatuses.length
    ? expectedStatuses
    : Array.from({ length: 100 }, (_item, index) => 200 + index);
  return [{ type: 'status', operator: 'in', expected: statuses, name: '性能请求期望状态码' }];
}

function rawPerfSteps(raw, defaultStatuses) {
  const list = Array.isArray(raw.steps)
    ? raw.steps
    : raw.target && typeof raw.target === 'object'
      ? [raw.target]
      : [];
  if (!list.length) fail('必须提供 target 或非空 steps');
  if (list.length > PERF_RUNNER_LIMITS.maxSteps) {
    fail(`性能场景最多 ${PERF_RUNNER_LIMITS.maxSteps} 个步骤`);
  }
  return list.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail(`第 ${index + 1} 个性能步骤必须是对象`);
    }
    const assertions =
      Array.isArray(item.assertions) && item.assertions.length
        ? item.assertions
        : defaultPerfAssertions(defaultStatuses);
    return {
      ...item,
      id: item.id || (list.length === 1 ? 'perf-target' : `step-${index + 1}`),
      name: item.name || (list.length === 1 ? '性能目标' : `步骤 ${index + 1}`),
      assertions,
    };
  });
}

export function normalizePerfScenario(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('性能场景必须是 JSON 对象');
  }
  const targetRaw =
    raw.target && typeof raw.target === 'object' && !Array.isArray(raw.target) ? raw.target : null;
  if (!targetRaw && !Array.isArray(raw.steps)) fail('target 或 steps 必须是非空对象 / 数组');
  const expectedStatuses = normalizeExpectedStatuses(
    raw.expectedStatuses === undefined ? targetRaw?.expectedStatuses : raw.expectedStatuses,
  );
  const rawSteps = rawPerfSteps(raw, expectedStatuses);
  const apiScenario = normalizeApiScenario({
    name: raw.name || '性能场景',
    baseURL: raw.baseURL,
    allowedOrigins: raw.allowedOrigins,
    variables: raw.variables,
    timeoutMs: raw.timeoutMs ?? targetRaw?.timeoutMs,
    followRedirects: raw.followRedirects ?? targetRaw?.followRedirects,
    maxRedirects: raw.maxRedirects ?? targetRaw?.maxRedirects,
    requests: rawSteps,
  });
  if (apiScenario.requests.length > PERF_RUNNER_LIMITS.maxSteps) {
    fail(`性能场景最多 ${PERF_RUNNER_LIMITS.maxSteps} 个步骤`);
  }
  const request = apiScenario.requests[0];
  return {
    contractVersion: PERF_RUNNER_CONTRACT_VERSION,
    name: apiScenario.name,
    baseURL: apiScenario.baseURL,
    allowedOrigins: apiScenario.allowedOrigins,
    variables: apiScenario.variables,
    steps: apiScenario.requests,
    target: {
      method: request.method,
      url: request.url,
      headers: request.headers,
      query: request.query,
      ...(request.body === undefined ? {} : { body: request.body }),
      timeoutMs: request.timeoutMs,
      followRedirects: request.followRedirects,
      maxRedirects: request.maxRedirects,
    },
    expectedStatuses,
    load: normalizeLoad(raw.load),
    thresholds: normalizeThresholds(raw.thresholds),
    monitoring: normalizeMonitoring(raw.monitoring),
  };
}

export function perfRunnerContractSummary() {
  return {
    version: PERF_RUNNER_CONTRACT_VERSION,
    statuses: [...PERF_RUN_STATUSES],
    metricNames: [...PERF_METRIC_NAMES],
    thresholdTypes: [...PERF_THRESHOLD_TYPES],
    thresholdOperators: [...PERF_THRESHOLD_OPERATORS],
    limits: { ...PERF_RUNNER_LIMITS },
    security: {
      allowedOriginsRequired: true,
      explicitLoadConfirmationRequired: true,
      redirectOriginsChecked: true,
      credentialsInURL: false,
      secretsPersisted: false,
      sameOriginResourceLock: true,
    },
    loadModel: 'fixed-concurrency',
    capabilities: [
      'single-request',
      'multi-step-flow',
      'script-hooks',
      'time-series',
      'monitoring-webhook',
    ],
    sample: PERF_RUNNER_SAMPLE_SCENARIO,
  };
}
