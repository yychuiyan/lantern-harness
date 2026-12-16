import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { openQueueStore } from '../../builtin/queue/store.mjs';

let root = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-queue-'));
});

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function task(store: ReturnType<typeof openQueueStore>, overrides: Record<string, unknown>) {
  const idempotencyKey = String(overrides.idempotencyKey || `key-${Math.random()}`);
  return store.enqueueTask({
    kind: 'case_item',
    projectId: 'project-a',
    environment: 'test',
    requirements: {},
    resources: [],
    payload: {},
    ...overrides,
    idempotencyKey,
  });
}

describe('持久化队列内核', () => {
  it('幂等入队并跨 Store 重开保留任务与事件', () => {
    const store = openQueueStore(root);
    const first = task(store, {
      idempotencyKey: 'persist-1',
      payload: { caseId: 'TC-1' },
    });
    const repeated = task(store, {
      idempotencyKey: 'persist-1',
      payload: { caseId: 'TC-2' },
    });
    assert.equal(first.created, true);
    assert.equal(repeated.created, false);
    assert.equal(repeated.task.id, first.task.id);
    assert.equal(repeated.task.payload.caseId, 'TC-1');
    assert.equal(first.task.state, 'queued');
    assert.equal(first.task.eventSeq, 1);
    assert.equal(store.listEvents(first.task.id).length, 1);
    store.close();

    const reopened = openQueueStore(root);
    const persisted = reopened.getTask(first.task.id);
    assert.equal(persisted?.state, 'queued');
    assert.equal(persisted?.idempotencyKey, 'persist-1');
    assert.equal(reopened.listEvents(first.task.id)[0].type, 'task.enqueued');
    reopened.close();
  });

  it('只向能力匹配且未超过并发的 Worker 派发任务', () => {
    const store = openQueueStore(root);
    const now = new Date('2026-12-16T10:00:00.000Z');
    store.registerWorker(
      {
        workerId: 'worker-linux',
        capabilities: {
          browsers: ['chromium'],
          os: 'linux',
          projects: ['project-a'],
          credentials: ['qa-token'],
        },
        maxConcurrency: 1,
      },
      { now },
    );
    store.registerWorker(
      {
        workerId: 'worker-darwin',
        capabilities: {
          browsers: ['chromium'],
          os: 'darwin',
          projects: ['*'],
          credentials: ['*'],
        },
        maxConcurrency: 1,
      },
      { now },
    );
    const queued = task(store, {
      idempotencyKey: 'capability-1',
      requirements: {
        browsers: ['chromium'],
        os: ['linux'],
        projects: ['project-a'],
        credentials: ['qa-token'],
      },
      resources: ['project:project-a', 'account:qa'],
    });
    assert.equal(store.claimNext('worker-darwin', { now }), null);
    const claimed = store.claimNext('worker-linux', { now });
    assert.equal(claimed?.id, queued.task.id);
    assert.equal(claimed?.state, 'running');
    assert.equal(claimed?.attempts, 1);
    assert.ok(claimed?.leaseId.startsWith('lease_'));
    assert.equal(store.claimNext('worker-linux', { now }), null);
    store.close();
  });

  it('按资源键阻止相互冲突的任务并发，不同资源可并行', () => {
    const store = openQueueStore(root);
    const now = new Date('2026-12-16T11:00:00.000Z');
    store.registerWorker(
      {
        workerId: 'worker-multi',
        capabilities: { browsers: ['*'], os: 'linux', projects: ['*'], credentials: ['*'] },
        maxConcurrency: 3,
      },
      { now },
    );
    const first = task(store, {
      idempotencyKey: 'resource-a1',
      resources: ['environment:test', 'account:buyer'],
    });
    const conflicting = task(store, {
      idempotencyKey: 'resource-a2',
      resources: ['account:buyer'],
    });
    const parallel = task(store, {
      idempotencyKey: 'resource-b1',
      resources: ['environment:staging', 'account:seller'],
    });
    assert.equal(store.claimNext('worker-multi', { now })?.id, first.task.id);
    const secondClaim = store.claimNext('worker-multi', { now });
    assert.equal(secondClaim?.id, parallel.task.id);
    assert.equal(store.claimNext('worker-multi', { now }), null);
    assert.equal(store.getTask(conflicting.task.id)?.state, 'queued');
    store.completeTask(
      first.task.id,
      'worker-multi',
      store.getTask(first.task.id)!.leaseId,
      {
        state: 'succeeded',
        result: { ok: true },
      },
      { now },
    );
    assert.equal(store.claimNext('worker-multi', { now })?.id, conflicting.task.id);
    store.close();
  });

  it('租约心跳可续期并报告取消请求，Worker 必须显式确认取消', () => {
    const store = openQueueStore(root);
    const start = new Date('2026-12-16T12:00:00.000Z');
    store.registerWorker(
      {
        workerId: 'worker-lease',
        capabilities: { browsers: ['*'], os: 'linux', projects: ['*'], credentials: ['*'] },
      },
      { now: start },
    );
    const queued = task(store, { idempotencyKey: 'lease-1', resources: ['lease:1'] });
    const claimed = store.claimNext('worker-lease', { now: start, leaseMs: 5000 })!;
    const heartbeat = store.heartbeatLease(queued.task.id, 'worker-lease', claimed.leaseId, {
      now: new Date(start.getTime() + 3000),
      leaseMs: 5000,
    });
    assert.equal(heartbeat.cancelRequested, false);
    assert.equal(heartbeat.task.leaseExpiresAt, new Date(start.getTime() + 8000).toISOString());
    store.reportProgress(
      queued.task.id,
      'worker-lease',
      claimed.leaseId,
      { progress: 40, phase: 'checkout', message: '提交订单' },
      { now: new Date(start.getTime() + 4000) },
    );
    assert.equal(store.getTask(queued.task.id)?.progress, 40);
    const cancelling = store.requestCancel(
      queued.task.id,
      { reason: 'user stopped' },
      { now: new Date(start.getTime() + 4500) },
    );
    assert.equal(cancelling?.state, 'cancelling');
    const afterCancel = store.heartbeatLease(queued.task.id, 'worker-lease', claimed.leaseId, {
      now: new Date(start.getTime() + 5000),
    });
    assert.equal(afterCancel.cancelRequested, true);
    const cancelled = store.acknowledgeCancel(queued.task.id, 'worker-lease', claimed.leaseId, {
      now: new Date(start.getTime() + 5100),
    });
    assert.equal(cancelled?.state, 'cancelled');
    assert.ok(
      store.listEvents(queued.task.id).some((event) => event.type === 'task.cancel_requested'),
    );
    store.close();
  });

  it('过期租约自动回收，达到最大尝试次数后失败', () => {
    const store = openQueueStore(root);
    const start = new Date('2026-12-16T13:00:00.000Z');
    store.registerWorker(
      {
        workerId: 'worker-reclaim',
        capabilities: { browsers: ['*'], os: 'linux', projects: ['*'], credentials: ['*'] },
      },
      { now: start },
    );
    const queued = task(store, {
      idempotencyKey: 'reclaim-1',
      maxAttempts: 2,
      resources: ['reclaim:1'],
    });
    const first = store.claimNext('worker-reclaim', {
      now: start,
      leaseMs: 1000,
    })!;
    assert.equal(store.reclaimExpiredLeases({ now: new Date(start.getTime() + 2000) }), 1);
    assert.equal(store.getTask(queued.task.id)?.state, 'queued');
    assert.equal(store.getTask(queued.task.id)?.attempts, 1);

    const workerNow = new Date(start.getTime() + 2000);
    store.registerWorker(
      {
        workerId: 'worker-reclaim',
        capabilities: { browsers: ['*'], os: 'linux', projects: ['*'], credentials: ['*'] },
      },
      { now: workerNow },
    );
    const second = store.claimNext('worker-reclaim', {
      now: workerNow,
      leaseMs: 1000,
    })!;
    assert.equal(second.attempts, 2);
    assert.notEqual(second.leaseId, first.leaseId);
    store.reclaimExpiredLeases({ now: new Date(start.getTime() + 4000) });
    const failed = store.getTask(queued.task.id);
    assert.equal(failed?.state, 'failed');
    assert.equal(failed?.lastError, 'lease_expired');
    assert.ok(
      store.listEvents(queued.task.id).some((event) => event.type === 'task.lease_expired'),
    );
    assert.ok(store.listEvents(queued.task.id).some((event) => event.type === 'task.failed'));
    store.close();
  });

  it('拒绝明文凭证字段，取消排队任务，并支持 stale Worker 检测', () => {
    const store = openQueueStore(root);
    assert.throws(
      () =>
        task(store, {
          idempotencyKey: 'secret-1',
          payload: { password: 'plain-text' },
        }),
      /不允许包含凭证字段/,
    );
    const start = new Date('2026-12-16T14:00:00.000Z');
    store.registerWorker(
      {
        workerId: 'worker-stale',
        capabilities: { browsers: ['*'], os: 'linux', projects: ['*'], credentials: ['*'] },
      },
      { now: start },
    );
    const queued = task(store, { idempotencyKey: 'queued-cancel', resources: ['cancel:1'] });
    const cancelled = store.requestCancel(
      queued.task.id,
      { reason: 'no longer needed' },
      { now: start },
    );
    assert.equal(cancelled?.state, 'cancelled');
    const next = task(store, { idempotencyKey: 'stale-worker', resources: ['stale:1'] });
    assert.throws(
      () => store.claimNext('worker-stale', { now: new Date(start.getTime() + 31_000) }),
      (error: { code?: string }) => error.code === 'WORKER_STALE',
    );
    assert.equal(store.getTask(next.task.id)?.state, 'queued');
    store.close();
  });
});
