import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';

import {
  readOracleProviderConfig,
  writeOracleProviderConfig,
} from '../../builtin/oracle/config-store.mjs';
import { applyFixturePlan, previewFixturePlan } from '../../builtin/oracle/fixture-service.mjs';
import { cleanupRunFixtures } from '../../builtin/oracle/run-fixtures.mjs';
import { createOracleService } from '../../builtin/oracle/service.mjs';
import {
  callExplorer,
  startExplorer,
  stopAllExplorers,
} from '../../lh-plugins/uiauto-explorer/sessions.mjs';

let root = '';
let databasePath = '';
let pageServer: http.Server;
let targetBase = '';
const apiState = { status: 'paid', label: '已支付' };

async function listen(server: http.Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  return `http://127.0.0.1:${address.port}`;
}

function fixtureProvider() {
  return {
    id: 'orders-db',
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
    return database.prepare('SELECT id, status FROM orders').all();
  } finally {
    database.close();
  }
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-oracle-e2e-'));
  databasePath = path.join(root, 'orders.sqlite');
  const database = new DatabaseSync(databasePath);
  database.exec('CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT NOT NULL)');
  database.close();
  writeOracleProviderConfig(root, {
    expectedRevision: readOracleProviderConfig(root).revision,
    providers: [fixtureProvider()],
  });

  pageServer = http.createServer((request, response) => {
    const route = new URL(request.url || '/', 'http://127.0.0.1').pathname;
    if (route === '/api/order') {
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.end(JSON.stringify(apiState));
      return;
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html>
      <title>订单状态</title>
      <button id="status">loading</button>
      <script>
        fetch('/api/order')
          .then((response) => response.json())
          .then((order) => {
            document.getElementById('status').textContent = order.label;
          });
      </script>`);
  });
  targetBase = await listen(pageServer);
});

after(async () => {
  stopAllExplorers();
  await new Promise<void>((resolve) => pageServer?.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Oracle 三来源端到端验收', () => {
  it('页面、接口和数据库一致时通过，数据库偏离时失败并清理夹具', async () => {
    const config = readOracleProviderConfig(root);
    const idempotencyKey = 'oracle-e2e-run';
    const plan = await previewFixturePlan({
      root,
      providers: config.providers,
      configRevision: config.revision,
      plan: {
        idempotencyKey,
        runId: idempotencyKey,
        projectId: 'oracle-e2e',
        providerId: 'orders-db',
        operations: [
          {
            table: 'orders',
            values: { id: 'ORD-E2E', status: 'paid' },
          },
        ],
      },
    });
    const applied = await applyFixturePlan({
      root,
      providers: config.providers,
      configRevision: config.revision,
      input: { planId: plan.id, expectedRevision: plan.revision },
    });
    assert.equal(applied.applied, true);
    const fixtureId = applied.ledger.fixtureId;

    const service = createOracleService();
    service.registerProvider({
      id: 'browser',
      kind: 'custom',
      capabilities: { read: true },
      connection: { adapter: 'playwright-explorer' },
    });
    service.registerProvider({
      id: 'orders-api',
      kind: 'http',
      capabilities: { read: true },
      connection: { baseUrl: targetBase, timeoutMs: 2000 },
    });
    service.registerProvider({
      id: 'orders-db',
      kind: 'database',
      capabilities: { read: true, write: true },
      connection: {
        driver: 'sqlite',
        path: databasePath,
        readOnly: false,
        allowWriteTables: ['orders'],
      },
      policy: { environment: 'test', allowWrite: true, approval: 'none' },
    });

    const sessionId = 'oracle-e2e-browser';
    await startExplorer({
      baseDir: root,
      project: { dir: path.resolve('.') },
      sessionId,
      baseURL: targetBase,
      headed: false,
      storageState: '',
      allowedOrigins: [targetBase],
    });
    await callExplorer(sessionId, 'open', { url: '/', settle: 80 });
    const observed = await callExplorer(sessionId, 'waitFor', {
      text: '已支付',
      timeout: 3000,
    });
    assert.match(observed.snapshot, /已支付/);
    const ui = service.record({
      evidenceRef: 'ev_e2e_ui',
      source: 'ui',
      providerId: 'browser',
      operation: 'inspect',
      observed: { page: { status: observed.snapshot.includes('已支付') ? '已支付' : '' } },
    });
    const api = await service.read({
      providerId: 'orders-api',
      path: '/api/order',
      label: '订单接口',
    });
    const database = await service.read({
      providerId: 'orders-db',
      sql: 'SELECT id, status FROM orders WHERE id = ?',
      params: ['ORD-E2E'],
      label: '订单数据库',
    });
    const assertions = [
      {
        source: 'ui',
        providerId: 'browser',
        evidenceRef: ui.evidenceRef,
        path: 'page.status',
        operator: 'equals',
        expected: '已支付',
      },
      {
        source: 'api',
        providerId: 'orders-api',
        evidenceRef: api.evidenceRef,
        path: 'body.status',
        operator: 'equals',
        expected: 'paid',
      },
      {
        source: 'database',
        providerId: 'orders-db',
        evidenceRef: database.evidenceRef,
        path: 'rows[0].status',
        operator: 'equals',
        expected: 'paid',
      },
    ];
    const passed = service.evaluate({
      assertions,
      requiredSources: ['ui', 'api', 'database'],
    });
    assert.equal(passed.state, 'passed');

    const writer = new DatabaseSync(databasePath);
    writer.prepare('UPDATE orders SET status = ? WHERE id = ?').run('cancelled', 'ORD-E2E');
    writer.close();
    const databaseDefect = await service.read({
      providerId: 'orders-db',
      sql: 'SELECT id, status FROM orders WHERE id = ?',
      params: ['ORD-E2E'],
      label: '订单数据库缺陷态',
    });
    const failed = service.evaluate({
      assertions: [
        assertions[0],
        assertions[1],
        {
          ...assertions[2],
          evidenceRef: databaseDefect.evidenceRef,
        },
      ],
      requiredSources: ['ui', 'api', 'database'],
    });
    assert.equal(failed.state, 'failed');
    assert.equal(failed.assertions[2].status, 'failed');
    assert.equal(failed.assertions[2].actual, 'cancelled');

    const cleanup = await cleanupRunFixtures({
      root,
      run: { fixtureIds: [fixtureId] },
      reason: 'assertion_failed',
    });
    assert.equal(cleanup?.clean, true);
    assert.equal(cleanup?.reason, 'assertion_failed');
    assert.equal(rows().length, 0);
  });
});
