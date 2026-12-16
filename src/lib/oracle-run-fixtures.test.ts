import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';

import {
  readOracleProviderConfig,
  writeOracleProviderConfig,
} from '../../builtin/oracle/config-store.mjs';
import { applyFixturePlan, previewFixturePlan } from '../../builtin/oracle/fixture-service.mjs';
import { cleanupRunFixtures, normalizeRunFixtureIds } from '../../builtin/oracle/run-fixtures.mjs';
import { getRun, recoverInterruptedRuns } from '../../lh-plugins/case-execution/service.mjs';

let root = '';
let databasePath = '';

function provider() {
  return {
    id: 'fixture-db',
    kind: 'database',
    capabilities: { read: true, write: true },
    connection: {
      driver: 'sqlite',
      path: databasePath,
      readOnly: false,
      allowWriteTables: ['orders'],
    },
    policy: { environment: 'test', allowWrite: true, approval: 'none' },
  };
}

function configureProviders(providers: unknown[]) {
  const current = readOracleProviderConfig(root);
  return writeOracleProviderConfig(root, {
    expectedRevision: current.revision,
    providers,
  });
}

async function createFixture(idempotencyKey: string, orderId: string) {
  const config = readOracleProviderConfig(root);
  const plan = await previewFixturePlan({
    root,
    providers: config.providers,
    configRevision: config.revision,
    plan: {
      idempotencyKey,
      runId: idempotencyKey,
      projectId: 'run-fixture-test',
      providerId: 'fixture-db',
      operations: [
        {
          table: 'orders',
          values: { id: orderId, status: 'pending' },
        },
      ],
    },
  });
  const applied = await applyFixturePlan({
    root,
    providers: config.providers,
    configRevision: config.revision,
    input: { planId: plan.id, expectedRevision: plan.revision },
  });
  assert.equal(applied.applied, true);
  return applied.ledger.fixtureId as string;
}

function hasOrder(orderId: string) {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return database
      .prepare('SELECT id FROM orders WHERE id = ?')
      .all(orderId)
      .some((row) => row.id === orderId);
  } finally {
    database.close();
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('等待夹具自动清理超时');
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-run-fixtures-'));
  databasePath = path.join(root, 'fixtures.sqlite');
  const database = new DatabaseSync(databasePath);
  database.exec('CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT NOT NULL)');
  database.close();
  configureProviders([provider()]);
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Agent Run 夹具生命周期', () => {
  it('只接受命名空间匹配且仍处于 applied 状态的夹具账本', async () => {
    const fixtureId = await createFixture('run-namespace-a', 'order-namespace');
    assert.deepEqual(normalizeRunFixtureIds(root, [fixtureId], 'run-namespace-a'), [fixtureId]);
    assert.throws(
      () => normalizeRunFixtureIds(root, [fixtureId], ''),
      /必须提供 idempotencyKey 作为夹具命名空间/,
    );
    assert.throws(
      () => normalizeRunFixtureIds(root, [fixtureId], 'run-namespace-b'),
      /不属于当前任务的命名空间/,
    );
    await cleanupRunFixtures({
      root,
      run: { fixtureIds: [fixtureId] },
      reason: 'completed',
    });
  });

  it('成功、断言失败、超时和中断都复用同一账本清理路径', async () => {
    for (const reason of ['completed', 'assertion_failed', 'timeout', 'interrupted']) {
      const key = `run-reason-${reason}`;
      const orderId = `order-${reason}`;
      const fixtureId = await createFixture(key, orderId);
      const cleanup = await cleanupRunFixtures({
        root,
        run: { fixtureIds: [fixtureId] },
        reason,
      });
      assert.equal(cleanup?.clean, true);
      assert.equal(cleanup?.status, 'cleaned');
      assert.equal(cleanup?.reason, reason);
      assert.equal(cleanup?.unresolved, 0);
      assert.equal(hasOrder(orderId), false);
    }
  });

  it('清理失败保留 unresolved 与告警，恢复 Provider 后可手动补偿', async () => {
    const fixtureId = await createFixture('run-cleanup-failure', 'order-cleanup-failure');
    configureProviders([]);
    const failed = await cleanupRunFixtures({
      root,
      run: { fixtureIds: [fixtureId] },
      reason: 'completed',
    });
    assert.equal(failed?.status, 'cleanup_failed');
    assert.equal(failed?.clean, false);
    assert.equal(failed?.unresolved, 1);
    assert.ok(failed?.items[0].warnings.some((item) => item.code === 'resource_not_cleaned'));
    assert.equal(hasOrder('order-cleanup-failure'), true);

    configureProviders([provider()]);
    const retried = await cleanupRunFixtures({
      root,
      run: { fixtureIds: [fixtureId] },
      reason: 'manual_retry',
    });
    assert.equal(retried?.clean, true);
    assert.equal(hasOrder('order-cleanup-failure'), false);
  });

  it('服务重启发现 running 任务后自动标记中断并清理夹具', async () => {
    const key = 'run-interrupted';
    const fixtureId = await createFixture(key, 'order-interrupted');
    const runId = 'run-interrupted-test';
    const directory = path.join(root, '.lantern', 'local', 'case-execution', 'runs');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, `${runId}.json`),
      JSON.stringify({
        version: 1,
        id: runId,
        runId,
        idempotencyKey: key,
        kind: 'goal',
        goal: { title: '中断清理', text: '验证中断清理', acceptanceCriteria: [] },
        target: { url: 'https://example.test', authPath: '' },
        fixtureIds: [fixtureId],
        fixtureCleanup: null,
        status: 'running',
        seq: 1,
        events: [],
        createdAt: '2026-12-16T12:00:00.000Z',
        updatedAt: '2026-12-16T12:00:01.000Z',
      }),
    );

    assert.equal(recoverInterruptedRuns(root), 1);
    const interrupted = getRun(root, runId);
    assert.equal(interrupted.status, 'interrupted');
    await waitFor(() => !hasOrder('order-interrupted'));
    const cleaned = getRun(root, runId);
    assert.equal(cleaned.fixtureCleanup?.status, 'cleaned');
    assert.equal(cleaned.fixtureCleanup?.reason, 'interrupted');
    assert.ok(
      cleaned.events.some(
        (event: { type?: string; cleanupReason?: string }) =>
          event.type === 'fixture.cleanup' && event.cleanupReason === 'interrupted',
      ),
    );
  });
});
