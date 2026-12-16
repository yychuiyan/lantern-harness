import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  queueTaskJobEvents,
  queueTaskJobId,
  queueTaskToJob,
} from '../../builtin/jobs/queue-task-adapter.mjs';

describe('持久队列统一 Job 适配', () => {
  it('保留任务序号并把取消中状态表达为运行中', () => {
    const job = queueTaskToJob({
      id: 'task_001',
      idempotencyKey: 'queue-1',
      kind: 'case_item',
      state: 'cancelling',
      priority: 3,
      projectId: 'project-a',
      environment: 'test',
      role: 'buyer',
      build: '1.0.0',
      process: 40,
      progress: 40,
      phase: 'checkout',
      attempts: 1,
      maxAttempts: 3,
      workerId: 'worker-1',
      cancelRequested: true,
      eventSeq: 4,
      createdAt: '2026-12-16T10:00:00.000Z',
      updatedAt: '2026-12-16T10:00:04.000Z',
    });

    assert.equal(job.id, queueTaskJobId('task_001'));
    assert.equal(job.kind, 'queue_task');
    assert.equal(job.state, 'running');
    assert.equal(job.seq, 4);
    assert.equal(job.resource.type, 'queue_task');
    assert.equal(job.resource.status, 'cancelling');
    assert.equal(job.resource.cancelRequested, true);
    assert.equal(job.resource.progress, 40);
  });

  it('按 afterSeq 输出统一事件且不把未知事件静默丢失', () => {
    const events = queueTaskJobEvents(
      [
        {
          taskId: 'task_001',
          seq: 1,
          at: '2026-12-16T10:00:00.000Z',
          type: 'task.enqueued',
          data: {},
        },
        {
          taskId: 'task_001',
          seq: 2,
          at: '2026-12-16T10:00:01.000Z',
          type: 'task.progress',
          data: { progress: 50, phase: 'submit' },
        },
        {
          taskId: 'task_001',
          seq: 3,
          at: '2026-12-16T10:00:02.000Z',
          type: 'task.future_event',
          data: { detail: '保留' },
        },
      ],
      { afterSeq: 1 },
    );

    assert.deepEqual(
      events.map((event) => event.type),
      ['job.progress', 'job.queue_event'],
    );
    assert.equal(events[0]?.seq, 2);
    assert.equal(events[0]?.data.queueEventType, 'task.progress');
    assert.equal(events[1]?.data.queueEventType, 'task.future_event');
  });
});
