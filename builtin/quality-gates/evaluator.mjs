import crypto from 'node:crypto';

import { QUALITY_GATES_CONTRACT_VERSION, QUALITY_ITEM_STATES } from './contracts.mjs';

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

function digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function itemCounts(items) {
  const counts = Object.fromEntries(QUALITY_ITEM_STATES.map((state) => [state, 0]));
  for (const item of items) {
    if (Object.prototype.hasOwnProperty.call(counts, item.state)) counts[item.state] += 1;
  }
  return counts;
}

function gate(id, type, actual, expected, passed, message) {
  return { id, type, actual, expected, passed, message: passed ? '' : message };
}

function evaluationStatus(required, policy, passRate) {
  if (!required.total) return 'blocked';
  if (required.failed > policy.maxFailed) return 'failed';
  if (required.blocked + required.missing > policy.maxBlocked) return 'blocked';
  if (required.skipped > policy.maxSkipped) return 'blocked';
  if (required.pending > policy.maxPending) return 'pending';
  if (passRate < policy.minimumPassRate) {
    return required.failed > 0 ? 'failed' : 'pending';
  }
  return 'passed';
}

function signOffView(signoff, evaluationDigest) {
  if (!signoff?.decision) return { state: 'none', decision: '', current: false };
  const current = signoff.evaluationDigest === evaluationDigest;
  return {
    state: current ? signoff.decision : 'stale',
    decision: signoff.decision,
    current,
    signedAt: signoff.signedAt || '',
    comment: signoff.comment || '',
    planRevision: Number(signoff.planRevision) || 0,
  };
}

function releaseRecommendation(status, signoffState) {
  if (status === 'failed' || status === 'blocked') return 'no_go';
  if (status === 'pending') return 'hold';
  if (signoffState === 'approved') return 'go';
  if (signoffState === 'rejected') return 'no_go';
  return 'hold';
}

export function evaluateQualityPlan(plan, sourceItems, options = {}) {
  const policy = plan.policy;
  const items = (Array.isArray(sourceItems) ? sourceItems : []).map((item) => {
    const evidenceMissing =
      policy.requireEvidence && item.state === 'passed' && Number(item.evidenceCount) < 1;
    return {
      id: item.id,
      title: item.title,
      source: item.source,
      refId: item.refId,
      required: item.required !== false,
      state: evidenceMissing ? 'blocked' : item.state,
      sourceStatus: String(item.sourceStatus || ''),
      reason: evidenceMissing ? '缺少可核验证据，不能作为门禁通过依据' : String(item.reason || ''),
      observedAt: String(item.observedAt || ''),
      evidenceCount: Math.max(0, Number(item.evidenceCount) || 0),
      evidenceSummary: String(item.evidenceSummary || ''),
      fingerprint: String(item.fingerprint || ''),
    };
  });
  const required = items.filter((item) => item.required);
  const counts = itemCounts(items);
  const requiredCounts = { total: required.length, ...itemCounts(required) };
  const passRate = required.length ? round(requiredCounts.passed / required.length, 6) : 0;
  const status = evaluationStatus(requiredCounts, policy, passRate);
  const blockedTotal = requiredCounts.blocked + requiredCounts.missing;
  const gates = [
    gate(
      'required_items',
      'min_required_items',
      required.length,
      1,
      required.length >= 1,
      '至少需要一个必选质量项',
    ),
    gate(
      'pass_rate',
      'minimum_pass_rate',
      passRate,
      policy.minimumPassRate,
      required.length >= 1 && passRate >= policy.minimumPassRate,
      `必选项通过率 ${passRate} 低于 ${policy.minimumPassRate}`,
    ),
    gate(
      'failed_items',
      'max_failed',
      requiredCounts.failed,
      policy.maxFailed,
      requiredCounts.failed <= policy.maxFailed,
      `必选项失败 ${requiredCounts.failed} 个，超过允许值 ${policy.maxFailed}`,
    ),
    gate(
      'blocked_items',
      'max_blocked',
      blockedTotal,
      policy.maxBlocked,
      blockedTotal <= policy.maxBlocked,
      `必选项阻塞或缺失 ${blockedTotal} 个，超过允许值 ${policy.maxBlocked}`,
    ),
    gate(
      'pending_items',
      'max_pending',
      requiredCounts.pending,
      policy.maxPending,
      requiredCounts.pending <= policy.maxPending,
      `必选项待执行 / 待确认 ${requiredCounts.pending} 个，超过允许值 ${policy.maxPending}`,
    ),
    gate(
      'skipped_items',
      'max_skipped',
      requiredCounts.skipped,
      policy.maxSkipped,
      requiredCounts.skipped <= policy.maxSkipped,
      `必选项跳过 ${requiredCounts.skipped} 个，超过允许值 ${policy.maxSkipped}`,
    ),
  ];
  const fingerprintSource = {
    contractVersion: QUALITY_GATES_CONTRACT_VERSION,
    id: plan.id,
    revision: plan.revision,
    policy,
    items: items.map((item) => ({
      id: item.id,
      source: item.source,
      refId: item.refId,
      required: item.required,
      state: item.state,
      sourceStatus: item.sourceStatus,
      observedAt: item.observedAt,
      evidenceCount: item.evidenceCount,
      evidenceSummary: item.evidenceSummary,
      fingerprint: item.fingerprint,
    })),
  };
  const evaluationDigest = digest(fingerprintSource);
  const signoff = signOffView(plan.signoff, evaluationDigest);
  const recommendations = releaseRecommendation(status, signoff.state);
  return {
    contractVersion: QUALITY_GATES_CONTRACT_VERSION,
    id: `quality_eval_${evaluationDigest.slice(0, 20)}`,
    digest: evaluationDigest,
    evaluatedAt: options.now || new Date().toISOString(),
    planId: plan.id,
    planRevision: plan.revision,
    name: plan.name,
    target: plan.target,
    status,
    recommendation: recommendations,
    policy,
    counts: {
      total: items.length,
      required: required.length,
      optional: items.length - required.length,
      ...counts,
    },
    requiredCounts,
    passRate,
    gates,
    items,
    signoff,
  };
}

export function summarizeQualityTrend(evaluations = [], options = {}) {
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 100));
  const items = (Array.isArray(evaluations) ? evaluations : [])
    .filter((item) => item && typeof item === 'object')
    .sort((left, right) =>
      String(left.evaluatedAt || '').localeCompare(String(right.evaluatedAt || '')),
    )
    .slice(-limit);
  const byStatus = { passed: 0, failed: 0, blocked: 0, pending: 0 };
  const byRecommendation = { go: 0, no_go: 0, hold: 0 };
  let passRateTotal = 0;
  let requiredPassRateTotal = 0;
  for (const item of items) {
    if (Object.prototype.hasOwnProperty.call(byStatus, item.status)) byStatus[item.status] += 1;
    if (Object.prototype.hasOwnProperty.call(byRecommendation, item.recommendation)) {
      byRecommendation[item.recommendation] += 1;
    }
    passRateTotal += item.status === 'passed' ? 1 : 0;
    requiredPassRateTotal += Number(item.passRate) || 0;
  }
  return {
    total: items.length,
    byStatus,
    byRecommendation,
    passedRate: items.length ? round(passRateTotal / items.length, 6) : 0,
    averageRequiredPassRate: items.length ? round(requiredPassRateTotal / items.length, 6) : 0,
    points: items.map((item) => ({
      id: item.id,
      evaluatedAt: item.evaluatedAt,
      planId: item.planId,
      planRevision: item.planRevision,
      name: item.name,
      project: item.target?.project || '',
      build: item.target?.build || '',
      status: item.status,
      recommendation: item.recommendation,
      passRate: Number(item.passRate) || 0,
      failed: Number(item.requiredCounts?.failed) || 0,
      blocked:
        (Number(item.requiredCounts?.blocked) || 0) + (Number(item.requiredCounts?.missing) || 0),
      pending: Number(item.requiredCounts?.pending) || 0,
    })),
  };
}
