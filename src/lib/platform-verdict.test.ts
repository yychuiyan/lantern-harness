import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  submitPlatformRun,
  submitPlatformBatch,
  runQueuedPlatformRun,
  getPlatformRun,
  loadPlatformExecutionRecords,
} from '../../lh-plugins/uiauto-explorer/platform-runs.mjs';
import { computeFlakyMetrics } from '../../lh-plugins/case-automation/stability.mjs';
import {
  mapPlatformRunQualityItem,
  mapPlatformBatchQualityItem,
} from '../../lh-plugins/quality-gates/sources.mjs';
import { createQualityPlan } from '../../lh-plugins/quality-gates/service.mjs';
import { spaceLocalFile } from '../../builtin/session/space-layout.mjs';

test('平台断言、待确认、失败和截断快照不产生假通过', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-verdict-'));
  try {
    const target = { implementation: 'appium', serverUrl: 'http://127.0.0.1:4723' };
    async function execute(plan: object[], snapshot: object, actionResult = { ok: true }) {
      const queued = submitPlatformRun(root, { target, plan });
      const result = await runQueuedPlatformRun(
        root,
        { payload: { runId: queued.run.id } },
        {},
        {
          adapterFactory: async () => ({
            snapshot: async () => snapshot,
            action: async () => actionResult,
            close: async () => ({ closed: true }),
          }),
        },
      );
      return { run: getPlatformRun(root, queued.run.id), result };
    }
    const snapshot = {
      kind: 'ui-hierarchy',
      content: '<node text="订单完成" resource-id="secret-id"/>',
    };
    const pending = await execute([{ type: 'snapshot' }], snapshot);
    assert.equal(pending.run.status, 'pending_confirmation');
    assert.equal(
      (await execute([{ type: 'assert_text', expected: '订单完成' }], snapshot)).run.status,
      'passed',
    );
    assert.equal(
      (
        await execute([{ type: 'assert_text', expected: '已支付' }], {
          kind: 'component-tree',
          nodes: [{ text: '已支付' }],
        })
      ).run.status,
      'passed',
    );
    assert.equal(
      (await execute([{ type: 'assert_text', expected: 'secret-id' }], snapshot)).run.status,
      'failed',
    );
    assert.equal(
      (
        await execute([{ type: 'assert_text', expected: '订单完成' }], {
          ...snapshot,
          truncated: true,
        })
      ).run.status,
      'blocked',
    );
    assert.equal(
      (await execute([{ type: 'action', action: 'tap' }], snapshot, { ok: false })).run.status,
      'failed',
    );
    assert.throws(
      () =>
        submitPlatformRun(root, {
          target,
          plan: [
            { type: 'assert_text', expected: '订单完成' },
            { type: 'action', action: 'tap' },
          ],
        }),
      /最后一个动作之后/,
    );
    const records = loadPlatformExecutionRecords(root);
    const pendingRecord = records.find((item: { runId: string }) => item.runId === pending.run.id);
    assert.equal(pendingRecord.outcome, 'pending_confirmation');
    const metrics = computeFlakyMetrics([
      { outcome: 'passed', finishedAt: '2026-01-01', durationMs: 1 },
      { outcome: 'cancelled', finishedAt: '2026-01-02', durationMs: 1 },
      { outcome: 'passed', finishedAt: '2026-01-03', durationMs: 1 },
    ]);
    assert.equal(metrics.failed, 0);
    assert.equal(metrics.transitions, 0);
    assert.equal(metrics.classification, 'stable');
    const item = { id: 'i', title: '平台', source: 'platform_run', refId: pending.run.id };
    assert.equal(mapPlatformRunQualityItem(item, pending.run).state, 'pending');
    assert.equal(
      mapPlatformBatchQualityItem(item, {
        status: 'completed',
        items: [{ status: 'passed', evidenceCount: 1 }, { status: 'cancelled' }],
      }).state,
      'blocked',
    );
    const plan = createQualityPlan(root, {
      name: '平台质量',
      items: [{ title: '原生运行', source: 'platform_run', refId: pending.run.id }],
    });
    assert.equal(plan.plan.evaluation.status, 'pending');
    const batch = submitPlatformBatch(root, {
      target,
      cases: [{ caseKey: 'one', plan: [{ type: 'assert_text', expected: '订单完成' }] }],
    });
    const batchRunId = batch.batch.items[0].runId;
    await runQueuedPlatformRun(
      root,
      { payload: { runId: batchRunId } },
      {},
      {
        adapterFactory: async () => ({
          snapshot: async () => snapshot,
          close: async () => ({ closed: true }),
        }),
      },
    );
    const qualityBatch = createQualityPlan(root, {
      name: '平台批次质量',
      items: [{ title: '平台批次', source: 'platform_batch', refId: batch.batch.id }],
    });
    assert.equal(qualityBatch.plan.evaluation.status, 'passed');
    const runPath = spaceLocalFile(
      root,
      'uiauto',
      'platform-runs',
      'runs',
      `${pending.run.id}.json`,
    );
    const legacy = JSON.parse(fs.readFileSync(runPath, 'utf8'));
    legacy.status = 'passed';
    fs.writeFileSync(runPath, JSON.stringify(legacy));
    assert.equal(getPlatformRun(root, pending.run.id).status, 'pending_confirmation');
    assert.equal(
      createQualityPlan(root, {
        name: '历史平台质量',
        items: [{ title: '历史运行', source: 'platform_run', refId: pending.run.id }],
      }).plan.evaluation.status,
      'pending',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
