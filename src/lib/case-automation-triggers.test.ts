import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { getQueueTask } from '../../builtin/queue/client.mjs';
import {
  deleteTrigger,
  dispatchExternalTrigger,
  listTriggerRuns,
  listTriggers,
  rotateTriggerToken,
  runDueTriggers,
  runTriggerNow,
  saveTrigger,
  startTriggerScheduler,
  stopAllTriggerSchedulers,
} from '../../lh-plugins/case-automation/triggers.mjs';
import { getBatch, listBatchRuns } from '../../lh-plugins/case-automation/service.mjs';
import { upsertAutomationLinks } from '../../lh-plugins/case-automation/store.mjs';

let root = '';

const links = [
  {
    automationCaseId: 'TRIGGER-A',
    title: 'A',
    status: 'connected',
    projectId: 'project-a',
    iterationFile: 'tests/a.spec.ts',
  },
  {
    automationCaseId: 'TRIGGER-B',
    title: 'B',
    status: 'connected',
    projectId: 'project-b',
    iterationFile: 'tests/b.spec.ts',
  },
];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-triggers-'));
  upsertAutomationLinks(root, links);
});

afterEach(() => {
  stopAllTriggerSchedulers();
  fs.rmSync(root, { recursive: true, force: true });
});

function triggerInput(overrides: Record<string, unknown> = {}) {
  return {
    name: '夜间回归',
    kind: 'api',
    automationCaseIds: ['TRIGGER-A', 'TRIGGER-B'],
    env: 'qa',
    concurrencyPolicy: 'queue',
    ...overrides,
  };
}

describe('自动化触发策略', () => {
  it('API / CI 令牌只返回一次、按触发器隔离，并提供幂等调用回执', () => {
    const created = saveTrigger(root, triggerInput());
    const apiToken = created.token;
    assert.ok(apiToken?.startsWith('ltr_'));
    assert.equal(created.trigger.tokenConfigured, true);
    assert.equal(listTriggers(root).triggers[0].token, undefined);
    const stored = fs.readFileSync(
      path.join(root, '.lantern', 'local', 'case-automation', 'triggers.json'),
      'utf8',
    );
    assert.equal(stored.includes(apiToken), false);

    const ci = saveTrigger(root, triggerInput({ name: '流水线', kind: 'ci' }));
    assert.throws(
      () =>
        dispatchExternalTrigger(root, created.trigger.id, {
          token: ci.token,
          idempotencyKey: 'scoped-1',
        }),
      /令牌无效/,
    );
    assert.throws(
      () =>
        dispatchExternalTrigger(root, created.trigger.id, {
          token: apiToken,
        }),
      /必须提供幂等键/,
    );
    const accepted = dispatchExternalTrigger(root, created.trigger.id, {
      token: apiToken,
      idempotencyKey: 'api-key-1',
    });
    assert.equal(accepted.dispatched, true);
    assert.equal(accepted.batch?.trigger.kind, 'api');
    assert.equal(accepted.batch?.trigger.source, 'api');
    const duplicate = dispatchExternalTrigger(root, created.trigger.id, {
      token: apiToken,
      idempotencyKey: 'api-key-1',
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.batch?.id, accepted.batch?.id);

    const ciRun = dispatchExternalTrigger(root, ci.trigger.id, {
      token: ci.token,
      idempotencyKey: 'ci-1',
    });
    assert.equal(ciRun.batch?.trigger.kind, 'ci');
    assert.equal(listTriggerRuns(root, { triggerId: created.trigger.id }).total, 1);
    assert.equal(listBatchRuns(root, { triggerKind: 'ci' }).total, 1);

    const currentRevision = listTriggers(root).revision;
    const rotated = rotateTriggerToken(root, created.trigger.id, {
      expectedRevision: currentRevision,
    });
    assert.notEqual(rotated.token, apiToken);
    assert.throws(
      () =>
        dispatchExternalTrigger(root, created.trigger.id, {
          token: apiToken,
          idempotencyKey: 'old-token',
        }),
      /令牌无效/,
    );
    assert.equal(
      dispatchExternalTrigger(root, created.trigger.id, {
        token: rotated.token,
        idempotencyKey: 'new-token',
      }).dispatched,
      true,
    );
  });

  it('queue / skip / replace 并发策略生成不同批次结果', () => {
    const queue = saveTrigger(root, triggerInput({ name: '排队', concurrencyPolicy: 'queue' }));
    const firstQueue = runTriggerNow(root, queue.trigger.id, { idempotencyKey: 'q-1' });
    const secondQueue = runTriggerNow(root, queue.trigger.id, { idempotencyKey: 'q-2' });
    assert.notEqual(firstQueue.batch?.id, secondQueue.batch?.id);

    const skip = saveTrigger(root, triggerInput({ name: '跳过', concurrencyPolicy: 'skip' }));
    const firstSkip = runTriggerNow(root, skip.trigger.id, { idempotencyKey: 's-1' });
    const secondSkip = runTriggerNow(root, skip.trigger.id, { idempotencyKey: 's-2' });
    assert.equal(secondSkip.skipped, true);
    assert.equal(secondSkip.batch, null);
    assert.equal(listTriggerRuns(root, { triggerId: skip.trigger.id, status: 'skipped' }).total, 1);
    assert.equal(getBatch(root, firstSkip.batch!.id).status, 'pending');

    const replace = saveTrigger(root, triggerInput({ name: '替换', concurrencyPolicy: 'replace' }));
    const firstReplace = runTriggerNow(root, replace.trigger.id, { idempotencyKey: 'r-1' });
    const secondReplace = runTriggerNow(root, replace.trigger.id, { idempotencyKey: 'r-2' });
    assert.equal(getBatch(root, firstReplace.batch!.id).status, 'stopped');
    assert.deepEqual(secondReplace.invocation.replacedBatchIds, [firstReplace.batch!.id]);
    assert.equal(getQueueTask(root, firstReplace.batch!.queueTaskId)?.state, 'cancelled');
    assert.equal(getBatch(root, secondReplace.batch!.id).status, 'pending');
  });

  it('定时触发在到期时只创建一个幂等批次，并推进下一时间', () => {
    const startAt = '2026-12-17T01:00:00.000Z';
    const created = saveTrigger(
      root,
      triggerInput({
        name: '每五分钟回归',
        kind: 'schedule',
        concurrencyPolicy: 'queue',
        schedule: { everyMinutes: 5, startAt },
      }),
    );
    assert.equal(created.trigger.schedule.nextRunAt, startAt);
    assert.equal(runDueTriggers(root, { now: new Date('2026-12-17T00:59:00.000Z') }).length, 0);
    const due = runDueTriggers(root, { now: new Date('2026-12-17T01:00:10.000Z') });
    assert.equal(due.length, 1);
    assert.equal(due[0].dispatched, true);
    assert.equal(due[0].batch.trigger.kind, 'schedule');
    assert.equal(due[0].nextRunAt, '2026-12-17T01:05:00.000Z');
    assert.equal(runDueTriggers(root, { now: new Date('2026-12-17T01:00:20.000Z') }).length, 0);
    assert.equal(listBatchRuns(root, { triggerId: created.trigger.id }).total, 1);
    assert.equal(listTriggerRuns(root, { triggerId: created.trigger.id }).total, 1);

    const next = runDueTriggers(root, { now: new Date('2026-12-17T01:05:05.000Z') });
    assert.equal(next.length, 1);
    assert.notEqual(next[0].batch.id, due[0].batch.id);
    assert.equal(next[0].batch.idempotencyKey.startsWith('trigger:'), true);
  });

  it('本地定时调度器自动执行到期触发器并可停止，配置更新和删除受 revision 保护', async () => {
    const created = saveTrigger(
      root,
      triggerInput({
        name: '自动调度',
        kind: 'schedule',
        schedule: {
          everyMinutes: 1,
          startAt: new Date(Date.now() + 80).toISOString(),
        },
      }),
    );
    startTriggerScheduler(root, { pollMs: 25 });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (listTriggerRuns(root, { triggerId: created.trigger.id }).total > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(listTriggerRuns(root, { triggerId: created.trigger.id }).total, 1);
    stopAllTriggerSchedulers();

    const revision = listTriggers(root).revision;
    assert.throws(
      () =>
        saveTrigger(root, {
          id: created.trigger.id,
          expectedRevision: revision - 1,
          name: '冲突',
        }),
      /已变化/,
    );
    const updated = saveTrigger(root, {
      id: created.trigger.id,
      expectedRevision: revision,
      name: '已停用',
      enabled: false,
    });
    assert.equal(updated.trigger.enabled, false);
    assert.throws(
      () => deleteTrigger(root, created.trigger.id, { expectedRevision: revision }),
      /已变化/,
    );
    assert.equal(
      deleteTrigger(root, created.trigger.id, {
        expectedRevision: updated.revision,
      }).deletedId,
      created.trigger.id,
    );
  });
});
