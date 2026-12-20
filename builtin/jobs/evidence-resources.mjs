import crypto from 'node:crypto';

export const EVIDENCE_CONTRACT_VERSION = 1;
export const RUN_BUNDLE_CONTRACT_VERSION = 1;
export const PORTABLE_RUN_BUNDLE_VERSION = 2;
export const EVIDENCE_KINDS = Object.freeze([
  'snapshot',
  'screenshot',
  'log',
  'trace',
  'report',
  'run-record',
]);

function ref(jobId, data) {
  return {
    contractVersion: EVIDENCE_CONTRACT_VERSION,
    jobId,
    ...data,
  };
}

export function jobEvidenceResources(job, sourceKind, source, options = {}) {
  const jobId = job.id;
  const afterSeq = Math.max(0, Number(options.afterSeq) || 0);
  const resources = [];
  if (sourceKind === 'agent_run') {
    for (const event of Array.isArray(source.events) ? source.events : []) {
      if (event.type === 'trace' && (event.url || event.uri)) {
        resources.push(
          ref(jobId, {
            id: `ev_trace_${event.seq}`,
            kind: 'trace',
            title: String(event.title || '执行轨迹'),
            mediaType: 'application/zip',
            uri: String(event.url || event.uri),
            seq: Number(event.seq) || 0,
          }),
        );
        continue;
      }
      if (event.type !== 'screenshot' || !event.url) continue;
      if (Number(event.seq || 0) <= afterSeq) continue;
      resources.push(
        ref(jobId, {
          id: `ev_shot_${event.seq}`,
          kind: 'screenshot',
          title: String(event.title || '执行截图'),
          mediaType: 'image/png',
          uri: String(event.url),
          seq: Number(event.seq) || 0,
        }),
      );
    }
    resources.push(
      ref(jobId, {
        id: 'run-record',
        kind: 'run-record',
        title: 'Agent 执行记录',
        mediaType: 'application/json',
        uri: `/__tb_case_run/runs/${encodeURIComponent(source.id)}`,
      }),
    );
    return resources;
  }

  if (sourceKind === 'automation_batch') {
    for (const [index, item] of (Array.isArray(source.items) ? source.items : []).entries()) {
      if (item.reportUrl) {
        resources.push(
          ref(jobId, {
            id: `report_${index}`,
            kind: 'report',
            title: `${item.automationCaseId || '自动化用例'} 报告`,
            mediaType: 'text/html',
            uri: String(item.reportUrl),
            metadata: {
              automationCaseId: item.automationCaseId || '',
              runId: item.runId || '',
            },
          }),
        );
      }
      if (item.logUrl) {
        resources.push(
          ref(jobId, {
            id: `log_${index}`,
            kind: 'log',
            title: `${item.automationCaseId || '自动化用例'} 日志`,
            mediaType: 'application/json',
            uri: String(item.logUrl),
            metadata: {
              automationCaseId: item.automationCaseId || '',
              runId: item.runId || '',
            },
          }),
        );
      }
      const traceUrl = item.traceUrl || item.trace?.url || '';
      if (traceUrl) {
        resources.push(
          ref(jobId, {
            id: `trace_${index}`,
            kind: 'trace',
            title: `${item.automationCaseId || '自动化用例'} Trace`,
            mediaType: 'application/zip',
            uri: String(traceUrl),
            metadata: {
              automationCaseId: item.automationCaseId || '',
              runId: item.runId || '',
            },
          }),
        );
      }
    }
    resources.push(
      ref(jobId, {
        id: 'batch-record',
        kind: 'run-record',
        title: '自动化批次记录',
        mediaType: 'application/json',
        uri: `/__tb_case_automation/runs/${encodeURIComponent(source.id)}`,
      }),
    );
  }
  if (sourceKind === 'queue_batch') {
    for (const [index, item] of (Array.isArray(source.items) ? source.items : []).entries()) {
      if (item.runId) {
        resources.push(
          ref(jobId, {
            id: `case_run_${index}`,
            kind: 'run-record',
            title: `${item.title || item.caseId || '用例'} 执行记录`,
            mediaType: 'application/json',
            uri: `/__tb_case_run/runs/${encodeURIComponent(item.runId)}`,
            metadata: {
              caseId: item.caseId || '',
              runId: item.runId,
            },
          }),
        );
      }
      const traceUrl = item.traceUrl || item.trace?.url || '';
      if (traceUrl) {
        resources.push(
          ref(jobId, {
            id: `case_trace_${index}`,
            kind: 'trace',
            title: `${item.title || item.caseId || '用例'} Trace`,
            mediaType: 'application/zip',
            uri: String(traceUrl),
            metadata: { caseId: item.caseId || '', runId: item.runId || '' },
          }),
        );
      }
    }
    if (source.externalResult?.reportUrl) {
      resources.push(
        ref(jobId, {
          id: 'external_report',
          kind: 'report',
          title: '自动化计划运行报告',
          mediaType: 'text/html',
          uri: String(source.externalResult.reportUrl),
        }),
      );
    }
    if (source.externalResult?.logUrl) {
      resources.push(
        ref(jobId, {
          id: 'external_log',
          kind: 'log',
          title: '自动化计划运行日志',
          mediaType: 'application/json',
          uri: String(source.externalResult.logUrl),
        }),
      );
    }
    resources.push(
      ref(jobId, {
        id: 'plan-record',
        kind: 'run-record',
        title: '用例执行计划记录',
        mediaType: 'application/json',
        uri: `/__tb_case_run/plans/${encodeURIComponent(source.id)}`,
      }),
    );
  }
  if (sourceKind === 'queue_task' && source.kind === 'api_run' && source.payload?.runId) {
    resources.push(
      ref(jobId, {
        id: 'api-run-record',
        kind: 'run-record',
        title: 'API 场景运行记录',
        mediaType: 'application/json',
        uri: `/__tb_api_runner/runs/${encodeURIComponent(String(source.payload.runId))}`,
        metadata: { runId: String(source.payload.runId).slice(0, 80) },
      }),
    );
  }
  if (sourceKind === 'queue_task' && source.kind === 'perf_run' && source.payload?.runId) {
    resources.push(
      ref(jobId, {
        id: 'perf-run-record',
        kind: 'run-record',
        title: '性能场景运行记录',
        mediaType: 'application/json',
        uri: `/__tb_perf_runner/runs/${encodeURIComponent(String(source.payload.runId))}`,
        metadata: { runId: String(source.payload.runId).slice(0, 80) },
      }),
    );
  }
  if (sourceKind === 'queue_task' && source.kind === 'platform_run' && source.payload?.runId) {
    const runId = String(source.payload.runId);
    for (const item of Array.isArray(source.result?.evidence) ? source.result.evidence : []) {
      if (!item?.id || !item?.uri) continue;
      resources.push(
        ref(jobId, {
          id: `platform_${item.id}`,
          kind: item.kind === 'screenshot' ? 'screenshot' : 'snapshot',
          title: String(item.title || item.id),
          mediaType: String(
            item.mediaType || (item.kind === 'screenshot' ? 'image/png' : 'application/json'),
          ),
          uri: String(item.uri),
          metadata: {
            runId,
            platformEvidenceKind: String(item.platformEvidenceKind || ''),
            stepId: String(item.stepId || ''),
            ...(item.metadata && typeof item.metadata === 'object' ? item.metadata : {}),
          },
        }),
      );
    }
    resources.push(
      ref(jobId, {
        id: 'platform-run-record',
        kind: 'run-record',
        title: '原生平台运行记录',
        mediaType: 'application/json',
        uri: `/__tb_uiauto/platform-runs/${encodeURIComponent(runId)}`,
        metadata: { runId },
      }),
    );
  }
  return resources;
}

export function buildJobRunBundle(input) {
  const job = input.job;
  const resources = Array.isArray(input.resources) ? input.resources : [];
  const events = Array.isArray(input.events) ? input.events : [];
  const manifest = {
    bundleVersion: RUN_BUNDLE_CONTRACT_VERSION,
    id: `bundle_${job.id}_${Number(job.seq) || 0}`,
    generatedFrom: {
      jobId: job.id,
      jobKind: job.kind,
      state: job.state,
      seq: Number(job.seq) || 0,
      updatedAt: job.updatedAt || '',
    },
    job,
    events,
    resources,
    counts: {
      events: events.length,
      resources: resources.length,
      screenshots: resources.filter((item) => item.kind === 'screenshot').length,
      traces: resources.filter((item) => item.kind === 'trace').length,
      reports: resources.filter((item) => item.kind === 'report').length,
      logs: resources.filter((item) => item.kind === 'log').length,
      runRecords: resources.filter((item) => item.kind === 'run-record').length,
    },
  };
  const canonical = JSON.stringify(manifest);
  return {
    ...manifest,
    sha256: crypto.createHash('sha256').update(canonical).digest('hex'),
  };
}
