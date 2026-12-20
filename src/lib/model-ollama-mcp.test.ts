import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

test('MCP 暴露脱敏模型能力与本地健康状态', async () => {
  const calls: string[] = [];
  const server = http.createServer((_request, response) => {
    calls.push(_request.url || '/');
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.end(
      JSON.stringify({
        ok: true,
        contractVersion: 1,
        active: {
          id: 'p_local',
          providerType: 'ollama',
          model: 'qwen3:8b',
          host: 'http://127.0.0.1:11434',
        },
        health: { status: 'ready', checked: true, version: '0.12.3' },
        secretsReturned: false,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  const client = new Client({ name: 'model-status-mcp-test', version: '1' });
  const mcp = createLanternMcpServer({
    apiBase: `http://127.0.0.1:${address.port}`,
    version: 'test',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(clientTransport), mcp.connect(serverTransport)]);
    const tools = await client.listTools();
    const tool = tools.tools.find((item) => item.name === 'lantern_model_status');
    assert.ok(tool, '缺少 lantern_model_status');
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.ok((tool.inputSchema as { properties?: Record<string, unknown> }).properties?.probe);
    const result = await client.callTool({
      name: 'lantern_model_status',
      arguments: { probe: false },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const data = result.structuredContent as Record<string, any>;
    assert.equal(data.active.providerType, 'ollama');
    assert.equal(data.health.status, 'ready');
    assert.equal(data.secretsReturned, false);
    assert.ok(calls.some((path) => path === '/__tb_config/model-status?probe=0'));
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
