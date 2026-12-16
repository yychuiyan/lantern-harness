import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

test('MCP 将网络模拟规则传入托管 Agent，并开放模拟网路审计读取', async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, any> | null }> = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    const path = request.url || '/';
    calls.push({ method: request.method || 'GET', path, body });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (path === '/__tb_spaces') {
      response.end(JSON.stringify({ ok: true, activeId: 'space-1', spaces: [] }));
      return;
    }
    if (path === '/__tb_case_run/goals') {
      response.end(
        JSON.stringify({
          ok: true,
          run: {
            id: 'goal-network',
            kind: 'goal',
            status: 'running',
            idempotencyKey: body?.idempotencyKey,
            networkRules: body?.networkRules || [],
            fixtureIds: body?.fixtureIds || [],
            fixtureCleanup: { status: 'cleaned', clean: true, unresolved: 0 },
            seq: 1,
            events: [],
            createdAt: '2026-12-16T10:00:00.000Z',
            updatedAt: '2026-12-16T10:00:01.000Z',
          },
        }),
      );
      return;
    }
    if (path === '/__tb_uiauto/agent/network') {
      response.end(
        JSON.stringify({
          ok: true,
          requests: [],
          simulations: [
            {
              action: 'mock',
              simulated: true,
              matchedRuleId: 'mock-order',
            },
          ],
          simulationManifest: { simulated: true, counts: { mock: 1, block: 0, passthrough: 0 } },
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ ok: false, error: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  const client = new Client({ name: 'network-mcp-test', version: '1' });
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
  const rules = [
    {
      id: 'mock-order',
      match: { method: 'GET', resourceType: 'fetch', urlPattern: 'https://example.test/api/order' },
      action: 'mock',
      response: { status: 200, body: { status: 'paid' } },
    },
  ];
  try {
    await Promise.all([client.connect(clientTransport), mcp.connect(serverTransport)]);
    const tools = await client.listTools();
    const openTool = tools.tools.find((item) => item.name === 'lantern_uiauto_agent_open');
    assert.ok(
      (openTool?.inputSchema as { properties?: Record<string, unknown> }).properties?.networkRules,
    );
    const submit = await call('lantern_job_submit', {
      kind: 'agent_run',
      idempotencyKey: 'goal:network:1',
      goal: '核对订单金额',
      url: 'https://example.test/orders',
      networkRules: rules,
      fixtureIds: ['fxl_1'],
    });
    assert.equal(submit.job.id, 'job_agent_goal-network');
    assert.deepEqual(submit.job.resource.fixtureIds, ['fxl_1']);
    assert.equal(submit.job.resource.fixtureCleanup.status, 'cleaned');
    assert.deepEqual(
      calls.find((item) => item.path === '/__tb_case_run/goals')?.body?.networkRules,
      rules,
    );
    assert.deepEqual(calls.find((item) => item.path === '/__tb_case_run/goals')?.body?.fixtureIds, [
      'fxl_1',
    ]);
    const network = await call('lantern_uiauto_agent_network', { sessionId: 'session-1' });
    assert.equal(network.simulationManifest.simulated, true);
    assert.equal(network.simulations[0].matchedRuleId, 'mock-order');
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
