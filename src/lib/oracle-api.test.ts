import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import connect from 'connect';
import { after, before, describe, it } from 'node:test';

import { __resetSpaceContext, setActiveRoot } from '../../builtin/session/space-context.mjs';
import { spaceLocalFile } from '../../builtin/session/space-layout.mjs';
import { lhOraclePlugin } from '../../lh-plugins/lh-oracle.mjs';

let root = '';
let apiBase = '';
let oracleServer: http.Server;
let upstream: http.Server;
let upstreamPort = 0;

async function listen(server: http.Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务器监听失败');
  return address.port;
}

async function json<T>(
  route: string,
  init?: RequestInit,
): Promise<{ status: number; data: T & { ok?: boolean; error?: string } }> {
  const response = await fetch(`${apiBase}${route}`, init);
  const data = await response.json();
  return { status: response.status, data };
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-oracle-api-'));
  __resetSpaceContext();
  setActiveRoot(root);
  fs.writeFileSync(path.join(root, '.env'), 'ORACLE_API_TOKEN=secret-api-token\n');
  const database = new DatabaseSync(path.join(root, 'oracle.sqlite'));
  database.exec('CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT)');
  database.prepare('INSERT INTO orders (id, status) VALUES (?, ?)').run('ORD-1', 'paid');
  database.close();

  upstream = http.createServer((request, response) => {
    if (request.headers.authorization !== 'Bearer secret-api-token') {
      response.writeHead(401, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    response.end(JSON.stringify({ id: 'ORD-1', status: 'paid' }));
  });
  upstreamPort = await listen(upstream);

  const app = connect();
  const plugin = lhOraclePlugin();
  const configure = plugin.configureServer as unknown as (server: {
    config: { root: string };
    middlewares: connect.Server;
  }) => void;
  configure({ config: { root }, middlewares: app });
  oracleServer = http.createServer(app);
  const port = await listen(oracleServer);
  apiBase = `http://127.0.0.1:${port}/__tb_oracle`;
});

after(async () => {
  await new Promise<void>((resolve) => oracleServer?.close(() => resolve()));
  await new Promise<void>((resolve) => upstream?.close(() => resolve()));
  __resetSpaceContext();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Oracle HTTP 控制面', () => {
  it('预览、受控保存 Provider 后执行只读查询与确定性判定', async () => {
    const current = await json<{ revision: string }>('/providers');
    assert.equal(current.status, 200);
    assert.equal(current.data.revision.length, 64);

    const providers = [
      {
        id: 'orders-api',
        kind: 'http',
        label: '订单服务',
        capabilities: { read: true },
        connection: {
          baseUrl: `http://127.0.0.1:${upstreamPort}`,
          auth: { type: 'bearer', binding: 'token' },
          timeoutMs: 2000,
        },
        credentials: { token: 'env:ORACLE_API_TOKEN' },
      },
      {
        id: 'orders-db',
        kind: 'database',
        capabilities: { read: true },
        connection: { driver: 'sqlite', path: path.join(root, 'oracle.sqlite'), readOnly: true },
      },
      {
        id: 'receipts',
        kind: 'file',
        capabilities: { read: true },
        connection: { root, format: 'json' },
      },
    ];
    const preview = await json<{ revision: string; providers: unknown[] }>('/providers/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providers }),
    });
    assert.equal(preview.status, 200);
    assert.equal(JSON.stringify(preview.data).includes('ORACLE_API_TOKEN'), false);
    assert.equal(JSON.stringify(preview.data).includes('secret-api-token'), false);
    assert.equal(JSON.stringify(preview.data).includes('oracle.sqlite'), false);

    const saved = await json<{
      revision: string;
      providers: Array<{ connection: Record<string, unknown> }>;
    }>('/providers', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: current.data.revision,
        providers,
      }),
    });
    assert.equal(saved.status, 200);
    assert.notEqual(saved.data.revision, current.data.revision);
    assert.equal(saved.data.providers[0].connection.authConfigured, true);
    assert.equal('root' in saved.data.providers[2].connection, false);
    const stored = fs.readFileSync(spaceLocalFile(root, 'oracle', 'providers.json'), 'utf8');
    assert.equal(stored.includes('secret-api-token'), false);
    assert.equal(stored.includes('env:ORACLE_API_TOKEN'), true);

    const query = await json<{ evidence: { evidenceRef: string; status: string } }>('/query', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'orders-api', path: '/orders', query: { id: 'ORD-1' } }),
    });
    assert.equal(query.status, 200);
    assert.equal(query.data.evidence.status, 'available');
    const evidence = await json<{ evidence: { observed: { body: { status: string } } } }>(
      `/evidence/${encodeURIComponent(query.data.evidence.evidenceRef)}`,
    );
    assert.equal(evidence.status, 200);
    assert.equal(evidence.data.evidence.observed.body.status, 'paid');
    assert.equal(JSON.stringify(evidence.data).includes('secret-api-token'), false);

    const verdict = await json<{ verdict: { state: string; passed: boolean } }>('/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        assertions: [
          {
            id: 'api-paid',
            source: 'api',
            providerId: 'orders-api',
            evidenceRef: query.data.evidence.evidenceRef,
            path: 'body.status',
            operator: 'equals',
            expected: 'paid',
          },
        ],
        requiredSources: ['api'],
      }),
    });
    assert.equal(verdict.status, 200);
    assert.equal(verdict.data.verdict.state, 'passed');

    const stale = await json('/providers', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: current.data.revision, providers: [] }),
    });
    assert.equal(stale.status, 409);
  });

  it('拒绝跨源写配置和模型提交自定义规则代码', async () => {
    const current = await json<{ revision: string }>('/providers');
    const crossOrigin = await json('/providers', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example.test' },
      body: JSON.stringify({ expectedRevision: current.data.revision, providers: [] }),
    });
    assert.equal(crossOrigin.status, 403);

    const customRule = await json('/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        assertions: [],
        customRules: { alwaysPass: '() => true' },
      }),
    });
    assert.equal(customRule.status, 400);
    assert.match(customRule.data.error || '', /不接受模型提供的自定义规则代码/);
  });
});
