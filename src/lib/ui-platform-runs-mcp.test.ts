import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

test('MCP 暴露原生平台持久运行、批次和取消工具并复用 API', async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, any> | null }> = [];
  const run = {
    id: 'pr_1',
    jobId: 'job_task_task_1',
    queueTaskId: 'task_1',
    status: 'queued',
    caseKey: 'orders',
    target: { implementation: 'appium', platform: 'native-app' },
    steps: [],
    evidence: [],
    cleanup: null,
  };
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    const path = request.url || '/';
    calls.push({ method: request.method || 'GET', path, body });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (path === '/__tb_uiauto/platform-runs/preview') {
      response.end(
        JSON.stringify({
          ok: true,
          target: run.target,
          caseKey: run.caseKey,
          caseId: 'platform:appium:orders',
          plan: [],
        }),
      );
      return;
    }
    if (path === '/__tb_uiauto/platform-runs' && request.method === 'POST') {
      response.end(JSON.stringify({ ok: true, run, task: { id: 'task_1', kind: 'platform_run' } }));
      return;
    }
    if (path === '/__tb_uiauto/platform-runs/pr_1') {
      response.end(JSON.stringify({ ok: true, run }));
      return;
    }
    if (path === '/__tb_uiauto/platform-runs/pr_1/cancel') {
      response.end(JSON.stringify({ ok: true, run: { ...run, status: 'cancelling' } }));
      return;
    }
    if (path === '/__tb_uiauto/platform-batches' && request.method === 'POST') {
      response.end(
        JSON.stringify({
          ok: true,
          batch: { id: 'pb_1', status: 'queued', summary: { total: 1 }, items: [] },
          duplicate: false,
        }),
      );
      return;
    }
    if (path === '/__tb_uiauto/platform-batches/pb_1') {
      response.end(
        JSON.stringify({
          ok: true,
          batch: { id: 'pb_1', status: 'completed', summary: { total: 1, passed: 1 }, items: [] },
        }),
      );
      return;
    }
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  const client = new Client({ name: 'platform-runs-mcp-test', version: '1' });
  const mcp = createLanternMcpServer({
    apiBase: `http://127.0.0.1:${address.port}`,
    version: 'test',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return result.structuredContent as Record<string, any>;
  };
  try {
    await Promise.all([client.connect(clientTransport), mcp.connect(serverTransport)]);
    const tools = await client.listTools();
    for (const name of [
      'lantern_uiauto_platform_run_preview',
      'lantern_uiauto_platform_run_submit',
      'lantern_uiauto_platform_run_list',
      'lantern_uiauto_platform_run_get',
      'lantern_uiauto_platform_run_cancel',
      'lantern_uiauto_platform_batch_preview',
      'lantern_uiauto_platform_batch_submit',
      'lantern_uiauto_platform_batch_list',
      'lantern_uiauto_platform_batch_get',
      'lantern_uiauto_platform_batch_cancel',
    ]) {
      assert.ok(
        tools.tools.some((tool) => tool.name === name),
        `缺少 ${name}`,
      );
    }
    const target = { implementation: 'appium', serverUrl: 'http://127.0.0.1:4723' };
    const plan = [
      {
        id: 'input',
        type: 'action',
        action: 'input',
        locator: { strategy: 'accessibility id', value: 'phone' },
        textRef: 'env:LOGIN_PHONE',
      },
    ];
    const preview = await call('lantern_uiauto_platform_run_preview', {
      target,
      plan,
      caseKey: 'orders',
    });
    assert.equal(preview.caseId, 'platform:appium:orders');
    const submitted = await call('lantern_uiauto_platform_run_submit', {
      target,
      plan,
      caseKey: 'orders',
      idempotencyKey: 'platform-mcp-run',
    });
    assert.equal(submitted.run.jobId, 'job_task_task_1');
    const current = await call('lantern_uiauto_platform_run_get', { runId: 'pr_1' });
    assert.equal(current.run.id, 'pr_1');
    const cancelled = await call('lantern_uiauto_platform_run_cancel', { runId: 'pr_1' });
    assert.equal(cancelled.run.status, 'cancelling');
    await call('lantern_uiauto_platform_batch_submit', {
      target,
      cases: [{ caseKey: 'orders', plan }],
      idempotencyKey: 'platform-mcp-batch',
    });
    const batch = await call('lantern_uiauto_platform_batch_get', { batchId: 'pb_1' });
    assert.equal(batch.batch.status, 'completed');
    assert.equal(
      calls.some(
        (entry) =>
          entry.path === '/__tb_uiauto/platform-runs' &&
          entry.body?.plan?.[0]?.textRef === 'env:LOGIN_PHONE' &&
          !('text' in (entry.body?.plan?.[0] || {})),
      ),
      true,
    );
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
