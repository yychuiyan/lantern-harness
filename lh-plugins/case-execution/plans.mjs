import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { startQueuedRun, getRun, stopRun, confirmRun } from './service.mjs';
import { loadCaseDocument, applyCaseExecutionResult } from './files.mjs';
import { caseContentFingerprint, recordManualVerification } from './assets.mjs';
import { isPluginOnInSpace } from '../plugin-prompts.mjs';
import {
  startQueuedAutomationProjectRun,
  stopAutomationProjectRun,
  readAutomationProjectRun,
} from '../lh-uiauto.mjs';
import { enqueueQueueTask, getQueueTask, requestQueueCancel } from '../../builtin/queue/client.mjs';
import { guardCredentialExecution } from '../credential-governance/service.mjs';

const folder = (root) => path.join(root, '.lantern', 'local', 'case-execution', 'plans');
const fail = (message, statusCode = 400) => {
  throw Object.assign(new Error(message), { statusCode });
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const terminalQueueStates = new Set(['succeeded', 'failed', 'blocked', 'cancelled']);
const queueCancelled = (message) =>
  Object.assign(new Error(message), { code: 'QUEUE_CANCELLED', statusCode: 409 });
function file(root, id) {
  if (!/^[a-z0-9-]{36}$/.test(id || '')) fail('计划编号无效');
  return path.join(folder(root), id + '.json');
}
function save(root, plan) {
  fs.mkdirSync(folder(root), { recursive: true });
  plan.updatedAt = new Date().toISOString();
  fs.writeFileSync(file(root, plan.id) + '.tmp', JSON.stringify(plan, null, 2), { mode: 0o600 });
  fs.renameSync(file(root, plan.id) + '.tmp', file(root, plan.id));
}
function view(plan) {
  return { ...plan, storageStatePath: plan.storageStatePath ? '[local]' : '' };
}
function readStored(root, id) {
  let plan;
  try {
    plan = JSON.parse(fs.readFileSync(file(root, id), 'utf8'));
  } catch {
    fail('执行计划不存在', 404);
  }
  return plan;
}
function read(root, id) {
  const plan = readStored(root, id);
  const task = plan.queueTaskId ? getQueueTask(root, plan.queueTaskId) : null;
  if (
    plan.status === 'running' &&
    (!plan.queueTaskId || !task || terminalQueueStates.has(task.state))
  ) {
    plan.status = 'interrupted';
    plan.error = plan.queueTaskId
      ? '队列任务已结束但计划尚未收尾；可显式继续未完成项，已完成证据保留'
      : '旧版本进程内执行在服务重启时中断；可显式继续未完成项，已完成证据保留';
    plan.items.forEach((item) => {
      if (item.status === 'running') item.status = 'interrupted';
    });
    save(root, plan);
  }
  return plan;
}
export function listExecutionPlans(root, casePath = '') {
  if (!fs.existsSync(folder(root))) return [];
  return fs
    .readdirSync(folder(root))
    .filter((name) => name.endsWith('.json'))
    .map((name) => read(root, name.slice(0, -5)))
    .filter((plan) => !casePath || plan.casePath === casePath)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map(view);
}
export function getExecutionPlan(root, id) {
  return view(read(root, id));
}
function findPlanByIdempotencyKey(root, key) {
  if (!key || !fs.existsSync(folder(root))) return null;
  for (const name of fs.readdirSync(folder(root))) {
    if (!name.endsWith('.json')) continue;
    try {
      const plan = JSON.parse(fs.readFileSync(path.join(folder(root), name), 'utf8'));
      if (plan?.idempotencyKey === key) return plan;
    } catch {
      // 损坏的计划文件不参与幂等匹配
    }
  }
  return null;
}
export async function createExecutionPlan(root, raw) {
  const idempotencyKey = String(raw.idempotencyKey || '')
    .trim()
    .slice(0, 120);
  if (idempotencyKey) {
    const existing = findPlanByIdempotencyKey(root, idempotencyKey);
    if (existing) return view(existing);
  }
  if (!String(raw.environment?.name || '').trim() || !String(raw.environment?.build || '').trim())
    fail('环境名称与被测构建版本不能为空');
  const document = await loadCaseDocument(root, raw.casePath);
  if (raw.expectedFileHash !== document.fileHash) fail('用例文件已变化，请重新选择计划范围', 409);
  if (document.provenance?.stale) fail('需求基线已变化，请先更新用例', 409);
  const selected = new Set(Array.isArray(raw.caseIds) ? raw.caseIds : []);
  const cases = document.cases.filter((item) => selected.has(item.id));
  if (!cases.length || cases.length !== selected.size) fail('请选择有效的用例范围');
  const engine = raw.engine === 'automation' ? 'automation' : 'browser';
  if (engine === 'browser' && !document.executable) fail(document.executionIssue, 422);
  if (engine === 'browser') {
    const url = new URL(raw.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      fail('目标地址必须为 HTTP / HTTPS');
  }
  if (engine === 'automation' && !String(raw.file || '').trim())
    fail('请选择指定测试文件，避免误运行整个项目');
  if (engine === 'automation' && !raw.projectId) fail('请选择已挂载的自动化项目');
  const plan = {
    version: 1,
    id: crypto.randomUUID(),
    idempotencyKey,
    casePath: document.path,
    fileHash: document.fileHash,
    provenance: document.provenance,
    engine,
    url: String(raw.url || ''),
    storageStatePath: String(raw.storageStatePath || ''),
    allowedOrigins: raw.allowedOrigins || [],
    environment: {
      name: String(raw.environment?.name || '').slice(0, 100),
      role: String(raw.environment?.role || '').slice(0, 100),
      build: String(raw.environment?.build || '').slice(0, 200),
      dataNote: String(raw.environment?.dataNote || '').slice(0, 2000),
    },
    projectId: String(raw.projectId || ''),
    taskId: String(raw.taskId || 'full'),
    setupTaskId: String(raw.setupTaskId || ''),
    cleanupTaskId: String(raw.cleanupTaskId || ''),
    file: String(raw.file || ''),
    items: cases.map((item) => ({
      caseId: item.id,
      title: item.title,
      fingerprint: caseContentFingerprint(item),
      status: 'pending',
      runId: '',
      error: '',
      attempt: 0,
    })),
    status: 'draft',
    error: '',
    queueTaskId: '',
    executionVersion: 0,
    stopAction: '',
    createdAt: new Date().toISOString(),
  };
  save(root, plan);
  return view(plan);
}
function resourceKey(prefix, value) {
  const text = String(value || '')
    .trim()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, 160);
  return text ? `${prefix}:${text}` : '';
}
function planResources(plan) {
  return [
    ...new Set(
      [
        resourceKey('plan', plan.id),
        resourceKey('environment', plan.environment?.name),
        resourceKey('account', plan.environment?.role),
        plan.engine === 'automation' ? resourceKey('project', plan.projectId) : '',
      ].filter(Boolean),
    ),
  ];
}
function planRequirements(plan) {
  return plan.engine === 'automation' && plan.projectId
    ? { projects: [plan.projectId] }
    : { browsers: ['chromium'] };
}
function stopRequested(root, plan) {
  const current = readStored(root, plan.id);
  if (Number(current.executionVersion) !== Number(plan.executionVersion)) return 'superseded';
  return current.stopAction || '';
}
function saveProgress(root, plan) {
  const current = readStored(root, plan.id);
  if (Number(current.executionVersion) !== Number(plan.executionVersion)) return false;
  plan.executionVersion = current.executionVersion;
  plan.queueTaskId = current.queueTaskId;
  plan.stopAction = current.stopAction;
  if (['paused', 'stopped', 'interrupted', 'blocked'].includes(current.status)) {
    plan.status = current.status;
  }
  for (const item of plan.items) {
    const stored = current.items.find((entry) => entry.caseId === item.caseId);
    if (stored?.status === 'interrupted' && item.status === 'running') {
      item.status = 'interrupted';
      item.error = stored.error || item.error;
    }
  }
  save(root, plan);
  return true;
}
function finalizeStoppedPlan(root, plan) {
  const current = readStored(root, plan.id);
  if (Number(current.executionVersion) !== Number(plan.executionVersion)) return current;
  current.items.forEach((item) => {
    if (item.status === 'running') {
      item.status = 'interrupted';
      item.error = '执行被中断，可显式继续未完成项';
    }
  });
  if (current.status === 'running') {
    if (current.stopAction === 'pause') {
      current.status = 'paused';
      current.error = '用户已暂停计划；可从检查点继续';
    } else if (current.stopAction === 'stop') {
      current.status = 'stopped';
      current.error = '用户已停止计划；未完成项可显式继续';
    } else {
      current.status = 'interrupted';
      current.error = '队列 Worker 已停止；重新启动 Worker 后可显式继续未完成项';
    }
    save(root, current);
  }
  return current;
}
async function execute(root, plan, context = {}) {
  try {
    const snapshot = await loadCaseDocument(root, plan.casePath);
    if (
      snapshot.provenance?.stale ||
      snapshot.provenance?.artifactId !== plan.provenance?.artifactId ||
      snapshot.provenance?.analysisRevision !== plan.provenance?.analysisRevision ||
      snapshot.provenance?.baselineId !== plan.provenance?.baselineId ||
      snapshot.provenance?.sourcePath !== plan.provenance?.sourcePath
    )
      fail('计划需求基线已变化，请重新创建计划');
    for (const item of plan.items) {
      const current = snapshot.cases.find((row) => row.id === item.caseId);
      if (!current || caseContentFingerprint(current) !== item.fingerprint)
        fail('计划用例已变化，请重新创建计划');
    }
    plan.items.forEach((item) => {
      if (item.status === 'running') {
        item.status = 'interrupted';
        item.error = '上次队列执行已中断，本次从未完成项继续';
      }
    });
    if (!saveProgress(root, plan)) return { cancelled: true };
    const requestedStop = () => context.signal?.aborted || Boolean(stopRequested(root, plan));
    const report = async (done, phase) => {
      const total = Math.max(1, plan.items.length);
      await context.reportProgress?.({
        progress: Math.min(100, Math.round((Math.max(0, done) / total) * 100)),
        phase,
        message: `执行计划 ${plan.id}`,
      });
    };
    await report(
      plan.items.filter((item) => ['awaiting_confirmation', 'verified'].includes(item.status))
        .length,
      'prepare',
    );
    if (requestedStop()) return { cancelled: true };
    if (plan.engine === 'automation') {
      if (plan.items.every((item) => ['awaiting_confirmation', 'verified'].includes(item.status))) {
        plan.status = 'awaiting_confirmation';
        saveProgress(root, plan);
        return { cancelled: false };
      }
      if (!isPluginOnInSpace('uiAuto', root)) fail('请开启自动化测试插件');
      const runTask = async (taskId, label) => {
        if (requestedStop()) return { cancelled: true };
        const result = startQueuedAutomationProjectRun(root, {
          projectId: plan.projectId,
          taskId,
          file: plan.file,
        });
        if (result.error) fail(result.error);
        plan.externalRunId = result.run.id;
        plan.taskRuns ||= [];
        plan.taskRuns.push({ label, runId: result.run.id, status: 'running' });
        saveProgress(root, plan);
        let run = result.run;
        while (run.status === 'running' && !requestedStop()) {
          await sleep(250);
          run = readAutomationProjectRun(root, result.run.id);
        }
        if (requestedStop()) {
          stopAutomationProjectRun(result.run.id);
          run = readAutomationProjectRun(root, result.run.id);
        }
        if (run.status === 'running') {
          stopAutomationProjectRun(result.run.id);
        }
        plan.taskRuns[plan.taskRuns.length - 1].status = run.status;
        plan.externalResult = {
          id: run.id,
          status: run.status,
          total: run.total,
          passed: run.passed,
          failed: run.failed,
          skipped: run.skipped,
          reportUrl: run.reportUrl,
          logUrl: run.logUrl,
          error: run.error,
        };
        plan.externalRunId = '';
        saveProgress(root, plan);
        return { cancelled: requestedStop(), run };
      };
      let primary;
      try {
        if (plan.setupTaskId) {
          const setup = await runTask(plan.setupTaskId, '准备数据');
          if (setup.cancelled) return { cancelled: true };
          if (setup.run?.status !== 'passed') fail('准备任务未成功，主测试未执行；请查看项目日志');
        }
        const result = await runTask(plan.taskId, '测试执行');
        if (result.cancelled) return { cancelled: true };
        primary = result.run;
      } finally {
        if (plan.cleanupTaskId && !requestedStop()) {
          const cleanup = await runTask(plan.cleanupTaskId, '清理数据');
          if (!cleanup.cancelled && cleanup.run?.status !== 'passed')
            plan.cleanupWarning = '清理任务未成功，请人工清理数据';
        }
        plan.externalResult = primary
          ? {
              id: primary.id,
              status: primary.status,
              total: primary.total,
              passed: primary.passed,
              failed: primary.failed,
              skipped: primary.skipped,
              reportUrl: primary.reportUrl,
              logUrl: primary.logUrl,
              error: primary.error,
            }
          : plan.externalResult;
        saveProgress(root, plan);
      }
      if (!primary) return { cancelled: requestedStop() };
      plan.items.forEach((item) => {
        item.status = 'awaiting_confirmation';
        item.externalRunId = primary.id;
        item.error = '';
      });
      plan.note = '自动化项目汇总不等于每条业务用例通过，请核对报告后逐条手动选择结果';
      await report(plan.items.length, 'awaiting_confirmation');
    } else {
      let completed = plan.items.filter((item) =>
        ['awaiting_confirmation', 'verified'].includes(item.status),
      ).length;
      for (const item of plan.items.filter((item) =>
        ['pending', 'interrupted', 'running'].includes(item.status),
      )) {
        if (requestedStop()) return { cancelled: true };
        const document = await loadCaseDocument(root, plan.casePath);
        const row = document.cases.find((row) => row.id === item.caseId);
        if (
          !row ||
          caseContentFingerprint(row) !== item.fingerprint ||
          document.provenance?.stale ||
          document.provenance?.analysisRevision !== plan.provenance?.analysisRevision ||
          document.provenance?.baselineId !== plan.provenance?.baselineId
        )
          fail('用例内容或需求基线已变化，计划已阻塞');
        item.attempt = Math.max(0, Number(item.attempt) || 0) + 1;
        const run = await startQueuedRun(root, {
          casePath: plan.casePath,
          rowIndex: row.rowIndex,
          url: plan.url,
          storageStatePath: plan.storageStatePath,
          allowedOrigins: plan.allowedOrigins,
          environment: plan.environment,
          idempotencyKey: `execution-plan:${plan.id}:${plan.executionVersion}:${item.caseId}:${item.attempt}`,
        });
        item.runId = run.id;
        item.status = 'running';
        item.error = '';
        if (!saveProgress(root, plan)) return { cancelled: true };
        let latest = run;
        while (latest.status === 'running' && !requestedStop()) {
          await sleep(250);
          latest = getRun(root, run.id);
        }
        if (requestedStop()) {
          stopRun(root, run.id);
          item.status = 'interrupted';
          item.error = '执行被中断，可显式继续未完成项';
          saveProgress(root, plan);
          return { cancelled: true };
        }
        item.status = 'awaiting_confirmation';
        item.error = latest.error || '';
        completed += 1;
        if (!saveProgress(root, plan)) return { cancelled: true };
        await report(completed, 'case_execution');
      }
    }
    plan.status = 'awaiting_confirmation';
    saveProgress(root, plan);
    await report(plan.items.length, 'awaiting_confirmation');
    return { cancelled: false };
  } catch (error) {
    if (error?.code === 'QUEUE_CANCELLED') throw error;
    const current = readStored(root, plan.id);
    if (['paused', 'stopped', 'interrupted'].includes(current.status)) {
      throw queueCancelled('执行计划已取消');
    }
    current.status = 'blocked';
    current.error = error instanceof Error ? error.message : String(error);
    save(root, current);
    throw error;
  }
}

export async function runQueuedExecutionPlan(root, task, context = {}) {
  const planId = String(task?.payload?.planId || '').trim();
  const executionVersion = Number(task?.payload?.executionVersion) || 0;
  let plan;
  try {
    plan = readStored(root, planId);
  } catch (error) {
    throw Object.assign(error, { code: 'PLAN_NOT_FOUND' });
  }
  if (
    Number(plan.executionVersion) !== executionVersion ||
    plan.status !== 'running' ||
    plan.queueTaskId !== task.id
  ) {
    return {
      state: 'blocked',
      error: '执行计划已由新的队列任务接管或尚未进入运行态',
      result: { planId, status: plan.status, executionVersion },
    };
  }
  plan.error = '';
  plan.note = '';
  saveProgress(root, plan);
  try {
    const outcome = await execute(root, plan, context);
    if (outcome.cancelled || stopRequested(root, plan)) {
      if (context.signal?.aborted && context.signal?.reason?.code !== 'QUEUE_CANCELLED') {
        throw (
          context.signal.reason ||
          Object.assign(new Error('队列租约已失效'), { code: 'LEASE_LOST' })
        );
      }
      finalizeStoppedPlan(root, plan);
      throw queueCancelled('执行计划已暂停、停止或被新的执行任务接管');
    }
    const current = readStored(root, plan.id);
    return {
      state: 'succeeded',
      result: {
        planId: plan.id,
        status: current.status,
        executionVersion,
      },
    };
  } catch (error) {
    if (context.signal?.aborted && context.signal?.reason?.code !== 'QUEUE_CANCELLED') {
      throw (
        context.signal.reason || Object.assign(new Error('队列租约已失效'), { code: 'LEASE_LOST' })
      );
    }
    if (error?.code === 'QUEUE_CANCELLED' || context.signal?.reason?.code === 'QUEUE_CANCELLED') {
      finalizeStoppedPlan(root, plan);
      throw queueCancelled(error?.message || '执行计划已取消');
    }
    const current = readStored(root, plan.id);
    current.status = 'blocked';
    current.error = error instanceof Error ? error.message : String(error);
    save(root, current);
    return {
      state: 'blocked',
      error: current.error,
      result: {
        planId: plan.id,
        status: 'blocked',
        executionVersion,
      },
    };
  }
}

export function startExecutionPlan(root, id, raw = {}) {
  const plan = read(root, id);
  if (!['draft', 'interrupted', 'stopped', 'paused', 'blocked'].includes(plan.status))
    fail('此计划不可重复启动；重跑请新建计划', 409);
  guardCredentialExecution(root, {
    executor: 'case_execution',
    environment:
      raw.credentialEnvironment ?? raw.environment?.name ?? plan.environment?.name ?? 'local',
    confirmCredentialUse: raw.confirmCredentialUse === true,
  });
  plan.executionVersion = Math.max(0, Number(plan.executionVersion) || 0) + 1;
  plan.status = 'running';
  plan.error = '';
  plan.stopAction = '';
  plan.items.forEach((item) => {
    if (item.status === 'running') {
      item.status = 'interrupted';
      item.error = '准备由新的队列任务继续';
    }
  });
  const queued = enqueueQueueTask(root, {
    idempotencyKey: `execution-plan:${plan.id}:${plan.executionVersion}`,
    kind: 'case_execution_plan',
    projectId: plan.projectId,
    environment: plan.environment.name,
    role: plan.environment.role,
    build: plan.environment.build,
    requirements: planRequirements(plan),
    resources: planResources(plan),
    payload: { planId: plan.id, executionVersion: plan.executionVersion },
  });
  plan.queueTaskId = queued.task.id;
  save(root, plan);
  return view(plan);
}

export function stopExecutionPlan(root, id, options = {}) {
  const pause = options.pause === true;
  const plan = read(root, id);
  if (plan.status === 'running') {
    plan.stopAction = pause ? 'pause' : 'stop';
    plan.status = pause ? 'paused' : 'stopped';
    plan.error = pause ? '用户已暂停计划；可从检查点继续' : '用户已停止计划；未完成项可显式继续';
    plan.items.forEach((item) => {
      if (item.status === 'running') {
        item.status = 'interrupted';
        item.error = plan.error;
      }
    });
    save(root, plan);
  }
  if (plan.queueTaskId) {
    try {
      requestQueueCancel(root, plan.queueTaskId, pause ? 'paused' : 'stopped');
    } catch {
      // 队列任务已结束或已被清理时，仍继续收尾计划文件。
    }
  }
  if (plan.externalRunId) stopAutomationProjectRun(plan.externalRunId);
  for (const task of plan.taskRuns || []) {
    if (task.status === 'running') stopAutomationProjectRun(task.runId);
  }
  for (const item of plan.items) {
    if (item.status === 'running' && item.runId) stopRun(root, item.runId);
  }
  return view(plan);
}

export async function verifyExecutionPlanItem(root, id, raw) {
  const plan = read(root, id);
  if (plan.status === 'running') fail('计划仍在执行，请结束或停止后验证', 409);
  const item = plan.items.find((item) => item.caseId === raw.caseId);
  if (!item || (!item.runId && !item.externalRunId)) fail('该用例没有本计划的执行记录', 409);
  const document = await loadCaseDocument(root, plan.casePath);
  const row = document.cases.find((row) => row.id === item.caseId);
  if (
    !row ||
    caseContentFingerprint(row) !== item.fingerprint ||
    document.provenance?.stale ||
    document.provenance?.baselineId !== plan.provenance?.baselineId
  )
    fail('计划用例或需求基线已变化，请重新执行', 409);
  if (!String(raw.actualResult || '').trim()) fail('请先填写人工核验的实际结果');
  let applied;
  if (item.runId) {
    applied = await confirmRun(root, item.runId, {
      ...raw,
      executor: '人工验证',
      expectedFileHash: raw.expectedFileHash,
    });
  } else {
    applied = await applyCaseExecutionResult(root, {
      path: plan.casePath,
      rowIndex: row.rowIndex,
      expectedFileHash: raw.expectedFileHash,
      status: raw.status,
      actualResult: String(raw.actualResult),
      executor: '人工验证',
      executedAt: new Date().toISOString(),
      evidence: plan.externalResult?.reportUrl || plan.externalResult?.logUrl || '',
      defectNo: row.defectNo,
    });
    recordManualVerification(
      root,
      await loadCaseDocument(root, plan.casePath),
      row.rowIndex,
      plan.environment,
    );
  }
  item.finalStatus = raw.status;
  item.status = 'verified';
  item.verifiedAt = new Date().toISOString();
  if (plan.items.every((item) => item.status === 'verified')) plan.status = 'completed';
  save(root, plan);
  return { ok: true, plan: view(plan), applied };
}
