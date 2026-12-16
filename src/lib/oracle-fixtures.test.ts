import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  cleanupFixtureLedger,
  createFixtureIdFactory,
  createFixtureLedger,
  createFixtureNamespace,
  registerFixtureResource,
  restoreFixtureLedger,
} from '../../builtin/oracle/fixtures.mjs';

function buildLedger() {
  const namespace = createFixtureNamespace({
    projectId: '订单中心',
    runId: 'run-2026-12-16-001',
  });
  return {
    namespace,
    ledger: createFixtureLedger({ namespace }, new Date('2026-12-16T08:00:00.000Z')),
  };
}

describe('测试数据命名空间与清理账本', () => {
  it('生成跨中文项目和运行唯一、可安全落库的命名空间与资源 ID', () => {
    const first = createFixtureNamespace({ projectId: '订单中心', runId: '运行 1' });
    const second = createFixtureNamespace({ projectId: '订单中心', runId: '运行 2' });
    assert.match(first.name, /^lt_[a-z0-9_]+$/);
    assert.notEqual(first.name, second.name);
    const ids = createFixtureIdFactory(first);
    assert.notEqual(ids.next('order'), ids.next('order'));
    assert.match(ids.next('payment', '首笔 订单'), /^fx_[a-z0-9_]+$/);
    assert.equal(ids.position(), 3);
  });

  it('清理按登记逆序执行，成功后形成可审计摘要', async () => {
    const { ledger } = buildLedger();
    const cleanupCalls: string[] = [];
    for (const name of ['parent', 'child', 'leaf']) {
      registerFixtureResource(ledger, {
        providerId: 'orders-db',
        resourceType: 'order',
        resourceId: name,
        cleanup: {
          action: 'sql',
          providerId: 'orders-db',
          target: { statement: 'deleteFixtures', resource: name },
        },
      });
    }
    const summary = await cleanupFixtureLedger(ledger, {
      cleanup: async (action: { target: { resource: string } }) => {
        cleanupCalls.push(action.target.resource);
      },
      now: () => new Date('2026-12-16T08:01:00.000Z'),
    });
    assert.deepEqual(cleanupCalls, ['leaf', 'child', 'parent']);
    assert.equal(summary.clean, true);
    assert.equal(summary.succeeded, 3);
    assert.equal(summary.unresolved, 0);
    assert.deepEqual(
      ledger.entries.map((entry: { status: string }) => entry.status),
      ['succeeded', 'succeeded', 'succeeded'],
    );
  });

  it('单项失败或超时不会阻止其他资源清理，并可执行补偿动作', async () => {
    const { ledger } = buildLedger();
    registerFixtureResource(ledger, {
      providerId: 'orders-api',
      resourceType: 'order',
      resourceId: 'ORD-1',
      cleanup: { action: 'http', providerId: 'orders-api', target: { id: 'ORD-1' } },
      compensation: {
        action: 'http',
        providerId: 'orders-api',
        target: { id: 'ORD-1', cancel: true },
      },
    });
    registerFixtureResource(ledger, {
      providerId: 'orders-db',
      resourceType: 'row',
      resourceId: 'ROW-1',
      cleanup: { action: 'sql', providerId: 'orders-db', target: { id: 'ROW-1' } },
    });
    const calls: string[] = [];
    const summary = await cleanupFixtureLedger(ledger, {
      timeoutMs: 15,
      maxAttempts: 1,
      cleanup: async (action: { action: string; target: { id: string } }) => {
        calls.push(`cleanup:${action.target.id}`);
        if (action.target.id === 'ORD-1') throw new Error('接口暂时不可用');
      },
      compensate: async (action: { target: { id: string } }) => {
        calls.push(`compensate:${action.target.id}`);
      },
    });
    assert.deepEqual(calls, ['cleanup:ROW-1', 'cleanup:ORD-1', 'compensate:ORD-1']);
    assert.equal(summary.clean, true);
    assert.equal(summary.compensated, 1);
    assert.equal(summary.succeeded, 1);
    assert.equal(ledger.entries[0].status, 'compensated');
    assert.equal(ledger.entries[0].lastError.class, 'cleanup_failed');
  });

  it('清理失败会留下不可清理告警，重复执行可继续重试', async () => {
    const { ledger } = buildLedger();
    registerFixtureResource(ledger, {
      providerId: 'orders-db',
      resourceType: 'row',
      resourceId: 'ROW-9',
      cleanup: { action: 'sql', providerId: 'orders-db', target: { id: 'ROW-9' } },
    });
    let fail = true;
    const first = await cleanupFixtureLedger(ledger, {
      maxAttempts: 2,
      cleanup: async () => {
        if (fail) {
          fail = false;
          throw new Error('锁等待失败');
        }
      },
    });
    assert.equal(first.clean, false);
    assert.equal(first.failed, 1);
    assert.equal(first.warnings[0].code, 'resource_not_cleaned');
    const second = await cleanupFixtureLedger(ledger, {
      maxAttempts: 2,
      cleanup: async () => {},
    });
    assert.equal(second.clean, true);
    assert.equal(ledger.entries[0].attempts, 2);
  });

  it('执行器中断后保存待清理状态，恢复时重放 running 项', async () => {
    const { ledger } = buildLedger();
    registerFixtureResource(ledger, {
      providerId: 'orders-db',
      resourceType: 'row',
      resourceId: 'ROW-2',
      cleanup: { action: 'sql', providerId: 'orders-db', target: { id: 'ROW-2' } },
    });
    const controller = new AbortController();
    controller.abort();
    const interrupted = await cleanupFixtureLedger(ledger, {
      signal: controller.signal,
      cleanup: async () => {},
    });
    assert.equal(interrupted.clean, false);
    assert.equal(interrupted.blocked, 1);
    assert.equal(ledger.entries[0].status, 'blocked');
    assert.equal(ledger.entries[0].lastError.class, 'execution_interrupted');

    const snapshot = JSON.parse(JSON.stringify(ledger));
    snapshot.entries[0].status = 'running';
    const restored = restoreFixtureLedger(snapshot);
    assert.equal(restored.entries[0].status, 'pending');
    assert.equal(restored.entries[0].lastError.class, 'execution_interrupted');
  });
});
