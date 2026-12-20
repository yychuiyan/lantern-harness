import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { getQueueTask } from '../../builtin/queue/client.mjs';
import { startLocalQueueWorker, stopLocalQueueWorker } from '../../lh-plugins/lh-queue.mjs';
import {
  cancelPerfRun,
  getPerfRun,
  listPerfRuns,
  submitPerfRun,
} from '../../lh-plugins/performance-testing/service.mjs';

async function startService(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((request, response) => {
    if (request.url === '/slow') return;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ ok: true, token: 'response-secret-perf-789' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function scenario(baseURL: string, overrides: Record<string, unknown> = {}) {
  return {
    name: 'Ping 性能',
    baseURL,
    target: {
      method: 'GET',
      url: '/ping',
      headers: { Authorization: 'Bearer {{env:PERF_TOKEN}}' },
    },
    load: {
      concurrency: 2,
      durationSeconds: 1,
      rampUpSeconds: 0.1,
      maxRequests: 4,
    },
    thresholds: [
      { type: 'completedRequests', operator: 'equals', value: 4 },
      { type: 'errorRate', operator: 'equals', value: 0 },
    ],
    ...overrides,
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
    const run = getPerfRun(root, runId);
    last = run;
    if (statuses.includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(
    `等待性能运行状态超时：${statuses.join(' / ')}；最后状态 ${JSON.stringify(last)}`,
  );
}

describe('性能运行队列集成', () => {
  it('拒绝未确认的负载，确认后持久化 perf_run 并返回确定性指标', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-perf-runner-'));
    const service = await startService();
    fs.writeFileSync(path.join(root, '.env'), 'PERF_TOKEN=env-secret-perf-123\n');
    await startLocalQueueWorker(root, {
      pollIntervalMs: 20,
      leaseMs: 5000,
      heartbeatIntervalMs: 50,
      maxConcurrency: 1,
    });
    try {
      assert.throws(
        () =>
          submitPerfRun(root, {
            idempotencyKey: 'perf-run-without-confirmation',
            scenario: scenario(service.url),
          }),
        (error: any) => error.code === 'PERF_LOAD_CONFIRMATION_REQUIRED',
      );
      const submitted = submitPerfRun(root, {
        idempotencyKey: 'perf-run-service-test',
        confirmLoad: true,
        scenario: scenario(service.url),
      });
      assert.equal(submitted.task.kind, 'perf_run');
      assert.equal(submitted.task.state, 'queued');
      assert.equal(submitted.task.maxAttempts, 1);
      assert.ok(submitted.task.resources.includes(`api-origin:${new URL(service.url).origin}`));

      const run = await waitForRun(root, submitted.run.id, ['passed']);
      assert.equal(run.status, 'passed');
      assert.equal(run.metrics.completedRequests, 4);
      assert.equal(run.metrics.successfulRequests, 4);
      assert.equal(run.metrics.errorRate, 0);
      assert.equal(
        run.thresholds.every((item: any) => item.passed),
        true,
      );
      assert.equal(run.progress.completedRequests, 4);
      assert.equal(run.secretsReturned, false);

      const task = getQueueTask(root, submitted.task.id);
      assert.equal(task?.state, 'succeeded');
      assert.equal(task?.result?.status, 'passed');
      assert.equal(task?.result?.runId, run.id);
      const persisted = fs.readFileSync(
        path.join(root, '.lantern', 'local', 'perf-runner', 'runs', `${run.id}.json`),
        'utf8',
      );
      assert.equal(persisted.includes('env-secret-perf-123'), false);
      assert.equal(persisted.includes('response-secret-perf-789'), false);

      const duplicate = submitPerfRun(root, {
        idempotencyKey: 'perf-run-service-test',
        confirmLoad: true,
        scenario: scenario(service.url),
      });
      assert.equal(duplicate.duplicate, true);
      assert.equal(duplicate.run.id, run.id);
      assert.equal(duplicate.task?.id, submitted.task.id);
      assert.equal(listPerfRuns(root).length, 1);
    } finally {
      await stopLocalQueueWorker(root, { abortInFlight: true });
      await service.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('运行中取消会中止请求并保存部分指标', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-perf-cancel-'));
    fs.writeFileSync(path.join(root, '.env'), 'PERF_TOKEN=env-secret-perf-cancel\n');
    const service = await startService();
    await startLocalQueueWorker(root, {
      pollIntervalMs: 20,
      leaseMs: 5000,
      heartbeatIntervalMs: 50,
      maxConcurrency: 1,
    });
    try {
      const submitted = submitPerfRun(root, {
        idempotencyKey: 'perf-run-running-cancel',
        confirmLoad: true,
        scenario: scenario(service.url, {
          target: { url: '/slow', timeoutMs: 30_000 },
          load: { concurrency: 1, durationSeconds: 10, rampUpSeconds: 0, maxRequests: 100 },
          thresholds: [{ type: 'completedRequests', operator: 'greater_than_or_equal', value: 1 }],
        }),
      });
      await waitForRun(root, submitted.run.id, ['running'], 5000);
      cancelPerfRun(root, submitted.run.id);
      const cancelled = await waitForRun(root, submitted.run.id, ['cancelled'], 5000);
      assert.equal(cancelled.status, 'cancelled');
      assert.match(cancelled.error, /取消/);
      assert.ok(cancelled.metrics.startedRequests >= 1);
      assert.ok(cancelled.metrics.abortedRequests >= 1);
    } finally {
      await stopLocalQueueWorker(root, { abortInFlight: true });
      await service.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('同一 origin 的 API 与性能负载通过资源键互斥', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-perf-lock-'));
    fs.writeFileSync(path.join(root, '.env'), 'PERF_TOKEN=env-secret-perf-lock\n');
    const service = await startService();
    await startLocalQueueWorker(root, {
      pollIntervalMs: 20,
      leaseMs: 5000,
      heartbeatIntervalMs: 50,
      maxConcurrency: 2,
    });
    try {
      const first = submitPerfRun(root, {
        idempotencyKey: 'perf-lock-first',
        confirmLoad: true,
        scenario: scenario(service.url, {
          target: { url: '/slow', timeoutMs: 30_000 },
          load: { concurrency: 1, durationSeconds: 10, rampUpSeconds: 0, maxRequests: 100 },
        }),
      });
      await waitForRun(root, first.run.id, ['running'], 5000);
      const second = submitPerfRun(root, {
        idempotencyKey: 'perf-lock-second',
        confirmLoad: true,
        scenario: scenario(service.url, {
          load: { concurrency: 1, durationSeconds: 1, rampUpSeconds: 0, maxRequests: 1 },
          thresholds: [{ type: 'completedRequests', operator: 'greater_than_or_equal', value: 1 }],
        }),
      });
      await new Promise((resolve) => setTimeout(resolve, 180));
      assert.equal(getPerfRun(root, second.run.id).status, 'queued');
      cancelPerfRun(root, first.run.id);
      await waitForRun(root, first.run.id, ['cancelled'], 5000);
      const completed = await waitForRun(root, second.run.id, ['passed'], 5000);
      assert.equal(completed.metrics.completedRequests, 1);
    } finally {
      await stopLocalQueueWorker(root, { abortInFlight: true });
      await service.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
