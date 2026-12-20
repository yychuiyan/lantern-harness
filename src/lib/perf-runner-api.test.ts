import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import connect from 'connect';

import { __resetSpaceContext, ensureSpaceContext } from '../../builtin/session/space-context.mjs';
import { lhPerfTestingPlugin } from '../../lh-plugins/lh-perf-testing.mjs';
import { startLocalQueueWorker, stopLocalQueueWorker } from '../../lh-plugins/lh-queue.mjs';

async function jsonRequest(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; data: any }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  return { status: response.status, data: await response.json() };
}

async function startUpstream(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('上游服务没有端口');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startBridge(
  root: string,
): Promise<{ url: string; close: () => Promise<void>; activeRoot: string }> {
  __resetSpaceContext();
  const activeRoot = ensureSpaceContext(root);
  const app = connect();
  lhPerfTestingPlugin().configureServer({ middlewares: app });
  app.use((_request, response) => {
    response.statusCode = 404;
    response.end('not found');
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('桥接服务没有端口');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    activeRoot,
  };
}

function enablePlugin(root: string): void {
  const file = path.join(root, '.lantern', 'local', 'app.config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ plugins: { perfTesting: true } }), 'utf8');
}

function scenario(baseURL: string) {
  return {
    name: '健康接口固定并发',
    baseURL,
    target: { method: 'GET', url: '/health' },
    load: { concurrency: 2, durationSeconds: 1, rampUpSeconds: 0.1, maxRequests: 4 },
    thresholds: [
      { type: 'completedRequests', operator: 'equals', value: 4 },
      { type: 'errorRate', operator: 'equals', value: 0 },
    ],
  };
}

describe('性能测试执行 HTTP', () => {
  it('提供契约、预览、显式确认负载、提交和查询', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-perf-http-'));
    const upstream = await startUpstream();
    const bridge = await startBridge(root);
    enablePlugin(bridge.activeRoot);
    await startLocalQueueWorker(bridge.activeRoot, {
      pollIntervalMs: 20,
      leaseMs: 5000,
      heartbeatIntervalMs: 50,
    });
    try {
      const contract = await jsonRequest(`${bridge.url}/__tb_perf_runner/contract`);
      assert.equal(contract.status, 200);
      assert.equal(contract.data.contract.loadModel, 'fixed-concurrency');
      assert.equal(contract.data.contract.security.explicitLoadConfirmationRequired, true);
      assert.ok(contract.data.contract.thresholdTypes.includes('p95LatencyMs'));

      const preview = await jsonRequest(`${bridge.url}/__tb_perf_runner/preview`, {
        method: 'POST',
        body: JSON.stringify(scenario(upstream.url)),
      });
      assert.equal(preview.status, 200, JSON.stringify(preview.data));
      assert.equal(preview.data.scenario.load.concurrency, 2);

      const unconfirmed = await jsonRequest(`${bridge.url}/__tb_perf_runner/runs`, {
        method: 'POST',
        body: JSON.stringify({
          scenario: scenario(upstream.url),
          idempotencyKey: 'http-perf-unconfirmed',
        }),
      });
      assert.equal(unconfirmed.status, 400);
      assert.equal(unconfirmed.data.code, 'PERF_LOAD_CONFIRMATION_REQUIRED');

      const submitted = await jsonRequest(`${bridge.url}/__tb_perf_runner/runs`, {
        method: 'POST',
        body: JSON.stringify({
          scenario: scenario(upstream.url),
          confirmLoad: true,
          idempotencyKey: 'http-perf-run-1',
        }),
      });
      assert.equal(submitted.status, 201, JSON.stringify(submitted.data));
      assert.equal(submitted.data.run.status, 'queued');
      assert.equal(submitted.data.task.kind, 'perf_run');

      const runId = submitted.data.run.id;
      let run: any = null;
      for (let index = 0; index < 150; index += 1) {
        const detail = await jsonRequest(`${bridge.url}/__tb_perf_runner/runs/${runId}`);
        run = detail.data.run;
        if (['passed', 'failed', 'blocked', 'cancelled'].includes(run.status)) break;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      assert.equal(run.status, 'passed', JSON.stringify(run));
      assert.equal(run.metrics.completedRequests, 4);
      assert.equal(
        run.thresholds.every((item: any) => item.passed),
        true,
      );
      const list = await jsonRequest(`${bridge.url}/__tb_perf_runner/runs?status=passed`);
      assert.equal(list.data.runs.length, 1);
    } finally {
      await stopLocalQueueWorker(bridge.activeRoot, { abortInFlight: true });
      await bridge.close();
      await upstream.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('插件关闭时健康检查可见，但预览和负载提交被拒绝', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-perf-off-'));
    const bridge = await startBridge(root);
    try {
      const health = await jsonRequest(`${bridge.url}/__tb_perf_runner/health`);
      assert.equal(health.data.enabled, false);
      const blocked = await jsonRequest(`${bridge.url}/__tb_perf_runner/preview`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.data.code, 'PERF_TESTING_DISABLED');
    } finally {
      await bridge.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
