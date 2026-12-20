import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

function readBody(request: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve(text ? JSON.parse(text) : {});
    });
    request.on('error', reject);
  });
}

test('MCP 暴露 API 场景预览、运行及统一 queue_task Job', async () => {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const taskRecord = (idempotencyKey: string) => ({
    id: 'task-1',
    idempotencyKey,
    kind: 'api_run',
    state: 'succeeded',
    priority: 0,
    projectId: '',
    environment: '',
    role: '',
    build: '',
    requirements: {},
    resources: ['api-origin:http://127.0.0.1:3000'],
    payload: { runId: 'run-1' },
    result: { runId: 'run-1', status: 'passed' },
    attempts: 1,
    maxAttempts: 1,
    workerId: 'local',
    leaseId: '',
    leaseExpiresAt: '',
    cancelRequested: false,
    lastError: '',
    progress: 100,
    phase: 'completed',
    eventSeq: 2,
    createdAt: '2026-12-20T06:00:00.000Z',
    updatedAt: '2026-12-20T06:00:01.000Z',
    startedAt: '2026-12-20T06:00:00.000Z',
    finishedAt: '2026-12-20T06:00:01.000Z',
  });
  const server = http.createServer(async (request, response) => {
    const pathname = new URL(request.url || '/', 'http://local').pathname;
    const body = ['POST', 'PUT', 'PATCH'].includes(request.method || '')
      ? await readBody(request)
      : undefined;
    calls.push({ method: request.method || 'GET', path: request.url || '/', body });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (pathname === '/__tb_spaces') {
      response.end(JSON.stringify({ ok: true, activeId: 'space-1' }));
      return;
    }
    if (pathname === '/__tb_api_runner/preview') {
      response.end(JSON.stringify({ ok: true, scenario: { ...body, normalized: true } }));
      return;
    }
    if (pathname === '/__tb_api_runner/runs' && request.method === 'POST') {
      response.end(
        JSON.stringify({
          ok: true,
          run: { id: 'run-1', status: 'queued', name: body.scenario.name || 'API 场景' },
          task: { ...taskRecord(body.idempotencyKey), state: 'queued' },
        }),
      );
      return;
    }
    if (pathname === '/__tb_queue/tasks/task-1') {
      response.end(JSON.stringify({ ok: true, task: taskRecord('mcp-api-run-1') }));
      return;
    }
    if (pathname === '/__tb_api_runner/runs') {
      response.end(JSON.stringify({ ok: true, runs: [{ id: 'run-1', status: 'passed' }] }));
      return;
    }
    if (pathname === '/__tb_api_runner/runs/run-1') {
      response.end(
        JSON.stringify({
          ok: true,
          run: { id: 'run-1', status: 'passed', secretsReturned: false },
        }),
      );
      return;
    }
    if (pathname === '/__tb_api_runner/runs/run-1/cancel') {
      response.end(JSON.stringify({ ok: true, run: { id: 'run-1', status: 'cancelling' } }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ ok: false, error: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  const client = new Client({ name: 'api-runner-mcp-test', version: '1' });
  const mcp = createLanternMcpServer({
    apiBase: `http://127.0.0.1:${address.port}`,
    version: 'test',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const scenario = {
    name: '健康检查',
    baseURL: 'http://127.0.0.1:3000',
    requests: [
      {
        id: 'ping',
        url: '/ping',
        assertions: [{ type: 'status', expected: 200 }],
      },
    ],
  };
  try {
    await Promise.all([client.connect(clientTransport), mcp.connect(serverTransport)]);
    const tools = await client.listTools();
    for (const name of [
      'lantern_api_run_preview',
      'lantern_api_run_submit',
      'lantern_api_run_list',
      'lantern_api_run_get',
      'lantern_api_run_cancel',
    ]) {
      assert.ok(
        tools.tools.some((tool) => tool.name === name),
        `缺少 ${name}`,
      );
    }

    const preview = await client.callTool({
      name: 'lantern_api_run_preview',
      arguments: { scenario },
    });
    assert.notEqual(preview.isError, true, JSON.stringify(preview));
    assert.equal((preview.structuredContent as any)?.scenario?.normalized, true);

    const submitted = await client.callTool({
      name: 'lantern_api_run_submit',
      arguments: { scenario, idempotencyKey: 'mcp-api-run-1' },
    });
    assert.notEqual(submitted.isError, true, JSON.stringify(submitted));
    const submittedData = submitted.structuredContent as any;
    assert.equal(submittedData.run.id, 'run-1');
    assert.equal(submittedData.job.kind, 'queue_task');
    assert.equal(submittedData.job.resource.taskKind, 'api_run');
    assert.equal(submittedData.job.resource.runId, 'run-1');

    const viaJob = await client.callTool({
      name: 'lantern_job_submit',
      arguments: {
        kind: 'queue_task',
        queueKind: 'api_run',
        idempotencyKey: 'mcp-api-job-1',
        payload: { scenario },
      },
    });
    assert.notEqual(viaJob.isError, true, JSON.stringify(viaJob));
    assert.equal((viaJob.structuredContent as any)?.job?.kind, 'queue_task');

    const detail = await client.callTool({
      name: 'lantern_api_run_get',
      arguments: { runId: 'run-1' },
    });
    assert.equal((detail.structuredContent as any)?.run?.secretsReturned, false);
    const listed = await client.callTool({
      name: 'lantern_api_run_list',
      arguments: { status: 'passed', limit: 5 },
    });
    assert.equal((listed.structuredContent as any)?.runs?.length, 1, JSON.stringify(listed));
    const cancelled = await client.callTool({
      name: 'lantern_api_run_cancel',
      arguments: { runId: 'run-1' },
    });
    assert.equal((cancelled.structuredContent as any)?.run?.status, 'cancelling');
    const evidence = await client.callTool({
      name: 'lantern_job_evidence',
      arguments: { jobId: 'job_task_task-1' },
    });
    assert.ok(
      (evidence.structuredContent as any)?.resources?.some(
        (item: any) => item.id === 'api-run-record' && item.uri === '/__tb_api_runner/runs/run-1',
      ),
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === 'GET' && call.path === '/__tb_api_runner/runs?status=passed&limit=5',
      ),
    );
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
