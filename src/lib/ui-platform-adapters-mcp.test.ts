import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

test('MCP 暴露只读跨平台适配能力查询', async () => {
  const calls: Array<{ method: string; path: string }> = [];
  const server = http.createServer((request, response) => {
    const path = request.url || '/';
    calls.push({ method: request.method || 'GET', path });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (path.includes('adapterId=appium-native')) {
      response.end(
        JSON.stringify({
          ok: true,
          adapter: { id: 'appium-native', available: false, status: 'planned' },
        }),
      );
      return;
    }
    response.end(
      JSON.stringify({
        ok: true,
        contractVersion: 1,
        families: [{ id: 'native-app', available: false }],
        adapters: [{ id: 'appium-native', available: false }],
        summary: { executionWriteEnabled: false },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  const client = new Client({ name: 'platform-mcp-test', version: '1' });
  const mcp = createLanternMcpServer({
    apiBase: `http://127.0.0.1:${address.port}`,
    version: 'test',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = async (args: Record<string, unknown>) => {
    const result = await client.callTool({
      name: 'lantern_uiauto_platforms',
      arguments: args,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return result.structuredContent as Record<string, any>;
  };
  try {
    await Promise.all([client.connect(clientTransport), mcp.connect(serverTransport)]);
    const tools = await client.listTools();
    const tool = tools.tools.find((item) => item.name === 'lantern_uiauto_platforms');
    assert.ok(tool, '缺少 lantern_uiauto_platforms');
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.ok((tool.inputSchema as { properties?: Record<string, unknown> }).properties?.family);
    const matrix = await call({ family: 'native-app' });
    assert.equal(matrix.summary.executionWriteEnabled, false);
    const adapter = await call({ adapterId: 'appium-native' });
    assert.equal(adapter.adapter.available, false);
    assert.ok(
      calls.some(
        (request) =>
          request.method === 'GET' && request.path === '/__tb_uiauto/platforms?family=native-app',
      ),
    );
    assert.ok(
      calls.some(
        (request) =>
          request.method === 'GET' &&
          request.path === '/__tb_uiauto/platforms?adapterId=appium-native',
      ),
    );
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
