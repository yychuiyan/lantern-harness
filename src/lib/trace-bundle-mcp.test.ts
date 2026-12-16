import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

test('MCP 导出、列出并读取离线 Run Bundle', async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, any> | null }> = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    const path = request.url || '/';
    calls.push({ method: request.method || 'GET', path, body });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (path === '/__tb_case_run/runs/run-1/bundles' && request.method === 'POST') {
      response.end(
        JSON.stringify({
          ok: true,
          bundleId: 'bun_1',
          runId: 'run-1',
          zipPath: '/tmp/run-1/bundle.zip',
          zipBytes: 1234,
          zipSha256: 'a'.repeat(64),
          downloadUrl: '/__tb_case_run/runs/run-1/bundles/bun_1/download',
          bundle: {
            bundleVersion: 2,
            id: 'bun_1',
            diagnostics: {
              failure: { category: 'product_defect' },
              usage: { rounds: 1, estimatedCost: 0.001 },
            },
          },
        }),
      );
      return;
    }
    if (path === '/__tb_case_run/runs/run-1/bundles' && request.method === 'GET') {
      response.end(
        JSON.stringify({
          ok: true,
          bundles: [{ bundleId: 'bun_1', runId: 'run-1' }],
        }),
      );
      return;
    }
    if (path === '/__tb_case_run/bundles/diff' && request.method === 'POST') {
      response.end(
        JSON.stringify({
          ok: true,
          diff: {
            comparable: true,
            summary: { added: 0, removed: 0, changed: 1, unchanged: 1 },
            firstDivergence: { kind: 'changed', stepId: 'step_0002' },
          },
        }),
      );
      return;
    }
    if (path.startsWith('/__tb_case_run/bundles/trend')) {
      response.end(
        JSON.stringify({
          ok: true,
          trend: {
            version: 1,
            totals: { runs: 3, passed: 1, failed: 1, blocked: 1, passRate: 33.3 },
            groups: [{ runs: 2 }],
          },
        }),
      );
      return;
    }
    if (path.startsWith('/__tb_case_run/runs/run-1/bundles/bun_1/replay-preview')) {
      response.end(
        JSON.stringify({
          ok: true,
          preview: { executable: false, target: { stepId: 'step_0002' } },
        }),
      );
      return;
    }
    if (path === '/__tb_case_run/runs/run-1/bundles/bun_1/replay' && request.method === 'POST') {
      response.end(
        JSON.stringify({
          ok: true,
          run: {
            id: 'run-replay',
            replayContext: {
              sourceRunId: 'run-1',
              sourceBundleId: 'bun_1',
              stepId: 'step_0002',
              reusedOldRefs: false,
            },
          },
          preview: { executable: false },
          workspaceLinks: {
            defectWorkbench: '/pm/bugs/?sourceRun=run-1&stepId=step_0002',
          },
        }),
      );
      return;
    }
    if (path.startsWith('/__tb_case_run/runs/run-1/bundles/bun_1/resources/run-record')) {
      response.end(
        JSON.stringify({
          ok: true,
          resource: { id: 'run-record', kind: 'run-record' },
          offset: 0,
          nextOffset: 80,
          truncated: true,
          content: '{"id":"run-1"',
        }),
      );
      return;
    }
    if (path.startsWith('/__tb_case_run/runs/run-1/bundles/bun_1/resources')) {
      response.end(
        JSON.stringify({
          ok: true,
          total: 1,
          nextOffset: null,
          resources: [{ id: 'run-record', kind: 'run-record' }],
        }),
      );
      return;
    }
    if (path === '/__tb_case_run/runs/run-1/bundles/bun_1') {
      response.end(
        JSON.stringify({
          ok: true,
          bundle: { bundleVersion: 2, id: 'bun_1', runId: 'run-1' },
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
  const client = new Client({ name: 'run-bundle-mcp-test', version: '1' });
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
      'lantern_run_bundle_export',
      'lantern_run_bundle_list',
      'lantern_run_bundle_get',
      'lantern_run_bundle_diff',
      'lantern_run_bundle_trend',
      'lantern_run_bundle_resources',
      'lantern_run_bundle_resource_read',
      'lantern_run_bundle_replay_preview',
      'lantern_run_bundle_replay_start',
    ]) {
      const tool = tools.tools.find((item) => item.name === name);
      assert.ok(tool, `缺少 ${name}`);
      assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean');
    }
    const exported = await call('lantern_run_bundle_export', {
      runId: 'run-1',
      includeScreenshots: false,
    });
    assert.equal(exported.bundleId, 'bun_1');
    assert.equal(exported.bundle.diagnostics.failure.category, 'product_defect');
    const listed = await call('lantern_run_bundle_list', { runId: 'run-1' });
    assert.equal(listed.bundles[0].bundleId, 'bun_1');
    const loaded = await call('lantern_run_bundle_get', {
      runId: 'run-1',
      bundleId: 'bun_1',
    });
    assert.equal(loaded.bundle.bundleVersion, 2);
    const diff = await call('lantern_run_bundle_diff', {
      baseRunId: 'run-1',
      baseBundleId: 'bun_1',
      currentRunId: 'run-2',
      currentBundleId: 'bun_2',
    });
    assert.equal(diff.diff.firstDivergence.stepId, 'step_0002');
    const trend = await call('lantern_run_bundle_trend', {
      casePath: '用例管理/订单.xlsx',
      groupBy: ['casePath', 'packageVersion'],
    });
    assert.equal(trend.trend.totals.passRate, 33.3);
    const resources = await call('lantern_run_bundle_resources', {
      runId: 'run-1',
      bundleId: 'bun_1',
      kind: 'run-record',
      offset: 0,
      limit: 10,
    });
    assert.equal(resources.total, 1);
    const chunk = await call('lantern_run_bundle_resource_read', {
      runId: 'run-1',
      bundleId: 'bun_1',
      resourceId: 'run-record',
      offset: 0,
      maxBytes: 256,
    });
    assert.equal(chunk.truncated, true);
    const replay = await call('lantern_run_bundle_replay_preview', {
      runId: 'run-1',
      bundleId: 'bun_1',
      stepId: 'step_0002',
    });
    assert.equal(replay.preview.executable, false);
    const replayStarted = await call('lantern_run_bundle_replay_start', {
      runId: 'run-1',
      bundleId: 'bun_1',
      stepId: 'step_0002',
      idempotencyKey: 'replay-1',
      fixtureIds: ['fxl_new'],
    });
    assert.equal(replayStarted.run.replayContext.reusedOldRefs, false);
    assert.match(replayStarted.workspaceLinks.defectWorkbench, /^\/pm\/bugs\//);
    assert.ok(
      calls.some(
        (item) =>
          item.method === 'POST' &&
          item.path === '/__tb_case_run/runs/run-1/bundles/bun_1/replay' &&
          item.body?.idempotencyKey === 'replay-1' &&
          item.body?.fixtureIds?.[0] === 'fxl_new',
      ),
    );
    assert.equal(calls.find((item) => item.method === 'POST')?.body?.includeScreenshots, false);
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
