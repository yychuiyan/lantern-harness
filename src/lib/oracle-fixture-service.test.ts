import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';

import { createProviderDescriptor } from '../../builtin/oracle/contracts.mjs';
import {
  decideApproval,
  listOracleAudit,
  readApprovalRecord,
} from '../../builtin/oracle/approval-service.mjs';
import {
  applyFixturePlan,
  cleanupFixture,
  listFixtureLedgers,
  previewFixturePlan,
  readFixtureLedger,
} from '../../builtin/oracle/fixture-service.mjs';
import { validateOracleProviderConnection } from '../../builtin/oracle/service.mjs';

let root = '';
let databasePath = '';

function writableProvider(
  options: {
    id?: string;
    tables?: string[];
    environment?: 'local' | 'test' | 'staging' | 'production';
    approval?: 'none' | 'before_write' | 'before_risky_write';
  } = {},
) {
  const provider = createProviderDescriptor({
    id: options.id || 'fixtures-db',
    kind: 'database',
    capabilities: { read: true, write: true },
    connection: {
      driver: 'sqlite',
      path: databasePath,
      readOnly: false,
      allowWriteTables: options.tables || ['orders', 'audit'],
    },
    policy: {
      environment: options.environment || 'test',
      allowWrite: true,
      approval: options.approval || 'none',
    },
  });
  validateOracleProviderConnection(provider);
  return provider;
}

function rows(table: string) {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return database.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all();
  } finally {
    database.close();
  }
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-oracle-fixture-'));
  databasePath = path.join(root, 'fixture.sqlite');
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE orders (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      amount INTEGER NOT NULL
    );
    CREATE TABLE audit (
      tenant TEXT NOT NULL,
      seq INTEGER NOT NULL,
      note TEXT NOT NULL,
      PRIMARY KEY (tenant, seq)
    );
    CREATE TABLE no_primary_key (value TEXT);
  `);
  database.close();
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('SQLite 测试数据夹具服务', () => {
  it('按命名空间插入多表数据，持久化账本并精确逆序清理', async () => {
    const provider = writableProvider();
    const plan = await previewFixturePlan({
      root,
      providers: [provider],
      configRevision: 'rev-1',
      plan: {
        idempotencyKey: 'orders-fixture-success',
        projectId: '订单中心',
        runId: 'run-success',
        providerId: provider.id,
        operations: [
          {
            id: 'order',
            table: 'orders',
            values: { id: 'fx-order-1', status: 'pending', amount: 80 },
          },
          {
            id: 'audit',
            table: 'audit',
            values: { tenant: 'tenant-a', seq: 1, note: 'fixture created' },
          },
        ],
      },
    });
    assert.equal(plan.status, 'preview');
    assert.match(plan.namespace.name, /^lt_/);
    assert.deepEqual(plan.operations[0].key, { id: 'fx-order-1' });
    assert.deepEqual(plan.operations[1].key, { tenant: 'tenant-a', seq: 1 });
    assert.equal(plan.approvalRequirement.required, false);

    const applied = await applyFixturePlan({
      root,
      providers: [provider],
      configRevision: 'rev-1',
      input: { planId: plan.id, expectedRevision: plan.revision },
    });
    assert.equal(applied.applied, true);
    assert.equal(applied.idempotent, false);
    assert.equal(rows('orders').length, 1);
    assert.equal(rows('audit').length, 1);
    assert.equal(applied.ledger.execution.status, 'applied');
    assert.deepEqual(
      applied.ledger.entries.map((entry: { applyStatus: string }) => entry.applyStatus),
      ['inserted', 'inserted'],
    );
    assert.equal(listFixtureLedgers(root).length, 1);
    assert.equal(
      readFixtureLedger(root, applied.ledger.fixtureId).fixtureId,
      applied.ledger.fixtureId,
    );

    const cleaned = await cleanupFixture({
      root,
      providers: [provider],
      fixtureId: applied.ledger.fixtureId,
    });
    assert.equal(cleaned.clean, true);
    assert.equal(cleaned.cleanup.succeeded, 2);
    assert.equal(rows('orders').length, 0);
    assert.equal(rows('audit').length, 0);
    assert.equal(cleaned.ledger.execution.status, 'cleaned');

    const repeated = await applyFixturePlan({
      root,
      providers: [provider],
      configRevision: 'rev-1',
      input: { planId: plan.id, expectedRevision: plan.revision },
    });
    assert.equal(repeated.idempotent, true);
    assert.equal(repeated.ledger.fixtureId, applied.ledger.fixtureId);
    assert.equal(rows('orders').length, 0);
  });

  it('插入失败时回滚事务并自动清理账本，不留下部分数据', async () => {
    const provider = writableProvider();
    const plan = await previewFixturePlan({
      root,
      providers: [provider],
      configRevision: 'rev-1',
      plan: {
        idempotencyKey: 'orders-fixture-failure',
        runId: 'run-failure',
        providerId: provider.id,
        operations: [
          {
            table: 'orders',
            values: { id: 'fx-order-rollback', status: 'created', amount: 10 },
          },
          {
            table: 'orders',
            values: { id: 'fx-order-null', status: null, amount: 20 },
          },
        ],
      },
    });
    const applied = await applyFixturePlan({
      root,
      providers: [provider],
      configRevision: 'rev-1',
      input: { planId: plan.id, expectedRevision: plan.revision },
    });
    assert.equal(applied.applied, false);
    assert.match(applied.error || '', /NOT NULL/);
    assert.equal(applied.cleanup.clean, true);
    assert.equal(applied.ledger.execution.status, 'rolled_back');
    assert.equal(rows('orders').filter((row) => String(row.id).startsWith('fx-order')).length, 0);
  });

  it('拒绝敏感列、未授权表、无主键表和不充分的写策略', async () => {
    const provider = writableProvider();
    await assert.rejects(
      previewFixturePlan({
        root,
        providers: [provider],
        configRevision: 'rev-1',
        plan: {
          idempotencyKey: 'sensitive-column',
          runId: 'run-policy',
          providerId: provider.id,
          operations: [{ table: 'orders', values: { id: 'x', token: 'secret' } }],
        },
      }),
      /不允许保存敏感列/,
    );
    await assert.rejects(
      previewFixturePlan({
        root,
        providers: [provider],
        configRevision: 'rev-1',
        plan: {
          idempotencyKey: 'unauthorized-table',
          runId: 'run-policy',
          providerId: provider.id,
          operations: [{ table: 'no_primary_key', values: { value: 'x' } }],
        },
      }),
      /不在 Provider allowWriteTables/,
    );
    await assert.rejects(
      previewFixturePlan({
        root,
        providers: [provider],
        configRevision: 'rev-1',
        plan: {
          idempotencyKey: 'no-primary-key',
          runId: 'run-policy',
          providerId: provider.id,
          operations: [{ table: 'audit', values: { tenant: 'only-tenant', note: 'missing seq' } }],
        },
      }),
      /缺少主键列：seq/,
    );

    const insufficient = writableProvider({
      id: 'prod-db-insufficient',
      environment: 'production',
      approval: 'before_write',
    });
    await assert.rejects(
      previewFixturePlan({
        root,
        providers: [insufficient],
        configRevision: 'rev-1',
        plan: {
          idempotencyKey: 'production-write',
          runId: 'run-prod',
          providerId: insufficient.id,
          operations: [{ table: 'orders', values: { id: 'prod-row', status: 'x', amount: 1 } }],
        },
      }),
      /production_write_requires_before_risky_write/,
    );
  });

  it('production 写入必须经过本机审批页批准一次并留下审计', async () => {
    const production = writableProvider({
      id: 'prod-db',
      environment: 'production',
      approval: 'before_risky_write',
    });
    const plan = await previewFixturePlan({
      root,
      providers: [production],
      configRevision: 'rev-prod',
      plan: {
        idempotencyKey: 'production-approved',
        runId: 'run-production-approved',
        providerId: production.id,
        operations: [
          { table: 'orders', values: { id: 'fx-production', status: 'approved', amount: 1 } },
        ],
      },
    });
    assert.equal(plan.approvalRequirement.mode, 'human_page');
    assert.deepEqual(plan.approvalRequirement.risks, ['production_write']);
    assert.match(plan.approvalId, /^apr_/);
    assert.equal(plan.approvalUrl, `/__tb_oracle/approvals/${plan.approvalId}`);
    await assert.rejects(
      applyFixturePlan({
        root,
        providers: [production],
        configRevision: 'rev-prod',
        input: { planId: plan.id, expectedRevision: plan.revision },
      }),
      /必须先在人工审批页批准一次/,
    );
    const approvalRecord = readApprovalRecord(root, plan.approvalId);
    decideApproval(root, plan.approvalId, {
      nonce: approvalRecord.pageToken,
      decision: 'approve',
    });
    const applied = await applyFixturePlan({
      root,
      providers: [production],
      configRevision: 'rev-prod',
      input: {
        planId: plan.id,
        expectedRevision: plan.revision,
        approvalId: plan.approvalId,
      },
    });
    assert.equal(applied.applied, true);
    assert.equal(applied.ledger.approval.id, plan.approvalId);
    assert.equal(applied.ledger.approval.mode, 'human_page');
    assert.equal(
      rows('orders').some((row) => row.id === 'fx-production'),
      true,
    );
    const repeated = await applyFixturePlan({
      root,
      providers: [production],
      configRevision: 'rev-prod',
      input: {
        planId: plan.id,
        expectedRevision: plan.revision,
        approvalId: plan.approvalId,
      },
    });
    assert.equal(repeated.idempotent, true);
    const cleaned = await cleanupFixture({
      root,
      providers: [production],
      fixtureId: applied.ledger.fixtureId,
    });
    assert.equal(cleaned.clean, true);
    const audit = listOracleAudit(root, { limit: 100 });
    assert.ok(audit.some((event) => event.type === 'approval.approved'));
    assert.ok(audit.some((event) => event.type === 'approval.consumed'));
    assert.ok(audit.some((event) => event.type === 'fixture.write.applied'));
    assert.ok(audit.some((event) => event.type === 'fixture.cleanup.succeeded'));
    assert.equal(JSON.stringify(audit).includes(approvalRecord.pageToken), false);
  });

  it('staging 写入要求明确审批，并在清理失败后保留可追踪告警和重试能力', async () => {
    const provider = writableProvider({
      environment: 'staging',
      approval: 'before_risky_write',
    });
    const plan = await previewFixturePlan({
      root,
      providers: [provider],
      configRevision: 'rev-approval',
      plan: {
        idempotencyKey: 'staging-approval',
        runId: 'run-staging',
        providerId: provider.id,
        operations: [
          {
            table: 'orders',
            values: { id: 'fx-staging', status: 'pending', amount: 1 },
          },
        ],
      },
    });
    assert.equal(plan.approvalRequirement.required, true);
    await assert.rejects(
      applyFixturePlan({
        root,
        providers: [provider],
        configRevision: 'rev-approval',
        input: { planId: plan.id, expectedRevision: plan.revision },
      }),
      /明确确认和至少 5 个字符的审批说明/,
    );
    const applied = await applyFixturePlan({
      root,
      providers: [provider],
      configRevision: 'rev-approval',
      input: {
        planId: plan.id,
        expectedRevision: plan.revision,
        approvalConfirmed: true,
        approvalNote: 'QA lead approved staging fixture',
      },
    });
    assert.equal(applied.applied, true);

    const failedCleanup = await cleanupFixture({
      root,
      providers: [],
      fixtureId: applied.ledger.fixtureId,
    });
    assert.equal(failedCleanup.clean, false);
    assert.equal(failedCleanup.cleanup.failed, 1);
    assert.equal(failedCleanup.ledger.execution.status, 'cleanup_failed');
    assert.equal(failedCleanup.cleanup.warnings[0].code, 'resource_not_cleaned');

    const retried = await cleanupFixture({
      root,
      providers: [provider],
      fixtureId: applied.ledger.fixtureId,
    });
    assert.equal(retried.clean, true);
    assert.equal(
      rows('orders').some((row) => row.id === 'fx-staging'),
      false,
    );
  });
});
