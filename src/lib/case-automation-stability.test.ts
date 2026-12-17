import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { startLocalQueueWorker, stopLocalQueueWorker } from '../../lh-plugins/lh-queue.mjs';
import { getBatch, startBatch, stopBatch } from '../../lh-plugins/case-automation/service.mjs';
import { snapshotAutomationCase } from '../../lh-plugins/case-automation/batch-shards.mjs';
import {
  computeFlakyMetrics,
  createStabilityReview,
  decideStabilityReview,
  getStabilityReview,
  isolateAutomationCase,
  listAutomationStability,
  releaseAutomationCase,
  triggerStabilityReviewRerun,
} from '../../lh-plugins/case-automation/stability.mjs';
import { readStabilityState } from '../../lh-plugins/case-automation/stability-store.mjs';
import {
  readAutomationLinks,
  upsertAutomationLinks,
  writeBatch,
  writeBatchShard,
} from '../../lh-plugins/case-automation/store.mjs';
import { caseContentFingerprint } from '../../lh-plugins/case-execution/assets.mjs';
import { readAutomationProjectRun, uiautoStorePaths } from '../../lh-plugins/lh-uiauto.mjs';

let root = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-stability-'));
});

afterEach(async () => {
  await stopLocalQueueWorker(root, { abortInFlight: true }).catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

async function waitUntil(condition: () => boolean, label: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function getLinks(id: string, extra: Record<string, unknown> = {}) {
  return {
    automationCaseId: id,
    title: id,
    status: 'connected',
    projectId: 'project-1',
    projectName: '稳定性项目',
    iteration: 'v1.0',
    iterationFile: 'tests/iteration/v1.spec.ts',
    tag: `@${id.toLowerCase()}`,
    ...extra,
  };
}

function writeCompletedBatch(options: {
  id?: string;
  caseId: string;
  status: 'passed' | 'failed';
  runId?: string;
  runKind?: 'standard' | 'failed_retry' | 'review';
  createdAt?: string;
  durationMs?: number;
  error?: string;
  link?: Record<string, unknown>;
}) {
  const id = options.id || crypto.randomUUID();
  const createdAt = options.createdAt || new Date().toISOString();
  const snapshot = snapshotAutomationCase(
    getLinks(options.caseId, {
      status: 'connected',
      ...(options.link || {}),
    }),
    'qa',
  );
  const shardId = 'shard-0001';
  const batch = {
    version: 2,
    id,
    createdAt,
    updatedAt: createdAt,
    idempotencyKey: '',
    status: 'completed',
    env: 'qa',
    automationCaseIds: [options.caseId],
    caseSnapshots: [snapshot],
    shardPolicy: { version: 1, dimensions: ['project'], maxShardSize: 20 },
    shards: [
      {
        id: shardId,
        index: 1,
        key: 'project=project-1',
        part: 1,
        filters: { project: 'project-1' },
        automationCaseIds: [options.caseId],
        status: 'completed',
        queueTaskId: '',
      },
    ],
    items: [],
    stop: false,
    stopRequested: false,
    activeRunId: '',
    queueTaskId: '',
    queueTaskIds: [],
    executionVersion: 1,
    rootBatchId: id,
    parentBatchId: '',
    retryOfBatchId: '',
    generation: 0,
    runKind: options.runKind || 'standard',
    retryBatchIds: [],
    trigger: { kind: 'manual', id: '', name: '', source: 'lantern' },
  };
  writeBatch(root, batch);
  writeBatchShard(root, id, {
    id: shardId,
    batchId: id,
    status: 'completed',
    automationCaseIds: [options.caseId],
    items: [
      {
        automationCaseId: options.caseId,
        status: options.status,
        runId: options.runId || '',
        error: options.error || '',
        durationMs: options.durationMs ?? 100,
        reportUrl: '',
      },
    ],
    error: '',
    usage: {},
  });
  return getBatch(root, id);
}

function writeProjectRun(run: {
  id: string;
  caseId: string;
  status: 'passed' | 'failed';
  selfHealCount?: number;
  locator?: Record<string, unknown>;
  error?: string;
  finishedAt?: string;
  durationMs?: number;
}) {
  const paths = uiautoStorePaths(root);
  fs.mkdirSync(path.dirname(paths.runsFile), { recursive: true });
  let store = { version: 1, runs: [] as any[] };
  try {
    store = JSON.parse(fs.readFileSync(paths.runsFile, 'utf8'));
  } catch {
    // 首次写入。
  }
  store.runs.push({
    id: run.id,
    projectId: 'project-1',
    framework: 'playwright',
    startedAt: run.finishedAt || new Date().toISOString(),
    finishedAt: run.finishedAt || new Date().toISOString(),
    status: run.status,
    exitCode: run.status === 'passed' ? 0 : 1,
    durationMs: run.durationMs ?? 120,
    total: 1,
    passed: run.status === 'passed' ? 1 : 0,
    failed: run.status === 'passed' ? 0 : 1,
    skipped: 0,
    flaky: 0,
    args: {},
    tests: [
      {
        title: run.caseId,
        automationCaseId: run.caseId,
        status: run.status,
        durationMs: run.durationMs ?? 120,
        errors: run.error ? [run.error] : [],
        steps: [],
        tags: [],
        annotations: [],
      },
    ],
    selfHeal: { count: run.selfHealCount || 0, events: [], logRel: '' },
    locator: run.locator || {
      measured: false,
      resolvedHits: 0,
      primaryHits: 0,
      fallbackHits: 0,
      unresolved: 0,
      logRel: '',
    },
    error: run.error || '',
  });
  fs.writeFileSync(paths.runsFile, JSON.stringify(store, null, 2));
}

describe('Flaky 指标计算', () => {
  it('区分稳定、损坏、样本不足与 Flaky，并汇总耗时和定位器证据', () => {
    const records = [
      {
        outcome: 'failed',
        finishedAt: '2026-12-17T01:00:00.000Z',
        durationMs: 100,
        failureCategory: 'locator',
        selfHeal: { count: 0 },
        locator: {
          measured: true,
          resolvedHits: 3,
          primaryHits: 2,
          fallbackHits: 1,
          unresolved: 1,
        },
      },
      {
        outcome: 'passed',
        finishedAt: '2026-12-17T02:00:00.000Z',
        durationMs: 200,
        failureCategory: '',
        selfHeal: { count: 1 },
        locator: {
          measured: true,
          resolvedHits: 4,
          primaryHits: 2,
          fallbackHits: 2,
          unresolved: 0,
        },
      },
      {
        outcome: 'failed',
        finishedAt: '2026-12-17T03:00:00.000Z',
        durationMs: 300,
        failureCategory: 'assertion',
        selfHeal: { count: 0 },
        locator: {
          measured: true,
          resolvedHits: 2,
          primaryHits: 2,
          fallbackHits: 0,
          unresolved: 0,
        },
      },
      {
        outcome: 'passed',
        finishedAt: '2026-12-17T04:00:00.000Z',
        durationMs: 400,
        failureCategory: '',
        selfHeal: { count: 2 },
        locator: {
          measured: true,
          resolvedHits: 5,
          primaryHits: 1,
          fallbackHits: 4,
          unresolved: 0,
        },
      },
    ];
    const flaky = computeFlakyMetrics(records);
    assert.equal(flaky.classification, 'flaky');
    assert.equal(flaky.samples, 4);
    assert.equal(flaky.passed, 2);
    assert.equal(flaky.failed, 2);
    assert.equal(flaky.transitions, 3);
    assert.equal(flaky.flakeScore, 1);
    assert.equal(flaky.duration.averageMs, 250);
    assert.equal(flaky.duration.maxMs, 400);
    assert.equal(flaky.locator.resolvedHits, 14);
    assert.equal(flaky.locator.primaryHits, 7);
    assert.equal(flaky.locator.fallbackHits, 7);
    assert.equal(flaky.locator.unresolved, 1);
    assert.equal(flaky.locator.locatorFailures, 1);
    assert.equal((flaky.failureCategories as Record<string, number>)['locator'], 1);

    assert.equal(computeFlakyMetrics(records.slice(1, 2)).classification, 'insufficient');
    assert.equal(
      computeFlakyMetrics([
        { outcome: 'passed', finishedAt: '2026-12-17T01:00:00.000Z' },
        { outcome: 'passed', finishedAt: '2026-12-17T02:00:00.000Z' },
      ]).classification,
      'stable',
    );
    assert.equal(
      computeFlakyMetrics([
        { outcome: 'failed', finishedAt: '2026-12-17T01:00:00.000Z' },
        { outcome: 'failed', finishedAt: '2026-12-17T02:00:00.000Z' },
      ]).classification,
      'broken',
    );
  });
});

describe('自动化稳定性治理', () => {
  it('只汇总正式批次与失败重跑，排除复核证据批次并读取真实定位日志', () => {
    const caseId = 'AUTO-FLAKY';
    writeProjectRun({
      id: 'run-pass',
      caseId,
      status: 'passed',
      selfHealCount: 1,
      locator: {
        measured: true,
        resolvedHits: 4,
        primaryHits: 3,
        fallbackHits: 1,
        unresolved: 0,
        logRel: 'log.jsonl',
      },
      finishedAt: '2026-12-17T02:00:00.000Z',
      durationMs: 200,
    });
    writeCompletedBatch({
      caseId,
      status: 'failed',
      createdAt: '2026-12-17T01:00:00.000Z',
      error: 'locator waiting for button',
      durationMs: 100,
    });
    writeCompletedBatch({
      caseId,
      status: 'passed',
      runId: 'run-pass',
      createdAt: '2026-12-17T02:00:00.000Z',
      durationMs: 200,
    });
    writeCompletedBatch({
      caseId,
      status: 'passed',
      runKind: 'review',
      createdAt: '2026-12-17T03:00:00.000Z',
      durationMs: 999,
    });

    const listed = listAutomationStability(root);
    assert.equal(listed.total, 1);
    assert.equal(listed.cases[0].classification, 'flaky');
    assert.equal(listed.cases[0].metrics.samples, 2);
    assert.equal(listed.cases[0].metrics.passed, 1);
    assert.equal(listed.cases[0].metrics.failed, 1);
    assert.equal(listed.cases[0].metrics.locator.resolvedHits, 4);
    assert.equal(listed.cases[0].metrics.locator.primaryHits, 3);
    assert.equal(listed.cases[0].metrics.locator.fallbackHits, 1);
    assert.equal(listed.cases[0].metrics.locator.selfHealEvents, 1);
    assert.equal(listed.cases[0].metrics.failureCategories.locator, 1);
  });

  it('隔离带 revision 与证据，普通运行默认阻断，显式覆盖和解除后才恢复', () => {
    const caseId = 'AUTO-ISOLATED';
    upsertAutomationLinks(root, [getLinks(caseId)]);
    writeCompletedBatch({
      caseId,
      status: 'failed',
      error: 'locator not found',
      createdAt: '2026-12-17T01:00:00.000Z',
    });
    const initial = readStabilityState(root);
    const isolated = isolateAutomationCase(root, caseId, {
      expectedRevision: initial.revision,
      reason: '定位器偶发失败，先移出普通运行',
      category: 'locator',
    });
    assert.equal(isolated.revision, 1);
    assert.equal(isolated.case.isolated, true);
    assert.equal(isolated.case.isolation?.category, 'locator');
    assert.ok((isolated.case.isolation?.evidence as any).batchIds.length >= 1);

    assert.throws(
      () =>
        startBatch(root, {
          automationCaseIds: [caseId],
        }),
      (error: any) => error.code === 'AUTOMATION_CASES_ISOLATED' && /已隔离/.test(error.message),
    );
    const explicit = startBatch(root, {
      automationCaseIds: [caseId],
      includeIsolated: true,
    });
    assert.equal(explicit.runKind, 'standard');
    stopBatch(root, explicit.id);

    assert.throws(
      () =>
        releaseAutomationCase(root, caseId, {
          expectedRevision: 0,
          reason: '旧 revision',
        }),
      (error: any) => error.code === 'STABILITY_REVISION_CONFLICT',
    );
    const released = releaseAutomationCase(root, caseId, {
      expectedRevision: 1,
      reason: '复核完成，恢复运行',
    });
    assert.equal(released.case.isolated, false);
    assert.equal(released.case.isolationHistory.length, 1);
    assert.equal(released.case.isolationHistory[0].releaseReason, '复核完成，恢复运行');
    assert.equal(released.revision, 2);
    const resumed = startBatch(root, { automationCaseIds: [caseId] });
    assert.equal(resumed.status, 'pending');
    stopBatch(root, resumed.id);
  });

  it('复核重跑受次数限制，证据批次通过也不改原始失败、自动化行或来源用例', async () => {
    const caseId = 'AUTO-REVIEW';
    const projectDir = path.join(root, 'framework');
    fs.mkdirSync(path.join(projectDir, 'tests', 'iteration'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, 'playwright.config.ts'),
      "export default { testDir: './tests' };\n",
    );
    fs.writeFileSync(path.join(projectDir, 'package.json'), '{"name":"review-fake"}');
    fs.writeFileSync(
      path.join(projectDir, 'tests', 'iteration', 'v1.spec.ts'),
      '/* lantern-automation:start AUTO-REVIEW */\n/* lantern-automation:end AUTO-REVIEW */\n',
    );
    const runner = path.join(projectDir, 'node_modules', '.bin', 'playwright');
    fs.writeFileSync(
      runner,
      [
        '#!/usr/bin/env node',
        "const fs = require('node:fs');",
        'const base = { contractVersion: 2, at: new Date().toISOString(), runId: process.env.LANTERN_RUN_ID, stepId: "p1", action: "click", primary: { kind: "testid", value: "save" }, attempts: [] };',
        "fs.appendFileSync(process.env.LANTERN_SELF_HEAL_LOG, JSON.stringify({ ...base, type: 'locator.resolved', selected: base.primary, source: 'primary', stability: 'primary', candidateIndex: 0 }) + '\\n');",
        "fs.appendFileSync(process.env.LANTERN_SELF_HEAL_LOG, JSON.stringify({ ...base, type: 'locator.self_healed', selected: { kind: 'role', role: 'button', name: '保存' }, source: 'role', stability: 'strong', candidateIndex: 1 }) + '\\n');",
        'fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, JSON.stringify({',
        "  config: { projects: [{ name: 'chromium' }] },",
        '  stats: { duration: 15, expected: 1, unexpected: 0, skipped: 0, flaky: 0 },',
        '  suites: [{ title: "v1.spec.ts", file: "tests/iteration/v1.spec.ts",',
        '    specs: [{ title: "稳定复核", tags: ["@auto-review"],',
        '      annotations: [{ type: "com.lantern.automationCaseId", description: "AUTO-REVIEW" }],',
        "      ok: true, tests: [{ status: 'expected', results: [{ status: 'passed', duration: 15 }] }] }] }]",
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
            id: 'project-1',
            name: '稳定性项目',
            dir: projectDir,
            framework: 'playwright',
            roles: [],
          },
        ],
      }),
    );

    const casePath = '功能测试/工单.md';
    fs.mkdirSync(path.join(root, '用例管理', '功能测试'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '用例管理', casePath),
      [
        '| 用例编号 | 用例标题 | 模块 | 优先级 | 前置条件 | 测试步骤 | 预期结果 | 用例状态 | 实际结果 |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        '| TC-1 | 创建工单 | 工单 | P0 |  | 提交工单 | 创建成功 | 待验证 |  |',
      ].join('\n'),
    );
    const sourceContent = {
      title: '创建工单',
      precondition: '',
      steps: '提交工单',
      expected: '创建成功',
      fields: [],
    };
    const automationFilePath = '自动化测试用例/稳定性复核.md';
    const automationAbs = path.join(root, '用例管理', automationFilePath);
    fs.mkdirSync(path.dirname(automationAbs), { recursive: true });
    fs.writeFileSync(
      automationAbs,
      [
        '| 自动化用例编号 | 运行状态 | 实际结果 | 报告地址 |',
        '| --- | --- | --- | --- |',
        '| AUTO-REVIEW | 运行失败 | 原始失败证据 |  |',
      ].join('\n'),
    );
    upsertAutomationLinks(root, [
      getLinks(caseId, {
        status: 'failed',
        projectId: 'project-1',
        projectName: '稳定性项目',
        iteration: 'v1.0',
        iterationFile: 'tests/iteration/v1.spec.ts',
        tag: '@auto-review',
        automationFilePath,
        source: {
          casePath,
          caseId: 'case-1',
          caseNo: 'TC-1',
          title: '创建工单',
          fingerprint: caseContentFingerprint(sourceContent),
        },
        error: '原始失败证据',
      }),
    ]);
    writeCompletedBatch({
      caseId,
      status: 'failed',
      error: '原始失败证据',
      createdAt: '2026-12-17T01:00:00.000Z',
      link: {
        projectId: 'project-1',
        iteration: 'v1.0',
        iterationFile: 'tests/iteration/v1.spec.ts',
        tag: '@auto-review',
      },
    });

    const created = createStabilityReview(root, {
      automationCaseId: caseId,
      expectedRevision: 0,
      reason: '确认是否为页面偶发问题',
      maxReruns: 1,
    });
    assert.equal(created.review.status, 'open');
    assert.equal(created.review.baseline.status, 'failed');
    assert.equal(created.revision, 1);

    const triggered = await triggerStabilityReviewRerun(root, created.review.id, {
      expectedRevision: created.revision,
      idempotencyKey: 'review-rerun-1',
    });
    assert.equal(triggered.batch.runKind, 'review');
    assert.equal(triggered.review.status, 'rerun_pending');
    const duplicate = await triggerStabilityReviewRerun(root, created.review.id, {
      expectedRevision: 1,
      idempotencyKey: 'review-rerun-1',
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.batch.id, triggered.batch.id);

    await startLocalQueueWorker(root, {
      maxConcurrency: 1,
      pollIntervalMs: 25,
      heartbeatIntervalMs: 25,
      leaseMs: 1000,
    });
    await waitUntil(
      () => getBatch(root, triggered.batch.id).status === 'completed',
      '复核证据批次完成',
    );
    const completed = getBatch(root, triggered.batch.id);
    assert.equal(completed.items[0]?.status, 'passed');
    const run = readAutomationProjectRun(root, completed.items[0]!.runId!);
    assert.equal(run.locator.measured, true);
    assert.equal(run.locator.primaryHits, 1);
    assert.equal(run.locator.fallbackHits, 1);
    assert.equal(run.locator.resolvedHits, 2);
    assert.equal(run.selfHeal.count, 1);

    const reviewed = getStabilityReview(root, created.review.id);
    assert.equal(reviewed.review.status, 'needs_manual_review');
    assert.equal(reviewed.review.rerunSummary.passed, 1);
    assert.equal(reviewed.review.decision, '');
    assert.equal(reviewed.review.rerunsRemaining, 0);
    assert.equal(
      readAutomationLinks(root).items.find((item: any) => item.automationCaseId === caseId)?.status,
      'failed',
    );
    assert.match(fs.readFileSync(automationAbs, 'utf8'), /AUTO-REVIEW \| 运行失败 \| 原始失败证据/);
    assert.match(fs.readFileSync(path.join(root, '用例管理', casePath), 'utf8'), /待验证/);
    assert.doesNotMatch(fs.readFileSync(path.join(root, '用例管理', casePath), 'utf8'), /已通过/);

    await assert.rejects(
      () =>
        triggerStabilityReviewRerun(root, created.review.id, {
          expectedRevision: reviewed.revision,
        }),
      (error: any) => error.code === 'REVIEW_RERUN_LIMIT',
    );
    const decided = decideStabilityReview(root, created.review.id, {
      expectedRevision: reviewed.revision,
      decision: 'flaky',
      note: '原失败与重跑结果不一致，人工确认为 Flaky',
    });
    assert.equal(decided.review.status, 'closed');
    assert.equal(decided.review.decision, 'flaky');
    assert.equal(
      readAutomationLinks(root).items.find((item: any) => item.automationCaseId === caseId)?.status,
      'failed',
    );
  });
});
