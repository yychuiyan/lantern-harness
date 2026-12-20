export type ApiRunStatus =
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'interrupted';

export interface ApiRunAssertion {
  index: number;
  name: string;
  type: string;
  operator: string;
  path?: string;
  header?: string;
  expected?: unknown;
  actual?: unknown;
  passed: boolean;
  message: string;
}

export interface ApiRunStep {
  id: string;
  name: string;
  method: string;
  url: string;
  status: string;
  skipped?: boolean;
  httpStatus?: number;
  latencyMs?: number;
  request?: {
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: string;
    bodyKind?: string;
  };
  response?: {
    status: number;
    statusText: string;
    headers: Record<string, string>;
    contentType: string;
    bodyText: string;
    bytes: number;
    truncated: boolean;
    latencyMs: number;
  };
  redirects?: Array<{ status: number; from: string; to: string }>;
  assertions?: ApiRunAssertion[];
  extractions?: Array<{
    name: string;
    source: string;
    path?: string;
    ok: boolean;
    value?: unknown;
  }>;
  error?: string;
  errorCode?: string;
}

export interface ApiRunSummary {
  total: number;
  passed: number;
  failed: number;
  blocked: number;
  skipped: number;
}

export interface ApiRun {
  contractVersion: number;
  id: string;
  idempotencyKey: string;
  name: string;
  status: ApiRunStatus;
  scenario?: Record<string, unknown>;
  queueTaskId?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs: number;
  summary: ApiRunSummary;
  steps: ApiRunStep[];
  error?: string;
  secretsReturned?: boolean;
}

export interface ApiRunnerContract {
  version: number;
  statuses: string[];
  stepStatuses: string[];
  methods: string[];
  assertionTypes: string[];
  assertionOperators: string[];
  variableSyntax: string[];
  limits: Record<string, number>;
  security: Record<string, boolean>;
  sample: Record<string, unknown>;
}

export const API_RUNNER_SAMPLE_TEXT = JSON.stringify(
  {
    name: '创建并读取用户',
    baseURL: 'http://127.0.0.1:3000',
    variables: {
      userName: 'Lantern API',
    },
    requests: [
      {
        id: 'create-user',
        name: '创建用户',
        method: 'POST',
        url: '/users',
        headers: {
          Authorization: 'Bearer {{env:API_TOKEN}}',
        },
        body: {
          name: '{{userName}}',
        },
        assertions: [
          { type: 'status', operator: 'equals', expected: 201 },
          {
            type: 'json',
            path: '$.name',
            operator: 'equals',
            expected: '{{userName}}',
          },
        ],
        extract: {
          userId: '$.id',
        },
      },
      {
        id: 'read-user',
        name: '读取刚创建的用户',
        method: 'GET',
        url: '/users/{{userId}}',
        headers: {
          Authorization: 'Bearer {{env:API_TOKEN}}',
        },
        assertions: [
          { type: 'status', operator: 'equals', expected: 200 },
          { type: 'json', path: '$.name', operator: 'equals', expected: '{{userName}}' },
        ],
      },
    ],
  },
  null,
  2,
);

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/__tb_api_runner${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });
  const data = (await response.json().catch(() => null)) as
    (T & { ok?: boolean; error?: string; code?: string }) | null;
  if (!response.ok || !data?.ok) {
    const error = new Error(data?.error || `接口测试执行请求失败（${response.status}）`);
    (error as Error & { code?: string }).code = data?.code;
    throw error;
  }
  return data;
}

export function parseApiScenarioText(text: string): Record<string, unknown> {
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

export async function fetchApiRunnerHealth(): Promise<{
  ok: true;
  enabled: boolean;
}> {
  return requestJson('/health');
}

export async function fetchApiTestingHealth(): Promise<boolean> {
  try {
    await fetchApiRunnerHealth();
    return true;
  } catch {
    return false;
  }
}

export async function fetchApiRunnerContract(): Promise<ApiRunnerContract> {
  const data = await requestJson<{ contract: ApiRunnerContract }>('/contract');
  return data.contract;
}

export async function previewApiRun(
  scenario: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const data = await requestJson<{ scenario: Record<string, unknown> }>('/preview', {
    method: 'POST',
    body: JSON.stringify(scenario),
  });
  return data.scenario;
}

export async function importOpenApiScenario(
  source: string,
  options: {
    name?: string;
    baseURL?: string;
  } = {},
): Promise<{
  format: string;
  scenario: Record<string, unknown>;
  warnings: string[];
  operationCount: number;
}> {
  return requestJson('/openapi/import', {
    method: 'POST',
    body: JSON.stringify({
      document: source,
      name: options.name || '',
      baseURL: options.baseURL || '',
    }),
  });
}

export async function submitApiRun(
  scenario: Record<string, unknown>,
  idempotencyKey: string,
): Promise<{ run: ApiRun; duplicate?: boolean }> {
  return requestJson('/runs', {
    method: 'POST',
    body: JSON.stringify({ scenario, idempotencyKey }),
  });
}

export async function listApiRuns(
  options: {
    status?: string;
    limit?: number;
  } = {},
): Promise<ApiRun[]> {
  const query = new URLSearchParams();
  if (options.status) query.set('status', options.status);
  if (options.limit) query.set('limit', String(options.limit));
  const suffix = query.toString() ? `?${query}` : '';
  const data = await requestJson<{ runs: ApiRun[] }>(`/runs${suffix}`);
  return data.runs || [];
}

export async function getApiRun(runId: string): Promise<ApiRun> {
  const data = await requestJson<{ run: ApiRun }>(`/runs/${encodeURIComponent(runId)}`);
  return data.run;
}

export async function cancelApiRun(runId: string): Promise<ApiRun> {
  const data = await requestJson<{ run: ApiRun }>(`/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
    body: '{}',
  });
  return data.run;
}

export function isTerminalApiRunStatus(status: string): boolean {
  return ['passed', 'failed', 'blocked', 'cancelled', 'interrupted'].includes(status);
}
