import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  applyAssessment,
  caseAutomationSkillHash,
  compareBatchRuns,
  getBatch,
  getBatchSummary,
  listBatchRuns,
  listIterations,
  normalizeAssessments,
  refreshAutomationLinks,
  retryFailedBatch,
  runQueuedAutomationBatch,
  sourceDocument,
  startBatch,
  stopBatch,
} from '../../lh-plugins/case-automation/service.mjs';
import { caseContentFingerprint } from '../../lh-plugins/case-execution/assets.mjs';
import {
  automationSummaryForCase,
  automationSummaryForFile,
  readAutomationLinks,
  rememberAssessments,
  upsertAutomationLinks,
  writeAssessment,
  writeBatch,
  writeBatchShard,
  readBatch,
} from '../../lh-plugins/case-automation/store.mjs';
import { readTable, writeTableAtomic } from '../../lh-plugins/case-automation/tables.mjs';
import { emitFiles } from '../../lh-plugins/uiauto-explorer/emit-files.mjs';
import { mergeAutomationSpecBlock } from '../../lh-plugins/uiauto-explorer/merge.mjs';
import { uiautoStorePaths } from '../../lh-plugins/lh-uiauto.mjs';
import { getQueueTask } from '../../builtin/queue/client.mjs';
import { startLocalQueueWorker, stopLocalQueueWorker } from '../../lh-plugins/lh-queue.mjs';

let root = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-case-automation-'));
});

afterEach(async () => {
  await stopLocalQueueWorker(root, { abortInFlight: true }).catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});
async function waitUntil(condition: () => boolean, label: string, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('功能用例转 UI 自动化', () => {
  it('可执行 Plan 没有角色时不会误标为可自动化', () => {
    const result = normalizeAssessments(
      {
        cases: [
          {
            sourceCaseId: 's1',
            decision: 'automatable',
            executionMode: 'auto',
            gateEligible: true,
            reason: '页面可操作',
            automationCases: [
              {
                title: '打开工单页',
                plan: [
                  { action: 'goto', url: '/ticket' },
                  {
                    action: 'expect',
                    target: '工单列表',
                    locator: { kind: 'text', value: '工单列表' },
                    text: '工单列表',
                  },
                ],
              },
            ],
          },
        ],
      },
      [
        {
          id: 's1',
          no: 'TC-1',
          title: '打开工单页',
          precondition: '',
          steps: '',
          expected: '工单列表',
          priority: 'P0',
          fields: [],
        },
      ],
      { id: 'ui-1', name: '坐席 UI', framework: 'playwright' },
      'v1.0',
      'tests/iteration/v1.0.spec.ts',
    )[0];
    assert.ok(result);
    assert.equal(result.executionMode, 'manual');
    assert.match(result.manualReason, /未识别执行角色/);
    assert.equal(result.gateEligible, false);
    assert.equal(result.automationCases.length, 0);
  });

  it('建议转接口或退役的用例不会进入当前 UI 自动化', () => {
    const sourceCase = {
      id: 's2',
      no: 'TC-2',
      title: '查询接口返回 200',
      precondition: '',
      steps: '',
      expected: '返回 200',
      priority: 'P1',
      fields: [],
    };
    const result = normalizeAssessments(
      {
        cases: [
          {
            sourceCaseId: 's2',
            decision: 'automatable',
            executionMode: 'auto',
            scopeAction: 'move_to_api',
            requiredRoles: [{ roleId: 'clerk', roleName: '受理员', reason: '执行人' }],
            automationCases: [
              {
                title: '查询接口',
                target: '查询结果',
                actorRoleId: 'clerk',
                requiredRoleIds: ['clerk'],
                plan: [
                  { action: 'goto', url: '/ticket' },
                  {
                    action: 'expect',
                    target: '查询结果',
                    locator: { kind: 'text', value: '查询结果' },
                    text: '查询结果',
                  },
                ],
              },
            ],
          },
        ],
      },
      [sourceCase],
      { id: 'ui-1', name: '坐席 UI', framework: 'playwright' },
      'v1.0',
      'tests/iteration/v1.0.spec.ts',
    )[0];
    assert.ok(result);
    assert.equal(result.decision, 'not_automatable');
    assert.equal(result.executionMode, 'manual');
    assert.match(result.manualReason, /接口测试/);
    assert.equal(result.gateEligible, false);
    assert.equal(result.automationCases.length, 0);
  });

  it('automitable 但执行方式为 manual 时不会写入 UI 自动化', () => {
    const result = normalizeAssessments(
      {
        cases: [
          {
            sourceCaseId: 's3',
            decision: 'automatable',
            executionMode: 'manual',
            requiredRoles: [{ roleId: 'clerk', roleName: '受理员', reason: '执行人' }],
            automationCases: [
              {
                title: '打开工单页',
                target: '工单列表',
                actorRoleId: 'clerk',
                requiredRoleIds: ['clerk'],
                plan: [
                  { action: 'goto', url: '/ticket' },
                  {
                    action: 'expect',
                    target: '工单列表',
                    locator: { kind: 'text', value: '工单列表' },
                    text: '工单列表',
                  },
                ],
              },
            ],
          },
        ],
      },
      [
        {
          id: 's3',
          no: 'TC-3',
          title: '打开工单页',
          precondition: '',
          steps: '',
          expected: '工单列表',
          priority: 'P1',
          fields: [],
        },
      ],
      { id: 'ui-1', name: '坐席 UI', framework: 'playwright' },
      'v1.0',
      'tests/iteration/v1.0.spec.ts',
    )[0];
    assert.ok(result);
    assert.equal(result.decision, 'needs_manual');
    assert.match(result.manualReason, /手动执行/);
    assert.equal(result.automationCases.length, 0);
  });

  it('来源用例文档返回已记录的自动化评估状态', async () => {
    const dir = path.join(root, '用例管理', '功能测试');
    fs.mkdirSync(dir, { recursive: true });
    const relative = '功能测试/评估状态.md';
    fs.writeFileSync(
      path.join(root, '用例管理', relative),
      [
        '| 用例编号 | 用例标题 | 测试步骤 | 预期结果 | 用例状态 | 实际结果 |',
        '| --- | --- | --- | --- | --- | --- |',
        '| TC-1 | 创建工单 | 打开页面并提交 | 创建成功 | 待验证 |  |',
      ].join('\n'),
      'utf8',
    );
    const first = await sourceDocument(root, relative);
    assert.equal(first.cases[0]?.automation?.status, 'not_configured');
    rememberAssessments(root, relative, first.cases[0]!.id, [
      { decision: 'automatable', reason: '可由 UI 完成' },
    ]);
    const second = await sourceDocument(root, relative);
    assert.equal(second.cases[0]?.automation?.status, 'automatable');
    assert.equal(second.cases[0]?.automation?.total, 0);
  });

  it('CSV、Markdown、XLSX 自动化用例文件可增量读写', async () => {
    const headers = ['自动化用例编号', '自动化用例标题', '运行状态'];
    for (const ext of ['.csv', '.md', '.xlsx']) {
      const file = path.join(root, `自动化测试用例${ext}`);
      await writeTableAtomic(file, ext, headers, [
        { 自动化用例编号: 'AUTO-1', 自动化用例标题: '创建工单', 运行状态: '待运行' },
      ]);
      const first = await readTable(file, ext);
      const firstRows = first.rows as Array<Record<string, string>>;
      assert.equal(firstRows[0]?.['自动化用例标题'], '创建工单');
      firstRows.push({ 自动化用例编号: 'AUTO-2', 自动化用例标题: '查询工单', 运行状态: '' });
      await writeTableAtomic(file, ext, headers, firstRows);
      const second = await readTable(file, ext);
      const secondRows = second.rows as Array<Record<string, string>>;
      assert.equal(secondRows.length, 2);
      assert.equal(secondRows[1]?.['自动化用例编号'], 'AUTO-2');
    }
  });

  it('iteration 测试块带唯一 tag、annotation 和可替换边界', () => {
    const ir = {
      title: '创建工单',
      target: 'ts',
      automationCaseId: 'AUTO-ABC123',
      tag: '@smoke',
      steps: [
        { action: 'goto', url: '/' },
        { action: 'click', locator: { kind: 'role', role: 'button', name: '新建工单' } },
        {
          action: 'expect',
          locator: { kind: 'text', value: '创建成功' },
          text: '创建成功',
        },
      ],
    };
    const incoming = emitFiles(ir, 'ts', { testDir: 'tests/iteration' }).files.find(
      (file) => file.role === 'spec',
    )?.content;
    assert.ok(incoming);
    assert.match(incoming, /@lantern-auto-abc123/);
    assert.match(incoming, /com\.lantern\.automationCaseId/);
    const existing = `import { test, expect } from '@playwright/test';\n\ntest('人工用例', async () => {\n  expect(true).toBeTruthy();\n});\n`;
    const first = mergeAutomationSpecBlock(existing, incoming!);
    assert.ok(first && !first.unchanged);
    assert.match(first.content, /人工用例/);
    const second = mergeAutomationSpecBlock(
      first.content,
      incoming!.replace('test.describe("创建工单"', 'test.describe("创建工单-更新"'),
    );
    assert.ok(second && !second.unchanged);
    assert.equal((second.content.match(/lantern-automation:start/g) || []).length, 1);
    assert.match(second.content, /创建工单-更新/);
    assert.match(second.content, /人工用例/);
  });

  it('合并流程块时补齐 expect 导入但不重复 test', () => {
    const existing =
      "import { test } from '@playwright/test';\n\ntest('已有用例', async () => {});\n";
    const incoming = [
      "import { test, expect } from '@playwright/test';",
      '',
      '/* lantern-automation:start FLOW-1 */',
      "test.describe('流程', () => {",
      "  test('流程', async () => { expect(true).toBeTruthy(); });",
      '});',
      '/* lantern-automation:end FLOW-1 */',
    ].join('\n');
    const merged = mergeAutomationSpecBlock(existing, incoming);
    assert.ok(merged);
    assert.equal((merged.content.match(/import \{ test/g) || []).length, 1);
    assert.match(merged.content, /import \{ test, expect \} from '@playwright\/test';/);
  });

  it('自动化和评估状态可按 caseId 与文件聚合', () => {
    upsertAutomationLinks(root, [
      {
        automationCaseId: 'AUTO-1',
        title: '创建工单',
        source: {
          casePath: '功能测试/工单.xlsx',
          caseId: 'case-1',
          caseNo: '1',
          title: '创建工单',
          fingerprint: 'fp',
        },
        status: 'passed',
        projectId: 'p1',
        projectName: '工单 UI',
        iteration: 'v1.12',
        iterationFile: 'tests/iteration/v1.12.spec.ts',
        tag: '@lantern-auto-1',
      },
    ]);
    rememberAssessments(root, '功能测试/工单.xlsx', 'case-2', [
      { decision: 'needs_manual', reason: '需要短信验证码' },
    ]);
    const passed = automationSummaryForCase(root, '功能测试/工单.xlsx', 'case-1');
    assert.equal(passed.status, 'passed');
    assert.equal(passed.passed, 1);
    const manual = automationSummaryForCase(root, '功能测试/工单.xlsx', 'case-2');
    assert.equal(manual.status, 'needs_manual');
    assert.equal(automationSummaryForFile(root, '功能测试/工单.xlsx')?.status, 'partial');
  });

  it('只向 UI 项目列出其 iteration 文件并按源文件名预选', () => {
    const projectDir = path.join(root, 'framework');
    fs.mkdirSync(path.join(projectDir, 'tests', 'iteration'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, 'playwright.config.ts'),
      "export default { testDir: './tests' };\n",
    );
    fs.writeFileSync(path.join(projectDir, 'package.json'), '{"name":"ui"}');
    fs.writeFileSync(path.join(projectDir, 'node_modules', '.bin', 'playwright'), '');
    fs.writeFileSync(path.join(projectDir, 'tests', 'iteration', 'v1.12.spec.ts'), '');
    fs.mkdirSync(path.dirname(uiautoStorePaths(root).projectsFile), { recursive: true });
    fs.writeFileSync(
      uiautoStorePaths(root).projectsFile,
      JSON.stringify({
        version: 1,
        projects: [{ id: 'ui-1', name: 'UI 项目', dir: projectDir, framework: 'playwright' }],
        runs: [],
      }),
    );
    const data = listIterations(root, 'ui-1', '产品V1.12_功能测试用例.xlsx');
    assert.equal(data.project.kind, 'ui');
    assert.equal(data.suggestedIteration, 'v1.12');
    assert.deepEqual(
      data.files.map((file: { name: string }) => file.name),
      ['v1.12.spec.ts'],
    );
  });

  it('源用例、iteration 文件或测试块变化时标记过期，恢复后解除', () => {
    const projectDir = path.join(root, 'framework');
    const spec = 'tests/iteration/v1.12.spec.ts';
    const specAbs = path.join(projectDir, spec);
    fs.mkdirSync(path.dirname(specAbs), { recursive: true });
    fs.writeFileSync(
      specAbs,
      [
        '/* lantern-automation:start AUTO-1 */',
        "test('创建工单', async () => {});",
        '/* lantern-automation:end AUTO-1 */',
      ].join('\n'),
    );
    fs.mkdirSync(path.join(root, '用例管理', '自动化测试'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '用例管理', '自动化测试', '工单_自动化测试用例.md'),
      '| 自动化用例编号 |\n|---|\n| AUTO-1 |\n',
    );
    fs.mkdirSync(path.dirname(uiautoStorePaths(root).projectsFile), { recursive: true });
    fs.writeFileSync(
      uiautoStorePaths(root).projectsFile,
      JSON.stringify({
        version: 1,
        projects: [{ id: 'ui-1', name: 'UI 项目', dir: projectDir, framework: 'playwright' }],
        runs: [],
      }),
    );
    const document = {
      path: '功能测试/工单.xlsx',
      cases: [
        {
          id: 'case-1',
          title: '创建工单',
          precondition: '',
          steps: '点击新建',
          expected: '创建成功',
          fields: [],
        },
      ],
    };
    const fingerprint = caseContentFingerprint(document.cases[0]);
    upsertAutomationLinks(root, [
      {
        automationCaseId: 'AUTO-1',
        title: '创建工单',
        source: {
          casePath: document.path,
          caseId: 'case-1',
          fingerprint,
        },
        projectId: 'ui-1',
        automationFilePath: '自动化测试/工单_自动化测试用例.md',
        iterationFile: spec,
        scriptPath: spec,
        status: 'passed',
        tag: '@lantern-auto-1',
      },
    ]);

    const refresh = () =>
      refreshAutomationLinks(root, document) as Record<string, Record<string, string>>;
    let summary = refresh()['AUTO-1'];
    assert.equal(summary.status, 'passed');

    document.cases[0].steps = '点击新建工单';
    summary = refresh()['AUTO-1'];
    assert.equal(summary.status, 'stale');
    assert.match(summary.staleReason, /来源功能用例内容已变化/);

    document.cases[0].steps = '点击新建';
    summary = refresh()['AUTO-1'];
    assert.equal(summary.status, 'passed');

    fs.writeFileSync(specAbs, "test('其他用例', async () => {});\n");
    summary = refresh()['AUTO-1'];
    assert.equal(summary.status, 'stale');
    assert.match(summary.staleReason, /测试块已缺失/);
  });

  it('服务重启后遗留的运行批次显示为中断，不会永久停在运行中', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    writeBatch(root, {
      id,
      status: 'running',
      env: '',
      automationCaseIds: ['AUTO-1'],
      items: [],
      stop: false,
      activeRunId: '',
      createdAt: new Date().toISOString(),
    });
    const batch = getBatch(root, id);
    assert.equal(batch.status, 'interrupted');
    assert.match(batch.error, /服务已重启/);
  });

  it('相同幂等键重复提交自动化批次会返回原任务', () => {
    const id = '00000000-0000-4000-8000-000000000002';
    writeBatch(root, {
      id,
      status: 'completed',
      env: 'test',
      idempotencyKey: 'order:batch:2026-12-16',
      automationCaseIds: ['AUTO-1'],
      items: [],
      stop: false,
      activeRunId: '',
      createdAt: new Date().toISOString(),
    });
    const repeated = startBatch(root, {
      automationCaseIds: ['AUTO-1'],
      env: 'test',
      idempotencyKey: 'order:batch:2026-12-16',
    });
    assert.equal(repeated.id, id);
    assert.equal(repeated.status, 'completed');
  });

  it('自动化批次进入持久队列，不同项目可排队，同项目使用互斥资源键', () => {
    upsertAutomationLinks(root, [
      {
        automationCaseId: 'AUTO-A',
        title: '项目 A',
        status: 'connected',
        projectId: 'project-a',
        iterationFile: 'tests/iteration/a.spec.ts',
        tag: '@a',
      },
      {
        automationCaseId: 'AUTO-B',
        title: '项目 B',
        status: 'connected',
        projectId: 'project-b',
        iterationFile: 'tests/iteration/b.spec.ts',
        tag: '@b',
      },
      {
        automationCaseId: 'AUTO-C',
        title: '项目 A 第二个批次',
        status: 'connected',
        projectId: 'project-a',
        iterationFile: 'tests/iteration/c.spec.ts',
        tag: '@c',
      },
    ]);

    const first = startBatch(root, { automationCaseIds: ['AUTO-A'], env: 'qa' });
    const second = startBatch(root, { automationCaseIds: ['AUTO-B'], env: 'qa' });
    const third = startBatch(root, { automationCaseIds: ['AUTO-C'], env: 'qa' });
    const firstTask = getQueueTask(root, first.queueTaskId);
    const secondTask = getQueueTask(root, second.queueTaskId);
    const thirdTask = getQueueTask(root, third.queueTaskId);

    assert.equal(firstTask?.state, 'queued');
    assert.equal(secondTask?.state, 'queued');
    assert.equal(thirdTask?.state, 'queued');
    assert.ok(firstTask?.resources.includes('project:project-a'));
    assert.ok(secondTask?.resources.includes('project:project-b'));
    assert.ok(thirdTask?.resources.includes('project:project-a'));
    assert.ok(firstTask?.resources.includes('environment:qa'));
    assert.equal(firstTask?.payload.batchId, first.id);
  });

  it('同一批次按项目、角色、版本拆成持久分片，停止时取消全部任务', () => {
    upsertAutomationLinks(root, [
      {
        automationCaseId: 'AUTO-SHARD-A',
        title: 'A',
        status: 'connected',
        projectId: 'project-a',
        actorRoleId: 'buyer',
        requiredRoleIds: ['buyer'],
        iteration: 'v1',
        iterationFile: 'tests/iteration/a.spec.ts',
        tag: '@a',
      },
      {
        automationCaseId: 'AUTO-SHARD-B',
        title: 'B',
        status: 'connected',
        projectId: 'project-a',
        actorRoleId: 'seller',
        requiredRoleIds: ['seller'],
        iteration: 'v1',
        iterationFile: 'tests/iteration/b.spec.ts',
        tag: '@b',
      },
      {
        automationCaseId: 'AUTO-SHARD-C',
        title: 'C',
        status: 'connected',
        projectId: 'project-b',
        actorRoleId: 'buyer',
        requiredRoleIds: ['buyer'],
        iteration: 'v2',
        iterationFile: 'tests/iteration/c.spec.ts',
        tag: '@c',
      },
    ]);
    const batch = startBatch(root, {
      automationCaseIds: ['AUTO-SHARD-A', 'AUTO-SHARD-B', 'AUTO-SHARD-C'],
      env: 'qa',
      shardPolicy: {
        dimensions: ['project', 'role', 'version'],
        maxShardSize: 1,
      },
    });

    assert.equal(batch.shards.length, 3);
    assert.equal(batch.queueTaskIds.length, 3);
    assert.equal(batch.summary.total, 3);
    assert.equal(batch.summary.notRun, 3);
    assert.equal(batch.summary.shards.pending, 3);
    for (const shard of batch.shards) {
      const task = getQueueTask(root, shard.queueTaskId);
      assert.equal(task?.kind, 'automation_batch');
      assert.equal(task?.state, 'queued');
      assert.equal(task?.payload.shardId, shard.id);
      assert.ok(task?.resources.some((resource: string) => resource.startsWith('project:')));
      assert.ok(task?.resources.some((resource: string) => resource.startsWith('account:')));
      assert.equal(task?.resources.includes('environment:qa'), false);
    }

    const stopped = stopBatch(root, batch.id);
    assert.equal(stopped.status, 'stopped');
    assert.equal(
      batch.queueTaskIds.every(
        (taskId: string) => getQueueTask(root, taskId)?.state === 'cancelled',
      ),
      true,
    );
  });

  it('停止排队中的自动化批次会取消对应持久任务', () => {
    upsertAutomationLinks(root, [
      {
        automationCaseId: 'AUTO-STOP',
        title: '待停止批次',
        status: 'connected',
        projectId: 'project-stop',
        iterationFile: 'tests/iteration/stop.spec.ts',
        tag: '@stop',
      },
    ]);
    const batch = startBatch(root, { automationCaseIds: ['AUTO-STOP'] });
    const stopped = stopBatch(root, batch.id);
    assert.equal(stopped.status, 'stopped');
    assert.equal(getQueueTask(root, batch.queueTaskId)?.state, 'cancelled');
    assert.equal(getBatch(root, batch.id).status, 'stopped');
  });

  it('租约失效时保留自动化批次运行态，交给回收后的新 Worker 继续', async () => {
    upsertAutomationLinks(root, [
      {
        automationCaseId: 'AUTO-LEASE',
        title: '租约恢复批次',
        status: 'connected',
        projectId: 'project-lease',
        iterationFile: 'tests/iteration/lease.spec.ts',
        tag: '@lease',
      },
    ]);
    const batch = startBatch(root, { automationCaseIds: ['AUTO-LEASE'] });
    const controller = new AbortController();
    controller.abort(Object.assign(new Error('租约已失效'), { code: 'LEASE_LOST' }));
    await assert.rejects(
      () =>
        runQueuedAutomationBatch(
          root,
          {
            id: batch.queueTaskId,
            payload: {
              batchId: batch.id,
              executionVersion: 1,
              shardId: batch.shards[0].id,
            },
          },
          { signal: controller.signal },
        ),
      (error: { code?: string }) => error.code === 'LEASE_LOST',
    );
    assert.equal(getBatch(root, batch.id).status, 'running');
  });

  it('仅按失败用例创建关联重试批次，保留原结果且重复提交返回同一子批次', () => {
    upsertAutomationLinks(root, [
      {
        automationCaseId: 'AUTO-RETRY-A',
        title: '已通过',
        status: 'connected',
        projectId: 'project-retry',
        iterationFile: 'tests/iteration/a.spec.ts',
      },
      {
        automationCaseId: 'AUTO-RETRY-B',
        title: '失败 B',
        status: 'connected',
        projectId: 'project-retry',
        iterationFile: 'tests/iteration/b.spec.ts',
      },
      {
        automationCaseId: 'AUTO-RETRY-C',
        title: '失败 C',
        status: 'connected',
        projectId: 'project-retry-2',
        iterationFile: 'tests/iteration/c.spec.ts',
      },
    ]);
    const parentId = '00000000-0000-4000-8000-000000000220';
    writeBatch(root, {
      id: parentId,
      status: 'completed',
      env: 'qa',
      automationCaseIds: ['AUTO-RETRY-A', 'AUTO-RETRY-B', 'AUTO-RETRY-C', 'AUTO-RETRY-D'],
      items: [
        { automationCaseId: 'AUTO-RETRY-A', status: 'passed', runId: 'run-a' },
        { automationCaseId: 'AUTO-RETRY-B', status: 'failed', runId: 'run-b' },
        { automationCaseId: 'AUTO-RETRY-C', status: 'failed', runId: 'run-c' },
        { automationCaseId: 'AUTO-RETRY-D', status: 'skipped' },
      ],
      stop: false,
      activeRunId: '',
      createdAt: '2026-12-16T12:00:00.000Z',
    });
    const sourceBefore = readBatch(root, parentId);
    assert.equal(getBatchSummary(root, parentId).summary.skipped, 1);
    const retry = retryFailedBatch(root, parentId);

    assert.deepEqual(retry.automationCaseIds, ['AUTO-RETRY-B', 'AUTO-RETRY-C']);
    assert.equal(retry.parentBatchId, parentId);
    assert.equal(retry.retryOfBatchId, parentId);
    assert.equal(retry.rootBatchId, parentId);
    assert.equal(retry.generation, 1);
    assert.equal(retry.shards.length, 2);
    const sourceAfter = readBatch(root, parentId);
    assert.deepEqual(sourceAfter?.items, sourceBefore?.items);
    assert.deepEqual(sourceAfter?.retryBatchIds, [retry.id]);

    const repeated = retryFailedBatch(root, parentId);
    assert.equal(repeated.id, retry.id);
    assert.deepEqual(readBatch(root, parentId)?.retryBatchIds, [retry.id]);

    const page = listBatchRuns(root, { limit: 1, offset: 0 });
    assert.equal(page.total, 2);
    assert.equal(page.batches.length, 1);
    assert.equal(page.batches[0].id, retry.id);
    assert.equal(page.nextOffset, 1);
    assert.equal(listBatchRuns(root, { rootBatchId: parentId }).total, 2);
    assert.equal(getBatchSummary(root, retry.id).summary.parentBatchId, parentId);
    assert.equal(compareBatchRuns(root, parentId, retry.id).comparable, false);
  });

  it('重复投递已完成分片任务不会再次启动自动化用例', async () => {
    const batchId = '00000000-0000-4000-8000-000000000221';
    const taskId = 'task-duplicate-shard';
    writeBatch(root, {
      version: 2,
      id: batchId,
      status: 'running',
      env: 'qa',
      automationCaseIds: ['AUTO-DUPLICATE'],
      executionVersion: 1,
      shards: [
        {
          id: 'shard-0001',
          index: 1,
          key: 'project=duplicate',
          automationCaseIds: ['AUTO-DUPLICATE'],
          status: 'pending',
          queueTaskId: taskId,
        },
      ],
      items: [],
      stopRequested: false,
      stop: false,
      createdAt: new Date().toISOString(),
    });
    writeBatchShard(root, batchId, {
      id: 'shard-0001',
      automationCaseIds: ['AUTO-DUPLICATE'],
      status: 'completed',
      items: [
        {
          automationCaseId: 'AUTO-DUPLICATE',
          status: 'passed',
          runId: 'run-original',
        },
      ],
      usage: { workerId: 'worker-1', attempts: 1 },
    });

    const duplicate = await runQueuedAutomationBatch(
      root,
      {
        id: taskId,
        payload: {
          batchId,
          executionVersion: 1,
          shardId: 'shard-0001',
        },
      },
      {},
    );
    assert.equal(duplicate.result.duplicate, true);
    assert.equal(getBatch(root, batchId).items[0]?.runId, 'run-original');
  });

  it('本地 Worker 从持久批次执行自动化项目并回写单条结果', async () => {
    const projectDir = path.join(root, 'framework');
    fs.mkdirSync(path.join(projectDir, 'tests', 'iteration'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, 'playwright.config.ts'),
      "export default { testDir: './tests' };\n",
    );
    fs.writeFileSync(path.join(projectDir, 'package.json'), '{"name":"queue-fake-ui"}');
    fs.writeFileSync(
      path.join(projectDir, 'tests', 'iteration', 'queue.spec.ts'),
      '/* lantern-automation:start AUTO-QUEUE */\n/* lantern-automation:end AUTO-QUEUE */\n',
    );
    const runner = path.join(projectDir, 'node_modules', '.bin', 'playwright');
    fs.writeFileSync(
      runner,
      [
        '#!/usr/bin/env node',
        "const fs = require('node:fs');",
        'fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, JSON.stringify({',
        "  config: { projects: [{ name: 'chromium' }] },",
        '  stats: { duration: 12, expected: 1, unexpected: 0, skipped: 0, flaky: 0 },',
        '  suites: [{',
        "    title: 'queue.spec.ts', file: 'tests/iteration/queue.spec.ts',",
        "    specs: [{ title: '创建工单', tags: ['@queue'],",
        "      annotations: [{ type: 'com.lantern.automationCaseId', description: 'AUTO-QUEUE' }],",
        "      ok: true, tests: [{ status: 'expected', results: [{ status: 'passed' }] }] }]",
        '  }]',
        '}));',
      ].join('\n'),
      { mode: 0o755 },
    );
    fs.mkdirSync(path.dirname(uiautoStorePaths(root).projectsFile), { recursive: true });
    fs.writeFileSync(
      uiautoStorePaths(root).projectsFile,
      JSON.stringify({
        version: 1,
        projects: [
          {
            id: 'queue-project',
            name: '队列模拟项目',
            dir: projectDir,
            framework: 'playwright',
            roles: [],
          },
        ],
        runs: [],
      }),
    );
    const automationFilePath = '自动化测试用例/队列批次.md';
    const automationAbs = path.join(root, '用例管理', automationFilePath);
    fs.mkdirSync(path.dirname(automationAbs), { recursive: true });
    fs.writeFileSync(
      automationAbs,
      [
        '| 自动化用例编号 | 运行状态 | 实际结果 | 报告地址 |',
        '| --- | --- | --- | --- |',
        '| AUTO-QUEUE | 待运行 |  |  |',
      ].join('\n'),
    );
    upsertAutomationLinks(root, [
      {
        automationCaseId: 'AUTO-QUEUE',
        title: '创建工单',
        status: 'connected',
        projectId: 'queue-project',
        iterationFile: 'tests/iteration/queue.spec.ts',
        automationFilePath,
        tag: '@queue',
      },
    ]);

    const batch = startBatch(root, { automationCaseIds: ['AUTO-QUEUE'] });
    await startLocalQueueWorker(root, {
      maxConcurrency: 2,
      pollIntervalMs: 25,
      heartbeatIntervalMs: 25,
      leaseMs: 1000,
    });
    await waitUntil(() => getBatch(root, batch.id).status === 'completed', '自动化批次完成');

    const completed = getBatch(root, batch.id);
    assert.equal(completed.items[0]?.status, 'passed');
    assert.equal(readAutomationLinks(root).items[0]?.status, 'passed');
    assert.match(readAutomationLinks(root).items[0]?.latestRunId || '', /^uar_/);
    assert.equal(getQueueTask(root, batch.queueTaskId)?.state, 'succeeded');
    assert.equal(completed.summary.passed, 1);
    assert.equal(completed.summary.failed, 0);
    assert.equal(completed.summary.shards.completed, 1);
    assert.equal(completed.summary.resources.attempts, 1);
    assert.equal(completed.summary.resources.workers.length, 1);
  });

  it('不同自动化项目并行执行，同项目资源冲突时后续批次保持排队', async () => {
    const reportLiteral = (id: string) =>
      JSON.stringify({
        config: { projects: [{ name: 'chromium' }] },
        stats: { duration: 12, expected: 1, unexpected: 0, skipped: 0, flaky: 0 },
        suites: [
          {
            title: 'parallel.spec.ts',
            file: 'tests/iteration/parallel.spec.ts',
            specs: [
              {
                title: id,
                tags: ['@parallel'],
                annotations: [{ type: 'com.lantern.automationCaseId', description: id }],
                ok: true,
                tests: [{ status: 'expected', results: [{ status: 'passed' }] }],
              },
            ],
          },
        ],
      });
    const makeProject = (id: string, waiting: boolean) => {
      const dir = path.join(root, id);
      fs.mkdirSync(path.join(dir, 'tests', 'iteration'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'playwright.config.ts'),
        "export default { testDir: './tests' };\n",
      );
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: id }));
      fs.writeFileSync(
        path.join(dir, 'tests', 'iteration', 'parallel.spec.ts'),
        '/* lantern-automation:start AUTO-PARALLEL */\n',
      );
      const script = waiting
        ? [
            '#!/usr/bin/env node',
            "const fs = require('node:fs');",
            "const isFollowup = process.argv.includes('@followup');",
            'async function main() {',
            "  while (!isFollowup && !fs.existsSync('release')) await new Promise((resolve) => setTimeout(resolve, 20));",
            `  const payload = isFollowup ? ${JSON.stringify(
              reportLiteral('AUTO-PARALLEL-FOLLOWUP'),
            )} : ${JSON.stringify(reportLiteral('AUTO-PARALLEL-A'))};`,
            '  fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, payload);',
            '}',
            'void main();',
          ].join('\n')
        : [
            '#!/usr/bin/env node',
            "const fs = require('node:fs');",
            `fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, ${JSON.stringify(reportLiteral('AUTO-PARALLEL-B'))});`,
          ].join('\n');
      fs.writeFileSync(path.join(dir, 'node_modules', '.bin', 'playwright'), script, {
        mode: 0o755,
      });
      return dir;
    };
    const projectA = makeProject('project-a', true);
    const projectB = makeProject('project-b', false);
    fs.mkdirSync(path.dirname(uiautoStorePaths(root).projectsFile), { recursive: true });
    fs.writeFileSync(
      uiautoStorePaths(root).projectsFile,
      JSON.stringify({
        version: 1,
        projects: [
          { id: 'project-a', name: 'A', dir: projectA, framework: 'playwright', roles: [] },
          { id: 'project-b', name: 'B', dir: projectB, framework: 'playwright', roles: [] },
        ],
        runs: [],
      }),
    );
    upsertAutomationLinks(root, [
      {
        automationCaseId: 'AUTO-PARALLEL-A',
        title: 'A',
        status: 'connected',
        projectId: 'project-a',
        iterationFile: 'tests/iteration/parallel.spec.ts',
        tag: '@a',
      },
      {
        automationCaseId: 'AUTO-PARALLEL-B',
        title: 'B',
        status: 'connected',
        projectId: 'project-b',
        iterationFile: 'tests/iteration/parallel.spec.ts',
        tag: '@b',
      },
      {
        automationCaseId: 'AUTO-PARALLEL-FOLLOWUP',
        title: 'A 后续批次',
        status: 'connected',
        projectId: 'project-a',
        iterationFile: 'tests/iteration/parallel.spec.ts',
        tag: '@followup',
      },
    ]);

    const first = startBatch(root, {
      automationCaseIds: ['AUTO-PARALLEL-A', 'AUTO-PARALLEL-B'],
    });
    const followup = startBatch(root, { automationCaseIds: ['AUTO-PARALLEL-FOLLOWUP'] });
    assert.equal(first.shards.length, 2);
    await startLocalQueueWorker(root, {
      maxConcurrency: 2,
      pollIntervalMs: 25,
      heartbeatIntervalMs: 25,
      leaseMs: 1000,
    });
    await waitUntil(
      () => getBatch(root, first.id).activeRunIds.length === 2,
      '同一批次的两个项目分片并行执行',
    );

    assert.equal(getQueueTask(root, followup.queueTaskId)?.state, 'queued');
    assert.equal(getBatch(root, followup.id).activeRunId, '');
    fs.writeFileSync(path.join(projectA, 'release'), 'release');
    await waitUntil(
      () => getBatch(root, followup.id).status === 'completed',
      '同项目后续批次在资源释放后完成',
      6000,
    );
    await waitUntil(
      () => getBatch(root, first.id).status === 'completed',
      '并行分片批次完成',
      6000,
    );
    assert.equal(getBatch(root, first.id).summary.total, 2);
    assert.equal(getBatch(root, first.id).summary.shards.completed, 2);
  });

  it('同一来源可拆多条原子用例，只写入明确勾选的条目，手动项不进入自动化文件', async () => {
    const projectDir = path.join(root, 'framework');
    fs.mkdirSync(path.join(projectDir, 'tests', 'iteration'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'node_modules', '.bin'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'auth'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'auth', 'clerk.json'), '{"cookies":[],"origins":[]}');
    fs.writeFileSync(
      path.join(projectDir, 'playwright.config.ts'),
      "export default { testDir: './tests' };\n",
    );
    fs.writeFileSync(path.join(projectDir, 'package.json'), '{"name":"ui"}');
    fs.writeFileSync(path.join(projectDir, 'node_modules', '.bin', 'playwright'), '');
    fs.mkdirSync(path.dirname(uiautoStorePaths(root).projectsFile), { recursive: true });
    fs.writeFileSync(
      uiautoStorePaths(root).projectsFile,
      JSON.stringify({
        version: 1,
        projects: [
          {
            id: 'ui-1',
            name: '坐席 UI',
            dir: projectDir,
            framework: 'playwright',
            roles: [
              {
                id: 'clerk',
                name: '受理员',
                storageState: 'auth/clerk.json',
                status: 'ready',
              },
            ],
          },
        ],
        runs: [],
      }),
    );
    const relative = '功能测试/工单.md';
    fs.mkdirSync(path.join(root, '用例管理', '功能测试'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '用例管理', relative),
      [
        '| 用例编号 | 用例标题 | 优先级 | 前置条件 | 测试步骤 | 预期结果 | 用例状态 | 实际结果 |',
        '| --- | --- | --- | --- | --- | --- | --- | --- |',
        '| TC-1 | 创建工单 | P0 | 登录受理员 | 填写并提交工单 | 工单创建成功 | 待验证 |  |',
        '| TC-2 | 短信验证 | P1 | 需要短信验证码 | 输入验证码 | 验证成功 | 待验证 |  |',
      ].join('\n'),
    );
    const document = await sourceDocument(root, relative);
    fs.mkdirSync(path.join(root, '提示词管理'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '提示词管理', '功能用例转UI自动化提示词.md'),
      '# 功能用例转 UI 自动化\n\n原技能规则。\n',
    );
    const assessmentId = '00000000-0000-4000-8000-000000000101';
    writeAssessment(root, {
      id: assessmentId,
      createdAt: new Date().toISOString(),
      sourcePath: relative,
      sourceFileHash: document.fileHash,
      projectId: 'ui-1',
      projectName: '坐席 UI',
      framework: 'playwright',
      iteration: 'v1.0',
      iterationFile: 'tests/iteration/v1.0.spec.ts',
      skillHash: caseAutomationSkillHash(root),
      cases: [
        {
          sourceCaseId: document.cases[0]!.id,
          sourceCaseNo: 'TC-1',
          sourceTitle: '创建工单',
          decision: 'automatable',
          executionMode: 'auto',
          scopeAction: 'keep',
          manualReason: '',
          flowRequired: false,
          stability: 'stable',
          gateEligible: true,
          requiredRoles: [{ roleId: 'clerk', roleName: '受理员', reason: '执行人' }],
          reason: '可自动执行',
          risks: [],
          automationCases: [
            {
              automationCaseId: 'AUTO-FIRST',
              title: '创建工单成功',
              precondition: '受理员已登录',
              steps: ['打开工单页', '提交工单'],
              expected: '工单创建成功',
              priority: 'P0',
              tag: '@regression',
              automationTag: '@lantern-auto-first',
              actorRoleId: 'clerk',
              requiredRoleIds: ['clerk'],
              plan: [
                { action: 'goto', url: '/ticket' },
                { action: 'click', locator: { kind: 'role', role: 'button', name: '提交' } },
                {
                  action: 'expect',
                  locator: { kind: 'text', value: '创建成功' },
                  text: '创建成功',
                },
              ],
            },
            {
              automationCaseId: 'AUTO-SECOND',
              title: '创建工单后显示编号',
              precondition: '受理员已登录',
              steps: ['提交工单', '读取编号'],
              expected: '页面显示工单编号',
              priority: 'P1',
              tag: '@edge',
              flowOnly: true,
              automationTag: '@lantern-auto-second',
              actorRoleId: 'clerk',
              requiredRoleIds: ['clerk'],
              plan: [
                { action: 'goto', url: '/ticket' },
                {
                  action: 'expect',
                  locator: { kind: 'text', value: '工单编号' },
                  text: '工单编号',
                },
              ],
            },
          ],
        },
        {
          sourceCaseId: document.cases[1]!.id,
          sourceCaseNo: 'TC-2',
          sourceTitle: '短信验证',
          decision: 'needs_manual',
          executionMode: 'manual',
          scopeAction: 'keep',
          manualReason: '需要人工输入短信验证码',
          flowRequired: false,
          stability: 'stable',
          gateEligible: false,
          requiredRoles: [],
          reason: '需要人工输入短信验证码',
          risks: [],
          automationCases: [],
        },
      ],
    });

    await assert.rejects(
      () =>
        applyAssessment(root, {
          assessmentId,
          selectedSourceCaseIds: [document.cases[0]!.id],
        }),
      /至少选择一条原子自动化用例/,
    );

    await assert.rejects(
      () =>
        applyAssessment(root, {
          assessmentId,
          selectedSourceCaseIds: ['missing-source-case'],
          selectedAutomationCaseIds: ['AUTO-FIRST'],
        }),
      /来源用例已变化/,
    );

    fs.rmSync(path.join(projectDir, 'auth', 'clerk.json'));
    await assert.rejects(
      () =>
        applyAssessment(root, {
          assessmentId,
          selectedSourceCaseIds: [document.cases[0]!.id],
          selectedAutomationCaseIds: ['AUTO-FIRST'],
        }),
      /有效的 storageState 文件/,
    );
    assert.equal(fs.existsSync(path.join(projectDir, 'tests', 'iteration', 'v1.0.spec.ts')), false);
    fs.writeFileSync(path.join(projectDir, 'auth', 'clerk.json'), '{"cookies":[],"origins":[]}');
    const conflictingTarget = path.join(
      root,
      '用例管理',
      '自动化测试用例',
      '工单_自动化测试用例.md',
    );
    fs.mkdirSync(conflictingTarget, { recursive: true });
    await assert.rejects(
      () =>
        applyAssessment(root, {
          assessmentId,
          selectedSourceCaseIds: [document.cases[0]!.id],
          selectedAutomationCaseIds: ['AUTO-FIRST'],
        }),
      /EISDIR|directory|illegal operation/i,
    );
    assert.equal(fs.existsSync(path.join(projectDir, 'tests', 'iteration', 'v1.0.spec.ts')), false);
    fs.rmSync(conflictingTarget, { recursive: true, force: true });

    const result = await applyAssessment(root, {
      assessmentId,
      selectedSourceCaseIds: [document.cases[0]!.id, document.cases[1]!.id],
      selectedAutomationCaseIds: ['AUTO-SECOND'],
    });
    assert.equal(result.links?.length, 1);
    const table = await readTable(
      path.join(root, '用例管理', result.automationFile),
      path.extname(result.automationFile),
    );
    assert.deepEqual(
      table.rows.map((row) => (row as Record<string, string>)['自动化用例编号']),
      ['AUTO-SECOND'],
    );
    assert.equal((table.rows[0] as Record<string, string>)['可行性'], '仅流程');
    assert.equal(
      table.rows.some(
        (row) =>
          (row as Record<string, string>)['来源用例编号'] === 'TC-2' ||
          (row as Record<string, string>)['自动化用例编号'] === 'AUTO-FIRST',
      ),
      false,
    );
    assert.throws(
      () => startBatch(root, { automationCaseIds: ['AUTO-SECOND'] }),
      /依赖前序流程数据/,
    );
    await applyAssessment(root, {
      assessmentId,
      selectedSourceCaseIds: [document.cases[0]!.id],
      selectedAutomationCaseIds: ['AUTO-FIRST'],
    });
    const merged = await readTable(
      path.join(root, '用例管理', result.automationFile),
      path.extname(result.automationFile),
    );
    assert.deepEqual(
      new Set(merged.rows.map((row) => (row as Record<string, string>)['自动化用例编号'])),
      new Set(['AUTO-SECOND', 'AUTO-FIRST']),
    );
    const hashes = readAutomationLinks(root)
      .items.filter((item: { automationCaseId?: string }) =>
        ['AUTO-FIRST', 'AUTO-SECOND'].includes(item.automationCaseId || ''),
      )
      .map((item: { automationFileHash?: string }) => item.automationFileHash);
    assert.equal(hashes.length, 2);
    assert.equal(new Set(hashes).size, 1);
    fs.writeFileSync(
      path.join(root, '提示词管理', '功能用例转UI自动化提示词.md'),
      '# 功能用例转 UI 自动化\n\n技能规则已更新。\n',
    );
    const refreshed = refreshAutomationLinks(root, document) as Record<
      string,
      Record<string, string>
    >;
    assert.equal(refreshed['AUTO-SECOND']?.status, 'stale');
    assert.match(refreshed['AUTO-SECOND']?.staleReason || '', /技能已变化/);
  });
});
