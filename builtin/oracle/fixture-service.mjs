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
import { requireOracleId } from './contracts.mjs';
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

function normalizeOperations(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) {
    throw errorWithStatus('operations 必须包含 1-50 个操作');
  }
  const ids = new Set();
  return items.map((item, index) => {
    const id = requireOracleId(item?.id || `op_${index + 1}`, '操作 ID');
    if (ids.has(id)) throw errorWithStatus(`操作 ID 重复：${id}`);
    ids.add(id);
    return {
      id,
      kind: 'sqlite.insert',
      table: identifier(item?.table, '表名'),
      values: normalizeValues(item?.values),
    };
  });
}

async function loadSqlite() {
  const sqlite = await import('node:sqlite');
  if (!sqlite.DatabaseSync) throw errorWithStatus('当前运行环境不支持 node:sqlite', 501);
  return sqlite;
}

function providerMap(providers) {
  return new Map((Array.isArray(providers) ? providers : []).map((item) => [item.id, item]));
}

function requireWriteProvider(provider, table) {
  if (!provider) throw errorWithStatus('找不到 Provider', 404);
  if (provider.kind !== 'database' || (provider.connection?.driver || 'sqlite') !== 'sqlite') {
    throw errorWithStatus('fixture 写入当前只支持 SQLite 数据库 Provider');
  }
  if (!provider.capabilities?.write || !provider.policy?.allowWrite) {
    throw errorWithStatus('Provider 未允许写入');
  }
  if (!fs.existsSync(provider.connection.path)) {
    throw errorWithStatus('SQLite fixture 数据库文件不存在', 404);
  }
  if (!provider.connection.allowWriteTables?.includes(table)) {
    throw errorWithStatus(`表 ${table} 不在 Provider allowWriteTables 中`, 403);
  }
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
    environment: plan.environment,
    namespace: plan.namespace.name,
    operations: plan.operations.map((operation) => ({
      id: operation.id,
      table: operation.table,
      key: operation.key,
      valuesHash: sha256(operation.values),
    })),
  };
}

function approvalSummaryForPlan(plan) {
  return {
    title: 'SQLite 测试数据写入',
    providerId: plan.providerId,
    environment: plan.environment,
    namespace: plan.namespace.name,
    operationCount: plan.operations.length,
    tables: [...new Set(plan.operations.map((operation) => operation.table))],
    rows: plan.operations.map((operation) => ({
      table: operation.table,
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
  const operations = normalizeOperations(input.operations);
  for (const operation of operations) requireWriteProvider(provider, operation.table);

  const sqlite = await loadSqlite();
  let database;
  try {
    database = new sqlite.DatabaseSync(provider.connection.path, { readOnly: true });
    const resourceKeys = new Set();
    const normalized = operations.map((operation) => {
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
          driver: 'sqlite',
          table: operation.table,
          key,
        },
      };
    });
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
      `无法校验 SQLite fixture：${error instanceof Error ? error.message : String(error)}`,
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

async function cleanupLedgerObject(root, ledger, providers, options = {}) {
  const sqlite = await loadSqlite();
  const byId = providerMap(providers);
  const summary = await cleanupFixtureLedger(ledger, {
    timeoutMs: options.timeoutMs,
    maxAttempts: options.maxAttempts,
    now: options.now,
    cleanup: async (descriptor, metadata) => {
      const entry = ledger.entries.find((item) => item.id === metadata.entryId);
      if (entry && entry.applyStatus !== 'inserted') return;
      const provider = byId.get(descriptor.providerId);
      if (!provider) throw new Error(`清理 Provider ${descriptor.providerId} 已不存在`);
      if (
        provider.kind !== 'database' ||
        (provider.connection?.driver || 'sqlite') !== 'sqlite' ||
        !provider.connection.path ||
        !fs.existsSync(provider.connection.path)
      ) {
        throw new Error(`清理 Provider ${descriptor.providerId} 不是可访问的 SQLite Provider`);
      }
      const target = descriptor.target || {};
      if (!provider.connection.allowWriteTables?.includes(target.table)) {
        throw new Error(`清理表 ${target.table} 不在 allowWriteTables 中`);
      }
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
    for (const operation of plan.operations) requireWriteProvider(provider, operation.table);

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
          resourceType: 'sqlite_row',
          resourceId: JSON.stringify(operation.key),
          cleanup: {
            action: 'sql',
            providerId: plan.providerId,
            target: {
              driver: 'sqlite',
              table: operation.table,
              key: operation.key,
            },
          },
        },
        now,
      );
      const entry = ledger.entries[ledger.entries.length - 1];
      entry.applyStatus = 'pending';
      entry.operation = structuredClone(operation);
    }
    saveLedger(root, ledger);

    const sqlite = await loadSqlite();
    const database = new sqlite.DatabaseSync(provider.connection.path);
    let applyError = '';
    try {
      database.exec('BEGIN IMMEDIATE');
      for (const entry of ledger.entries) {
        entry.applyStatus = 'running';
        ledger.execution.updatedAt = nowIso(options.now || new Date());
        saveLedger(root, ledger);
        executeInsert(database, entry.operation);
        entry.applyStatus = 'inserted';
        entry.insertedAt = nowIso(options.now || new Date());
        ledger.execution.updatedAt = entry.insertedAt;
        saveLedger(root, ledger);
      }
      database.exec('COMMIT');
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
      try {
        database.exec('ROLLBACK');
      } catch {
        // ignore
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
        database.close();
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
