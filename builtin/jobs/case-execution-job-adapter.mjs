import { JOB_CONTRACT_VERSION, createJobEnvelope } from './job-contract.mjs';

export function caseExecutionJobId(runId) {
  return `job_agent_${String(runId || '').replace(/[^A-Za-z0-9_-]/g, '')}`;
}

function resolveJobState(run) {
  if (run.status === 'idle') return 'queued';
  if (run.status === 'running') return 'running';
  if (run.status === 'paused') return 'paused';
  if (run.status === 'awaiting_confirmation') return 'waiting_user';
  if (run.status === 'awaiting_takeover') return 'waiting_user';
  if (run.status === 'stopped') return 'cancelled';
  if (run.status === 'error' || run.status === 'interrupted') return 'failed';
  if (run.status === 'confirmed') {
    const result = String(run.confirmed?.status || run.result?.status || '');
    if (result === '不通过') return 'failed';
    if (result === '阻塞') return 'blocked';
    if (result === '通过' || result === '跳过') return 'succeeded';
  }
  return 'failed';
}

function sanitizeData(event) {
  const data = {};
  for (const [key, value] of Object.entries(event || {})) {
    if (['id', 'seq', 'at', 'type'].includes(key)) continue;
    if (typeof value === 'string') data[key] = value.slice(0, 4000);
    else if (typeof value === 'number' || typeof value === 'boolean' || value == null) {
      data[key] = value;
    } else if (Array.isArray(value)) data[key] = value.slice(0, 50);
    else if (typeof value === 'object') data[key] = value;
  }
  return data;
}

export function caseExecutionJobEvents(run, options = {}) {
  const jobId = caseExecutionJobId(run.id);
  const afterSeq = Math.max(0, Number(options.afterSeq) || 0);
  return (Array.isArray(run.events) ? run.events : [])
    .filter((event) => Number(event.seq) > afterSeq)
    .map((event) => ({
      contractVersion: JOB_CONTRACT_VERSION,
      jobId,
      seq: Number(event.seq) || 0,
      at: String(event.at || run.updatedAt || run.createdAt || ''),
      type: `run.${String(event.type || 'event')}`,
      data: sanitizeData(event),
    }));
}

export function caseExecutionToJob(run, options = {}) {
  const id = caseExecutionJobId(run.id);
  const created = String(run.createdAt || run.updatedAt || new Date().toISOString());
  const state = resolveJobState(run);
  const base = createJobEnvelope(
    {
      id,
      kind: 'agent_run',
      spaceId: options.spaceId || 'current',
      idempotencyKey: run.idempotencyKey || run.id,
      budgets: {
        ...(run.budgetState?.limits || {
          maxRounds: Number(run.budget?.maxRounds) || 60,
          maxTools: Number(run.budget?.maxTools) || 160,
          maxElapsedMs: Number(run.budget?.maxElapsedMs) || 15 * 60 * 1000,
          maxRepeatedActions: Number(run.budget?.maxRepeatedActions) || 3,
          maxTokens: Number(run.budget?.maxTokens) || 200_000,
          maxToolErrors: Number(run.budget?.maxToolErrors) || 6,
        }),
        maxModelSecondsPerTurn: 90,
      },
      summary: {
        title: String(run.case?.title || run.goal?.title || 'AI 浏览器用例执行').slice(0, 200),
        target: String(run.target?.url || '').slice(0, 500),
      },
    },
    created,
  );
  return {
    ...base,
    state,
    seq: Math.max(0, Number(run.seq) || 0),
    updatedAt: String(run.updatedAt || created),
    resource: {
      type: run.kind === 'goal' ? 'goal_run' : 'case_execution',
      id: run.id,
      status: run.status || '',
      resultStatus: String(run.result?.status || ''),
      confirmedStatus: String(run.confirmed?.status || ''),
      confirmed: run.confirmed === true || Boolean(run.confirmed?.at),
      error: run.error || '',
      budgetState: run.budgetState || null,
      checkpoint: run.checkpoint || null,
      fixtureIds: Array.isArray(run.fixtureIds) ? [...run.fixtureIds] : [],
      fixtureCleanup: run.fixtureCleanup || null,
    },
  };
}
