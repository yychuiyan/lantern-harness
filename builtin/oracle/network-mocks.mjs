import { requireOracleId } from './contracts.mjs';

export const NETWORK_RULE_SET_VERSION = 1;
export const NETWORK_ACTIONS = Object.freeze(['mock', 'block', 'passthrough']);
export const MAX_NETWORK_RULES = 50;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const RESOURCE_TYPES = new Set([
  'document',
  'stylesheet',
  'image',
  'media',
  'font',
  'script',
  'texttrack',
  'xhr',
  'fetch',
  'prefetch',
  'eventsource',
  'websocket',
  'manifest',
  'signedexchange',
  'cspviolationreport',
  'ping',
  'other',
]);
const SENSITIVE_HEADER =
  /(?:authorization|cookie|set-cookie|proxy-authorization|x-api-key|api-key|token)/i;
const SENSITIVE_QUERY = /(?:token|key|secret|password|passwd|authorization|session|cookie|code)/i;

function text(value, label, max = 500) {
  const result = String(value ?? '').trim();
  if (!result || result.length > max || /[\u0000-\u001f\u007f]/.test(result)) {
    throw new Error(`${label} 不合法`);
  }
  return result;
}

function cloneJson(value, depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('模拟响应不能包含非有限数值');
    return value;
  }
  if (value === undefined) return undefined;
  if (depth > 20) throw new Error('模拟响应嵌套层级过深');
  if (Array.isArray(value)) return value.map((item) => cloneJson(item, depth + 1));
  if (!value || typeof value !== 'object') throw new Error('模拟响应只允许 JSON 数据');
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error('模拟响应字段名不合法');
    }
    result[key] = cloneJson(item, depth + 1);
  }
  return result;
}

function normalizeUrlPattern(value) {
  const pattern = text(value, 'URL 匹配规则', 600);
  if (!/^https?:\/\//i.test(pattern)) throw new Error('URL 匹配规则必须使用 http 或 https');
  if ((pattern.match(/\*/g) || []).length > 4) throw new Error('URL 匹配规则通配符过多');
  const escaped = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return { pattern, regex: new RegExp(`^${escaped}$`, 'i') };
}

function normalizeHeaders(value) {
  const headers = {};
  for (const [name, headerValue] of Object.entries(value || {})) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,80}$/.test(name)) throw new Error('模拟响应头不合法');
    headers[name.toLowerCase()] = String(headerValue).slice(0, 2000);
  }
  return headers;
}

function normalizeResponse(input = {}) {
  const status = Number(input.status ?? 200);
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    throw new Error('模拟响应状态码不合法');
  }
  const body = cloneJson(input.body ?? null);
  const bytes = Buffer.byteLength(typeof body === 'string' ? body : JSON.stringify(body));
  if (bytes > 1024 * 1024) throw new Error('模拟响应正文超过 1MB');
  const headers = normalizeHeaders(input.headers);
  if (typeof body !== 'string' && body !== null && !headers['content-type']) {
    headers['content-type'] = 'application/json; charset=utf-8';
  }
  return {
    status,
    headers,
    body,
  };
}

function normalizeRule(input, index) {
  const id = requireOracleId(input.id || `rule-${index + 1}`, '网络规则 ID');
  const action = String(input.action || '');
  if (!NETWORK_ACTIONS.includes(action)) throw new Error('网络规则动作不合法');
  const method = input.match?.method ? String(input.match.method).toUpperCase() : '';
  if (method && !METHODS.has(method)) throw new Error('网络规则请求方法不合法');
  const resourceType = input.match?.resourceType ? String(input.match.resourceType) : '';
  if (resourceType && !RESOURCE_TYPES.has(resourceType)) throw new Error('网络资源类型不合法');
  return {
    id,
    label: String(input.label || id).slice(0, 200),
    match: {
      method,
      resourceType,
      ...normalizeUrlPattern(input.match?.urlPattern),
    },
    action,
    response:
      action === 'mock'
        ? normalizeResponse(input.response)
        : action === 'block'
          ? { status: Number(input.response?.status) || 403, headers: {}, body: null }
          : null,
  };
}

export function createNetworkRuleSet(input = []) {
  if (!Array.isArray(input)) throw new Error('网络规则必须是数组');
  if (input.length > MAX_NETWORK_RULES) throw new Error('网络规则数量超过上限');
  const rules = input.map(normalizeRule);
  const ids = new Set();
  for (const rule of rules) {
    if (ids.has(rule.id)) throw new Error(`网络规则 ID 重复：${rule.id}`);
    ids.add(rule.id);
  }
  return {
    version: NETWORK_RULE_SET_VERSION,
    rules,
  };
}

/**
 * 导出可持久化的规则。编译后的正则不会进入会话文件，恢复时重新校验并编译。
 */
export function serializeNetworkRuleSet(ruleSet) {
  if (!ruleSet || ruleSet.version !== NETWORK_RULE_SET_VERSION || !Array.isArray(ruleSet.rules)) {
    throw new Error('网络规则集不合法');
  }
  return ruleSet.rules.map((rule) => ({
    id: rule.id,
    label: rule.label,
    match: {
      ...(rule.match.method ? { method: rule.match.method } : {}),
      ...(rule.match.resourceType ? { resourceType: rule.match.resourceType } : {}),
      urlPattern: rule.match.pattern,
    },
    action: rule.action,
    ...(rule.response ? { response: cloneJson(rule.response) } : {}),
  }));
}

function redactUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('请求 URL 不合法');
  }
  url.username = '';
  url.password = '';
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (SENSITIVE_QUERY.test(key)) url.searchParams.set(key, '[REDACTED]');
  }
  return url.toString();
}

function redactHeaders(input = {}) {
  return Object.fromEntries(
    Object.entries(input).map(([name, value]) => [
      name.toLowerCase(),
      SENSITIVE_HEADER.test(name) ? '[REDACTED]' : String(value).slice(0, 500),
    ]),
  );
}

function normalizeRequest(request = {}) {
  const method = String(request.method || 'GET').toUpperCase();
  if (!METHODS.has(method)) throw new Error('请求方法不合法');
  const rawUrl = text(request.url, '请求 URL', 4000);
  const parsed = new URL(rawUrl);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('请求必须使用 HTTP(S)');
  const resourceType = String(request.resourceType || 'fetch');
  if (!RESOURCE_TYPES.has(resourceType)) throw new Error('请求资源类型不合法');
  parsed.hash = '';
  return {
    method,
    url: parsed.toString(),
    resourceType,
    auditUrl: redactUrl(rawUrl),
    auditHeaders: redactHeaders(request.headers),
  };
}

/**
 * 规则按声明顺序首个命中。所有 mock/block 决策都会带 simulated=true 和命中规则，
 * 不能伪装成真实网络响应。
 */
export function evaluateNetworkRequest(ruleSet, request) {
  if (!ruleSet || ruleSet.version !== NETWORK_RULE_SET_VERSION || !Array.isArray(ruleSet.rules)) {
    throw new Error('网络规则集不合法');
  }
  const normalized = normalizeRequest(request);
  const matched = ruleSet.rules.find(
    (rule) =>
      (!rule.match.method || rule.match.method === normalized.method) &&
      (!rule.match.resourceType || rule.match.resourceType === normalized.resourceType) &&
      rule.match.regex.test(normalized.url),
  );
  if (!matched) {
    return {
      version: NETWORK_RULE_SET_VERSION,
      action: 'passthrough',
      simulated: false,
      matchedRuleId: '',
      request: {
        method: normalized.method,
        url: normalized.auditUrl,
        resourceType: normalized.resourceType,
      },
      audit: { headers: normalized.auditHeaders },
      response: null,
    };
  }
  return {
    version: NETWORK_RULE_SET_VERSION,
    action: matched.action,
    simulated: matched.action !== 'passthrough',
    matchedRuleId: matched.id,
    request: {
      method: normalized.method,
      url: normalized.auditUrl,
      resourceType: normalized.resourceType,
    },
    audit: { headers: normalized.auditHeaders },
    response: matched.response ? cloneJson(matched.response) : null,
  };
}

export function networkRuleManifest(ruleSet) {
  if (!ruleSet || ruleSet.version !== NETWORK_RULE_SET_VERSION || !Array.isArray(ruleSet.rules)) {
    throw new Error('网络规则集不合法');
  }
  const counts = {
    mock: ruleSet.rules.filter((rule) => rule.action === 'mock').length,
    block: ruleSet.rules.filter((rule) => rule.action === 'block').length,
    passthrough: ruleSet.rules.filter((rule) => rule.action === 'passthrough').length,
  };
  return {
    version: NETWORK_RULE_SET_VERSION,
    simulated: counts.mock + counts.block > 0,
    counts,
    rules: ruleSet.rules.map((rule) => ({
      id: rule.id,
      label: rule.label,
      action: rule.action,
      method: rule.match.method,
      resourceType: rule.match.resourceType,
      urlPattern: rule.match.pattern,
    })),
  };
}
