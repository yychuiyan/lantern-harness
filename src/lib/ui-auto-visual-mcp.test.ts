import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

test('MCP 暴露视觉观察、锚点、基线、比较与按需读图工具', async () => {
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
          kind: body.kind,
          comparisonId: body.comparisonId,
          anchorId: body.anchorId,
          objectId: body.objectId,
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
        anchor: { id: 'anc_demo', signature: { version: 1, width: 180, height: 56 } },
        resolution: { matched: true, reason: '', coordinateActionAllowed: false },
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
      'lantern_uiauto_visual_anchor_capture',
      'lantern_uiauto_visual_anchor_resolve',
      'lantern_uiauto_visual_anchors',
      'lantern_uiauto_visual_anchor_prune',
      'lantern_uiauto_visual_object_capture',
      'lantern_uiauto_visual_object_compare',
      'lantern_uiauto_visual_objects',
      'lantern_uiauto_visual_object_prune',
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
    const imageTool = tools.tools.find((tool) => tool.name === 'lantern_uiauto_visual_image');
    assert.ok(
      (imageTool?.inputSchema as { properties?: Record<string, any> }).properties?.anchorId,
      '视觉图片工具必须支持锚点图片',
    );
    assert.ok(
      (imageTool?.inputSchema as { properties?: Record<string, any> }).properties?.objectId,
      '视觉图片工具必须支持对象图片',
    );

    await call('lantern_uiauto_visual_capture', {
      sessionId: 'session-1',
      key: 'orders/card',
      label: '订单卡片',
      clip: { x: 0, y: 0, width: 220, height: 90 },
      stepId: 'p1',
    });
    await call('lantern_uiauto_visual_anchor_capture', {
      sessionId: 'session-1',
      ref: 'pg1-d1-e3',
      key: 'orders/primary-button',
      stepId: 'p1',
    });
    await call('lantern_uiauto_visual_anchor_resolve', {
      sessionId: 'session-1',
      anchorId: 'anc_demo',
      scope: 'region',
      threshold: 0.88,
      margin: 0.05,
      regionPadding: 48,
      maxCandidates: 30,
    });
    await call('lantern_uiauto_visual_anchors', {
      sessionId: 'session-1',
      key: 'orders/primary-button',
      limit: 10,
    });
    await call('lantern_uiauto_visual_anchors', { anchorId: 'anc_demo' });
    await call('lantern_uiauto_visual_anchor_prune', {
      retainDays: 30,
      confirm: true,
    });
    await call('lantern_uiauto_visual_object_capture', {
      sessionId: 'session-1',
      ref: 'pg1-d1-e7',
      kindHint: 'chart',
      key: 'dashboard/sales-chart',
    });
    await call('lantern_uiauto_visual_object_compare', {
      baselineId: 'vobj_a',
      candidateId: 'vobj_b',
      threshold: 0.98,
    });
    await call('lantern_uiauto_visual_objects', {
      sessionId: 'session-1',
      key: 'dashboard/sales-chart',
      kind: 'chart',
      limit: 10,
    });
    await call('lantern_uiauto_visual_objects', { objectId: 'vobj_a' });
    await call('lantern_uiauto_visual_object_prune', {
      retainDays: 30,
      confirm: true,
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
    const anchorImageResult = await client.callTool({
      name: 'lantern_uiauto_visual_image',
      arguments: { anchorId: 'anc_demo', kind: 'anchor' },
    });
    assert.notEqual(anchorImageResult.isError, true, JSON.stringify(anchorImageResult));
    assert.equal(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/visual/image' &&
          call.body?.kind === 'anchor' &&
          call.body?.anchorId === 'anc_demo',
      ),
      true,
    );
    const objectImageResult = await client.callTool({
      name: 'lantern_uiauto_visual_image',
      arguments: { objectId: 'vobj_a', kind: 'object' },
    });
    assert.notEqual(objectImageResult.isError, true, JSON.stringify(objectImageResult));
    assert.equal(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/visual/image' &&
          call.body?.kind === 'object' &&
          call.body?.objectId === 'vobj_a',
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
          call.path === '/__tb_uiauto/agent/visual/object/capture' &&
          call.body?.ref === 'pg1-d1-e7' &&
          call.body?.kindHint === 'chart',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/visual/objects/compare' &&
          call.body?.baselineId === 'vobj_a' &&
          call.body?.candidateId === 'vobj_b',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path ===
            '/__tb_uiauto/visual/objects?sessionId=session-1&key=dashboard%2Fsales-chart&kind=chart&limit=10',
      ),
    );
    assert.ok(
      calls.some(
        (call) => call.method === 'GET' && call.path === '/__tb_uiauto/visual/objects/vobj_a',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/visual/objects/prune' &&
          call.body?.confirm === true,
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/agent/visual/anchor/capture' &&
          call.body?.ref === 'pg1-d1-e3',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/agent/visual/anchor/resolve' &&
          call.body?.anchorId === 'anc_demo' &&
          call.body?.threshold === 0.88 &&
          call.body?.scope === 'region',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path ===
            '/__tb_uiauto/visual/anchors?sessionId=session-1&key=orders%2Fprimary-button&limit=10',
      ),
    );
    assert.ok(
      calls.some(
        (call) => call.method === 'GET' && call.path === '/__tb_uiauto/visual/anchors/anc_demo',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/visual/anchors/prune' &&
          call.body?.confirm === true,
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
