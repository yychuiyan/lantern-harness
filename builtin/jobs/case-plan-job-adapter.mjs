import { JOB_CONTRACT_VERSION, createJobEnvelope } from './job-contract.mjs';

export function casePlanJobId(planId) {
  return `job_queue_${String(planId || '').replace(/[^A-Za-z0-9_-]/g, '')}`;
}

function resolveJobState(plan) {
  if (plan.status === 'draft') return 'queued';
  if (plan.status === 'running') return 'running';
  if (plan.status === 'awaiting_confirmation') return 'waiting_user';
  if (plan.status === 'paused') return 'paused';
  if (plan.status === 'stopped') return 'cancelled';
  if (plan.status === 'blocked' || plan.status === 'interrupted') return 'failed';
  if (plan.status === 'completed') {
    const statuses = (Array.isArray(plan.items) ? plan.items : []).map((item) =>
      String(item.finalStatus || ''),
    );
    if (statuses.includes('不通过')) return 'failed';
    if (statuses.includes('阻塞')) return 'blocked';
    return 'succeeded';
  }
  return 'failed';
}

function event(jobId, seq, at, type, data = {}) {
  return {
    contractVersion: JOB_CONTRACT_VERSION,
    jobId,
    seq,
    at,
    type,
    data,
  };
}

export function casePlanJobEvents(plan, options = {}) {
  const jobId = casePlanJobId(plan.id);
  const created = String(plan.createdAt || plan.updatedAt || new Date().toISOString());
  const updated = String(plan.updatedAt || created);
  const state = resolveJobState(plan);
  const events = [event(jobId, 1, created, 'job.queued')];
  if (plan.status !== 'draft') events.push(event(jobId, 2, created, 'job.running'));
  for (const item of Array.isArray(plan.items) ? plan.items : []) {
    if (item.status === 'pending') continue;
    events.push(
      event(jobId, events.length + 1, updated, 'queue.item', {
        caseId: item.caseId || '',
        title: item.title || '',
        status: item.status || '',
        runId: item.runId || '',
        error: item.error || '',
      }),
    );
  }
  const terminal = ['succeeded', 'failed', 'blocked', 'cancelled', 'paused', 'waiting_user'];
  if (terminal.includes(state)) {
    events.push(
      event(jobId, events.length + 1, updated, `job.${state}`, {
        error: plan.error || '',
      }),
    );
  }
  const afterSeq = Math.max(0, Number(options.afterSeq) || 0);
  return events.filter((item) => item.seq > afterSeq);
}

export function casePlanToJob(plan, options = {}) {
  const id = casePlanJobId(plan.id);
  const created = String(plan.createdAt || plan.updatedAt || new Date().toISOString());
  const state = resolveJobState(plan);
  const events = casePlanJobEvents(plan);
  const base = createJobEnvelope(
    {
      id,
      kind: 'queue_batch',
      spaceId: options.spaceId || 'current',
      idempotencyKey: plan.idempotencyKey || plan.id,
      budgets: {},
      summary: {
        title: String(`用例执行计划 · ${plan.environment?.name || plan.engine || ''}`).slice(
          0,
          200,
        ),
        target: `${Array.isArray(plan.items) ? plan.items.length : 0} 条用例`,
      },
    },
    created,
  );
  return {
    ...base,
    state,
    seq: events.length,
    updatedAt: String(plan.updatedAt || created),
    resource: {
      type: 'case_execution_plan',
      id: plan.id,
      status: plan.status || '',
      engine: plan.engine || '',
      error: plan.error || '',
    },
  };
}
