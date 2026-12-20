import crypto from 'node:crypto';

import {
  QUALITY_GATES_LIMITS,
  QUALITY_SIGN_OFF_DECISIONS,
  normalizeQualityPlan,
} from '../../builtin/quality-gates/contracts.mjs';
import {
  evaluateQualityPlan,
  summarizeQualityTrend,
} from '../../builtin/quality-gates/evaluator.mjs';
import {
  findQualityPlanByIdempotencyKey,
  listAllQualityEvaluations,
  listQualityPlans,
  readQualityEvaluations,
  readQualityPlan,
  saveQualityEvaluation,
  saveQualityPlan,
} from '../../builtin/quality-gates/store.mjs';
import { loadQualitySourceItem } from './sources.mjs';

function fail(message, statusCode = 400, code = 'QUALITY_PLAN_INVALID') {
  throw Object.assign(new Error(message), { statusCode, code });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .trim()
    .slice(0, max);
}

function now() {
  return new Date().toISOString();
}

function appendHistory(plan, event) {
  plan.history = [
    ...(Array.isArray(plan.history) ? plan.history : []),
    { id: crypto.randomUUID(), at: now(), ...event },
  ].slice(-QUALITY_GATES_LIMITS.maxHistory);
}

function requirePlan(root, id) {
  const plan = readQualityPlan(root, id);
  if (!plan) fail('质量计划不存在', 404, 'QUALITY_PLAN_NOT_FOUND');
  return plan;
}

function assertRevision(plan, expectedRevision) {
  const expected = Number(expectedRevision);
  if (!Number.isInteger(expected) || expected !== Number(plan.revision)) {
    fail(
      `质量计划版本已变化：当前 revision=${plan.revision}`,
      409,
      'QUALITY_PLAN_REVISION_CONFLICT',
    );
  }
}

function evaluate(root, plan) {
  const items = plan.items.map((item) => loadQualitySourceItem(root, item));
  return evaluateQualityPlan(plan, items);
}

function publicPlan(plan, evaluation, evaluations = []) {
  return {
    ...plan,
    evaluation,
    archivedEvaluations: evaluations.slice(-20),
  };
}

export function previewQualityPlan(raw) {
  return normalizeQualityPlan(raw);
}

export function createQualityPlan(root, raw = {}) {
  const normalized = normalizeQualityPlan(raw);
  const idempotencyKey = clean(raw.idempotencyKey, 120);
  if (idempotencyKey) {
    const existing = findQualityPlanByIdempotencyKey(root, idempotencyKey);
    if (existing) {
      const evaluation = evaluate(root, existing);
      return {
        plan: publicPlan(
          existing,
          evaluation,
          readQualityEvaluations(root, existing.id, { limit: 20 }).items,
        ),
        duplicate: true,
      };
    }
  }
  const at = now();
  const plan = {
    contractVersion: 1,
    version: 1,
    id: crypto.randomUUID(),
    idempotencyKey,
    ...normalized,
    revision: 1,
    signoff: null,
    history: [],
    createdAt: at,
    updatedAt: at,
  };
  appendHistory(plan, {
    type: 'created',
    title: '创建质量门禁计划',
    detail: `${plan.items.length} 个质量项`,
  });
  saveQualityPlan(root, plan);
  const evaluation = evaluate(root, plan);
  return { plan: publicPlan(plan, evaluation, []), duplicate: false };
}

export function updateQualityPlan(root, id, raw = {}) {
  const current = requirePlan(root, id);
  assertRevision(current, raw.expectedRevision);
  const items = Array.isArray(raw.items)
    ? raw.items.map((item) => {
        const previous = current.items.find((candidate) => candidate.id === item?.id);
        if (
          previous?.source === 'manual_check' &&
          item?.source === 'manual_check' &&
          item.manualState === undefined
        ) {
          return {
            ...item,
            manualState: previous.manualState,
            note: item.note === undefined ? previous.note : item.note,
            manualCheckedAt: previous.manualCheckedAt,
          };
        }
        return item;
      })
    : raw.items;
  const normalized = normalizeQualityPlan({ ...raw, items });
  const plan = {
    ...current,
    ...normalized,
    revision: Number(current.revision) + 1,
    updatedAt: now(),
  };
  appendHistory(plan, {
    type: 'updated',
    title: '更新质量门禁计划',
    detail: `revision ${current.revision} → ${plan.revision}`,
  });
  saveQualityPlan(root, plan);
  return {
    plan: publicPlan(
      plan,
      evaluate(root, plan),
      readQualityEvaluations(root, plan.id, { limit: 20 }).items,
    ),
  };
}

export function getQualityPlan(root, id) {
  const plan = requirePlan(root, id);
  return {
    plan: publicPlan(
      plan,
      evaluate(root, plan),
      readQualityEvaluations(root, id, { limit: 20 }).items,
    ),
  };
}

export function listQualityPlansView(root, options = {}) {
  return listQualityPlans(root, options).map((plan) => {
    const evaluation = evaluate(root, plan);
    return {
      id: plan.id,
      name: plan.name,
      target: plan.target,
      revision: plan.revision,
      policy: plan.policy,
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
      evaluation: {
        digest: evaluation.digest,
        status: evaluation.status,
        recommendation: evaluation.recommendation,
        passRate: evaluation.passRate,
        counts: evaluation.counts,
        requiredCounts: evaluation.requiredCounts,
        evaluatedAt: evaluation.evaluatedAt,
        signoff: evaluation.signoff,
      },
    };
  });
}

export function updateManualQualityItem(root, id, itemId, raw = {}) {
  const current = requirePlan(root, id);
  assertRevision(current, raw.expectedRevision);
  const index = current.items.findIndex((item) => item.id === itemId);
  if (index < 0) fail('质量项不存在', 404, 'QUALITY_ITEM_NOT_FOUND');
  const item = current.items[index];
  if (item.source !== 'manual_check') {
    fail('只有 manual_check 类型质量项可以手工更新', 409, 'QUALITY_ITEM_NOT_MANUAL');
  }
  const manualState = ['pending', 'passed', 'failed', 'blocked'].includes(raw.manualState)
    ? raw.manualState
    : 'pending';
  const note = clean(raw.note, QUALITY_GATES_LIMITS.maxNoteLength);
  if (['failed', 'blocked'].includes(manualState) && !note) {
    fail('失败或阻塞的手工核对必须填写说明', 400, 'QUALITY_MANUAL_NOTE_REQUIRED');
  }
  current.items[index] = {
    ...item,
    manualState,
    note,
    manualCheckedAt: manualState === 'pending' ? '' : now(),
  };
  current.revision = Number(current.revision) + 1;
  current.updatedAt = now();
  appendHistory(current, {
    type: 'manual_check',
    title: '更新手工核对项',
    detail: `${item.title} → ${manualState}`,
  });
  saveQualityPlan(root, current);
  return {
    plan: publicPlan(
      current,
      evaluate(root, current),
      readQualityEvaluations(root, current.id, { limit: 20 }).items,
    ),
  };
}

export function evaluateAndArchiveQualityPlan(root, id) {
  const plan = requirePlan(root, id);
  const evaluation = evaluate(root, plan);
  saveQualityEvaluation(root, evaluation, {
    archiveLimit: QUALITY_GATES_LIMITS.maxEvaluationHistory,
  });
  appendHistory(plan, {
    type: 'evaluated',
    title: '评估并归档质量门禁',
    detail: `${evaluation.status} · ${evaluation.recommendation}`,
  });
  plan.updatedAt = now();
  saveQualityPlan(root, plan);
  return {
    plan: publicPlan(plan, evaluation, readQualityEvaluations(root, plan.id, { limit: 20 }).items),
  };
}

export function signOffQualityPlan(root, id, raw = {}) {
  const current = requirePlan(root, id);
  assertRevision(current, raw.expectedRevision);
  if (raw.confirmRelease !== true) {
    fail('提交发布结论前必须显式确认 confirmRelease=true', 400, 'QUALITY_SIGNOFF_CONFIRM');
  }
  const decision = clean(raw.decision, 40);
  if (!QUALITY_SIGN_OFF_DECISIONS.includes(decision)) {
    fail('签核决定只能是 approved 或 rejected', 400, 'QUALITY_SIGNOFF_DECISION_INVALID');
  }
  const evaluation = evaluate(root, current);
  const expectedDigest = clean(raw.expectedEvaluationDigest, 128);
  if (!expectedDigest || expectedDigest !== evaluation.digest) {
    fail('门禁评估结果已变化，请重新评估后再签核', 409, 'QUALITY_EVALUATION_STALE');
  }
  if (decision === 'approved' && evaluation.status !== 'passed') {
    fail('只有确定性门禁全部通过后才能签署通过结论', 409, 'QUALITY_GATE_NOT_PASSED');
  }
  current.signoff = {
    decision,
    comment: clean(raw.comment, QUALITY_GATES_LIMITS.maxNoteLength),
    signedAt: now(),
    planRevision: current.revision,
    evaluationDigest: evaluation.digest,
    evaluationStatus: evaluation.status,
  };
  current.updatedAt = now();
  appendHistory(current, {
    type: 'signoff',
    title: decision === 'approved' ? '发布签核通过' : '发布签核不通过',
    detail: current.signoff.comment || decision,
  });
  saveQualityPlan(root, current);
  const signedEvaluation = evaluate(root, current);
  saveQualityEvaluation(root, signedEvaluation, {
    archiveLimit: QUALITY_GATES_LIMITS.maxEvaluationHistory,
  });
  return {
    plan: publicPlan(
      current,
      signedEvaluation,
      readQualityEvaluations(root, current.id, { limit: 20 }).items,
    ),
  };
}

export function qualityGateTrend(root, options = {}) {
  const project = clean(options.project, 160);
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 100));
  const evaluations = listAllQualityEvaluations(root, { project, limit });
  return {
    project,
    trend: summarizeQualityTrend(evaluations, { limit }),
  };
}
