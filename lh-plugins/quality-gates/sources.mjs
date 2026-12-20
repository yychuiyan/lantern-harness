import crypto from 'node:crypto';

import { getApiRun } from '../api-testing/service.mjs';
import { getPerfRun } from '../performance-testing/service.mjs';
import { getBatch } from '../case-automation/service.mjs';
import { getExecutionPlan } from '../case-execution/plans.mjs';
import { getRun } from '../case-execution/service.mjs';
import { getPlatformRun, getPlatformBatch } from '../uiauto-explorer/platform-runs.mjs';

function clean(value, max = 500) {
  return String(value ?? '')
    .trim()
    .slice(0, max);
}

function fingerprint(item, value) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ id: item.id, source: item.source, refId: item.refId, ...value }))
    .digest('hex');
}

function result(item, input) {
  const evidenceSummary = clean(input.evidenceSummary, 1000);
  const observedAt = clean(input.observedAt, 80);
  const sourceStatus = clean(input.sourceStatus, 160);
  const reason = clean(input.reason, 1000);
  return {
    id: item.id,
    title: item.title,
    source: item.source,
    refId: item.refId,
    required: item.required !== false,
    state: input.state,
    sourceStatus,
    reason,
    observedAt,
    evidenceCount: Math.max(0, Number(input.evidenceCount) || 0),
    evidenceSummary,
    fingerprint: fingerprint(item, {
      state: input.state,
      sourceStatus,
      observedAt,
      evidenceCount: Math.max(0, Number(input.evidenceCount) || 0),
      evidenceSummary,
      reason,
    }),
  };
}

function mapRunStatus(status) {
  if (status === 'passed') return { state: 'passed' };
  if (status === 'failed') return { state: 'failed' };
  if (['blocked', 'cancelled', 'interrupted'].includes(status)) {
    return { state: 'blocked', reason: '运行被阻断、取消或中断' };
  }
  return { state: 'pending', reason: '运行尚未结束' };
}

function mapCaseStatus(status) {
  if (status === '通过') return { state: 'passed' };
  if (status === '不通过') return { state: 'failed' };
  if (status === '阻塞') return { state: 'blocked' };
  if (status === '跳过') return { state: 'skipped' };
  return { state: 'pending' };
}

export function resolveManualQualityItem(item) {
  const state = ['passed', 'failed', 'blocked', 'pending'].includes(item.manualState)
    ? item.manualState
    : 'pending';
  return result(item, {
    state,
    sourceStatus: state,
    reason: state === 'pending' ? '等待完成手工核对' : state === 'passed' ? '' : item.note || '',
    observedAt: item.manualCheckedAt || '',
    evidenceCount: state === 'pending' || !item.note ? 0 : 1,
    evidenceSummary: item.note || '尚无手工核对说明',
  });
}

export function mapApiRunQualityItem(item, run) {
  const mapped = mapRunStatus(run.status);
  const passed = Number(run.summary?.passed) || 0;
  const total = Number(run.summary?.total) || 0;
  return result(item, {
    ...mapped,
    sourceStatus: run.status,
    observedAt: run.finishedAt || run.updatedAt || run.createdAt,
    evidenceCount: Array.isArray(run.steps) ? run.steps.length : 0,
    evidenceSummary: `接口请求 ${passed}/${total} 通过，失败 ${Number(run.summary?.failed) || 0}，阻断 ${Number(run.summary?.blocked) || 0}`,
  });
}

export function mapPerfRunQualityItem(item, run) {
  const mapped = mapRunStatus(run.status);
  const metrics = run.metrics;
  const failedThresholds = Array.isArray(run.thresholds)
    ? run.thresholds.filter((threshold) => !threshold.passed).length
    : 0;
  return result(item, {
    ...mapped,
    sourceStatus: run.status,
    observedAt: run.finishedAt || run.updatedAt || run.createdAt,
    evidenceCount: metrics ? 1 + (Array.isArray(run.thresholds) ? run.thresholds.length : 0) : 0,
    evidenceSummary: metrics
      ? `完成 ${Number(metrics.completedRequests) || 0} 次，成功率 ${((Number(metrics.successRate) || 0) * 100).toFixed(2)}%，P95 ${Number(metrics.p95LatencyMs) || 0}ms，未通过阈值 ${failedThresholds} 条`
      : '尚无性能指标',
  });
}

export function mapPlatformRunQualityItem(item, run) {
  const mapped =
    run.status === 'pending_confirmation'
      ? { state: 'pending', reason: '运行完成但缺少业务断言，等待确认' }
      : mapRunStatus(run.status);
  return result(item, {
    ...mapped,
    sourceStatus: run.status,
    observedAt: run.finishedAt || run.startedAt || run.createdAt,
    evidenceCount: Array.isArray(run.evidence) ? run.evidence.length : 0,
    evidenceSummary: `原生平台运行 ${run.status}，证据 ${run.evidence?.length || 0} 项`,
  });
}

export function mapPlatformBatchQualityItem(item, batch) {
  const items = Array.isArray(batch.items) ? batch.items : [];
  const statuses = items.map((entry) => entry.status);
  let mapped;
  if (statuses.some((status) => status === 'failed')) mapped = { state: 'failed' };
  else if (statuses.some((status) => ['blocked', 'cancelled', 'interrupted'].includes(status)))
    mapped = { state: 'blocked', reason: '批次包含阻断、取消或中断的运行' };
  else if (!items.length || statuses.some((status) => status !== 'passed'))
    mapped = { state: 'pending', reason: '批次尚未全部通过业务断言' };
  else mapped = { state: 'passed' };
  return result(item, {
    ...mapped,
    sourceStatus: `${batch.status}:${statuses.join(',')}`,
    observedAt:
      items
        .map((entry) => entry.finishedAt || '')
        .sort()
        .at(-1) || batch.createdAt,
    evidenceCount: items.reduce((sum, entry) => sum + (Number(entry.evidenceCount) || 0), 0),
    evidenceSummary: `平台运行 ${statuses.filter((status) => status === 'passed').length}/${items.length} 通过`,
  });
}

export function mapCaseExecutionPlanQualityItem(item, plan) {
  const statuses = (Array.isArray(plan.items) ? plan.items : []).map((entry) =>
    String(entry.finalStatus || ''),
  );
  let mapped;
  if (['draft', 'running', 'awaiting_confirmation'].includes(plan.status)) {
    mapped = {
      state: 'pending',
      reason:
        plan.status === 'awaiting_confirmation'
          ? '用例执行完成，等待确认结果'
          : '用例执行计划尚未完成',
    };
  } else if (['blocked', 'interrupted', 'stopped'].includes(plan.status)) {
    mapped = { state: 'blocked', reason: '用例执行计划被阻断、中断或停止' };
  } else if (plan.status === 'paused') {
    mapped = { state: 'pending', reason: '用例执行计划已暂停，可从检查点继续' };
  } else {
    if (statuses.some((status) => status === '不通过')) mapped = { state: 'failed' };
    else if (statuses.some((status) => status === '阻塞')) mapped = { state: 'blocked' };
    else if (statuses.length && statuses.every((status) => status === '跳过')) {
      mapped = { state: 'skipped' };
    } else if (
      statuses.length &&
      statuses.every((status) => status === '通过' || status === '跳过') &&
      statuses.some((status) => status === '通过')
    )
      mapped = { state: 'passed' };
    else mapped = { state: 'pending', reason: '仍有用例未完成确认' };
  }
  const passed = statuses.filter((status) => status === '通过').length;
  const failed = statuses.filter((status) => status === '不通过').length;
  const blocked = statuses.filter((status) => status === '阻塞').length;
  const skipped = statuses.filter((status) => status === '跳过').length;
  return result(item, {
    ...mapped,
    sourceStatus: `${plan.status}:${passed}/${statuses.length}`,
    observedAt: plan.updatedAt || plan.createdAt,
    evidenceCount: statuses.length,
    evidenceSummary: `用例 ${passed} 通过 / ${failed} 不通过 / ${blocked} 阻塞 / ${skipped} 跳过，共 ${statuses.length} 条`,
  });
}

export function mapAutomationBatchQualityItem(item, batch) {
  const summary = batch.summary || {};
  const summaryStatus = summary.status || '';
  let mapped;
  if (['error', 'stopped', 'interrupted'].includes(batch.status)) {
    mapped = { state: 'blocked', reason: '自动化批次出错、停止或中断' };
  } else if (['pending', 'running'].includes(batch.status)) {
    mapped = { state: 'pending', reason: '自动化批次尚未完成' };
  } else if (summaryStatus === 'passed') {
    mapped = { state: 'passed' };
  } else if (summaryStatus === 'partial' || summaryStatus === 'failed') {
    mapped = { state: 'failed' };
  } else if (Number(summary.total) > 0 && Number(summary.skipped) === Number(summary.total)) {
    mapped = { state: 'skipped' };
  } else {
    mapped = { state: 'blocked', reason: '自动化批次没有完整通过结果' };
  }
  return result(item, {
    ...mapped,
    sourceStatus: `${batch.status}:${summaryStatus || 'unknown'}`,
    observedAt: batch.updatedAt || batch.createdAt,
    evidenceCount: Number(summary.total) || 0,
    evidenceSummary: `自动化用例 ${Number(summary.passed) || 0}/${Number(summary.total) || 0} 通过，失败 ${Number(summary.failed) || 0}，跳过 ${Number(summary.skipped) || 0}`,
  });
}

export function mapCaseRunQualityItem(item, run) {
  let mapped;
  let sourceStatus = run.status;
  if (run.status === 'confirmed') {
    mapped = mapCaseStatus(run.confirmed?.status);
    sourceStatus = `confirmed:${clean(run.confirmed?.status, 20)}`;
  } else if (run.status === 'awaiting_confirmation') {
    mapped = { state: 'pending', reason: '模型已给出结果，等待确认' };
  } else if (['error', 'stopped', 'interrupted'].includes(run.status)) {
    mapped = { state: 'blocked', reason: '单条用例执行失败、停止或中断' };
  } else {
    mapped = { state: 'pending', reason: '单条用例尚未完成确认' };
  }
  return result(item, {
    ...mapped,
    sourceStatus,
    observedAt: run.confirmed?.at || run.updatedAt || run.createdAt,
    evidenceCount: Array.isArray(run.events)
      ? run.events.length + (run.result ? 1 : 0)
      : run.result
        ? 1
        : 0,
    evidenceSummary:
      run.status === 'confirmed'
        ? `确认 ${clean(run.confirmed?.status, 20)} · ${clean(run.confirmed?.actualResult, 240)}`
        : `执行状态 ${run.status}${run.result?.status ? ` · 模型建议 ${run.result.status}` : ''}`,
  });
}

export function loadQualitySourceItem(root, item) {
  try {
    if (item.source === 'manual_check') return resolveManualQualityItem(item);
    if (item.source === 'api_run') {
      return mapApiRunQualityItem(item, getApiRun(root, item.refId));
    }
    if (item.source === 'perf_run') {
      return mapPerfRunQualityItem(item, getPerfRun(root, item.refId));
    }
    if (item.source === 'platform_run')
      return mapPlatformRunQualityItem(item, getPlatformRun(root, item.refId));
    if (item.source === 'platform_batch')
      return mapPlatformBatchQualityItem(item, getPlatformBatch(root, item.refId));
    if (item.source === 'case_execution_plan') {
      return mapCaseExecutionPlanQualityItem(item, getExecutionPlan(root, item.refId));
    }
    if (item.source === 'automation_batch') {
      return mapAutomationBatchQualityItem(item, getBatch(root, item.refId));
    }
    if (item.source === 'case_execution_run') {
      return mapCaseRunQualityItem(item, getRun(root, item.refId));
    }
    throw Object.assign(new Error(`未知质量结果源：${item.source}`), { statusCode: 400 });
  } catch (error) {
    if (Number(error?.statusCode) === 404) {
      return result(item, {
        state: 'missing',
        sourceStatus: 'missing',
        reason: `未找到引用记录 ${item.refId}`,
        evidenceCount: 0,
        evidenceSummary: '引用记录不存在',
      });
    }
    return result(item, {
      state: 'blocked',
      sourceStatus: 'error',
      reason: error instanceof Error ? error.message : String(error),
      evidenceCount: 0,
      evidenceSummary: '读取质量结果源失败',
    });
  }
}
