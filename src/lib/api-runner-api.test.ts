import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import connect from 'connect';

import { __resetSpaceContext, ensureSpaceContext } from '../../builtin/session/space-context.mjs';
import { lhApiTestingPlugin } from '../../lh-plugins/lh-api-testing.mjs';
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
  const server = http.createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/health') {
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not found' }));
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
  lhApiTestingPlugin().configureServer({ middlewares: app });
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
  fs.writeFileSync(file, JSON.stringify({ plugins: { apiTesting: true } }), 'utf8');
}

describe('API 测试执行 HTTP', () => {
  it('提供契约、预览、提交、查询和取消', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-api-http-'));
    const upstream = await startUpstream();
    const bridge = await startBridge(root);
    enablePlugin(bridge.activeRoot);
    await startLocalQueueWorker(bridge.activeRoot, {
      pollIntervalMs: 20,
      leaseMs: 5000,
      heartbeatIntervalMs: 50,
    });
    try {
      const contract = await jsonRequest(`${bridge.url}/__tb_api_runner/contract`);
      assert.equal(contract.status, 200);
      assert.equal(contract.data.contract.security.secretsPersisted, false);
      assert.ok(contract.data.contract.sample.requests.length >= 1);

      const scenario = {
        name: '健康检查',
        baseURL: upstream.url,
        requests: [
          {
            id: 'health',
            method: 'GET',
            url: '/api/health',
            assertions: [
              { type: 'status', expected: 200 },
              { type: 'json', path: '$.ok', expected: true },
            ],
          },
        ],
      };
      const preview = await jsonRequest(`${bridge.url}/__tb_api_runner/preview`, {
        method: 'POST',
        body: JSON.stringify(scenario),
      });
      assert.equal(preview.status, 200, JSON.stringify(preview.data));
      assert.equal(preview.data.scenario.requests[0].assertions.length, 2);

      const submitted = await jsonRequest(`${bridge.url}/__tb_api_runner/runs`, {
        method: 'POST',
        body: JSON.stringify({ scenario, idempotencyKey: 'http-api-run-1' }),
      });
      assert.equal(submitted.status, 201);
      assert.equal(submitted.data.run.status, 'queued');
      const runId = submitted.data.run.id;
      let run: any = null;
      for (let index = 0; index < 100; index += 1) {
        const detail = await jsonRequest(`${bridge.url}/__tb_api_runner/runs/${runId}`);
        run = detail.data.run;
        if (run.status === 'passed') break;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      assert.equal(run.status, 'passed', JSON.stringify(run));
      assert.equal(run.summary.passed, 1);
      const list = await jsonRequest(`${bridge.url}/__tb_api_runner/runs?status=passed`);
      assert.equal(list.data.runs.length, 1);
    } finally {
      await stopLocalQueueWorker(bridge.activeRoot, { abortInFlight: true });
      await bridge.close();
      await upstream.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('插件关闭时健康检查可见，但预览和运行被拒绝', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-api-off-'));
    const bridge = await startBridge(root);
    try {
      const health = await jsonRequest(`${bridge.url}/__tb_api_runner/health`);
      assert.equal(health.data.enabled, false);
      const blocked = await jsonRequest(`${bridge.url}/__tb_api_runner/preview`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.data.code, 'API_TESTING_DISABLED');
    } finally {
      await bridge.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
