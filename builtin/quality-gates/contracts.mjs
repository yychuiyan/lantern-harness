import crypto from 'node:crypto';

export const QUALITY_GATES_CONTRACT_VERSION = 1;

export const QUALITY_SOURCE_TYPES = Object.freeze([
  'api_run',
  'perf_run',
  'case_execution_plan',
  'automation_batch',
  'case_execution_run',
  'platform_run',
  'platform_batch',
  'manual_check',
]);

export const QUALITY_ITEM_STATES = Object.freeze([
  'passed',
  'failed',
  'blocked',
  'pending',
  'skipped',
  'missing',
]);

export const QUALITY_EVALUATION_STATUSES = Object.freeze([
  'passed',
  'failed',
  'blocked',
  'pending',
]);

export const QUALITY_RELEASE_RECOMMENDATIONS = Object.freeze(['go', 'no_go', 'hold']);
export const QUALITY_SIGN_OFF_DECISIONS = Object.freeze(['approved', 'rejected']);

export const QUALITY_GATES_LIMITS = Object.freeze({
  maxItems: 100,
  maxTitleLength: 200,
  maxNoteLength: 2000,
  maxHistory: 100,
  maxEvaluationHistory: 100,
});

export const QUALITY_SOURCE_LABELS = Object.freeze({
  api_run: '接口运行',
  perf_run: '性能运行',
  case_execution_plan: '用例执行计划',
  automation_batch: '自动化批次',
  case_execution_run: '单条用例执行',
  platform_run: '原生平台运行',
  platform_batch: '原生平台批次',
  manual_check: '手工核对',
});

export const QUALITY_GATES_SAMPLE_PLAN = Object.freeze({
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
      title: '核心接口场景',
      source: 'api_run',
      refId: '00000000-0000-4000-8000-000000000001',
      required: true,
    },
    {
      title: '关键接口性能基线',
      source: 'perf_run',
      refId: '00000000-0000-4000-8000-000000000002',
      required: true,
    },
    {
      title: '自动化回归批次',
      source: 'automation_batch',
      refId: '00000000-0000-4000-8000-000000000003',
      required: true,
    },
    {
      title: '发布说明与回滚方案已核对',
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
});

function fail(message, code = 'QUALITY_PLAN_INVALID') {
  throw Object.assign(new Error(message), { statusCode: 400, code });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function rate(value, label, fallback) {
  const number = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1) {
    fail(`${label} 必须是 0–1 比例`);
  }
  return number;
}

function count(value, label, fallback) {
  const number = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 1000) {
    fail(`${label} 必须是 0–1000 的整数`);
  }
  return number;
}

function uuid(value) {
  return /^[a-f0-9-]{36}$/i.test(
    String(value || '')
      .trim()
      .toLowerCase(),
  );
}

export function normalizeQualityPolicy(raw) {
  if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) {
    fail('policy 必须是对象');
  }
  const input = raw || {};
  return {
    minimumPassRate: rate(input.minimumPassRate, 'policy.minimumPassRate', 1),
    maxFailed: count(input.maxFailed, 'policy.maxFailed', 0),
    maxBlocked: count(input.maxBlocked, 'policy.maxBlocked', 0),
    maxPending: count(input.maxPending, 'policy.maxPending', 0),
    maxSkipped: count(input.maxSkipped, 'policy.maxSkipped', 0),
    requireEvidence: input.requireEvidence !== false,
  };
}

export function normalizeQualityTarget(raw) {
  if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) {
    fail('target 必须是对象');
  }
  const input = raw || {};
  return {
    project: clean(input.project, 160),
    environment: clean(input.environment, 120),
    build: clean(input.build, 200),
    version: clean(input.version, 120),
    note: clean(input.note, QUALITY_GATES_LIMITS.maxNoteLength),
  };
}

export function normalizeQualityItem(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(`第 ${index + 1} 个质量项必须是对象`);
  }
  const source = clean(raw.source, 60);
  if (!QUALITY_SOURCE_TYPES.includes(source)) {
    fail(`第 ${index + 1} 个质量项的结果源不支持：${source}`);
  }
  const id = uuid(raw.id) ? String(raw.id).toLowerCase() : crypto.randomUUID();
  const title =
    clean(raw.title, QUALITY_GATES_LIMITS.maxTitleLength) || QUALITY_SOURCE_LABELS[source];
  const refId = source === 'manual_check' ? clean(raw.refId || id, 120) : clean(raw.refId, 120);
  if (source !== 'manual_check' && !refId) {
    fail(`质量项「${title}」必须提供 refId`);
  }
  const required = raw.required !== false;
  if (source !== 'manual_check') {
    return { id, title, source, refId, required };
  }
  const manualState = ['pending', 'passed', 'failed', 'blocked'].includes(raw.manualState)
    ? raw.manualState
    : 'pending';
  const note = clean(raw.note, QUALITY_GATES_LIMITS.maxNoteLength);
  if (['failed', 'blocked'].includes(manualState) && !note) {
    fail(`手工核对项「${title}」标记为失败或阻塞时必须填写说明`);
  }
  return {
    id,
    title,
    source,
    refId,
    required,
    manualState,
    note,
    ...(clean(raw.manualCheckedAt, 80) ? { manualCheckedAt: clean(raw.manualCheckedAt, 80) } : {}),
  };
}

export function normalizeQualityPlan(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('质量计划必须是对象');
  }
  const name = clean(raw.name, QUALITY_GATES_LIMITS.maxTitleLength) || '质量门禁计划';
  if (!Array.isArray(raw.items) || !raw.items.length) {
    fail('items 必须至少包含 1 个质量项');
  }
  if (raw.items.length > QUALITY_GATES_LIMITS.maxItems) {
    fail(`items 最多 ${QUALITY_GATES_LIMITS.maxItems} 个`);
  }
  const items = raw.items.map(normalizeQualityItem);
  const ids = new Set();
  const refs = new Set();
  for (const item of items) {
    if (ids.has(item.id)) fail(`质量项 id 重复：${item.id}`);
    ids.add(item.id);
    if (item.source !== 'manual_check') {
      const key = `${item.source}:${item.refId}`;
      if (refs.has(key)) fail(`同一结果源被重复引用：${key}`);
      refs.add(key);
    }
  }
  return {
    contractVersion: QUALITY_GATES_CONTRACT_VERSION,
    name,
    target: normalizeQualityTarget(raw.target),
    policy: normalizeQualityPolicy(raw.policy),
    items,
  };
}

export function qualityGatesContractSummary() {
  return {
    version: QUALITY_GATES_CONTRACT_VERSION,
    mode: 'personal-single-user',
    teamMode: false,
    sourceTypes: [...QUALITY_SOURCE_TYPES],
    sourceLabels: { ...QUALITY_SOURCE_LABELS },
    itemStates: [...QUALITY_ITEM_STATES],
    evaluationStatuses: [...QUALITY_EVALUATION_STATUSES],
    releaseRecommendations: [...QUALITY_RELEASE_RECOMMENDATIONS],
    signOffDecisions: [...QUALITY_SIGN_OFF_DECISIONS],
    limits: { ...QUALITY_GATES_LIMITS },
    policyDefaults: normalizeQualityPolicy({}),
    security: {
      deterministicOnly: true,
      teamMode: false,
      secretsReturned: false,
      evidenceRequiredByDefault: true,
      unconfirmedModelResultsPending: true,
      signOffDigestBinding: true,
    },
    sample: QUALITY_GATES_SAMPLE_PLAN,
  };
}
