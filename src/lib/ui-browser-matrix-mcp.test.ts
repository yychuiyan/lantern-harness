import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

test('MCP 暴露浏览器矩阵配置、运行、查询、停止、比较与清理工具', async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, any> | null }> = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    const requestPath = request.url || '/';
    calls.push({ method: request.method || 'GET', path: requestPath, body });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (requestPath === '/__tb_uiauto/matrix/profiles') {
      response.end(JSON.stringify({ ok: true, profiles: [{ id: 'desktop-browsers' }] }));
      return;
    }
    if (requestPath === '/__tb_uiauto/matrix/runs' && request.method === 'POST') {
      response.end(JSON.stringify({ ok: true, run: { id: 'mx_demo', status: 'running' } }));
      return;
    }
    if (requestPath.startsWith('/__tb_uiauto/matrix/runs/') && requestPath.endsWith('/stop')) {
      response.end(JSON.stringify({ ok: true, stopped: true }));
      return;
    }
    if (requestPath.startsWith('/__tb_uiauto/matrix/runs/')) {
      response.end(JSON.stringify({ ok: true, run: { id: 'mx_demo', status: 'partial' } }));
      return;
    }
    if (requestPath.startsWith('/__tb_uiauto/matrix/runs')) {
      response.end(JSON.stringify({ ok: true, runs: [{ id: 'mx_demo' }], total: 1 }));
      return;
    }
    if (requestPath === '/__tb_uiauto/matrix/prune') {
      response.end(JSON.stringify({ ok: true, removed: 1 }));
      return;
    }
    response.end(JSON.stringify({ ok: true, comparison: { summary: { regressedTests: 0 } } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  const client = new Client({ name: 'matrix-mcp-test', version: '1' });
  const mcp = createLanternMcpServer({
    apiBase: `http://127.0.0.1:${address.port}`,
    version: 'test',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return result.structuredContent as Record<string, any>;
  };
  try {
    await Promise.all([client.connect(clientTransport), mcp.connect(serverTransport)]);
    const tools = await client.listTools();
    const expected = [
      'lantern_uiauto_matrix_profiles',
      'lantern_uiauto_matrix_run',
      'lantern_uiauto_matrix_runs',
      'lantern_uiauto_matrix_get',
      'lantern_uiauto_matrix_stop',
      'lantern_uiauto_matrix_compare',
      'lantern_uiauto_matrix_prune',
    ];
    for (const name of expected) {
      assert.ok(
        tools.tools.some((tool) => tool.name === name),
        `缺少 ${name}`,
      );
    }
    const runTool = tools.tools.find((tool) => tool.name === 'lantern_uiauto_matrix_run');
    assert.ok(
      (runTool?.inputSchema as { properties?: Record<string, unknown> }).properties?.targets,
      '矩阵运行必须允许显式 targets',
    );

    await call('lantern_uiauto_matrix_profiles');
    await call('lantern_uiauto_matrix_run', {
      projectId: 'project-1',
      file: 'tests/responsive.spec.ts',
      targets: [
        {
          id: 'mobile',
          browser: 'chromium',
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
          colorScheme: 'dark',
        },
      ],
      timeoutMs: 60_000,
    });
    await call('lantern_uiauto_matrix_runs', {
      projectId: 'project-1',
      status: 'partial',
      limit: 10,
      offset: 0,
    });
    await call('lantern_uiauto_matrix_get', { runId: 'mx_demo' });
    await call('lantern_uiauto_matrix_stop', { runId: 'mx_demo' });
    await call('lantern_uiauto_matrix_compare', {
      baseline: 'mx_base',
      candidate: 'mx_demo',
    });
    await call('lantern_uiauto_matrix_prune', {
      retainDays: 30,
      confirm: true,
    });

    assert.ok(
      calls.some(
        (request) =>
          request.method === 'POST' &&
          request.path === '/__tb_uiauto/matrix/runs' &&
          request.body?.targets?.[0]?.viewport?.width === 390 &&
          request.body?.targets?.[0]?.isMobile === true,
      ),
    );
    assert.ok(
      calls.some(
        (request) =>
          request.method === 'GET' &&
          request.path ===
            '/__tb_uiauto/matrix/runs?projectId=project-1&status=partial&limit=10&offset=0',
      ),
    );
    assert.ok(
      calls.some(
        (request) =>
          request.method === 'GET' && request.path === '/__tb_uiauto/matrix/runs/mx_demo',
      ),
    );
    assert.ok(
      calls.some(
        (request) =>
          request.method === 'POST' && request.path === '/__tb_uiauto/matrix/runs/mx_demo/stop',
      ),
    );
    assert.ok(
      calls.some(
        (request) =>
          request.method === 'GET' &&
          request.path === '/__tb_uiauto/matrix/compare?baseline=mx_base&candidate=mx_demo',
      ),
    );
    assert.ok(
      calls.some(
        (request) =>
          request.method === 'POST' &&
          request.path === '/__tb_uiauto/matrix/prune' &&
          request.body?.confirm === true &&
          request.body?.retainDays === 30,
      ),
    );
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
