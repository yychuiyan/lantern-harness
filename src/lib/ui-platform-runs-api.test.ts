import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import connect from 'connect';
import { after, before, describe, it } from 'node:test';

import { __resetSpaceContext, setActiveRoot } from '../../builtin/session/space-context.mjs';
import { lhUiautoPlugin } from '../../lh-plugins/lh-uiauto.mjs';

let root = '';
let apiBase = '';
let server: http.Server;

async function listen(target: http.Server) {
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const address = target.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  return `http://127.0.0.1:${address.port}`;
}

async function json<T>(
  route: string,
  init?: RequestInit,
): Promise<{ status: number; data: T & { ok?: boolean; error?: string } }> {
  const response = await fetch(`${apiBase}${route}`, init);
  return { status: response.status, data: await response.json() };
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-platform-runs-api-'));
  __resetSpaceContext();
  setActiveRoot(root);
  const app = connect();
  const plugin = lhUiautoPlugin();
  const configure = plugin.configureServer as unknown as (target: {
    config: { root: string };
    middlewares: connect.Server;
  }) => void;
  configure({ config: { root }, middlewares: app });
  server = http.createServer(app);
  apiBase = `http://127.0.0.1:${(await listen(server)).split(':').pop()}`;
});

after(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  __resetSpaceContext();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('原生平台持久运行 HTTP 控制面', () => {
  it('预览、提交、读取、取消单次运行和批次', async () => {
    const target = {
      implementation: 'miniprogram-automator',
      wsEndpoint: 'ws://127.0.0.1:9420',
      allowedActions: ['snapshot'],
    };
    const plan = [{ id: 'snapshot', type: 'snapshot' }];
    const preview = await json<{ preview: Record<string, unknown> }>(
      '/__tb_uiauto/platform-runs/preview',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target, plan, caseKey: 'orders' }),
      },
    );
    assert.equal(preview.status, 200);
    assert.equal(preview.data.caseId, 'platform:miniprogram-automator:orders');

    const submitted = await json<{ run: { id: string; queueTaskId: string; jobId: string } }>(
      '/__tb_uiauto/platform-runs',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          target,
          plan,
          caseKey: 'orders',
          idempotencyKey: 'platform-api-run',
        }),
      },
    );
    assert.equal(submitted.status, 200);
    assert.equal(submitted.data.run.queueTaskId.startsWith('task_'), true);
    assert.equal(submitted.data.run.jobId.startsWith('job_task_task_'), true);

    const current = await json<{ run: { id: string; status: string } }>(
      `/__tb_uiauto/platform-runs/${submitted.data.run.id}`,
    );
    assert.equal(current.status, 200);
    assert.equal(current.data.run.status, 'queued');
    const cancelled = await json<{ run: { status: string } }>(
      `/__tb_uiauto/platform-runs/${submitted.data.run.id}/cancel`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    );
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.data.run.status, 'cancelling');

    const batch = await json<{ batch: { id: string; items: Array<{ jobId: string }> } }>(
      '/__tb_uiauto/platform-batches',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          target,
          cases: [
            { caseKey: 'order-a', plan },
            { caseKey: 'order-b', plan },
          ],
          idempotencyKey: 'platform-api-batch',
        }),
      },
    );
    assert.equal(batch.status, 200, JSON.stringify(batch.data));
    assert.equal(batch.data.batch.items.length, 2);
    assert.equal(
      batch.data.batch.items.every((item) => item.jobId.startsWith('job_task_task_')),
      true,
    );
    const listed = await json<{ total: number; batches: unknown[] }>(
      '/__tb_uiauto/platform-batches?limit=10',
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.data.total, 1);
    const cancelledBatch = await json<{ batch: { id: string; cancelRequested: boolean } }>(
      `/__tb_uiauto/platform-batches/${batch.data.batch.id}/cancel`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    );
    assert.equal(cancelledBatch.status, 200);
    assert.equal(cancelledBatch.data.batch.id, batch.data.batch.id);
  });
});
