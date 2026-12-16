import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import connect from 'connect';
import { chromium, type Browser } from 'playwright';
import { after, before, describe, it } from 'node:test';

import { __resetSpaceContext, setActiveRoot } from '../../builtin/session/space-context.mjs';
import { lhOraclePlugin } from '../../lh-plugins/lh-oracle.mjs';

let root = '';
let databasePath = '';
let origin = '';
let apiBase = '';
let server: http.Server;
let browser: Browser;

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
  const response = await fetch(`${apiBase}${route}`, init);
  const data = await response.json();
  return { status: response.status, data };
}

function productionProvider() {
  return {
    id: 'prod-fixtures',
    kind: 'database',
    capabilities: { read: true, write: true },
    connection: {
      driver: 'sqlite',
      path: databasePath,
      readOnly: false,
      allowWriteTables: ['orders'],
    },
    policy: {
      environment: 'production',
      allowWrite: true,
      approval: 'before_risky_write',
    },
  };
}

function rows() {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return database.prepare('SELECT id FROM orders').all();
  } finally {
    database.close();
  }
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-approval-ui-'));
  __resetSpaceContext();
  setActiveRoot(root);
  databasePath = path.join(root, 'production.sqlite');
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
  origin = `http://127.0.0.1:${port}`;
  apiBase = `${origin}/__tb_oracle`;
  const current = await request<{ revision: string }>('/providers');
  const saved = await request('/providers', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      expectedRevision: current.data.revision,
      providers: [productionProvider()],
    }),
  });
  assert.equal(saved.status, 200);
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  __resetSpaceContext();
  fs.rmSync(root, { recursive: true, force: true });
});

async function preview(key: string, orderId: string) {
  const response = await request<{
    plan: {
      id: string;
      revision: string;
      approvalId: string;
      approvalUrl: string;
    };
  }>('/fixtures/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      idempotencyKey: key,
      runId: key,
      providerId: 'prod-fixtures',
      operations: [{ table: 'orders', values: { id: orderId, status: 'pending' } }],
    }),
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  return response.data.plan;
}

describe('Oracle 高风险写入审批页', () => {
  it('键盘确认后批准一次，刷新显示已使用且记录完整审计', async () => {
    const plan = await preview('approval-ui-approved', 'prod-approved');
    assert.match(plan.approvalUrl, /^\/__tb_oracle\/approvals\/apr_/);
    const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
    await page.goto(`${origin}${plan.approvalUrl}`);
    await page.getByRole('heading', { name: '确认高风险写操作' }).waitFor();
    assert.match(await page.locator('body').innerText(), /生产环境写入/);
    assert.match(await page.locator('body').innerText(), /prod-approved/);
    const approve = page.getByTestId('approval-approve');
    assert.equal(await approve.isDisabled(), true);
    const confirm = page.getByTestId('approval-confirm');
    await confirm.focus();
    await page.keyboard.press('Space');
    assert.equal(await approve.isEnabled(), true);
    await approve.click();
    await page.getByTestId('approval-result').filter({ hasText: '批准成功' }).waitFor();
    assert.equal(await page.getByTestId('approval-status').getAttribute('data-state'), 'approved');

    const applied = await request<{ applied: boolean; ledger: { approval: { id: string } } }>(
      '/fixtures/apply',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          planId: plan.id,
          expectedRevision: plan.revision,
          approvalId: plan.approvalId,
        }),
      },
    );
    assert.equal(applied.status, 200, JSON.stringify(applied.data));
    assert.equal(applied.data.applied, true);
    assert.equal(applied.data.ledger.approval.id, plan.approvalId);
    assert.equal(
      rows().some((row) => row.id === 'prod-approved'),
      true,
    );

    await page.reload();
    await page.getByTestId('approval-status').filter({ hasText: '已使用' }).waitFor();
    assert.equal(await page.getByTestId('approval-approve').count(), 0);
    await page.close();

    const cleaned = await request<{ clean: boolean }>('/fixtures/cleanup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        fixtureId: (applied.data.ledger as { fixtureId?: string }).fixtureId,
      }),
    });
    assert.equal(cleaned.status, 200);
    assert.equal(cleaned.data.clean, true);
    const audit = await request<{ events: Array<{ type: string }> }>('/audit?limit=50');
    const types = audit.data.events.map((event) => event.type);
    assert.ok(types.includes('approval.approved'));
    assert.ok(types.includes('approval.consumed'));
    assert.ok(types.includes('fixture.write.applied'));
    assert.ok(types.includes('fixture.cleanup.succeeded'));
  });

  it('拒绝后不能应用，并验证窄屏深色布局没有水平溢出', async () => {
    const plan = await preview('approval-ui-rejected', 'prod-rejected');
    const page = await browser.newPage({ viewport: { width: 390, height: 760 } });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(`${origin}${plan.approvalUrl}`);
    const width = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      inner: window.innerWidth,
    }));
    assert.equal(width.scroll <= width.inner, true);
    await page.getByTestId('approval-reject').click();
    await page.getByTestId('approval-result').filter({ hasText: '已拒绝' }).waitFor();
    assert.equal(await page.getByTestId('approval-status').getAttribute('data-state'), 'rejected');
    await page.close();

    const denied = await request('/fixtures/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        planId: plan.id,
        expectedRevision: plan.revision,
        approvalId: plan.approvalId,
      }),
    });
    assert.equal(denied.status, 403);
    assert.match(denied.data.error || '', /审批状态为 rejected/);
    assert.equal(
      rows().some((row) => row.id === 'prod-rejected'),
      false,
    );
  });
});
