import { JOB_CONTRACT_VERSION, createJobEnvelope } from './job-contract.mjs';

const STATUS_TO_JOB = Object.freeze({
  pending: 'queued',
  running: 'running',
  completed: 'succeeded',
  stopped: 'cancelled',
  error: 'failed',
  interrupted: 'failed',
});

function resolveJobStatus(batch) {
  if (batch.stop === true && ['pending', 'running'].includes(batch.status)) {
    return 'cancelled';
  }
  return STATUS_TO_JOB[batch.status] || 'failed';
}

export function automationBatchJobId(batchId) {
  return `job_batch_${String(batchId || '').replace(/[^A-Za-z0-9_-]/g, '')}`;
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

export function automationBatchJobEvents(batch, options = {}) {
  const jobId = automationBatchJobId(batch.id);
  const created = String(batch.createdAt || batch.updatedAt || new Date().toISOString());
  const updated = String(batch.updatedAt || created);
  const status = resolveJobStatus(batch);
  const events = [event(jobId, 1, created, 'job.queued')];
  if (status !== 'queued') {
    events.push(event(jobId, 2, created, 'job.running'));
  }
  for (const item of Array.isArray(batch.items) ? batch.items : []) {
    events.push(
      event(jobId, events.length + 1, updated, 'case.finished', {
        automationCaseId: item.automationCaseId || '',
        status: item.status || '',
        runId: item.runId || '',
        error: item.error || '',
      }),
    );
  }
  if (status !== 'queued' && status !== 'running') {
    events.push(
      event(jobId, events.length + 1, updated, `job.${status}`, {
        error: batch.error || '',
      }),
    );
  }
  const afterSeq = Math.max(0, Number(options.afterSeq) || 0);
  return events.filter((item) => item.seq > afterSeq);
}

export function automationBatchToJob(batch, options = {}) {
  const id = automationBatchJobId(batch.id);
  const created = String(batch.createdAt || batch.updatedAt || new Date().toISOString());
  const status = resolveJobStatus(batch);
  const events = automationBatchJobEvents(batch);
  const base = createJobEnvelope(
    {
      id,
      kind: 'automation_batch',
      spaceId: options.spaceId || 'current',
      idempotencyKey: batch.idempotencyKey || batch.id,
      summary: {
        title: `自动化批次 · ${batch.env || '默认环境'}`,
        target: `${Array.isArray(batch.automationCaseIds) ? batch.automationCaseIds.length : 0} 条用例`,
      },
    },
    created,
  );
  return {
    ...base,
    state: status,
    seq: events.length,
    updatedAt: String(batch.updatedAt || created),
    resource: {
      type: 'automation_batch',
      id: batch.id,
      status: batch.status,
      error: batch.error || '',
    },
  };
}
