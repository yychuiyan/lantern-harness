import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

test('MCP 暴露受控视觉观察、基线、比较与按需读图工具', async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, any> | null }> = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    const path = request.url || '/';
    calls.push({ method: request.method || 'GET', path, body });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (path === '/__tb_uiauto/visual/image') {
      response.end(
        JSON.stringify({
          ok: true,
          kind: 'diff',
          comparisonId: body.comparisonId,
          mediaType: 'image/png',
          bytes: 5,
          sha256: 'a'.repeat(64),
          width: 220,
          height: 90,
          data: 'aGVsbG8=',
        }),
      );
      return;
    }
    response.end(
      JSON.stringify({
        ok: true,
        revision: 1,
        observation: { id: 'vis_demo', width: 220, height: 90 },
        baseline: { key: 'orders/card', observationId: 'vis_demo' },
        comparison: { id: 'cmp_demo', classification: 'content', status: 'different' },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  const client = new Client({ name: 'visual-mcp-test', version: '1' });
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
    for (const name of [
      'lantern_uiauto_visual_capture',
      'lantern_uiauto_visual_baselines',
      'lantern_uiauto_visual_baseline_get',
      'lantern_uiauto_visual_baseline_set',
      'lantern_uiauto_visual_baseline_delete',
      'lantern_uiauto_visual_compare',
      'lantern_uiauto_visual_comparisons',
      'lantern_uiauto_visual_image',
      'lantern_uiauto_visual_prune',
    ]) {
      assert.ok(
        tools.tools.some((tool) => tool.name === name),
        `缺少 ${name}`,
      );
    }
    const compareTool = tools.tools.find((tool) => tool.name === 'lantern_uiauto_visual_compare');
    assert.ok(
      (compareTool?.inputSchema as { properties?: Record<string, unknown> }).properties
        ?.ignoreRegions,
      '视觉比较必须支持忽略区域',
    );

    await call('lantern_uiauto_visual_capture', {
      sessionId: 'session-1',
      key: 'orders/card',
      label: '订单卡片',
      clip: { x: 0, y: 0, width: 220, height: 90 },
      stepId: 'p1',
    });
    await call('lantern_uiauto_visual_baselines');
    await call('lantern_uiauto_visual_baseline_get', { key: 'orders/card' });
    await call('lantern_uiauto_visual_baseline_set', {
      key: 'orders/card',
      observationId: 'vis_demo',
      expectedRevision: 0,
      actor: 'codex',
    });
    await call('lantern_uiauto_visual_compare', {
      key: 'orders/card',
      sessionId: 'session-1',
      ignoreRegions: [{ x: 20, y: 20, width: 40, height: 40, label: '时间' }],
      pixelThreshold: 20,
    });
    await call('lantern_uiauto_visual_baseline_delete', {
      key: 'orders/card',
      expectedRevision: 1,
    });
    await call('lantern_uiauto_visual_compare', {
      key: 'orders/card',
      actualVisualId: 'vis_actual',
    });
    await call('lantern_uiauto_visual_comparisons', {
      key: 'orders/card',
      status: 'different',
      classification: 'content',
      limit: 10,
    });
    await call('lantern_uiauto_visual_comparisons', { comparisonId: 'cmp_demo' });
    await call('lantern_uiauto_visual_prune', { retainDays: 30, confirm: true });

    const imageResult = await client.callTool({
      name: 'lantern_uiauto_visual_image',
      arguments: { comparisonId: 'cmp_demo', kind: 'diff' },
    });
    assert.notEqual(imageResult.isError, true, JSON.stringify(imageResult));
    assert.equal(
      (imageResult.content as Array<{ type: string; data?: string }>).some(
        (item) => item.type === 'image' && item.data === 'aGVsbG8=',
      ),
      true,
    );

    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/agent/visual/capture' &&
          call.body?.clip?.width === 220,
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/visual/baselines' &&
          call.body?.expectedRevision === 0,
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' && call.path === '/__tb_uiauto/visual/baselines/orders%2Fcard',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'DELETE' &&
          call.path === '/__tb_uiauto/visual/baselines/orders%2Fcard' &&
          call.body?.expectedRevision === 1,
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/agent/visual/compare' &&
          call.body?.ignoreRegions?.[0]?.label === '时间',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path ===
            '/__tb_uiauto/visual/comparisons?key=orders%2Fcard&status=different&classification=content&limit=10',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/visual/image' &&
          call.body?.forModel === true,
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/visual/prune' &&
          call.body?.confirm === true,
      ),
    );
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
