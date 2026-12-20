import { JOB_CONTRACT_VERSION, createJobEnvelope } from './job-contract.mjs';

const QUEUE_STATE_TO_JOB = Object.freeze({
  queued: 'queued',
  running: 'running',
  cancelling: 'running',
  succeeded: 'succeeded',
  failed: 'failed',
  blocked: 'blocked',
  cancelled: 'cancelled',
});

const QUEUE_EVENT_TO_JOB = Object.freeze({
  'task.enqueued': 'job.queued',
  'task.claimed': 'job.running',
  'task.progress': 'job.progress',
  'task.released': 'job.requeued',
  'task.lease_expired': 'job.requeued',
  'task.cancel_requested': 'job.cancelling',
  'task.succeeded': 'job.succeeded',
  'task.failed': 'job.failed',
  'task.blocked': 'job.blocked',
  'task.cancelled': 'job.cancelled',
});

const TASK_KIND_LABELS = Object.freeze({
  agent_run: 'Agent 运行',
  automation_batch: '自动化批次',
  api_run: 'API 场景运行',
  perf_run: '性能场景运行',
  platform_run: '原生平台运行',
  case_item: '单条用例',
  case_execution_plan: '用例执行计划',
  custom: '自定义任务',
});

function safeJobSuffix(value) {
  return String(value || '').replace(/[^A-Za-z0-9_-]/g, '');
}

export function queueTaskJobId(taskId) {
  return `job_task_${safeJobSuffix(taskId)}`;
}

export function queueTaskJobEvents(events, options = {}) {
  const afterSeq = Math.max(0, Number(options.afterSeq) || 0);
  return (Array.isArray(events) ? events : [])
    .filter((item) => Number(item?.seq) > afterSeq)
    .map((item) => ({
      contractVersion: JOB_CONTRACT_VERSION,
      jobId: queueTaskJobId(item.taskId),
      seq: Number(item.seq) || 0,
      at: String(item.at || ''),
      type: QUEUE_EVENT_TO_JOB[item.type] || 'job.queue_event',
      data: {
        ...(item.data && typeof item.data === 'object' ? item.data : {}),
        queueEventType: String(item.type || ''),
      },
    }));
}

export function queueTaskToJob(task, options = {}) {
  const id = queueTaskJobId(task.id);
  const createdAt = String(task.createdAt || task.updatedAt || new Date().toISOString());
  const kindLabel = TASK_KIND_LABELS[task.kind] || String(task.kind || '任务');
  const targetParts = [task.projectId, task.environment, task.role].filter(Boolean);
  const base = createJobEnvelope(
    {
      id,
      kind: 'queue_task',
      spaceId: options.spaceId || 'current',
      idempotencyKey: task.idempotencyKey || task.id,
      budgets: {
        maxAttempts: Number(task.maxAttempts) || 0,
      },
      summary: {
        title: `持久队列 · ${kindLabel}`,
        target: targetParts.join(' / ') || `任务 ${task.id}`,
      },
    },
    createdAt,
  );
  return {
    ...base,
    state: QUEUE_STATE_TO_JOB[task.state] || 'failed',
    seq: Math.max(0, Number(task.eventSeq) || 0),
    updatedAt: String(task.updatedAt || createdAt),
    resource: {
      type: 'queue_task',
      id: task.id,
      taskKind: task.kind || '',
      status: task.state || '',
      progress: Number(task.progress) || 0,
      phase: task.phase || '',
      workerId: task.workerId || '',
      attempts: Number(task.attempts) || 0,
      maxAttempts: Number(task.maxAttempts) || 0,
      cancelRequested: task.cancelRequested === true,
      projectId: task.projectId || '',
      environment: task.environment || '',
      role: task.role || '',
      build: task.build || '',
      error: task.lastError || '',
      ...(task.kind === 'api_run' && task.payload?.runId
        ? { runId: String(task.payload.runId).slice(0, 80) }
        : {}),
      ...(task.kind === 'perf_run' && task.payload?.runId
        ? { runId: String(task.payload.runId).slice(0, 80) }
        : {}),
      ...(task.kind === 'platform_run' && task.payload?.runId
        ? { runId: String(task.payload.runId).slice(0, 80) }
        : {}),
    },
  };
}
