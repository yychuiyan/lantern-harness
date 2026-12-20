import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  API_RUNNER_CONTRACT_VERSION,
  API_RUNNER_LIMITS,
  isApiEnvReferenceName,
  normalizeApiScenario,
  parseApiJsonPath,
  readApiJsonPath,
} from './contracts.mjs';

const SECRET_KEY =
  /(?:authorization|proxy-authorization|cookie|set-cookie|api[-_]?key|token|secret|password|passwd|private[-_]?key|credential|csrf|session)/i;
const SECRET_QUERY =
  /(?:token|key|secret|password|passwd|signature|sig|auth|credential|csrf|session)/i;
const ENV_PATTERN = /\{\{\s*env:([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const VAR_PATTERN = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function fail(message, statusCode = 400, code = 'API_SCENARIO_INVALID') {
  throw Object.assign(new Error(message), { statusCode, code });
}

function clean(value, max = 1000) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function parseDotEnv(root) {
  const out = {};
  try {
    const file = path.join(root, '.env');
    if (!fs.existsSync(file)) return out;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const text = line.trim();
      if (!text || text.startsWith('#')) continue;
      const index = text.indexOf('=');
      if (index <= 0) continue;
      const key = text.slice(0, index).trim();
      let value = text.slice(index + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (isApiEnvReferenceName(key)) out[key] = value;
    }
  } catch {
    // 读取失败时仅使用当前进程环境，不影响场景结构校验。
  }
  return out;
}

export function apiRuntimeEnvironment(root, overrides = {}) {
  return { ...parseDotEnv(root), ...process.env, ...(overrides || {}) };
}

function interpolateValue(value, context, stack = new Set()) {
  if (typeof value === 'string') return interpolateString(value, context, stack);
  if (Array.isArray(value)) return value.map((item) => interpolateValue(item, context, stack));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, interpolateValue(item, context, stack)]),
    );
  }
  return value;
}

function lookupVariable(name, context, stack) {
  if (stack.has(name) || stack.size > 20) fail(`变量循环引用：${name}`, 400, 'API_VARIABLE_CYCLE');
  const nextStack = new Set(stack);
  nextStack.add(name);
  if (Object.prototype.hasOwnProperty.call(context.variables, name)) {
    return interpolateValue(context.variables[name], context, nextStack);
  }
  fail(`缺少变量：${name}`, 400, 'API_VARIABLE_MISSING');
}

function envValue(name, context) {
  if (!isApiEnvReferenceName(name)) fail(`环境变量名不合法：${name}`);
  if (!Object.prototype.hasOwnProperty.call(context.environment, name)) {
    fail(`缺少环境变量：${name}`, 400, 'API_ENV_MISSING');
  }
  const value = String(context.environment[name] ?? '');
  if (value.length >= 3) context.secrets.add(value);
  return value;
}

function interpolateString(text, context, stack = new Set()) {
  let source = String(text);
  source = source.replace(ENV_PATTERN, (_match, name) => envValue(name, context));
  const whole = /^\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}$/.exec(source);
  if (whole && !whole[1].startsWith('env:')) {
    return lookupVariable(whole[1], context, stack);
  }
  return source.replace(VAR_PATTERN, (_match, name) => {
    const value = lookupVariable(name, context, stack);
    return typeof value === 'string' ? value : JSON.stringify(value);
  });
}

function resolveRequestUrl(request, context) {
  const interpolated = interpolateString(request.url, context);
  let url;
  try {
    url =
      /^https?:\/\//i.test(interpolated) || !context.scenario.baseURL
        ? new URL(interpolated)
        : new URL(interpolated, context.scenario.baseURL);
  } catch {
    fail(`请求 ${request.id} 的 URL 不合法`, 400, 'API_URL_INVALID');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    fail(`请求 ${request.id} 只支持 HTTP / HTTPS`, 400, 'API_URL_INVALID');
  }
  if (url.username || url.password) {
    fail(`请求 ${request.id} 的 URL 不能包含账号密码`, 400, 'API_URL_CREDENTIALS_FORBIDDEN');
  }
  for (const [key, rawValue] of Object.entries(request.query)) {
    const resolvedKey = interpolateString(key, context);
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const value of values) {
      const resolved = interpolateValue(value, context);
      url.searchParams.append(
        resolvedKey,
        typeof resolved === 'string' ? resolved : JSON.stringify(resolved),
      );
    }
  }
  url.hash = '';
  if (!context.scenario.allowedOrigins.includes(url.origin)) {
    fail(`请求 ${request.id} 的目标 origin 未授权：${url.origin}`, 403, 'API_ORIGIN_NOT_ALLOWED');
  }
  return url;
}

function resolveHeaders(request, context) {
  const out = {};
  for (const [name, rawValue] of Object.entries(request.headers)) {
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    out[name] = values.map((item) => String(interpolateValue(item, context))).join(', ');
  }
  return out;
}

function resolveRequestBody(request, context, headers) {
  if (request.body === undefined) return { body: undefined, kind: '' };
  const value = interpolateValue(request.body, context);
  if (value && typeof value === 'object') {
    if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
    return { body: JSON.stringify(value), kind: 'json' };
  }
  if (typeof value === 'string') {
    if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'text/plain; charset=utf-8';
    }
    return { body: value, kind: 'text' };
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return { body: String(value), kind: 'text' };
  }
  return { body: undefined, kind: '' };
}

async function readLimitedBody(response, maxBytes = API_RUNNER_LIMITS.maxResponseBytes) {
  if (!response.body || [204, 304].includes(response.status)) {
    return { text: '', bytes: 0, truncated: false };
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      const remaining = maxBytes - bytes;
      if (remaining <= 0) {
        truncated = true;
        await reader.cancel();
        break;
      }
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        bytes += remaining;
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(chunk);
      bytes += chunk.length;
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks).toString('utf8'), bytes, truncated };
}

function headerEntries(headers) {
  if (typeof headers?.entries === 'function') return headers.entries();
  if (headers && typeof headers === 'object') return Object.entries(headers);
  return [];
}

function headerValue(headers, name) {
  const target = String(name || '').toLowerCase();
  for (const [key, value] of headerEntries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

function responseValue(assertion, response, json) {
  if (assertion.type === 'status') return response.status;
  if (assertion.type === 'header') return headerValue(response.headers, assertion.header);
  if (assertion.type === 'json') return readApiJsonPath(json, assertion.jsonPath);
  if (assertion.type === 'text') return response.bodyText;
  if (assertion.type === 'responseTime') return response.latencyMs;
  return undefined;
}

function operatorPassed(operator, actual, expected) {
  if (operator === 'exists') return actual !== undefined;
  if (operator === 'not_exists') return actual === undefined;
  if (operator === 'truthy') return Boolean(actual);
  if (operator === 'falsy') return !actual;
  if (operator === 'equals') return isDeepStrictEqual(actual, expected);
  if (operator === 'not_equals') return !isDeepStrictEqual(actual, expected);
  if (operator === 'contains') {
    if (typeof actual === 'string') return actual.includes(String(expected));
    if (Array.isArray(actual)) return actual.some((item) => isDeepStrictEqual(item, expected));
    return false;
  }
  if (operator === 'not_contains') {
    if (typeof actual === 'string') return !actual.includes(String(expected));
    if (Array.isArray(actual)) return !actual.some((item) => isDeepStrictEqual(item, expected));
    return true;
  }
  if (operator === 'matches') return new RegExp(String(expected)).test(String(actual ?? ''));
  if (operator === 'in') return expected.some((item) => isDeepStrictEqual(actual, item));
  if (operator === 'length_equals') {
    const length =
      typeof actual === 'string' || Array.isArray(actual)
        ? actual.length
        : actual && typeof actual === 'object'
          ? Object.keys(actual).length
          : undefined;
    return length === Number(expected);
  }
  const left = Number(actual);
  const right = Number(expected);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  if (operator === 'greater_than') return left > right;
  if (operator === 'greater_than_or_equal') return left >= right;
  if (operator === 'less_than') return left < right;
  if (operator === 'less_than_or_equal') return left <= right;
  return false;
}

function evaluateAssertions(assertions, response, json, context) {
  return assertions.map((assertion, index) => {
    const expected =
      assertion.expected === undefined ? undefined : interpolateValue(assertion.expected, context);
    const actual = responseValue(assertion, response, json);
    const passed = operatorPassed(assertion.operator, actual, expected);
    const sensitive =
      (assertion.type === 'header' && SECRET_KEY.test(assertion.header)) ||
      (assertion.type === 'json' &&
        assertion.jsonPath.some((token) => typeof token === 'string' && SECRET_KEY.test(token)));
    const label =
      assertion.name ||
      (assertion.type === 'header'
        ? `响应头 ${assertion.header}`
        : assertion.type === 'json'
          ? `JSON ${assertion.path}`
          : assertion.type === 'status'
            ? 'HTTP 状态码'
            : assertion.type === 'responseTime'
              ? '响应耗时'
              : '响应正文');
    return {
      index: index + 1,
      name: label,
      type: assertion.type,
      ...(assertion.type === 'header' ? { header: assertion.header } : {}),
      ...(assertion.path ? { path: assertion.path } : {}),
      operator: assertion.operator,
      actual: sensitive ? '[redacted]' : actual,
      ...(expected === undefined ? {} : { expected: sensitive ? '[redacted]' : expected }),
      passed,
      message: passed ? '' : `${label} 不满足 ${assertion.operator}`,
    };
  });
}

function extractionValue(spec, response, json) {
  if (spec.source === 'status') return response.status;
  if (spec.source === 'text') return response.bodyText;
  if (spec.source === 'header') return headerValue(response.headers, spec.path);
  return readApiJsonPath(json, spec.tokens || parseApiJsonPath(spec.path));
}

function evaluateExtractions(specs, response, json) {
  return specs.map((spec) => {
    const value = extractionValue(spec, response, json);
    return {
      name: spec.name,
      source: spec.source,
      ...(spec.path ? { path: spec.path } : {}),
      ok: value !== undefined,
      value,
    };
  });
}

function replaceSecretStrings(value, secrets, key = '') {
  if (SECRET_KEY.test(key)) {
    if (value === undefined) return value;
    if (Array.isArray(value)) return value.map(() => '[redacted]');
    return '[redacted]';
  }
  if (typeof value === 'string') {
    let output = value;
    for (const secret of secrets) {
      if (secret && secret.length >= 3) output = output.split(secret).join('[redacted]');
    }
    return output;
  }
  if (Array.isArray(value)) return value.map((item) => replaceSecretStrings(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, item]) => [
        childKey,
        replaceSecretStrings(item, secrets, childKey),
      ]),
    );
  }
  return value;
}

export function redactUrl(value, secrets = new Set()) {
  try {
    const url = new URL(String(value || ''));
    for (const key of [...url.searchParams.keys()]) {
      if (SECRET_QUERY.test(key)) {
        url.searchParams.set(key, '[redacted]');
      }
    }
    let text = url.toString();
    for (const secret of secrets) {
      if (secret && secret.length >= 3) text = text.split(secret).join('[redacted]');
    }
    return text;
  } catch {
    return replaceSecretStrings(String(value || ''), secrets);
  }
}

function sanitizeHeaders(headers) {
  const out = {};
  for (const [key, value] of headerEntries(headers)) {
    out[key] = SECRET_KEY.test(key) ? '[redacted]' : value;
  }
  return out;
}

function redactBodyText(text, secrets) {
  const source = String(text || '');
  try {
    const parsed = JSON.parse(source);
    const redacted = replaceSecretStrings(parsed, secrets);
    return JSON.stringify(redacted).slice(0, API_RUNNER_LIMITS.maxEvidenceBodyChars);
  } catch {
    let output = source.replace(
      /((?:^|[?&;\s])(?:access_?token|refresh_?token|api[-_]?key|token|secret|password|passwd|signature)=)([^&#;\s]+)/gi,
      '$1[redacted]',
    );
    for (const secret of secrets) {
      if (secret && secret.length >= 3) output = output.split(secret).join('[redacted]');
    }
    return output.slice(0, API_RUNNER_LIMITS.maxEvidenceBodyChars);
  }
}

function safeStepEvidence(step, secrets) {
  const copy = { ...step };
  if (copy.response?.bodyText !== undefined) {
    copy.response = {
      ...copy.response,
      bodyText: redactBodyText(copy.response.bodyText, secrets),
    };
  }
  const result = replaceSecretStrings(copy, secrets);
  if (result.request?.url) result.request.url = redactUrl(result.request.url, secrets);
  if (result.redirects) {
    result.redirects = result.redirects.map((item) => ({
      ...item,
      from: redactUrl(item.from, secrets),
      to: redactUrl(item.to, secrets),
    }));
  }
  return result;
}

function parseResponseJson(text, contentType) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return undefined;
  if (!/json/i.test(contentType) && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function timeoutError() {
  return Object.assign(new Error('请求超时'), { code: 'API_REQUEST_TIMEOUT' });
}

function combineSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function performFetch(url, init, timeoutMs, parentSignal) {
  const signal = combineSignal(parentSignal, timeoutMs);
  try {
    return await fetch(url, { ...init, signal, redirect: 'manual' });
  } catch (error) {
    if (parentSignal?.aborted) throw parentSignal.reason || error;
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw timeoutError();
    throw Object.assign(
      new Error(`API 请求失败：${error instanceof Error ? error.message : error}`),
      {
        code: 'API_NETWORK_ERROR',
      },
    );
  }
}

function redirectTransition(status, method) {
  if (status === 303) return 'GET';
  if ((status === 301 || status === 302) && method === 'POST') return 'GET';
  return method;
}

function removeHeader(headers, name) {
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) delete headers[key];
  }
}

async function executeRequest(request, context) {
  const started = Date.now();
  let url = resolveRequestUrl(request, context);
  let headers = resolveHeaders(request, context);
  const resolvedBody = resolveRequestBody(request, context, headers);
  let method = request.method;
  let body = resolvedBody.body;
  const redirects = [];
  let response;
  let parsed;

  for (let count = 0; count <= request.maxRedirects; count += 1) {
    if (context.signal?.aborted) throw context.signal.reason;
    const remaining = context.deadline - Date.now();
    if (remaining <= 0)
      throw Object.assign(new Error('API 场景运行超过时间预算'), {
        code: 'API_SCENARIO_TIMEOUT',
      });
    const init = {
      method,
      headers,
      ...(body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body } : {}),
    };
    response = await performFetch(
      url,
      init,
      Math.min(request.timeoutMs, Math.max(1, remaining)),
      context.signal,
    );
    const location = response.headers.get('location');
    if (!request.followRedirects || !REDIRECT_STATUSES.has(response.status) || !location) break;
    if (count >= request.maxRedirects) {
      throw Object.assign(new Error(`请求 ${request.id} 重定向超过上限`), {
        code: 'API_REDIRECT_LIMIT',
      });
    }
    let nextUrl;
    try {
      nextUrl = new URL(location, url);
    } catch {
      throw Object.assign(new Error(`请求 ${request.id} 返回了非法重定向地址`), {
        code: 'API_REDIRECT_INVALID',
      });
    }
    if (!['http:', 'https:'].includes(nextUrl.protocol)) {
      throw Object.assign(new Error(`请求 ${request.id} 重定向到不支持的协议`), {
        code: 'API_ORIGIN_NOT_ALLOWED',
      });
    }
    if (!context.scenario.allowedOrigins.includes(nextUrl.origin)) {
      throw Object.assign(
        new Error(`请求 ${request.id} 重定向到未授权 origin：${nextUrl.origin}`),
        { code: 'API_ORIGIN_NOT_ALLOWED' },
      );
    }
    redirects.push({ status: response.status, from: url.toString(), to: nextUrl.toString() });
    const nextMethod = redirectTransition(response.status, method);
    if (nextUrl.origin !== url.origin) removeHeader(headers, 'authorization');
    if (nextMethod === 'GET' && method !== 'GET') body = undefined;
    method = nextMethod;
    url = nextUrl;
    if (response.body) await response.body.cancel().catch(() => {});
  }

  const latencyMs = Date.now() - started;
  const limited = await readLimitedBody(response, context.maxResponseBytes);
  const contentType = response.headers.get('content-type') || '';
  const json = parseResponseJson(limited.text, contentType);
  parsed = {
    status: response.status,
    statusText: response.statusText,
    headers: sanitizeHeaders(response.headers),
    contentType,
    bodyText: limited.text,
    bytes: limited.bytes,
    truncated: limited.truncated,
    latencyMs,
    json,
  };
  return {
    method: request.method,
    url: url.toString(),
    headers,
    body,
    bodyKind: resolvedBody.kind,
    redirects,
    response: parsed,
  };
}

export function createApiExecutionContext(input, options = {}) {
  const scenario = input?.contractVersion ? input : normalizeApiScenario(input);
  const root = options.root || process.cwd();
  const environment = apiRuntimeEnvironment(root, options.environment);
  return {
    scenario,
    environment,
    variables: { ...scenario.variables },
    secrets: new Set(),
    signal: options.signal,
    deadline: Number(options.deadline) || Date.now() + scenario.maxElapsedMs,
    maxResponseBytes:
      Number(options.maxResponseBytes) > 0
        ? Math.min(API_RUNNER_LIMITS.maxResponseBytes, Math.trunc(Number(options.maxResponseBytes)))
        : API_RUNNER_LIMITS.maxResponseBytes,
  };
}

export async function executePreparedRequest(request, context) {
  return executeRequest(request, context);
}

export async function executeApiScenario(input, options = {}) {
  const context = createApiExecutionContext(input, options);
  const scenario = context.scenario;
  const startedAt = Date.now();
  const steps = [];
  let blocked = false;

  for (const request of scenario.requests) {
    if (blocked) {
      const skipped = {
        id: request.id,
        name: request.name,
        method: request.method,
        url: request.url,
        status: 'pending',
        skipped: true,
      };
      steps.push(skipped);
      continue;
    }
    if (context.signal?.aborted) throw context.signal.reason;
    const stepStarted = Date.now();
    let step;
    try {
      const exchange = await executeRequest(request, context);
      const assertions = evaluateAssertions(
        request.assertions,
        exchange.response,
        exchange.response.json,
        context,
      );
      const extractions = evaluateExtractions(
        request.extract,
        exchange.response,
        exchange.response.json,
      );
      for (const item of extractions) {
        if (!item.ok) continue;
        context.variables[item.name] = item.value;
        if (
          SECRET_KEY.test(item.name) &&
          typeof item.value === 'string' &&
          item.value.length >= 3
        ) {
          context.secrets.add(item.value);
        }
      }
      const extractionFailures = extractions.filter((item) => !item.ok);
      const passed = assertions.every((item) => item.passed) && !extractionFailures.length;
      step = {
        id: request.id,
        name: request.name,
        method: request.method,
        url: exchange.url,
        status: passed ? 'passed' : 'failed',
        httpStatus: exchange.response.status,
        latencyMs: Date.now() - stepStarted,
        request: {
          method: request.method,
          url: exchange.url,
          headers: exchange.headers,
          ...(exchange.body !== undefined
            ? { body: exchange.body, bodyKind: exchange.bodyKind }
            : {}),
        },
        response: {
          status: exchange.response.status,
          statusText: exchange.response.statusText,
          headers: exchange.response.headers,
          contentType: exchange.response.contentType,
          bodyText: exchange.response.bodyText,
          bytes: exchange.response.bytes,
          truncated: exchange.response.truncated,
          latencyMs: exchange.response.latencyMs,
        },
        redirects: exchange.redirects,
        assertions,
        extractions: extractions.map((item) => ({
          name: item.name,
          source: item.source,
          ...(item.path ? { path: item.path } : {}),
          ok: item.ok,
        })),
        error: extractionFailures.length
          ? `响应提取失败：${extractionFailures.map((item) => item.name).join('、')}`
          : '',
      };
      if (!passed && scenario.stopOnFailure) blocked = true;
    } catch (error) {
      if (context.signal?.aborted) throw context.signal.reason || error;
      const policy = error?.code === 'API_ORIGIN_NOT_ALLOWED';
      step = {
        id: request.id,
        name: request.name,
        method: request.method,
        url: request.url,
        status: policy ? 'blocked' : 'failed',
        latencyMs: Date.now() - stepStarted,
        assertions: [],
        extractions: [],
        error: error instanceof Error ? error.message : String(error),
        errorCode: error?.code || 'API_REQUEST_FAILED',
      };
      blocked = true;
    }
    step = safeStepEvidence(step, context.secrets);
    steps.push(step);
    await options.onStep?.(step, steps.length);
  }

  const summary = {
    total: scenario.requests.length,
    passed: steps.filter((step) => step.status === 'passed').length,
    failed: steps.filter((step) => step.status === 'failed').length,
    blocked: steps.filter((step) => step.status === 'blocked').length,
    skipped: steps.filter((step) => step.skipped).length,
  };
  return {
    contractVersion: API_RUNNER_CONTRACT_VERSION,
    status: summary.blocked ? 'blocked' : summary.failed ? 'failed' : 'passed',
    summary,
    steps,
    durationMs: Date.now() - startedAt,
    finishedAt: new Date().toISOString(),
  };
}
