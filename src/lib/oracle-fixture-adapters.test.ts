import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { listOracleAudit } from '../../builtin/oracle/approval-service.mjs';
import { createProviderDescriptor } from '../../builtin/oracle/contracts.mjs';
import { previewOracleProviderConfig } from '../../builtin/oracle/config-store.mjs';
import {
  applyFixturePlan,
  cleanupFixture,
  previewFixturePlan,
} from '../../builtin/oracle/fixture-service.mjs';
import { validateOracleProviderConnection } from '../../builtin/oracle/service.mjs';

let root = '';
let server: http.Server;
let apiBase = '';
const remoteOrders = new Map<string, unknown>();

async function listen(target: http.Server) {
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const address = target.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  return `http://127.0.0.1:${address.port}`;
}

function provider(kind: 'http' | 'file', id: string) {
  const raw =
    kind === 'http'
      ? {
          id,
          kind,
          capabilities: { read: true, write: true },
          connection: {
            baseUrl: apiBase,
            allowWriteRequests: [
              {
                method: 'POST',
                path: '/fixtures/orders/{resourceId}',
                cleanupMethod: 'DELETE',
                cleanupPath: '/fixtures/orders/{resourceId}',
              },
            ],
          },
          policy: { environment: 'test', allowWrite: true, approval: 'before_write' },
        }
      : {
          id,
          kind,
          capabilities: { read: true, write: true },
          connection: {
            root,
            format: 'json',
            allowWriteFiles: ['fixtures/order.json'],
          },
          policy: { environment: 'test', allowWrite: true, approval: 'before_write' },
        };
  const created = createProviderDescriptor(raw);
  validateOracleProviderConnection(created);
  return created;
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-oracle-adapters-'));
  server = http.createServer(async (request, response) => {
    const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
    const match = /^\/fixtures\/orders\/([^/]+)$/.exec(pathname);
    if (!match) {
      response.writeHead(404).end();
      return;
    }
    const resourceId = decodeURIComponent(match[1]);
    if (request.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      remoteOrders.set(resourceId, JSON.parse(Buffer.concat(chunks).toString('utf8')));
      response.writeHead(201, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: resourceId }));
      return;
    }
    if (request.method === 'DELETE') {
      remoteOrders.delete(resourceId);
      response.writeHead(204).end();
      return;
    }
    response.writeHead(405).end();
  });
  apiBase = await listen(server);
});

after(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Oracle HTTP 与文件夹具', () => {
  it('HTTP Provider 只在白名单路径写入，并按账本补偿清理', async () => {
    const httpProvider = provider('http', 'orders-http');
    const config = previewOracleProviderConfig({ providers: [httpProvider] });
    const plan = await previewFixturePlan({
      root,
      providers: [httpProvider],
      configRevision: config.revision,
      plan: {
        idempotencyKey: 'http-fixture-success',
        projectId: 'orders',
        runId: 'http-run',
        providerId: httpProvider.id,
        operations: [
          {
            id: 'create-order',
            method: 'POST',
            path: '/fixtures/orders/{resourceId}',
            resourceId: 'ORD-HTTP-1',
            body: { status: 'paid', amount: 80 },
          },
        ],
      },
    });
    assert.equal(plan.providerKind, 'http');
    const applied = await applyFixturePlan({
      root,
      providers: [httpProvider],
      configRevision: config.revision,
      input: { planId: plan.id, expectedRevision: plan.revision },
    });
    assert.equal(applied.applied, true);
    assert.equal(applied.ledger.entries[0].applyStatus, 'sent');
    assert.deepEqual(remoteOrders.get('ORD-HTTP-1'), { status: 'paid', amount: 80 });

    const cleaned = await cleanupFixture({
      root,
      providers: [httpProvider],
      fixtureId: applied.ledger.fixtureId,
    });
    assert.equal(cleaned.clean, true);
    assert.equal(remoteOrders.has('ORD-HTTP-1'), false);
    assert.ok(
      listOracleAudit(root, { limit: 100 }).some((event) => event.type === 'fixture.write.applied'),
    );
  });

  it('拒绝未在 Provider 写入白名单中的 HTTP 请求和敏感正文', async () => {
    const httpProvider = provider('http', 'orders-http-policy');
    const config = previewOracleProviderConfig({ providers: [httpProvider] });
    await assert.rejects(
      previewFixturePlan({
        root,
        providers: [httpProvider],
        configRevision: config.revision,
        plan: {
          idempotencyKey: 'http-fixture-bad-path',
          providerId: httpProvider.id,
          operations: [
            {
              method: 'POST',
              path: '/admin/reset',
              resourceId: 'bad',
              body: {},
            },
          ],
        },
      }),
      /未在 allowWriteRequests 中授权/,
    );
    await assert.rejects(
      previewFixturePlan({
        root,
        providers: [httpProvider],
        configRevision: config.revision,
        plan: {
          idempotencyKey: 'http-fixture-secret',
          providerId: httpProvider.id,
          operations: [
            {
              method: 'POST',
              path: '/fixtures/orders/{resourceId}',
              resourceId: 'secret',
              body: { token: 'plain-secret' },
            },
          ],
        },
      }),
      /不允许敏感字段 token/,
    );
  });

  it('文件 Provider 只新建白名单文件，清理只删除本次创建的普通文件', async () => {
    const fileProvider = provider('file', 'orders-files');
    const config = previewOracleProviderConfig({ providers: [fileProvider] });
    const plan = await previewFixturePlan({
      root,
      providers: [fileProvider],
      configRevision: config.revision,
      plan: {
        idempotencyKey: 'file-fixture-success',
        runId: 'file-run',
        providerId: fileProvider.id,
        operations: [
          {
            id: 'create-file',
            path: 'fixtures/order.json',
            content: { id: 'ORD-FILE-1', status: 'paid' },
          },
        ],
      },
    });
    assert.equal(plan.providerKind, 'file');
    await assert.rejects(
      previewFixturePlan({
        root,
        providers: [fileProvider],
        configRevision: config.revision,
        plan: {
          idempotencyKey: 'file-fixture-bad-path',
          providerId: fileProvider.id,
          operations: [{ path: '../outside.json', content: {} }],
        },
      }),
      /不在 Provider allowWriteFiles 中/,
    );
    const applied = await applyFixturePlan({
      root,
      providers: [fileProvider],
      configRevision: config.revision,
      input: { planId: plan.id, expectedRevision: plan.revision },
    });
    assert.equal(applied.applied, true);
    const file = path.join(root, 'fixtures', 'order.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
      id: 'ORD-FILE-1',
      status: 'paid',
    });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    const cleaned = await cleanupFixture({
      root,
      providers: [fileProvider],
      fixtureId: applied.ledger.fixtureId,
    });
    assert.equal(cleaned.clean, true);
    assert.equal(fs.existsSync(file), false);

    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"existing":true}\n');
    await assert.rejects(
      previewFixturePlan({
        root,
        providers: [fileProvider],
        configRevision: config.revision,
        plan: {
          idempotencyKey: 'file-fixture-existing',
          providerId: fileProvider.id,
          operations: [{ path: 'fixtures/order.json', content: { replacement: true } }],
        },
      }),
      /只允许新建/,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), '{"existing":true}\n');
  });
});
