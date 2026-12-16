import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import connect from 'connect';
import { after, before, describe, it } from 'node:test';

import { __resetSpaceContext, setActiveRoot } from '../../builtin/session/space-context.mjs';
import { spaceConfigFile, spaceLocalFile } from '../../builtin/session/space-layout.mjs';
import { lhCaseAutomationPlugin } from '../../lh-plugins/lh-case-automation.mjs';
import { upsertAutomationLinks } from '../../lh-plugins/case-automation/store.mjs';
import { getQueueTask } from '../../builtin/queue/client.mjs';

let root = '';
let server: http.Server;
let base = '';

async function call(route: string, init?: RequestInit) {
  const response = await fetch(`${base}${route}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
  });
  return { status: response.status, data: await response.json() };
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-batch-api-'));
  __resetSpaceContext();
  setActiveRoot(root);
  const defaults = spaceConfigFile(root, 'app.defaults.json');
  fs.mkdirSync(path.dirname(defaults), { recursive: true });
  fs.writeFileSync(
    defaults,
    JSON.stringify({ version: 1, plugins: {}, model: { activeId: '', providers: [] } }),
  );
  const local = spaceLocalFile(root, 'app.config.json');
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, JSON.stringify({ version: 1, plugins: { cases: true, uiAuto: true } }));
  upsertAutomationLinks(root, [
    {
      automationCaseId: 'API-BATCH-A',
      title: 'A',
      status: 'connected',
      projectId: 'project-a',
      iterationFile: 'tests/a.spec.ts',
    },
    {
      automationCaseId: 'API-BATCH-B',
      title: 'B',
      status: 'connected',
      projectId: 'project-b',
      iterationFile: 'tests/b.spec.ts',
    },
  ]);
  const app = connect();
  const plugin = lhCaseAutomationPlugin({ autoStartScheduler: false });
  const configure = plugin.configureServer as unknown as (target: {
    middlewares: connect.Server;
  }) => void;
  configure({ middlewares: app });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务器监听失败');
  base = `http://127.0.0.1:${address.port}/__tb_case_automation`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  __resetSpaceContext();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('自动化批次分片、汇总与重跑 API', () => {
  it('创建分片批次、分页查询、读取汇总、比较、取消并拒绝空失败集重跑', async () => {
    const started = await call('/runs', {
      method: 'POST',
      body: JSON.stringify({
        automationCaseIds: ['API-BATCH-A', 'API-BATCH-B'],
        env: 'qa',
        shardPolicy: { dimensions: ['project'], maxShardSize: 1 },
      }),
    });
    assert.equal(started.status, 200);
    const batch = started.data.batch;
    assert.equal(batch.shards.length, 2);
    assert.equal(batch.summary.total, 2);

    const page = await call('/runs?limit=1&offset=0');
    assert.equal(page.status, 200);
    assert.equal(page.data.total, 1);
    assert.equal(page.data.batches[0].id, batch.id);
    assert.equal(page.data.nextOffset, null);

    const summary = await call(`/runs/${batch.id}/summary`);
    assert.equal(summary.status, 200);
    assert.equal(summary.data.summary.notRun, 2);
    assert.equal(summary.data.summary.shards.pending, 2);

    const compared = await call(
      `/runs/compare?baseline=${encodeURIComponent(batch.id)}&candidate=${encodeURIComponent(
        batch.id,
      )}`,
    );
    assert.equal(compared.status, 200);
    assert.equal(compared.data.comparison.comparable, false);

    const stopped = await call(`/runs/${batch.id}/stop`, { method: 'POST', body: '{}' });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.data.batch.status, 'stopped');
    assert.equal(
      batch.queueTaskIds.every(
        (taskId: string) => getQueueTask(root, taskId)?.state === 'cancelled',
      ),
      true,
    );

    const emptyRetry = await call(`/runs/${batch.id}/retry`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(emptyRetry.status, 409);
    assert.match(emptyRetry.data.error, /没有可重跑/);
  });

  it('触发器 API 创建专属令牌、隔离外部调用、记录幂等回执并支持本地手动运行', async () => {
    const created = await call('/triggers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'CI 回归',
        kind: 'ci',
        automationCaseIds: ['API-BATCH-A'],
        concurrencyPolicy: 'queue',
      }),
    });
    assert.equal(created.status, 200);
    const trigger = created.data.trigger;
    const token = created.data.token;
    assert.match(token, /^ltr_/);
    assert.equal(trigger.tokenConfigured, true);

    const unauthorized = await call(`/triggers/${trigger.id}/dispatch`, {
      method: 'POST',
      body: JSON.stringify({ idempotencyKey: 'ci-unauthorized' }),
    });
    assert.equal(unauthorized.status, 401);

    const dispatched = await call(`/triggers/${trigger.id}/dispatch`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': 'ci-pipeline-42',
      },
      body: '{}',
    });
    assert.equal(dispatched.status, 200);
    assert.equal(dispatched.data.dispatched, true);
    assert.equal(dispatched.data.batch.trigger.kind, 'ci');
    assert.equal(dispatched.data.batch.trigger.source, 'ci');

    const duplicate = await call(`/triggers/${trigger.id}/dispatch`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': 'ci-pipeline-42',
      },
      body: '{}',
    });
    assert.equal(duplicate.data.duplicate, true);
    assert.equal(duplicate.data.batch.id, dispatched.data.batch.id);

    const manual = await call(`/triggers/${trigger.id}/run`, {
      method: 'POST',
      body: JSON.stringify({ idempotencyKey: 'manual-check' }),
    });
    assert.equal(manual.status, 200);
    assert.equal(manual.data.batch.trigger.source, 'manual');

    const runs = await call(`/trigger-runs?triggerId=${trigger.id}&limit=10`);
    assert.equal(runs.status, 200);
    assert.equal(runs.data.total, 2);

    const listed = await call('/triggers?kind=ci');
    const rotated = await call(`/triggers/${trigger.id}/token`, {
      method: 'POST',
      body: JSON.stringify({ expectedRevision: listed.data.revision }),
    });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.data.token, token);
    const oldToken = await call(`/triggers/${trigger.id}/dispatch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'old-token' },
      body: '{}',
    });
    assert.equal(oldToken.status, 401);
  });
});
