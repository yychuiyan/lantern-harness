import type { UiPlanStep, UiTestTarget } from './ui-auto-agent';

export const CASE_AUTOMATION_API = '/__tb_case_automation';

export type CaseAutomationDecision = 'automatable' | 'needs_manual' | 'not_automatable';
export type CaseExecutionMode = 'auto' | 'manual';
export type CaseScopeAction = 'keep' | 'move_to_api' | 'move_to_perf' | 'retire';

export interface CaseAutomationAssessmentItem {
  sourceCaseId: string;
  sourceCaseNo: string;
  sourceTitle: string;
  decision: CaseAutomationDecision;
  executionMode: CaseExecutionMode;
  scopeAction: CaseScopeAction;
  manualReason: string;
  flowRequired: boolean;
  stability: 'stable' | 'relationship' | 'exploratory';
  gateEligible: boolean;
  requiredRoles: Array<{ roleId: string; roleName: string; reason: string }>;
  reason: string;
  risks: string[];
  automationCases: Array<{
    automationCaseId: string;
    title: string;
    precondition: string;
    steps: string[];
    expected: string;
    priority: string;
    tag: string;
    flowOnly: boolean;
    automationTag: string;
    actorRoleId: string;
    requiredRoleIds: string[];
    plan: UiPlanStep[];
    projectId: string;
    projectName: string;
    framework: string;
    iteration: string;
    iterationFile: string;
  }>;
}

export interface CaseAutomationFlowCase {
  flowCaseId: string;
  automationCaseId: string;
  title: string;
  kind: 'smoke' | 'regression';
  status: 'draft' | 'connected' | 'running' | 'passed' | 'failed' | 'stale' | 'needs_role';
  businessSystemId: string;
  businessFlowId: string;
  sourceAutomationCaseIds: string[];
  sourceFunctionalCaseIds: string[];
  requiredRoles: Array<{ roleId: string; roleName: string }>;
  checkpoints: Array<{
    id: string;
    title: string;
    actorRoleId: string;
    automationCaseId: string;
    expected: string;
    status?: 'pending' | 'passed' | 'failed' | 'blocked' | 'not_reached' | 'skipped';
    actual?: string;
    error?: string;
    failureCategory?: string;
    durationMs?: number;
  }>;
  checkpointResults?: CaseAutomationFlowCase['checkpoints'];
  failureSummary?: string;
  failureCategory?: string;
  latestRunId: string;
  reportUrl: string;
  actualResult: string;
  pathConditions: string[];
  sharedDataKeys: string[];
  cleanup: string[];
  gateEligible: boolean;
  projectId: string;
  projectName: string;
  iteration: string;
  iterationFile: string;
  scriptPath?: string;
  uiSessionId: string;
  createdAt: string;
  updatedAt: string;
}

export interface CaseAutomationFlowDraft {
  flowCaseId: string;
  title: string;
  kind: 'smoke' | 'regression';
  sourceAutomationCaseIds: string[];
  requiredRoles: Array<{ roleId: string; roleName: string }>;
  missingRoles: string[];
  checkpoints: CaseAutomationFlowCase['checkpoints'];
  gateEligible: boolean;
  uiSessionId: string;
  scriptPath?: string;
  automationFile?: string;
  codePreview?: string;
  mapPatch?: {
    systemId: string;
    flowId: string;
    flowCreated?: boolean;
    created?: boolean;
    addedFunctionIds?: string[];
    createdDirectories?: Array<{
      id: string;
      name: string;
      parentId: string;
      menuPath: string[];
    }>;
    addedFunctions?: Array<{ id: string; name: string; directoryId: string }>;
    addedStepTitles?: string[];
    revisionBefore?: number;
    revisionAfter?: number;
    persisted?: boolean;
  };
}

export interface CaseAutomationAssessment {
  id: string;
  sourcePath: string;
  sourceFileHash: string;
  projectId: string;
  projectName: string;
  framework: string;
  iteration: string;
  iterationFile: string;
  cases: CaseAutomationAssessmentItem[];
}

export interface CaseAutomationIterationInfo {
  project: { id: string; name: string; framework: string; kind: string; baseURL: string };
  testDir: string;
  iterationDir: string;
  files: Array<{ name: string; value: string }>;
  suggestedIteration?: string;
}

export interface CaseAutomationBatch {
  id: string;
  status: string;
  env: string;
  error?: string;
  automationCaseIds: string[];
  parentBatchId?: string;
  rootBatchId?: string;
  retryOfBatchId?: string;
  generation?: number;
  runKind?: 'standard' | 'failed_retry' | 'review';
  reviewTaskId?: string;
  reviewAttempt?: number;
  retryBatchIds?: string[];
  shards?: Array<{
    id: string;
    key: string;
    status: string;
    automationCaseIds: string[];
    error?: string;
    queueTaskId?: string;
  }>;
  items: Array<{
    automationCaseId: string;
    status: string;
    runId?: string;
    error?: string;
    reportUrl?: string;
    shardId?: string;
    durationMs?: number;
  }>;
  summary?: CaseAutomationBatchSummary;
  createdAt: string;
  updatedAt: string;
}

export type CaseAutomationFlakyClassification =
  'flaky' | 'broken' | 'insufficient' | 'stable' | 'no_history';

export interface CaseAutomationFlakyMetrics {
  version: number;
  windowSize: number;
  samples: number;
  executed: number;
  passed: number;
  failed: number;
  skipped: number;
  passRate: number;
  failureRate: number;
  transitions: number;
  transitionRate: number;
  flakeScore: number;
  classification: CaseAutomationFlakyClassification;
  confidence: 'high' | 'medium' | 'low';
  duration: { totalMs: number; averageMs: number; p95Ms: number; maxMs: number };
  locator: {
    measuredRuns: number;
    coverageRate: number;
    resolvedHits: number;
    primaryHits: number;
    fallbackHits: number;
    unresolved: number;
    selfHealEvents: number;
    locatorFailures: number;
  };
  failureCategories: Record<string, number>;
  firstRunAt: string;
  lastRunAt: string;
}

export interface CaseAutomationStabilityReview {
  id: string;
  automationCaseId: string;
  title: string;
  status: 'open' | 'rerun_pending' | 'needs_manual_review' | 'closed';
  reason: string;
  note: string;
  maxReruns: number;
  rerunsUsed: number;
  rerunsRemaining: number;
  pending: boolean;
  canRerun: boolean;
  canDecide: boolean;
  decision: '' | 'flaky' | 'defect' | 'environment' | 'inconclusive';
  decisionNote: string;
  baseline: {
    batchId: string;
    rootBatchId: string;
    runId: string;
    status: string;
    failureCategory: string;
    finishedAt: string;
    metrics: Omit<CaseAutomationFlakyMetrics, 'version' | 'windowSize'>;
    evidence: Record<string, unknown>;
  };
  attempts: Array<{
    attempt: number;
    batchId: string;
    status: string;
    outcome?: string;
    runId?: string;
    durationMs?: number;
    error?: string;
    triggeredAt: string;
    finishedAt?: string;
  }>;
  rerunSummary: {
    total: number;
    passed: number;
    failed: number;
    incomplete: number;
    pending: number;
  };
  nextAction: string;
  createdAt: string;
  updatedAt: string;
}

export interface CaseAutomationStabilityCase {
  automationCaseId: string;
  title: string;
  projectId: string;
  projectName: string;
  roleId: string;
  environment: string;
  version: string;
  iterationFile: string;
  classification: CaseAutomationFlakyClassification;
  metrics: CaseAutomationFlakyMetrics;
  isolated: boolean;
  isolationHistory: Array<Record<string, unknown>>;
  isolation: null | {
    isolated: true;
    category: 'flaky' | 'locator' | 'data' | 'environment' | 'unknown';
    reason: string;
    note: string;
    isolatedAt: string;
    evidence: Record<string, unknown> | null;
    history: Array<Record<string, unknown>>;
  };
  reviews: CaseAutomationStabilityReview[];
  openReviewCount: number;
  history: Array<Record<string, unknown>>;
  trend: Array<{
    batchId: string;
    runId: string;
    status: 'passed' | 'failed' | 'skipped';
    finishedAt: string;
    durationMs: number;
    locatorResolved: number | null;
    selfHealed: number;
  }>;
}

export interface CaseAutomationSelfHealSuggestion {
  id: string;
  automationCaseId: string;
  title: string;
  stepId: string;
  action: string;
  occurrences: number;
  lastAt: string;
  primary: Record<string, unknown>;
  selected: Record<string, unknown>;
  source: string;
  stability: string;
  priority: 'high' | 'medium';
  recommendation: {
    dataTestId: string;
    role: string;
    accessibleName: string;
    summary: string;
    accessibility: string;
  };
}

export interface CaseAutomationReexploreRequest {
  version: number;
  id: string;
  automationCaseId: string;
  title: string;
  reason: string;
  status: string;
  effectiveStatus: string;
  createdAt: string;
  createdBy: string;
  projectId: string;
  baseURL: string;
  sessionId: string;
  evidence: {
    automationCaseId: string;
    title: string;
    classification: CaseAutomationFlakyClassification;
    metrics: CaseAutomationFlakyMetrics;
    isolation: CaseAutomationStabilityCase['isolation'];
    latestFailure: Record<string, unknown> | null;
    selfHealSuggestions: CaseAutomationSelfHealSuggestion[];
    focusStepIds: string[];
    generatedAt: string;
  };
  session: {
    id: string;
    projectId: string;
    title: string;
    status: string;
    target: string;
    baseURL: string;
    planStepCount: number;
    irStepCount: number;
    savedPath: string;
    iterationFile: string;
  } | null;
  nextTools: string[];
}

export interface CaseAutomationRepairCandidate {
  version: number;
  contractVersion: number;
  id: string;
  automationCaseId: string;
  title: string;
  status: 'draft' | 'applied' | 'rejected';
  reason: string;
  summary: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  changedSteps: Array<{
    index: number;
    stepId: string;
    action: string;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
    source: string;
    stability: string;
  }>;
  source: Record<string, unknown>;
  filePaths: Array<{
    path: string;
    kind: 'create' | 'update';
    beforeHash: string;
    afterHash: string;
  }>;
  evidence: Record<string, unknown>;
  files: Array<{
    path: string;
    kind?: 'create' | 'update';
    beforeExists?: boolean;
    beforeHash?: string;
    afterHash?: string;
    diff?: {
      added: number;
      removed: number;
      hunks: Array<Record<string, unknown>>;
    };
  }>;
  session: CaseAutomationReexploreRequest['session'];
  nextAction: string;
  appliedAt?: string;
  appliedBy?: string;
  rejectedAt?: string;
  rejectedBy?: string;
  rejectReason?: string;
}

export interface CaseAutomationBatchSummary {
  batchId: string;
  rootBatchId: string;
  parentBatchId: string;
  generation: number;
  trigger?: {
    kind: 'manual' | 'api' | 'ci' | 'schedule';
    id: string;
    name: string;
    source: string;
  };
  complete: boolean;
  status: string;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  running: number;
  notRun: number;
  passRate: number;
  shards: Record<string, number>;
  resources: {
    shards: number;
    attempts: number;
    workers: string[];
    queueMs: number;
    executionMs: number;
    wallTimeMs: number;
  };
  dimensions: Record<
    'project' | 'role' | 'environment' | 'version',
    Array<{
      key: string;
      total: number;
      passed: number;
      failed: number;
      skipped: number;
      notRun: number;
    }>
  >;
  cases: Array<{
    automationCaseId: string;
    title: string;
    status: string;
    shardId: string;
    projectId: string;
    roleId: string;
    environment: string;
    version: string;
    runId: string;
    durationMs: number;
    reportUrl: string;
    error: string;
  }>;
}

export interface CaseAutomationTrigger {
  id: string;
  name: string;
  kind: 'manual' | 'api' | 'ci' | 'schedule';
  enabled: boolean;
  automationCaseIds: string[];
  env: string;
  shardPolicy: {
    version: number;
    dimensions: Array<'project' | 'role' | 'environment' | 'version'>;
    maxShardSize: number;
  };
  concurrencyPolicy: 'queue' | 'skip' | 'replace';
  schedule?: {
    everyMinutes: number;
    startAt: string;
    nextRunAt: string;
  } | null;
  nextRunAt?: string;
  tokenConfigured: boolean;
  tokenPrefix: string;
  lastTriggeredAt: string;
  lastStatus: string;
  createdAt: string;
  updatedAt: string;
}

export interface CaseAutomationTriggerInvocation {
  id: string;
  triggerId: string;
  triggerKind: string;
  triggerName: string;
  source: string;
  idempotencyKey: string;
  requestedAt: string;
  status: 'accepted' | 'skipped' | 'rejected';
  reason: string;
  batchId: string;
  replacedBatchIds: string[];
}

async function request<T>(route: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${CASE_AUTOMATION_API}${route}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string; ok?: boolean };
  if (!response.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${response.status}`);
  }
  return data;
}

export async function fetchCaseAutomationIterations(
  projectId: string,
  casePath = '',
): Promise<CaseAutomationIterationInfo> {
  return request(
    `/iterations?projectId=${encodeURIComponent(projectId)}&casePath=${encodeURIComponent(casePath)}`,
  );
}

export async function getCaseAutomationSource(casePath: string) {
  return (
    await request<{
      document: import('./case-execution').CaseExecutionDocument;
    }>(`/cases?path=${encodeURIComponent(casePath)}`)
  ).document;
}

export async function getCaseAutomationSelection(casePath: string): Promise<{
  projectId: string;
  iteration: string;
} | null> {
  return (
    await request<{ selection: { projectId: string; iteration: string } | null }>(
      `/selection?casePath=${encodeURIComponent(casePath)}`,
    )
  ).selection;
}

export async function fetchCaseAutomationSummaries(
  paths: string[],
): Promise<
  Record<string, { status: string; total: number; passed: number; failed: number } | null>
> {
  if (!paths.length) return {};
  return (
    await request<{
      summaries: Record<
        string,
        { status: string; total: number; passed: number; failed: number } | null
      >;
    }>('/summaries', { method: 'POST', body: JSON.stringify({ paths }) })
  ).summaries;
}

export async function assessCaseAutomation(params: {
  casePath: string;
  caseIds: string[];
  projectId: string;
  iteration: string;
}): Promise<{ assessment: CaseAutomationAssessment }> {
  return request('/assess', { method: 'POST', body: JSON.stringify(params) });
}

export async function applyCaseAutomation(params: {
  assessmentId: string;
  selectedSourceCaseIds: string[];
  selectedAutomationCaseIds: string[];
}): Promise<{
  ok: boolean;
  automationFile: string;
  fileHash: string;
  createdSessions: number;
  links?: Array<{ automationCaseId: string; title: string }>;
}> {
  return request('/apply', { method: 'POST', body: JSON.stringify(params) });
}

export async function createCaseAutomationFlow(params: {
  casePath: string;
  automationCaseIds: string[];
  title: string;
  kind: 'smoke' | 'regression';
  projectId: string;
  iteration: string;
  businessSystemId?: string;
  businessFlowId?: string;
  autoSupplementBusinessMap?: boolean;
  expectedBusinessMapRevision?: number;
  roleStorageStates?: Record<string, string>;
}): Promise<{ flow: CaseAutomationFlowCase; draft: CaseAutomationFlowDraft }> {
  return request('/flows', { method: 'POST', body: JSON.stringify(params) });
}

export async function previewCaseAutomationFlow(
  params: Omit<Parameters<typeof createCaseAutomationFlow>[0], never>,
): Promise<CaseAutomationFlowDraft> {
  return request('/flows/preview', { method: 'POST', body: JSON.stringify(params) });
}

export async function fetchCaseAutomationFlows(casePath = ''): Promise<{
  flows: CaseAutomationFlowCase[];
}> {
  return request(`/flows?casePath=${encodeURIComponent(casePath)}`);
}

export async function startCaseAutomationBatch(params: {
  automationCaseIds: string[];
  env?: string;
  idempotencyKey?: string;
  includeIsolated?: boolean;
  shardPolicy?: {
    dimensions?: Array<'project' | 'role' | 'environment' | 'version'>;
    maxShardSize?: number;
  };
}): Promise<{ batch: CaseAutomationBatch }> {
  return request('/runs', { method: 'POST', body: JSON.stringify(params) });
}

export async function getCaseAutomationBatch(id: string): Promise<{ batch: CaseAutomationBatch }> {
  return request(`/runs/${encodeURIComponent(id)}`);
}

export async function stopCaseAutomationBatch(id: string): Promise<{ batch: CaseAutomationBatch }> {
  return request(`/runs/${encodeURIComponent(id)}/stop`, { method: 'POST', body: '{}' });
}

export async function listCaseAutomationBatches(
  params: {
    limit?: number;
    offset?: number;
    status?: string;
    rootBatchId?: string;
    parentBatchId?: string;
    triggerId?: string;
    triggerKind?: 'manual' | 'api' | 'ci' | 'schedule';
  } = {},
): Promise<{
  batches: CaseAutomationBatch[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}> {
  const query = new URLSearchParams();
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  if (params.status) query.set('status', params.status);
  if (params.rootBatchId) query.set('rootBatchId', params.rootBatchId);
  if (params.parentBatchId) query.set('parentBatchId', params.parentBatchId);
  if (params.triggerId) query.set('triggerId', params.triggerId);
  if (params.triggerKind) query.set('triggerKind', params.triggerKind);
  return request(`/runs${query.size ? `?${query.toString()}` : ''}`);
}

export async function getCaseAutomationBatchSummary(
  id: string,
): Promise<{ batch: CaseAutomationBatch; summary: CaseAutomationBatchSummary }> {
  return request(`/runs/${encodeURIComponent(id)}/summary`);
}

export async function retryFailedCaseAutomationBatch(
  id: string,
  idempotencyKey?: string,
): Promise<{ batch: CaseAutomationBatch }> {
  return request(`/runs/${encodeURIComponent(id)}/retry`, {
    method: 'POST',
    body: JSON.stringify({ idempotencyKey }),
  });
}

export async function compareCaseAutomationBatches(
  baseline: string,
  candidate: string,
): Promise<{ comparison: Record<string, unknown> }> {
  const query = new URLSearchParams({ baseline, candidate });
  return request(`/runs/compare?${query.toString()}`);
}

export async function listCaseAutomationStability(
  params: {
    query?: string;
    classification?: CaseAutomationFlakyClassification;
    isolated?: boolean;
    projectId?: string;
    environment?: string;
    version?: string;
    since?: string;
    until?: string;
    windowSize?: number;
    limit?: number;
    offset?: number;
  } = {},
): Promise<{
  revision: number;
  cases: CaseAutomationStabilityCase[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
  summary: {
    total: number;
    isolated: number;
    flaky: number;
    broken: number;
    insufficient: number;
    stable: number;
    noHistory: number;
    needsReview: number;
  };
}> {
  const query = new URLSearchParams();
  for (const key of [
    'query',
    'classification',
    'projectId',
    'environment',
    'version',
    'since',
    'until',
  ] as const) {
    if (params[key]) query.set(key, String(params[key]));
  }
  if (params.isolated !== undefined) query.set('isolated', String(params.isolated));
  if (params.windowSize !== undefined) query.set('windowSize', String(params.windowSize));
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  return request(`/stability/cases${query.size ? `?${query.toString()}` : ''}`);
}

export async function getCaseAutomationStability(
  automationCaseId: string,
): Promise<{ revision: number; case: CaseAutomationStabilityCase }> {
  return request(`/stability/cases/${encodeURIComponent(automationCaseId)}`);
}

export async function isolateCaseAutomation(params: {
  automationCaseId: string;
  expectedRevision: number;
  reason: string;
  category?: 'flaky' | 'locator' | 'data' | 'environment' | 'unknown';
  note?: string;
  actor?: string;
  evidenceBatchIds?: string[];
}): Promise<{ revision: number; case: CaseAutomationStabilityCase }> {
  const { automationCaseId, ...body } = params;
  return request(`/stability/cases/${encodeURIComponent(automationCaseId)}/isolate`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function releaseCaseAutomation(params: {
  automationCaseId: string;
  expectedRevision: number;
  reason: string;
  actor?: string;
}): Promise<{ revision: number; case: CaseAutomationStabilityCase }> {
  const { automationCaseId, ...body } = params;
  return request(`/stability/cases/${encodeURIComponent(automationCaseId)}/release`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function createCaseAutomationReview(params: {
  automationCaseId: string;
  expectedRevision: number;
  reason: string;
  note?: string;
  maxReruns?: number;
  actor?: string;
  idempotencyKey?: string;
}): Promise<{ revision: number; review: CaseAutomationStabilityReview; duplicate?: boolean }> {
  return request('/stability/reviews', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function listCaseAutomationReviews(
  params: {
    automationCaseId?: string;
    status?: CaseAutomationStabilityReview['status'];
    limit?: number;
    offset?: number;
  } = {},
): Promise<{
  revision: number;
  reviews: CaseAutomationStabilityReview[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}> {
  const query = new URLSearchParams();
  if (params.automationCaseId) query.set('automationCaseId', params.automationCaseId);
  if (params.status) query.set('status', params.status);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  return request(`/stability/reviews${query.size ? `?${query.toString()}` : ''}`);
}

export async function getCaseAutomationReview(
  reviewId: string,
): Promise<{ revision: number; review: CaseAutomationStabilityReview }> {
  return request(`/stability/reviews/${encodeURIComponent(reviewId)}`);
}

export async function rerunCaseAutomationReview(params: {
  reviewId: string;
  expectedRevision: number;
  idempotencyKey?: string;
  actor?: string;
}): Promise<{
  revision: number;
  review: CaseAutomationStabilityReview;
  batch: CaseAutomationBatch;
  duplicate?: boolean;
}> {
  const { reviewId, ...body } = params;
  return request(`/stability/reviews/${encodeURIComponent(reviewId)}/rerun`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function decideCaseAutomationReview(params: {
  reviewId: string;
  expectedRevision: number;
  decision: 'flaky' | 'defect' | 'environment' | 'inconclusive';
  note: string;
  actor?: string;
}): Promise<{ revision: number; review: CaseAutomationStabilityReview }> {
  const { reviewId, ...body } = params;
  return request(`/stability/reviews/${encodeURIComponent(reviewId)}/decision`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function listCaseAutomationSelfHealSuggestions(
  params: {
    automationCaseId?: string;
    query?: string;
    threshold?: number;
    limit?: number;
    offset?: number;
  } = {},
): Promise<{
  revision: number;
  suggestions: CaseAutomationSelfHealSuggestion[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}> {
  const query = new URLSearchParams();
  if (params.automationCaseId) query.set('automationCaseId', params.automationCaseId);
  if (params.query) query.set('query', params.query);
  if (params.threshold !== undefined) query.set('threshold', String(params.threshold));
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  return request(`/stability/suggestions${query.size ? `?${query.toString()}` : ''}`);
}

export async function createCaseAutomationReexplore(params: {
  automationCaseId: string;
  expectedRevision: number;
  reason?: string;
  actor?: string;
  focusStepIds?: string[];
}): Promise<{
  revision: number;
  request: CaseAutomationReexploreRequest;
  session: CaseAutomationReexploreRequest['session'];
}> {
  return request('/stability/reexplores', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function listCaseAutomationReexplores(
  params: {
    automationCaseId?: string;
    status?: string;
    limit?: number;
    offset?: number;
  } = {},
): Promise<{
  revision: number;
  requests: CaseAutomationReexploreRequest[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}> {
  const query = new URLSearchParams();
  if (params.automationCaseId) query.set('automationCaseId', params.automationCaseId);
  if (params.status) query.set('status', params.status);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  return request(`/stability/reexplores${query.size ? `?${query.toString()}` : ''}`);
}

export async function getCaseAutomationReexplore(
  requestId: string,
): Promise<{ revision: number; request: CaseAutomationReexploreRequest }> {
  return request(`/stability/reexplores/${encodeURIComponent(requestId)}`);
}

export async function previewCaseAutomationRepair(params: {
  automationCaseId: string;
  expectedRevision: number;
  reason?: string;
  stepId?: string;
  batchId?: string;
  runId?: string;
  actor?: string;
}): Promise<{ revision: number; repair: CaseAutomationRepairCandidate }> {
  return request('/stability/repairs/preview', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function listCaseAutomationRepairs(
  params: {
    automationCaseId?: string;
    status?: CaseAutomationRepairCandidate['status'];
    limit?: number;
    offset?: number;
  } = {},
): Promise<{
  revision: number;
  repairs: CaseAutomationRepairCandidate[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}> {
  const query = new URLSearchParams();
  if (params.automationCaseId) query.set('automationCaseId', params.automationCaseId);
  if (params.status) query.set('status', params.status);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  return request(`/stability/repairs${query.size ? `?${query.toString()}` : ''}`);
}

export async function getCaseAutomationRepair(
  repairId: string,
): Promise<{ revision: number; repair: CaseAutomationRepairCandidate }> {
  return request(`/stability/repairs/${encodeURIComponent(repairId)}`);
}

export async function applyCaseAutomationRepair(params: {
  repairId: string;
  expectedRevision: number;
  confirm: true;
  actor?: string;
}): Promise<{
  revision: number;
  repair: CaseAutomationRepairCandidate;
  session: CaseAutomationReexploreRequest['session'];
  appliedFiles: string[];
}> {
  const { repairId, ...body } = params;
  return request(`/stability/repairs/${encodeURIComponent(repairId)}/apply`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function rejectCaseAutomationRepair(params: {
  repairId: string;
  expectedRevision: number;
  reason: string;
  actor?: string;
}): Promise<{ revision: number; repair: CaseAutomationRepairCandidate }> {
  const { repairId, ...body } = params;
  return request(`/stability/repairs/${encodeURIComponent(repairId)}/reject`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function listCaseAutomationTriggers(
  params: {
    limit?: number;
    offset?: number;
    kind?: CaseAutomationTrigger['kind'];
    enabled?: boolean;
  } = {},
): Promise<{
  revision: number;
  triggers: CaseAutomationTrigger[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}> {
  const query = new URLSearchParams();
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  if (params.kind) query.set('kind', params.kind);
  if (params.enabled !== undefined) query.set('enabled', String(params.enabled));
  return request(`/triggers${query.size ? `?${query.toString()}` : ''}`);
}

export async function saveCaseAutomationTrigger(params: {
  id?: string;
  expectedRevision?: number;
  name: string;
  kind: CaseAutomationTrigger['kind'];
  enabled?: boolean;
  automationCaseIds: string[];
  env?: string;
  shardPolicy?: {
    dimensions?: Array<'project' | 'role' | 'environment' | 'version'>;
    maxShardSize?: number;
  };
  concurrencyPolicy?: CaseAutomationTrigger['concurrencyPolicy'];
  schedule?: { everyMinutes: number; startAt?: string };
}): Promise<{ revision: number; trigger: CaseAutomationTrigger; token?: string }> {
  return request('/triggers', { method: 'POST', body: JSON.stringify(params) });
}

export async function rotateCaseAutomationTriggerToken(
  id: string,
  expectedRevision: number,
): Promise<{ revision: number; trigger: CaseAutomationTrigger; token: string }> {
  return request(`/triggers/${encodeURIComponent(id)}/token`, {
    method: 'POST',
    body: JSON.stringify({ expectedRevision }),
  });
}

export async function deleteCaseAutomationTrigger(
  id: string,
  expectedRevision: number,
): Promise<{ revision: number; deletedId: string }> {
  return request(`/triggers/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: JSON.stringify({ expectedRevision }),
  });
}

export async function runCaseAutomationTrigger(
  id: string,
  idempotencyKey?: string,
): Promise<{
  duplicate: boolean;
  dispatched: boolean;
  skipped: boolean;
  invocation: CaseAutomationTriggerInvocation;
  batch: CaseAutomationBatch | null;
}> {
  return request(`/triggers/${encodeURIComponent(id)}/run`, {
    method: 'POST',
    body: JSON.stringify({ idempotencyKey }),
  });
}

export async function listCaseAutomationTriggerRuns(
  params: {
    triggerId?: string;
    status?: CaseAutomationTriggerInvocation['status'];
    limit?: number;
    offset?: number;
  } = {},
): Promise<{
  invocations: CaseAutomationTriggerInvocation[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}> {
  const query = new URLSearchParams();
  if (params.triggerId) query.set('triggerId', params.triggerId);
  if (params.status) query.set('status', params.status);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  return request(`/trigger-runs${query.size ? `?${query.toString()}` : ''}`);
}

export type { UiPlanStep, UiTestTarget };
