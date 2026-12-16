import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

test('MCP 暴露脱敏的 Oracle 配置、只读查询、证据和确定性判定工具', async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, any> | null }> = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    const path = request.url || '/';
    calls.push({ method: request.method || 'GET', path, body });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (path === '/__tb_oracle/providers' && request.method === 'GET') {
      response.end(
        JSON.stringify({
          ok: true,
          revision: 'rev-1',
          providers: [{ id: 'orders-api', kind: 'http', capabilities: { read: true } }],
        }),
      );
      return;
    }
    if (path === '/__tb_oracle/providers/preview') {
      response.end(
        JSON.stringify({ ok: true, revision: 'rev-2', providers: [{ id: 'orders-api' }] }),
      );
      return;
    }
    if (path === '/__tb_oracle/providers' && request.method === 'PUT') {
      response.end(
        JSON.stringify({ ok: true, revision: 'rev-2', providers: [{ id: 'orders-api' }] }),
      );
      return;
    }
    if (path === '/__tb_oracle/query') {
      response.end(
        JSON.stringify({
          ok: true,
          evidence: {
            evidenceRef: 'ev_api_order',
            source: 'api',
            providerId: 'orders-api',
            status: 'available',
          },
        }),
      );
      return;
    }
    if (path === '/__tb_oracle/evidence' || path.startsWith('/__tb_oracle/evidence?')) {
      response.end(
        JSON.stringify({
          ok: true,
          evidence: [{ evidenceRef: 'ev_api_order', source: 'api', status: 'available' }],
        }),
      );
      return;
    }
    if (path === '/__tb_oracle/evidence/ev_api_order') {
      response.end(
        JSON.stringify({
          ok: true,
          evidence: {
            evidenceRef: 'ev_api_order',
            observed: { body: { status: 'paid', token: '[REDACTED]' } },
          },
        }),
      );
      return;
    }
    if (path === '/__tb_oracle/evaluate') {
      response.end(
        JSON.stringify({
          ok: true,
          verdict: { state: 'passed', passed: true, assertions: [] },
        }),
      );
      return;
    }
    if (path === '/__tb_oracle/fixtures/preview') {
      response.end(
        JSON.stringify({
          ok: true,
          plan: {
            id: 'fxp_1',
            revision: 'plan-rev-1',
            approvalRequirement: { required: false },
            approvalId: 'apr_1',
            approvalUrl: '/__tb_oracle/approvals/apr_1',
          },
        }),
      );
      return;
    }
    if (path === '/__tb_oracle/fixtures/apply') {
      response.end(
        JSON.stringify({
          ok: true,
          applied: true,
          ledger: { fixtureId: 'fxl_1', execution: { status: 'applied' } },
          cleanup: { clean: false, pending: 1 },
        }),
      );
      return;
    }
    if (path === '/__tb_oracle/fixtures/cleanup') {
      response.end(
        JSON.stringify({
          ok: true,
          clean: true,
          ledger: { fixtureId: 'fxl_1', execution: { status: 'cleaned' } },
          cleanup: { clean: true, succeeded: 1 },
        }),
      );
      return;
    }
    if (path === '/__tb_oracle/approvals/apr_1/status') {
      response.end(
        JSON.stringify({
          ok: true,
          approval: { id: 'apr_1', status: 'approved', risks: ['production_write'] },
        }),
      );
      return;
    }
    if (path === '/__tb_oracle/audit' || path.startsWith('/__tb_oracle/audit?')) {
      response.end(
        JSON.stringify({
          ok: true,
          events: [{ type: 'approval.approved', approvalId: 'apr_1' }],
        }),
      );
      return;
    }
    if (path === '/__tb_oracle/fixtures') {
      response.end(
        JSON.stringify({
          ok: true,
          fixtures: [{ fixtureId: 'fxl_1', execution: { status: 'applied' } }],
        }),
      );
      return;
    }
    if (path === '/__tb_oracle/fixtures/fxl_1') {
      response.end(
        JSON.stringify({
          ok: true,
          ledger: { fixtureId: 'fxl_1', entries: [] },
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
  const client = new Client({ name: 'oracle-mcp-test', version: '1' });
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
      'lantern_oracle_providers',
      'lantern_oracle_provider_preview',
      'lantern_oracle_provider_apply',
      'lantern_oracle_query',
      'lantern_oracle_evidence_list',
      'lantern_oracle_evidence_read',
      'lantern_oracle_evaluate',
      'lantern_oracle_fixture_preview',
      'lantern_oracle_fixture_apply',
      'lantern_oracle_fixture_cleanup',
      'lantern_oracle_fixtures',
      'lantern_oracle_fixture_get',
      'lantern_oracle_approval_get',
      'lantern_oracle_audit_list',
    ]) {
      const tool = tools.tools.find((item) => item.name === name);
      assert.ok(tool, `缺少工具 ${name}`);
      assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean');
    }

    const providers = await call('lantern_oracle_providers');
    assert.equal(providers.revision, 'rev-1');
    const preview = await call('lantern_oracle_provider_preview', {
      providers: [{ id: 'orders-api', kind: 'http' }],
    });
    assert.equal(preview.revision, 'rev-2');
    const applied = await call('lantern_oracle_provider_apply', {
      expectedRevision: 'rev-1',
      providers: [{ id: 'orders-api', kind: 'http' }],
    });
    assert.equal(applied.revision, 'rev-2');
    const query = await call('lantern_oracle_query', {
      providerId: 'orders-api',
      path: '/orders',
      query: { id: 'ORD-1' },
    });
    assert.equal(query.evidence.evidenceRef, 'ev_api_order');
    const evidenceList = await call('lantern_oracle_evidence_list', { source: 'api' });
    assert.equal(evidenceList.evidence.length, 1);
    const evidence = await call('lantern_oracle_evidence_read', {
      evidenceRef: 'ev_api_order',
    });
    assert.equal(evidence.evidence.observed.body.token, '[REDACTED]');
    const verdict = await call('lantern_oracle_evaluate', {
      assertions: [
        {
          source: 'api',
          providerId: 'orders-api',
          evidenceRef: 'ev_api_order',
          path: 'body.status',
          operator: 'equals',
          expected: 'paid',
        },
      ],
      requiredSources: ['api'],
    });
    assert.equal(verdict.verdict.state, 'passed');

    const fixturePreview = await call('lantern_oracle_fixture_preview', {
      idempotencyKey: 'mcp-fixture',
      runId: 'run-mcp',
      providerId: 'fixture-db',
      operations: [{ table: 'orders', values: { id: 'ORD-MCP', status: 'pending' } }],
    });
    assert.equal(fixturePreview.plan.id, 'fxp_1');
    assert.match(fixturePreview.plan.approvalUrl, /^http:\/\/127\.0\.0\.1:/);
    const fixtureApply = await call('lantern_oracle_fixture_apply', {
      planId: 'fxp_1',
      expectedRevision: 'plan-rev-1',
      approvalId: 'apr_1',
    });
    assert.equal(fixtureApply.applied, true);
    const approval = await call('lantern_oracle_approval_get', { approvalId: 'apr_1' });
    assert.equal(approval.approval.status, 'approved');
    const audit = await call('lantern_oracle_audit_list', { limit: 20 });
    assert.equal(audit.events[0].type, 'approval.approved');
    const fixtureList = await call('lantern_oracle_fixtures');
    assert.equal(fixtureList.fixtures[0].fixtureId, 'fxl_1');
    const fixtureGet = await call('lantern_oracle_fixture_get', { fixtureId: 'fxl_1' });
    assert.equal(fixtureGet.ledger.fixtureId, 'fxl_1');
    const fixtureCleanup = await call('lantern_oracle_fixture_cleanup', {
      fixtureId: 'fxl_1',
    });
    assert.equal(fixtureCleanup.clean, true);

    assert.ok(
      calls.some(
        (item) =>
          item.method === 'PUT' &&
          item.path === '/__tb_oracle/providers' &&
          item.body?.expectedRevision === 'rev-1',
      ),
    );
    assert.ok(
      calls.some(
        (item) =>
          item.method === 'POST' &&
          item.path === '/__tb_oracle/fixtures/apply' &&
          item.body?.expectedRevision === 'plan-rev-1' &&
          item.body?.approvalId === 'apr_1',
      ),
    );
    const evaluateTool = tools.tools.find((tool) => tool.name === 'lantern_oracle_evaluate');
    assert.equal(
      'customRules' in
        ((evaluateTool?.inputSchema as { properties?: Record<string, unknown> }).properties || {}),
      false,
    );
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
