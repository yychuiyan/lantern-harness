import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { createOracleService } from '../../builtin/oracle/service.mjs';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务器没有监听端口');
  return address.port;
}

async function close(server: http.Server) {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

describe('Oracle 只读连接器服务', () => {
  it('从真实 HTTP、SQLite 和文件采集独立证据，并统一交给确定性判定', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lantern-oracle-'));
    const databasePath = path.join(directory, 'orders.sqlite');
    const db = new DatabaseSync(databasePath);
    db.exec('CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT NOT NULL)');
    db.prepare('INSERT INTO orders (id, status) VALUES (?, ?)').run('ORD-1', 'paid');
    db.close();
    await fs.writeFile(
      path.join(directory, 'receipt.json'),
      JSON.stringify({ orderId: 'ORD-1', status: 'paid' }),
    );

    let requests = 0;
    const server = http.createServer((request, response) => {
      requests += 1;
      if (request.headers.authorization !== 'Bearer top-secret-token') {
        response.writeHead(401, { 'content-type': 'application/json', connection: 'close' });
        response.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify({ id: 'ORD-1', status: 'paid' }));
    });
    const port = await listen(server);
    const service = createOracleService({
      credentialResolver: async (ref: string) =>
        ref === 'secret:qa/orders-api-token' ? 'top-secret-token' : '',
    });

    try {
      service.registerProvider({
        id: 'orders-api',
        kind: 'http',
        label: '订单接口',
        capabilities: { read: true },
        connection: {
          baseUrl: `http://127.0.0.1:${port}`,
          auth: { type: 'bearer', binding: 'token' },
          timeoutMs: 2000,
        },
        credentials: { token: 'secret:qa/orders-api-token' },
      });
      service.registerProvider({
        id: 'orders-db',
        kind: 'database',
        label: '订单数据库',
        capabilities: { read: true },
        connection: { driver: 'sqlite', path: databasePath, readOnly: true },
      });
      service.registerProvider({
        id: 'receipt-file',
        kind: 'file',
        capabilities: { read: true },
        connection: { root: directory, format: 'json' },
      });
      service.registerProvider({
        id: 'browser',
        kind: 'custom',
        capabilities: { read: true },
        connection: { adapter: 'test-ui' },
      });

      const publicProviders = service.listProviders();
      assert.equal(JSON.stringify(publicProviders).includes('qa/orders-api-token'), false);
      assert.equal(JSON.stringify(publicProviders).includes('top-secret-token'), false);
      assert.deepEqual(publicProviders[0].credentialBindings, ['token']);

      const ui = service.record({
        evidenceRef: 'ev_ui_order',
        source: 'ui',
        providerId: 'browser',
        operation: 'inspect',
        observed: { page: { orderStatus: '已支付' } },
      });
      const api = await service.read({
        providerId: 'orders-api',
        path: '/orders',
        query: { id: 'ORD-1' },
        label: '订单详情',
      });
      const database = await service.read({
        providerId: 'orders-db',
        sql: 'SELECT id, status FROM orders WHERE id = ?',
        params: ['ORD-1'],
        label: '订单落库状态',
      });
      const file = await service.read({
        providerId: 'receipt-file',
        filePath: 'receipt.json',
        label: '回执文件',
      });

      assert.equal(requests, 1);
      assert.equal(api.status, 'available');
      assert.equal(database.status, 'available');
      assert.equal(file.status, 'available');
      assert.equal(service.getEvidence(api.evidenceRef).observed.body.status, 'paid');
      assert.equal(service.getEvidence(database.evidenceRef).observed.rows[0].status, 'paid');
      assert.equal(service.getEvidence(file.evidenceRef).observed.content.status, 'paid');
      assert.equal(
        JSON.stringify(service.getEvidence(api.evidenceRef).observed).includes('top-secret-token'),
        false,
      );

      const verdict = service.evaluate({
        assertions: [
          {
            id: 'ui-status',
            source: 'ui',
            providerId: 'browser',
            evidenceRef: ui.evidenceRef,
            path: 'page.orderStatus',
            operator: 'equals',
            expected: '已支付',
          },
          {
            id: 'api-status',
            source: 'api',
            providerId: 'orders-api',
            evidenceRef: api.evidenceRef,
            path: 'body.status',
            operator: 'equals',
            expected: 'paid',
          },
          {
            id: 'db-status',
            source: 'database',
            providerId: 'orders-db',
            evidenceRef: database.evidenceRef,
            path: 'rows[0].status',
            operator: 'equals',
            expected: 'paid',
          },
          {
            id: 'file-status',
            source: 'file',
            providerId: 'receipt-file',
            evidenceRef: file.evidenceRef,
            path: 'content.status',
            operator: 'equals',
            expected: 'paid',
          },
        ],
        requiredSources: ['ui', 'api', 'database', 'file'],
      });
      assert.equal(verdict.state, 'passed');
      assert.equal(verdict.summary.assertions, 4);
    } finally {
      await close(server);
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('拒绝写 HTTP、跨源、目录穿越、SQL 写操作并脱敏证据中的凭证字段', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lantern-oracle-safe-'));
    const db = new DatabaseSync(path.join(directory, 'safe.sqlite'));
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, token TEXT, status TEXT)');
    db.prepare('INSERT INTO items (token, status) VALUES (?, ?)').run('secret-row-token', 'ok');
    db.close();
    await fs.writeFile(
      path.join(directory, 'receipt.json'),
      JSON.stringify({ token: 'secret-file-token', status: 'ok' }),
    );
    let requests = 0;
    const server = http.createServer((_request, response) => {
      requests += 1;
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      response.end('{}');
    });
    const port = await listen(server);
    const service = createOracleService();
    service.registerProvider({
      id: 'api',
      kind: 'http',
      capabilities: { read: true },
      connection: { baseUrl: `http://127.0.0.1:${port}` },
    });
    service.registerProvider({
      id: 'db',
      kind: 'database',
      capabilities: { read: true },
      connection: {
        driver: 'sqlite',
        path: path.join(directory, 'safe.sqlite'),
        readOnly: true,
      },
    });
    service.registerProvider({
      id: 'files',
      kind: 'file',
      capabilities: { read: true },
      connection: { root: directory, format: 'json' },
    });

    try {
      await assert.rejects(
        service.read({ providerId: 'api', method: 'POST', path: '/items' }),
        /只允许 GET、HEAD 或 OPTIONS/,
      );
      await assert.rejects(
        service.read({ providerId: 'api', url: 'https://other.example.test/items' }),
        /不在 Provider 允许的源中/,
      );
      await assert.rejects(
        service.read({ providerId: 'files', filePath: '../outside.json' }),
        /超出 Provider 允许的根目录/,
      );
      await assert.rejects(
        service.read({ providerId: 'db', sql: 'DELETE FROM items' }),
        /只允许只读查询/,
      );
      assert.equal(requests, 0);

      const file = await service.read({ providerId: 'files', filePath: 'receipt.json' });
      const database = await service.read({
        providerId: 'db',
        sql: 'SELECT token, status FROM items',
      });
      assert.equal(service.getEvidence(file.evidenceRef).observed.content.token, '[REDACTED]');
      assert.equal(service.getEvidence(database.evidenceRef).observed.rows[0].token, '[REDACTED]');
      assert.equal(JSON.stringify(service.listEvidence()).includes('secret-file-token'), false);
    } finally {
      await close(server);
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
