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

const credentialId = '00000000-0000-4000-8000-000000000200';

function credentialRecord(revision = 1, status = 'ready') {
  return {
    id: credentialId,
    name: '接口 Token',
    kind: 'env',
    referenceHint: 'API_TOKEN',
    useCases: ['api'],
    environments: ['test'],
    risk: 'medium',
    rotationIntervalDays: 90,
    expiresAt: '',
    lastRotatedAt: '2026-12-20T12:00:00.000Z',
    note: '',
    revision,
    createdAt: '2026-12-20T12:00:00.000Z',
    updatedAt: '2026-12-20T12:00:00.000Z',
    health: { status, present: status !== 'missing', warnings: [], blockers: [] },
    secretsReturned: false,
  };
}

test('MCP 暴露凭据治理、Executor Policy、预检与审计', async () => {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const server = http.createServer(async (request, response) => {
    const pathname = new URL(request.url || '/', 'http://local').pathname;
    const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method || '')
      ? await readBody(request)
      : undefined;
    calls.push({ method: request.method || 'GET', path: request.url || '/', body });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (pathname === '/__tb_spaces') {
      response.end(JSON.stringify({ ok: true, activeId: 'space-1' }));
      return;
    }
    if (pathname === '/__tb_credential_governance/preview') {
      response.end(
        JSON.stringify({
          ok: true,
          credential: { ...credentialRecord(), previewed: true, reference: undefined },
        }),
      );
      return;
    }
    if (pathname === '/__tb_credential_governance/credentials' && request.method === 'POST') {
      response.end(JSON.stringify({ ok: true, credential: credentialRecord(), duplicate: false }));
      return;
    }
    if (pathname === '/__tb_credential_governance/credentials') {
      response.end(
        JSON.stringify({
          ok: true,
          credentials: [credentialRecord()],
          total: 1,
          summary: { healthy: 1, warnings: 0, blocking: 0 },
        }),
      );
      return;
    }
    if (pathname.endsWith('/rotate')) {
      response.end(
        JSON.stringify({
          ok: true,
          credential: { ...credentialRecord(2), lastRotatedAt: '2026-12-21T12:00:00.000Z' },
        }),
      );
      return;
    }
    if (pathname === `/__tb_credential_governance/credentials/${credentialId}`) {
      response.end(JSON.stringify({ ok: true, credential: credentialRecord() }));
      return;
    }
    if (pathname === '/__tb_credential_governance/policies' && request.method === 'POST') {
      response.end(
        JSON.stringify({
          ok: true,
          policy: {
            executor: body.executor,
            allowedEnvironments: body.allowedEnvironments,
            credentialIds: body.credentialIds,
            requireConfirmation: body.requireConfirmation === true,
            enabled: true,
            revision: 1,
          },
        }),
      );
      return;
    }
    if (pathname === '/__tb_credential_governance/policies') {
      response.end(JSON.stringify({ ok: true, policies: [] }));
      return;
    }
    if (pathname === '/__tb_credential_governance/preflight') {
      response.end(
        JSON.stringify({
          ok: true,
          decision: body.confirmHighRisk ? 'allow' : 'confirm',
          allowed: body.confirmHighRisk === true,
          requiresConfirmation: true,
          checks: [],
          warnings: [],
          blockers: [],
          secretsReturned: false,
        }),
      );
      return;
    }
    if (pathname === '/__tb_credential_governance/audit') {
      response.end(
        JSON.stringify({
          ok: true,
          events: [{ type: 'executor_preflight', decision: 'allow' }],
          secretsReturned: false,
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
  const client = new Client({ name: 'credential-governance-mcp-test', version: '1' });
  const mcp = createLanternMcpServer({
    apiBase: `http://127.0.0.1:${address.port}`,
    version: 'test',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const credential = {
    name: '接口 Token',
    kind: 'env',
    reference: 'API_TOKEN',
    useCases: ['api'],
    environments: ['test'],
    risk: 'medium',
    rotationIntervalDays: 90,
    expiresAt: '',
    note: '',
  };
  try {
    await Promise.all([client.connect(clientTransport), mcp.connect(serverTransport)]);
    const tools = await client.listTools();
    for (const name of [
      'lantern_credential_preview',
      'lantern_credential_register',
      'lantern_credential_list',
      'lantern_credential_get',
      'lantern_credential_update',
      'lantern_credential_rotate',
      'lantern_credential_delete',
      'lantern_executor_policy_list',
      'lantern_executor_policy_save',
      'lantern_executor_policy_delete',
      'lantern_credential_preflight',
      'lantern_credential_audit',
    ]) {
      assert.ok(
        tools.tools.some((tool) => tool.name === name),
        `缺少 ${name}`,
      );
    }

    const preview = await client.callTool({
      name: 'lantern_credential_preview',
      arguments: { credential },
    });
    assert.equal((preview.structuredContent as any)?.credential?.previewed, true);

    const registered = await client.callTool({
      name: 'lantern_credential_register',
      arguments: { credential, idempotencyKey: 'credential-mcp-1' },
    });
    assert.equal((registered.structuredContent as any)?.credential?.id, credentialId);

    const listed = await client.callTool({
      name: 'lantern_credential_list',
      arguments: { useCase: 'api', environment: 'test', limit: 10 },
    });
    assert.equal((listed.structuredContent as any)?.credentials?.length, 1);

    const rotated = await client.callTool({
      name: 'lantern_credential_rotate',
      arguments: {
        credentialId,
        expectedRevision: 1,
        rotatedAt: '2026-12-21T12:00:00.000Z',
        note: '已外部轮换',
      },
    });
    assert.equal((rotated.structuredContent as any)?.credential?.revision, 2);

    const saved = await client.callTool({
      name: 'lantern_executor_policy_save',
      arguments: {
        policy: {
          executor: 'api_run',
          allowedEnvironments: ['test', 'production'],
          credentialIds: [credentialId],
          requireConfirmation: false,
          enabled: true,
          note: '',
        },
      },
    });
    assert.equal((saved.structuredContent as any)?.policy?.executor, 'api_run');

    const confirm = await client.callTool({
      name: 'lantern_credential_preflight',
      arguments: { executor: 'api_run', environment: 'production' },
    });
    assert.equal((confirm.structuredContent as any)?.preflight?.decision, 'confirm');
    const allowed = await client.callTool({
      name: 'lantern_credential_preflight',
      arguments: {
        executor: 'api_run',
        environment: 'production',
        confirmHighRisk: true,
      },
    });
    assert.equal((allowed.structuredContent as any)?.preflight?.decision, 'allow');

    const audit = await client.callTool({
      name: 'lantern_credential_audit',
      arguments: { limit: 20 },
    });
    assert.equal((audit.structuredContent as any)?.events?.length, 1);
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_credential_governance/preflight' &&
          call.body?.confirmHighRisk === true,
      ),
    );
    assert.equal(
      calls.some((call) => JSON.stringify(call.body || {}).includes('runtime-secret')),
      false,
    );
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
