import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { after, before, describe, it } from 'node:test';

import { classifyRunFailure } from '../../builtin/trace/diagnostics.mjs';
import { summarizeRunBundles } from '../../builtin/trace/run-trend.mjs';
import {
  AGENT_PROMPT_VERSION,
  AGENT_RUNTIME_VERSION,
  RUN_MANIFEST_VERSION,
  createRunManifest,
} from '../../builtin/trace/run-manifest.mjs';
import {
  CASE_RUN_BUNDLE_VERSION,
  buildCaseRunBundle,
  listCaseRunBundleResources,
  readCaseRunBundleResource,
} from '../../lh-plugins/case-execution/bundle.mjs';
import { diffRunBundles } from '../../builtin/trace/run-diff.mjs';
import {
  createReplayPreview,
  createReplayRunRequest,
} from '../../builtin/trace/replay-preview.mjs';

let root = '';
let screenshotFile = '';
let observationFile = '';

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-run-bundle-'));
  const shots = path.join(root, '.lantern', 'local', 'case-execution', 'shots', 'run-bundle-1');
  fs.mkdirSync(shots, { recursive: true });
  screenshotFile = path.join(shots, '01-demo.png');
  fs.writeFileSync(screenshotFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const observations = path.join(
    root,
    '.lantern',
    'local',
    'case-execution',
    'sessions',
    'run-bundle-1',
    'observations',
  );
  fs.mkdirSync(observations, { recursive: true });
  observationFile = path.join(observations, 'obs_step1.json');
  fs.writeFileSync(
    observationFile,
    JSON.stringify({
      version: 1,
      kind: 'snapshot',
      id: 'obs_step1',
      url: 'https://shop.example.test/orders?token=abc123',
      title: '订单页',
      snapshot: '- button 提交 [ref=e1]',
      items: [{ role: 'button', name: '提交', ref: 'e1' }],
    }),
  );
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function sampleRun() {
  const manifest = createRunManifest({
    runId: 'run-bundle-1',
    kind: 'goal',
    packageName: 'lantern-harness',
    packageVersion: '0.2.22',
    runtimeVersion: AGENT_RUNTIME_VERSION,
    promptVersion: AGENT_PROMPT_VERSION,
    skillText: '执行订单核对',
    model: {
      model: 'test-model',
      baseURL: 'https://user:password@models.example.test/v1',
      apiKey: 'secret-api-key',
      reasoningEffort: 'high',
    },
    environment: { name: 'test', role: 'qa', build: '1.0.0', dataNote: 'fixture' },
    target: {
      url: 'https://user:pass@shop.example.test/orders?token=abc123&x=1',
      allowedOrigins: ['https://shop.example.test'],
    },
    inputs: {
      casePath: '',
      caseFileHash: '',
      networkRules: [{ response: { token: 'secret-rule-token' } }],
      fixtureIds: ['fxl_1'],
    },
  });
  return {
    manifest,
    run: {
      version: 1,
      id: 'run-bundle-1',
      kind: 'goal',
      status: 'awaiting_confirmation',
      goal: { title: '订单核对', text: '核对订单', acceptanceCriteria: [] },
      target: {
        url: 'https://user:pass@shop.example.test/orders?token=abc123&x=1',
        authPath: '/private/auth-state.json',
      },
      environment: { name: 'test', role: 'qa', build: '1.0.0', dataNote: 'fixture' },
      manifest,
      fixtureIds: ['fxl_1'],
      networkRules: [
        {
          id: 'mock-order',
          response: { body: { token: 'secret-rule-token', status: 'paid' } },
        },
      ],
      result: { status: '不通过', actualResult: '数据库状态不一致' },
      evidenceAssessment: { sufficient: true, issues: [] },
      events: [
        {
          seq: 1,
          at: '2026-12-16T10:00:00.000Z',
          type: 'model',
          title: '模型第 1 轮',
          round: 1,
          latencyMs: 120,
          inputTokens: 100,
          outputTokens: 20,
          estimatedCost: 0.002,
        },
        {
          seq: 2,
          at: '2026-12-16T10:00:01.000Z',
          type: 'tool',
          title: 'case_browser_open',
          status: 'running',
          stepId: 'step_0001',
          callId: 'call_1',
          action: 'open',
        },
        {
          seq: 3,
          at: '2026-12-16T10:00:01.250Z',
          type: 'tool',
          title: 'case_browser_open',
          status: 'done',
          stepId: 'step_0001',
          callId: 'call_1',
          observationId: 'obs_step1',
          retry: true,
          durationMs: 250,
          url: 'https://shop.example.test/orders?token=abc123&x=1',
        },
        {
          seq: 4,
          at: '2026-12-16T10:00:01.500Z',
          type: 'observation',
          title: '页面观察证据',
          stepId: 'step_0001',
          observationId: 'obs_step1',
          detail: '- button 提交',
        },
        {
          seq: 5,
          at: '2026-12-16T10:00:02.000Z',
          type: 'network',
          title: '网络检查',
          stepId: 'step_0001',
          requestCount: 1,
          simulationCount: 1,
          simulated: true,
          matchedRules: ['mock-order'],
        },
        {
          seq: 6,
          at: '2026-12-16T10:00:02.500Z',
          type: 'assertion',
          title: 'case_browser_expect',
          status: 'passed',
          stepId: 'step_0001',
          ref: 'e1',
        },
        {
          seq: 7,
          at: '2026-12-16T10:00:03.000Z',
          type: 'screenshot',
          title: '失败截图',
          stepId: 'step_0001',
          url: '/__tb_case_run/runs/run-bundle-1/shots/01-demo.png',
        },
        {
          seq: 8,
          at: '2026-12-16T10:00:03.500Z',
          type: 'locator',
          title: '定位器绑定',
          stepId: 'step_0001',
          ref: 'e1',
          recommended: { kind: 'role', role: 'button', name: '提交' },
        },
        {
          seq: 9,
          at: '2026-12-16T10:00:04.000Z',
          type: 'result',
          title: '执行完成',
          detail: '不通过',
        },
      ],
    },
  };
}

describe('Phase 7 Run Manifest 与离线 Bundle', () => {
  it('运行清单固化版本、环境、模型和输入哈希，不保存 API Key', () => {
    const { manifest } = sampleRun();
    assert.equal(manifest.version, RUN_MANIFEST_VERSION);
    assert.equal(manifest.code.packageVersion, '0.2.22');
    assert.equal(manifest.code.runtimeVersion, AGENT_RUNTIME_VERSION);
    assert.equal(manifest.prompt.version, AGENT_PROMPT_VERSION);
    assert.equal(manifest.model.model, 'test-model');
    assert.equal(manifest.model.baseUrlOrigin, 'https://models.example.test');
    assert.equal(manifest.manifestHash.length, 64);
    assert.equal(JSON.stringify(manifest).includes('secret-api-key'), false);
    assert.equal(manifest.target.url.includes('abc123'), false);
    assert.equal(manifest.inputs.networkRuleCount, 1);
    assert.equal(manifest.inputs.networkRulesHash.length, 64);
  });

  it('默认 Bundle 不含截图与敏感值，ZIP 含清单、索引、时间线和脱敏运行记录', async () => {
    const { run } = sampleRun();
    const built = await buildCaseRunBundle(root, run);
    assert.equal(built.bundle.bundleVersion, CASE_RUN_BUNDLE_VERSION);
    assert.equal(built.bundle.diagnostics.failure.category, 'product_defect');
    assert.deepEqual(built.bundle.diagnostics.usage, {
      rounds: 1,
      inputTokens: 100,
      outputTokens: 20,
      estimatedCost: 0.002,
      totalModelLatencyMs: 120,
      toolCalls: 1,
      retries: 1,
      totalToolDurationMs: 250,
      byTool: [
        {
          name: 'case_browser_open',
          calls: 1,
          errors: 0,
          totalDurationMs: 250,
          maxDurationMs: 250,
        },
      ],
    });
    const screenshot = built.bundle.resources.find(
      (item: { kind: string }) => item.kind === 'screenshot',
    );
    assert.equal(screenshot.included, false);
    assert.equal(screenshot.reason, 'visual_redaction_policy');
    const observation = built.bundle.resources.find(
      (item: { kind: string }) => item.kind === 'observation',
    );
    assert.equal(observation.included, true);
    assert.equal(observation.redacted, true);
    assert.equal(built.bundle.steps.length, 1);
    assert.equal(built.bundle.steps[0].stepId, 'step_0001');
    assert.equal(built.bundle.steps[0].tool, 'case_browser_open');
    assert.equal(built.bundle.steps[0].status, 'done');
    assert.equal(built.bundle.steps[0].durationMs, 250);
    assert.deepEqual(built.bundle.steps[0].observationIds, ['obs_step1']);
    assert.deepEqual(built.bundle.steps[0].networkSeqs, [5]);
    assert.deepEqual(built.bundle.steps[0].locatorSeqs, [8]);
    assert.equal(built.bundle.steps[0].assertions[0].status, 'passed');
    assert.ok(built.bundle.steps[0].resourceIds.includes('screenshot-7'));
    assert.ok(built.bundle.steps[0].resourceIds.includes('observation-obs_step1'));
    const serialized = JSON.stringify(built.bundle);
    assert.equal(serialized.includes('secret-api-key'), false);
    assert.equal(serialized.includes('secret-rule-token'), false);
    assert.equal(serialized.includes('abc123'), false);
    assert.equal(serialized.includes('/private/auth-state.json'), false);

    const zip = await JSZip.loadAsync(fs.readFileSync(built.zipPath));
    assert.ok(zip.file('bundle.json'));
    assert.ok(zip.file('manifest.json'));
    assert.ok(zip.file('index.json'));
    assert.ok(zip.file('timeline.json'));
    assert.ok(zip.file('steps.json'));
    assert.ok(zip.file('resources/run.json'));
    assert.ok(zip.file('resources/observations/obs_step1.json'));
    assert.equal(
      Object.keys(zip.files).some((name) => name.includes('resources/screenshot/')),
      false,
    );
    const runRecord = await zip.file('resources/run.json').async('string');
    assert.equal(runRecord.includes('auth-state.json'), false);
    assert.equal(runRecord.includes('secret-rule-token'), false);
    const observationJson = await zip.file('resources/observations/obs_step1.json').async('string');
    assert.equal(observationJson.includes('abc123'), false);
  });

  it('显式允许后打包截图资源，并保留大小与 SHA-256', async () => {
    const { run } = sampleRun();
    const built = await buildCaseRunBundle(root, run, { includeScreenshots: true });
    const screenshot = built.bundle.resources.find(
      (item: { kind: string }) => item.kind === 'screenshot',
    );
    assert.equal(screenshot.included, true);
    assert.equal(screenshot.bytes, 4);
    assert.match(screenshot.sha256, /^[0-9a-f]{64}$/);
    const zip = await JSZip.loadAsync(fs.readFileSync(built.zipPath));
    assert.ok(zip.file(screenshot.path));
  });

  it('比较两次 Bundle 的步骤、状态和模型清单，并定位首个差异', async () => {
    const baseInput = sampleRun();
    const baseBuilt = await buildCaseRunBundle(root, baseInput.run);
    const currentRun = structuredClone(baseInput.run);
    currentRun.manifest = {
      ...currentRun.manifest,
      model: { ...currentRun.manifest.model, model: 'model-v2' },
    };
    currentRun.result = { status: '通过' };
    currentRun.events[2] = {
      ...currentRun.events[2],
      status: 'error',
      detail: '点击失败',
    };
    currentRun.events[5] = {
      ...currentRun.events[5],
      status: 'failed',
    };
    currentRun.events.push({
      seq: 10,
      at: '2026-12-16T10:00:05.000Z',
      type: 'tool',
      title: 'case_browser_click',
      status: 'done',
      stepId: 'step_0002',
      durationMs: 40,
    });
    const currentBuilt = await buildCaseRunBundle(root, currentRun);
    const diff = diffRunBundles(baseBuilt.bundle, currentBuilt.bundle);
    assert.equal(diff.comparable, true);
    assert.equal(diff.status.resultStatus.after, '通过');
    assert.ok(
      diff.manifestChanges.some(
        (item: { path: string; after: unknown }) =>
          item.path === 'model.model' && item.after === 'model-v2',
      ),
    );
    assert.equal(diff.summary.added, 1);
    assert.equal(diff.summary.changed, 1);
    assert.equal(diff.firstDivergence?.stepId, 'step_0001');
    assert.equal(diff.firstDivergence?.kind, 'changed');
  });

  it('失败步骤重放只生成安全预览，不复用旧 ref 或自动执行', async () => {
    const { run } = sampleRun();
    run.events[2] = { ...run.events[2], status: 'error', detail: 'button failed' };
    run.events[5] = { ...run.events[5], status: 'failed' };
    const built = await buildCaseRunBundle(root, run);
    const preview = createReplayPreview(built.bundle);
    assert.equal(preview.executable, false);
    assert.equal(preview.requiresUserConfirmation, true);
    assert.equal(preview.target.stepId, 'step_0001');
    assert.equal(preview.target.status, 'error');
    assert.equal(preview.prerequisites.length, 0);
    assert.equal(preview.workspaceLinks.caseExecution, '/case-execution/?run=run-bundle-1');
    assert.match(preview.workspaceLinks.defectWorkbench, /^\/pm\/bugs\/\?sourceRun=/);
    assert.ok(preview.warnings.some((item: string) => item.includes('不自动执行')));
    assert.ok(preview.requiredSetup.some((item: string) => item.includes('新的页面观测')));
  });

  it('受控重放创建新 Agent 请求，要求新夹具且不传递旧 ref', async () => {
    const { run } = sampleRun();
    run.events[2] = { ...run.events[2], status: 'error', detail: 'button failed' };
    const built = await buildCaseRunBundle(root, run);
    const preview = createReplayPreview(built.bundle, { stepId: 'step_0001' });
    assert.throws(
      () =>
        createReplayRunRequest({
          bundle: built.bundle,
          preview,
          sourceRun: run,
          idempotencyKey: 'replay-run-1',
        }),
      /必须使用新的幂等命名空间重新准备夹具/,
    );
    const request = createReplayRunRequest({
      bundle: built.bundle,
      preview,
      sourceRun: run,
      idempotencyKey: 'replay-run-1',
      fixtureIds: ['fxl_new'],
      environment: { name: 'test', build: '1.0.1' },
    });
    assert.equal(request.idempotencyKey, 'replay-run-1');
    assert.equal(request.goal.title, '受控重放 step_0001 · case_browser_open');
    assert.equal(request.goal.text.includes('ref=e1'), false);
    assert.match(request.goal.text, /不要复用旧 ref/);
    assert.deepEqual(request.fixtureIds, ['fxl_new']);
    assert.equal(request.replayContext.sourceRunId, 'run-bundle-1');
    assert.equal(request.replayContext.reusedOldRefs, false);
    assert.equal(request.replayContext.requiresFreshObservation, true);
    assert.deepEqual(request.networkRules, run.networkRules);
  });

  it('Bundle 资源支持分页读取文本，并对二进制资源只返回索引', async () => {
    const { run } = sampleRun();
    const built = await buildCaseRunBundle(root, run, { includeScreenshots: true });
    const listed = listCaseRunBundleResources(root, run.id, built.bundleId, {
      kind: 'observation',
      offset: 0,
      limit: 1,
    });
    assert.equal(listed.total, 1);
    assert.equal(listed.resources[0].id, 'observation-obs_step1');
    const first = await readCaseRunBundleResource(
      root,
      run.id,
      built.bundleId,
      'observation-obs_step1',
      { offset: 0, maxBytes: 80 },
    );
    assert.equal(first.truncated, true);
    assert.equal(first.content.includes('abc123'), false);
    assert.ok(first.nextOffset > 0);
    const screenshot = await readCaseRunBundleResource(
      root,
      run.id,
      built.bundleId,
      'screenshot-7',
    );
    assert.equal(screenshot.binary, true);
    assert.equal(screenshot.content, '');
    assert.match(screenshot.note, /bundle\.zip/);
  });

  it('失败诊断区分产品缺陷、定位器、数据、环境和模型问题', () => {
    assert.equal(
      classifyRunFailure({
        result: { status: '不通过' },
        evidenceAssessment: { sufficient: true },
        events: [],
      }).category,
      'product_defect',
    );
    assert.equal(
      classifyRunFailure({
        result: { status: '阻塞' },
        events: [{ seq: 1, type: 'tool', status: 'error', detail: 'ref 已失效 stale' }],
      }).category,
      'script_locator',
    );
    assert.equal(
      classifyRunFailure({
        result: { status: '阻塞' },
        events: [{ seq: 2, type: 'tool', status: 'error', detail: 'request timed out' }],
      }).category,
      'environment',
    );
    assert.equal(
      classifyRunFailure({
        fixtureCleanup: { status: 'cleanup_failed', clean: false },
        events: [],
      }).category,
      'data',
    );
    assert.equal(
      classifyRunFailure({
        result: { status: '阻塞', blocker: '达到 Token 预算' },
        events: [{ seq: 3, type: 'budget', code: 'token_limit' }],
      }).category,
      'model',
    );
  });

  it('按用例、版本、环境和模型聚合通过率、失败分类、成本与重试', () => {
    const make = (
      resultStatus: string,
      packageVersion: string,
      estimatedCost: number,
      retries: number,
      failure: string,
    ) => ({
      bundleVersion: 2,
      resultStatus,
      manifest: {
        inputs: { casePath: '用例管理/订单.xlsx' },
        code: { packageVersion },
        environment: { name: 'test' },
        model: { model: 'model-a' },
      },
      diagnostics: {
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          estimatedCost,
          totalModelLatencyMs: 120,
          totalToolDurationMs: 250,
          retries,
        },
        failure: { category: failure },
      },
    });
    const trend = summarizeRunBundles([
      make('通过', '0.2.22', 0.001, 0, 'unknown'),
      make('不通过', '0.2.22', 0.002, 2, 'product_defect'),
      make('阻塞', '0.2.23', 0.003, 1, 'environment'),
    ]);
    assert.equal(trend.totals.runs, 3);
    assert.equal(trend.totals.passed, 1);
    assert.equal(trend.totals.failed, 1);
    assert.equal(trend.totals.blocked, 1);
    assert.equal(trend.totals.passRate, 33.3);
    assert.equal(trend.totals.inputTokens, 300);
    assert.equal(trend.totals.estimatedCost, 0.006);
    assert.equal(trend.totals.retries, 3);
    assert.equal(trend.groups.length, 2);
    assert.equal(
      trend.groups.find(
        (group: { key: { packageVersion: string } }) => group.key.packageVersion === '0.2.22',
      ).failed,
      1,
    );
  });
});
