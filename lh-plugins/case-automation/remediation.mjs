import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { uiautoCachePaths, uiautoStorePaths } from '../lh-uiauto.mjs';
import { diffText } from '../uiauto-explorer/diff.mjs';
import { emitFiles } from '../uiauto-explorer/emit-files.mjs';
import { normalizeIr } from '../uiauto-explorer/ir.mjs';
import {
  normalizeLocatorAlternatives,
  normalizeLocatorSemantic,
  normalizeLocatorSpec,
} from '../uiauto-explorer/locator-metadata.mjs';
import { mergeAutomationSpecBlock } from '../uiauto-explorer/merge.mjs';
import {
  detectEmitLayout,
  findGeneratedSessionByAutomationCaseId,
  readGeneratedSession,
  removeGeneratedSession,
  saveGeneratedSession,
} from '../uiauto-explorer/sessions.mjs';
import { readAutomationLinks } from './store.mjs';
import { getAutomationStability, loadAutomationExecutionRecords } from './stability.mjs';
import { mutateStabilityState, readStabilityState } from './stability-store.mjs';

export const REMEDIATION_CONTRACT_VERSION = 1;

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function fail(message, statusCode = 400, code = '', extra = {}) {
  throw Object.assign(new Error(message), { statusCode, code, ...extra });
}

function sha256(text) {
  return crypto
    .createHash('sha256')
    .update(String(text ?? ''))
    .digest('hex');
}

function repairDir(root) {
  return path.join(path.resolve(root), '.lantern', 'local', 'case-automation', 'repairs');
}

function repairPayloadPath(root, id) {
  if (!/^repair_[A-Za-z0-9-]{8,80}$/.test(String(id || ''))) {
    fail('修复候选 ID 不合法');
  }
  return path.join(repairDir(root), `${id}.json`);
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function writeTextAtomic(file, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, content, { mode });
  fs.renameSync(temp, file);
}

function readRepairPayload(root, id) {
  try {
    return JSON.parse(fs.readFileSync(repairPayloadPath(root, id), 'utf8'));
  } catch {
    return null;
  }
}

function writeRepairPayload(root, id, payload) {
  writeJsonAtomic(repairPayloadPath(root, id), payload);
}

function normalizeRelPath(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/\/+/g, '/')
    .trim();
}

function projectRecord(root, projectId) {
  try {
    const file = uiautoStorePaths(root).projectsFile;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return (raw.projects || []).find((item) => item?.id === projectId) || null;
  } catch {
    return null;
  }
}

function relativeModule(fromDir, targetWithoutExt) {
  const relative = path.posix.relative(
    normalizeRelPath(fromDir),
    normalizeRelPath(targetWithoutExt),
  );
  return relative.startsWith('.') ? relative : `./${relative}`;
}

function currentGeneratedSession(root, automationCaseId) {
  return findGeneratedSessionByAutomationCaseId(uiautoCachePaths(root).dir, automationCaseId);
}

function sessionSummary(session) {
  if (!session) return null;
  return {
    id: session.id,
    projectId: session.projectId,
    title: session.title,
    status: session.status,
    target: session.target || 'ts',
    baseURL: session.baseURL || '',
    planStepCount: Array.isArray(session.plan) ? session.plan.length : 0,
    irStepCount: Array.isArray(session.ir?.steps) ? session.ir.steps.length : 0,
    savedPath: session.savedPath || '',
    iterationFile: session.iterationFile || '',
  };
}

function reexploreEvidence(root, row, raw = {}) {
  const history = Array.isArray(row.history) ? row.history : [];
  const latestFailure =
    history.find((item) => item.outcome === 'failed') ||
    history.find((item) => item.failureCategory) ||
    null;
  const focus = [
    ...new Set(
      [
        ...(Array.isArray(raw.focusStepIds) ? raw.focusStepIds : []),
        ...(row.selfHealSuggestions || []).map((item) => item.stepId),
      ]
        .map((item) => clean(item, 80))
        .filter(Boolean),
    ),
  ].slice(0, 20);
  return {
    automationCaseId: row.automationCaseId,
    title: row.title,
    classification: row.classification,
    metrics: row.metrics,
    isolation: row.isolation || null,
    latestFailure,
    selfHealSuggestions: (row.selfHealSuggestions || []).filter(
      (item) => !focus.length || focus.includes(item.stepId),
    ),
    focusStepIds: focus,
    generatedAt: new Date().toISOString(),
  };
}

function reexploreView(root, request) {
  const session = readGeneratedSession(uiautoCachePaths(root).dir, request.sessionId);
  const sessionStatus = String(session?.status || '');
  const effectiveStatus =
    sessionStatus === 'written'
      ? 'completed'
      : sessionStatus === 'failed'
        ? 'failed'
        : sessionStatus === 'exploring'
          ? 'in_progress'
          : request.status || 'ready';
  return {
    ...request,
    effectiveStatus,
    session: sessionSummary(session),
    nextTools: session
      ? [
          'lantern_uiauto_agent_open',
          'lantern_uiauto_agent_snapshot',
          'lantern_uiauto_agent_probe',
          'lantern_uiauto_agent_save',
          'lantern_uiauto_agent_emit',
          'lantern_uiauto_agent_verify',
          'lantern_uiauto_agent_write',
        ]
      : [],
  };
}

export function createReexploreRequest(root, raw = {}) {
  const automationCaseId = clean(raw.automationCaseId, 200);
  if (!automationCaseId) fail('缺少 automationCaseId');
  const link = readAutomationLinks(root).items.find(
    (item) => item.automationCaseId === automationCaseId,
  );
  if (!link) fail('自动化用例关联不存在，无法重新探索', 404);
  const stable = getAutomationStability(root, automationCaseId);
  const row = stable.case;
  if (!row.history.some((item) => item.outcome === 'failed') && !row.isolated) {
    fail('只有存在失败或隔离记录的用例才需要重新探索', 409);
  }
  const stateBefore = readStabilityState(root);
  if (Number(raw.expectedRevision) !== stateBefore.revision) {
    fail('稳定性治理数据已变化，请读取最新 revision 后重试', 409, 'STABILITY_REVISION_CONFLICT', {
      currentRevision: stateBefore.revision,
    });
  }
  const reason = clean(raw.reason, 500) || '根据最近失败或隔离证据重新探索定位与步骤';
  const requestId = `reexplore_${crypto.randomUUID()}`;
  const sessionBase = uiautoCachePaths(root).dir;
  const existing = currentGeneratedSession(root, automationCaseId);
  const project = projectRecord(root, link.projectId);
  const baseURL = clean(project?.baseURL || existing?.baseURL, 500);
  const request = {
    version: REMEDIATION_CONTRACT_VERSION,
    id: requestId,
    automationCaseId,
    title: row.title,
    reason,
    status: 'ready',
    createdAt: new Date().toISOString(),
    createdBy: clean(raw.actor, 120) || 'user',
    projectId: link.projectId,
    baseURL,
    sessionId: '',
    evidence: reexploreEvidence(root, row, raw),
  };
  let session;
  try {
    session = existing
      ? saveGeneratedSession(sessionBase, {
          id: existing.id,
          status: 'draft',
          reexplore: {
            ...request,
            sessionId: existing.id,
          },
        })
      : saveGeneratedSession(sessionBase, {
          projectId: link.projectId,
          title: row.title,
          target: 'ts',
          baseURL,
          storageState: clean(project?.storageState, 300),
          source: reason,
          plan: [],
          ir: null,
          automationCaseId,
          keepAlive: true,
          status: 'draft',
          reexplore: {
            ...request,
            sessionId: '',
          },
        });
    request.sessionId = session.id;
    session = saveGeneratedSession(sessionBase, {
      id: session.id,
      reexplore: request,
    });
    const next = mutateStabilityState(root, raw.expectedRevision, (draft) => {
      draft.reexplores = [...(draft.reexplores || []), request].slice(-200);
      return draft;
    });
    return {
      revision: next.revision,
      request: reexploreView(root, request),
      session: sessionSummary(session),
    };
  } catch (error) {
    if (existing) {
      saveGeneratedSession(sessionBase, {
        id: existing.id,
        status: existing.status,
        reexplore: existing.reexplore ?? null,
      });
    } else if (session?.id) {
      removeGeneratedSession(sessionBase, session.id);
    }
    throw error;
  }
}

export function listReexploreRequests(root, raw = {}) {
  const state = readStabilityState(root);
  const automationCaseId = clean(raw.automationCaseId, 200);
  const status = clean(raw.status, 40);
  const items = (state.reexplores || [])
    .filter((item) => !automationCaseId || item.automationCaseId === automationCaseId)
    .map((item) => reexploreView(root, item))
    .filter((item) => !status || item.effectiveStatus === status)
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  const limit = Math.max(1, Math.min(100, Number(raw.limit) || 20));
  const offset = Math.max(0, Number(raw.offset) || 0);
  const page = items.slice(offset, offset + limit);
  return {
    revision: state.revision,
    requests: page,
    total: items.length,
    limit,
    offset,
    nextOffset: offset + page.length < items.length ? offset + page.length : null,
  };
}

export function getReexploreRequest(root, id) {
  const state = readStabilityState(root);
  const request = (state.reexplores || []).find((item) => item.id === clean(id, 120));
  if (!request) fail('重新探索请求不存在', 404, 'REEXPLORE_NOT_FOUND');
  return {
    revision: state.revision,
    request: reexploreView(root, request),
  };
}

function patchPlanWithStep(plan, stepId, nextStep) {
  return (Array.isArray(plan) ? plan : []).map((item) => {
    if (!item || item.id !== stepId) return item;
    const next = {
      ...item,
      locator: nextStep.locator,
    };
    for (const key of ['locatorAlternatives', 'locatorSemantic', 'selfHeal']) {
      if (nextStep[key] === undefined) delete next[key];
      else next[key] = nextStep[key];
    }
    return next;
  });
}

function irStepIndex(ir, stepId) {
  const wanted = clean(stepId, 80);
  if (!wanted) return -1;
  const byPlan = ir.steps.findIndex((step) => step.planStepId === wanted);
  if (byPlan >= 0) return byPlan;
  const fallback = /^step-(\d+)$/.exec(wanted);
  if (fallback) {
    const index = Number(fallback[1]) - 1;
    if (index >= 0 && index < ir.steps.length) return index;
  }
  return ir.steps.findIndex((step) => step.id === wanted);
}

function recordSelfHealMatches(records, ir, raw = {}) {
  const stepFilter = clean(raw.stepId || raw.planStepId, 80);
  const batchFilter = clean(raw.batchId, 120);
  const runFilter = clean(raw.runId, 120);
  for (let recordIndex = records.length - 1; recordIndex >= 0; recordIndex -= 1) {
    const record = records[recordIndex];
    if (batchFilter && record.batchId !== batchFilter) continue;
    if (runFilter && record.runId !== runFilter) continue;
    const events = Array.isArray(record.selfHealEvents) ? record.selfHealEvents : [];
    for (let eventIndex = events.length - 1; eventIndex >= 0; eventIndex -= 1) {
      const event = events[eventIndex];
      if (stepFilter && clean(event.stepId, 80) !== stepFilter) continue;
      const stepIndex = irStepIndex(ir, event.stepId);
      if (stepIndex < 0) continue;
      const currentPrimary = normalizeLocatorSpec(ir.steps[stepIndex].locator);
      const eventPrimary = normalizeLocatorSpec(event.primary);
      const selected = normalizeLocatorSpec(event.selected);
      const alternatives = normalizeLocatorAlternatives(ir.steps[stepIndex].locatorAlternatives);
      const alternative = alternatives.find(
        (item) => JSON.stringify(item.locator) === JSON.stringify(selected),
      );
      if (
        !currentPrimary ||
        !eventPrimary ||
        !selected ||
        !alternative ||
        JSON.stringify(currentPrimary) !== JSON.stringify(eventPrimary) ||
        JSON.stringify(currentPrimary) === JSON.stringify(selected)
      ) {
        continue;
      }
      return { record, event, stepIndex, selected, alternative };
    }
  }
  return null;
}

function emitOptions(project, session, specPath) {
  const layout = detectEmitLayout(project.dir);
  const testDir = normalizeRelPath(layout.testDir || 'tests');
  const specDir = path.posix.dirname(specPath);
  const helpersDir = layout.rootPages ? 'helpers' : `${testDir}/helpers`;
  const fixtureModule = normalizeRelPath(layout.fixturesDir) + '/test';
  const fixtureAbs = path.join(project.dir, `${fixtureModule}.ts`);
  const testImport = fs.existsSync(fixtureAbs)
    ? relativeModule(specDir, fixtureModule)
    : '@playwright/test';
  return {
    options: {
      testDir,
      specDir,
      pagesDir: layout.pagesDir,
      fixturesDir: layout.fixturesDir,
      helpersDir,
      fixture: false,
      hasBaseURL: Boolean(project.baseURL || session.baseURL),
      testImport,
    },
    layout,
  };
}

function repairPatchView(patch) {
  return {
    path: patch.path,
    kind: patch.kind,
    beforeExists: patch.beforeExists !== false,
    beforeHash: patch.beforeHash,
    afterHash: patch.afterHash,
    diff: diffText(patch.beforeContent, patch.afterContent, {
      context: 3,
      maxLines: 800,
    }),
  };
}

function repairCandidateView(entry, payload = null) {
  return {
    ...entry,
    contractVersion: REMEDIATION_CONTRACT_VERSION,
    ...(payload
      ? {
          files: payload.files.map(repairPatchView),
          session: payload.sessionSummary || null,
        }
      : {
          files: (entry.filePaths || []).map((item) =>
            typeof item === 'string' ? { path: item } : item,
          ),
        }),
    nextAction:
      entry.status === 'applied'
        ? '脚本已应用；请重新运行并在复核任务中确认结果'
        : entry.status === 'rejected'
          ? '候选已拒绝，原脚本未修改'
          : '核对 diff、来源哈希和证据后，显式确认再应用',
  };
}

export function listRepairCandidates(root, raw = {}) {
  const state = readStabilityState(root);
  const automationCaseId = clean(raw.automationCaseId, 200);
  const status = clean(raw.status, 40);
  const repairs = (state.repairs || [])
    .filter((item) => !automationCaseId || item.automationCaseId === automationCaseId)
    .filter((item) => !status || item.status === status)
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
    .map((entry) => repairCandidateView(entry));
  const limit = Math.max(1, Math.min(100, Number(raw.limit) || 20));
  const offset = Math.max(0, Number(raw.offset) || 0);
  const items = repairs.slice(offset, offset + limit);
  return {
    revision: state.revision,
    repairs: items,
    total: repairs.length,
    limit,
    offset,
    nextOffset: offset + items.length < repairs.length ? offset + items.length : null,
  };
}

export function getRepairCandidate(root, id) {
  const state = readStabilityState(root);
  const entry = (state.repairs || []).find((item) => item.id === clean(id, 120));
  if (!entry) fail('修复候选不存在', 404, 'REPAIR_NOT_FOUND');
  const payload = readRepairPayload(root, entry.id);
  return {
    revision: state.revision,
    repair: repairCandidateView(entry, payload),
  };
}

function targetFileAbs(projectDir, relPath) {
  const root = `${path.resolve(projectDir)}${path.sep}`;
  const rel = normalizeRelPath(relPath);
  const abs = path.resolve(projectDir, rel);
  if (!rel || rel.includes('..') || !abs.startsWith(root)) {
    fail(`修复目标路径越界：${relPath}`, 400);
  }
  return abs;
}

export function createRepairCandidate(root, raw = {}) {
  const automationCaseId = clean(raw.automationCaseId, 200);
  if (!automationCaseId) fail('缺少 automationCaseId');
  const link = readAutomationLinks(root).items.find(
    (item) => item.automationCaseId === automationCaseId,
  );
  if (!link) fail('自动化用例关联不存在', 404);
  const session = currentGeneratedSession(root, automationCaseId);
  if (!session?.ir?.steps?.length) {
    fail('当前没有可修复的生成会话和步骤 IR，请先重新探索', 409, 'REEXPLORE_REQUIRED', {
      nextAction: 'reexplore',
    });
  }
  const project = projectRecord(root, session.projectId || link.projectId);
  if (!project?.dir || !fs.existsSync(project.dir)) {
    fail('自动化项目目录不存在，无法生成可应用修复', 409);
  }
  const ir = normalizeIr(session.ir, {
    title: session.title,
    baseURL: session.baseURL,
    storageState: session.storageState,
    roleStorageStates: session.roleStorageStates,
    source: session.source,
    target: session.target,
    automationCaseId,
  });
  const records = loadAutomationExecutionRecords(root)
    .filter((item) => item.automationCaseId === automationCaseId)
    .sort((left, right) => String(left.finishedAt).localeCompare(String(right.finishedAt)));
  const match = recordSelfHealMatches(records, ir, raw);
  if (!match) {
    fail(
      '没有可确定性应用的定位器修复证据；请从失败或隔离记录重新探索',
      409,
      'REEXPLORE_REQUIRED',
      { nextAction: 'reexplore' },
    );
  }
  const originalStep = ir.steps[match.stepIndex];
  const remaining = normalizeLocatorAlternatives(originalStep.locatorAlternatives).filter(
    (item) => JSON.stringify(item.locator) !== JSON.stringify(match.selected),
  );
  const semantic = normalizeLocatorSemantic(originalStep.locatorSemantic);
  const nextStep = {
    ...originalStep,
    locator: match.selected,
  };
  delete nextStep.locatorAlternatives;
  delete nextStep.locatorSemantic;
  delete nextStep.selfHeal;
  if (remaining.length) {
    nextStep.locatorAlternatives = remaining;
    if (semantic) nextStep.locatorSemantic = semantic;
    nextStep.selfHeal = { enabled: originalStep.selfHeal?.enabled !== false };
  }
  const nextSteps = ir.steps.map((step, index) => (index === match.stepIndex ? nextStep : step));
  const irAfter = normalizeIr(
    { ...ir, steps: nextSteps },
    {
      title: session.title,
      baseURL: session.baseURL,
      storageState: session.storageState,
      roleStorageStates: session.roleStorageStates,
      source: session.source,
      target: session.target,
      automationCaseId,
    },
  );
  const specPath = normalizeRelPath(
    session.iterationFile ||
      session.savedPath ||
      `${detectEmitLayout(project.dir).testDir}/${
        clean(session.title, 80).replace(/[^a-zA-Z0-9]+/g, '-') || 'iteration'
      }.spec.ts`,
  );
  const { options } = emitOptions(project, session, specPath);
  const beforeEmit = emitFiles(ir, 'ts', options);
  const afterEmit = emitFiles(irAfter, 'ts', options);
  const afterSpec = afterEmit.files.find((file) => file.role === 'spec');
  if (!afterSpec) fail('修复脚本生成失败', 500);
  const specAbs = targetFileAbs(project.dir, specPath);
  const existingSpec = fs.existsSync(specAbs) ? fs.readFileSync(specAbs, 'utf8') : '';
  const mergedSpec = mergeAutomationSpecBlock(existingSpec, afterSpec.content, 'ts');
  if (!mergedSpec) {
    fail('无法安全合并修复后的测试块，请重新探索后写入', 409, 'REEXPLORE_REQUIRED');
  }
  const files = [];
  if (mergedSpec.content !== existingSpec) {
    files.push({
      path: specPath,
      kind: 'update',
      beforeExists: fs.existsSync(specAbs),
      beforeContent: existingSpec,
      afterContent: mergedSpec.content,
      beforeHash: sha256(existingSpec),
      afterHash: sha256(mergedSpec.content),
    });
  }
  const beforePages = new Map(
    beforeEmit.files
      .filter((file) => file.role === 'page')
      .map((file) => [normalizeRelPath(file.path), file.content]),
  );
  for (const file of afterEmit.files.filter((item) => item.role === 'page')) {
    const rel = normalizeRelPath(file.path);
    const beforeContent = beforePages.get(rel) || '';
    if (beforeContent === file.content) continue;
    const abs = targetFileAbs(project.dir, rel);
    if (!fs.existsSync(abs)) {
      fail(`页面对象 ${rel} 尚未写入项目，请重新探索后写入`, 409, 'REEXPLORE_REQUIRED');
    }
    const current = fs.readFileSync(abs, 'utf8');
    if (current !== beforeContent) {
      fail(`页面对象 ${rel} 已在生成后被修改，不能用确定性候选覆盖`, 409, 'REPAIR_SOURCE_CHANGED');
    }
    files.push({
      path: rel,
      kind: 'update',
      beforeExists: true,
      beforeContent: current,
      afterContent: file.content,
      beforeHash: sha256(current),
      afterHash: sha256(file.content),
    });
  }
  for (const helper of afterEmit.files.filter((item) => item.role === 'helper')) {
    const rel = normalizeRelPath(helper.path);
    const beforeContent =
      beforeEmit.files.find((file) => normalizeRelPath(file.path) === rel)?.content || '';
    if (beforeContent === helper.content) continue;
    const abs = targetFileAbs(project.dir, rel);
    const existed = fs.existsSync(abs);
    const current = existed ? fs.readFileSync(abs, 'utf8') : '';
    if (existed && current !== beforeContent) {
      fail(`定位器 helper ${rel} 已在生成后被修改，不能自动覆盖`, 409, 'REPAIR_SOURCE_CHANGED');
    }
    files.push({
      path: rel,
      kind: existed ? 'update' : 'create',
      beforeExists: existed,
      beforeContent: current,
      afterContent: helper.content,
      beforeHash: sha256(current),
      afterHash: sha256(helper.content),
    });
  }
  if (!files.length) {
    fail('当前项目中已没有可应用的脚本差异，请重新探索', 409, 'REEXPLORE_REQUIRED');
  }
  const planStepId =
    clean(originalStep.planStepId || originalStep.id, 80) ||
    eventStepId(ir, match.stepIndex, match.event);
  const planAfter = patchPlanWithStep(session.plan || [], planStepId, nextStep);
  const nextPlan = planAfter;
  const irBeforeHash = sha256(JSON.stringify(ir));
  const planBeforeHash = sha256(JSON.stringify(Array.isArray(session.plan) ? session.plan : []));
  const id = `repair_${crypto.randomUUID()}`;
  const createdAt = new Date().toISOString();
  const reason =
    clean(raw.reason, 500) ||
    `运行 ${match.record.runId || match.record.batchId} 发生第 ${match.event.candidateIndex + 1} 个候选回退，将首选切换为已验证备选`;
  const payload = {
    version: REMEDIATION_CONTRACT_VERSION,
    id,
    projectId: project.id || session.projectId || link.projectId,
    sessionId: session.id,
    sessionSummary: sessionSummary(session),
    sessionIrHashBefore: irBeforeHash,
    sessionPlanHashBefore: planBeforeHash,
    sessionIrBefore: ir,
    sessionPlanBefore: Array.isArray(session.plan) ? session.plan : [],
    irAfter,
    planAfter: nextPlan,
    files,
  };
  const summary = `将步骤 ${
    match.event.stepId || match.stepIndex + 1
  } 的首选定位器切换为 ${match.alternative.source || '已验证备选'}，共修改 ${files.length} 个文件`;
  const entry = {
    id,
    automationCaseId,
    title: session.title || link.title || automationCaseId,
    status: 'draft',
    reason,
    summary,
    createdAt,
    updatedAt: createdAt,
    createdBy: clean(raw.actor, 120) || 'user',
    changedSteps: [
      {
        index: match.stepIndex,
        stepId: match.event.stepId || `step-${match.stepIndex + 1}`,
        action: match.event.action || originalStep.action,
        before: originalStep.locator,
        after: match.selected,
        source: match.alternative.source,
        stability: match.alternative.stability,
      },
    ],
    source: {
      batchId: match.record.batchId,
      runId: match.record.runId,
      finishedAt: match.record.finishedAt,
      failureCategory: match.record.failureCategory,
      error: match.record.error,
    },
    filePaths: files.map((file) => ({
      path: file.path,
      kind: file.kind,
      beforeHash: file.beforeHash,
      afterHash: file.afterHash,
    })),
    evidence: {
      batchId: match.record.batchId,
      runId: match.record.runId,
      runKind: match.record.runKind,
      outcome: match.record.outcome,
      finishedAt: match.record.finishedAt,
      failureCategory: match.record.failureCategory,
      error: match.record.error,
      durationMs: match.record.durationMs,
      selfHealEvent: match.event,
      locator: match.record.locator,
    },
  };
  writeRepairPayload(root, id, payload);
  let next;
  try {
    next = mutateStabilityState(root, raw.expectedRevision, (draft) => {
      draft.repairs = [...(draft.repairs || []), entry].slice(-200);
      return draft;
    });
  } catch (error) {
    fs.rmSync(repairPayloadPath(root, id), { force: true });
    throw error;
  }
  return {
    revision: next.revision,
    repair: repairCandidateView(entry, payload),
  };
}

function eventStepId(ir, index, event) {
  return clean(event.stepId, 80) || clean(ir.steps[index]?.planStepId, 80) || `step-${index + 1}`;
}

export function rejectRepairCandidate(root, id, raw = {}) {
  const reason = clean(raw.reason, 1000);
  if (!reason) fail('拒绝修复候选必须填写原因');
  let entry;
  const next = mutateStabilityState(root, raw.expectedRevision, (draft) => {
    entry = (draft.repairs || []).find((item) => item.id === clean(id, 120));
    if (!entry) fail('修复候选不存在', 404, 'REPAIR_NOT_FOUND');
    if (entry.status !== 'draft') fail('只有待确认候选可以拒绝', 409, 'REPAIR_NOT_DRAFT');
    entry.status = 'rejected';
    entry.rejectedAt = new Date().toISOString();
    entry.rejectedBy = clean(raw.actor, 120) || 'user';
    entry.rejectReason = reason;
    entry.updatedAt = entry.rejectedAt;
    return draft;
  });
  const payload = readRepairPayload(root, entry.id);
  return {
    revision: next.revision,
    repair: repairCandidateView(entry, payload),
  };
}

export function applyRepairCandidate(root, id, raw = {}) {
  if (raw.confirm !== true) {
    fail('应用脚本修复必须显式传入 confirm=true', 400, 'CONFIRM_REQUIRED');
  }
  const state = readStabilityState(root);
  if (Number(raw.expectedRevision) !== state.revision) {
    fail('稳定性治理数据已变化，请读取最新 revision 后重试', 409, 'STABILITY_REVISION_CONFLICT', {
      currentRevision: state.revision,
    });
  }
  const entry = (state.repairs || []).find((item) => item.id === clean(id, 120));
  if (!entry) fail('修复候选不存在', 404, 'REPAIR_NOT_FOUND');
  if (entry.status !== 'draft') fail('只有待确认候选可以应用', 409, 'REPAIR_NOT_DRAFT');
  const payload = readRepairPayload(root, entry.id);
  if (!payload?.files?.length) fail('修复候选内容已不存在，请重新生成', 409, 'REPAIR_STALE');
  const project = projectRecord(root, payload.projectId);
  if (!project?.dir || !fs.existsSync(project.dir)) {
    fail('自动化项目目录不存在，无法应用修复', 409, 'REPAIR_STALE');
  }
  const sessionBase = uiautoCachePaths(root).dir;
  const session = readGeneratedSession(sessionBase, payload.sessionId);
  if (!session) fail('生成会话不存在，请重新探索后再修复', 409, 'REEXPLORE_REQUIRED');
  const normalizedCurrent = normalizeIr(session.ir || {}, {
    title: session.title,
    baseURL: session.baseURL,
    storageState: session.storageState,
    roleStorageStates: session.roleStorageStates,
    source: session.source,
    target: session.target,
    automationCaseId: entry.automationCaseId,
  });
  if (sha256(JSON.stringify(normalizedCurrent)) !== payload.sessionIrHashBefore) {
    fail('生成会话步骤已变化，修复候选已过期，请重新预览', 409, 'REPAIR_SOURCE_CHANGED');
  }
  const currentPlan = Array.isArray(session.plan) ? session.plan : [];
  if (sha256(JSON.stringify(currentPlan)) !== payload.sessionPlanHashBefore) {
    fail('生成会话计划已变化，修复候选已过期，请重新预览', 409, 'REPAIR_SOURCE_CHANGED');
  }
  const prepared = payload.files.map((file) => {
    const abs = targetFileAbs(project.dir, file.path);
    const existed = fs.existsSync(abs);
    const current = existed ? fs.readFileSync(abs, 'utf8') : '';
    if (file.beforeExists) {
      if (!existed || current !== file.beforeContent) {
        fail(`脚本 ${file.path} 已变化，修复候选过期`, 409, 'REPAIR_SOURCE_CHANGED');
      }
    } else if (existed) {
      fail(`目标文件 ${file.path} 已出现，修复候选过期`, 409, 'REPAIR_SOURCE_CHANGED');
    }
    return { ...file, abs, existed, current, mode: existed ? fs.statSync(abs).mode : 0o644 };
  });
  const written = [];
  try {
    for (const file of prepared) {
      writeTextAtomic(file.abs, file.afterContent, file.mode);
      written.push(file);
    }
    saveGeneratedSession(sessionBase, {
      id: session.id,
      ir: payload.irAfter,
      plan: payload.planAfter,
    });
    let applied;
    const next = mutateStabilityState(root, raw.expectedRevision, (draft) => {
      applied = (draft.repairs || []).find((item) => item.id === entry.id);
      if (!applied || applied.status !== 'draft') {
        fail('修复候选状态已变化，请重新读取', 409, 'REPAIR_SOURCE_CHANGED');
      }
      applied.status = 'applied';
      applied.appliedAt = new Date().toISOString();
      applied.appliedBy = clean(raw.actor, 120) || 'user';
      applied.updatedAt = applied.appliedAt;
      return draft;
    });
    return {
      revision: next.revision,
      repair: repairCandidateView(applied, payload),
      session: sessionSummary(
        saveGeneratedSession(sessionBase, {
          id: session.id,
          ir: payload.irAfter,
          plan: payload.planAfter,
        }),
      ),
      appliedFiles: prepared.map((file) => file.path),
    };
  } catch (error) {
    for (const file of written.reverse()) {
      try {
        if (file.existed) writeTextAtomic(file.abs, file.current, file.mode);
        else fs.rmSync(file.abs, { force: true });
      } catch {
        // 保留原始错误，下一次哈希检查会暴露未回滚文件。
      }
    }
    try {
      saveGeneratedSession(sessionBase, {
        id: session.id,
        ir: payload.sessionIrBefore,
        plan: payload.sessionPlanBefore,
      });
    } catch {
      // 会话回滚失败不覆盖主要错误。
    }
    throw error;
  }
}
