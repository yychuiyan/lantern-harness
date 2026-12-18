import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

test('MCP 暴露 UI 自动化项目、转换、探索、写盘和运行工具', async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, any> | null }> = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    const path = request.url || '/';
    calls.push({ method: request.method || 'GET', path, body });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (path === '/__tb_uiauto/agent/screenshot') {
      response.end(
        JSON.stringify({
          ok: true,
          file: '01-snapshot.png',
          artifactId: 'art_demo',
          artifact: { id: 'art_demo', mediaType: 'image/png', modelVisible: true },
        }),
      );
      return;
    }
    if (path === '/__tb_uiauto/agent/artifact') {
      response.end(
        JSON.stringify({
          ok: true,
          id: 'art_demo',
          mediaType: 'image/png',
          modelVisible: true,
          data: 'aGVsbG8=',
        }),
      );
      return;
    }
    if (path === '/__tb_uiauto/agent/observations') {
      response.end(JSON.stringify({ ok: true, items: [{ id: 'obs_demo' }] }));
      return;
    }
    if (path === '/__tb_uiauto/agent/observation') {
      response.end(
        JSON.stringify({
          ok: true,
          id: 'obs_demo',
          observationId: 'obs_demo',
          title: '订单列表',
          url: 'https://oa.test/orders',
          count: 1,
          truncated: false,
          snapshot: '- button "查询"',
        }),
      );
      return;
    }
    if (path === '/__tb_uiauto/agent/observation-diff') {
      response.end(
        JSON.stringify({ ok: true, added: 1, removed: 0, changes: [{ type: 'added' }] }),
      );
      return;
    }
    if (path === '/__tb_uiauto/agent/observation-delete') {
      response.end(JSON.stringify({ ok: true, requested: 1, deleted: ['obs_demo'], missing: [] }));
      return;
    }
    if (path.startsWith('/__tb_uiauto/agent/session')) {
      response.end(
        JSON.stringify({
          ok: true,
          session: {
            id: 'session-1',
            projectId: 'project-1',
            target: 'ts',
            baseURL: 'http://oa.test',
            ir: { title: '知识库限额', steps: [{ action: 'goto', url: '/' }] },
          },
        }),
      );
      return;
    }
    response.end(JSON.stringify({ ok: true, projects: [], check: {}, preview: {} }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  const client = new Client({ name: 'automation-mcp-test', version: '1' });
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
      'lantern_uiauto_projects',
      'lantern_uiauto_project_mount',
      'lantern_uiauto_project_update',
      'lantern_uiauto_project_scaffold_preview',
      'lantern_uiauto_project_scaffold_create',
      'lantern_uiauto_project_setup_start',
      'lantern_case_automation_cases',
      'lantern_case_automation_iterations',
      'lantern_case_automation_assess',
      'lantern_case_automation_apply',
      'lantern_case_automation_status',
      'lantern_case_automation_flows',
      'lantern_case_automation_flow_preview',
      'lantern_case_automation_flow_create',
      'lantern_case_automation_run',
      'lantern_case_automation_run_list',
      'lantern_case_automation_run_get',
      'lantern_case_automation_run_summary',
      'lantern_case_automation_run_retry',
      'lantern_case_automation_run_compare',
      'lantern_case_automation_run_stop',
      'lantern_case_automation_trigger_list',
      'lantern_case_automation_trigger_save',
      'lantern_case_automation_trigger_delete',
      'lantern_case_automation_trigger_run',
      'lantern_case_automation_trigger_runs',
      'lantern_case_automation_governance_suggestions',
      'lantern_case_automation_reexplore_create',
      'lantern_case_automation_reexplore_list',
      'lantern_case_automation_reexplore_get',
      'lantern_case_automation_repair_preview',
      'lantern_case_automation_repair_list',
      'lantern_case_automation_repair_get',
      'lantern_case_automation_repair_apply',
      'lantern_case_automation_repair_reject',
      'lantern_uiauto_agent_session_get',
      'lantern_uiauto_agent_open',
      'lantern_uiauto_agent_snapshot',
      'lantern_uiauto_agent_screenshot',
      'lantern_uiauto_agent_observations',
      'lantern_uiauto_agent_observation',
      'lantern_uiauto_agent_observation_diff',
      'lantern_uiauto_agent_observation_delete',
      'lantern_uiauto_agent_action',
      'lantern_uiauto_agent_wait',
      'lantern_uiauto_agent_probe',
      'lantern_uiauto_agent_save',
      'lantern_uiauto_agent_emit',
      'lantern_uiauto_agent_verify',
      'lantern_uiauto_agent_write',
      'lantern_uiauto_agent_close',
    ]) {
      assert.ok(
        tools.tools.some((tool) => tool.name === name),
        `缺少 ${name}`,
      );
    }
    const applyTool = tools.tools.find((tool) => tool.name === 'lantern_case_automation_apply');
    assert.ok(
      (applyTool?.inputSchema as { properties?: Record<string, unknown> }).properties
        ?.selectedAutomationCaseIds,
      '应用评估必须明确选择原子自动化用例',
    );
    const saveTool = tools.tools.find((tool) => tool.name === 'lantern_case_generation_save');
    assert.ok(
      (saveTool?.inputSchema as { properties?: Record<string, unknown> }).properties?.folder,
      '用例保存必须支持 folder',
    );

    await call('lantern_uiauto_projects');
    await call('lantern_uiauto_project_scaffold_preview', {
      parentDir: '/tmp',
      name: 'oa-ui',
      stack: 'playwright',
      options: ['api'],
    });
    await call('lantern_case_automation_cases', { casePath: 'OA_功能测试用例.xlsx' });
    await call('lantern_case_automation_iterations', {
      projectId: 'project-1',
      casePath: 'OA_功能测试用例.xlsx',
    });
    await call('lantern_case_automation_assess', {
      casePath: 'OA_功能测试用例.xlsx',
      caseIds: ['case-1'],
      projectId: 'project-1',
      iteration: 'v1.2',
    });
    await call('lantern_case_automation_apply', {
      assessmentId: 'assessment-1',
      selectedSourceCaseIds: ['case-1'],
      selectedAutomationCaseIds: ['AUTO-1'],
    });
    await call('lantern_case_automation_run', {
      automationCaseIds: ['AUTO-1'],
      shardPolicy: { dimensions: ['project', 'role'], maxShardSize: 10 },
    });
    await call('lantern_case_automation_flow_preview', {
      casePath: 'OA_功能测试用例.xlsx',
      automationCaseIds: ['AUTO-1', 'AUTO-2'],
      projectId: 'project-1',
      iteration: 'v1.2',
      title: 'OA 冒烟',
      kind: 'smoke',
    });
    await call('lantern_case_automation_flow_create', {
      casePath: 'OA_功能测试用例.xlsx',
      automationCaseIds: ['AUTO-1', 'AUTO-2'],
      projectId: 'project-1',
      iteration: 'v1.2',
      title: 'OA 冒烟',
      kind: 'smoke',
    });
    await call('lantern_case_automation_run_get', { batchId: 'batch-1' });
    await call('lantern_case_automation_run_list', { limit: 10, offset: 0, status: 'completed' });
    await call('lantern_case_automation_run_summary', { batchId: 'batch-1' });
    await call('lantern_case_automation_run_retry', { batchId: 'batch-1' });
    await call('lantern_case_automation_run_compare', {
      baselineBatchId: 'batch-1',
      candidateBatchId: 'batch-2',
    });
    await call('lantern_case_automation_run_stop', { batchId: 'batch-1' });
    await call('lantern_case_automation_flaky_list', { limit: 10 });
    await call('lantern_case_automation_flaky_get', { automationCaseId: 'AUTO-1' });
    await call('lantern_case_automation_case_isolate', {
      automationCaseId: 'AUTO-1',
      expectedRevision: 0,
      reason: '偶发失败',
    });
    await call('lantern_case_automation_case_release', {
      automationCaseId: 'AUTO-1',
      expectedRevision: 1,
      reason: '复核恢复',
    });
    await call('lantern_case_automation_review_create', {
      automationCaseId: 'AUTO-1',
      expectedRevision: 2,
      reason: '确认稳定性',
      maxReruns: 2,
    });
    await call('lantern_case_automation_review_list', { limit: 10 });
    await call('lantern_case_automation_review_get', { reviewId: 'review-1' });
    await call('lantern_case_automation_review_rerun', {
      reviewId: 'review-1',
      expectedRevision: 3,
      idempotencyKey: 'review-rerun-1',
    });
    await call('lantern_case_automation_review_decide', {
      reviewId: 'review-1',
      expectedRevision: 4,
      decision: 'flaky',
      note: '通过 / 失败交替',
    });
    await call('lantern_case_automation_governance_suggestions', {
      automationCaseId: 'AUTO-1',
      query: '保存',
      threshold: 2,
      limit: 10,
    });
    await call('lantern_case_automation_reexplore_create', {
      automationCaseId: 'AUTO-1',
      expectedRevision: 5,
      reason: '页面改版',
      focusStepIds: ['p1'],
    });
    await call('lantern_case_automation_reexplore_list', {
      automationCaseId: 'AUTO-1',
      status: 'ready',
      limit: 10,
    });
    await call('lantern_case_automation_reexplore_get', {
      requestId: 'reexplore-1',
    });
    await call('lantern_case_automation_repair_preview', {
      automationCaseId: 'AUTO-1',
      expectedRevision: 6,
      stepId: 'p1',
      runId: 'run-1',
      reason: '固化已验证备选',
    });
    await call('lantern_case_automation_repair_list', {
      automationCaseId: 'AUTO-1',
      status: 'draft',
      limit: 10,
    });
    await call('lantern_case_automation_repair_get', {
      repairId: 'repair-1',
    });
    await call('lantern_case_automation_repair_apply', {
      repairId: 'repair-1',
      expectedRevision: 7,
      confirm: true,
    });
    await call('lantern_case_automation_repair_reject', {
      repairId: 'repair-2',
      expectedRevision: 8,
      reason: '测试数据不适合',
    });
    await call('lantern_case_automation_trigger_list', { kind: 'ci', limit: 10 });
    await call('lantern_case_automation_trigger_save', {
      name: 'CI 回归',
      kind: 'ci',
      automationCaseIds: ['AUTO-1'],
      concurrencyPolicy: 'skip',
    });
    await call('lantern_case_automation_trigger_run', {
      triggerId: 'trigger-1',
      idempotencyKey: 'manual-1',
    });
    await call('lantern_case_automation_trigger_runs', {
      triggerId: 'trigger-1',
      limit: 10,
    });
    await call('lantern_case_automation_trigger_delete', {
      triggerId: 'trigger-1',
      expectedRevision: 2,
    });
    await call('lantern_uiauto_agent_session_get', { sessionId: 'session-1' });
    await call('lantern_uiauto_agent_observations', { sessionId: 'session-1' });
    await call('lantern_uiauto_agent_observation', {
      sessionId: 'session-1',
      observationId: 'obs_demo',
      query: '查询',
    });
    await call('lantern_uiauto_agent_observation_diff', {
      sessionId: 'session-1',
      beforeObservationId: 'obs_before',
      afterObservationId: 'obs_after',
    });
    await call('lantern_uiauto_agent_observation_delete', {
      sessionId: 'session-1',
      observationIds: ['obs_demo'],
    });
    const screenshot = await client.callTool({
      name: 'lantern_uiauto_agent_screenshot',
      arguments: { sessionId: 'session-1', label: '结果' },
    });
    assert.equal(
      (screenshot.content as Array<{ type: string; data?: string }>).some(
        (item) => item.type === 'image' && item.data === 'aGVsbG8=',
      ),
      true,
    );
    await call('lantern_uiauto_agent_emit', { sessionId: 'session-1' });
    await call('lantern_uiauto_agent_write', { sessionId: 'session-1' });

    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_case_automation/assess' &&
          call.body?.projectId === 'project-1',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_case_automation/triggers?includeToken=0' &&
          call.body?.kind === 'ci' &&
          call.body?.concurrencyPolicy === 'skip',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' && call.path === '/__tb_case_automation/triggers/trigger-1/run',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path === '/__tb_case_automation/trigger-runs?triggerId=trigger-1&limit=10',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'DELETE' &&
          call.path === '/__tb_case_automation/triggers/trigger-1' &&
          call.body?.expectedRevision === 2,
      ),
    );
    assert.ok(
      calls.some(
        (item) =>
          item.method === 'POST' &&
          item.path === '/__tb_uiauto/agent/observation' &&
          item.body?.query === '查询',
      ),
    );
    assert.ok(
      calls.some(
        (item) =>
          item.method === 'POST' &&
          item.path === '/__tb_uiauto/agent/screenshot' &&
          item.body?.allowModel === true,
      ),
    );
    assert.ok(
      calls.some(
        (call) => call.method === 'POST' && call.path === '/__tb_case_automation/runs/batch-1/stop',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' && call.path.startsWith('/__tb_case_automation/stability/cases?'),
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_case_automation/stability/cases/AUTO-1/isolate' &&
          call.body?.expectedRevision === 0,
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_case_automation/stability/reviews/review-1/rerun' &&
          call.body?.idempotencyKey === 'review-rerun-1',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_case_automation/stability/reviews/review-1/decision' &&
          call.body?.decision === 'flaky',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path ===
            '/__tb_case_automation/stability/suggestions?automationCaseId=AUTO-1&query=%E4%BF%9D%E5%AD%98&threshold=2&limit=10',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_case_automation/stability/reexplores' &&
          call.body?.focusStepIds?.[0] === 'p1',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path ===
            '/__tb_case_automation/stability/reexplores?automationCaseId=AUTO-1&status=ready&limit=10',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path === '/__tb_case_automation/stability/reexplores/reexplore-1',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_case_automation/stability/repairs/preview' &&
          call.body?.runId === 'run-1',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path ===
            '/__tb_case_automation/stability/repairs?automationCaseId=AUTO-1&status=draft&limit=10',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' && call.path === '/__tb_case_automation/stability/repairs/repair-1',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_case_automation/stability/repairs/repair-1/apply' &&
          call.body?.confirm === true,
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_case_automation/stability/repairs/repair-2/reject' &&
          call.body?.reason === '测试数据不适合',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_case_automation/runs' &&
          call.body?.shardPolicy?.dimensions?.includes('project'),
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path.startsWith('/__tb_case_automation/runs?limit=10&offset=0&status=completed'),
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' && call.path === '/__tb_case_automation/runs/batch-1/summary',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' && call.path === '/__tb_case_automation/runs/batch-1/retry',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path === '/__tb_case_automation/runs/compare?baseline=batch-1&candidate=batch-2',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_case_automation/flows/preview' &&
          call.body?.kind === 'smoke',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_case_automation/flows' &&
          call.body?.automationCaseIds?.length === 2,
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.path === '/__tb_uiauto/agent/emit' &&
          call.body?.projectId === 'project-1' &&
          call.body?.ir?.title === '知识库限额',
      ),
    );
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
