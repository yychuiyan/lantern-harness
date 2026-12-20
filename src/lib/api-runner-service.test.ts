import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { getQueueTask } from '../../builtin/queue/client.mjs';
import { startLocalQueueWorker, stopLocalQueueWorker } from '../../lh-plugins/lh-queue.mjs';
import {
  cancelApiRun,
  getApiRun,
  listApiRuns,
  submitApiRun,
} from '../../lh-plugins/api-testing/service.mjs';

async function startService(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/ping') {
      response.end(JSON.stringify({ ok: true, token: 'response-secret-789' }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function waitForRun(
  root: string,
  runId: string,
  statuses: string[],
  timeoutMs = 10_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    const run = getApiRun(root, runId);
    last = run;
    if (statuses.includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(
    `等待 API 运行状态超时：${statuses.join(' / ')}；最后状态 ${JSON.stringify(last)}`,
  );
}

describe('API 运行队列集成', () => {
  it('持久化 api_run 任务，执行后返回通过结果且不保存环境变量秘密', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-api-runner-'));
    const service = await startService();
    fs.writeFileSync(path.join(root, '.env'), 'API_TOKEN=env-secret-token-123\n');
    await startLocalQueueWorker(root, {
      pollIntervalMs: 20,
      leaseMs: 5000,
      heartbeatIntervalMs: 50,
      maxConcurrency: 1,
    });
    try {
      const submitted = submitApiRun(root, {
        idempotencyKey: 'api-run-service-test',
        scenario: {
          name: 'Ping API',
          baseURL: service.url,
          requests: [
            {
              id: 'ping',
              url: '/api/ping',
              headers: { Authorization: 'Bearer {{env:API_TOKEN}}' },
              assertions: [
                { type: 'status', expected: 200 },
                { type: 'json', path: '$.ok', expected: true },
                { type: 'json', path: '$.token', operator: 'exists' },
              ],
              extract: { returnedToken: '$.token' },
            },
          ],
        },
      });
      assert.equal(submitted.task.kind, 'api_run');
      assert.equal(submitted.task.state, 'queued');
      assert.ok(submitted.task.resources.includes(`api-origin:${new URL(service.url).origin}`));
      const run = await waitForRun(root, submitted.run.id, ['passed']);
      assert.equal(run.status, 'passed');
      assert.equal(run.summary.passed, 1);
      assert.equal(run.steps[0].httpStatus, 200);
      assert.equal(
        run.steps[0].assertions.every((item: any) => item.passed),
        true,
      );

      const task = getQueueTask(root, submitted.task.id);
      assert.equal(task?.state, 'succeeded');
      assert.equal(task?.result?.status, 'passed');
      assert.equal(task?.result?.runId, run.id);
      const persisted = fs.readFileSync(
        path.join(root, '.lantern', 'local', 'api-runner', 'runs', `${run.id}.json`),
        'utf8',
      );
      assert.equal(persisted.includes('env-secret-token-123'), false);
      assert.equal(persisted.includes('response-secret-789'), false);
      assert.match(persisted, /\[redacted\]/);

      const duplicate = submitApiRun(root, {
        idempotencyKey: 'api-run-service-test',
        scenario: {
          baseURL: service.url,
          requests: [{ url: '/api/ping', assertions: [{ type: 'status', expected: 200 }] }],
        },
      });
      assert.equal(duplicate.duplicate, true);
      assert.equal(duplicate.run.id, run.id);
      assert.equal(duplicate.task?.id, submitted.task.id);
      assert.equal(listApiRuns(root).length, 1);
    } finally {
      await stopLocalQueueWorker(root, { abortInFlight: true });
      await service.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('排队阶段可取消，并在运行查询中收敛为 cancelled', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-api-cancel-'));
    try {
      const submitted = submitApiRun(root, {
        idempotencyKey: 'api-run-cancel-test',
        scenario: {
          baseURL: 'http://127.0.0.1:65534',
          requests: [
            {
              id: 'waiting',
              url: '/waiting',
              assertions: [{ type: 'status', expected: 200 }],
            },
          ],
        },
      });
      assert.equal(submitted.run.status, 'queued');
      const cancelling = cancelApiRun(root, submitted.run.id);
      assert.ok(['cancelling', 'cancelled'].includes(cancelling.status));
      const settled = getApiRun(root, submitted.run.id);
      assert.equal(settled.status, 'cancelled');
      assert.match(settled.error, /取消/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('运行中的请求收到取消后中止网络请求并保留 cancelled 状态', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-api-running-cancel-'));
    const server = http.createServer((_request, _response) => {
      // 故意保持连接，验证队列取消能中止正在等待的 fetch。
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('慢接口服务没有端口');
    const baseURL = `http://127.0.0.1:${address.port}`;
    await startLocalQueueWorker(root, {
      pollIntervalMs: 20,
      leaseMs: 5000,
      heartbeatIntervalMs: 50,
    });
    try {
      const submitted = submitApiRun(root, {
        idempotencyKey: 'api-run-running-cancel',
        scenario: {
          baseURL,
          requests: [
            {
              id: 'slow',
              url: '/slow',
              timeoutMs: 30_000,
              assertions: [{ type: 'status', expected: 200 }],
            },
          ],
        },
      });
      const running = await waitForRun(root, submitted.run.id, ['running'], 5000);
      assert.equal(running.status, 'running');
      cancelApiRun(root, submitted.run.id);
      const cancelled = await waitForRun(root, submitted.run.id, ['cancelled'], 5000);
      assert.equal(cancelled.status, 'cancelled');
      assert.match(cancelled.error, /停止/);
    } finally {
      await stopLocalQueueWorker(root, { abortInFlight: true });
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
