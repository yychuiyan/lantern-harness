import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { spaceLocalFile } from '../session/space-layout.mjs';
import {
  appendOracleAudit,
  consumeApproval,
  createApprovalRequest,
  evaluateWritePolicy,
} from './approval-service.mjs';
import { requireOracleId, resolveProviderCredentials } from './contracts.mjs';
import { resolveOracleCredential } from './credential-resolver.mjs';
import {
  cleanupFixtureLedger,
  cleanupLedgerSummary,
  createFixtureLedger,
  createFixtureNamespace,
  registerFixtureResource,
  restoreFixtureLedger,
} from './fixtures.mjs';

export const FIXTURE_SERVICE_VERSION = 1;
export const FIXTURE_PLAN_TTL_MS = 10 * 60 * 1000;
const MAX_FIXTURE_PLAN_TTL_MS = 60 * 60 * 1000;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SENSITIVE_COLUMN =
  /(?:password|passwd|pwd|token|api[-_]?key|secret|authorization|cookie|credential|private[-_]?key)/i;
const RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,199}$/;
const APPLIED_FIXTURE_STATUSES = new Set(['inserted', 'sent', 'written']);
const locks = new Map();

const nowIso = (now) => (now instanceof Date ? now : new Date(now)).toISOString();

function errorWithStatus(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function sha256(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function fixturePaths(root) {
  const base = spaceLocalFile(path.resolve(root), 'oracle', 'fixtures');
  return {
    base,
    plans: path.join(base, 'plans'),
    ledgers: path.join(base, 'ledgers'),
  };
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
  }
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function withLock(root, task) {
  const key = path.resolve(root);
  const previous = locks.get(key) || Promise.resolve();
  const current = previous.then(task, task);
  locks.set(key, current);
  try {
    return await current;
  } finally {
    if (locks.get(key) === current) locks.delete(key);
  }
}

function identifier(value, label) {
  const text = String(value ?? '');
  if (!IDENTIFIER.test(text) || /^sqlite_/i.test(text)) {
    throw errorWithStatus(`${label} 不合法`);
  }
  return text;
}

function quoteIdentifier(value) {
  return `"${identifier(value, '标识符').replaceAll('"', '""')}"`;
}

function scalar(value, label) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw errorWithStatus(`${label} 不能是非有限数值`);
    return value;
  }
  if (typeof value === 'string') {
    if (value.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
      throw errorWithStatus(`${label} 不合法`);
    }
    return value;
  }
  throw errorWithStatus(`${label} 只允许字符串、数字、布尔值或 null`);
}

function normalizeValues(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw errorWithStatus('fixture values 必须是对象');
  }
  const entries = Object.entries(input);
  if (!entries.length || entries.length > 100) {
    throw errorWithStatus('fixture values 必须包含 1-100 个字段');
  }
  const values = {};
  for (const [rawName, rawValue] of entries) {
    const name = identifier(rawName, '列名');
    if (SENSITIVE_COLUMN.test(name)) {
      throw errorWithStatus(`fixture 不允许保存敏感列 ${name}`);
    }
    values[name] = scalar(rawValue, `字段 ${name}`);
  }
  return values;
}

function normalizeFixtureJson(value, label, depth = 0) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw errorWithStatus(`${label} 不能包含非有限数值`);
    return value;
  }
  if (typeof value === 'string') {
    if (value.length > 200_000) throw errorWithStatus(`${label} 文本过长`);
    return value;
  }
  if (value === undefined) return null;
  if (depth > 12) throw errorWithStatus(`${label} 嵌套层级过深`);
  if (Array.isArray(value)) {
    if (value.length > 1000) throw errorWithStatus(`${label} 数组过长`);
    return value.map((item) => normalizeFixtureJson(item, label, depth + 1));
  }
  if (!value || typeof value !== 'object') throw errorWithStatus(`${label} 只允许 JSON 数据`);
  const entries = Object.entries(value);
  if (entries.length > 200) throw errorWithStatus(`${label} 字段过多`);
  const result = {};
  for (const [key, item] of entries) {
    if (
      key === '__proto__' ||
      key === 'constructor' ||
      key === 'prototype' ||
      SENSITIVE_COLUMN.test(key)
    ) {
      throw errorWithStatus(`${label} 不允许敏感字段 ${key}`);
    }
    result[key] = normalizeFixtureJson(item, `${label}.${key}`, depth + 1);
  }
  return result;
}

function normalizeHttpQuery(input) {
  if (input === undefined || input === null) return {};
  const value = normalizeFixtureJson(input, 'HTTP fixture query');
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw errorWithStatus('HTTP fixture query 必须是对象');
  }
  if (Object.keys(value).length > 50) throw errorWithStatus('HTTP fixture query 字段过多');
  for (const [key, item] of Object.entries(value)) {
    if (
      !/^[A-Za-z0-9_.-]{1,80}$/.test(key) ||
      !['string', 'number', 'boolean'].includes(typeof item)
    ) {
      throw errorWithStatus(`HTTP fixture query.${key} 不合法`);
    }
  }
  return value;
}

function normalizeResourceId(value, label = '资源 ID') {
  const id = String(value ?? '').trim();
  if (!RESOURCE_ID.test(id)) throw errorWithStatus(`${label} 不合法`);
  return id;
}

function concreteWritePath(template, resourceId) {
  return String(template || '').replaceAll('{resourceId}', encodeURIComponent(resourceId));
}

function normalizeHttpOperation(provider, item, index, id) {
  const method = String(item?.method || '')
    .trim()
    .toUpperCase();
  if (!['POST', 'PUT', 'PATCH'].includes(method)) {
    throw errorWithStatus('HTTP fixture method 只允许 POST、PUT 或 PATCH');
  }
  const template = String(item?.path || '').trim();
  const route = (provider.connection?.allowWriteRequests || []).find(
    (candidate) => candidate.method === method && candidate.path === template,
  );
  if (!route)
    throw errorWithStatus(`HTTP fixture 请求 ${method} ${template} 未在 allowWriteRequests 中授权`);
  const resourceId = normalizeResourceId(item?.resourceId);
  const path = concreteWritePath(route.path, resourceId);
  const query = normalizeHttpQuery(item?.query);
  const body =
    item?.body === undefined
      ? null
      : normalizeFixtureJson(item.body, `HTTP fixture ${method} body`);
  const bodyBytes = Buffer.byteLength(JSON.stringify(body ?? null));
  if (bodyBytes > 256 * 1024) throw errorWithStatus('HTTP fixture body 超过 256KB');
  return {
    id,
    kind: 'http.request',
    method,
    routePath: route.path,
    path,
    query,
    body,
    resourceId,
    resourceType: 'http_resource',
    key: { resourceId },
    cleanup: {
      action: 'http',
      providerId: provider.id,
      target: {
        method: route.cleanupMethod,
        path: concreteWritePath(route.cleanupPath, resourceId),
        resourceId,
      },
    },
  };
}

function normalizeFileOperation(provider, item, index, id) {
  const requested = String(item?.path || item?.filePath || '')
    .trim()
    .replaceAll('\\', '/');
  if (!provider.connection?.allowWriteFiles?.includes(requested)) {
    throw errorWithStatus(`文件 ${requested} 不在 Provider allowWriteFiles 中`, 403);
  }
  const format =
    provider.connection?.format || (typeof item?.content === 'string' ? 'text' : 'json');
  const contentType =
    format === 'json' ? 'json' : typeof item?.content === 'string' ? 'text' : 'json';
  const content =
    contentType === 'json'
      ? normalizeFixtureJson(item?.content, 'file fixture content')
      : normalizeFixtureJson(String(item?.content ?? ''), 'file fixture content');
  const bytes = Buffer.byteLength(
    contentType === 'json' ? `${JSON.stringify(content, null, 2)}\n` : String(content),
  );
  if (bytes > 1024 * 1024) throw errorWithStatus('文件 fixture 内容超过 1MB');
  return {
    id,
    kind: 'file.write',
    path: requested,
    format: contentType,
    content,
    bytes,
    resourceType: 'file',
    resourceId: requested,
    key: { path: requested },
    cleanup: {
      action: 'file',
      providerId: provider.id,
      target: { path: requested },
    },
  };
}

function normalizeOperations(items, provider) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) {
    throw errorWithStatus('operations 必须包含 1-50 个操作');
  }
  const ids = new Set();
  return items.map((item, index) => {
    const id = requireOracleId(item?.id || `op_${index + 1}`, '操作 ID');
    if (ids.has(id)) throw errorWithStatus(`操作 ID 重复：${id}`);
    ids.add(id);
    if (provider.kind === 'http') return normalizeHttpOperation(provider, item, index, id);
    if (provider.kind === 'file') return normalizeFileOperation(provider, item, index, id);
    if (provider.kind !== 'database') {
      throw errorWithStatus('fixture 写入只支持 SQLite、HTTP 或文件 Provider');
    }
    return {
      id,
      kind: 'sqlite.insert',
      table: identifier(item?.table, '表名'),
      values: normalizeValues(item?.values),
    };
  });
}

function safeFileTarget(provider, relative, createParents = false) {
  let root;
  try {
    root = fs.realpathSync(provider.connection.root);
  } catch {
    throw errorWithStatus('文件 Provider 根目录不存在', 404);
  }
  const target = path.resolve(root, relative);
  if (target === root || !target.startsWith(`${root}${path.sep}`)) {
    throw errorWithStatus('文件 fixture 路径超出 Provider 根目录', 403);
  }
  const segments = relative.split('/').filter(Boolean);
  let cursor = root;
  for (const segment of segments.slice(0, -1)) {
    cursor = path.join(cursor, segment);
    if (fs.existsSync(cursor)) {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) throw errorWithStatus('文件 fixture 路径不能经过符号链接', 403);
      if (!stat.isDirectory()) throw errorWithStatus('文件 fixture 父路径不是目录', 409);
    } else if (createParents) {
      fs.mkdirSync(cursor, { mode: 0o700 });
    }
  }
  if (fs.existsSync(target)) {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) throw errorWithStatus('文件 fixture 不能写入符号链接', 403);
    throw errorWithStatus('文件 fixture 只允许新建，目标文件已经存在', 409);
  }
  return target;
}

async function loadSqlite() {
  const sqlite = await import('node:sqlite');
  if (!sqlite.DatabaseSync) throw errorWithStatus('当前运行环境不支持 node:sqlite', 501);
  return sqlite;
}

function providerMap(providers) {
  return new Map((Array.isArray(providers) ? providers : []).map((item) => [item.id, item]));
}

function requireWriteProvider(provider, operation) {
  if (!provider) throw errorWithStatus('找不到 Provider', 404);
  if (!provider.capabilities?.write || !provider.policy?.allowWrite) {
    throw errorWithStatus('Provider 未允许写入');
  }
  if (provider.kind === 'database') {
    if ((provider.connection?.driver || 'sqlite') !== 'sqlite') {
      throw errorWithStatus('数据库 fixture 写入只支持 SQLite Provider');
    }
    const table = typeof operation === 'string' ? operation : operation?.table;
    if (!fs.existsSync(provider.connection.path)) {
      throw errorWithStatus('SQLite fixture 数据库文件不存在', 404);
    }
    if (!provider.connection.allowWriteTables?.includes(table)) {
      throw errorWithStatus(`表 ${table} 不在 Provider allowWriteTables 中`, 403);
    }
    return;
  }
  if (provider.kind === 'http') {
    const method = String(operation?.method || '').toUpperCase();
    const routePath = String(operation?.routePath || '');
    if (
      !provider.connection.allowWriteRequests?.some(
        (item) => item.method === method && item.path === routePath,
      )
    ) {
      throw errorWithStatus(`HTTP 请求 ${method} ${routePath} 不在 allowWriteRequests 中`, 403);
    }
    return;
  }
  if (provider.kind === 'file') {
    const filePath = typeof operation === 'string' ? operation : operation?.path;
    if (!provider.connection.allowWriteFiles?.includes(filePath)) {
      throw errorWithStatus(`文件 ${filePath} 不在 allowWriteFiles 中`, 403);
    }
    return;
  }
  throw errorWithStatus('fixture 写入只支持 SQLite、HTTP 或文件 Provider');
}

function approvalRequirement(provider) {
  const policy = evaluateWritePolicy({
    environment: provider.policy.environment,
    approval: provider.policy.approval,
    crossSystem: false,
    irreversible: false,
  });
  if (policy.decision === 'denied') {
    throw errorWithStatus(`Provider 写策略拒绝：${policy.reason}`, 403);
  }
  const required = policy.decision !== 'allowed';
  return {
    required,
    mode:
      policy.decision === 'human_approval_required'
        ? 'human_page'
        : required
          ? 'explicit_note'
          : 'none',
    risks: [...policy.risks],
    reason: policy.reason || 'local_or_test_fixture',
  };
}

function tableColumns(database, table) {
  return database.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all();
}

function planId() {
  return `fxp_${crypto.randomUUID().replaceAll('-', '')}`;
}

function ledgerId() {
  return `fxl_${crypto.randomUUID().replaceAll('-', '')}`;
}

function publicPlan(plan) {
  return structuredClone(plan);
}

function publicLedger(ledger) {
  return structuredClone(ledger);
}

function approvalScopeForPlan(plan) {
  return {
    planId: plan.id,
    planRevision: plan.revision,
    providerId: plan.providerId,
    providerKind: plan.providerKind || '',
    environment: plan.environment,
    namespace: plan.namespace.name,
    operations: plan.operations.map((operation) =>
      operation.kind === 'sqlite.insert'
        ? {
            id: operation.id,
            table: operation.table,
            key: operation.key,
            valuesHash: sha256(operation.values),
          }
        : operation.kind === 'http.request'
          ? {
              id: operation.id,
              method: operation.method,
              path: operation.path,
              query: operation.query,
              bodyHash: sha256(operation.body),
              resourceId: operation.resourceId,
            }
          : {
              id: operation.id,
              path: operation.path,
              format: operation.format,
              contentHash: sha256(operation.content),
            },
    ),
  };
}

function approvalSummaryForPlan(plan) {
  const targets =
    plan.operations[0]?.kind === 'sqlite.insert'
      ? [...new Set(plan.operations.map((operation) => operation.table))]
      : plan.operations[0]?.kind === 'http.request'
        ? [...new Set(plan.operations.map((operation) => `${operation.method} ${operation.path}`))]
        : [...new Set(plan.operations.map((operation) => operation.path))];
  return {
    title:
      plan.providerKind === 'http'
        ? 'HTTP 测试数据夹具写入'
        : plan.providerKind === 'file'
          ? '文件测试数据夹具写入'
          : 'SQLite 测试数据写入',
    providerId: plan.providerId,
    providerKind: plan.providerKind,
    environment: plan.environment,
    namespace: plan.namespace.name,
    operationCount: plan.operations.length,
    tables: targets,
    rows: plan.operations.map((operation) => ({
      target:
        operation.kind === 'sqlite.insert'
          ? operation.table
          : operation.kind === 'http.request'
            ? `${operation.method} ${operation.path}`
            : operation.path,
      table:
        operation.kind === 'sqlite.insert'
          ? operation.table
          : operation.kind === 'http.request'
            ? `${operation.method} ${operation.path}`
            : operation.path,
      key: operation.key,
    })),
    risks: [...(plan.approvalRequirement.risks || [])],
  };
}

function findLedgerByIdempotencyKey(root, idempotencyKey) {
  const { ledgers } = fixturePaths(root);
  if (!fs.existsSync(ledgers)) return null;
  for (const name of fs.readdirSync(ledgers)) {
    if (!name.endsWith('.json')) continue;
    const ledger = readJson(path.join(ledgers, name));
    if (ledger?.idempotencyKey === idempotencyKey) return ledger;
  }
  return null;
}

function planFile(root, id) {
  return path.join(fixturePaths(root).plans, `${requireOracleId(id, '计划 ID')}.json`);
}

function ledgerFile(root, id) {
  return path.join(fixturePaths(root).ledgers, `${requireOracleId(id, '账本 ID')}.json`);
}

function savePlan(root, plan) {
  writeJsonAtomic(planFile(root, plan.id), plan);
}

function saveLedger(root, ledger) {
  writeJsonAtomic(ledgerFile(root, ledger.fixtureId), ledger);
}

export async function previewFixturePlan(options = {}) {
  const root = path.resolve(options.root || '');
  if (!root) throw errorWithStatus('缺少数据空间根目录');
  const input = options.plan && typeof options.plan === 'object' ? options.plan : {};
  const idempotencyKey = requireOracleId(input.idempotencyKey, '幂等键');
  const runId = String(input.runId || idempotencyKey).trim();
  const projectId = String(input.projectId || 'lantern').trim();
  const namespace = createFixtureNamespace({ projectId, runId });
  const providerId = requireOracleId(input.providerId, 'Provider ID');
  const provider = providerMap(options.providers).get(providerId);
  if (!provider) throw errorWithStatus('找不到 Provider', 404);
  const operations = normalizeOperations(input.operations, provider);
  for (const operation of operations) requireWriteProvider(provider, operation);

  const sqlite = provider.kind === 'database' ? await loadSqlite() : null;
  let database;
  let normalized = operations;
  try {
    const resourceKeys = new Set();
    if (provider.kind === 'database') {
      database = new sqlite.DatabaseSync(provider.connection.path, { readOnly: true });
      normalized = operations.map((operation) => {
        const schema = tableColumns(database, operation.table);
        if (!schema.length) throw errorWithStatus(`数据表 ${operation.table} 不存在`);
        const columns = new Map(schema.map((column) => [column.name, column]));
        for (const column of Object.keys(operation.values)) {
          if (!columns.has(column)) {
            throw errorWithStatus(`数据表 ${operation.table} 不存在列 ${column}`);
          }
        }
        const primaryKey = schema
          .filter((column) => Number(column.pk) > 0)
          .sort((left, right) => Number(left.pk) - Number(right.pk))
          .map((column) => column.name);
        if (!primaryKey.length) {
          throw errorWithStatus(`数据表 ${operation.table} 必须定义主键，才能精确清理 fixture`);
        }
        const missingKey = primaryKey.filter(
          (column) => !Object.prototype.hasOwnProperty.call(operation.values, column),
        );
        if (missingKey.length) {
          throw errorWithStatus(`fixture values 缺少主键列：${missingKey.join('、')}`);
        }
        const key = Object.fromEntries(
          primaryKey.map((column) => [column, operation.values[column]]),
        );
        const resourceId = JSON.stringify(key);
        if (resourceId.length > 300) throw errorWithStatus('fixture 主键值过长');
        const resourceKey = `${operation.table}\u0000${resourceId}`;
        if (resourceKeys.has(resourceKey)) {
          throw errorWithStatus(`计划包含重复 fixture 主键：${operation.table} ${resourceId}`);
        }
        resourceKeys.add(resourceKey);
        return {
          ...operation,
          key,
          cleanup: {
            action: 'sql',
            providerId: provider.id,
            target: {
              driver: 'sqlite',
              table: operation.table,
              key,
            },
          },
        };
      });
    } else if (provider.kind === 'http') {
      normalized = operations.map((operation) => {
        const resourceKey = `${operation.method}\u0000${operation.path}\u0000${operation.resourceId}`;
        if (resourceKeys.has(resourceKey)) {
          throw errorWithStatus(`计划包含重复 HTTP fixture：${operation.method} ${operation.path}`);
        }
        resourceKeys.add(resourceKey);
        return operation;
      });
    } else if (provider.kind === 'file') {
      normalized = operations.map((operation) => {
        if (resourceKeys.has(operation.path)) {
          throw errorWithStatus(`计划包含重复文件 fixture：${operation.path}`);
        }
        resourceKeys.add(operation.path);
        safeFileTarget(provider, operation.path, false);
        return operation;
      });
    }
    const createdAt = nowIso(options.now || new Date());
    const ttl = Math.max(
      1000,
      Math.min(MAX_FIXTURE_PLAN_TTL_MS, Number(input.expiresInMs) || FIXTURE_PLAN_TTL_MS),
    );
    const expiresAt = nowIso(new Date(new Date(createdAt).getTime() + ttl));
    let requirement;
    try {
      requirement = approvalRequirement(provider);
    } catch (error) {
      appendOracleAudit(
        root,
        'fixture.preview.denied',
        {
          planId: '',
          providerId,
          environment: provider.policy.environment,
          reason: String(error?.message || error).slice(0, 500),
        },
        new Date(createdAt),
      );
      throw error;
    }
    const plan = {
      version: FIXTURE_SERVICE_VERSION,
      id: planId(),
      status: 'preview',
      namespace,
      idempotencyKey,
      providerId,
      providerKind: provider.kind,
      environment: provider.policy.environment,
      configRevision: String(options.configRevision || ''),
      operations: normalized,
      approvalRequirement: requirement,
      crossSystem: false,
      irreversible: false,
      warnings: requirement.required ? [`应用前需要审批：${requirement.reason}`] : [],
      createdAt,
      expiresAt,
    };
    plan.revision = sha256({
      namespace: plan.namespace,
      idempotencyKey: plan.idempotencyKey,
      providerId: plan.providerId,
      providerKind: plan.providerKind,
      environment: plan.environment,
      configRevision: plan.configRevision,
      operations: plan.operations,
      approvalRequirement: plan.approvalRequirement,
      expiresAt: plan.expiresAt,
    });
    if (requirement.mode === 'human_page') {
      const approval = createApprovalRequest({
        root,
        planId: plan.id,
        planRevision: plan.revision,
        risks: requirement.risks,
        scope: approvalScopeForPlan(plan),
        summary: approvalSummaryForPlan(plan),
        now: new Date(createdAt),
      });
      plan.approvalId = approval.id;
      plan.approvalUrl = approval.approvalUrl;
    }
    savePlan(root, plan);
    return publicPlan(plan);
  } catch (error) {
    if (error?.statusCode) throw error;
    throw errorWithStatus(
      `无法校验 fixture：${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    try {
      database?.close();
    } catch {
      // ignore
    }
  }
}

function executeInsert(database, operation) {
  const columns = Object.keys(operation.values);
  const placeholders = columns.map(() => '?').join(', ');
  const sql = `INSERT INTO ${quoteIdentifier(operation.table)} (${columns
    .map(quoteIdentifier)
    .join(', ')}) VALUES (${placeholders})`;
  return database.prepare(sql).run(...columns.map((column) => operation.values[column]));
}

function executeCleanupDelete(database, target) {
  const table = identifier(target.table, '表名');
  const keys = Object.keys(target.key || {});
  if (!keys.length || keys.length > 16) throw errorWithStatus('清理主键不合法');
  const primaryKey = tableColumns(database, table)
    .filter((column) => Number(column.pk) > 0)
    .sort((left, right) => Number(left.pk) - Number(right.pk))
    .map((column) => column.name);
  if (!primaryKey.length || JSON.stringify(keys) !== JSON.stringify(primaryKey)) {
    throw errorWithStatus('清理条件必须精确覆盖数据表主键');
  }
  for (const key of keys) {
    identifier(key, '清理主键列');
    scalar(target.key[key], `清理主键 ${key}`);
  }
  const sql = `DELETE FROM ${quoteIdentifier(table)} WHERE ${keys
    .map((key) => `${quoteIdentifier(key)} = ?`)
    .join(' AND ')}`;
  return database.prepare(sql).run(...keys.map((key) => target.key[key]));
}

async function fixtureAuthHeaders(provider, root, options = {}) {
  const auth = provider.connection?.auth;
  if (!auth) return { headers: {}, secrets: [] };
  const resolver =
    options.credentialResolver || ((reference) => resolveOracleCredential(root, reference));
  const credentials = await resolveProviderCredentials(provider, resolver);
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

function fixtureHttpUrl(provider, requestPath, query = {}) {
  const base = provider.connection.baseUrl.endsWith('/')
    ? provider.connection.baseUrl
    : `${provider.connection.baseUrl}/`;
  const url = new URL(requestPath, base);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('HTTP fixture 协议不合法');
  if (!provider.connection.allowedOrigins.includes(url.origin)) {
    throw new Error('HTTP fixture 目标不在 Provider 允许的源中');
  }
  url.hash = '';
  for (const [key, value] of Object.entries(query || {}))
    url.searchParams.append(key, String(value));
  if (url.toString().length > 4000) throw new Error('HTTP fixture 请求地址过长');
  return url;
}

async function consumeFixtureResponse(response, maxBytes = 64 * 1024) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      const remaining = maxBytes - bytes;
      chunks.push(chunk.subarray(0, remaining));
      bytes += Math.min(chunk.length, remaining);
      if (chunk.length > remaining) {
        await reader.cancel();
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

async function executeHttpFixture(provider, operation, root, options = {}) {
  const url = fixtureHttpUrl(provider, operation.path, operation.query);
  const auth = await fixtureAuthHeaders(provider, root, options);
  const headers = { ...auth.headers };
  let body;
  if (operation.body !== null && operation.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(operation.body);
  }
  const response = await (options.fetchImpl || globalThis.fetch)(url, {
    method: operation.method,
    headers,
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(
      Math.max(100, Math.min(60_000, Number(options.timeoutMs) || 10_000)),
    ),
  });
  await consumeFixtureResponse(response);
  if (!response.ok) {
    throw new Error(
      `HTTP fixture ${operation.method} ${operation.path} 返回 HTTP ${response.status}`,
    );
  }
  return {
    ok: true,
    method: operation.method,
    path: operation.path,
    status: response.status,
    resourceId: operation.resourceId,
  };
}

async function executeHttpFixtureCleanup(provider, target, root, options = {}) {
  const method = String(target?.method || '').toUpperCase();
  if (!['DELETE', 'POST'].includes(method)) {
    throw new Error('HTTP fixture 清理动作只允许 DELETE 或 POST');
  }
  if (
    !provider.connection?.allowWriteRequests?.some(
      (item) =>
        item.cleanupMethod === method &&
        concreteWritePath(item.cleanupPath, target.resourceId) === target.path,
    )
  ) {
    throw new Error('HTTP fixture 清理请求不在 Provider 白名单中');
  }
  const url = fixtureHttpUrl(provider, target.path);
  const auth = await fixtureAuthHeaders(provider, root, options);
  const headers = { ...auth.headers };
  let body;
  if (method === 'POST') {
    headers['content-type'] = 'application/json';
    body = JSON.stringify({ resourceId: target.resourceId });
  }
  const response = await (options.fetchImpl || globalThis.fetch)(url, {
    method,
    headers,
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(
      Math.max(100, Math.min(60_000, Number(options.timeoutMs) || 10_000)),
    ),
  });
  await consumeFixtureResponse(response);
  if (!response.ok) throw new Error(`HTTP fixture 清理返回 HTTP ${response.status}`);
}

function executeFileFixture(provider, operation) {
  const target = safeFileTarget(provider, operation.path, true);
  const data =
    operation.format === 'json'
      ? `${JSON.stringify(operation.content, null, 2)}\n`
      : String(operation.content);
  fs.writeFileSync(target, data, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  return { ok: true, path: operation.path, bytes: Buffer.byteLength(data) };
}

function executeFileFixtureCleanup(provider, target) {
  if (!provider.connection?.allowWriteFiles?.includes(target?.path)) {
    throw new Error('文件 fixture 清理路径不在 Provider 白名单中');
  }
  let root;
  try {
    root = fs.realpathSync(provider.connection.root);
  } catch {
    throw new Error('文件 Provider 根目录不存在');
  }
  const file = path.resolve(root, String(target.path || ''));
  if (file === root || !file.startsWith(`${root}${path.sep}`)) {
    throw new Error('文件 fixture 清理路径超出 Provider 根目录');
  }
  let cursor = root;
  for (const segment of String(target.path).split('/').slice(0, -1)) {
    cursor = path.join(cursor, segment);
    if (!fs.existsSync(cursor)) return;
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink()) throw new Error('文件 fixture 清理路径不能经过符号链接');
    if (!stat.isDirectory()) throw new Error('文件 fixture 清理父路径不是目录');
  }
  if (!fs.existsSync(file)) return;
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('文件 fixture 清理目标已不是普通文件');
  }
  fs.unlinkSync(file);
}

async function cleanupLedgerObject(root, ledger, providers, options = {}) {
  const byId = providerMap(providers);
  const summary = await cleanupFixtureLedger(ledger, {
    timeoutMs: options.timeoutMs,
    maxAttempts: options.maxAttempts,
    now: options.now,
    cleanup: async (descriptor, metadata) => {
      const entry = ledger.entries.find((item) => item.id === metadata.entryId);
      if (entry && !APPLIED_FIXTURE_STATUSES.has(entry.applyStatus)) return;
      const provider = byId.get(descriptor.providerId);
      if (!provider) throw new Error(`清理 Provider ${descriptor.providerId} 已不存在`);
      const target = descriptor.target || {};
      if (descriptor.action === 'http') {
        if (provider.kind !== 'http') {
          throw new Error(`清理 Provider ${descriptor.providerId} 不是 HTTP Provider`);
        }
        return executeHttpFixtureCleanup(provider, target, root, options);
      }
      if (descriptor.action === 'file') {
        if (provider.kind !== 'file') {
          throw new Error(`清理 Provider ${descriptor.providerId} 不是文件 Provider`);
        }
        return executeFileFixtureCleanup(provider, target);
      }
      if (descriptor.action !== 'sql') {
        throw new Error(`不支持的 fixture 清理动作：${descriptor.action}`);
      }
      if (
        provider.kind !== 'database' ||
        (provider.connection?.driver || 'sqlite') !== 'sqlite' ||
        !provider.connection.path ||
        !fs.existsSync(provider.connection.path)
      ) {
        throw new Error(`清理 Provider ${descriptor.providerId} 不是可访问的 SQLite Provider`);
      }
      if (!provider.connection.allowWriteTables?.includes(target.table)) {
        throw new Error(`清理表 ${target.table} 不在 allowWriteTables 中`);
      }
      const sqlite = await loadSqlite();
      const database = new sqlite.DatabaseSync(provider.connection.path);
      try {
        database.exec('BEGIN IMMEDIATE');
        executeCleanupDelete(database, target);
        database.exec('COMMIT');
      } catch (error) {
        try {
          database.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw error;
      } finally {
        database.close();
      }
    },
  });
  saveLedger(root, ledger);
  return summary;
}

export async function applyFixturePlan(options = {}) {
  const root = path.resolve(options.root || '');
  const input = options.input && typeof options.input === 'object' ? options.input : {};
  return withLock(root, async () => {
    const planIdValue = requireOracleId(input.planId, '计划 ID');
    const plan = readJson(planFile(root, planIdValue));
    if (!plan) throw errorWithStatus('fixture 计划不存在', 404);
    if (input.expectedRevision !== plan.revision) {
      throw errorWithStatus('fixture 计划 revision 不匹配，请重新预览', 409);
    }
    const existing = findLedgerByIdempotencyKey(root, plan.idempotencyKey);
    if (existing) {
      return {
        applied: existing.execution?.status === 'applied',
        idempotent: true,
        ledger: publicLedger(existing),
        cleanup: cleanupLedgerSummary(existing),
      };
    }
    if (plan.status !== 'preview') throw errorWithStatus('fixture 计划已经处理', 409);
    const now = options.now ? new Date(options.now) : new Date();
    if (now.getTime() > new Date(plan.expiresAt).getTime()) {
      plan.status = 'expired';
      savePlan(root, plan);
      throw errorWithStatus('fixture 计划已过期，请重新预览', 410);
    }
    if (String(options.configRevision || '') !== plan.configRevision) {
      throw errorWithStatus('Provider 配置已变化，请重新预览 fixture 计划', 409);
    }
    if (plan.approvalRequirement?.mode === 'explicit_note') {
      if (input.approvalConfirmed !== true || String(input.approvalNote || '').trim().length < 5) {
        throw errorWithStatus('该 fixture 写入需要明确确认和至少 5 个字符的审批说明', 428);
      }
    }
    const providers = options.providers;
    const provider = providerMap(providers).get(plan.providerId);
    for (const operation of plan.operations) requireWriteProvider(provider, operation);

    const nextFixtureId = ledgerId();
    let approvalUse = null;
    if (plan.approvalRequirement?.mode === 'human_page') {
      if (!input.approvalId || input.approvalId !== plan.approvalId) {
        appendOracleAudit(
          root,
          'fixture.apply.denied',
          {
            planId: plan.id,
            fixtureId: nextFixtureId,
            reason: 'approval_required',
            risks: plan.approvalRequirement.risks || [],
          },
          now,
        );
        throw errorWithStatus('该写操作必须先在人工审批页批准一次', 428);
      }
      try {
        approvalUse = consumeApproval({
          root,
          approvalId: input.approvalId,
          planId: plan.id,
          planRevision: plan.revision,
          scope: approvalScopeForPlan(plan),
          fixtureId: nextFixtureId,
          now,
        });
      } catch (error) {
        appendOracleAudit(
          root,
          'fixture.apply.denied',
          {
            planId: plan.id,
            fixtureId: nextFixtureId,
            approvalId: input.approvalId,
            reason: 'approval_invalid',
            risks: plan.approvalRequirement.risks || [],
          },
          now,
        );
        throw error;
      }
    }

    const ledger = createFixtureLedger({ namespace: plan.namespace }, now);
    ledger.fixtureId = nextFixtureId;
    ledger.planId = plan.id;
    ledger.idempotencyKey = plan.idempotencyKey;
    ledger.configRevision = plan.configRevision;
    ledger.approval = approvalUse
      ? {
          mode: 'human_page',
          id: approvalUse.id,
          risks: [...approvalUse.risks],
          scopeHash: approvalUse.scopeHash,
          decidedAt: approvalUse.decidedAt,
          usedAt: approvalUse.usedAt,
        }
      : plan.approvalRequirement?.mode === 'explicit_note'
        ? {
            mode: 'explicit_note',
            risks: [],
            noteHash: sha256(String(input.approvalNote || '').trim()),
          }
        : { mode: 'none', risks: [] };
    ledger.execution = {
      status: 'applying',
      startedAt: now.toISOString(),
      updatedAt: now.toISOString(),
      error: '',
    };
    for (const [index, operation] of plan.operations.entries()) {
      registerFixtureResource(
        ledger,
        {
          id: `cleanup_${index + 1}`,
          providerId: plan.providerId,
          resourceType: operation.resourceType || 'sqlite_row',
          resourceId: operation.resourceId || JSON.stringify(operation.key),
          cleanup: structuredClone(operation.cleanup),
        },
        now,
      );
      const entry = ledger.entries[ledger.entries.length - 1];
      entry.applyStatus = 'pending';
      entry.operation = structuredClone(operation);
    }
    saveLedger(root, ledger);

    const sqlite = provider.kind === 'database' ? await loadSqlite() : null;
    const database =
      provider.kind === 'database' ? new sqlite.DatabaseSync(provider.connection.path) : null;
    let applyError = '';
    try {
      if (database) database.exec('BEGIN IMMEDIATE');
      for (const entry of ledger.entries) {
        entry.applyStatus = 'running';
        ledger.execution.updatedAt = nowIso(options.now || new Date());
        saveLedger(root, ledger);
        if (entry.operation.kind === 'sqlite.insert') {
          executeInsert(database, entry.operation);
          entry.applyStatus = 'inserted';
        } else if (entry.operation.kind === 'http.request') {
          entry.applyResult = await executeHttpFixture(provider, entry.operation, root, options);
          entry.applyStatus = 'sent';
        } else if (entry.operation.kind === 'file.write') {
          entry.applyResult = executeFileFixture(provider, entry.operation);
          entry.applyStatus = 'written';
        } else {
          throw new Error(`不支持的 fixture 操作：${entry.operation.kind}`);
        }
        entry.insertedAt = nowIso(options.now || new Date());
        ledger.execution.updatedAt = entry.insertedAt;
        saveLedger(root, ledger);
      }
      if (database) database.exec('COMMIT');
      ledger.execution.status = 'applied';
      ledger.execution.updatedAt = nowIso(options.now || new Date());
      saveLedger(root, ledger);
      plan.status = 'applied';
      plan.appliedFixtureId = ledger.fixtureId;
      plan.appliedAt = ledger.execution.updatedAt;
      savePlan(root, plan);
      appendOracleAudit(
        root,
        'fixture.write.applied',
        {
          fixtureId: ledger.fixtureId,
          planId: plan.id,
          providerId: plan.providerId,
          environment: plan.environment,
          risks: plan.approvalRequirement?.risks || [],
          approvalId: ledger.approval.id || '',
          rowCount: ledger.entries.length,
        },
        new Date(ledger.execution.updatedAt),
      );
      return {
        applied: true,
        idempotent: false,
        ledger: publicLedger(ledger),
        cleanup: cleanupLedgerSummary(ledger),
      };
    } catch (error) {
      if (database) {
        try {
          database.exec('ROLLBACK');
        } catch {
          // ignore
        }
      }
      applyError = String(error?.message || error);
      const failed = ledger.entries.find((entry) => entry.applyStatus === 'running');
      if (failed) {
        failed.applyStatus = 'failed';
        failed.applyError = applyError.slice(0, 500);
      }
      ledger.execution = {
        ...ledger.execution,
        status: 'rolling_back',
        error: applyError.slice(0, 1000),
        updatedAt: nowIso(options.now || new Date()),
      };
      saveLedger(root, ledger);
      const cleanup = await cleanupLedgerObject(root, ledger, providers, options);
      ledger.execution.status = cleanup.clean ? 'rolled_back' : 'rollback_failed';
      ledger.execution.updatedAt = nowIso(options.now || new Date());
      saveLedger(root, ledger);
      plan.status = cleanup.clean ? 'rolled_back' : 'rollback_failed';
      plan.lastError = applyError.slice(0, 1000);
      savePlan(root, plan);
      appendOracleAudit(
        root,
        'fixture.write.failed',
        {
          fixtureId: ledger.fixtureId,
          planId: plan.id,
          providerId: plan.providerId,
          environment: plan.environment,
          risks: plan.approvalRequirement?.risks || [],
          rolledBack: cleanup.clean,
          error: applyError.slice(0, 500),
        },
        new Date(nowIso(options.now || new Date())),
      );
      return {
        applied: false,
        idempotent: false,
        error: applyError,
        ledger: publicLedger(ledger),
        cleanup,
      };
    } finally {
      try {
        database?.close();
      } catch {
        // ignore
      }
    }
  });
}

export async function cleanupFixture(options = {}) {
  const root = path.resolve(options.root || '');
  const fixtureId = requireOracleId(options.fixtureId, 'fixture ID');
  return withLock(root, async () => {
    const saved = readJson(ledgerFile(root, fixtureId));
    if (!saved) throw errorWithStatus('fixture 账本不存在', 404);
    const ledger = restoreFixtureLedger(saved);
    const cleanup = await cleanupLedgerObject(root, ledger, options.providers, options);
    ledger.execution = {
      ...(ledger.execution || {}),
      status: cleanup.clean ? 'cleaned' : 'cleanup_failed',
      updatedAt: nowIso(options.now || new Date()),
    };
    saveLedger(root, ledger);
    appendOracleAudit(
      root,
      cleanup.clean ? 'fixture.cleanup.succeeded' : 'fixture.cleanup.failed',
      {
        fixtureId: ledger.fixtureId,
        planId: ledger.planId || '',
        providerId: ledger.entries?.[0]?.providerId || '',
        approvalId: ledger.approval?.id || '',
        clean: cleanup.clean,
        unresolved: cleanup.unresolved,
        warningCodes: [
          ...new Set(
            (cleanup.warnings || []).map((warning) => String(warning?.code || '')).filter(Boolean),
          ),
        ],
      },
      new Date(nowIso(options.now || new Date())),
    );
    return {
      clean: cleanup.clean,
      ledger: publicLedger(ledger),
      cleanup,
    };
  });
}

export function listFixtureLedgers(root) {
  const { ledgers } = fixturePaths(root);
  if (!fs.existsSync(ledgers)) return [];
  return fs
    .readdirSync(ledgers)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJson(path.join(ledgers, name)))
    .filter((ledger) => ledger?.fixtureId)
    .map((ledger) => ({
      fixtureId: ledger.fixtureId,
      planId: ledger.planId || '',
      namespace: ledger.namespace,
      execution: ledger.execution || null,
      cleanup: cleanupLedgerSummary(ledger),
      createdAt: ledger.createdAt,
      updatedAt: ledger.updatedAt,
    }))
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
    .slice(0, 200);
}

export function readFixtureLedger(root, fixtureId) {
  const ledger = readJson(ledgerFile(root, fixtureId));
  if (!ledger?.fixtureId) throw errorWithStatus('fixture 账本不存在', 404);
  return publicLedger(ledger);
}
