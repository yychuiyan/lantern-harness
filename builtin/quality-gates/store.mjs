import fs from 'node:fs';
import path from 'node:path';

import { spaceLocalFile } from '../session/space-layout.mjs';
import { QUALITY_GATES_CONTRACT_VERSION } from './contracts.mjs';

const MAX_PLAN_BYTES = 2 * 1024 * 1024;
const MAX_EVALUATION_BYTES = 6 * 1024 * 1024;

function plansFolder(root) {
  return spaceLocalFile(root, 'quality-gates', 'plans');
}

function evaluationsFolder(root) {
  return spaceLocalFile(root, 'quality-gates', 'evaluations');
}

function safeId(id) {
  if (!/^[a-f0-9-]{36}$/i.test(String(id || ''))) {
    throw Object.assign(new Error('质量计划编号无效'), {
      statusCode: 400,
      code: 'QUALITY_PLAN_ID_INVALID',
    });
  }
  return String(id).toLowerCase();
}

function planFile(root, id) {
  return spaceLocalFile(root, 'quality-gates', 'plans', `${safeId(id)}.json`);
}

function evaluationFile(root, planId) {
  return spaceLocalFile(root, 'quality-gates', 'evaluations', `${safeId(planId)}.json`);
}

function writeAtomic(target, value, maxBytes, code) {
  const text = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw Object.assign(new Error('质量计划记录超过大小上限'), { statusCode: 413, code });
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${text}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, target);
  return value;
}

export function saveQualityPlan(root, plan) {
  return writeAtomic(
    planFile(root, plan.id),
    { ...plan, contractVersion: QUALITY_GATES_CONTRACT_VERSION },
    MAX_PLAN_BYTES,
    'QUALITY_PLAN_TOO_LARGE',
  );
}

export function readQualityPlan(root, id) {
  try {
    const value = JSON.parse(fs.readFileSync(planFile(root, id), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function listQualityPlans(root, options = {}) {
  const dir = plansFolder(root);
  if (!fs.existsSync(dir)) return [];
  const project = String(options.project || '').trim();
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 100));
  const items = [];
  for (const name of fs.readdirSync(dir).filter((item) => item.endsWith('.json'))) {
    try {
      const plan = JSON.parse(
        fs.readFileSync(spaceLocalFile(root, 'quality-gates', 'plans', name), 'utf8'),
      );
      if (!plan || typeof plan !== 'object' || Array.isArray(plan)) continue;
      if (project && plan.target?.project !== project) continue;
      items.push(plan);
    } catch {
      // 单条损坏记录不影响其余质量门禁计划。
    }
  }
  return items
    .sort((left, right) =>
      String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')),
    )
    .slice(0, limit);
}

export function findQualityPlanByIdempotencyKey(root, key) {
  const wanted = String(key || '').trim();
  if (!wanted) return null;
  return (
    listQualityPlans(root, { limit: 500 }).find((plan) => plan.idempotencyKey === wanted) || null
  );
}

export function saveQualityEvaluation(root, evaluation, options = {}) {
  const planId = safeId(evaluation?.planId);
  const existing = readQualityEvaluations(root, planId, { limit: 500 });
  const last = existing.items.at(-1);
  const nextItems =
    last?.digest === evaluation.digest
      ? [...existing.items.slice(0, -1), evaluation]
      : [...existing.items, evaluation];
  const limit = Math.max(1, Math.min(500, Number(options.archiveLimit) || 100));
  return writeAtomic(
    evaluationFile(root, planId),
    {
      contractVersion: QUALITY_GATES_CONTRACT_VERSION,
      planId,
      items: nextItems.slice(-limit),
      updatedAt: new Date().toISOString(),
    },
    MAX_EVALUATION_BYTES,
    'QUALITY_EVALUATION_TOO_LARGE',
  );
}

export function readQualityEvaluations(root, planId, options = {}) {
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 100));
  try {
    const value = JSON.parse(fs.readFileSync(evaluationFile(root, planId), 'utf8'));
    const items = Array.isArray(value?.items) ? value.items : [];
    return { ...value, items: items.slice(-limit) };
  } catch {
    return {
      contractVersion: QUALITY_GATES_CONTRACT_VERSION,
      planId: safeId(planId),
      items: [],
      updatedAt: '',
    };
  }
}

export function listAllQualityEvaluations(root, options = {}) {
  const dir = evaluationsFolder(root);
  if (!fs.existsSync(dir)) return [];
  const planMap = new Map(listQualityPlans(root, { limit: 500 }).map((plan) => [plan.id, plan]));
  const project = String(options.project || '').trim();
  const limit = Math.max(1, Math.min(1000, Number(options.limit) || 200));
  const items = [];
  for (const name of fs.readdirSync(dir).filter((item) => item.endsWith('.json'))) {
    const planId = name.slice(0, -5);
    const plan = planMap.get(planId);
    if (project && plan?.target?.project !== project) continue;
    try {
      const value = JSON.parse(
        fs.readFileSync(spaceLocalFile(root, 'quality-gates', 'evaluations', name), 'utf8'),
      );
      for (const item of Array.isArray(value?.items) ? value.items : []) {
        if (!project || item.target?.project === project) items.push(item);
      }
    } catch {
      // 跳过损坏的评估历史文件。
    }
  }
  return items
    .sort((left, right) =>
      String(left.evaluatedAt || '').localeCompare(String(right.evaluatedAt || '')),
    )
    .slice(-limit);
}
