import path from 'node:path';

export const CREDENTIAL_GOVERNANCE_CONTRACT_VERSION = 1;

export const CREDENTIAL_KINDS = Object.freeze([
  'env',
  'secret_file',
  'storage_state',
  'provider_ref',
]);

export const CREDENTIAL_USE_CASES = Object.freeze([
  'api',
  'perf',
  'ui_automation',
  'case_execution',
  'oracle',
  'model',
]);

export const CREDENTIAL_ENVIRONMENTS = Object.freeze(['local', 'test', 'staging', 'production']);

export const CREDENTIAL_RISKS = Object.freeze(['low', 'medium', 'high']);

export const CREDENTIAL_STATUSES = Object.freeze([
  'ready',
  'expiring',
  'rotation_due',
  'expired',
  'missing',
  'unverified',
]);

export const EXECUTOR_PROFILES = Object.freeze({
  api_run: 'api',
  perf_run: 'perf',
  ui_automation: 'ui_automation',
  case_execution: 'case_execution',
  oracle: 'oracle',
  model: 'model',
});

export const EXECUTOR_NAMES = Object.freeze(Object.keys(EXECUTOR_PROFILES));
export const PREFLIGHT_DECISIONS = Object.freeze(['allow', 'warn', 'confirm', 'block']);
export const CREDENTIAL_ENFORCEMENT_MODES = Object.freeze(['off', 'warn', 'enforce']);

export const CREDENTIAL_GOVERNANCE_LIMITS = Object.freeze({
  maxCredentials: 200,
  maxPolicies: 6,
  maxAuditEvents: 200,
  maxUseCases: 6,
  maxEnvironments: 4,
  maxNameLength: 200,
  maxNoteLength: 2000,
  expirationWarningDays: 14,
  confirmationGrantTtlMs: 10 * 60 * 1000,
});

export const CREDENTIAL_GOVERNANCE_SAMPLE_CREDENTIAL = Object.freeze({
  name: '测试环境 API Token',
  kind: 'env',
  reference: 'API_TOKEN',
  useCases: ['api', 'perf'],
  environments: ['test', 'staging'],
  risk: 'medium',
  rotationIntervalDays: 90,
  expiresAt: '',
  note: '只登记环境变量名，不填写 Token 值',
});

export const CREDENTIAL_GOVERNANCE_SAMPLE_POLICY = Object.freeze({
  executor: 'api_run',
  allowedEnvironments: ['local', 'test', 'staging'],
  credentialIds: [],
  requireConfirmation: false,
  enforcementMode: 'off',
  enabled: true,
  note: '接口测试默认不允许 production；生产负载仍需显式确认',
});

const ENV_NAME = /^[A-Z][A-Z0-9_]{1,95}$/;
const PROVIDER_REF = /^(env:[A-Z][A-Z0-9_]{1,95}|secret:[A-Za-z0-9][A-Za-z0-9._:/@-]{0,159})$/;
const UUID = /^[a-f0-9-]{36}$/i;
const SECRET_INPUT_KEYS = new Set([
  'secret',
  'value',
  'password',
  'passwd',
  'token',
  'apiKey',
  'api_key',
  'authorization',
  'cookie',
]);

function fail(message, statusCode = 400, code = 'CREDENTIAL_GOVERNANCE_INVALID') {
  throw Object.assign(new Error(message), { statusCode, code });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function stringList(value, allowed, label, maxItems) {
  if (!Array.isArray(value)) fail(`${label} 必须是数组`);
  const items = [...new Set(value.map((item) => clean(item, 80)).filter(Boolean))];
  if (!items.length || items.length > maxItems) fail(`${label} 必须包含 1–${maxItems} 项`);
  if (items.some((item) => !allowed.includes(item))) fail(`${label} 包含不支持的值`);
  return items;
}

function validIsoDate(value) {
  if (!value) return '';
  const time = Date.parse(String(value));
  if (!Number.isFinite(time)) fail('expiresAt 必须是有效日期');
  return new Date(time).toISOString();
}

function checkPlaintextInput(raw) {
  for (const key of Object.keys(raw || {})) {
    if (SECRET_INPUT_KEYS.has(key)) {
      fail(
        '凭据治理只接受引用，不接受明文密钥、Token、密码或 Cookie',
        400,
        'CREDENTIAL_SECRET_VALUE_REJECTED',
      );
    }
  }
}

function normalizeReference(kind, value, root) {
  const reference = clean(value, 2000);
  if (!reference) fail('reference 不能为空');
  if (kind === 'env') {
    const name = reference.replace(/^env:/, '').toUpperCase();
    if (!ENV_NAME.test(name)) fail('env reference 必须是合法的环境变量名');
    return name;
  }
  if (kind === 'provider_ref') {
    if (!PROVIDER_REF.test(reference)) fail('provider_ref 必须使用 env:NAME 或 secret:名称');
    return reference;
  }
  return path.resolve(root || process.cwd(), reference);
}

export function normalizeCredentialInput(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('凭据登记必须是对象');
  checkPlaintextInput(raw);
  const kind = clean(raw.kind, 40);
  if (!CREDENTIAL_KINDS.includes(kind)) fail(`credential kind 不支持：${kind}`);
  const reference = normalizeReference(kind, raw.reference, options.root);
  const name = clean(raw.name, CREDENTIAL_GOVERNANCE_LIMITS.maxNameLength);
  if (!name) fail('name 不能为空');
  const risk = CREDENTIAL_RISKS.includes(raw.risk) ? raw.risk : 'medium';
  const rotationIntervalDays =
    raw.rotationIntervalDays === undefined || raw.rotationIntervalDays === null
      ? 90
      : Number(raw.rotationIntervalDays);
  if (
    !Number.isInteger(rotationIntervalDays) ||
    rotationIntervalDays < 0 ||
    rotationIntervalDays > 3650
  ) {
    fail('rotationIntervalDays 必须是 0–3650 的整数');
  }
  return {
    contractVersion: CREDENTIAL_GOVERNANCE_CONTRACT_VERSION,
    name,
    kind,
    reference,
    useCases: stringList(
      raw.useCases,
      CREDENTIAL_USE_CASES,
      'useCases',
      CREDENTIAL_GOVERNANCE_LIMITS.maxUseCases,
    ),
    environments: stringList(
      raw.environments,
      CREDENTIAL_ENVIRONMENTS,
      'environments',
      CREDENTIAL_GOVERNANCE_LIMITS.maxEnvironments,
    ),
    risk,
    rotationIntervalDays,
    expiresAt: validIsoDate(raw.expiresAt),
    note: clean(raw.note, CREDENTIAL_GOVERNANCE_LIMITS.maxNoteLength),
  };
}

export function referenceHint(kind, reference) {
  if (kind === 'env' || kind === 'provider_ref') return String(reference);
  return `<local-file>/${path.basename(String(reference || ''))}`;
}

export function normalizeExecutorPolicyInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('Executor Policy 必须是对象');
  checkPlaintextInput(raw);
  const executor = clean(raw.executor, 80);
  if (!EXECUTOR_NAMES.includes(executor)) fail(`executor 不支持：${executor}`);
  const credentialIds = Array.isArray(raw.credentialIds)
    ? [...new Set(raw.credentialIds.map((item) => clean(item, 80)).filter(Boolean))]
    : [];
  if (credentialIds.length > CREDENTIAL_GOVERNANCE_LIMITS.maxCredentials) {
    fail('credentialIds 数量超过上限');
  }
  if (credentialIds.some((item) => !UUID.test(item))) fail('credentialIds 包含无效 UUID');
  const enforcementMode = raw.enforcementMode ?? 'off';
  if (!CREDENTIAL_ENFORCEMENT_MODES.includes(enforcementMode)) {
    fail(`enforcementMode 不支持：${enforcementMode}`);
  }
  return {
    contractVersion: CREDENTIAL_GOVERNANCE_CONTRACT_VERSION,
    executor,
    allowedEnvironments: stringList(
      raw.allowedEnvironments,
      CREDENTIAL_ENVIRONMENTS,
      'allowedEnvironments',
      CREDENTIAL_GOVERNANCE_LIMITS.maxEnvironments,
    ),
    credentialIds,
    requireConfirmation: raw.requireConfirmation === true,
    enforcementMode,
    enabled: raw.enabled !== false,
    note: clean(raw.note, CREDENTIAL_GOVERNANCE_LIMITS.maxNoteLength),
  };
}

/**
 * 把项目 / 批次里的环境名归一为凭据治理支持的四种环境。
 * 空值按调用方给的 fallback 处理；带明显环境含义但无法识别的值返回空串，
 * 让 enforce 模式阻止而不是把未知环境误当成 local。
 */
export function normalizeCredentialEnvironment(value, options = {}) {
  const fallback = options.fallback ?? '';
  const raw = clean(value, 100).toLowerCase();
  if (!raw) return CREDENTIAL_ENVIRONMENTS.includes(fallback) ? fallback : '';
  if (CREDENTIAL_ENVIRONMENTS.includes(raw)) return raw;
  if (/^(dev|develop|development|local|localhost|本地|开发)(?:[-_: ].*)?$/.test(raw)) {
    return 'local';
  }
  if (/^(test|testing|qa|uat|sit|测试)(?:[-_: ].*)?$/.test(raw)) return 'test';
  if (/^(stage|staging|pre|preview|preprod|预发|灰度)(?:[-_: ].*)?$/.test(raw)) {
    return 'staging';
  }
  if (/^(prod|production|release|生产|线上)(?:[-_: ].*)?$/.test(raw)) return 'production';
  return '';
}

export function credentialGovernanceContractSummary() {
  return {
    version: CREDENTIAL_GOVERNANCE_CONTRACT_VERSION,
    mode: 'personal-single-user',
    teamMode: false,
    kinds: [...CREDENTIAL_KINDS],
    useCases: [...CREDENTIAL_USE_CASES],
    environments: [...CREDENTIAL_ENVIRONMENTS],
    risks: [...CREDENTIAL_RISKS],
    statuses: [...CREDENTIAL_STATUSES],
    executors: { ...EXECUTOR_PROFILES },
    preflightDecisions: [...PREFLIGHT_DECISIONS],
    enforcementModes: [...CREDENTIAL_ENFORCEMENT_MODES],
    limits: { ...CREDENTIAL_GOVERNANCE_LIMITS },
    security: {
      referencesOnly: true,
      plaintextSecretsAccepted: false,
      secretsReturned: false,
      localPathsMasked: true,
      executionPreflightOnly: false,
      executionEnforcement: true,
      executionEnforcementDefault: 'off',
      teamMode: false,
      auditEvents: true,
    },
    samples: {
      credential: CREDENTIAL_GOVERNANCE_SAMPLE_CREDENTIAL,
      executorPolicy: CREDENTIAL_GOVERNANCE_SAMPLE_POLICY,
    },
  };
}
