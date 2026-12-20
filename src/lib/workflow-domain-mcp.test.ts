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

test('领域 MCP 覆盖知识库、个人工作、报告选材、项目关系与人生计划审阅', async () => {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const server = http.createServer(async (request, response) => {
    const pathname = new URL(request.url || '/', 'http://local').pathname;
    const body = ['POST', 'PUT', 'DELETE'].includes(request.method || '')
      ? await readBody(request)
      : undefined;
    calls.push({ method: request.method || 'GET', path: pathname, body });
    response.setHeader('content-type', 'application/json; charset=utf-8');
    if (pathname === '/__tb_todos' && request.method === 'GET') {
      response.end(
        JSON.stringify({
          ok: true,
          items: [
            {
              id: 'todo-1',
              title: '完成回归',
              status: 'in_progress',
              startDate: '2026-12-20',
              dueDate: '2026-12-21',
            },
          ],
        }),
      );
      return;
    }
    if (pathname === '/__tb_todos') {
      response.end(
        JSON.stringify({ ok: true, items: [{ id: 'todo-2', title: body.items?.[0]?.title }] }),
      );
      return;
    }
    if (pathname === '/__tb_tasks') {
      response.statusCode = 503;
      response.end(JSON.stringify({ ok: false, error: '任务服务暂不可用' }));
      return;
    }
    if (pathname === '/__tb_test_stats') {
      response.end(
        JSON.stringify({
          ok: true,
          items: [{ id: 'ts1', date: '2026-12-20', dimensions: ['功能'], count: 8 }],
        }),
      );
      return;
    }
    if (pathname === '/__tb_case_exec') {
      response.end(
        JSON.stringify({
          ok: true,
          items: [
            {
              id: 'ce1',
              date: '2026-12-20',
              project: '订单',
              total: 20,
              pending: 5,
              executed: 15,
              draft: false,
            },
          ],
        }),
      );
      return;
    }
    if (pathname === '/__tb_reports/archive') {
      response.end(
        JSON.stringify({
          ok: true,
          path: '工作汇报/周报/本周.md',
          revision: 'hash-1',
          duplicate: false,
        }),
      );
      return;
    }
    if (pathname === '/__tb_pm') {
      response.end(
        JSON.stringify({
          ok: true,
          projects: [{ id: 'pj1', name: '订单' }],
          iterations: [],
          requirements: [],
          bugs: [],
        }),
      );
      return;
    }
    if (pathname === '/__tb_life') {
      response.end(
        JSON.stringify({
          ok: true,
          yearPlans: [{ id: 'yp1', title: '年度计划', yearCycle: '2026' }],
          objectives: [{ id: 'ob1', title: '质量提升', yearPlanId: 'yp1' }],
          krTasks: [],
          krTodos: [],
          reviews: [],
        }),
      );
      return;
    }
    if (pathname === '/__tb_fs/skill-store' && body?.action === 'list') {
      response.end(JSON.stringify({ ok: true, skills: [] }));
      return;
    }
    if (pathname === '/__tb_fs/skill-store' && body?.action === 'create') {
      response.end(
        JSON.stringify({
          ok: true,
          skill: { id: 'custom-batch', version: 1, hash: 'skill-hash' },
        }),
      );
      return;
    }
    if (pathname === '/__tb_templates/read') {
      response.statusCode = 404;
      response.end(JSON.stringify({ ok: false, error: 'not found' }));
      return;
    }
    if (pathname === '/__tb_templates/write-text') {
      response.end(JSON.stringify({ ok: true, path: body.path }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ ok: false, error: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  const client = new Client({ name: 'workflow-domain-mcp-test', version: '1' });
  const mcp = createLanternMcpServer({
    apiBase: `http://127.0.0.1:${address.port}`,
    version: 'test',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(clientTransport), mcp.connect(serverTransport)]);
    const tools = await client.listTools();
    for (const name of [
      'lantern_knowledge_search',
      'lantern_knowledge_generation_save',
      'lantern_todos',
      'lantern_tasks',
      'lantern_pm_records',
      'lantern_life_records',
      'lantern_life_plan_review',
      'lantern_report_context',
      'lantern_report_preview',
      'lantern_report_archive',
      'lantern_workflow_batch_preview',
      'lantern_workflow_batch_apply',
      'lantern_defect_adapters',
    ]) {
      assert.ok(
        tools.tools.some((tool) => tool.name === name),
        `缺少 ${name}`,
      );
    }

    const todos = await client.callTool({
      name: 'lantern_todos',
      arguments: { action: 'create', item: { title: '补齐回归' } },
    });
    assert.notEqual(todos.isError, true, JSON.stringify(todos));
    assert.equal(calls.at(-1)?.body.items[0].title, '补齐回归');

    const contextResult = await client.callTool({
      name: 'lantern_report_context',
      arguments: { from: '2026-12-20', to: '2026-12-21' },
    });
    assert.notEqual(contextResult.isError, true, JSON.stringify(contextResult));
    const context = contextResult.structuredContent as any;
    assert.equal(context.sources.todos.status, 'ok');
    assert.equal(context.sources.tasks.status, 'missing');
    assert.equal(context.sources.testStats.status, 'ok');
    assert.equal(context.sources.caseExec.status, 'ok');

    const preview = await client.callTool({
      name: 'lantern_report_preview',
      arguments: {
        contextRevision: context.contextRevision,
        fileName: '本周.md',
      },
    });
    assert.notEqual(preview.isError, true, JSON.stringify(preview));
    const previewData = preview.structuredContent as any;
    assert.ok(previewData.gaps.some((item: any) => item.status === 'missing'));
    const archived = await client.callTool({
      name: 'lantern_report_archive',
      arguments: {
        previewRevision: previewData.previewRevision,
        kind: 'week',
        fileName: '本周.md',
        expectedRevision: 'new',
        confirm: true,
        idempotencyKey: 'archive-week-1',
      },
    });
    assert.notEqual(archived.isError, true, JSON.stringify(archived));
    assert.equal((archived.structuredContent as any).path, '工作汇报/周报/本周.md');

    const review = await client.callTool({
      name: 'lantern_life_plan_review',
      arguments: {},
    });
    assert.notEqual(review.isError, true, JSON.stringify(review));
    assert.ok(
      (review.structuredContent as any).issues.some((item: any) => item.code === 'REVIEW_MISSING'),
    );

    const batchPreview = await client.callTool({
      name: 'lantern_workflow_batch_preview',
      arguments: {
        changes: [
          {
            scope: 'skill',
            action: 'create',
            name: '批量新技能',
            content: '# 新技能\n执行受控流程',
          },
          {
            scope: 'template',
            action: 'write',
            path: 'functional/new-template.md',
            content: '# 新模板',
            expectedRevision: 'new',
          },
        ],
      },
    });
    assert.notEqual(batchPreview.isError, true, JSON.stringify(batchPreview));
    const batchData = batchPreview.structuredContent as any;
    assert.equal(batchData.canApply, true);
    const applied = await client.callTool({
      name: 'lantern_workflow_batch_apply',
      arguments: {
        previewId: batchData.previewId,
        previewRevision: batchData.previewRevision,
        confirm: true,
        idempotencyKey: 'workflow-batch-1',
      },
    });
    assert.notEqual(applied.isError, true, JSON.stringify(applied));
    assert.equal((applied.structuredContent as any).complete, true);
    assert.equal((applied.structuredContent as any).applied, 2);
  } finally {
    await client.close().catch(() => {});
    await mcp.close().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
