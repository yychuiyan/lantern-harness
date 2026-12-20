export type QualitySourceType =
  | 'api_run'
  | 'perf_run'
  | 'case_execution_plan'
  | 'automation_batch'
  | 'case_execution_run'
  | 'platform_run'
  | 'platform_batch'
  | 'manual_check';

export type QualityItemState = 'passed' | 'failed' | 'blocked' | 'pending' | 'skipped' | 'missing';

export type QualityEvaluationStatus = 'passed' | 'failed' | 'blocked' | 'pending';
export type QualityReleaseRecommendation = 'go' | 'no_go' | 'hold';
export type QualitySignOffState = 'none' | 'approved' | 'rejected' | 'stale';

export interface QualityPlanItem {
  id: string;
  title: string;
  source: QualitySourceType;
  refId: string;
  required: boolean;
  manualState?: 'pending' | 'passed' | 'failed' | 'blocked';
  note?: string;
  manualCheckedAt?: string;
}

export interface QualityPolicy {
  minimumPassRate: number;
  maxFailed: number;
  maxBlocked: number;
  maxPending: number;
  maxSkipped: number;
  requireEvidence: boolean;
}

export interface QualityTarget {
  project: string;
  environment: string;
  build: string;
  version: string;
  note: string;
}

export interface QualityGateResult {
  id: string;
  type: string;
  actual: number;
  expected: number;
  passed: boolean;
  message: string;
}

export interface QualityEvaluationItem {
  id: string;
  title: string;
  source: QualitySourceType;
  refId: string;
  required: boolean;
  state: QualityItemState;
  sourceStatus: string;
  reason: string;
  observedAt: string;
  evidenceCount: number;
  evidenceSummary: string;
  fingerprint: string;
}

export interface QualityEvaluation {
  contractVersion: number;
  id: string;
  digest: string;
  evaluatedAt: string;
  planId: string;
  planRevision: number;
  name: string;
  target: QualityTarget;
  status: QualityEvaluationStatus;
  recommendation: QualityReleaseRecommendation;
  policy: QualityPolicy;
  counts: Record<string, number>;
  requiredCounts: Record<string, number>;
  passRate: number;
  gates: QualityGateResult[];
  items: QualityEvaluationItem[];
  signoff: {
    state: QualitySignOffState;
    decision?: string;
    current?: boolean;
    signedAt?: string;
    comment?: string;
    planRevision?: number;
  };
}

export interface QualityPlanSignoff {
  decision: 'approved' | 'rejected';
  comment: string;
  signedAt: string;
  planRevision: number;
  evaluationDigest: string;
  evaluationStatus: string;
}

export interface QualityPlan {
  contractVersion: number;
  version: number;
  id: string;
  idempotencyKey: string;
  name: string;
  target: QualityTarget;
  policy: QualityPolicy;
  items: QualityPlanItem[];
  revision: number;
  signoff: QualityPlanSignoff | null;
  history: Array<{ id: string; at: string; type: string; title: string; detail: string }>;
  createdAt: string;
  updatedAt: string;
  evaluation: QualityEvaluation;
  archivedEvaluations: QualityEvaluation[];
}

export interface QualityPlanSummary {
  id: string;
  name: string;
  target: QualityTarget;
  revision: number;
  policy: QualityPolicy;
  createdAt: string;
  updatedAt: string;
  evaluation: Pick<
    QualityEvaluation,
    | 'digest'
    | 'status'
    | 'recommendation'
    | 'passRate'
    | 'counts'
    | 'requiredCounts'
    | 'evaluatedAt'
    | 'signoff'
  >;
}

export interface QualityTrendPoint {
  id: string;
  evaluatedAt: string;
  planId: string;
  planRevision: number;
  name: string;
  project: string;
  build: string;
  status: QualityEvaluationStatus;
  recommendation: QualityReleaseRecommendation;
  passRate: number;
  failed: number;
  blocked: number;
  pending: number;
}

export interface QualityTrend {
  total: number;
  byStatus: Record<string, number>;
  byRecommendation: Record<string, number>;
  passedRate: number;
  averageRequiredPassRate: number;
  points: QualityTrendPoint[];
}

export interface QualityGatesContract {
  version: number;
  mode: string;
  teamMode: boolean;
  sourceTypes: QualitySourceType[];
  sourceLabels: Record<string, string>;
  itemStates: string[];
  evaluationStatuses: string[];
  releaseRecommendations: string[];
  signOffDecisions: string[];
  limits: Record<string, number>;
  policyDefaults: QualityPolicy;
  security: Record<string, boolean>;
  sample: Record<string, unknown>;
}

export const QUALITY_GATES_SAMPLE_TEXT = JSON.stringify(
  {
    name: '发布质量门禁',
    target: {
      project: '示例项目',
      environment: 'staging',
      build: '2026.12.20-1',
      version: '1.0.0',
      note: '发布前检查',
    },
    items: [
      {
        title: '发布说明与回滚方案已核对',
        source: 'manual_check',
        required: true,
        manualState: 'pending',
        note: '',
      },
      {
        title: '已知风险与未验证项已确认',
        source: 'manual_check',
        required: true,
        manualState: 'pending',
        note: '',
      },
    ],
    policy: {
      minimumPassRate: 1,
      maxFailed: 0,
      maxBlocked: 0,
      maxPending: 0,
      maxSkipped: 0,
      requireEvidence: true,
    },
  },
  null,
  2,
);

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/__tb_quality_gates${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });
  const data = (await response.json().catch(() => null)) as
    (T & { ok?: boolean; error?: string; code?: string }) | null;
  if (!response.ok || !data?.ok) {
    const error = new Error(data?.error || `质量门禁请求失败（${response.status}）`);
    (error as Error & { code?: string }).code = data?.code;
    throw error;
  }
  return data;
}

export function parseQualityPlanText(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `计划 JSON 语法错误：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('计划 JSON 顶层必须是对象');
  }
  return value as Record<string, unknown>;
}

export function qualityPlanEditorText(plan: QualityPlan): string {
  return JSON.stringify(
    {
      name: plan.name,
      target: plan.target,
      items: plan.items,
      policy: plan.policy,
    },
    null,
    2,
  );
}

export async function fetchQualityGatesHealth(): Promise<{
  ok: true;
  enabled: boolean;
}> {
  return requestJson('/health');
}

export async function fetchQualityGatesAvailable(): Promise<boolean> {
  try {
    await fetchQualityGatesHealth();
    return true;
  } catch {
    return false;
  }
}

export async function fetchQualityGatesContract(): Promise<QualityGatesContract> {
  const data = await requestJson<{ contract: QualityGatesContract }>('/contract');
  return data.contract;
}

export async function previewQualityPlan(
  plan: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const data = await requestJson<{ plan: Record<string, unknown> }>('/preview', {
    method: 'POST',
    body: JSON.stringify(plan),
  });
  return data.plan;
}

export async function createQualityPlan(
  plan: Record<string, unknown>,
  idempotencyKey: string,
): Promise<{ plan: QualityPlan; duplicate: boolean }> {
  const data = await requestJson<{ plan: QualityPlan; duplicate?: boolean }>('/plans', {
    method: 'POST',
    body: JSON.stringify({ ...plan, idempotencyKey }),
  });
  return { plan: data.plan, duplicate: data.duplicate === true };
}

export async function updateQualityPlan(
  planId: string,
  plan: Record<string, unknown>,
  expectedRevision: number,
): Promise<QualityPlan> {
  const data = await requestJson<{ plan: QualityPlan }>(`/plans/${encodeURIComponent(planId)}`, {
    method: 'PUT',
    body: JSON.stringify({ ...plan, expectedRevision }),
  });
  return data.plan;
}

export async function listQualityPlans(
  options: { project?: string; limit?: number } = {},
): Promise<QualityPlanSummary[]> {
  const query = new URLSearchParams();
  if (options.project) query.set('project', options.project);
  if (options.limit) query.set('limit', String(options.limit));
  const suffix = query.toString() ? `?${query}` : '';
  const data = await requestJson<{ plans: QualityPlanSummary[] }>(`/plans${suffix}`);
  return data.plans || [];
}

export async function getQualityPlan(planId: string): Promise<QualityPlan> {
  const data = await requestJson<{ plan: QualityPlan }>(`/plans/${encodeURIComponent(planId)}`);
  return data.plan;
}

export async function updateManualQualityItem(
  planId: string,
  input: {
    itemId: string;
    expectedRevision: number;
    manualState: 'pending' | 'passed' | 'failed' | 'blocked';
    note?: string;
  },
): Promise<QualityPlan> {
  const data = await requestJson<{ plan: QualityPlan }>(
    `/plans/${encodeURIComponent(planId)}/manual-check`,
    { method: 'POST', body: JSON.stringify(input) },
  );
  return data.plan;
}

export async function evaluateQualityPlan(planId: string): Promise<QualityPlan> {
  const data = await requestJson<{ plan: QualityPlan }>(
    `/plans/${encodeURIComponent(planId)}/evaluate`,
    { method: 'POST', body: '{}' },
  );
  return data.plan;
}

export async function signOffQualityPlan(
  planId: string,
  input: {
    expectedRevision: number;
    expectedEvaluationDigest: string;
    decision: 'approved' | 'rejected';
    comment: string;
    confirmRelease: boolean;
  },
): Promise<QualityPlan> {
  const data = await requestJson<{ plan: QualityPlan }>(
    `/plans/${encodeURIComponent(planId)}/signoff`,
    { method: 'POST', body: JSON.stringify(input) },
  );
  return data.plan;
}

export async function fetchQualityTrend(
  options: { project?: string; limit?: number } = {},
): Promise<{
  project: string;
  trend: QualityTrend;
}> {
  const query = new URLSearchParams();
  if (options.project) query.set('project', options.project);
  if (options.limit) query.set('limit', String(options.limit));
  const suffix = query.toString() ? `?${query}` : '';
  const data = await requestJson<{ project?: string; trend: QualityTrend }>(`/trends${suffix}`);
  return { project: data.project || '', trend: data.trend };
}
