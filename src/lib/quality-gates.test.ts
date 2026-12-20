import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  normalizeQualityPlan,
  qualityGatesContractSummary,
} from '../../builtin/quality-gates/contracts.mjs';
import {
  evaluateQualityPlan,
  summarizeQualityTrend,
} from '../../builtin/quality-gates/evaluator.mjs';
import { saveApiRun } from '../../builtin/api-runner/store.mjs';
import {
  createQualityPlan,
  evaluateAndArchiveQualityPlan,
  getQualityPlan,
  qualityGateTrend,
  signOffQualityPlan,
  updateManualQualityItem,
  updateQualityPlan,
} from '../../lh-plugins/quality-gates/service.mjs';
import {
  mapAutomationBatchQualityItem,
  mapCaseExecutionPlanQualityItem,
  mapCaseRunQualityItem,
} from '../../lh-plugins/quality-gates/sources.mjs';

function planInput() {
  return {
    name: '发布质量门禁',
    target: {
      project: 'Lantern',
      environment: 'staging',
      build: 'build-1',
      version: '1.0.0',
      note: '发布前确认',
    },
    items: [
      {
        title: '接口主流程',
        source: 'api_run',
        refId: '00000000-0000-4000-8000-000000000001',
        required: true,
      },
      {
        title: '发布说明与回滚方案',
        source: 'manual_check',
        required: true,
        manualState: 'pending',
        note: '',
      },
    ],
    policy: {
      minimumPassRate: 1,
      maxFailed: 0,
      maxBlocked: 0,
      maxPending: 0,
      maxSkipped: 0,
      requireEvidence: true,
    },
  };
}

function apiRun(id: string, status: string) {
  const at = '2026-12-20T12:00:00.000Z';
  return {
    contractVersion: 1,
    version: 1,
    id,
    idempotencyKey: `api-${id}`,
    name: '核心接口',
    status,
    scenario: {},
    queueTaskId: `task-${id.slice(0, 8)}`,
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    finishedAt: at,
    durationMs: 10,
    summary: {
      total: 1,
      passed: status === 'passed' ? 1 : 0,
      failed: status === 'failed' ? 1 : 0,
      blocked: 0,
      skipped: 0,
    },
    steps: [{ id: 'request-1', status }],
    error: status === 'failed' ? '断言失败' : '',
    secretsReturned: false,
  };
}

describe('质量门禁契约', () => {
  it('固定单人使用模式、结果源与默认策略，并拒绝重复引用和缺说明的手工失败', () => {
    const contract = qualityGatesContractSummary();
    assert.equal(contract.mode, 'personal-single-user');
    assert.equal(contract.teamMode, false);
    assert.deepEqual(contract.sourceTypes, [
      'api_run',
      'perf_run',
      'case_execution_plan',
      'automation_batch',
      'case_execution_run',
      'platform_run',
      'platform_batch',
      'manual_check',
    ]);
    assert.equal(contract.security.deterministicOnly, true);
    assert.equal(contract.security.teamMode, false);

    const normalized = normalizeQualityPlan(planInput());
    assert.equal(normalized.policy.minimumPassRate, 1);
    assert.equal(normalized.policy.requireEvidence, true);
    assert.equal(normalized.items.length, 2);
    assert.equal(normalized.items[0].required, true);

    assert.throws(
      () =>
        normalizeQualityPlan({
          ...planInput(),
          items: [planInput().items[0], planInput().items[0]],
        }),
      /重复引用/,
    );
    assert.throws(
      () =>
        normalizeQualityPlan({
          ...planInput(),
          items: [
            {
              title: '手工项',
              source: 'manual_check',
              manualState: 'failed',
              note: '',
            },
          ],
        }),
      /必须填写说明/,
    );
  });

  it('按确定性规则计算失败、阻塞、待确认、通过和发布建议', () => {
    const base = {
      id: '00000000-0000-4000-8000-000000000010',
      revision: 1,
      name: '门禁',
      target: { project: 'P' },
      policy: normalizeQualityPlan(planInput()).policy,
      signoff: null,
    };
    const item = (id: string, state: string, required = true) => ({
      id,
      title: id,
      source: 'manual_check',
      refId: id,
      required,
      state,
      sourceStatus: state,
      observedAt: '2026-12-20T12:00:00.000Z',
      evidenceCount: state === 'passed' ? 1 : 0,
      evidenceSummary: state,
      fingerprint: `${id}:${state}`,
    });

    const pending = evaluateQualityPlan(base, [item('a', 'passed'), item('b', 'pending')]);
    assert.equal(pending.status, 'pending');
    assert.equal(pending.recommendation, 'hold');

    const failed = evaluateQualityPlan(base, [item('a', 'passed'), item('b', 'failed')]);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.recommendation, 'no_go');

    const blocked = evaluateQualityPlan(base, [item('a', 'passed'), item('b', 'blocked')]);
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.recommendation, 'no_go');

    const passed = evaluateQualityPlan(base, [item('a', 'passed'), item('b', 'passed')]);
    assert.equal(passed.status, 'passed');
    assert.equal(passed.recommendation, 'hold');
    assert.equal(passed.passRate, 1);

    const approved = evaluateQualityPlan(
      {
        ...base,
        signoff: {
          decision: 'approved',
          evaluationDigest: passed.digest,
          signedAt: '2026-12-20T12:01:00.000Z',
          planRevision: 1,
        },
      },
      [item('a', 'passed'), item('b', 'passed')],
    );
    assert.equal(approved.recommendation, 'go');
    assert.equal(approved.signoff.state, 'approved');

    const stale = evaluateQualityPlan(
      {
        ...base,
        signoff: {
          decision: 'approved',
          evaluationDigest: 'old-digest',
          signedAt: '2026-12-20T12:01:00.000Z',
          planRevision: 1,
        },
      },
      [item('a', 'passed'), item('b', 'passed')],
    );
    assert.equal(stale.recommendation, 'hold');
    assert.equal(stale.signoff.state, 'stale');
  });
});

describe('真实结果源到质量门禁状态的映射', () => {
  const item = {
    id: '00000000-0000-4000-8000-000000000020',
    title: '结果源',
    source: 'manual_check',
    refId: 'ref',
    required: true,
  };

  it('模型完成但未确认的单条结果保持 pending，确认后才成为最终状态', () => {
    const pending = mapCaseRunQualityItem(item, {
      status: 'awaiting_confirmation',
      result: { status: '通过', actualResult: '模型认为通过' },
      events: [{ type: 'result' }],
      updatedAt: '2026-12-20T12:00:00.000Z',
    });
    assert.equal(pending.state, 'pending');
    assert.match(pending.reason, /等待确认/);

    const confirmed = mapCaseRunQualityItem(item, {
      status: 'confirmed',
      confirmed: { status: '不通过', actualResult: '金额不一致', at: '2026-12-20T12:01:00.000Z' },
      events: [{ type: 'result' }, { type: 'applied' }],
    });
    assert.equal(confirmed.state, 'failed');
  });

  it('自动化批次与用例计划保留逐项真实状态，不把部分通过或等待确认当成通过', () => {
    const partial = mapAutomationBatchQualityItem(item, {
      status: 'completed',
      updatedAt: '2026-12-20T12:00:00.000Z',
      summary: { status: 'partial', total: 3, passed: 2, failed: 1, skipped: 0 },
    });
    assert.equal(partial.state, 'failed');

    const skipped = mapAutomationBatchQualityItem(item, {
      status: 'completed',
      updatedAt: '2026-12-20T12:00:00.000Z',
      summary: { status: 'not_run', total: 2, passed: 0, failed: 0, skipped: 2 },
    });
    assert.equal(skipped.state, 'skipped');

    const waiting = mapCaseExecutionPlanQualityItem(item, {
      status: 'awaiting_confirmation',
      updatedAt: '2026-12-20T12:00:00.000Z',
      items: [{ status: 'verified', finalStatus: '通过' }],
    });
    assert.equal(waiting.state, 'pending');

    const passed = mapCaseExecutionPlanQualityItem(item, {
      status: 'completed',
      updatedAt: '2026-12-20T12:00:00.000Z',
      items: [
        { status: 'verified', finalStatus: '通过' },
        { status: 'verified', finalStatus: '跳过' },
      ],
    });
    assert.equal(passed.state, 'passed');
  });
});

describe('质量门禁计划存储、评估、签核与趋势', () => {
  it('引用真实 API 运行，手工核对后签核；源变化与再次核对会让旧签核失效', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-quality-gates-'));
    const apiId = '00000000-0000-4000-8000-000000000001';
    saveApiRun(root, apiRun(apiId, 'passed'));
    try {
      const created = createQualityPlan(root, {
        ...planInput(),
        idempotencyKey: 'quality-plan-create',
      });
      assert.equal(created.duplicate, false);
      assert.equal(created.plan.evaluation.status, 'pending');
      assert.equal(created.plan.evaluation.items[0].state, 'passed');
      assert.equal(created.plan.evaluation.items[1].state, 'pending');

      const duplicate = createQualityPlan(root, {
        ...planInput(),
        idempotencyKey: 'quality-plan-create',
      });
      assert.equal(duplicate.duplicate, true);
      assert.equal(duplicate.plan.id, created.plan.id);

      const manual = created.plan.items.find((entry: any) => entry.source === 'manual_check');
      const checked = updateManualQualityItem(root, created.plan.id, manual.id, {
        expectedRevision: created.plan.revision,
        manualState: 'passed',
        note: '发布说明与回滚步骤已核对',
      });
      assert.equal(checked.plan.revision, 2);
      assert.equal(checked.plan.evaluation.status, 'passed');
      assert.equal(checked.plan.evaluation.recommendation, 'hold');
      assert.equal(checked.plan.evaluation.signoff.state, 'none');

      assert.throws(
        () =>
          signOffQualityPlan(root, created.plan.id, {
            expectedRevision: checked.plan.revision,
            expectedEvaluationDigest: 'stale-digest',
            decision: 'approved',
            confirmRelease: true,
          }),
        (error: any) => error.code === 'QUALITY_EVALUATION_STALE',
      );

      const signed = signOffQualityPlan(root, created.plan.id, {
        expectedRevision: checked.plan.revision,
        expectedEvaluationDigest: checked.plan.evaluation.digest,
        decision: 'approved',
        comment: '已确认可以发布',
        confirmRelease: true,
      });
      assert.equal(signed.plan.evaluation.recommendation, 'go');
      assert.equal(signed.plan.evaluation.signoff.state, 'approved');
      assert.equal(signed.plan.signoff.decision, 'approved');

      const evaluated = evaluateAndArchiveQualityPlan(root, created.plan.id);
      assert.equal(evaluated.plan.evaluation.status, 'passed');
      const trend = qualityGateTrend(root, { project: 'Lantern' });
      assert.ok(trend.trend.total >= 1);
      assert.equal(trend.trend.byRecommendation.go, 1);

      const reopened = updateManualQualityItem(root, created.plan.id, manual.id, {
        expectedRevision: signed.plan.revision,
        manualState: 'pending',
        note: '需要重新核对',
      });
      assert.equal(reopened.plan.revision, 3);
      assert.equal(reopened.plan.evaluation.status, 'pending');
      assert.equal(reopened.plan.evaluation.signoff.state, 'stale');
      assert.equal(getQualityPlan(root, created.plan.id).plan.revision, 3);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('引用不存在的结果算 blocked，未通过门禁不能签署通过结论', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-quality-blocked-'));
    try {
      const created = createQualityPlan(root, {
        ...planInput(),
        idempotencyKey: 'quality-plan-missing',
      });
      assert.equal(created.plan.evaluation.status, 'blocked');
      assert.equal(created.plan.evaluation.items[0].state, 'missing');
      assert.throws(
        () =>
          signOffQualityPlan(root, created.plan.id, {
            expectedRevision: created.plan.revision,
            expectedEvaluationDigest: created.plan.evaluation.digest,
            decision: 'approved',
            confirmRelease: true,
          }),
        (error: any) => error.code === 'QUALITY_GATE_NOT_PASSED',
      );
      const rejected = signOffQualityPlan(root, created.plan.id, {
        expectedRevision: created.plan.revision,
        expectedEvaluationDigest: created.plan.evaluation.digest,
        decision: 'rejected',
        comment: '证据不完整，不发布',
        confirmRelease: true,
      });
      assert.equal(rejected.plan.evaluation.recommendation, 'no_go');
      assert.equal(rejected.plan.evaluation.signoff.state, 'rejected');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('计划更新必须匹配 revision，旧版本不能覆盖新计划内容', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-quality-update-'));
    try {
      const created = createQualityPlan(root, {
        ...planInput(),
        idempotencyKey: 'quality-plan-update',
      });
      const updated = updateQualityPlan(root, created.plan.id, {
        ...planInput(),
        name: '更新后的质量门禁',
        expectedRevision: created.plan.revision,
      });
      assert.equal(updated.plan.revision, 2);
      assert.equal(updated.plan.name, '更新后的质量门禁');
      assert.throws(
        () =>
          updateQualityPlan(root, created.plan.id, {
            ...planInput(),
            name: '过期覆盖',
            expectedRevision: 1,
          }),
        (error: any) => error.code === 'QUALITY_PLAN_REVISION_CONFLICT',
      );
      assert.equal(getQualityPlan(root, created.plan.id).plan.name, '更新后的质量门禁');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('趋势汇总保留通过率和状态分布', () => {
    const trend = summarizeQualityTrend([
      {
        id: 'a',
        evaluatedAt: '2026-12-20T12:00:00.000Z',
        planId: 'plan',
        planRevision: 1,
        name: 'A',
        target: { project: 'P', build: '1' },
        status: 'passed',
        recommendation: 'go',
        passRate: 1,
        requiredCounts: { failed: 0, blocked: 0, missing: 0, pending: 0 },
      },
      {
        id: 'b',
        evaluatedAt: '2026-12-20T13:00:00.000Z',
        planId: 'plan',
        planRevision: 2,
        name: 'A',
        target: { project: 'P', build: '2' },
        status: 'failed',
        recommendation: 'no_go',
        passRate: 0.5,
        requiredCounts: { failed: 1, blocked: 0, missing: 0, pending: 0 },
      },
    ]);
    assert.equal(trend.total, 2);
    assert.equal(trend.byStatus.passed, 1);
    assert.equal(trend.byStatus.failed, 1);
    assert.equal(trend.byRecommendation.go, 1);
    assert.equal(trend.byRecommendation.no_go, 1);
    assert.equal(trend.passedRate, 0.5);
    assert.equal(trend.averageRequiredPassRate, 0.75);
  });
});
