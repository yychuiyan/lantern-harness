export const BATCH_SUMMARY_VERSION = 1;
export const BATCH_SHARD_POLICY_VERSION = 1;
export const BATCH_SHARD_DIMENSIONS = Object.freeze(['project', 'role', 'environment', 'version']);

const DEFAULT_DIMENSIONS = [...BATCH_SHARD_DIMENSIONS];
const DEFAULT_MAX_SHARD_SIZE = 20;
const MAX_SHARD_SIZE = 100;

function invalid(message) {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .trim()
    .slice(0, max);
}

export function normalizeBatchShardPolicy(input) {
  if (
    input !== undefined &&
    input !== null &&
    (typeof input !== 'object' || Array.isArray(input))
  ) {
    invalid('分片策略必须是对象');
  }
  const requested = input?.dimensions;
  if (requested !== undefined && !Array.isArray(requested)) invalid('分片维度必须是数组');
  const dimensions = [
    ...new Set(
      (requested === undefined ? DEFAULT_DIMENSIONS : requested).map((item) => clean(item, 30)),
    ),
  ];
  if (dimensions.some((item) => !BATCH_SHARD_DIMENSIONS.includes(item))) {
    invalid(`分片维度只支持 ${BATCH_SHARD_DIMENSIONS.join(' / ')}`);
  }
  const canonical = BATCH_SHARD_DIMENSIONS.filter((item) => dimensions.includes(item));
  const maxShardSize = Math.max(
    1,
    Math.min(MAX_SHARD_SIZE, Number(input?.maxShardSize) || DEFAULT_MAX_SHARD_SIZE),
  );
  return {
    version: BATCH_SHARD_POLICY_VERSION,
    dimensions: canonical,
    maxShardSize,
  };
}

export function snapshotAutomationCase(link, env = '') {
  const roles = [
    ...new Set(
      [link.actorRoleId, ...(Array.isArray(link.requiredRoleIds) ? link.requiredRoleIds : [])]
        .map((item) => clean(item, 120))
        .filter(Boolean),
    ),
  ].sort();
  const roleKey = roles.join('+') || 'anonymous';
  return {
    automationCaseId: clean(link.automationCaseId, 200),
    title: clean(link.title, 500),
    caseKind: link.caseKind === 'flow' ? 'flow' : 'atomic',
    projectId: clean(link.projectId, 160) || 'unassigned',
    projectName: clean(link.projectName, 240),
    framework: clean(link.framework, 60),
    roleId: clean(link.actorRoleId, 120),
    requiredRoleIds: roles,
    roleKey,
    environment: clean(env, 80) || 'default',
    version: clean(link.iteration || link.iterationFile, 500) || 'unversioned',
    iterationFile: clean(link.iterationFile, 1000),
    tag: clean(link.tag, 500),
  };
}

function dimensionValue(snapshot, dimension) {
  if (dimension === 'project') return snapshot.projectId || 'unassigned';
  if (dimension === 'role') return snapshot.roleKey || 'anonymous';
  if (dimension === 'environment') return snapshot.environment || 'default';
  return snapshot.version || 'unversioned';
}

export function buildBatchShards(caseSnapshots, rawPolicy) {
  const policy = normalizeBatchShardPolicy(rawPolicy);
  const byKey = new Map();
  for (const snapshot of caseSnapshots) {
    const filters = Object.fromEntries(
      policy.dimensions.map((dimension) => [dimension, dimensionValue(snapshot, dimension)]),
    );
    const key =
      policy.dimensions.map((dimension) => `${dimension}=${filters[dimension]}`).join('|') || 'all';
    const current = byKey.get(key) || { key, filters, automationCaseIds: [] };
    current.automationCaseIds.push(snapshot.automationCaseId);
    byKey.set(key, current);
  }
  const groups = [...byKey.values()].sort((left, right) => left.key.localeCompare(right.key));
  const shards = [];
  for (const group of groups) {
    for (let offset = 0; offset < group.automationCaseIds.length; offset += policy.maxShardSize) {
      const index = shards.length + 1;
      shards.push({
        id: `shard-${String(index).padStart(4, '0')}`,
        index,
        key: group.key,
        part: Math.floor(offset / policy.maxShardSize) + 1,
        filters: group.filters,
        automationCaseIds: group.automationCaseIds.slice(offset, offset + policy.maxShardSize),
        status: 'pending',
      });
    }
  }
  return { policy, shards };
}

function terminalCaseStatus(status) {
  return !['', 'pending', 'queued', 'running', 'cancelling'].includes(String(status || ''));
}

function caseSummary(snapshot, item, shardId) {
  const status = String(item?.status || 'not_run');
  return {
    automationCaseId: snapshot.automationCaseId,
    title: snapshot.title,
    status,
    shardId: shardId || item?.shardId || '',
    projectId: snapshot.projectId,
    roleId: snapshot.roleKey,
    environment: snapshot.environment,
    version: snapshot.version,
    runId: item?.runId || '',
    durationMs: Math.max(0, Number(item?.durationMs) || 0),
    reportUrl: item?.reportUrl || '',
    error: item?.error || '',
  };
}

function groupCounts(cases, field) {
  const groups = new Map();
  for (const item of cases) {
    const key = String(item[field] || '');
    const counts = groups.get(key) || {
      key,
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      notRun: 0,
    };
    counts.total += 1;
    if (item.status === 'passed') counts.passed += 1;
    else if (item.status === 'skipped') counts.skipped += 1;
    else if (['not_run', 'pending', 'queued', 'running', 'cancelling'].includes(item.status))
      counts.notRun += 1;
    else counts.failed += 1;
    groups.set(key, counts);
  }
  return [...groups.values()].sort((left, right) => left.key.localeCompare(right.key));
}

function resourceUsage(shards) {
  let attempts = 0;
  let queueMs = 0;
  let executionMs = 0;
  let earliest = Number.POSITIVE_INFINITY;
  let latest = 0;
  const workers = new Set();
  for (const shard of shards) {
    const usage = shard.usage || {};
    attempts += Math.max(0, Number(usage.attempts) || 0);
    queueMs += Math.max(0, Number(usage.queueMs) || 0);
    executionMs += Math.max(0, Number(usage.executionMs) || 0);
    if (usage.workerId) workers.add(usage.workerId);
    for (const value of [usage.queuedAt, usage.startedAt, usage.finishedAt]) {
      const time = new Date(value || 0).getTime();
      if (Number.isFinite(time) && time > 0) {
        earliest = Math.min(earliest, time);
        latest = Math.max(latest, time);
      }
    }
  }
  return {
    shards: shards.length,
    attempts,
    workers: [...workers].sort(),
    queueMs,
    executionMs,
    wallTimeMs: Number.isFinite(earliest) && latest >= earliest ? latest - earliest : 0,
  };
}

export function summarizeAutomationBatch(batch, shards = [], caseSnapshots = []) {
  const snapshots = new Map(caseSnapshots.map((item) => [item.automationCaseId, item]));
  const resultByCase = new Map();
  for (const shard of shards) {
    for (const item of Array.isArray(shard.items) ? shard.items : []) {
      resultByCase.set(item.automationCaseId, item);
    }
  }
  const shardIdByCase = new Map();
  for (const shard of shards) {
    for (const id of shard.automationCaseIds || []) shardIdByCase.set(id, shard.id);
  }
  const cases = batch.automationCaseIds.map((id) => {
    const snapshot =
      snapshots.get(id) ||
      snapshotAutomationCase(
        {
          automationCaseId: id,
          projectId: 'unassigned',
          title: id,
        },
        batch.env || '',
      );
    return caseSummary(snapshot, resultByCase.get(id), shardIdByCase.get(id));
  });
  const passed = cases.filter((item) => item.status === 'passed').length;
  const skipped = cases.filter((item) => item.status === 'skipped').length;
  const running = cases.filter((item) => ['running', 'cancelling'].includes(item.status)).length;
  const notRun = cases.filter((item) =>
    ['not_run', 'pending', 'queued'].includes(item.status),
  ).length;
  const failed = cases.filter(
    (item) => terminalCaseStatus(item.status) && !['passed', 'skipped'].includes(item.status),
  ).length;
  const shardCounts = {
    total: shards.length,
    pending: shards.filter((item) => item.status === 'pending').length,
    running: shards.filter((item) => ['running', 'cancelling'].includes(item.status)).length,
    completed: shards.filter((item) => item.status === 'completed').length,
    error: shards.filter((item) => item.status === 'error').length,
    stopped: shards.filter((item) => item.status === 'stopped').length,
  };
  const complete =
    !['pending', 'running'].includes(String(batch.status || '')) &&
    shardCounts.pending === 0 &&
    shardCounts.running === 0 &&
    notRun === 0;
  const passRate = cases.length ? Math.round((passed / cases.length) * 10000) / 10000 : 0;
  return {
    version: BATCH_SUMMARY_VERSION,
    batchId: batch.id,
    rootBatchId: batch.rootBatchId || batch.id,
    parentBatchId: batch.parentBatchId || '',
    generation: Math.max(0, Number(batch.generation) || 0),
    trigger: batch.trigger || { kind: 'manual', id: '', name: '', source: 'lantern' },
    complete,
    status:
      running > 0 || shardCounts.running > 0
        ? 'running'
        : cases.length && passed === cases.length
          ? 'passed'
          : passed > 0
            ? 'partial'
            : failed > 0
              ? 'failed'
              : 'not_run',
    total: cases.length,
    passed,
    failed,
    skipped,
    running,
    notRun,
    passRate,
    shards: shardCounts,
    resources: resourceUsage(shards),
    dimensions: {
      project: groupCounts(cases, 'projectId'),
      role: groupCounts(cases, 'roleId'),
      environment: groupCounts(cases, 'environment'),
      version: groupCounts(cases, 'version'),
    },
    cases,
  };
}

function isFailureStatus(status) {
  return terminalCaseStatus(status) && !['passed', 'skipped'].includes(status);
}

export function compareBatchSummaries(baseline, candidate) {
  const left = new Map((baseline?.cases || []).map((item) => [item.automationCaseId, item]));
  const right = new Map((candidate?.cases || []).map((item) => [item.automationCaseId, item]));
  const recovered = [];
  const regressions = [];
  const stillFailed = [];
  const changed = [];
  for (const [id, before] of left) {
    const after = right.get(id);
    if (!after) continue;
    if (before.status !== after.status) {
      changed.push({
        automationCaseId: id,
        title: after.title || before.title,
        before: before.status,
        after: after.status,
      });
    }
    const beforeFailed = isFailureStatus(before.status);
    const afterFailed = isFailureStatus(after.status);
    if (before.status === 'passed' && after.status !== 'passed') {
      regressions.push(id);
    } else if (beforeFailed && after.status === 'passed') {
      recovered.push(id);
    } else if (beforeFailed && afterFailed) {
      stillFailed.push(id);
    }
  }
  const added = [...right.keys()].filter((id) => !left.has(id));
  const removed = [...left.keys()].filter((id) => !right.has(id));
  const delta = (key) => Number(candidate?.[key] || 0) - Number(baseline?.[key] || 0);
  const resourceDelta = (key) =>
    Number(candidate?.resources?.[key] || 0) - Number(baseline?.resources?.[key] || 0);
  const comparable = Boolean(baseline?.complete && candidate?.complete);
  return {
    comparable,
    baselineBatchId: baseline?.batchId || '',
    candidateBatchId: candidate?.batchId || '',
    delta: {
      total: delta('total'),
      passed: delta('passed'),
      failed: delta('failed'),
      skipped: delta('skipped'),
      notRun: delta('notRun'),
      passRate:
        Math.round((Number(candidate?.passRate || 0) - Number(baseline?.passRate || 0)) * 10000) /
        10000,
      queueMs: resourceDelta('queueMs'),
      executionMs: resourceDelta('executionMs'),
      wallTimeMs: resourceDelta('wallTimeMs'),
    },
    recovered,
    regressions,
    stillFailed,
    changed,
    added,
    removed,
    verdict: !comparable
      ? 'incomparable'
      : regressions.length
        ? 'regressed'
        : recovered.length
          ? 'improved'
          : 'unchanged',
  };
}
