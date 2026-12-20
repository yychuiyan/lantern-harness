export type PerfRunStatus =
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'interrupted';

export interface PerfMetrics {
  durationMs: number;
  startedRequests: number;
  completedRequests: number;
  successfulRequests: number;
  failedRequests: number;
  abortedRequests: number;
  requestsPerSecond: number;
  bytesPerSecond: number;
  totalBytes: number;
  successRate: number;
  errorRate: number;
  minLatencyMs: number;
  meanLatencyMs: number;
  p50LatencyMs: number;
  p90LatencyMs: number;
  p95LatencyMs: number;
  p99LatencyMs: number;
  maxLatencyMs: number;
  statusCodes: Record<string, number>;
  errors: Record<string, number>;
}

export interface PerfThresholdResult {
  index: number;
  type: string;
  operator: string;
  expected: number;
  actual: number;
  passed: boolean;
  message: string;
}

export interface PerfProgress {
  elapsedMs: number;
  startedRequests: number;
  completedRequests: number;
  successfulRequests: number;
  failedRequests: number;
  abortedRequests: number;
  concurrency: number;
}

export interface PerfTimeSeriesPoint extends PerfProgress {
  timestamp: string;
}

export interface PerfStepMetrics {
  id: string;
  name: string;
  method: string;
  requests: number;
  successfulRequests: number;
  failedRequests: number;
  blockedRequests: number;
  skippedRequests: number;
  minLatencyMs: number;
  meanLatencyMs: number;
  p95LatencyMs: number;
  maxLatencyMs: number;
  totalBytes: number;
  statusCodes: Record<string, number>;
  errors: Record<string, number>;
}

export interface PerfRun {
  contractVersion: number;
  id: string;
  idempotencyKey: string;
  name: string;
  status: PerfRunStatus;
  scenario?: Record<string, unknown>;
  queueTaskId?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs: number;
  progress: PerfProgress;
  metrics: PerfMetrics | null;
  thresholds: PerfThresholdResult[];
  timeSeries?: PerfTimeSeriesPoint[];
  stepMetrics?: PerfStepMetrics[];
  monitoring?: {
    enabled: boolean;
    endpoints: number;
    deliveries: number;
    failures: number;
    errors: Array<{ endpoint: number; code: string }>;
  };
  monitoringErrors?: number;
  error?: string;
  secretsReturned?: boolean;
}

export interface PerfRunnerContract {
  version: number;
  statuses: string[];
  metricNames: string[];
  thresholdTypes: string[];
  thresholdOperators: string[];
  limits: Record<string, number>;
  security: Record<string, boolean>;
  loadModel: string;
  sample: Record<string, unknown>;
}

export const PERF_RUNNER_SAMPLE_TEXT = JSON.stringify(
  {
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
  },
  null,
  2,
);

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/__tb_perf_runner${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });
  const data = (await response.json().catch(() => null)) as
    (T & { ok?: boolean; error?: string; code?: string }) | null;
  if (!response.ok || !data?.ok) {
    const error = new Error(data?.error || `性能测试执行请求失败（${response.status}）`);
    (error as Error & { code?: string }).code = data?.code;
    throw error;
  }
  return data;
}

export function parsePerfScenarioText(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `场景 JSON 语法错误：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('场景 JSON 顶层必须是对象');
  }
  return value as Record<string, unknown>;
}

export async function fetchPerfRunnerHealth(): Promise<{
  ok: true;
  enabled: boolean;
}> {
  return requestJson('/health');
}

export async function fetchPerfTestingHealth(): Promise<boolean> {
  try {
    await fetchPerfRunnerHealth();
    return true;
  } catch {
    return false;
  }
}

export async function fetchPerfRunnerContract(): Promise<PerfRunnerContract> {
  const data = await requestJson<{ contract: PerfRunnerContract }>('/contract');
  return data.contract;
}

export async function previewPerfRun(
  scenario: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const data = await requestJson<{ scenario: Record<string, unknown> }>('/preview', {
    method: 'POST',
    body: JSON.stringify(scenario),
  });
  return data.scenario;
}

export async function importPerfScenarioProject(
  source: string,
  options: {
    format?: 'k6' | 'jmeter' | 'locust' | '';
    name?: string;
    baseURL?: string;
    concurrency?: number;
    durationSeconds?: number;
    rampUpSeconds?: number;
    maxRequests?: number;
  } = {},
): Promise<{
  format: string;
  scenario: Record<string, unknown>;
  warnings: string[];
  executed: boolean;
  sourceStored: boolean;
}> {
  return requestJson('/import', {
    method: 'POST',
    body: JSON.stringify({ source, ...options }),
  });
}

export async function submitPerfRun(
  scenario: Record<string, unknown>,
  idempotencyKey: string,
  confirmLoad: boolean,
): Promise<{ run: PerfRun; duplicate?: boolean }> {
  return requestJson('/runs', {
    method: 'POST',
    body: JSON.stringify({ scenario, idempotencyKey, confirmLoad }),
  });
}

export async function listPerfRuns(
  options: {
    status?: string;
    limit?: number;
  } = {},
): Promise<PerfRun[]> {
  const query = new URLSearchParams();
  if (options.status) query.set('status', options.status);
  if (options.limit) query.set('limit', String(options.limit));
  const suffix = query.toString() ? `?${query}` : '';
  const data = await requestJson<{ runs: PerfRun[] }>(`/runs${suffix}`);
  return data.runs || [];
}

export async function getPerfRun(runId: string): Promise<PerfRun> {
  const data = await requestJson<{ run: PerfRun }>(`/runs/${encodeURIComponent(runId)}`);
  return data.run;
}

export async function cancelPerfRun(runId: string): Promise<PerfRun> {
  const data = await requestJson<{ run: PerfRun }>(`/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
    body: '{}',
  });
  return data.run;
}

export function isTerminalPerfRunStatus(status: string): boolean {
  return ['passed', 'failed', 'blocked', 'cancelled', 'interrupted'].includes(status);
}
