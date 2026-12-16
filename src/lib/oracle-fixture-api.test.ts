import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import connect from 'connect';
import { after, before, describe, it } from 'node:test';

import { __resetSpaceContext, setActiveRoot } from '../../builtin/session/space-context.mjs';
import { lhOraclePlugin } from '../../lh-plugins/lh-oracle.mjs';

let root = '';
let databasePath = '';
let base = '';
let server: http.Server;

async function listen(serverToStart: http.Server) {
  await new Promise<void>((resolve) => serverToStart.listen(0, '127.0.0.1', resolve));
  const address = serverToStart.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  return address.port;
}

async function request<T>(
  route: string,
  init?: RequestInit,
): Promise<{ status: number; data: T & { ok?: boolean; error?: string } }> {
  const response = await fetch(`${base}${route}`, init);
  const data = await response.json();
  return { status: response.status, data };
}

function provider(id = 'fixture-db') {
  return {
    id,
    kind: 'database',
    capabilities: { read: true, write: true },
    connection: {
      driver: 'sqlite',
      path: databasePath,
      readOnly: false,
      allowWriteTables: ['orders'],
    },
    policy: { environment: 'test', allowWrite: true, approval: 'none' },
  };
}

function rows() {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return database.prepare('SELECT * FROM orders').all();
  } finally {
    database.close();
  }
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-oracle-fixture-api-'));
  __resetSpaceContext();
  setActiveRoot(root);
  databasePath = path.join(root, 'fixture.sqlite');
  const database = new DatabaseSync(databasePath);
  database.exec('CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT NOT NULL)');
  database.close();
  const app = connect();
  const configure = lhOraclePlugin().configureServer as unknown as (server: {
    config: { root: string };
    middlewares: connect.Server;
  }) => void;
  configure({ config: { root }, middlewares: app });
  server = http.createServer(app);
  const port = await listen(server);
  base = `http://127.0.0.1:${port}/__tb_oracle`;
});

after(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  __resetSpaceContext();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Oracle fixture HTTP 控制面', () => {
  it('通过 preview / apply / list / get / cleanup 完成受控写入和清理', async () => {
    const current = await request<{ revision: string }>('/providers');
    const saved = await request<{ revision: string }>('/providers', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: current.data.revision, providers: [provider()] }),
    });
    assert.equal(saved.status, 200);
    const preview = await request<{
      plan: { id: string; revision: string; namespace: { name: string } };
    }>('/fixtures/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: 'fixture-api-success',
        runId: 'run-api-success',
        providerId: 'fixture-db',
        operations: [{ table: 'orders', values: { id: 'api-order-1', status: 'pending' } }],
      }),
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    assert.equal(JSON.stringify(preview.data).includes('fixture.sqlite'), false);
    const applied = await request<{ ledger: { fixtureId: string; execution: { status: string } } }>(
      '/fixtures/apply',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          planId: preview.data.plan.id,
          expectedRevision: preview.data.plan.revision,
        }),
      },
    );
    assert.equal(applied.status, 200, JSON.stringify(applied.data));
    assert.equal(applied.data.ledger.execution.status, 'applied');
    assert.equal(rows().length, 1);

    const listed = await request<{ fixtures: Array<{ fixtureId: string }> }>('/fixtures');
    assert.equal(
      listed.data.fixtures.some((item) => item.fixtureId === applied.data.ledger.fixtureId),
      true,
    );
    const detail = await request<{ ledger: { fixtureId: string } }>(
      `/fixtures/${encodeURIComponent(applied.data.ledger.fixtureId)}`,
    );
    assert.equal(detail.data.ledger.fixtureId, applied.data.ledger.fixtureId);

    const cleaned = await request<{ clean: boolean; ledger: { execution: { status: string } } }>(
      '/fixtures/cleanup',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fixtureId: applied.data.ledger.fixtureId }),
      },
    );
    assert.equal(cleaned.status, 200);
    assert.equal(cleaned.data.clean, true);
    assert.equal(cleaned.data.ledger.execution.status, 'cleaned');
    assert.equal(rows().length, 0);
  });

  it('Provider 配置变化后拒绝旧 fixture 计划', async () => {
    const current = await request<{ revision: string }>('/providers');
    const saved = await request('/providers', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: current.data.revision, providers: [provider()] }),
    });
    assert.equal(saved.status, 200);
    const preview = await request<{ plan: { id: string; revision: string } }>('/fixtures/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: 'fixture-api-stale',
        runId: 'run-api-stale',
        providerId: 'fixture-db',
        operations: [{ table: 'orders', values: { id: 'api-order-stale', status: 'pending' } }],
      }),
    });
    const latest = await request<{ revision: string }>('/providers');
    await request('/providers', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: latest.data.revision, providers: [] }),
    });
    const stale = await request('/fixtures/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        planId: preview.data.plan.id,
        expectedRevision: preview.data.plan.revision,
      }),
    });
    assert.equal(stale.status, 409);
    assert.match(stale.data.error || '', /Provider 配置已变化/);
    assert.equal(rows().length, 0);
  });
});
