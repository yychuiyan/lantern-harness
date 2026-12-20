import fs from 'node:fs/promises';
import path from 'node:path';

import {
  createProviderDescriptor,
  publicProviderDescriptor,
  resolveProviderCredentials,
} from './contracts.mjs';
import { createOracleEvidenceStore } from './evidence.mjs';
import { redactOracleText, redactOracleUrl, redactOracleValue } from './redaction.mjs';
import { evaluateOracle } from './verdict.mjs';

export const ORACLE_SERVICE_VERSION = 1;

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_ROWS = 200;
const MAX_ROWS = 2000;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,80}$/;

function numberInRange(value, fallback, min, max) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.floor(number))) : fallback;
}

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function sanitizeErrorMessage(error, secrets = []) {
  const message = String(error?.message || error || '未知错误');
  return redactOracleText(
    message.replace(/https?:\/\/[^\s"'<>]+/g, (url) => redactOracleUrl(url)),
    secrets,
  ).slice(0, 1000);
}

function validateAuth(provider) {
  const auth = provider.connection.auth;
  if (!auth) return;
  if (!auth.type || !['bearer', 'header', 'basic'].includes(auth.type)) {
    throw new Error(`Provider ${provider.id} 的认证类型不合法`);
  }
  const bindings = [];
  if (auth.type === 'basic') {
    bindings.push(auth.usernameBinding, auth.passwordBinding);
  } else {
    bindings.push(auth.binding);
  }
  for (const binding of bindings) {
    if (!binding || typeof binding !== 'string' || !provider.credentials[binding]) {
      throw new Error(`Provider ${provider.id} 的认证引用不存在`);
    }
  }
  if (auth.type === 'header') {
    if (typeof auth.header !== 'string' || !HEADER_NAME.test(auth.header)) {
      throw new Error(`Provider ${provider.id} 的认证请求头不合法`);
    }
  }
}

function safeWritePath(value, label) {
  const text = String(value || '').trim();
  if (
    !text ||
    text.length > 500 ||
    /[\u0000-\u001f\u007f]/.test(text) ||
    !text.startsWith('/') ||
    text.startsWith('//') ||
    text.includes('\\') ||
    text.includes('?') ||
    text.includes('#') ||
    text.split('/').some((segment) => segment === '..')
  ) {
    throw new Error(`${label} 必须是 Provider 内不含查询串的绝对路径`);
  }
  return text;
}

function safeRelativeFile(value) {
  const text = String(value || '')
    .trim()
    .replaceAll('\\', '/');
  if (
    !text ||
    text.length > 500 ||
    /[\u0000-\u001f\u007f]/.test(text) ||
    text.startsWith('/') ||
    /^[A-Za-z]:/.test(text) ||
    text.split('/').some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw new Error('allowWriteFiles 只能包含 Provider 根目录内的相对文件路径');
  }
  return text;
}

function validateHttpWriteRequests(provider) {
  if (!provider.capabilities.write || !provider.policy.allowWrite) return;
  const requests = Array.isArray(provider.connection.allowWriteRequests)
    ? provider.connection.allowWriteRequests
    : [];
  if (!requests.length || requests.length > 20) {
    throw new Error('可写 HTTP Provider 必须配置 1-20 个 allowWriteRequests');
  }
  const keys = new Set();
  provider.connection.allowWriteRequests = requests.map((raw, index) => {
    const method = String(raw?.method || '')
      .trim()
      .toUpperCase();
    if (!['POST', 'PUT', 'PATCH'].includes(method)) {
      throw new Error(`allowWriteRequests[${index}].method 只允许 POST、PUT 或 PATCH`);
    }
    const requestPath = safeWritePath(raw?.path, `allowWriteRequests[${index}].path`);
    const key = `${method} ${requestPath}`;
    if (keys.has(key)) throw new Error(`allowWriteRequests 重复：${key}`);
    keys.add(key);
    const cleanupMethod = String(raw?.cleanupMethod || '')
      .trim()
      .toUpperCase();
    const cleanupPath = safeWritePath(raw?.cleanupPath, `allowWriteRequests[${index}].cleanupPath`);
    if (!['DELETE', 'POST'].includes(cleanupMethod)) {
      throw new Error(`allowWriteRequests[${index}].cleanupMethod 只允许 DELETE 或 POST`);
    }
    if (!cleanupPath.includes('{resourceId}')) {
      throw new Error(`allowWriteRequests[${index}].cleanupPath 必须包含 {resourceId}`);
    }
    return {
      method,
      path: requestPath,
      cleanupMethod,
      cleanupPath,
      resourceIdPath: String(raw?.resourceIdPath || 'body.id').slice(0, 200),
    };
  });
}

function validateFileWritePaths(provider) {
  if (!provider.capabilities.write || !provider.policy.allowWrite) return;
  const paths = Array.isArray(provider.connection.allowWriteFiles)
    ? provider.connection.allowWriteFiles
    : [];
  if (!paths.length || paths.length > 20) {
    throw new Error('可写文件 Provider 必须配置 1-20 个 allowWriteFiles');
  }
  const normalized = paths.map(safeRelativeFile);
  if (new Set(normalized).size !== normalized.length) {
    throw new Error('allowWriteFiles 中存在重复路径');
  }
  provider.connection.allowWriteFiles = normalized;
}

function validateProviderConnection(provider) {
  if (provider.kind === 'http') {
    const baseUrl = new URL(provider.connection.baseUrl);
    if (!['http:', 'https:'].includes(baseUrl.protocol)) {
      throw new Error('HTTP Provider 必须使用 HTTP(S)');
    }
    if (baseUrl.username || baseUrl.password) throw new Error('HTTP Provider 不能内嵌凭证');
    const origins = Array.isArray(provider.connection.allowedOrigins)
      ? provider.connection.allowedOrigins.map((item) => new URL(item).origin)
      : [];
    provider.connection.allowedOrigins = [...new Set([baseUrl.origin, ...origins])];
    validateAuth(provider);
    validateHttpWriteRequests(provider);
  }
  if (provider.kind === 'file') {
    if (!path.isAbsolute(provider.connection.root || '')) {
      throw new Error('文件 Provider 必须配置绝对根目录');
    }
    validateFileWritePaths(provider);
  }
  if (provider.kind === 'database') {
    if ((provider.connection.driver || 'sqlite') !== 'sqlite') {
      throw new Error('当前数据库 Provider 只支持 sqlite');
    }
    if (!path.isAbsolute(provider.connection.path || '')) {
      throw new Error('SQLite Provider 必须配置绝对路径');
    }
    if (provider.capabilities.write) {
      if (!provider.policy.allowWrite) {
        throw new Error('可写 SQLite Provider 必须显式允许 policy.allowWrite=true');
      }
      if (provider.policy.environment === 'staging' && provider.policy.approval === 'none') {
        throw new Error('staging 可写 SQLite Provider 必须配置明确的审批策略');
      }
      if (provider.connection.readOnly === true) {
        throw new Error('可写 SQLite Provider 的 readOnly 不能为 true');
      }
      const tables = Array.isArray(provider.connection.allowWriteTables)
        ? provider.connection.allowWriteTables
        : [];
      if (!tables.length || tables.length > 20) {
        throw new Error('可写 SQLite Provider 必须配置 1-20 个 allowWriteTables');
      }
      for (const table of tables) {
        if (
          typeof table !== 'string' ||
          !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(table) ||
          /^sqlite_/i.test(table)
        ) {
          throw new Error('allowWriteTables 中的表名不合法');
        }
      }
      if (new Set(tables).size !== tables.length) {
        throw new Error('allowWriteTables 中存在重复表名');
      }
    } else if (provider.connection.readOnly !== true) {
      throw new Error('只读 SQLite Provider 必须配置 readOnly=true');
    }
  }
  if (provider.kind === 'environment') {
    const keys = Array.isArray(provider.connection.allowKeys) ? provider.connection.allowKeys : [];
    if (!keys.length || keys.some((key) => !/^[A-Z][A-Z0-9_]{1,79}$/.test(key))) {
      throw new Error('环境 Provider 必须显式配置 allowKeys');
    }
    if (
      keys.some((key) =>
        /(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY|PRIVATE_KEY|CREDENTIAL|COOKIE)/i.test(key),
      )
    ) {
      throw new Error('环境 Provider 不允许读取看起来是凭证的变量');
    }
  }
}

export function validateOracleProviderConnection(provider) {
  validateProviderConnection(provider);
  return provider;
}

function publicEvidence(fact) {
  return {
    evidenceRef: fact.evidenceRef,
    source: fact.source,
    providerId: fact.providerId,
    operation: fact.operation,
    label: fact.label,
    status: fact.status,
    simulated: fact.simulated,
    capturedAt: fact.capturedAt,
    digest: fact.digest,
  };
}

function normalizeQuery(query) {
  const params = new URLSearchParams();
  for (const [key, raw] of Object.entries(query || {})) {
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(key)) throw new Error('查询参数名不合法');
    const values = Array.isArray(raw) ? raw : [raw];
    for (const value of values) {
      if (!['string', 'number', 'boolean'].includes(typeof value))
        throw new Error('查询参数值不合法');
      params.append(key, String(value).slice(0, 2000));
    }
  }
  return params;
}

function sqlRowsValue(value) {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (Array.isArray(value)) return value.map(sqlRowsValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sqlRowsValue(item)]));
}

/**
 * 只允许只读单语句；数据库还会以 readOnly 模式打开，SQL 文本检查是第二道防线。
 */
export function assertReadOnlySql(sql) {
  const text = String(sql || '').trim();
  if (!text || text.length > 20_000) throw new Error('SQL 不合法');
  const withoutTrailing = text.replace(/;\s*$/, '');
  if (withoutTrailing.includes(';')) throw new Error('只允许执行单条 SQL');
  const normalized = withoutTrailing
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim();
  if (!/^(?:SELECT|WITH|EXPLAIN(?:\s+QUERY\s+PLAN)?)\b/i.test(normalized)) {
    throw new Error('数据库 Oracle 只允许只读查询');
  }
  if (
    /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|PRAGMA|VACUUM|BEGIN|COMMIT|ROLLBACK|REINDEX)\b/i.test(
      normalized,
    )
  ) {
    throw new Error('数据库 Oracle 查询包含写操作');
  }
  return withoutTrailing;
}

async function readResponseBody(response, maxBytes) {
  if (!response.body) return Buffer.alloc(0);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxBytes) throw new Error(`HTTP 响应超过 ${maxBytes} 字节`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export function createOracleService(options = {}) {
  const evidence = options.evidence || createOracleEvidenceStore();
  const providers = new Map();
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const credentialResolver = options.credentialResolver;
  const environment = options.env || process.env;
  let sqliteModulePromise = options.sqliteModule || null;

  function registerProvider(input) {
    const provider = createProviderDescriptor(input);
    if (providers.has(provider.id)) throw new Error(`Provider ID 重复：${provider.id}`);
    validateOracleProviderConnection(provider);
    providers.set(provider.id, provider);
    return publicProviderDescriptor(provider);
  }

  function requireProvider(providerId) {
    const provider = providers.get(String(providerId || ''));
    if (!provider) throw new Error('找不到 Provider');
    if (!provider.capabilities.read) throw new Error('Provider 未声明 read 能力');
    return provider;
  }

  function record(input) {
    const fact = evidence.record(input, now());
    return publicEvidence(fact);
  }

  function recordFailure(provider, operation, label, status, error, simulated = false) {
    const source =
      provider.kind === 'http'
        ? 'api'
        : provider.kind === 'database'
          ? 'database'
          : provider.kind === 'file'
            ? 'file'
            : 'custom';
    return record({
      source,
      providerId: provider.id,
      operation,
      label,
      status,
      simulated,
      observed: { error: { message: sanitizeErrorMessage(error) } },
    });
  }

  async function authHeaders(provider) {
    const auth = provider.connection.auth;
    if (!auth) return { headers: {}, secrets: [] };
    const credentials = await resolveProviderCredentials(provider, credentialResolver);
    const secrets = Object.values(credentials).map((value) => String(value));
    if (auth.type === 'bearer') {
      return { headers: { Authorization: `Bearer ${credentials[auth.binding]}` }, secrets };
    }
    if (auth.type === 'header') {
      return { headers: { [auth.header]: String(credentials[auth.binding]) }, secrets };
    }
    const user = String(credentials[auth.usernameBinding]);
    const password = String(credentials[auth.passwordBinding]);
    return {
      headers: {
        Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
      },
      secrets,
    };
  }

  async function readHttp(provider, input) {
    const operation = 'http.read';
    const label = String(input.label || '').slice(0, 200);
    const method = String(input.method || 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      throw new Error('只读 HTTP Provider 只允许 GET、HEAD 或 OPTIONS');
    }
    const baseUrl = provider.connection.baseUrl;
    const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    let url;
    try {
      url = new URL(input.path ?? input.url, base);
    } catch (error) {
      throw new Error(`HTTP 请求地址不合法：${sanitizeErrorMessage(error)}`);
    }
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('HTTP 请求协议不合法');
    if (!provider.connection.allowedOrigins.includes(url.origin)) {
      throw new Error('HTTP 请求目标不在 Provider 允许的源中');
    }
    url.hash = '';
    const query = normalizeQuery(input.query);
    for (const [key, value] of query) url.searchParams.append(key, value);
    if (url.toString().length > 4000) throw new Error('HTTP 请求地址过长');

    let auth = { headers: {}, secrets: [] };
    let controller;
    try {
      auth = await authHeaders(provider);
      controller = new AbortController();
      const timeoutMs = numberInRange(
        input.timeoutMs,
        provider.connection.timeoutMs || DEFAULT_TIMEOUT_MS,
        1,
        MAX_TIMEOUT_MS,
      );
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        if (typeof fetchImpl !== 'function') throw new Error('当前运行环境没有 fetch');
        const response = await fetchImpl(url, {
          method,
          headers: auth.headers,
          redirect: 'manual',
          signal: controller.signal,
        });
        const maxBytes = numberInRange(
          input.maxBytes,
          provider.connection.maxBytes || DEFAULT_MAX_BYTES,
          256,
          MAX_BYTES,
        );
        const buffer = await readResponseBody(response, maxBytes);
        const rawHeaders = Object.fromEntries(response.headers.entries());
        const headers = redactOracleValue(rawHeaders);
        const contentType = String(response.headers.get('content-type') || '').toLowerCase();
        let body;
        if (!buffer.length) body = null;
        else if (contentType.includes('json')) body = JSON.parse(buffer.toString('utf8'));
        else body = buffer.toString('utf8');
        return record({
          source: 'api',
          providerId: provider.id,
          operation,
          label,
          observed: {
            request: { method, url: redactOracleUrl(url) },
            status: response.status,
            headers,
            body: redactOracleValue(body),
          },
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      const timeout = error?.name === 'AbortError' || controller?.signal?.aborted === true;
      return recordFailure(
        provider,
        operation,
        label,
        timeout ? 'timeout' : 'error',
        new Error(sanitizeErrorMessage(error, auth.secrets)),
      );
    }
  }

  async function loadSqlite() {
    if (!sqliteModulePromise) sqliteModulePromise = import('node:sqlite');
    return sqliteModulePromise;
  }

  async function readDatabase(provider, input) {
    const operation = 'database.query';
    const label = String(input.label || '').slice(0, 200);
    const sql = assertReadOnlySql(input.sql);
    const params = Array.isArray(input.params) ? input.params : [];
    if (
      params.length > 100 ||
      params.some(
        (value) => value !== null && !['string', 'number', 'boolean'].includes(typeof value),
      )
    ) {
      throw new Error('SQL 参数不合法');
    }
    try {
      const sqlite = await loadSqlite();
      if (!sqlite.DatabaseSync) throw new Error('当前运行环境不支持 node:sqlite');
      const db = new sqlite.DatabaseSync(provider.connection.path, { readOnly: true });
      try {
        const statement = db.prepare(sql);
        const maxRows = numberInRange(
          input.maxRows,
          provider.connection.maxRows || DEFAULT_MAX_ROWS,
          1,
          MAX_ROWS,
        );
        const rows = [];
        let truncated = false;
        for (const row of statement.iterate(...params)) {
          if (rows.length >= maxRows) {
            truncated = true;
            break;
          }
          rows.push(sqlRowsValue(row));
        }
        return record({
          source: 'database',
          providerId: provider.id,
          operation,
          label,
          observed: {
            driver: 'sqlite',
            rows: redactOracleValue(rows),
            rowCount: rows.length,
            truncated,
          },
        });
      } finally {
        db.close();
      }
    } catch (error) {
      return recordFailure(
        provider,
        operation,
        label,
        /ENOENT|unable to open database/i.test(String(error?.message)) ? 'missing' : 'error',
        error,
      );
    }
  }

  async function readFile(provider, input) {
    const operation = 'file.read';
    const label = String(input.label || '').slice(0, 200);
    const requested = String(input.filePath || '').trim();
    if (!requested || requested.length > 1000 || /[\u0000-\u001f\u007f]/.test(requested)) {
      throw new Error('文件路径不合法');
    }
    const root = await fs.realpath(provider.connection.root);
    const candidate = path.resolve(root, requested);
    if (!isWithin(root, candidate)) throw new Error('文件路径超出 Provider 允许的根目录');
    try {
      const actual = await fs.realpath(candidate);
      if (!isWithin(root, actual)) throw new Error('符号链接指向 Provider 根目录之外');
      const stat = await fs.stat(actual);
      if (!stat.isFile()) throw new Error('目标不是普通文件');
      const maxBytes = numberInRange(
        input.maxBytes,
        provider.connection.maxBytes || DEFAULT_MAX_BYTES,
        256,
        MAX_BYTES,
      );
      if (stat.size > maxBytes) throw new Error(`文件超过 ${maxBytes} 字节`);
      const buffer = await fs.readFile(actual);
      const format =
        provider.connection.format ||
        (path.extname(actual).toLowerCase() === '.json' ? 'json' : 'text');
      let content;
      if (format === 'json') content = JSON.parse(buffer.toString('utf8'));
      else if (format === 'base64') content = buffer.toString('base64');
      else content = buffer.toString('utf8');
      return record({
        source: 'file',
        providerId: provider.id,
        operation,
        label,
        observed: {
          path: path.relative(root, actual).split(path.sep).join('/'),
          format,
          content: redactOracleValue(content),
        },
      });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return recordFailure(provider, operation, label, 'missing', error);
      }
      if (/根目录之外/.test(String(error?.message))) throw error;
      return recordFailure(provider, operation, label, 'error', error);
    }
  }

  function readEnvironment(provider, input) {
    const operation = 'environment.read';
    const label = String(input.label || '').slice(0, 200);
    const requested = Array.isArray(input.keys)
      ? input.keys.map((key) => String(key))
      : provider.connection.allowKeys;
    for (const key of requested) {
      if (!provider.connection.allowKeys.includes(key)) {
        throw new Error(`环境变量 ${key} 未列入 Provider allowKeys`);
      }
    }
    const values = Object.fromEntries(requested.map((key) => [key, environment[key] ?? null]));
    return record({
      source: 'custom',
      providerId: provider.id,
      operation,
      label,
      observed: { values: redactOracleValue(values) },
    });
  }

  async function read(input = {}) {
    const provider = requireProvider(input.providerId);
    if (provider.kind === 'http') return readHttp(provider, input);
    if (provider.kind === 'database') return readDatabase(provider, input);
    if (provider.kind === 'file') return readFile(provider, input);
    if (provider.kind === 'environment') return readEnvironment(provider, input);
    throw new Error('该 Provider 类型需要由应用注册专用读取器');
  }

  function evaluate(input = {}) {
    return evaluateOracle({ ...input, evidence });
  }

  return {
    version: ORACLE_SERVICE_VERSION,
    registerProvider,
    listProviders: () => [...providers.values()].map(publicProviderDescriptor),
    read,
    record,
    getEvidence: (evidenceRef) => {
      const fact = evidence.get(evidenceRef);
      return fact ? { ...publicEvidence(fact), observed: redactOracleValue(fact.observed) } : null;
    },
    listEvidence: (filters) => evidence.listPublic(filters),
    listEvidencePage: (filters) =>
      typeof evidence.listPage === 'function'
        ? evidence.listPage(filters)
        : {
            items: evidence.listPublic(filters),
            total: evidence.listPublic(filters).length,
            limit: Math.max(1, Math.min(200, Number(filters?.limit) || 50)),
            offset: Math.max(0, Number(filters?.offset) || 0),
            nextOffset: null,
            revision: '',
          },
    evidenceRevision: () => (typeof evidence.revision === 'function' ? evidence.revision() : ''),
    evaluate,
  };
}
