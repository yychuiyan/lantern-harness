export const API_RUNNER_CONTRACT_VERSION = 1;
export const API_RUNNER_PROVIDER_KIND = 'http';

export const API_RUN_STATUSES = Object.freeze([
  'queued',
  'running',
  'cancelling',
  'passed',
  'failed',
  'blocked',
  'cancelled',
  'interrupted',
]);

export const API_STEP_STATUSES = Object.freeze([
  'pending',
  'running',
  'passed',
  'failed',
  'blocked',
  'cancelled',
]);

export const API_HTTP_METHODS = Object.freeze([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);

export const API_REQUEST_BODY_TYPES = Object.freeze([
  'json',
  'text',
  'form',
  'multipart',
  'graphql',
]);

export const API_ASSERTION_TYPES = Object.freeze([
  'status',
  'header',
  'json',
  'text',
  'responseTime',
]);

export const API_ASSERTION_OPERATORS = Object.freeze([
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'matches',
  'exists',
  'not_exists',
  'truthy',
  'falsy',
  'greater_than',
  'greater_than_or_equal',
  'less_than',
  'less_than_or_equal',
  'in',
  'length_equals',
]);

export const API_RUNNER_LIMITS = Object.freeze({
  maxRequests: 100,
  maxAssertionsPerRequest: 50,
  maxHeadersPerRequest: 100,
  maxExtractionsPerRequest: 50,
  maxVariables: 200,
  maxResponseBytes: 2 * 1024 * 1024,
  maxEvidenceBodyChars: 64 * 1024,
  maxRequestTimeoutMs: 60_000,
  maxScenarioElapsedMs: 60 * 60 * 1000,
  maxRedirects: 10,
  maxLoopIterations: 50,
  maxParallelism: 10,
  maxScriptLength: 20_000,
  maxMultipartFieldBytes: 512 * 1024,
});

export const API_RUNNER_SAMPLE_SCENARIO = Object.freeze({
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
});

const STATUS_ASSERTIONS = new Set(['exists', 'not_exists', 'truthy', 'falsy']);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const REQUEST_ID = /^[A-Za-z0-9_.-]{1,80}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SENSITIVE_NAME =
  /(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|api[-_]?key|token|secret|password|passwd|private[-_]?key|credential|csrf|session)/i;
const ENV_REFERENCE = /^\{\{\s*env:([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/;
const VARIABLE_REFERENCE = /^\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}$/;

function fail(message, statusCode = 400, code = 'API_SCENARIO_INVALID') {
  throw Object.assign(new Error(message), { statusCode, code });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function plainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function jsonSize(value, label, maxBytes) {
  if (value === undefined) return;
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    fail(`${label} 不是可序列化 JSON`);
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    fail(`${label} 超过 ${maxBytes} 字节`);
  }
}

function isSafeSecretReference(value, allowScheme = false) {
  let text = String(value ?? '').trim();
  if (allowScheme) {
    const scheme = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(text);
    if (scheme) text = scheme[1].trim();
  }
  if (ENV_REFERENCE.test(text)) return true;
  const variable = VARIABLE_REFERENCE.exec(text);
  return Boolean(variable && SENSITIVE_NAME.test(variable[1]));
}

function assertSafeSecretField(value, label) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSafeSecretField(item, `${label}[${index}]`));
    return;
  }
  if (plainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_NAME.test(key)) {
        if (typeof item !== 'string' || !isSafeSecretReference(item)) {
          fail(`${label}.${key} 必须使用 {{env:NAME}} 引用，不能写入明文凭据`);
        }
      } else {
        assertSafeSecretField(item, `${label}.${key}`);
      }
    }
  }
}

function assertSafeUrlQuery(value, label) {
  const hashIndex = value.indexOf('#');
  const withoutHash = hashIndex >= 0 ? value.slice(0, hashIndex) : value;
  const queryIndex = withoutHash.indexOf('?');
  if (queryIndex < 0) return;
  for (const part of withoutHash.slice(queryIndex + 1).split('&')) {
    const separator = part.indexOf('=');
    const rawKey = separator >= 0 ? part.slice(0, separator) : part;
    const rawValue = separator >= 0 ? part.slice(separator + 1) : '';
    let key;
    let queryValue;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      queryValue = decodeURIComponent(rawValue.replace(/\+/g, ' '));
    } catch {
      fail(`${label} 的查询参数编码不合法`);
    }
    if (SENSITIVE_NAME.test(key) && !isSafeSecretReference(queryValue)) {
      fail(`${label} 的敏感查询参数 ${key} 必须使用 {{env:NAME}} 引用`);
    }
  }
}

export function parseApiJsonPath(value) {
  const path = clean(value, 500);
  if (!path.startsWith('$')) fail('JSON 路径必须以 $ 开头');
  const tokens = [];
  let index = 1;
  while (index < path.length) {
    if (path[index] === '.') {
      index += 1;
      let end = index;
      while (end < path.length && path[end] !== '.' && path[end] !== '[') end += 1;
      const key = path.slice(index, end);
      if (!key) fail('JSON 路径不能包含空属性名');
      tokens.push(key);
      index = end;
      continue;
    }
    if (path[index] === '[') {
      const quote = path[index + 1];
      if (quote === "'" || quote === '"') {
        let end = index + 2;
        let key = '';
        while (end < path.length && path[end] !== quote) {
          if (path[end] === '\\') {
            end += 1;
            if (end >= path.length) fail('JSON 路径引号未闭合');
          }
          key += path[end];
          end += 1;
        }
        if (path[end] !== quote || path[end + 1] !== ']') fail('JSON 路径索引不合法');
        tokens.push(key);
        index = end + 2;
        continue;
      }
      const match = /^\[(\d+)\]/.exec(path.slice(index));
      if (!match) fail('JSON 路径索引必须是非负整数或引号属性');
      tokens.push(Number(match[1]));
      index += match[0].length;
      continue;
    }
    fail('JSON 路径只支持 .key、["key"] 和 [index]');
  }
  return tokens;
}

export function readApiJsonPath(value, tokens) {
  let current = value;
  for (const token of tokens) {
    if (typeof token === 'number') {
      if (!Array.isArray(current) || token >= current.length) return undefined;
      current = current[token];
      continue;
    }
    if (!plainObject(current) || !Object.prototype.hasOwnProperty.call(current, token)) {
      return undefined;
    }
    current = current[token];
  }
  return current;
}

function normalizeOrigin(value, label) {
  const raw = clean(value, 1000);
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail(`${label} 不是合法 URL`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) fail(`${label} 只支持 HTTP / HTTPS`);
  if (url.username || url.password) fail(`${label} 不能包含账号密码`);
  return url.origin;
}

function normalizeBaseURL(value) {
  const raw = clean(value, 2000);
  if (!raw) return '';
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail('baseURL 不是合法 URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) fail('baseURL 只支持 HTTP / HTTPS');
  if (url.username || url.password) fail('baseURL 不能包含账号密码');
  if (url.search || url.hash) fail('baseURL 不能包含查询参数或锚点');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.toString();
}

function normalizeHeaders(raw) {
  if (raw === undefined || raw === null) return {};
  if (!plainObject(raw)) fail('headers 必须是对象');
  const entries = Object.entries(raw);
  if (entries.length > API_RUNNER_LIMITS.maxHeadersPerRequest) {
    fail(`headers 最多 ${API_RUNNER_LIMITS.maxHeadersPerRequest} 项`);
  }
  const out = {};
  for (const [key, value] of entries) {
    const name = clean(key, 120);
    if (!HEADER_NAME.test(name)) fail(`请求头名称不合法：${name || key}`);
    if (Array.isArray(value)) {
      const values = value.map((item) => clean(item, 4000));
      if (SENSITIVE_NAME.test(name)) {
        for (const item of values) {
          if (!isSafeSecretReference(item, true)) {
            fail(`敏感请求头 ${name} 必须使用 {{env:NAME}} 引用，不能写入明文凭据`);
          }
        }
      }
      out[name] = values;
    } else {
      const text = clean(value, 8000);
      if (/[\r\n]/.test(text)) fail(`请求头 ${name} 不能包含换行`);
      if (SENSITIVE_NAME.test(name) && !isSafeSecretReference(text, true)) {
        fail(`敏感请求头 ${name} 必须使用 {{env:NAME}} 引用，不能写入明文凭据`);
      }
      out[name] = text;
    }
  }
  return out;
}

function normalizeQuery(raw) {
  if (raw === undefined || raw === null) return {};
  if (!plainObject(raw)) fail('query 必须是对象');
  const entries = Object.entries(raw);
  if (entries.length > 200) fail('query 参数最多 200 项');
  const out = {};
  for (const [rawKey, rawValue] of entries) {
    const key = clean(rawKey, 200);
    if (!key) fail('query 参数名不能为空');
    if (Array.isArray(rawValue)) {
      out[key] = rawValue.slice(0, 100).map((item) => clean(item, 4000));
    } else if (
      rawValue === undefined ||
      rawValue === null ||
      ['string', 'number', 'boolean'].includes(typeof rawValue)
    ) {
      if (rawValue !== undefined && rawValue !== null) out[key] = rawValue;
    } else {
      out[key] = JSON.stringify(rawValue);
    }
  }
  assertSafeSecretField(out, 'query');
  return out;
}

function normalizeAssertion(raw, index) {
  if (!plainObject(raw)) fail(`第 ${index + 1} 条断言必须是对象`);
  const rawType = clean(raw.type, 60);
  const type =
    rawType === 'response_time' || rawType === 'response-time' ? 'responseTime' : rawType;
  if (!API_ASSERTION_TYPES.includes(type)) fail(`第 ${index + 1} 条断言类型不支持：${rawType}`);
  const operator = clean(raw.operator || 'equals', 60);
  if (!API_ASSERTION_OPERATORS.includes(operator)) {
    fail(`第 ${index + 1} 条断言操作符不支持：${operator}`);
  }
  if (type === 'header' && !clean(raw.name, 120)) fail('header 断言必须提供 name');
  let path = '';
  let jsonPath = null;
  if (type === 'json') {
    path = clean(raw.path, 500);
    if (!path) fail('json 断言必须提供 path');
    jsonPath = parseApiJsonPath(path);
  }
  if (operator === 'matches') {
    const pattern = String(raw.expected ?? '');
    if (!pattern || pattern.length > 300) fail('matches 断言的正则长度必须为 1–300');
    try {
      new RegExp(pattern);
    } catch {
      fail(`matches 断言正则不合法：${pattern}`);
    }
  }
  if (operator === 'in' && !Array.isArray(raw.expected)) {
    fail('in 断言的 expected 必须是数组');
  }
  if (!STATUS_ASSERTIONS.has(operator) && !Object.prototype.hasOwnProperty.call(raw, 'expected')) {
    fail(`第 ${index + 1} 条断言缺少 expected`);
  }
  const assertion = {
    type,
    operator,
    ...(type === 'header' ? { header: clean(raw.name, 120) } : {}),
    ...(type === 'json' ? { path } : {}),
    ...(STATUS_ASSERTIONS.has(operator) ? {} : { expected: raw.expected }),
    name: clean(raw.name && type !== 'header' ? raw.name : '', 200),
  };
  if (jsonPath) {
    Object.defineProperty(assertion, 'jsonPath', {
      value: jsonPath,
      enumerable: false,
    });
  }
  jsonSize(assertion.expected, '断言 expected', 128 * 1024);
  return assertion;
}

function normalizeExtract(raw) {
  if (raw === undefined || raw === null) return [];
  const entries = Array.isArray(raw)
    ? raw.map((item, index) =>
        plainObject(item) ? [item.name || `extract-${index + 1}`, item] : [null, item],
      )
    : plainObject(raw)
      ? Object.entries(raw)
      : null;
  if (!entries) fail('extract 必须是对象或已规范化的提取项数组');
  if (entries.length > API_RUNNER_LIMITS.maxExtractionsPerRequest) {
    fail(`extract 最多 ${API_RUNNER_LIMITS.maxExtractionsPerRequest} 项`);
  }
  return entries.map(([rawName, rawSpec]) => {
    const name = clean(rawName || '', 80);
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name)) fail(`提取变量名不合法：${rawName}`);
    let item;
    if (typeof rawSpec === 'string') {
      if (rawSpec === 'status' || rawSpec === 'text') {
        item = { name, source: rawSpec, path: '' };
      } else if (rawSpec.startsWith('header:')) {
        item = { name, source: 'header', path: clean(rawSpec.slice(7), 120) };
      } else {
        item = { name, source: 'json', path: clean(rawSpec, 500) };
        Object.defineProperty(item, 'tokens', {
          value: parseApiJsonPath(rawSpec),
          enumerable: false,
        });
      }
      return item;
    }
    if (!plainObject(rawSpec)) fail(`提取项 ${name} 必须是字符串或对象`);
    const source = clean(rawSpec.source || 'json', 30);
    if (!['json', 'header', 'status', 'text'].includes(source)) {
      fail(`提取项 ${name} 来源不支持：${source}`);
    }
    const path = clean(rawSpec.path || rawSpec.name || '', 500);
    if (source === 'json') {
      if (!path) fail(`提取项 ${name} 缺少 JSON path`);
      item = { name, source, path };
      Object.defineProperty(item, 'tokens', {
        value: parseApiJsonPath(path),
        enumerable: false,
      });
      return item;
    }
    if (source === 'header' && !path) fail(`提取项 ${name} 缺少 header 名称`);
    return { name, source, path };
  });
}

function normalizeVariables(raw) {
  if (raw === undefined || raw === null) return {};
  if (!plainObject(raw)) fail('variables 必须是对象');
  const entries = Object.entries(raw);
  if (entries.length > API_RUNNER_LIMITS.maxVariables) {
    fail(`variables 最多 ${API_RUNNER_LIMITS.maxVariables} 项`);
  }
  const out = {};
  for (const [rawKey, value] of entries) {
    const key = clean(rawKey, 80);
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) fail(`变量名不合法：${rawKey}`);
    out[key] = value;
  }
  assertSafeSecretField(out, 'variables');
  jsonSize(out, 'variables', 256 * 1024);
  return out;
}

function normalizeRequest(raw, index, defaults) {
  if (!plainObject(raw)) fail(`第 ${index + 1} 个请求必须是对象`);
  const id = clean(raw.id || `request-${index + 1}`, 80);
  if (!REQUEST_ID.test(id)) fail(`请求 id 不合法：${id}`);
  const method = clean(raw.method || 'GET', 20).toUpperCase();
  if (!API_HTTP_METHODS.includes(method)) fail(`请求 ${id} 的方法不支持：${method}`);
  const url = clean(raw.url, 4000);
  if (!url) fail(`请求 ${id} 缺少 url`);
  assertSafeUrlQuery(url, `请求 ${id} 的 url`);
  const assertions = Array.isArray(raw.assertions) ? raw.assertions.map(normalizeAssertion) : [];
  if (!assertions.length) fail(`请求 ${id} 至少需要 1 条确定性断言`);
  if (assertions.length > API_RUNNER_LIMITS.maxAssertionsPerRequest) {
    fail(`请求 ${id} 的断言最多 ${API_RUNNER_LIMITS.maxAssertionsPerRequest} 条`);
  }
  const body = raw.body === undefined ? undefined : raw.body;
  if (body !== undefined) {
    assertSafeSecretField(body, `请求 ${id} 的 body`);
    jsonSize(body, `请求 ${id} 的 body`, 512 * 1024);
  }
  const bodyType = clean(
    raw.bodyType ||
      raw.bodyMode ||
      (raw.graphql ? 'graphql' : typeof body === 'string' ? 'text' : 'json'),
    30,
  );
  if (!API_REQUEST_BODY_TYPES.includes(bodyType)) {
    fail(`请求 ${id} 的 bodyType 不支持：${bodyType}`);
  }
  if (bodyType === 'multipart' && !plainObject(body)) {
    fail(`请求 ${id} 的 multipart body 必须是字段对象`);
  }
  if (bodyType === 'graphql') {
    if (!plainObject(body) || typeof body.query !== 'string' || !body.query.trim()) {
      fail(`请求 ${id} 的 GraphQL body 必须包含 query`);
    }
  }
  const repeatRaw =
    typeof raw.repeat === 'number'
      ? { count: raw.repeat }
      : plainObject(raw.repeat)
        ? raw.repeat
        : {};
  const countRaw = repeatRaw.count === undefined ? 1 : Number(repeatRaw.count);
  if (
    !Number.isInteger(countRaw) ||
    countRaw < 1 ||
    countRaw > API_RUNNER_LIMITS.maxLoopIterations
  ) {
    fail(`请求 ${id} 的 repeat.count 必须在 1–${API_RUNNER_LIMITS.maxLoopIterations} 之间`);
  }
  const concurrency = Number(repeatRaw.concurrency ?? 1);
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > API_RUNNER_LIMITS.maxParallelism
  ) {
    fail(`请求 ${id} 的 repeat.concurrency 必须在 1–${API_RUNNER_LIMITS.maxParallelism} 之间`);
  }
  const forEach = clean(repeatRaw.forEach || raw.forEach, 80);
  if (forEach && !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(forEach)) {
    fail(`请求 ${id} 的 forEach 变量名不合法`);
  }
  const itemVariable = clean(repeatRaw.itemVariable || raw.itemVariable || 'item', 80);
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(itemVariable)) {
    fail(`请求 ${id} 的 itemVariable 不合法`);
  }
  const when = clean(raw.when, 1000);
  const scriptRaw = plainObject(raw.script) ? raw.script : {};
  const preRequestSource = String(scriptRaw.preRequest ?? raw.preRequestScript ?? '');
  const postResponseSource = String(scriptRaw.postResponse ?? raw.postResponseScript ?? '');
  if (
    preRequestSource.length > API_RUNNER_LIMITS.maxScriptLength ||
    postResponseSource.length > API_RUNNER_LIMITS.maxScriptLength
  ) {
    fail(`请求 ${id} 的脚本超过长度上限`);
  }
  const preRequestScript = preRequestSource.slice(0, API_RUNNER_LIMITS.maxScriptLength);
  const postResponseScript = postResponseSource.slice(0, API_RUNNER_LIMITS.maxScriptLength);
  for (const [label, script] of [
    ['preRequest', preRequestScript],
    ['postResponse', postResponseScript],
  ]) {
    if (script.length > API_RUNNER_LIMITS.maxScriptLength) {
      fail(`请求 ${id} 的 ${label} 脚本超过长度上限`);
    }
    if (/\b(?:require|process|globalThis|Function)\b/.test(script) || /import\s*\(/.test(script)) {
      fail(`请求 ${id} 的 ${label} 脚本包含不允许的宿主访问`);
    }
  }
  if (concurrency > 1 && (normalizeExtract(raw.extract).length || postResponseScript)) {
    fail(`并行请求 ${id} 不允许共享响应提取或 postResponse 脚本，避免并发变量写入`);
  }
  const timeoutMs = Number(raw.timeoutMs ?? defaults.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) {
    fail(`请求 ${id} 的 timeoutMs 必须在 100–60000 之间`);
  }
  const maxRedirects = Number(raw.maxRedirects ?? defaults.maxRedirects);
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 10) {
    fail(`请求 ${id} 的 maxRedirects 必须在 0–10 之间`);
  }
  return {
    id,
    name: clean(raw.name || id, 200),
    method,
    url,
    headers: normalizeHeaders(raw.headers),
    query: normalizeQuery(raw.query),
    ...(body === undefined ? {} : { body }),
    ...(body === undefined ? {} : { bodyType }),
    timeoutMs,
    followRedirects:
      raw.followRedirects === undefined ? defaults.followRedirects : raw.followRedirects !== false,
    maxRedirects,
    assertions,
    extract: normalizeExtract(raw.extract),
    repeat: { count: countRaw, concurrency, forEach, itemVariable },
    when,
    script: {
      ...(preRequestScript ? { preRequest: preRequestScript } : {}),
      ...(postResponseScript ? { postResponse: postResponseScript } : {}),
    },
  };
}

export function normalizeApiScenario(raw) {
  if (!plainObject(raw)) fail('API 场景必须是 JSON 对象');
  const baseURL = normalizeBaseURL(raw.baseURL);
  const defaultTimeoutMs = Number(raw.timeoutMs ?? 15_000);
  if (!Number.isFinite(defaultTimeoutMs) || defaultTimeoutMs < 100 || defaultTimeoutMs > 60_000) {
    fail('timeoutMs 必须在 100–60000 之间');
  }
  const defaultMaxRedirects = Number(raw.maxRedirects ?? 5);
  if (
    !Number.isInteger(defaultMaxRedirects) ||
    defaultMaxRedirects < 0 ||
    defaultMaxRedirects > API_RUNNER_LIMITS.maxRedirects
  ) {
    fail('maxRedirects 必须在 0–10 之间');
  }
  const maxElapsedMs = Number(raw.maxElapsedMs ?? 300_000);
  if (
    !Number.isFinite(maxElapsedMs) ||
    maxElapsedMs < 1000 ||
    maxElapsedMs > API_RUNNER_LIMITS.maxScenarioElapsedMs
  ) {
    fail('maxElapsedMs 必须在 1000–3600000 之间');
  }
  const rawAllowedOrigins = Array.isArray(raw.allowedOrigins) ? raw.allowedOrigins : [];
  if (rawAllowedOrigins.length > 20) fail('allowedOrigins 最多 20 个');
  const allowedOrigins = new Set(
    rawAllowedOrigins.map((item) => normalizeOrigin(item, 'allowedOrigins')),
  );
  if (baseURL) allowedOrigins.add(new URL(baseURL).origin);
  if (!Array.isArray(raw.requests) || !raw.requests.length) {
    fail('requests 必须是非空数组');
  }
  if (raw.requests.length > API_RUNNER_LIMITS.maxRequests) {
    fail(`requests 最多 ${API_RUNNER_LIMITS.maxRequests} 个`);
  }
  const defaults = {
    timeoutMs: defaultTimeoutMs,
    maxRedirects: defaultMaxRedirects,
    followRedirects: raw.followRedirects !== false,
  };
  const requests = raw.requests.map((request, index) => normalizeRequest(request, index, defaults));
  const ids = new Set();
  for (const request of requests) {
    if (ids.has(request.id)) fail(`请求 id 重复：${request.id}`);
    ids.add(request.id);
    if (!request.url.includes('{{') && /^https?:\/\//i.test(request.url)) {
      const origin = new URL(request.url).origin;
      if (!allowedOrigins.has(origin)) {
        fail(`请求 ${request.id} 的目标 origin 未列入 allowedOrigins：${origin}`);
      }
    }
    if (!baseURL && !/^https?:\/\//i.test(request.url)) {
      fail(`请求 ${request.id} 使用相对 URL 时必须提供 baseURL`);
    }
  }
  for (const assertion of requests.flatMap((request) => request.assertions)) {
    if (assertion.type === 'header' && !HEADER_NAME.test(assertion.header)) {
      fail(`header 断言名称不合法：${assertion.header}`);
    }
  }
  return {
    contractVersion: API_RUNNER_CONTRACT_VERSION,
    name: clean(raw.name || 'API 场景', 200),
    baseURL,
    allowedOrigins: [...allowedOrigins],
    variables: normalizeVariables(raw.variables),
    requests,
    timeoutMs: defaultTimeoutMs,
    followRedirects: defaults.followRedirects,
    maxRedirects: defaultMaxRedirects,
    maxElapsedMs,
    stopOnFailure: raw.stopOnFailure === true,
  };
}

export function apiRunnerContractSummary() {
  return {
    version: API_RUNNER_CONTRACT_VERSION,
    providerKind: API_RUNNER_PROVIDER_KIND,
    statuses: [...API_RUN_STATUSES],
    stepStatuses: [...API_STEP_STATUSES],
    methods: [...API_HTTP_METHODS],
    bodyTypes: [...API_REQUEST_BODY_TYPES],
    assertionTypes: [...API_ASSERTION_TYPES],
    assertionOperators: [...API_ASSERTION_OPERATORS],
    variableSyntax: ['{{name}}', '{{env:NAME}}'],
    flowFeatures: [
      'when',
      'repeat',
      'forEach',
      'parallelRepeat',
      'preRequestScript',
      'postResponseScript',
    ],
    limits: { ...API_RUNNER_LIMITS },
    security: {
      allowedOriginsRequired: true,
      credentialsInURL: false,
      redirectOriginsChecked: true,
      secretsPersisted: false,
      responseBodyTruncated: true,
    },
    sample: API_RUNNER_SAMPLE_SCENARIO,
  };
}

export function isApiEnvReferenceName(value) {
  return ENV_NAME.test(String(value || ''));
}
