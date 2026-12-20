import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

function readBody(request: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve(text ? JSON.parse(text) : {});
    });
    request.on('error', reject);
  });
}

function qualityPlan(status = 'pending', recommendation = 'hold', signoffState = 'none') {
  return {
    id: '00000000-0000-4000-8000-000000000100',
    revision: 1,
    name: '发布质量门禁',
    target: { project: 'Lantern', build: 'build-1' },
    policy: {},
    items: [
      {
        id: '00000000-0000-4000-8000-000000000101',
        title: '发布说明',
        source: 'manual_check',
        refId: '00000000-0000-4000-8000-000000000101',
        required: true,
        manualState: 'pending',
        note: '',
      },
    ],
    evaluation: {
      digest: 'digest-passed',
      status,
      recommendation,
      passRate: status === 'passed' ? 1 : 0,
      counts: {},
      requiredCounts: {},
      items: [],
      gates: [],
      signoff: { state: signoffState },
    },
  };
}

test('MCP 暴露质量门禁计划、手工核对、评估、签核和趋势', async () => {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const server = http.createServer(async (request, response) => {
    const pathname = new URL(request.url || '/', 'http://local').pathname;
    const body = ['POST', 'PUT', 'PATCH'].includes(request.method || '')
      ? await readBody(request)
      : undefined;
    calls.push({ method: request.method || 'GET', path: request.url || '/', body });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (pathname === '/__tb_spaces') {
      response.end(JSON.stringify({ ok: true, activeId: 'space-1' }));
      return;
    }
    if (pathname === '/__tb_quality_gates/preview') {
      response.end(JSON.stringify({ ok: true, plan: { ...body, previewed: true } }));
      return;
    }
    if (pathname === '/__tb_quality_gates/plans' && request.method === 'POST') {
      response.end(
        JSON.stringify({
          ok: true,
          plan: qualityPlan(),
          duplicate: body.idempotencyKey === 'dup',
        }),
      );
      return;
    }
    if (pathname === '/__tb_quality_gates/plans') {
      response.end(
        JSON.stringify({
          ok: true,
          plans: [
            {
              id: '00000000-0000-4000-8000-000000000100',
              evaluation: { recommendation: 'go' },
            },
          ],
        }),
      );
      return;
    }
    if (pathname.endsWith('/manual-check')) {
      response.end(
        JSON.stringify({
          ok: true,
          plan: { ...qualityPlan('passed', 'hold'), revision: 2 },
        }),
      );
      return;
    }
    if (pathname.endsWith('/evaluate')) {
      response.end(JSON.stringify({ ok: true, plan: qualityPlan('passed', 'hold') }));
      return;
    }
    if (pathname.endsWith('/signoff')) {
      response.end(JSON.stringify({ ok: true, plan: qualityPlan('passed', 'go', 'approved') }));
      return;
    }
    if (pathname === '/__tb_quality_gates/plans/00000000-0000-4000-8000-000000000100') {
      response.end(JSON.stringify({ ok: true, plan: qualityPlan('passed', 'go', 'approved') }));
      return;
    }
    if (pathname === '/__tb_quality_gates/trends') {
      response.end(
        JSON.stringify({
          ok: true,
          project: 'Lantern',
          trend: { total: 1, byRecommendation: { go: 1, no_go: 0, hold: 0 } },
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
  const client = new Client({ name: 'quality-gates-mcp-test', version: '1' });
  const mcp = createLanternMcpServer({
    apiBase: `http://127.0.0.1:${address.port}`,
    version: 'test',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const plan = {
    name: '发布质量门禁',
    items: [{ title: '手工核对', source: 'manual_check', required: true }],
    policy: {},
  };
  try {
    await Promise.all([client.connect(clientTransport), mcp.connect(serverTransport)]);
    const tools = await client.listTools();
    for (const name of [
      'lantern_quality_plan_preview',
      'lantern_quality_plan_create',
      'lantern_quality_plan_update',
      'lantern_quality_plan_list',
      'lantern_quality_plan_get',
      'lantern_quality_manual_check',
      'lantern_quality_evaluate',
      'lantern_quality_signoff',
      'lantern_quality_trend',
    ]) {
      assert.ok(
        tools.tools.some((tool) => tool.name === name),
        `缺少 ${name}`,
      );
    }

    const preview = await client.callTool({
      name: 'lantern_quality_plan_preview',
      arguments: { plan },
    });
    assert.equal((preview.structuredContent as any)?.plan?.previewed, true);

    const created = await client.callTool({
      name: 'lantern_quality_plan_create',
      arguments: { plan, idempotencyKey: 'quality-mcp-create' },
    });
    assert.notEqual(created.isError, true, JSON.stringify(created));
    const planId = (created.structuredContent as any).plan.id;
    const manualId = (created.structuredContent as any).plan.items[0].id;

    const checked = await client.callTool({
      name: 'lantern_quality_manual_check',
      arguments: {
        planId,
        itemId: manualId,
        expectedRevision: 1,
        manualState: 'passed',
        note: '已核对发布说明',
      },
    });
    assert.equal((checked.structuredContent as any)?.plan?.evaluation?.status, 'passed');

    const evaluated = await client.callTool({
      name: 'lantern_quality_evaluate',
      arguments: { planId },
    });
    assert.equal((evaluated.structuredContent as any)?.plan?.evaluation?.recommendation, 'hold');

    const unconfirmed = await client.callTool({
      name: 'lantern_quality_signoff',
      arguments: {
        planId,
        expectedRevision: 2,
        expectedEvaluationDigest: 'digest-passed',
        decision: 'approved',
        comment: '确认发布',
        confirmRelease: false,
      },
    });
    assert.equal(unconfirmed.isError, true);

    const signed = await client.callTool({
      name: 'lantern_quality_signoff',
      arguments: {
        planId,
        expectedRevision: 2,
        expectedEvaluationDigest: 'digest-passed',
        decision: 'approved',
        comment: '确认发布',
        confirmRelease: true,
      },
    });
    assert.equal((signed.structuredContent as any)?.plan?.evaluation?.recommendation, 'go');
    const detail = await client.callTool({
      name: 'lantern_quality_plan_get',
      arguments: { planId },
    });
    assert.equal((detail.structuredContent as any)?.plan?.evaluation?.signoff?.state, 'approved');
    const listed = await client.callTool({
      name: 'lantern_quality_plan_list',
      arguments: { project: 'Lantern', limit: 5 },
    });
    assert.equal((listed.structuredContent as any)?.plans?.length, 1);
    const trend = await client.callTool({
      name: 'lantern_quality_trend',
      arguments: { project: 'Lantern', limit: 10 },
    });
    assert.equal((trend.structuredContent as any)?.trend?.byRecommendation?.go, 1);

    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_quality_gates/plans/00000000-0000-4000-8000-000000000100/signoff' &&
          call.body?.confirmRelease === true,
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path === '/__tb_quality_gates/plans?project=Lantern&limit=5',
      ),
    );
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
