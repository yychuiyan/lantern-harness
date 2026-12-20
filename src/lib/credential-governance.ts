export type CredentialKind = 'env' | 'secret_file' | 'storage_state' | 'provider_ref';
export type CredentialUseCase =
  'api' | 'perf' | 'ui_automation' | 'case_execution' | 'oracle' | 'model';
export type CredentialEnvironment = 'local' | 'test' | 'staging' | 'production';
export type CredentialRisk = 'low' | 'medium' | 'high';
export type CredentialHealthStatus =
  'ready' | 'expiring' | 'rotation_due' | 'expired' | 'missing' | 'unverified';
export type ExecutorName =
  'api_run' | 'perf_run' | 'ui_automation' | 'case_execution' | 'oracle' | 'model';
export type PreflightDecision = 'allow' | 'warn' | 'confirm' | 'block';
export type CredentialEnforcementMode = 'off' | 'warn' | 'enforce';

export interface CredentialHealth {
  status: CredentialHealthStatus;
  present: boolean;
  unverified: boolean;
  expired: boolean;
  expiring: boolean;
  rotationDue: boolean;
  rotationDueAt: string;
  expiresAt: string;
  lastRotatedAt: string;
  modifiedAt: string;
  bytes: number;
  risk: CredentialRisk;
  warnings: string[];
  blockers: string[];
}

export interface CredentialRecord {
  contractVersion: number;
  id: string;
  idempotencyKey: string;
  name: string;
  kind: CredentialKind;
  referenceHint: string;
  referenceIsLocalPath: boolean;
  insideSpace: boolean | null;
  useCases: CredentialUseCase[];
  environments: CredentialEnvironment[];
  risk: CredentialRisk;
  rotationIntervalDays: number;
  expiresAt: string;
  lastRotatedAt: string;
  note: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  health: CredentialHealth;
  secretsReturned: false;
}

export interface CredentialInput {
  name: string;
  kind: CredentialKind;
  reference: string;
  useCases: CredentialUseCase[];
  environments: CredentialEnvironment[];
  risk: CredentialRisk;
  rotationIntervalDays: number;
  expiresAt: string;
  note: string;
}

export interface ExecutorPolicy {
  contractVersion: number;
  executor: ExecutorName;
  allowedEnvironments: CredentialEnvironment[];
  credentialIds: string[];
  requireConfirmation: boolean;
  enforcementMode: CredentialEnforcementMode;
  enabled: boolean;
  note: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  secretsReturned: false;
}

export interface ExecutorPolicyInput {
  executor: ExecutorName;
  allowedEnvironments: CredentialEnvironment[];
  credentialIds: string[];
  requireConfirmation: boolean;
  enforcementMode: CredentialEnforcementMode;
  enabled: boolean;
  note: string;
}

export interface CredentialAuditEvent {
  id: string;
  type: string;
  credentialId?: string;
  executor?: ExecutorName;
  environment?: CredentialEnvironment;
  name?: string;
  decision?: PreflightDecision;
  detail: string;
  at: string;
}

export interface CredentialPreflight {
  contractVersion: number;
  executor: ExecutorName;
  useCase: CredentialUseCase;
  environment: CredentialEnvironment;
  decision: PreflightDecision;
  allowed: boolean;
  requiresConfirmation: boolean;
  confirmationProvided: boolean;
  checks: Array<{
    id: string;
    status: 'passed' | 'warning' | 'blocked';
    message: string;
    credentialId?: string;
    credentialName?: string;
    health?: CredentialHealthStatus;
  }>;
  warnings: string[];
  blockers: string[];
  checkedAt: string;
  confirmationGrant?: {
    id: string;
    executor: ExecutorName;
    environment: CredentialEnvironment;
    policyRevision: number;
    createdAt: string;
    expiresAt: string;
    oneTime: true;
  };
  secretsReturned: false;
}

export interface CredentialGovernanceContract {
  version: number;
  mode: string;
  teamMode: boolean;
  kinds: CredentialKind[];
  useCases: CredentialUseCase[];
  environments: CredentialEnvironment[];
  risks: CredentialRisk[];
  statuses: CredentialHealthStatus[];
  executors: Record<ExecutorName, CredentialUseCase>;
  preflightDecisions: PreflightDecision[];
  enforcementModes: CredentialEnforcementMode[];
  limits: Record<string, number>;
  security: Record<string, boolean>;
  samples: {
    credential: Record<string, unknown>;
    executorPolicy: Record<string, unknown>;
  };
}

export const CREDENTIAL_KIND_LABEL: Record<CredentialKind, string> = {
  env: '环境变量',
  secret_file: '秘密文件',
  storage_state: '登录态文件',
  provider_ref: 'Provider 引用',
};

export const CREDENTIAL_USE_CASE_LABEL: Record<CredentialUseCase, string> = {
  api: '接口运行',
  perf: '性能运行',
  ui_automation: 'UI 自动化',
  case_execution: '用例执行',
  oracle: 'Oracle',
  model: '模型',
};

export const CREDENTIAL_ENVIRONMENT_LABEL: Record<CredentialEnvironment, string> = {
  local: '本地',
  test: '测试',
  staging: '预发',
  production: '生产',
};

export const CREDENTIAL_RISK_LABEL: Record<CredentialRisk, string> = {
  low: '低',
  medium: '中',
  high: '高',
};

export const CREDENTIAL_STATUS_LABEL: Record<CredentialHealthStatus, string> = {
  ready: '可用',
  expiring: '即将到期',
  rotation_due: '需轮换',
  expired: '已过期',
  missing: '引用缺失',
  unverified: '待人工确认',
};

export const EXECUTOR_LABEL: Record<ExecutorName, string> = {
  api_run: '接口运行',
  perf_run: '性能运行',
  ui_automation: 'UI 自动化',
  case_execution: '用例执行',
  oracle: 'Oracle',
  model: '模型',
};

export const CREDENTIAL_ENFORCEMENT_LABEL: Record<CredentialEnforcementMode, string> = {
  off: '仅手动预检',
  warn: '观察并告警',
  enforce: '真实执行门禁',
};

export const PREFLIGHT_DECISION_LABEL: Record<PreflightDecision, string> = {
  allow: '允许',
  warn: '允许并提示',
  confirm: '需要确认',
  block: '阻断',
};

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/__tb_credential_governance${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });
  const data = (await response.json().catch(() => null)) as
    (T & { ok?: boolean; error?: string; code?: string }) | null;
  if (!response.ok || !data?.ok) {
    const error = new Error(data?.error || `凭据治理请求失败（${response.status}）`);
    (error as Error & { code?: string }).code = data?.code;
    throw error;
  }
  return data;
}

export async function fetchCredentialGovernanceHealth(): Promise<{
  ok: true;
  enabled: boolean;
}> {
  return requestJson('/health');
}

export async function fetchCredentialGovernanceAvailable(): Promise<boolean> {
  try {
    await fetchCredentialGovernanceHealth();
    return true;
  } catch {
    return false;
  }
}

export async function fetchCredentialGovernanceContract(): Promise<CredentialGovernanceContract> {
  const data = await requestJson<{ contract: CredentialGovernanceContract }>('/contract');
  return data.contract;
}

export async function previewCredential(input: CredentialInput): Promise<
  CredentialInput & {
    referenceHint: string;
    referenceIsLocalPath: boolean;
    secretsReturned: false;
  }
> {
  const data = await requestJson<{
    credential: CredentialInput & {
      referenceHint: string;
      referenceIsLocalPath: boolean;
      secretsReturned: false;
    };
  }>('/preview', { method: 'POST', body: JSON.stringify(input) });
  return data.credential;
}

export async function listCredentials(
  options: {
    query?: string;
    useCase?: CredentialUseCase;
    environment?: CredentialEnvironment;
    status?: CredentialHealthStatus;
    limit?: number;
  } = {},
): Promise<{
  credentials: CredentialRecord[];
  total: number;
  summary: { healthy: number; warnings: number; blocking: number };
}> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined && value !== '') query.set(key, String(value));
  }
  const suffix = query.toString() ? `?${query}` : '';
  return requestJson(`/credentials${suffix}`);
}

export async function registerCredential(
  input: CredentialInput,
  idempotencyKey: string,
): Promise<{ credential: CredentialRecord; duplicate: boolean }> {
  const data = await requestJson<{ credential: CredentialRecord; duplicate?: boolean }>(
    '/credentials',
    {
      method: 'POST',
      body: JSON.stringify({ ...input, idempotencyKey }),
    },
  );
  return { credential: data.credential, duplicate: data.duplicate === true };
}

export async function updateCredential(
  id: string,
  input: CredentialInput,
  expectedRevision: number,
): Promise<CredentialRecord> {
  const data = await requestJson<{ credential: CredentialRecord }>(
    `/credentials/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ ...input, expectedRevision }),
    },
  );
  return data.credential;
}

export async function rotateCredential(
  id: string,
  expectedRevision: number,
  note?: string,
): Promise<CredentialRecord> {
  const data = await requestJson<{ credential: CredentialRecord }>(
    `/credentials/${encodeURIComponent(id)}/rotate`,
    {
      method: 'POST',
      body: JSON.stringify({ expectedRevision, note }),
    },
  );
  return data.credential;
}

export async function deleteCredential(
  id: string,
  expectedRevision: number,
): Promise<{ deleted: true; id: string; policiesUpdated: number }> {
  return requestJson(`/credentials/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: JSON.stringify({ expectedRevision }),
  });
}

export async function listExecutorPolicies(): Promise<ExecutorPolicy[]> {
  const data = await requestJson<{ policies: ExecutorPolicy[] }>('/policies');
  return data.policies || [];
}

export async function saveExecutorPolicy(
  input: ExecutorPolicyInput,
  expectedRevision?: number,
): Promise<ExecutorPolicy> {
  const data = await requestJson<{ policy: ExecutorPolicy }>('/policies', {
    method: 'POST',
    body: JSON.stringify(expectedRevision === undefined ? input : { ...input, expectedRevision }),
  });
  return data.policy;
}

export async function deleteExecutorPolicy(
  executor: ExecutorName,
  expectedRevision: number,
): Promise<{ deleted: true; executor: string }> {
  return requestJson(`/policies/${encodeURIComponent(executor)}`, {
    method: 'DELETE',
    body: JSON.stringify({ expectedRevision }),
  });
}

export async function preflightCredentialUse(input: {
  executor: ExecutorName;
  environment: CredentialEnvironment;
  confirmHighRisk?: boolean;
}): Promise<CredentialPreflight> {
  return requestJson('/preflight', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function listCredentialAudit(limit = 80): Promise<CredentialAuditEvent[]> {
  const data = await requestJson<{ events: CredentialAuditEvent[] }>(`/audit?limit=${limit}`);
  return data.events || [];
}
