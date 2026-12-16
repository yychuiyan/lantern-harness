import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import connect from 'connect';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { openQueueStore } from '../../builtin/queue/store.mjs';
import {
  createHttpQueueTransport,
  createStoreQueueTransport,
} from '../../builtin/queue/transports.mjs';
import { createQueueWorker } from '../../builtin/queue/worker.mjs';
import { createLocalQueueRuntime } from '../../builtin/queue/local-runtime.mjs';
import { __resetSpaceContext, setActiveRoot } from '../../builtin/session/space-context.mjs';
import { lhQueuePlugin, QUEUE_API } from '../../lh-plugins/lh-queue.mjs';

let root = '';
const stores: Array<ReturnType<typeof openQueueStore>> = [];
const workers: Array<ReturnType<typeof createQueueWorker>> = [];
const servers: http.Server[] = [];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-queue-worker-'));
});

afterEach(async () => {
  await Promise.all(
    workers.splice(0).map((worker) => worker.stop({ abortInFlight: true }).catch(() => {})),
  );
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // 已关闭
    }
  }
  __resetSpaceContext();
  fs.rmSync(root, { recursive: true, force: true });
});

function enqueue(
  store: ReturnType<typeof openQueueStore>,
  idempotencyKey: string,
  overrides: Record<string, unknown> = {},
) {
  return store.enqueueTask({
    idempotencyKey,
    kind: 'custom',
    payload: { idempotencyKey },
    ...overrides,
  }).task;
}

async function waitUntil(condition: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('持久队列本地 Worker', () => {
  it('按最大并发领取任务并遵守资源互斥', async () => {
    const store = openQueueStore(root);
    stores.push(store);
    const first = enqueue(store, 'worker-1', {
      priority: 10,
      resources: ['account:buyer'],
    });
    const second = enqueue(store, 'worker-2', {
      priority: 9,
      resources: ['account:seller'],
    });
    const blocked = enqueue(store, 'worker-3', {
      priority: 8,
      resources: ['account:buyer'],
    });

    let active = 0;
    let maxActive = 0;
    const gates = new Map<string, () => void>();
    const started = new Set<string>();
    const worker = createQueueWorker({
      transport: createStoreQueueTransport(store),
      workerId: 'worker-local',
      capabilities: { browsers: ['*'], os: 'darwin', projects: ['*'], credentials: ['*'] },
      maxConcurrency: 2,
      pollIntervalMs: 30,
      leaseMs: 5000,
      heartbeatIntervalMs: 100,
      handlers: {
        custom: async (
          task: { id: string },
          context: {
            signal: AbortSignal;
            reportProgress: (value: Record<string, unknown>) => Promise<unknown>;
          },
        ) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          started.add(task.id);
          await context.reportProgress({ progress: 50, phase: 'working' });
          await new Promise<void>((resolve, reject) => {
            const abort = () => reject(context.signal.reason);
            context.signal.addEventListener('abort', abort, { once: true });
            gates.set(task.id, () => {
              context.signal.removeEventListener('abort', abort);
              resolve();
            });
          });
          active -= 1;
          return { result: { taskId: task.id } };
        },
      },
    });
    workers.push(worker);

    await worker.start();
    await waitUntil(() => started.size === 2, '两个不同资源任务开始');
    assert.equal(store.getTask(blocked.id)?.state, 'queued');
    assert.equal(store.getTask(first.id)?.state, 'running');
    assert.equal(store.getTask(second.id)?.state, 'running');

    gates.get(first.id)?.();
    await waitUntil(() => started.has(blocked.id), '冲突资源任务释放后开始');
    gates.get(second.id)?.();
    gates.get(blocked.id)?.();
    await worker.waitForIdle({ timeoutMs: 2000 });

    assert.equal(maxActive, 2);
    assert.equal(store.getTask(first.id)?.state, 'succeeded');
    assert.equal(store.getTask(second.id)?.state, 'succeeded');
    assert.equal(store.getTask(blocked.id)?.state, 'succeeded');
    assert.equal(store.getTask(first.id)?.progress, 100);
  });

  it('心跳获知取消后中止处理器并显式确认', async () => {
    const store = openQueueStore(root);
    stores.push(store);
    const task = enqueue(store, 'cancel-1');
    let handlerStarted = false;
    let aborted = false;
    const worker = createQueueWorker({
      transport: createStoreQueueTransport(store),
      workerId: 'worker-cancel',
      maxConcurrency: 1,
      pollIntervalMs: 25,
      leaseMs: 1000,
      heartbeatIntervalMs: 25,
      handlers: {
        custom: async (_task: unknown, context: { signal: AbortSignal }) => {
          handlerStarted = true;
          await new Promise<void>((_resolve, reject) => {
            context.signal.addEventListener(
              'abort',
              () => {
                aborted = true;
                reject(context.signal.reason);
              },
              { once: true },
            );
          });
        },
      },
    });
    workers.push(worker);

    await worker.start();
    await waitUntil(() => handlerStarted, '任务处理器开始');
    store.requestCancel(task.id, { reason: 'user cancelled' });
    await worker.waitForIdle({ timeoutMs: 2000 });

    assert.equal(aborted, true);
    assert.equal(store.getTask(task.id)?.state, 'cancelled');
    assert.ok(store.listEvents(task.id).some((event) => event.type === 'task.cancel_requested'));
  });

  it('Worker 只领取已注册执行器的任务类型，不误领其他通用任务', async () => {
    const store = openQueueStore(root);
    stores.push(store);
    const custom = enqueue(store, 'leave-custom', { priority: 20 });
    const planned = enqueue(store, 'take-plan', {
      kind: 'case_execution_plan',
      priority: 10,
      payload: { planId: 'plan-1' },
    });
    const worker = createQueueWorker({
      transport: createStoreQueueTransport(store),
      workerId: 'worker-kinds',
      maxConcurrency: 1,
      pollIntervalMs: 25,
      handlers: {
        case_execution_plan: async () => ({ result: { planned: true } }),
      },
    });
    workers.push(worker);

    await worker.start();
    await waitUntil(() => store.getTask(planned.id)?.state === 'succeeded', '已注册类型完成');
    assert.equal(store.getTask(custom.id)?.state, 'queued');
  });

  it('启动时回收过期租约，HTTP Worker 使用同一协议完成远程任务', async () => {
    const localStore = openQueueStore(root);
    stores.push(localStore);
    __resetSpaceContext();
    setActiveRoot(root);

    const app = connect();
    const plugin = lhQueuePlugin({ autoStart: false });
    const configure = plugin.configureServer as unknown as (target: {
      config: { root: string };
      middlewares: connect.Server;
    }) => void;
    configure({ config: { root }, middlewares: app });
    const server = http.createServer(app);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('测试服务器监听失败');

    const oldNow = new Date(Date.now() - 60_000);
    localStore.registerWorker(
      {
        workerId: 'worker-http',
        capabilities: { browsers: ['*'], os: 'darwin', projects: ['*'], credentials: ['*'] },
        maxConcurrency: 1,
      },
      { now: oldNow },
    );
    const task = enqueue(localStore, 'http-worker-1');
    const stale = localStore.claimNext('worker-http', {
      now: oldNow,
      leaseMs: 1000,
      workerTimeoutMs: 30_000,
    });
    assert.equal(stale?.state, 'running');
    assert.equal(stale?.attempts, 1);

    const worker = createQueueWorker({
      transport: createHttpQueueTransport({
        apiBase: `http://127.0.0.1:${address.port}`,
      }),
      workerId: 'worker-http',
      capabilities: { browsers: ['*'], os: 'darwin', projects: ['*'], credentials: ['*'] },
      maxConcurrency: 1,
      pollIntervalMs: 25,
      leaseMs: 5000,
      heartbeatIntervalMs: 100,
      handlers: {
        custom: async () => ({ result: { completedBy: 'http-worker' } }),
      },
    });
    workers.push(worker);

    await worker.start();
    await worker.waitForIdle({ timeoutMs: 2000 });
    const completed = localStore.getTask(task.id);
    assert.equal(completed?.state, 'succeeded');
    assert.equal(completed?.attempts, 2);
    assert.deepEqual(completed?.result, { completedBy: 'http-worker' });

    const overview = await (
      await fetch(`http://127.0.0.1:${address.port}${QUEUE_API}/overview`)
    ).json();
    assert.equal(overview.overview.counts.succeeded, 1);
  });

  it('本地运行时停止期间任务保持排队，重新启动后从同一 SQLite Store 继续执行', async () => {
    const store = openQueueStore(root);
    stores.push(store);
    const handled: string[] = [];
    const runtime = () =>
      createLocalQueueRuntime({
        root,
        maxConcurrency: 1,
        pollIntervalMs: 25,
        leaseMs: 1000,
        heartbeatIntervalMs: 50,
        handlers: {
          custom: async (task: { id: string }) => {
            handled.push(task.id);
            return { result: { handled: task.id } };
          },
        },
      });

    const firstRuntime = runtime();
    await Promise.all([firstRuntime.start(), firstRuntime.start()]);
    const firstTask = enqueue(store, 'runtime-before-stop');
    await waitUntil(() => store.getTask(firstTask.id)?.state === 'succeeded', '首轮任务完成');
    await firstRuntime.stop();

    const pending = enqueue(store, 'runtime-while-stopped');
    assert.equal(store.getTask(pending.id)?.state, 'queued');
    const restarted = runtime();
    await restarted.start();
    await waitUntil(() => store.getTask(pending.id)?.state === 'succeeded', '重启后积压完成');
    await restarted.stop();

    assert.deepEqual(handled, [firstTask.id, pending.id]);
    assert.deepEqual(store.getTask(pending.id)?.result, { handled: pending.id });
  });
});
