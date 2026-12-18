import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import connect from 'connect';
import { after, before, describe, it } from 'node:test';

import { __resetSpaceContext, setActiveRoot } from '../../builtin/session/space-context.mjs';
import { spaceConfigFile, spaceLocalFile } from '../../builtin/session/space-layout.mjs';
import { lhCaseAutomationPlugin } from '../../lh-plugins/lh-case-automation.mjs';
import {
  upsertAutomationLinks,
  writeBatch,
  writeBatchShard,
} from '../../lh-plugins/case-automation/store.mjs';
import { getBatch } from '../../lh-plugins/case-automation/service.mjs';
import { snapshotAutomationCase } from '../../lh-plugins/case-automation/batch-shards.mjs';
import { getQueueTask } from '../../builtin/queue/client.mjs';
import { emitFiles } from '../../lh-plugins/uiauto-explorer/emit-files.mjs';
import { mergeAutomationSpecBlock } from '../../lh-plugins/uiauto-explorer/merge.mjs';
import {
  detectEmitLayout,
  saveGeneratedSession,
} from '../../lh-plugins/uiauto-explorer/sessions.mjs';
import { uiautoCachePaths, uiautoStorePaths } from '../../lh-plugins/lh-uiauto.mjs';

let root = '';
let server: http.Server;
let base = '';

async function call(route: string, init?: RequestInit) {
  const response = await fetch(`${base}${route}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
  });
  return { status: response.status, data: await response.json() };
}

function recordFailure(caseId: string) {
  const id = crypto.randomUUID();
  const snapshot = snapshotAutomationCase(
    {
      automationCaseId: caseId,
      title: '保存登录',
      projectId: 'project-repair',
      iterationFile: 'tests/iteration/v1.spec.ts',
      iteration: 'v1',
      tag: '@save-login',
    },
    'qa',
  );
  writeBatch(root, {
    version: 2,
    id,
    createdAt: '2026-12-18T01:00:00.000Z',
    updatedAt: '2026-12-18T01:00:00.000Z',
    status: 'completed',
    env: 'qa',
    automationCaseIds: [caseId],
    caseSnapshots: [snapshot],
    shardPolicy: { version: 1, dimensions: ['project'], maxShardSize: 20 },
    shards: [
      {
        id: 'shard-0001',
        index: 1,
        key: 'project=project-repair',
        part: 1,
        filters: { project: 'project-repair' },
        automationCaseIds: [caseId],
        status: 'completed',
        queueTaskId: '',
      },
    ],
    items: [],
    rootBatchId: id,
    parentBatchId: '',
    retryOfBatchId: '',
    generation: 0,
    runKind: 'standard',
    retryBatchIds: [],
  });
  writeBatchShard(root, id, {
    id: 'shard-0001',
    batchId: id,
    status: 'completed',
    automationCaseIds: [caseId],
    items: [
      {
        automationCaseId: caseId,
        status: 'failed',
        error: 'locator not found',
        durationMs: 120,
      },
    ],
    error: '',
    usage: {},
  });
  getBatch(root, id);
}

function recordSuccess(caseId: string, runId: string) {
  const id = crypto.randomUUID();
  const snapshot = snapshotAutomationCase(
    {
      automationCaseId: caseId,
      title: '保存登录',
      projectId: 'project-repair',
      iterationFile: 'tests/iteration/v1.spec.ts',
      iteration: 'v1',
      tag: '@save-login',
    },
    'qa',
  );
  writeBatch(root, {
    version: 2,
    id,
    createdAt: '2026-12-18T02:00:00.000Z',
    updatedAt: '2026-12-18T02:00:01.000Z',
    status: 'completed',
    env: 'qa',
    automationCaseIds: [caseId],
    caseSnapshots: [snapshot],
    shardPolicy: { version: 1, dimensions: ['project'], maxShardSize: 20 },
    shards: [
      {
        id: 'shard-0001',
        index: 1,
        key: 'project=project-repair',
        part: 1,
        filters: { project: 'project-repair' },
        automationCaseIds: [caseId],
        status: 'completed',
        queueTaskId: '',
      },
    ],
    items: [],
    rootBatchId: id,
    parentBatchId: '',
    retryOfBatchId: '',
    generation: 0,
    runKind: 'standard',
    retryBatchIds: [],
  });
  writeBatchShard(root, id, {
    id: 'shard-0001',
    batchId: id,
    status: 'completed',
    automationCaseIds: [caseId],
    items: [
      {
        automationCaseId: caseId,
        status: 'passed',
        runId,
        durationMs: 1000,
        error: '',
      },
    ],
    error: '',
    usage: {},
  });
  getBatch(root, id);
}

function seedRepairProject() {
  const projectDir = path.join(root, 'repair-project');
  fs.mkdirSync(path.join(projectDir, 'tests', 'iteration'), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, 'playwright.config.ts'),
    "export default { testDir: './tests' };\n",
  );
  fs.writeFileSync(path.join(projectDir, 'package.json'), '{"name":"repair-api-project"}');
  const projectStore = uiautoStorePaths(root).projectsFile;
  fs.mkdirSync(path.dirname(projectStore), { recursive: true });
  fs.writeFileSync(
    projectStore,
    JSON.stringify({
      version: 1,
      projects: [
        {
          id: 'project-repair',
          name: '修复 API 验证项目',
          dir: projectDir,
          framework: 'playwright',
          baseURL: 'http://example.test',
        },
      ],
    }),
  );
  upsertAutomationLinks(root, [
    {
      automationCaseId: 'API-REPAIR',
      title: '保存登录',
      status: 'connected',
      projectId: 'project-repair',
      iterationFile: 'tests/iteration/v1.spec.ts',
      tag: '@save-login',
    },
  ]);
  const primary = { kind: 'testid', value: 'legacy-save' };
  const selected = { kind: 'role', role: 'button', name: '保存', exact: true };
  const alternatives = [
    {
      locator: selected,
      source: 'role + 精确名称',
      stability: 'strong',
      score: 90,
    },
    {
      locator: { kind: 'text', value: '保存', exact: true },
      source: 'text 精确',
      stability: 'medium',
      score: 60,
    },
  ];
  const step = {
    action: 'click',
    locator: primary,
    locatorAlternatives: alternatives,
    locatorSemantic: {
      tag: 'button',
      role: 'button',
      name: '保存',
      testId: 'legacy-save',
      strong: true,
    },
    selfHeal: { enabled: true },
    planStepId: 'p1',
    note: '保存',
  };
  const ir = {
    title: '保存登录',
    target: 'ts',
    baseURL: 'http://example.test',
    automationCaseId: 'API-REPAIR',
    steps: [step],
  };
  const session = saveGeneratedSession(uiautoCachePaths(root).dir, {
    id: 'gen_api_repair',
    projectId: 'project-repair',
    title: '保存登录',
    target: 'ts',
    baseURL: 'http://example.test',
    plan: [
      {
        id: 'p1',
        action: 'click',
        target: '保存',
        status: 'bound',
        locator: primary,
        locatorAlternatives: alternatives,
        locatorSemantic: step.locatorSemantic,
        selfHeal: { enabled: true },
      },
    ],
    ir,
    automationCaseId: 'API-REPAIR',
    iterationFile: 'tests/iteration/v1.spec.ts',
    savedPath: 'tests/iteration/v1.spec.ts',
    keepAlive: true,
    status: 'written',
  });
  const layout = detectEmitLayout(projectDir);
  const emitted = emitFiles(ir, 'ts', {
    testDir: layout.testDir,
    specDir: 'tests/iteration',
    pagesDir: layout.pagesDir,
    fixturesDir: layout.fixturesDir,
    helpersDir: layout.rootPages ? 'helpers' : `${layout.testDir}/helpers`,
    fixture: false,
    hasBaseURL: true,
    testImport: '@playwright/test',
  });
  for (const file of emitted.files.filter((item: any) => item.role !== 'spec')) {
    const abs = path.join(projectDir, file.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, file.content);
  }
  const spec = emitted.files.find((file: any) => file.role === 'spec');
  if (!spec) throw new Error('修复验证项目没有生成 spec');
  const existingSpec =
    "import { test, expect } from '@playwright/test';\n\n" +
    "test('保留已有用例', async () => { expect(1).toBe(1); });\n";
  const merged = mergeAutomationSpecBlock(existingSpec, spec.content, 'ts');
  assert.ok(merged);
  fs.writeFileSync(path.join(projectDir, 'tests/iteration/v1.spec.ts'), merged.content);
  recordFailure('API-REPAIR');
  const paths = uiautoStorePaths(root);
  fs.mkdirSync(path.dirname(paths.runsFile), { recursive: true });
  fs.writeFileSync(
    paths.runsFile,
    JSON.stringify({
      version: 1,
      runs: [
        {
          id: 'run-api-repair',
          projectId: 'project-repair',
          framework: 'playwright',
          startedAt: '2026-12-18T02:00:00.000Z',
          finishedAt: '2026-12-18T02:00:01.000Z',
          status: 'passed',
          exitCode: 0,
          durationMs: 1000,
          total: 1,
          passed: 1,
          failed: 0,
          skipped: 0,
          flaky: 0,
          args: {},
          tests: [
            {
              title: '保存登录',
              automationCaseId: 'API-REPAIR',
              status: 'passed',
              durationMs: 1000,
              errors: [],
              steps: [],
              tags: ['@save-login'],
              annotations: [],
            },
          ],
          selfHeal: {
            count: 1,
            logRel: 'log.jsonl',
            events: [
              {
                at: '2026-12-18T02:00:00.500Z',
                runId: 'run-api-repair',
                stepId: 'p1',
                action: 'click',
                primary,
                selected,
                source: 'role + 精确名称',
                stability: 'strong',
                candidateIndex: 1,
                attempts: [
                  {
                    index: 0,
                    count: 0,
                    sameSemantic: false,
                    reason: 'not_unique',
                  },
                ],
              },
            ],
          },
          locator: {
            measured: true,
            resolvedHits: 1,
            primaryHits: 0,
            fallbackHits: 1,
            unresolved: 0,
            logRel: 'log.jsonl',
          },
          error: '',
        },
      ],
    }),
  );
  recordSuccess('API-REPAIR', 'run-api-repair');
  return { projectDir, pagePath: path.join(projectDir, 'pages/HomePage.ts'), session };
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-batch-api-'));
  __resetSpaceContext();
  setActiveRoot(root);
  const defaults = spaceConfigFile(root, 'app.defaults.json');
  fs.mkdirSync(path.dirname(defaults), { recursive: true });
  fs.writeFileSync(
    defaults,
    JSON.stringify({ version: 1, plugins: {}, model: { activeId: '', providers: [] } }),
  );
  const local = spaceLocalFile(root, 'app.config.json');
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, JSON.stringify({ version: 1, plugins: { cases: true, uiAuto: true } }));
  upsertAutomationLinks(root, [
    {
      automationCaseId: 'API-BATCH-A',
      title: 'A',
      status: 'connected',
      projectId: 'project-a',
      iterationFile: 'tests/a.spec.ts',
    },
    {
      automationCaseId: 'API-BATCH-B',
      title: 'B',
      status: 'connected',
      projectId: 'project-b',
      iterationFile: 'tests/b.spec.ts',
    },
  ]);
  const app = connect();
  const plugin = lhCaseAutomationPlugin({ autoStartScheduler: false });
  const configure = plugin.configureServer as unknown as (target: {
    middlewares: connect.Server;
  }) => void;
  configure({ middlewares: app });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务器监听失败');
  base = `http://127.0.0.1:${address.port}/__tb_case_automation`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  __resetSpaceContext();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('自动化批次分片、汇总与重跑 API', () => {
  it('创建分片批次、分页查询、读取汇总、比较、取消并拒绝空失败集重跑', async () => {
    const started = await call('/runs', {
      method: 'POST',
      body: JSON.stringify({
        automationCaseIds: ['API-BATCH-A', 'API-BATCH-B'],
        env: 'qa',
        shardPolicy: { dimensions: ['project'], maxShardSize: 1 },
      }),
    });
    assert.equal(started.status, 200);
    const batch = started.data.batch;
    assert.equal(batch.shards.length, 2);
    assert.equal(batch.summary.total, 2);

    const page = await call('/runs?limit=1&offset=0');
    assert.equal(page.status, 200);
    assert.equal(page.data.total, 1);
    assert.equal(page.data.batches[0].id, batch.id);
    assert.equal(page.data.nextOffset, null);

    const summary = await call(`/runs/${batch.id}/summary`);
    assert.equal(summary.status, 200);
    assert.equal(summary.data.summary.notRun, 2);
    assert.equal(summary.data.summary.shards.pending, 2);

    const compared = await call(
      `/runs/compare?baseline=${encodeURIComponent(batch.id)}&candidate=${encodeURIComponent(
        batch.id,
      )}`,
    );
    assert.equal(compared.status, 200);
    assert.equal(compared.data.comparison.comparable, false);

    const stopped = await call(`/runs/${batch.id}/stop`, { method: 'POST', body: '{}' });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.data.batch.status, 'stopped');
    assert.equal(
      batch.queueTaskIds.every(
        (taskId: string) => getQueueTask(root, taskId)?.state === 'cancelled',
      ),
      true,
    );

    const emptyRetry = await call(`/runs/${batch.id}/retry`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(emptyRetry.status, 409);
    assert.match(emptyRetry.data.error, /没有可重跑/);
  });

  it('触发器 API 创建专属令牌、隔离外部调用、记录幂等回执并支持本地手动运行', async () => {
    const created = await call('/triggers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'CI 回归',
        kind: 'ci',
        automationCaseIds: ['API-BATCH-A'],
        concurrencyPolicy: 'queue',
      }),
    });
    assert.equal(created.status, 200);
    const trigger = created.data.trigger;
    const token = created.data.token;
    assert.match(token, /^ltr_/);
    assert.equal(trigger.tokenConfigured, true);

    const unauthorized = await call(`/triggers/${trigger.id}/dispatch`, {
      method: 'POST',
      body: JSON.stringify({ idempotencyKey: 'ci-unauthorized' }),
    });
    assert.equal(unauthorized.status, 401);

    const dispatched = await call(`/triggers/${trigger.id}/dispatch`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': 'ci-pipeline-42',
      },
      body: '{}',
    });
    assert.equal(dispatched.status, 200);
    assert.equal(dispatched.data.dispatched, true);
    assert.equal(dispatched.data.batch.trigger.kind, 'ci');
    assert.equal(dispatched.data.batch.trigger.source, 'ci');

    const duplicate = await call(`/triggers/${trigger.id}/dispatch`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': 'ci-pipeline-42',
      },
      body: '{}',
    });
    assert.equal(duplicate.data.duplicate, true);
    assert.equal(duplicate.data.batch.id, dispatched.data.batch.id);

    const manual = await call(`/triggers/${trigger.id}/run`, {
      method: 'POST',
      body: JSON.stringify({ idempotencyKey: 'manual-check' }),
    });
    assert.equal(manual.status, 200);
    assert.equal(manual.data.batch.trigger.source, 'manual');

    const runs = await call(`/trigger-runs?triggerId=${trigger.id}&limit=10`);
    assert.equal(runs.status, 200);
    assert.equal(runs.data.total, 2);

    const listed = await call('/triggers?kind=ci');
    const rotated = await call(`/triggers/${trigger.id}/token`, {
      method: 'POST',
      body: JSON.stringify({ expectedRevision: listed.data.revision }),
    });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.data.token, token);
    const oldToken = await call(`/triggers/${trigger.id}/dispatch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'old-token' },
      body: '{}',
    });
    assert.equal(oldToken.status, 401);
  });

  it('稳定性 API 汇总 Flaky、隔离、创建复核并按上限受控重跑', async () => {
    const batchId = crypto.randomUUID();
    const snapshot = snapshotAutomationCase(
      {
        automationCaseId: 'API-BATCH-A',
        title: 'A',
        projectId: 'project-a',
        iterationFile: 'tests/a.spec.ts',
        iteration: 'v1',
      },
      'qa',
    );
    writeBatch(root, {
      version: 2,
      id: batchId,
      createdAt: '2026-12-17T01:00:00.000Z',
      updatedAt: '2026-12-17T01:00:00.000Z',
      status: 'completed',
      env: 'qa',
      automationCaseIds: ['API-BATCH-A'],
      caseSnapshots: [snapshot],
      shardPolicy: { version: 1, dimensions: ['project'], maxShardSize: 20 },
      shards: [
        {
          id: 'shard-0001',
          index: 1,
          key: 'project=project-a',
          part: 1,
          filters: { project: 'project-a' },
          automationCaseIds: ['API-BATCH-A'],
          status: 'completed',
          queueTaskId: '',
        },
      ],
      items: [],
      rootBatchId: batchId,
      parentBatchId: '',
      retryOfBatchId: '',
      generation: 0,
      runKind: 'standard',
      retryBatchIds: [],
    });
    writeBatchShard(root, batchId, {
      id: 'shard-0001',
      batchId,
      status: 'completed',
      automationCaseIds: ['API-BATCH-A'],
      items: [
        {
          automationCaseId: 'API-BATCH-A',
          status: 'failed',
          error: 'locator not found',
          durationMs: 120,
        },
      ],
      error: '',
      usage: {},
    });
    getBatch(root, batchId);

    const listed = await call('/stability/cases?limit=10');
    assert.equal(listed.status, 200);
    assert.equal(listed.data.cases[0].automationCaseId, 'API-BATCH-A');
    assert.equal(listed.data.cases[0].classification, 'insufficient');
    const revision = listed.data.revision;

    const isolated = await call('/stability/cases/API-BATCH-A/isolate', {
      method: 'POST',
      body: JSON.stringify({
        expectedRevision: revision,
        reason: 'API 隔离验证',
        category: 'locator',
      }),
    });
    assert.equal(isolated.status, 200);
    assert.equal(isolated.data.case.isolated, true);

    const released = await call('/stability/cases/API-BATCH-A/release', {
      method: 'POST',
      body: JSON.stringify({
        expectedRevision: isolated.data.revision,
        reason: 'API 恢复验证',
      }),
    });
    assert.equal(released.status, 200);
    assert.equal(released.data.case.isolated, false);

    const review = await call('/stability/reviews', {
      method: 'POST',
      body: JSON.stringify({
        automationCaseId: 'API-BATCH-A',
        expectedRevision: released.data.revision,
        reason: 'API 复核验证',
        maxReruns: 1,
      }),
    });
    assert.equal(review.status, 200);
    assert.equal(review.data.review.status, 'open');

    const rerun = await call(`/stability/reviews/${review.data.review.id}/rerun`, {
      method: 'POST',
      body: JSON.stringify({
        expectedRevision: review.data.revision,
        idempotencyKey: 'api-review-rerun-1',
      }),
    });
    assert.equal(rerun.status, 200);
    assert.equal(rerun.data.batch.runKind, 'review');
    assert.equal(rerun.data.review.status, 'rerun_pending');

    const pendingDecision = await call(`/stability/reviews/${review.data.review.id}/decision`, {
      method: 'POST',
      body: JSON.stringify({
        expectedRevision: rerun.data.revision,
        decision: 'flaky',
        note: '尚未结束',
      }),
    });
    assert.equal(pendingDecision.status, 409);

    await call(`/runs/${rerun.data.batch.id}/stop`, {
      method: 'POST',
      body: '{}',
    });
    const reviewed = await call(`/stability/reviews/${review.data.review.id}`);
    assert.equal(reviewed.status, 200);
    assert.equal(reviewed.data.review.status, 'needs_manual_review');
    assert.equal(reviewed.data.review.rerunSummary.incomplete, 1);
    const decided = await call(`/stability/reviews/${review.data.review.id}/decision`, {
      method: 'POST',
      body: JSON.stringify({
        expectedRevision: reviewed.data.revision,
        decision: 'defect',
        note: '按原始失败保留缺陷判断',
      }),
    });
    assert.equal(decided.status, 200);
    assert.equal(decided.data.review.status, 'closed');
    assert.equal(decided.data.review.decision, 'defect');
  });

  it('治理建议、重新探索和修复候选 API 完成预览、拒绝与显式确认应用', async () => {
    seedRepairProject();
    const suggestions = await call(
      '/stability/suggestions?automationCaseId=API-REPAIR&threshold=2',
    );
    assert.equal(suggestions.status, 200);
    assert.equal(suggestions.data.total, 0);

    const reexplore = await call('/stability/reexplores', {
      method: 'POST',
      body: JSON.stringify({
        automationCaseId: 'API-REPAIR',
        expectedRevision: suggestions.data.revision,
        reason: '根据定位失败重新探索',
        focusStepIds: ['p1'],
      }),
    });
    assert.equal(reexplore.status, 200);
    assert.equal(reexplore.data.request.evidence.focusStepIds[0], 'p1');
    assert.equal(reexplore.data.request.session.id, 'gen_api_repair');

    const fetched = await call(`/stability/reexplores/${reexplore.data.request.id}`);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.data.request.sessionId, 'gen_api_repair');
    const reexploreList = await call('/stability/reexplores?automationCaseId=API-REPAIR&limit=10');
    assert.equal(reexploreList.status, 200);
    assert.equal(reexploreList.data.total, 1);

    const first = await call('/stability/repairs/preview', {
      method: 'POST',
      body: JSON.stringify({
        automationCaseId: 'API-REPAIR',
        expectedRevision: reexplore.data.revision,
        reason: '固化已验证备选',
        stepId: 'p1',
        runId: 'run-api-repair',
      }),
    });
    assert.equal(first.status, 200);
    assert.equal(first.data.repair.status, 'draft');
    assert.ok(first.data.repair.files.length >= 2);
    assert.ok(
      first.data.repair.files.some(
        (file: any) => file.path === 'pages/HomePage.ts' && file.diff.hunks.length > 0,
      ),
    );

    const second = await call('/stability/repairs/preview', {
      method: 'POST',
      body: JSON.stringify({
        automationCaseId: 'API-REPAIR',
        expectedRevision: first.data.revision,
        stepId: 'p1',
        runId: 'run-api-repair',
      }),
    });
    assert.equal(second.status, 200);
    const listed = await call(
      '/stability/repairs?automationCaseId=API-REPAIR&status=draft&limit=10',
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.data.total, 2);
    const detail = await call(`/stability/repairs/${first.data.repair.id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.data.repair.id, first.data.repair.id);

    const rejected = await call(`/stability/repairs/${second.data.repair.id}/reject`, {
      method: 'POST',
      body: JSON.stringify({
        expectedRevision: second.data.revision,
        reason: '保留人工方案',
      }),
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.data.repair.status, 'rejected');

    const pageAbs = path.join(root, 'repair-project', 'pages', 'HomePage.ts');
    const pageBefore = fs.readFileSync(pageAbs, 'utf8');
    const unconfirmed = await call(`/stability/repairs/${first.data.repair.id}/apply`, {
      method: 'POST',
      body: JSON.stringify({
        expectedRevision: rejected.data.revision,
        confirm: false,
      }),
    });
    assert.equal(unconfirmed.status, 400);
    assert.equal(fs.readFileSync(pageAbs, 'utf8'), pageBefore);

    const applied = await call(`/stability/repairs/${first.data.repair.id}/apply`, {
      method: 'POST',
      body: JSON.stringify({
        expectedRevision: rejected.data.revision,
        confirm: true,
      }),
    });
    assert.equal(applied.status, 200);
    assert.equal(applied.data.repair.status, 'applied');
    assert.ok(applied.data.appliedFiles.includes('pages/HomePage.ts'));
    const pageAfter = fs.readFileSync(pageAbs, 'utf8');
    assert.match(pageAfter, /"primary":\{"kind":"role","role":"button","name":"保存","exact":true/);
    assert.doesNotMatch(pageAfter, /"primary":\{"kind":"testid","value":"legacy-save"/);
  });
});
