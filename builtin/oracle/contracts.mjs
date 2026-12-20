export const ORACLE_CONTRACT_VERSION = 1;

export const PROVIDER_KINDS = Object.freeze(['environment', 'http', 'database', 'file', 'custom']);

export const EVIDENCE_SOURCES = Object.freeze(['ui', 'api', 'database', 'file', 'custom']);

export const ASSERTION_OPERATORS = Object.freeze([
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'includes',
  'not_includes',
  'ordered_equals',
  'matches',
  'exists',
  'truthy',
  'falsy',
  'greater_than',
  'greater_than_or_equal',
  'less_than',
  'less_than_or_equal',
  'length_equals',
  'custom',
]);

export const EVIDENCE_STATUSES = Object.freeze(['available', 'missing', 'error', 'timeout']);
export const VERDICT_STATES = Object.freeze(['passed', 'failed', 'needs_manual']);
export const ENVIRONMENTS = Object.freeze(['local', 'test', 'staging', 'production']);
export const RISK_LEVELS = Object.freeze([
  'read',
  'write',
  'production_write',
  'cross_system_write',
  'irreversible',
]);

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const ENV_REF = /^env:[A-Z][A-Z0-9_]{1,95}$/;
const SECRET_REF = /^secret:[A-Za-z0-9][A-Za-z0-9._:/@-]{0,159}$/;
const SAFE_JSON_KEY = /^[A-Za-z_$][A-Za-z0-9_$-]{0,79}$/;
const SENSITIVE_KEY =
  /(?:password|passwd|pwd|token|api[-_]?key|secret|authorization|cookie|credential|private[-_]?key)/i;
const INLINE_SECRET =
  /(?:\bBearer\s+[A-Za-z0-9._~+/=-]{8,}|\bsk-[A-Za-z0-9_-]{12,}|\bgh[pousr]_[A-Za-z0-9]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function invalid(message) {
  throw new Error(message);
}

export function requireOracleId(value, label = 'ID') {
  const text = String(value ?? '').trim();
  if (!SAFE_ID.test(text)) invalid(`${label} 不合法`);
  return text;
}

function requireText(value, label, max = 200) {
  const text = String(value ?? '').trim();
  if (!text || text.length > max || /[\u0000-\u001f\u007f]/.test(text)) {
    invalid(`${label} 不合法`);
  }
  return text;
}

function optionalText(value, max = 200) {
  const text = String(value ?? '').trim();
  if (text.length > max || /[\u0000-\u001f\u007f]/.test(text)) invalid('文本字段不合法');
  return text;
}

export function normalizeCredentialReference(value, label = '凭证引用') {
  const ref = String(value ?? '').trim();
  if (!ENV_REF.test(ref) && !SECRET_REF.test(ref)) {
    invalid(`${label} 必须使用 env:变量名 或 secret:名称，不能直接传入明文凭证`);
  }
  return ref;
}

function cloneJson(value, depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid('JSON 数据不能包含非有限数值');
    return value;
  }
  if (value === undefined) return undefined;
  if (depth > 12) invalid('配置嵌套层级过深');
  if (Array.isArray(value)) {
    if (value.length > 500) invalid('配置数组过长');
    return value.map((item) => cloneJson(item, depth + 1));
  }
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    invalid('配置只允许 JSON 数据');
  }
  const entries = Object.entries(value);
  if (entries.length > 500) invalid('配置字段过多');
  const result = {};
  for (const [key, item] of entries) {
    if (!SAFE_JSON_KEY.test(key) || RESERVED_KEYS.has(key)) invalid('配置字段名不合法');
    if (item !== undefined) result[key] = cloneJson(item, depth + 1);
  }
  return result;
}

function assertSafeString(value, path = '配置') {
  if (typeof value !== 'string') return;
  if (value.length > 4000) invalid(`${path} 文本过长`);
  if (INLINE_SECRET.test(value)) invalid(`${path} 疑似包含明文凭证`);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      invalid(`${path} URL 不合法`);
    }
    if (url.username || url.password) invalid(`${path} URL 不能内嵌用户名或密码`);
    for (const key of url.searchParams.keys()) {
      if (SENSITIVE_KEY.test(key)) invalid(`${path} URL 查询参数不能包含凭证`);
    }
  }
}

function assertPublicJson(value, path = '配置', depth = 0) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return;
  if (typeof value === 'string') {
    assertSafeString(value, path);
    return;
  }
  if (depth > 12) invalid(`${path} 嵌套层级过深`);
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertPublicJson(item, `${path}[${index}]`, depth + 1));
    return;
  }
  for (const [key, item] of Object.entries(value || {})) {
    if (SENSITIVE_KEY.test(key)) {
      invalid(`${path}.${key} 看起来是凭证字段；凭证只能通过 credentials 引用`);
    }
    assertPublicJson(item, `${path}.${key}`, depth + 1);
  }
}

function normalizeCapabilities(input = {}) {
  const capabilities = {
    read: input.read === true,
    write: input.write === true,
    mock: input.mock === true,
  };
  if (!capabilities.read && !capabilities.write && !capabilities.mock) {
    invalid('Provider 至少声明 read、write 或 mock 中的一项能力');
  }
  return capabilities;
}

function normalizePolicy(input = {}) {
  const environment = String(input.environment || 'local');
  if (!ENVIRONMENTS.includes(environment)) invalid('Provider 环境不合法');
  const approval = String(input.approval || 'none');
  if (!['none', 'before_write', 'before_risky_write'].includes(approval)) {
    invalid('Provider 审批策略不合法');
  }
  return {
    environment,
    allowWrite: input.allowWrite === true,
    allowSimulatedEvidence: input.allowSimulatedEvidence === true,
    approval,
  };
}

/**
 * Provider 描述只保存公开连接信息和凭证引用；真实凭证必须在调用连接器时临时解析。
 */
export function createProviderDescriptor(input = {}) {
  const id = requireOracleId(input.id, 'Provider ID');
  const kind = String(input.kind || '');
  if (!PROVIDER_KINDS.includes(kind)) invalid('不支持的 Provider 类型');
  const connection = cloneJson(input.connection || {});
  const metadata = cloneJson(input.metadata || {});
  assertPublicJson(connection, 'connection');
  assertPublicJson(metadata, 'metadata');

  const credentials = {};
  for (const [name, raw] of Object.entries(input.credentials || {})) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name)) invalid('凭证绑定名不合法');
    const ref = normalizeCredentialReference(
      typeof raw === 'string' ? raw : raw?.ref,
      `凭证 ${name}`,
    );
    credentials[name] = { ref };
  }
  const policy = normalizePolicy(input.policy);
  if (policy.allowWrite && !normalizeCapabilities(input.capabilities).write) {
    invalid('允许写入的 Provider 必须声明 write 能力');
  }
  if (policy.environment === 'production' && policy.allowWrite && policy.approval === 'none') {
    invalid('生产环境写入必须配置明确的审批策略');
  }

  return {
    contractVersion: ORACLE_CONTRACT_VERSION,
    id,
    kind,
    label: optionalText(input.label || id, 200),
    capabilities: normalizeCapabilities(input.capabilities),
    connection,
    credentials,
    policy,
    metadata,
  };
}

/**
 * 面向页面和 MCP 的公开视图。只暴露能力、连接用途和绑定数量，不返回凭证引用值。
 */
export function publicProviderDescriptor(provider) {
  const connection =
    provider.kind === 'file'
      ? {
          rootConfigured: Boolean(provider.connection.root),
          format: provider.connection.format || 'text',
          maxBytes: provider.connection.maxBytes || null,
          allowWriteFiles: [...(provider.connection.allowWriteFiles || [])],
        }
      : provider.kind === 'database'
        ? {
            driver: provider.connection.driver || 'sqlite',
            pathConfigured: Boolean(provider.connection.path),
            readOnly: provider.connection.readOnly === true,
            maxRows: provider.connection.maxRows || null,
            allowWriteTables: [...(provider.connection.allowWriteTables || [])],
          }
        : provider.kind === 'http'
          ? {
              baseUrl: provider.connection.baseUrl,
              allowedOrigins: [...(provider.connection.allowedOrigins || [])],
              timeoutMs: provider.connection.timeoutMs || null,
              maxBytes: provider.connection.maxBytes || null,
              authConfigured: Boolean(provider.connection.auth),
              allowWriteRequests: (provider.connection.allowWriteRequests || []).map((item) => ({
                method: item.method,
                path: item.path,
                cleanupMethod: item.cleanupMethod,
                cleanupPath: item.cleanupPath,
                resourceIdPath: item.resourceIdPath,
              })),
            }
          : provider.kind === 'environment'
            ? { allowKeys: [...(provider.connection.allowKeys || [])] }
            : cloneJson(provider.connection);
  return {
    contractVersion: ORACLE_CONTRACT_VERSION,
    id: provider.id,
    kind: provider.kind,
    label: provider.label,
    capabilities: { ...provider.capabilities },
    connection,
    policy: { ...provider.policy },
    metadata: cloneJson(provider.metadata),
    credentialBindings: Object.keys(provider.credentials || {}),
    configured: Object.keys(provider.credentials || {}).length > 0,
  };
}

/**
 * 只在可信连接器进程内调用。返回值包含真实凭证，不能进入 MCP 响应、日志或证据。
 */
export async function resolveProviderCredentials(provider, resolveReference) {
  if (typeof resolveReference !== 'function') invalid('缺少凭证解析器');
  const entries = Object.entries(provider.credentials || {});
  const resolved = await Promise.all(
    entries.map(async ([name, binding]) => {
      const ref = normalizeCredentialReference(binding?.ref, `凭证 ${name}`);
      const value = await resolveReference(ref, name);
      if (value === undefined || value === null || String(value).length === 0) {
        invalid(`凭证 ${name} 没有可用值`);
      }
      return [name, value];
    }),
  );
  return Object.fromEntries(resolved);
}

function normalizePath(value) {
  if (value === undefined || value === null || value === '') return '';
  if (Array.isArray(value)) {
    const segments = value.map((item) => String(item));
    if (!segments.length || segments.length > 24) invalid('断言取值路径不合法');
    for (const segment of segments) {
      if (!segment || segment.length > 80 || /[\u0000-\u001f\u007f]/.test(segment)) {
        invalid('断言取值路径不合法');
      }
    }
    return segments;
  }
  const text = String(value);
  if (text.length > 400 || /[\u0000-\u001f\u007f]/.test(text)) invalid('断言取值路径不合法');
  return text;
}

function normalizeExpected(value) {
  return cloneJson(value);
}

export function createAssertionSpec(input = {}, index = 0) {
  const id = input.id ? requireOracleId(input.id, '断言 ID') : `assertion-${index + 1}`;
  const source = String(input.source || '');
  if (!EVIDENCE_SOURCES.includes(source)) invalid('断言证据来源不合法');
  const operator = String(input.operator || 'equals');
  if (!ASSERTION_OPERATORS.includes(operator)) invalid('断言操作符不合法');
  const evidenceRef = requireOracleId(input.evidenceRef, '证据引用');
  const path = normalizePath(input.path);
  const expected = normalizeExpected(input.expected);
  const customRule =
    operator === 'custom'
      ? requireOracleId(input.customRule, '自定义规则 ID')
      : optionalText(input.customRule, 120);
  if (operator === 'matches') {
    if (typeof expected !== 'string' || !expected || expected.length > 160) {
      invalid('matches 断言需要 1-160 字符的正则表达式');
    }
    try {
      new RegExp(expected);
    } catch {
      invalid('matches 断言正则表达式不合法');
    }
  }

  return {
    contractVersion: ORACLE_CONTRACT_VERSION,
    id,
    name: optionalText(input.name || id, 200),
    source,
    providerId: requireOracleId(input.providerId, 'Provider ID'),
    evidenceRef,
    path,
    operator,
    expected,
    customRule,
    allowSimulated: input.allowSimulated === true,
  };
}

export function createOracleContractSummary() {
  return {
    version: ORACLE_CONTRACT_VERSION,
    providerKinds: [...PROVIDER_KINDS],
    evidenceSources: [...EVIDENCE_SOURCES],
    evidenceStatuses: [...EVIDENCE_STATUSES],
    assertionOperators: [...ASSERTION_OPERATORS],
    verdictStates: [...VERDICT_STATES],
    environments: [...ENVIRONMENTS],
    riskLevels: [...RISK_LEVELS],
  };
}
