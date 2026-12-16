import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  JOB_CONTRACT_VERSION,
  canTransitionJob,
  createJobEnvelope,
  jobContractSummary,
  transitionJob,
} from '../../builtin/jobs/job-contract.mjs';
import {
  automationBatchJobEvents,
  automationBatchToJob,
} from '../../builtin/jobs/automation-batch-adapter.mjs';
import {
  caseExecutionJobEvents,
  caseExecutionToJob,
} from '../../builtin/jobs/case-execution-job-adapter.mjs';
import {
  RUN_BUNDLE_CONTRACT_VERSION,
  buildJobRunBundle,
  jobEvidenceResources,
} from '../../builtin/jobs/evidence-resources.mjs';
import { casePlanJobEvents, casePlanToJob } from '../../builtin/jobs/case-plan-job-adapter.mjs';

describe('异步 Job 契约', () => {
  it('创建带空间、幂等键和预算的信封，并按状态机推进事件', () => {
    const created = createJobEnvelope(
      {
        id: 'job_001',
        kind: 'agent_run',
        spaceId: '空间 A',
        idempotencyKey: 'case:order-flow:2026-12-16',
        budgets: { maxSteps: 40, maxSeconds: 900 },
        summary: { title: '订单流程', target: '执行单条用例' },
      },
      new Date('2026-12-16T12:00:00.000Z'),
    );
    assert.equal(created.contractVersion, JOB_CONTRACT_VERSION);
    assert.equal(created.state, 'queued');
    assert.equal(created.seq, 0);
    assert.equal(created.spaceId, '空间 A');
    assert.deepEqual(created.budgets, { maxSteps: 40, maxSeconds: 900 });

    const running = transitionJob(created, 'running', {
      at: '2026-12-16T12:00:01.000Z',
    });
    assert.equal(running.job.state, 'running');
    assert.equal(running.job.seq, 1);
    assert.equal(running.event.jobId, 'job_001');
    assert.equal(running.event.type, 'job.running');

    const paused = transitionJob(running.job, 'paused', {
      at: '2026-12-16T12:00:02.000Z',
      data: { reason: '等待继续' },
    });
    assert.equal(paused.job.state, 'paused');
    assert.equal(paused.event.seq, 2);
    assert.equal(paused.event.data.reason, '等待继续');

    const done = transitionJob(transitionJob(paused.job, 'running').job, 'succeeded', {
      data: { evidenceId: 'run_demo' },
    });
    assert.equal(done.job.state, 'succeeded');
    assert.equal(done.job.seq, 4);
  });

  it('终态不可再转换，非法跳转和缺失幂等键会被拒绝', () => {
    const job = createJobEnvelope({
      id: 'job_002',
      kind: 'automation_batch',
      spaceId: 'space-1',
      idempotencyKey: 'batch-1',
    });
    assert.equal(canTransitionJob('queued', 'running'), true);
    assert.equal(canTransitionJob('queued', 'succeeded'), false);
    assert.throws(() => transitionJob(job, 'succeeded'), /不能从 queued 转换到 succeeded/);
    const cancelled = transitionJob(job, 'cancelled');
    assert.throws(() => transitionJob(cancelled.job, 'running'), /不能从 cancelled 转换到 running/);
    assert.throws(
      () =>
        createJobEnvelope({
          id: 'job_003',
          kind: 'agent_run',
          spaceId: 'space-1',
        }),
      /幂等键 不合法/,
    );
    assert.equal(jobContractSummary().states.includes('waiting_user'), true);
  });

  it('把自动化批次映射成统一 Job 和可增量读取的事件', () => {
    const batch = {
      id: 'batch-001',
      status: 'completed',
      env: '测试环境',
      automationCaseIds: ['AUTO-1', 'AUTO-2'],
      createdAt: '2026-12-16T13:00:00.000Z',
      updatedAt: '2026-12-16T13:01:00.000Z',
      items: [
        { automationCaseId: 'AUTO-1', status: 'passed', runId: 'run-1' },
        { automationCaseId: 'AUTO-2', status: 'failed', runId: 'run-2', error: '定位失败' },
      ],
    };
    const job = automationBatchToJob(batch, { spaceId: 'space-1' });
    assert.equal(job.id, 'job_batch_batch-001');
    assert.equal(job.kind, 'automation_batch');
    assert.equal(job.state, 'succeeded');
    assert.equal(job.seq, 5);
    assert.equal(job.resource.id, 'batch-001');

    const events = automationBatchJobEvents(batch, { afterSeq: 3 });
    assert.deepEqual(
      events.map((item) => item.seq),
      [4, 5],
    );
    assert.equal(events[0].type, 'case.finished');
    assert.equal(events[1].type, 'job.succeeded');

    const sharded = automationBatchToJob(
      {
        ...batch,
        parentBatchId: 'batch-000',
        rootBatchId: 'batch-000',
        generation: 1,
        trigger: {
          kind: 'ci',
          id: 'trigger-ci',
          name: '夜间回归',
          source: 'ci',
        },
        shards: [
          {
            id: 'shard-1',
            status: 'completed',
            automationCaseIds: ['AUTO-1'],
          },
          {
            id: 'shard-2',
            status: 'completed',
            automationCaseIds: ['AUTO-2'],
          },
        ],
        summary: {
          status: 'partial',
          total: 2,
          passed: 1,
          failed: 1,
          notRun: 0,
          passRate: 0.5,
          shards: { total: 2, completed: 2, running: 0 },
        },
      },
      { spaceId: 'space-1' },
    );
    assert.equal(sharded.resource.parentBatchId, 'batch-000');
    assert.equal(sharded.resource.rootBatchId, 'batch-000');
    assert.equal(sharded.resource.generation, 1);
    assert.equal(sharded.resource.trigger.kind, 'ci');
    assert.equal(sharded.resource.trigger.id, 'trigger-ci');
    assert.equal(sharded.resource.shards.completed, 2);
    assert.equal(sharded.resource.summary.passRate, 0.5);
    assert.ok(
      automationBatchJobEvents({
        ...batch,
        shards: [{ id: 'shard-1', status: 'completed', automationCaseIds: ['AUTO-1'] }],
      }).some((item) => item.type === 'shard.finished'),
    );
  });

  it('把单条 AI 浏览器执行映射成 agent_run、等待人工状态和事件', () => {
    const run = {
      id: 'run-001',
      status: 'awaiting_confirmation',
      idempotencyKey: 'agent:order:1',
      seq: 7,
      case: { title: '订单状态核对' },
      target: { url: 'https://example.test/orders' },
      createdAt: '2026-12-16T14:00:00.000Z',
      updatedAt: '2026-12-16T14:01:00.000Z',
      events: [
        { id: 'e1', seq: 6, at: '2026-12-16T14:00:30.000Z', type: 'tool', title: '点击提交' },
        { id: 'e2', seq: 7, at: '2026-12-16T14:01:00.000Z', type: 'result', title: '等待确认' },
      ],
    };
    const job = caseExecutionToJob(run, { spaceId: 'space-1' });
    assert.equal(job.id, 'job_agent_run-001');
    assert.equal(job.kind, 'agent_run');
    assert.equal(job.state, 'waiting_user');
    assert.equal(job.seq, 7);
    assert.equal(job.resource.type, 'case_execution');

    const events = caseExecutionJobEvents(run, { afterSeq: 6 });
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'run.result');
    assert.equal(events[0].data.title, '等待确认');
    assert.equal(
      caseExecutionToJob({ ...run, status: 'confirmed', result: { status: '不通过' } }).state,
      'failed',
    );
    assert.equal(
      caseExecutionToJob({ ...run, status: 'confirmed', result: { status: '阻塞' } }).state,
      'blocked',
    );
  });

  it('按任务索引真实存在的证据并生成 v1 Run Bundle', () => {
    const agent = caseExecutionToJob({
      id: 'run-evidence',
      status: 'running',
      seq: 2,
      events: [
        {
          seq: 2,
          type: 'screenshot',
          title: '执行截图',
          url: '/__tb_case_run/runs/run-evidence/shots/01-demo.png',
        },
      ],
      target: { url: 'https://example.test' },
      createdAt: '2026-12-16T14:00:00.000Z',
    });
    const resources = jobEvidenceResources(agent, 'agent_run', {
      id: 'run-evidence',
      events: [
        {
          seq: 2,
          type: 'screenshot',
          title: '执行截图',
          url: '/__tb_case_run/runs/run-evidence/shots/01-demo.png',
        },
      ],
    });
    assert.equal(
      resources.some((item) => item.kind === 'screenshot'),
      true,
    );
    assert.equal(
      resources.some((item) => item.kind === 'run-record'),
      true,
    );
    const bundle = buildJobRunBundle({
      job: agent,
      resources,
      events: [{ seq: 2, type: 'run.screenshot' }],
    });
    assert.equal(bundle.bundleVersion, RUN_BUNDLE_CONTRACT_VERSION);
    assert.equal(bundle.counts.screenshots, 1);
    assert.equal(bundle.sha256.length, 64);
  });

  it('把多用例串行计划映射为可暂停、可等待人工确认的 queue_batch', () => {
    const plan = {
      id: 'plan-001',
      status: 'running',
      idempotencyKey: 'queue:plan:1',
      engine: 'browser',
      environment: { name: '测试环境', build: 'v1' },
      items: [
        { caseId: 'TC-1', title: '用例一', status: 'verified', finalStatus: '通过' },
        { caseId: 'TC-2', title: '用例二', status: 'running', runId: 'run-2' },
      ],
      createdAt: '2026-12-16T15:00:00.000Z',
      updatedAt: '2026-12-16T15:01:00.000Z',
    };
    const job = casePlanToJob(plan, { spaceId: 'space-1' });
    assert.equal(job.id, 'job_queue_plan-001');
    assert.equal(job.kind, 'queue_batch');
    assert.equal(job.state, 'running');
    assert.equal(job.resource.type, 'case_execution_plan');

    const events = casePlanJobEvents(plan, { afterSeq: 2 });
    assert.equal(
      events.some(
        (item) =>
          item.type === 'queue.item' && (item.data as { caseId?: string }).caseId === 'TC-2',
      ),
      true,
    );
    assert.equal(casePlanToJob({ ...plan, status: 'paused' }).state, 'paused');
    assert.equal(casePlanToJob({ ...plan, status: 'awaiting_confirmation' }).state, 'waiting_user');
  });
});
