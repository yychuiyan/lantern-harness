/**
 * Lantern 异步 Job 的统一协议。
 *
 * 这里只定义状态、转换和事件信封；具体执行器由 UI Agent、自动化批次或
 * 用例执行计划实现。MCP 只能通过同一状态机提交和观察长期任务。
 */
export const JOB_CONTRACT_VERSION = 1;

export const JOB_STATES = Object.freeze([
  'queued',
  'running',
  'paused',
  'waiting_user',
  'succeeded',
  'failed',
  'blocked',
  'cancelled',
]);

export const JOB_TERMINAL_STATES = new Set(['succeeded', 'failed', 'blocked', 'cancelled']);

export const JOB_KINDS = Object.freeze([
  'agent_run',
  'automation_batch',
  'queue_batch',
  'queue_task',
]);

const TRANSITIONS = Object.freeze({
  queued: Object.freeze(['running', 'cancelled']),
  running: Object.freeze(['paused', 'waiting_user', 'succeeded', 'failed', 'blocked', 'cancelled']),
  paused: Object.freeze(['running', 'cancelled']),
  waiting_user: Object.freeze(['running', 'failed', 'blocked', 'cancelled']),
  succeeded: Object.freeze([]),
  failed: Object.freeze([]),
  blocked: Object.freeze([]),
  cancelled: Object.freeze([]),
});

export function canTransitionJob(from, to) {
  return Array.isArray(TRANSITIONS[from]) && TRANSITIONS[from].includes(to);
}

export function jobContractSummary() {
  return {
    version: JOB_CONTRACT_VERSION,
    states: [...JOB_STATES],
    terminalStates: [...JOB_TERMINAL_STATES],
    kinds: [...JOB_KINDS],
    transitions: Object.fromEntries(
      Object.entries(TRANSITIONS).map(([state, targets]) => [state, [...targets]]),
    ),
  };
}

function requiredId(value, label) {
  const id = String(value ?? '').trim();
  if (!id || id.length > 120 || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new Error(`${label} 不合法`);
  }
  return id;
}

export function createJobEnvelope(input, now = new Date()) {
  const time = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(time.getTime())) throw new Error('Job 创建时间不合法');
  const kind = String(input?.kind || '');
  if (!JOB_KINDS.includes(kind)) throw new Error('不支持的 Job 类型');
  return {
    contractVersion: JOB_CONTRACT_VERSION,
    id: requiredId(input?.id, 'Job ID'),
    kind,
    spaceId: requiredId(input?.spaceId, '空间 ID'),
    idempotencyKey: requiredId(input?.idempotencyKey, '幂等键'),
    state: 'queued',
    seq: 0,
    createdAt: time.toISOString(),
    updatedAt: time.toISOString(),
    parentJobId: input?.parentJobId ? requiredId(input.parentJobId, '父 Job ID') : '',
    budgets: input?.budgets && typeof input.budgets === 'object' ? { ...input.budgets } : {},
    summary: {
      title: String(input?.summary?.title || '').slice(0, 200),
      target: String(input?.summary?.target || '').slice(0, 500),
    },
  };
}

export function transitionJob(job, to, options = {}) {
  if (!job || job.contractVersion !== JOB_CONTRACT_VERSION || !JOB_STATES.includes(job.state)) {
    throw new Error('Job 信封不合法');
  }
  if (!JOB_STATES.includes(to) || !canTransitionJob(job.state, to)) {
    throw new Error(`Job 不能从 ${job.state} 转换到 ${to}`);
  }
  const time = options.at ? new Date(options.at) : new Date();
  if (!Number.isFinite(time.getTime())) throw new Error('Job 时间不合法');
  const seq = Math.max(0, Number(job.seq) || 0) + 1;
  const type = String(options.type || `job.${to}`).slice(0, 120);
  return {
    job: {
      ...job,
      state: to,
      seq,
      updatedAt: time.toISOString(),
    },
    event: {
      contractVersion: JOB_CONTRACT_VERSION,
      jobId: job.id,
      seq,
      at: time.toISOString(),
      type,
      data: options.data && typeof options.data === 'object' ? { ...options.data } : {},
    },
  };
}
