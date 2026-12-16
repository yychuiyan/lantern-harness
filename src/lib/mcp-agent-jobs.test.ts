import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

test('MCP 支持目标 Agent 的提交、暂停、接管、恢复和轨迹预览', async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, any> | null }> = [];
  let run: Record<string, any> = {
    version: 1,
    kind: 'goal',
    id: 'run-goal',
    runId: 'run-goal',
    idempotencyKey: 'goal:key',
    goal: { title: '订单核对', text: '进入订单页并核对状态', acceptanceCriteria: [] },
    target: { url: 'https://example.test/orders', authPath: '' },
    status: 'running',
    seq: 4,
    events: [],
    result: null,
    confirmed: null,
    error: '',
    createdAt: '2026-12-16T14:00:00.000Z',
    updatedAt: '2026-12-16T14:00:00.000Z',
  };
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    const path = request.url || '/';
    calls.push({ method: request.method || 'GET', path, body });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (path === '/__tb_spaces') {
      response.end(JSON.stringify({ ok: true, activeId: 'current', spaces: [] }));
      return;
    }
    if (request.method === 'POST' && path === '/__tb_case_run/goals') {
      run = {
        ...run,
        idempotencyKey: body.idempotencyKey,
        goal: {
          title: body.title || '订单核对',
          text: typeof body.goal === 'string' ? body.goal : body.goal.text,
          acceptanceCriteria: body.acceptanceCriteria || body.goal.acceptanceCriteria || [],
        },
        budget: body.budget,
        target: { url: body.url, authPath: '' },
        status: 'running',
      };
      response.end(JSON.stringify({ ok: true, run }));
      return;
    }
    if (request.method === 'GET' && path === '/__tb_case_run/runs/run-goal') {
      response.end(JSON.stringify({ ok: true, run }));
      return;
    }
    if (request.method === 'POST' && path === '/__tb_case_run/runs/run-goal/pause') {
      run = { ...run, status: 'paused', error: '用户暂停执行' };
      response.end(JSON.stringify({ ok: true, run }));
      return;
    }
    if (request.method === 'POST' && path === '/__tb_case_run/runs/run-goal/resume') {
      run = {
        ...run,
        status: 'running',
        error: '',
        checkpoint: { handoffNote: body?.note || '' },
      };
      response.end(JSON.stringify({ ok: true, run }));
      return;
    }
    if (request.method === 'POST' && path === '/__tb_case_run/runs/run-goal/handoff') {
      run = {
        ...run,
        status: 'awaiting_takeover',
        checkpoint: { handoffNote: body?.note || '' },
      };
      response.end(JSON.stringify({ ok: true, run }));
      return;
    }
    if (request.method === 'GET' && path.startsWith('/__tb_case_run/runs/run-goal/trajectory')) {
      response.end(
        JSON.stringify({
          ok: true,
          filename: 'goal-run.spec.ts',
          code: "test('订单核对', async () => {});",
        }),
      );
      return;
    }
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  const client = new Client({ name: 'agent-job-mcp-test', version: '1' });
  const mcp = createLanternMcpServer({
    apiBase: `http://127.0.0.1:${address.port}`,
    version: 'test',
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
    for (const name of [
      'lantern_job_submit',
      'lantern_job_pause',
      'lantern_job_handoff',
      'lantern_job_resume',
      'lantern_job_cancel',
      'lantern_agent_trajectory_export',
    ]) {
      assert.ok(
        tools.tools.some((tool) => tool.name === name),
        `缺少 ${name}`,
      );
    }
    const capabilities = await call('lantern_capabilities');
    assert.equal(capabilities.features?.goalDrivenAgent, true);
    assert.equal(capabilities.features?.agentCheckpointResume, true);
    assert.equal(capabilities.features?.agentHumanTakeover, true);
    assert.equal(capabilities.features?.agentRecoveryHints, true);
    assert.equal(capabilities.features?.agentTrajectoryToScript, true);

    const submitted = await call('lantern_job_submit', {
      kind: 'agent_run',
      idempotencyKey: 'goal:key',
      url: 'https://example.test/orders',
      goal: {
        title: '订单核对',
        text: '进入订单页并核对状态',
        acceptanceCriteria: ['能看到订单状态'],
      },
      budget: { maxRounds: 12, maxTools: 30 },
    });
    assert.equal(submitted.job?.id, 'job_agent_run-goal');
    assert.equal(submitted.job?.resource?.type, 'goal_run');
    assert.equal(submitted.job?.summary?.title, '订单核对');
    assert.equal(submitted.job?.budgets?.maxTools, 30);

    const paused = await call('lantern_job_pause', { jobId: 'job_agent_run-goal' });
    assert.equal(paused.job?.state, 'paused');
    const resumed = await call('lantern_job_resume', {
      jobId: 'job_agent_run-goal',
      note: '继续核对',
    });
    assert.equal(resumed.job?.state, 'running');
    const handoff = await call('lantern_job_handoff', {
      jobId: 'job_agent_run-goal',
      note: '已人工完成登录',
    });
    assert.equal(handoff.job?.state, 'waiting_user');
    const resumedHandoff = await call('lantern_job_resume', {
      jobId: 'job_agent_run-goal',
      note: '继续原任务',
    });
    assert.equal(resumedHandoff.job?.state, 'running');

    run = {
      ...run,
      status: 'confirmed',
      confirmed: { status: '通过', actualResult: '人工核验通过', at: '2026-12-16T14:02:00.000Z' },
    };
    const trajectory = await call('lantern_agent_trajectory_export', {
      jobId: 'job_agent_run-goal',
      target: 'python',
    });
    assert.equal(trajectory.filename, 'goal-run.spec.ts');
    assert.match(trajectory.code, /订单核对/);

    assert.ok(
      calls.some(
        (item) =>
          item.method === 'POST' &&
          item.path === '/__tb_case_run/goals' &&
          item.body?.budget?.maxTools === 30 &&
          item.body?.goal?.acceptanceCriteria?.[0] === '能看到订单状态',
      ),
    );
    assert.ok(
      calls.some(
        (item) =>
          item.method === 'POST' &&
          item.path === '/__tb_case_run/runs/run-goal/resume' &&
          item.body?.note === '继续原任务',
      ),
    );
    assert.ok(
      calls.some(
        (item) =>
          item.method === 'GET' &&
          item.path === '/__tb_case_run/runs/run-goal/trajectory?target=python',
      ),
    );
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
