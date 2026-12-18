import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';

import { getBatch } from '../../lh-plugins/case-automation/service.mjs';
import { snapshotAutomationCase } from '../../lh-plugins/case-automation/batch-shards.mjs';
import {
  createReexploreRequest,
  createRepairCandidate,
  getReexploreRequest,
  getRepairCandidate,
  listReexploreRequests,
  listRepairCandidates,
  rejectRepairCandidate,
  applyRepairCandidate,
} from '../../lh-plugins/case-automation/remediation.mjs';
import { buildSelfHealSuggestions } from '../../lh-plugins/case-automation/stability.mjs';
import {
  upsertAutomationLinks,
  writeBatch,
  writeBatchShard,
} from '../../lh-plugins/case-automation/store.mjs';
import { emitFiles } from '../../lh-plugins/uiauto-explorer/emit-files.mjs';
import { mergeAutomationSpecBlock } from '../../lh-plugins/uiauto-explorer/merge.mjs';
import {
  detectEmitLayout,
  findGeneratedSessionByAutomationCaseId,
  readGeneratedSession,
  saveGeneratedSession,
} from '../../lh-plugins/uiauto-explorer/sessions.mjs';
import { uiautoCachePaths, uiautoStorePaths } from '../../lh-plugins/lh-uiauto.mjs';

let root = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-remediation-'));
});

function setupProject() {
  const projectDir = path.join(root, 'project');
  fs.mkdirSync(path.join(projectDir, 'tests', 'iteration'), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, 'playwright.config.ts'),
    "export default { testDir: './tests' };\n",
  );
  fs.writeFileSync(path.join(projectDir, 'package.json'), '{"name":"remediation-project"}');
  fs.mkdirSync(path.dirname(uiautoStorePaths(root).projectsFile), { recursive: true });
  fs.writeFileSync(
    uiautoStorePaths(root).projectsFile,
    JSON.stringify({
      version: 1,
      projects: [
        {
          id: 'project-1',
          name: '修复验证项目',
          dir: projectDir,
          framework: 'playwright',
          baseURL: 'http://example.test',
        },
      ],
    }),
  );
  return projectDir;
}

function linkInput(caseId: string, extra: Record<string, unknown> = {}) {
  return {
    automationCaseId: caseId,
    title: '保存登录',
    status: 'connected',
    projectId: 'project-1',
    projectName: '修复验证项目',
    iteration: 'v1',
    iterationFile: 'tests/iteration/v1.spec.ts',
    tag: '@save-login',
    ...extra,
  };
}

function writeCompletedFailure(caseId: string, error = 'locator not found') {
  const id = crypto.randomUUID();
  const snapshot = snapshotAutomationCase(linkInput(caseId), 'qa');
  const createdAt = '2026-12-18T01:00:00.000Z';
  writeBatch(root, {
    version: 2,
    id,
    createdAt,
    updatedAt: createdAt,
    idempotencyKey: '',
    status: 'completed',
    env: 'qa',
    automationCaseIds: [caseId],
    caseSnapshots: [snapshot],
    shardPolicy: { version: 1, dimensions: ['project'], maxShardSize: 20 },
    shards: [
      {
        id: 'shard-0001',
        index: 1,
        key: 'project=project-1',
        part: 1,
        filters: { project: 'project-1' },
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
        error,
        durationMs: 120,
      },
    ],
    error: '',
    usage: {},
  });
  return getBatch(root, id);
}

function writeSuccessfulSelfHealRun(caseId: string, runId: string) {
  const paths = uiautoStorePaths(root);
  fs.mkdirSync(path.dirname(paths.runsFile), { recursive: true });
  fs.writeFileSync(
    paths.runsFile,
    JSON.stringify({
      version: 1,
      runs: [
        {
          id: runId,
          projectId: 'project-1',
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
              automationCaseId: caseId,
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
                runId,
                stepId: 'p1',
                action: 'click',
                primary: { kind: 'testid', value: 'legacy-save' },
                selected: {
                  kind: 'role',
                  role: 'button',
                  name: '保存',
                  exact: true,
                },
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
}

function writeSuccessfulBatch(caseId: string, runId: string) {
  const id = crypto.randomUUID();
  const snapshot = snapshotAutomationCase(linkInput(caseId), 'qa');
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
        key: 'project=project-1',
        part: 1,
        filters: { project: 'project-1' },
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
  return getBatch(root, id);
}

function setupGeneratedRepairFixture(caseId = 'AUTO-REPAIR') {
  const projectDir = setupProject();
  upsertAutomationLinks(root, [linkInput(caseId)]);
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
  const semantic = {
    tag: 'button',
    role: 'button',
    name: '保存',
    testId: 'legacy-save',
    strong: true,
  };
  const step = {
    action: 'click',
    locator: primary,
    locatorAlternatives: alternatives,
    locatorSemantic: semantic,
    selfHeal: { enabled: true },
    planStepId: 'p1',
    note: '保存',
  };
  const plan = [
    {
      id: 'p1',
      action: 'click',
      target: '保存',
      status: 'bound',
      locator: primary,
      locatorAlternatives: alternatives,
      locatorSemantic: semantic,
      selfHeal: { enabled: true },
    },
  ];
  const session = saveGeneratedSession(uiautoCachePaths(root).dir, {
    id: 'gen_repair',
    projectId: 'project-1',
    title: '保存登录',
    target: 'ts',
    baseURL: 'http://example.test',
    plan,
    ir: {
      title: '保存登录',
      target: 'ts',
      baseURL: 'http://example.test',
      automationCaseId: caseId,
      steps: [step],
    },
    automationCaseId: caseId,
    iterationFile: 'tests/iteration/v1.spec.ts',
    savedPath: 'tests/iteration/v1.spec.ts',
    keepAlive: true,
    status: 'written',
  });
  const layout = detectEmitLayout(projectDir);
  const options = {
    testDir: layout.testDir,
    specDir: 'tests/iteration',
    pagesDir: layout.pagesDir,
    fixturesDir: layout.fixturesDir,
    helpersDir: layout.rootPages ? 'helpers' : `${layout.testDir}/helpers`,
    fixture: false,
    hasBaseURL: true,
    testImport: '@playwright/test',
  };
  const emitted = emitFiles(session.ir, 'ts', options);
  for (const file of emitted.files.filter((item) => item.role !== 'spec')) {
    const abs = path.join(projectDir, file.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, file.content);
  }
  const unrelated =
    "import { test, expect } from '@playwright/test';\n\n" +
    "test('保留已有用例', async () => { expect(1).toBe(1); });\n";
  const spec = emitted.files.find((file) => file.role === 'spec')!;
  const merged = mergeAutomationSpecBlock(unrelated, spec.content, 'ts');
  assert.ok(merged);
  const iterationAbs = path.join(projectDir, 'tests/iteration/v1.spec.ts');
  fs.writeFileSync(iterationAbs, merged.content);
  writeCompletedFailure(caseId);
  writeSuccessfulSelfHealRun(caseId, 'run-self-heal');
  writeSuccessfulBatch(caseId, 'run-self-heal');
  return {
    projectDir,
    session,
    iterationAbs,
    pageAbs: path.join(projectDir, 'pages/HomePage.ts'),
    pageBefore: fs.readFileSync(path.join(projectDir, 'pages/HomePage.ts'), 'utf8'),
    iterationBefore: fs.readFileSync(iterationAbs, 'utf8'),
  };
}

describe('频繁自愈治理建议', () => {
  it('聚合多次自愈并给出稳定 testid 与无障碍语义建议', () => {
    const records = [1, 2, 3].map((index) => ({
      automationCaseId: 'AUTO-SUGGEST',
      title: '保存登录',
      finishedAt: `2026-12-18T0${index}:00:00.000Z`,
      selfHealEvents: [
        {
          at: `2026-12-18T0${index}:00:00.000Z`,
          stepId: 'p1',
          action: 'click',
          primary: { kind: 'testid', value: 'legacy-save' },
          selected: {
            kind: 'role',
            role: 'button',
            name: '保存',
            exact: true,
          },
          source: 'role + 精确名称',
          stability: 'strong',
        },
      ],
    }));
    const suggestions = buildSelfHealSuggestions(records, { threshold: 2 });
    assert.equal(suggestions.length, 1);
    assert.equal(suggestions[0].occurrences, 3);
    assert.equal(suggestions[0].priority, 'medium');
    assert.equal(suggestions[0].recommendation.dataTestId, 'lantern-auto-suggest-p1');
    assert.match(suggestions[0].recommendation.accessibility, /role="button"/);
    assert.match(suggestions[0].recommendation.accessibility, /保存/);
    assert.equal(suggestions[0].recommendation.dataTestId.includes('legacy'), false);
  });
});

describe('从失败或隔离记录重新探索', () => {
  it('新建带证据的草稿会话，不修改项目脚本，并可查询请求状态', () => {
    setupProject();
    const caseId = 'AUTO-REEXPLORE';
    upsertAutomationLinks(root, [linkInput(caseId)]);
    const failed = writeCompletedFailure(caseId, 'strict mode locator failed');
    const created = createReexploreRequest(root, {
      automationCaseId: caseId,
      expectedRevision: 0,
      reason: '页面改版后重新确认定位',
      focusStepIds: ['p1'],
    });
    assert.equal(created.revision, 1);
    assert.match(created.request.id, /^reexplore_/);
    assert.equal(created.request.evidence.latestFailure.batchId, failed.id);
    assert.equal(created.request.evidence.focusStepIds[0], 'p1');
    assert.ok(created.session);
    assert.equal(created.session.planStepCount, 0);
    assert.equal(created.session.irStepCount, 0);
    const saved = readGeneratedSession(uiautoCachePaths(root).dir, created.session.id);
    assert.equal(saved?.automationCaseId, caseId);
    assert.equal(saved?.reexplore?.id, created.request.id);
    const fetched = getReexploreRequest(root, created.request.id);
    assert.equal(fetched.request.effectiveStatus, 'ready');
    assert.equal(fetched.request.session?.id, created.session.id);
    const listed = listReexploreRequests(root, { automationCaseId: caseId });
    assert.equal(listed.total, 1);
    assert.equal(fs.existsSync(path.join(root, 'project', 'tests/iteration/v1.spec.ts')), false);
  });
});

describe('脚本修复候选与人工确认应用', () => {
  it('预览只生成 diff；文件变化时拒绝应用，恢复哈希后再应用并同步会话 IR', () => {
    const fixture = setupGeneratedRepairFixture();
    const created = createRepairCandidate(root, {
      automationCaseId: 'AUTO-REPAIR',
      expectedRevision: 0,
      reason: '把已验证备选写成首选',
    });
    assert.equal(created.revision, 1);
    assert.equal(created.repair.status, 'draft');
    assert.ok(created.repair.files.length >= 2);
    assert.ok(
      created.repair.files.some(
        (file: any) =>
          file.path === 'pages/HomePage.ts' && file.diff.removed > 0 && file.diff.hunks.length > 0,
      ),
    );
    assert.equal(fs.readFileSync(fixture.pageAbs, 'utf8'), fixture.pageBefore);
    assert.equal(fs.readFileSync(fixture.iterationAbs, 'utf8'), fixture.iterationBefore);
    assert.equal(
      getRepairCandidate(root, created.repair.id).repair.files.length,
      created.repair.files.length,
    );
    assert.equal(listRepairCandidates(root, { status: 'draft' }).total, 1);

    assert.throws(
      () =>
        applyRepairCandidate(root, created.repair.id, {
          expectedRevision: created.revision,
        }),
      (error: any) => error.code === 'CONFIRM_REQUIRED',
    );
    fs.appendFileSync(fixture.pageAbs, '\n// 本地手改\n');
    assert.throws(
      () =>
        applyRepairCandidate(root, created.repair.id, {
          expectedRevision: created.revision,
          confirm: true,
        }),
      (error: any) => error.code === 'REPAIR_SOURCE_CHANGED',
    );
    assert.equal(fs.readFileSync(fixture.iterationAbs, 'utf8'), fixture.iterationBefore);

    fs.writeFileSync(fixture.pageAbs, fixture.pageBefore);
    const sessionBefore = readGeneratedSession(uiautoCachePaths(root).dir, fixture.session.id);
    const changedPlan = structuredClone(sessionBefore.plan) as Array<Record<string, unknown>>;
    changedPlan[0].target = '计划已被改写';
    saveGeneratedSession(uiautoCachePaths(root).dir, {
      id: fixture.session.id,
      plan: changedPlan,
    });
    assert.throws(
      () =>
        applyRepairCandidate(root, created.repair.id, {
          expectedRevision: created.revision,
          confirm: true,
        }),
      (error: any) => error.code === 'REPAIR_SOURCE_CHANGED',
    );
    saveGeneratedSession(uiautoCachePaths(root).dir, {
      id: fixture.session.id,
      plan: sessionBefore.plan,
    });
    const applied = applyRepairCandidate(root, created.repair.id, {
      expectedRevision: created.revision,
      confirm: true,
    });
    assert.equal(applied.repair.status, 'applied');
    assert.equal(applied.revision, 2);
    assert.match(applied.appliedFiles.join('\n'), /pages\/HomePage\.ts/);
    assert.match(applied.appliedFiles.join('\n'), /tests\/iteration\/v1\.spec\.ts/);
    const pageAfter = fs.readFileSync(fixture.pageAbs, 'utf8');
    assert.match(pageAfter, /"primary":\{"kind":"role","role":"button","name":"保存","exact":true/);
    assert.doesNotMatch(pageAfter, /"primary":\{"kind":"testid","value":"legacy-save"/);
    assert.match(fs.readFileSync(fixture.iterationAbs, 'utf8'), /保留已有用例/);
    const session = readGeneratedSession(uiautoCachePaths(root).dir, fixture.session.id);
    assert.equal(session?.ir?.steps[0]?.locator?.kind, 'role');
    assert.equal(session?.plan?.[0]?.locator?.kind, 'role');
    assert.equal(session?.ir?.steps[0]?.locatorAlternatives?.length, 1);
    assert.throws(
      () =>
        applyRepairCandidate(root, created.repair.id, {
          expectedRevision: applied.revision,
          confirm: true,
        }),
      (error: any) => error.code === 'REPAIR_NOT_DRAFT',
    );
    assert.throws(
      () =>
        createRepairCandidate(root, {
          automationCaseId: 'AUTO-REPAIR',
          expectedRevision: applied.revision,
        }),
      (error: any) => error.code === 'REEXPLORE_REQUIRED',
    );
  });

  it('拒绝候选只更新治理状态，不改项目文件与会话', () => {
    const fixture = setupGeneratedRepairFixture('AUTO-REJECT');
    const created = createRepairCandidate(root, {
      automationCaseId: 'AUTO-REJECT',
      expectedRevision: 0,
      reason: '先审阅再决定',
    });
    const rejected = rejectRepairCandidate(root, created.repair.id, {
      expectedRevision: created.revision,
      reason: '测试数据不适合自动替换',
    });
    assert.equal(rejected.repair.status, 'rejected');
    assert.equal(rejected.revision, 2);
    assert.equal(fs.readFileSync(fixture.pageAbs, 'utf8'), fixture.pageBefore);
    assert.equal(fs.readFileSync(fixture.iterationAbs, 'utf8'), fixture.iterationBefore);
    const session = findGeneratedSessionByAutomationCaseId(
      uiautoCachePaths(root).dir,
      'AUTO-REJECT',
    );
    assert.equal(session?.ir?.steps[0]?.locator?.value, 'legacy-save');
  });

  it('拒绝不在当前备选中的自愈事件，避免从不可信运行记录写入任意定位器', () => {
    setupGeneratedRepairFixture('AUTO-UNTRUSTED');
    const runsFile = uiautoStorePaths(root).runsFile;
    const runs = JSON.parse(fs.readFileSync(runsFile, 'utf8'));
    runs.runs[0].selfHeal.events[0].selected = { kind: 'css', value: 'button.injected' };
    fs.writeFileSync(runsFile, JSON.stringify(runs));

    assert.throws(
      () =>
        createRepairCandidate(root, {
          automationCaseId: 'AUTO-UNTRUSTED',
          expectedRevision: 0,
        }),
      (error: any) => error.code === 'REEXPLORE_REQUIRED',
    );
  });
});
