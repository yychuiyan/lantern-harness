import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  analyzeMatrixResults,
  compareMatrixRuns,
  getMatrixRun,
  listMatrixProfiles,
  listMatrixRuns,
  normalizeMatrixRequest,
  normalizeMatrixTarget,
  pruneMatrixRuns,
  startMatrixRun,
} from '../../lh-plugins/uiauto-explorer/matrix.mjs';

const temps: string[] = [];

function tempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function result(targetId: string, status: string, tests: Array<{ title: string; status: string }>) {
  return {
    targetId,
    name: targetId,
    browser: targetId.includes('firefox') ? 'firefox' : 'chromium',
    device: '',
    viewport: { width: 1280, height: 800 },
    fingerprint: `${targetId}-v1`,
    status,
    exitCode: status === 'passed' ? 0 : ['timed_out', 'blocked'].includes(status) ? null : 1,
    durationMs: 100,
    startedAt: '2026-12-20T00:00:00.000Z',
    finishedAt: '2026-12-20T00:00:01.000Z',
    summary: {
      total: tests.length,
      passed: tests.filter((item) => item.status === 'passed').length,
      failed: tests.filter((item) => item.status === 'failed').length,
      skipped: 0,
      flaky: 0,
      durationMs: 100,
    },
    diagnostics: [],
    tests: tests.map((item) => ({
      key: `tests/matrix.spec.ts::${item.title}`,
      title: item.title,
      file: 'tests/matrix.spec.ts',
      status: item.status,
      durationMs: 20,
      error: item.status === 'failed' ? 'expected true' : '',
    })),
    artifacts: {},
  };
}

function runRecord(id: string, results: ReturnType<typeof result>[]) {
  return {
    version: 1,
    contractVersion: 1,
    id,
    projectId: 'project-1',
    projectName: '矩阵项目',
    framework: 'playwright',
    createdAt: '2026-12-20T00:00:00.000Z',
    startedAt: '2026-12-20T00:00:00.000Z',
    finishedAt: '2026-12-20T00:00:02.000Z',
    status: 'failed',
    stopRequested: false,
    file: 'tests/matrix.spec.ts',
    grep: '',
    timeoutMs: 60_000,
    profileIds: [],
    targets: results.map((item) => ({
      id: item.targetId,
      name: item.name,
      browser: item.browser,
      device: '',
      viewport: item.viewport,
      locale: '',
      timezoneId: '',
      colorScheme: '',
      reducedMotion: '',
      isMobile: false,
      hasTouch: false,
      deviceScaleFactor: 1,
      userAgent: '',
      fingerprint: item.fingerprint,
    })),
    results,
    summary: null,
    analysis: null,
  };
}

describe('浏览器矩阵目标预设与校验', () => {
  it('展开三种预设，并支持设备配置和显式目标去重', () => {
    const profiles = listMatrixProfiles();
    assert.deepEqual(
      profiles.profiles.map((item: any) => item.id),
      ['desktop-browsers', 'responsive-viewports', 'device-matrix'],
    );
    assert.equal(profiles.profiles[0].targets.length, 3);
    assert.equal(profiles.profiles[2].targets[1].device, 'iPhone 13');
    assert.equal(profiles.profiles[2].targets[1].browser, 'webkit');

    const normalized = normalizeMatrixRequest({
      profileIds: ['responsive-viewports'],
      targets: [
        {
          id: 'mobile-375',
          name: '自定义重复视口',
          browser: 'chromium',
          viewport: { width: 375, height: 667 },
          isMobile: true,
          hasTouch: true,
        },
        {
          id: 'custom',
          browser: 'chromium',
          viewport: { width: 390, height: 844 },
          locale: 'zh-CN',
          colorScheme: 'dark',
        },
      ],
      timeoutMs: 60_000,
    });
    assert.equal(normalized.targets.length, 4);
    assert.ok(normalized.targets.some((item: any) => item.id === 'custom'));
    assert.equal(normalized.targets.find((item: any) => item.id === 'custom')?.viewport.width, 390);
    assert.throws(
      () => normalizeMatrixRequest({ targets: [{ device: '不存在的设备' }] }),
      (error: any) => error.code === 'MATRIX_DEVICE_UNKNOWN',
    );
    assert.throws(
      () => normalizeMatrixRequest({ targets: [{ viewport: { width: 100, height: 800 } }] }),
      (error: any) => error.code === 'MATRIX_VIEWPORT_INVALID',
    );
    assert.throws(
      () => normalizeMatrixRequest({ targets: [{ browser: 'edge' }] }),
      (error: any) => error.code === 'MATRIX_BROWSER_INVALID',
    );
    assert.equal(normalizeMatrixTarget({ browser: 'firefox' }).viewport.width, 1280);
  });
});

describe('浏览器矩阵差异分析', () => {
  it('区分浏览器专属失败与所有已执行目标一致失败', () => {
    const analysis = analyzeMatrixResults([
      result('chromium', 'passed', [
        { title: '响应式布局', status: 'failed' },
        { title: '公共错误', status: 'failed' },
        { title: '始终通过', status: 'passed' },
      ]),
      result('firefox', 'failed', [
        { title: '响应式布局', status: 'passed' },
        { title: '公共错误', status: 'failed' },
        { title: '始终通过', status: 'passed' },
      ]),
    ]);
    assert.equal(analysis.summary.executedTargets, 2);
    assert.equal(analysis.summary.passedEverywhere, 1);
    assert.equal(analysis.summary.targetSpecificFailures, 1);
    assert.equal(analysis.summary.consistentFailures, 1);
    assert.deepEqual(analysis.targetSpecificFailures[0].failedTargets, ['chromium']);
    assert.deepEqual(analysis.targetSpecificFailures[0].passedTargets, ['firefox']);
    assert.equal(analysis.consistentFailures[0].title, '公共错误');
  });

  it('比较运行目标配置变化，并标记恢复、回归和持续失败', () => {
    const baseline = runRecord('mx_base', [
      result('chromium', 'failed', [
        { title: '已修复', status: 'failed' },
        { title: '新回归', status: 'passed' },
        { title: '持续失败', status: 'failed' },
      ]),
      result('firefox', 'passed', [{ title: '已修复', status: 'passed' }]),
    ]);
    const candidate = runRecord('mx_next', [
      result('chromium', 'failed', [
        { title: '已修复', status: 'passed' },
        { title: '新回归', status: 'failed' },
        { title: '持续失败', status: 'failed' },
      ]),
      result('webkit', 'passed', [{ title: '新增目标', status: 'passed' }]),
    ]);
    candidate.results[0].fingerprint = 'chromium-v2';
    const comparison = compareMatrixRuns(baseline, candidate);
    assert.equal(comparison.summary.regressedTests, 1);
    assert.equal(comparison.summary.newFailureTests, 0);
    assert.equal(comparison.summary.recoveredTests, 1);
    assert.equal(comparison.summary.removedFailureTests, 0);
    assert.equal(comparison.summary.stillFailingTests, 1);
    assert.equal(comparison.summary.addedTargets, 1);
    assert.equal(comparison.summary.removedTargets, 1);
    assert.equal(comparison.summary.changedTargets, 1);
    assert.equal(
      comparison.targetChanges.find((item: any) => item.targetId === 'chromium')?.classification,
      'configuration_changed',
    );
    assert.equal(
      comparison.testTransitions.find((item: any) => item.title === '新回归')?.classification,
      'regressed',
    );

    const timedOut = runRecord('mx_timeout', [
      {
        ...result('chromium', 'failed', []),
        status: 'timed_out',
      },
    ]);
    const timeoutComparison = compareMatrixRuns(baseline, timedOut);
    assert.equal(timeoutComparison.summary.removedFailureTests, 0);
    assert.ok(
      timeoutComparison.targetChanges.some(
        (item: any) => item.targetId === 'chromium' && item.candidateStatus === 'timed_out',
      ),
    );
  });
});

describe('浏览器矩阵持久化与浏览器阻断', () => {
  it('保存逐目标阻断结果，并支持列表、详情与重启中断收尾', async () => {
    const projectDir = tempDir('lantern-matrix-project-');
    const baseDir = tempDir('lantern-matrix-store-');
    const started = startMatrixRun({
      baseDir,
      project: { id: 'project-1', name: '矩阵项目', dir: projectDir, framework: 'playwright' },
      request: {
        targets: [
          { id: 'chromium', browser: 'chromium' },
          { id: 'firefox', browser: 'firefox' },
        ],
        timeoutMs: 60_000,
      },
      detectBrowser: (_dir: string, browser: string) => ({
        available: false,
        diagnostic: {
          code: browser === 'firefox' ? 'BROWSER_NOT_INSTALLED' : 'BROWSER_CHECK_FAILED',
          message: `${browser} 不可用`,
        },
      }),
    });
    let run: any;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      run = getMatrixRun(baseDir, started.run.id);
      if (run.status !== 'running') break;
    }
    assert.equal(run.status, 'blocked');
    assert.deepEqual(
      run.results.map((item: any) => item.diagnostics[0].code),
      ['BROWSER_CHECK_FAILED', 'BROWSER_NOT_INSTALLED'],
    );
    assert.equal(run.summary.blockedTargets, 2);
    const listed = listMatrixRuns(baseDir, { projectId: 'project-1' });
    assert.equal(listed.total, 1);
    assert.equal(listed.runs[0].id, started.run.id);
    assert.equal(listed.runs[0].results[0].tests, undefined);

    const runFile = path.join(baseDir, 'runs', started.run.id, 'run.json');
    const persisted = JSON.parse(fs.readFileSync(runFile, 'utf8'));
    persisted.status = 'running';
    persisted.results[0].status = 'running';
    fs.writeFileSync(runFile, JSON.stringify(persisted));
    const recovered = getMatrixRun(baseDir, started.run.id);
    assert.equal(recovered.status, 'interrupted');
    assert.equal(recovered.results[0].diagnostics.at(-1).code, 'MATRIX_RUN_INTERRUPTED');

    assert.throws(
      () => pruneMatrixRuns(baseDir, { retainDays: 30 } as any),
      (error: any) => error.code === 'MATRIX_PRUNE_CONFIRM_REQUIRED',
    );
    recovered.createdAt = '2020-01-01T00:00:00.000Z';
    recovered.finishedAt = '2020-01-01T00:00:01.000Z';
    fs.writeFileSync(runFile, JSON.stringify(recovered));
    const pruned = pruneMatrixRuns(baseDir, { retainDays: 30, confirm: true });
    assert.equal(pruned.removed, 1);
    assert.equal(listMatrixRuns(baseDir).total, 0);
  });
});
