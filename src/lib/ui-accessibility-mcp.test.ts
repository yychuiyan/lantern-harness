import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

test('MCP 暴露无障碍扫描、审计查询与清理工具', async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, any> | null }> = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    const path = request.url || '/';
    calls.push({ method: request.method || 'GET', path, body });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (path === '/__tb_uiauto/agent/accessibility/scan') {
      response.end(
        JSON.stringify({
          ok: true,
          audit: {
            id: 'a11y_demo',
            status: 'issues',
            summary: { violations: 1, keyboardIssues: 1 },
          },
        }),
      );
      return;
    }
    if (path.startsWith('/__tb_uiauto/accessibility/audits/')) {
      response.end(JSON.stringify({ ok: true, audit: { id: 'a11y_demo', status: 'issues' } }));
      return;
    }
    if (path.startsWith('/__tb_uiauto/accessibility/audits')) {
      response.end(JSON.stringify({ ok: true, audits: [{ id: 'a11y_demo' }], total: 1 }));
      return;
    }
    response.end(JSON.stringify({ ok: true, removed: 0 }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  const client = new Client({ name: 'accessibility-mcp-test', version: '1' });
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
      'lantern_uiauto_accessibility_scan',
      'lantern_uiauto_accessibility_audits',
      'lantern_uiauto_accessibility_prune',
    ]) {
      assert.ok(
        tools.tools.some((tool) => tool.name === name),
        `缺少 ${name}`,
      );
    }
    const scanTool = tools.tools.find((tool) => tool.name === 'lantern_uiauto_accessibility_scan');
    assert.ok(
      (scanTool?.inputSchema as { properties?: Record<string, unknown> }).properties?.tags,
      '无障碍扫描必须允许配置 WCAG 标签',
    );

    await call('lantern_uiauto_accessibility_scan', {
      sessionId: 'session-1',
      stepId: 'p1',
      tags: ['wcag2aa', 'wcag21aa', 'wcag22aa'],
      includeBestPractices: false,
      keyboard: true,
      failOnImpact: 'serious',
      maxTabs: 60,
      maxViolations: 50,
      maxNodesPerViolation: 10,
    });
    await call('lantern_uiauto_accessibility_audits', {
      status: 'issues',
      sessionId: 'session-1',
      limit: 10,
    });
    await call('lantern_uiauto_accessibility_audits', { auditId: 'a11y_demo' });
    await call('lantern_uiauto_accessibility_prune', {
      retainDays: 30,
      confirm: true,
    });

    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/agent/accessibility/scan' &&
          call.body?.keyboard === true &&
          call.body?.tags?.includes('wcag22aa') &&
          call.body?.maxTabs === 60,
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path ===
            '/__tb_uiauto/accessibility/audits?status=issues&sessionId=session-1&limit=10',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' && call.path === '/__tb_uiauto/accessibility/audits/a11y_demo',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/accessibility/prune' &&
          call.body?.confirm === true &&
          call.body?.retainDays === 30,
      ),
    );
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
