import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';
import { INTERACTIVE_ACTION_NAMES } from '../../lh-plugins/uiauto-explorer/actions.mjs';

test('MCP 能力清单、统一 Job 生命周期和证据资源', async () => {
  let batchStatus = 'pending';
  let agentStatus = 'running';
  let planStatus = 'draft';
  let taskState = 'queued';
  let taskPayload: Record<string, unknown> = {};
  const calls: Array<{ method: string; path: string; body: Record<string, any> | null }> = [];
  const batch = () => ({
    id: 'batch-001',
    status: batchStatus,
    stop: false,
    env: 'test',
    idempotencyKey: 'batch:key',
    automationCaseIds: ['AUTO-1'],
    items:
      batchStatus === 'completed'
        ? [{ automationCaseId: 'AUTO-1', status: 'passed', runId: 'run-1' }]
        : [],
    createdAt: '2026-12-16T13:00:00.000Z',
    updatedAt: '2026-12-16T13:01:00.000Z',
  });
  const run = () => ({
    id: 'run-001',
    status: agentStatus,
    idempotencyKey: 'agent:key',
    seq: 3,
    case: { title: '订单核对' },
    target: { url: 'https://example.test/orders', authPath: '' },
    events: [
      { id: 'e1', seq: 1, at: '2026-12-16T14:00:00.000Z', type: 'status' },
      { id: 'e2', seq: 2, at: '2026-12-16T14:00:01.000Z', type: 'tool' },
      {
        id: 'e3',
        seq: 3,
        at: '2026-12-16T14:00:02.000Z',
        type: 'screenshot',
        title: '最终页面',
        url: '/__tb_case_run/runs/run-001/shots/01-demo.png',
      },
    ],
    createdAt: '2026-12-16T14:00:00.000Z',
    updatedAt: '2026-12-16T14:00:02.000Z',
  });
  const plan = () => ({
    id: 'plan-001',
    status: planStatus,
    idempotencyKey: 'queue:key',
    engine: 'browser',
    environment: { name: 'test', build: '1.0.0' },
    items: [
      { caseId: 'TC-1', title: '用例一', status: 'pending', runId: '' },
      { caseId: 'TC-2', title: '用例二', status: 'pending', runId: '' },
    ],
    createdAt: '2026-12-16T15:00:00.000Z',
    updatedAt: '2026-12-16T15:00:01.000Z',
  });
  const task = () => ({
    id: 'task-001',
    idempotencyKey: 'task:key',
    kind: 'custom',
    state: taskState,
    priority: 5,
    projectId: 'project-1',
    environment: 'test',
    role: 'buyer',
    build: '1.0.0',
    payload: taskPayload,
    requirements: { tags: ['linux'] },
    attempts: 0,
    maxAttempts: 3,
    workerId: '',
    cancelRequested: taskState === 'cancelling' || taskState === 'cancelled',
    eventSeq: 2,
    createdAt: '2026-12-16T16:00:00.000Z',
    updatedAt: '2026-12-16T16:00:02.000Z',
  });

  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    const path = request.url || '/';
    calls.push({ method: request.method || 'GET', path, body });
    if (path === '/__tb_case_run/runs/run-001/shots/01-demo.png') {
      response.setHeader('Content-Type', 'image/png');
      response.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return;
    }
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (path === '/__tb_spaces') {
      response.end(JSON.stringify({ ok: true, activeId: 'space-1', spaces: [] }));
      return;
    }
    if (path === '/__tb_case_automation/runs' && request.method === 'POST') {
      batchStatus = 'pending';
      response.end(JSON.stringify({ ok: true, batch: batch() }));
      return;
    }
    if (path === '/__tb_case_automation/runs/batch-001') {
      response.end(JSON.stringify({ ok: true, batch: batch() }));
      return;
    }
    if (path === '/__tb_case_automation/runs/batch-001/stop') {
      batchStatus = 'stopped';
      response.end(JSON.stringify({ ok: true, batch: batch() }));
      return;
    }
    if (path === '/__tb_case_run/runs' && request.method === 'POST') {
      agentStatus = 'running';
      response.end(JSON.stringify({ ok: true, run: run() }));
      return;
    }
    if (path === '/__tb_case_run/runs/run-001') {
      response.end(JSON.stringify({ ok: true, run: run() }));
      return;
    }
    if (path === '/__tb_case_run/runs/run-001/stop') {
      agentStatus = 'stopped';
      response.end(JSON.stringify({ ok: true, run: run() }));
      return;
    }
    if (path === '/__tb_case_run/plans' && request.method === 'POST') {
      planStatus = 'draft';
      response.end(JSON.stringify({ ok: true, plan: plan() }));
      return;
    }
    if (path === '/__tb_case_run/plans/plan-001/start') {
      planStatus = 'running';
      response.end(JSON.stringify({ ok: true, plan: plan() }));
      return;
    }
    if (path === '/__tb_case_run/plans/plan-001/stop') {
      planStatus = body?.pause === true ? 'paused' : 'stopped';
      response.end(JSON.stringify({ ok: true, plan: plan() }));
      return;
    }
    if (path === '/__tb_case_run/plans/plan-001') {
      response.end(JSON.stringify({ ok: true, plan: plan() }));
      return;
    }
    if (path === '/__tb_queue/tasks' && request.method === 'POST') {
      taskState = 'queued';
      taskPayload = body?.payload || {};
      response.end(JSON.stringify({ ok: true, task: task() }));
      return;
    }
    if (path === '/__tb_queue/tasks/task-001' && request.method === 'GET') {
      response.end(JSON.stringify({ ok: true, task: task() }));
      return;
    }
    if (path.startsWith('/__tb_queue/tasks/task-001/events')) {
      response.end(
        JSON.stringify({
          ok: true,
          events: [
            { taskId: 'task-001', seq: 1, type: 'task.enqueued', data: {} },
            {
              taskId: 'task-001',
              seq: 2,
              type: 'task.progress',
              data: { progress: 40, phase: 'prepare' },
            },
          ],
        }),
      );
      return;
    }
    if (path === '/__tb_queue/tasks/task-001/cancel' && request.method === 'POST') {
      taskState = 'cancelled';
      response.end(JSON.stringify({ ok: true, task: task() }));
      return;
    }
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');

  const client = new Client({ name: 'mcp-jobs-test', version: '1' });
  const mcp = createLanternMcpServer({
    apiBase: `http://127.0.0.1:${address.port}`,
    version: '0.2.24',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return result.structuredContent as Record<string, any>;
  };
  try {
    await Promise.all([client.connect(clientTransport), mcp.connect(serverTransport)]);
    const tools = await client.listTools();
    const unlabeled = tools.tools
      .filter((tool) => {
        const annotations = tool.annotations as
          | { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean }
          | undefined;
        return !(
          typeof annotations?.readOnlyHint === 'boolean' ||
          typeof annotations?.destructiveHint === 'boolean' ||
          typeof annotations?.openWorldHint === 'boolean'
        );
      })
      .map((tool) => tool.name);
    assert.deepEqual(unlabeled, []);
    for (const name of [
      'lantern_capabilities',
      'lantern_job_submit',
      'lantern_job_get',
      'lantern_job_events',
      'lantern_job_wait',
      'lantern_job_pause',
      'lantern_job_handoff',
      'lantern_job_resume',
      'lantern_job_cancel',
      'lantern_agent_trajectory_export',
      'lantern_job_evidence',
      'lantern_job_evidence_read',
      'lantern_job_bundle',
    ]) {
      assert.ok(
        tools.tools.some((tool) => tool.name === name),
        `缺少 ${name}`,
      );
    }
    const actionTool = tools.tools.find((tool) => tool.name === 'lantern_uiauto_agent_action');
    const actionSchema = actionTool?.inputSchema as
      | {
          properties?: {
            action?: { enum?: string[] };
            targetRef?: unknown;
            frameRef?: unknown;
            files?: unknown;
            dialogPolicy?: { enum?: string[] };
          };
        }
      | undefined;
    assert.deepEqual(actionSchema?.properties?.action?.enum, [...INTERACTIVE_ACTION_NAMES]);
    assert.ok(actionSchema?.properties?.targetRef);
    assert.ok(actionSchema?.properties?.frameRef);
    assert.ok(actionSchema?.properties?.files);
    assert.deepEqual(actionSchema?.properties?.dialogPolicy?.enum, ['accept', 'dismiss']);

    const capabilities = await call('lantern_capabilities');
    assert.equal(capabilities.server.version, '0.2.24');
    assert.equal(capabilities.modes.lanternManagedJobs, true);
    assert.deepEqual(capabilities.modes.managedJobKinds, [
      'automation_batch',
      'agent_run',
      'queue_batch',
      'queue_task',
    ]);

    const batchSubmitted = await call('lantern_job_submit', {
      kind: 'automation_batch',
      idempotencyKey: 'batch:key',
      automationCaseIds: ['AUTO-1'],
      env: 'test',
      shardPolicy: { dimensions: ['project'], maxShardSize: 10 },
    });
    assert.equal(batchSubmitted.job.id, 'job_batch_batch-001');
    assert.equal(batchSubmitted.job.state, 'queued');
    assert.ok(
      calls.some(
        (item) =>
          item.path === '/__tb_case_automation/runs' &&
          item.body?.shardPolicy?.dimensions?.[0] === 'project',
      ),
    );
    batchStatus = 'completed';
    const batchJob = await call('lantern_job_get', { jobId: 'job_batch_batch-001' });
    assert.equal(batchJob.job.state, 'succeeded');
    const batchEvents = await call('lantern_job_events', {
      jobId: 'job_batch_batch-001',
      afterSeq: 2,
    });
    assert.ok(batchEvents.events.some((item: any) => item.type === 'case.finished'));
    const pausedBatch = await client.callTool({
      name: 'lantern_job_pause',
      arguments: { jobId: 'job_batch_batch-001' },
    });
    assert.equal(pausedBatch.isError, true);

    const agentSubmitted = await call('lantern_job_submit', {
      kind: 'agent_run',
      idempotencyKey: 'agent:key',
      casePath: '用例管理/功能测试/示例.xlsx',
      rowIndex: 0,
      url: 'https://example.test/orders',
      environment: { name: 'test', build: '1.0.0' },
    });
    assert.equal(agentSubmitted.job.id, 'job_agent_run-001');
    agentStatus = 'awaiting_confirmation';
    const waitedAgent = await call('lantern_job_wait', {
      jobId: 'job_agent_run-001',
      afterSeq: 0,
      timeoutMs: 1000,
    });
    assert.equal(waitedAgent.job.state, 'waiting_user');
    const evidence = await call('lantern_job_evidence', { jobId: 'job_agent_run-001' });
    assert.ok(evidence.resources.some((item: any) => item.kind === 'screenshot'));
    const read = await client.callTool({
      name: 'lantern_job_evidence_read',
      arguments: { jobId: 'job_agent_run-001', evidenceId: 'ev_shot_3' },
    });
    assert.ok(
      (read.content as any[]).some(
        (item) => item.type === 'image' && item.mimeType === 'image/png' && item.data,
      ),
    );
    const bundle = await call('lantern_job_bundle', { jobId: 'job_agent_run-001' });
    assert.equal(bundle.bundleVersion, 1);
    assert.equal(bundle.sha256.length, 64);
    const cancelledAgent = await call('lantern_job_cancel', { jobId: 'job_agent_run-001' });
    assert.equal(cancelledAgent.job.state, 'cancelled');

    const queue = await call('lantern_job_submit', {
      kind: 'queue_batch',
      idempotencyKey: 'queue:key',
      casePath: '用例管理/功能测试/示例.xlsx',
      expectedFileHash: 'hash-1',
      caseIds: ['TC-1', 'TC-2'],
      engine: 'browser',
      url: 'https://example.test',
      environment: { name: 'test', build: '1.0.0' },
    });
    assert.equal(queue.job.id, 'job_queue_plan-001');
    assert.equal(queue.job.state, 'running');
    const pausedQueue = await call('lantern_job_pause', { jobId: 'job_queue_plan-001' });
    assert.equal(pausedQueue.job.state, 'paused');
    const waitedQueue = await call('lantern_job_wait', { jobId: 'job_queue_plan-001' });
    assert.equal(waitedQueue.job.state, 'paused');
    const resumedQueue = await call('lantern_job_resume', { jobId: 'job_queue_plan-001' });
    assert.equal(resumedQueue.job.state, 'running');
    const cancelledQueue = await call('lantern_job_cancel', { jobId: 'job_queue_plan-001' });
    assert.equal(cancelledQueue.job.state, 'cancelled');

    const persistent = await call('lantern_job_submit', {
      kind: 'queue_task',
      idempotencyKey: 'task:key',
      queueKind: 'custom',
      payload: { orderId: 'order-1' },
      requirements: { tags: ['linux'] },
      environment: { name: 'test', role: 'buyer', build: '1.0.0' },
      priority: 5,
      maxAttempts: 3,
    });
    assert.equal(persistent.job.id, 'job_task_task-001');
    assert.equal(persistent.job.kind, 'queue_task');
    assert.equal(persistent.job.state, 'queued');
    assert.equal(persistent.job.resource.type, 'queue_task');
    const fetchedTask = await call('lantern_job_get', { jobId: 'job_task_task-001' });
    assert.equal(fetchedTask.job.resource.taskKind, 'custom');
    assert.equal(
      calls.find((item) => item.path === '/__tb_queue/tasks')?.body?.payload?.orderId,
      'order-1',
    );
    const taskEvents = await call('lantern_job_events', {
      jobId: 'job_task_task-001',
      afterSeq: 1,
    });
    assert.deepEqual(
      taskEvents.events.map((event: { type: string }) => event.type),
      ['job.progress'],
    );
    taskState = 'succeeded';
    const waitedTask = await call('lantern_job_wait', {
      jobId: 'job_task_task-001',
      afterSeq: 1,
      timeoutMs: 1000,
    });
    assert.equal(waitedTask.job.state, 'succeeded');
    taskState = 'queued';
    const cancelledTask = await call('lantern_job_cancel', { jobId: 'job_task_task-001' });
    assert.equal(cancelledTask.job.state, 'cancelled');

    const criticalNames = [
      'lantern_capabilities',
      'lantern_job_submit',
      'lantern_job_get',
      'lantern_job_events',
      'lantern_job_wait',
      'lantern_job_pause',
      'lantern_job_handoff',
      'lantern_job_resume',
      'lantern_job_cancel',
      'lantern_agent_trajectory_export',
      'lantern_job_evidence',
      'lantern_job_evidence_read',
      'lantern_job_bundle',
    ];
    const criticalSnapshot = criticalNames.map((name) => {
      const tool = tools.tools.find((item) => item.name === name);
      assert.ok(tool, `缺少关键工具 ${name}`);
      return {
        name,
        annotations: tool.annotations || {},
        inputSchema: tool.inputSchema || {},
      };
    });
    const catalogHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(criticalSnapshot))
      .digest('hex');
    assert.equal(catalogHash, 'bf1042fe34774eedac334a53cfc77e8164a96bff6af32bf2b2d8b80b5f42b8b1');
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
