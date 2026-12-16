import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import connect from 'connect';
import { after, before, describe, it } from 'node:test';

import { __resetSpaceContext, setActiveRoot } from '../../builtin/session/space-context.mjs';
import { lhQueuePlugin, QUEUE_API } from '../../lh-plugins/lh-queue.mjs';

let root = '';
let apiBase = '';
let server: http.Server;

async function listen(instance: http.Server) {
  await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve));
  const address = instance.address();
  if (!address || typeof address === 'string') throw new Error('测试服务器监听失败');
  return address.port;
}

async function json<T>(
  route: string,
  init?: RequestInit,
): Promise<{ status: number; data: T & { ok?: boolean; error?: string } }> {
  const response = await fetch(`${apiBase}${route}`, init);
  const data = await response.json();
  return { status: response.status, data };
}

function post(body: unknown, route: string, headers: Record<string, string> = {}) {
  return json(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-queue-api-'));
  __resetSpaceContext();
  setActiveRoot(root);
  const app = connect();
  const plugin = lhQueuePlugin({ autoStart: false });
  const configure = plugin.configureServer as unknown as (target: {
    config: { root: string };
    middlewares: connect.Server;
  }) => void;
  configure({ config: { root }, middlewares: app });
  server = http.createServer(app);
  const port = await listen(server);
  apiBase = `http://127.0.0.1:${port}${QUEUE_API}`;
});

after(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  __resetSpaceContext();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('队列 HTTP 控制面', () => {
  it('配置允许本地 Worker 随服务自动启动，也可显式停止', async () => {
    const autoApp = connect();
    const autoHttp = http.createServer(autoApp);
    const plugin = lhQueuePlugin({
      autoStart: true,
      maxConcurrency: 1,
      pollIntervalMs: 25,
      heartbeatIntervalMs: 50,
      leaseMs: 1000,
    });
    const configure = plugin.configureServer as unknown as (target: {
      config: { root: string };
      middlewares: connect.Server;
      httpServer: http.Server;
    }) => void;
    configure({ config: { root }, middlewares: autoApp, httpServer: autoHttp });
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const status = await fetch(`${apiBase}/worker/local`).then((response) => response.json());
      if (status.worker?.started) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const status = await fetch(`${apiBase}/worker/local`).then((response) => response.json());
    assert.equal(status.worker.started, true);
    assert.equal(status.worker.maxConcurrency, 1);
    await post({ abortInFlight: true }, '/worker/local/stop');
  });

  it('默认本地 Worker 显式启停并可查询当前配置', async () => {
    const stopped = await json<{
      worker: { started: boolean; maxConcurrency: number };
    }>('/worker/local');
    assert.equal(stopped.status, 200);
    assert.equal(stopped.data.worker.started, false);

    const started = await post({ maxConcurrency: 3 }, '/worker/local/start');
    assert.equal(started.status, 200);
    const worker = (
      started.data as {
        worker: { started: boolean; maxConcurrency: number; workerId: string };
      }
    ).worker;
    assert.equal(worker.started, true);
    assert.equal(worker.maxConcurrency, 3);
    assert.match(worker.workerId, /^local-/);

    const status = await json<{
      worker: { started: boolean; maxConcurrency: number };
    }>('/worker/local');
    assert.equal(status.data.worker.started, true);
    assert.equal(status.data.worker.maxConcurrency, 3);

    const stoppedAgain = await post({ abortInFlight: true }, '/worker/local/stop');
    assert.equal(stoppedAgain.status, 200);
    assert.equal((stoppedAgain.data as { worker?: { started?: boolean } }).worker?.started, false);
  });

  it('支持 Worker 注册、幂等入队、领取、进度、取消和事件增量读取', async () => {
    const health = await json('/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    const registered = await post(
      {
        workerId: 'worker-local',
        capabilities: {
          browsers: ['chromium'],
          os: 'darwin',
          projects: ['project-a'],
          credentials: ['qa'],
        },
        maxConcurrency: 2,
      },
      '/workers/register',
    );
    assert.equal(registered.status, 200);
    assert.equal(registered.data.ok, true);

    const workerHeartbeat = await post({ workerId: 'worker-local' }, '/workers/heartbeat');
    assert.equal(workerHeartbeat.status, 200);
    const workers = await json<{ workers: Array<{ capabilities: { os: string } }> }>('/workers');
    assert.equal(workers.data.workers[0]?.capabilities.os, 'darwin');

    const taskInput = {
      idempotencyKey: 'api-task-1',
      kind: 'case_item',
      projectId: 'project-a',
      environment: 'test',
      role: 'buyer',
      build: '1.0.0',
      requirements: {
        browsers: ['chromium'],
        os: ['darwin'],
        projects: ['project-a'],
        credentials: ['qa'],
      },
      resources: ['environment:test'],
      payload: { caseId: 'TC-1' },
      priority: 8,
    };
    const created = await post(taskInput, '/tasks');
    assert.equal(created.status, 201);
    const taskId = String((created.data as { task?: { id?: string } }).task?.id || '');
    assert.ok(taskId);

    const repeated = await post(taskInput, '/tasks');
    assert.equal(repeated.status, 200);
    assert.equal((repeated.data as { created?: boolean }).created, false);
    assert.equal((repeated.data as { task?: { id?: string } }).task?.id, taskId);

    const claimed = await post({ workerId: 'worker-local', leaseMs: 5000 }, '/claims');
    assert.equal(claimed.status, 200);
    const task = (
      claimed.data as {
        task?: {
          id: string;
          state: string;
          leaseId: string;
          attempts: number;
        };
      }
    ).task;
    assert.equal(task?.id, taskId);
    assert.equal(task?.state, 'running');
    assert.equal(task?.attempts, 1);

    const heartbeat = await post(
      {
        workerId: 'worker-local',
        leaseId: task?.leaseId,
        leaseMs: 5000,
      },
      `/tasks/${encodeURIComponent(taskId)}/heartbeat`,
    );
    assert.equal(heartbeat.status, 200);
    assert.equal((heartbeat.data as { cancelRequested?: boolean }).cancelRequested, false);

    const progress = await post(
      {
        workerId: 'worker-local',
        leaseId: task?.leaseId,
        progress: 45,
        phase: 'checkout',
        message: '提交订单',
      },
      `/tasks/${encodeURIComponent(taskId)}/progress`,
    );
    assert.equal(progress.status, 200);
    assert.equal((progress.data as { task?: { progress?: number } }).task?.progress, 45);

    const cancel = await post(
      { reason: 'stop requested' },
      `/tasks/${encodeURIComponent(taskId)}/cancel`,
    );
    assert.equal(cancel.status, 200);
    assert.equal((cancel.data as { task?: { state?: string } }).task?.state, 'cancelling');

    const afterCancel = await post(
      { workerId: 'worker-local', leaseId: task?.leaseId },
      `/tasks/${encodeURIComponent(taskId)}/heartbeat`,
    );
    assert.equal((afterCancel.data as { cancelRequested?: boolean }).cancelRequested, true);

    const acknowledged = await post(
      { workerId: 'worker-local', leaseId: task?.leaseId },
      `/tasks/${encodeURIComponent(taskId)}/cancel-ack`,
    );
    assert.equal(acknowledged.status, 200);
    assert.equal((acknowledged.data as { task?: { state?: string } }).task?.state, 'cancelled');

    const events = await json<{ events: Array<{ seq: number; type: string }> }>(
      `/tasks/${encodeURIComponent(taskId)}/events?afterSeq=2&limit=50`,
    );
    assert.equal(events.status, 200);
    assert.ok(events.data.events.every((event) => event.seq > 2));
    assert.ok(events.data.events.some((event) => event.type === 'task.cancel_requested'));
    assert.ok(events.data.events.some((event) => event.type === 'task.cancelled'));

    const overview = await json<{ overview: { counts: { cancelled: number } } }>('/overview');
    assert.equal(overview.data.overview.counts.cancelled, 1);
  });

  it('拒绝凭证明文、跨站写入和不存在的任务', async () => {
    const sensitive = await post(
      {
        idempotencyKey: 'api-sensitive',
        kind: 'custom',
        payload: { password: 'must-not-store' },
      },
      '/tasks',
    );
    assert.equal(sensitive.status, 400);
    assert.match(sensitive.data.error || '', /凭证字段/);

    const crossSite = await post({ idempotencyKey: 'api-cross-site', kind: 'custom' }, '/tasks', {
      origin: 'https://example.invalid',
    });
    assert.equal(crossSite.status, 403);

    const missing = await json('/tasks/task_missing');
    assert.equal(missing.status, 404);
  });
});
