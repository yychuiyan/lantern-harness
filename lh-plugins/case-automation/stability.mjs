import crypto from 'node:crypto';

import { listAutomationProjectRuns } from '../lh-uiauto.mjs';
import { getPlatformRun, loadPlatformExecutionRecords } from '../uiauto-explorer/platform-runs.mjs';
import { summarizeAutomationBatch } from './batch-shards.mjs';
import { classifyAutomationFailure } from './failure-classification.mjs';
import { listBatches, readAutomationLinks, readBatch, readBatchShard } from './store.mjs';
import {
  mutateStabilityState,
  readStabilityState,
  STABILITY_CATEGORIES,
} from './stability-store.mjs';

export const FLAKY_METRICS_VERSION = 1;
const REVIEW_DECISIONS = new Set(['flaky', 'defect', 'environment', 'inconclusive']);
const TERMINAL_CASE_STATUSES = new Set(['passed', 'failed', 'skipped']);
const FINAL_BATCH_STATUSES = new Set(['completed', 'error', 'stopped']);
const DEFAULT_WINDOW_SIZE = 20;

function fail(message, statusCode = 400, code = '') {
  throw Object.assign(new Error(message), { statusCode, code });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function redactOperationalText(value, max = 1200) {
  return clean(value, max)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:token|key|secret|password)=)[^&\s]+/gi, '$1[REDACTED]');
}

function finiteInt(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : fallback;
}

function round(value) {
  return Math.round(value * 10000) / 10000;
}

function batchSummary(root, batch) {
  const shards =
    Array.isArray(batch.shards) && batch.shards.length
      ? batch.shards.map((meta) => {
          const stored = readBatchShard(root, batch.id, meta.id);
          return {
            ...meta,
            ...(stored || {}),
            items: Array.isArray(stored?.items) ? stored.items : [],
          };
        })
      : [
          {
            id: 'legacy',
            status: batch.status,
            automationCaseIds: batch.automationCaseIds || [],
            items: Array.isArray(batch.items) ? batch.items : [],
          },
        ];
  return summarizeAutomationBatch(batch, shards, batch.caseSnapshots || []);
}

function matchedRunTest(run, automationCaseId, tag) {
  const tests = Array.isArray(run?.tests) ? run.tests : [];
  return (
    tests.find((test) => test.automationCaseId === automationCaseId) ||
    (tag ? tests.find((test) => Array.isArray(test.tags) && test.tags.includes(tag)) : undefined) ||
    null
  );
}

function outcomeFor(status) {
  if (status === 'passed') return 'passed';
  if (status === 'skipped') return 'skipped';
  return 'failed';
}

function compactRecord(record) {
  return {
    id: record.id,
    automationCaseId: record.automationCaseId,
    title: record.title,
    batchId: record.batchId,
    rootBatchId: record.rootBatchId,
    parentBatchId: record.parentBatchId,
    generation: record.generation,
    runKind: record.runKind,
    runId: record.runId,
    status: record.status,
    outcome: record.outcome,
    failureCategory: record.failureCategory,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    durationMs: record.durationMs,
    reportUrl: record.reportUrl,
    error: redactOperationalText(record.error, 1000),
    selfHeal: { count: record.selfHeal.count },
    locator: {
      measured: record.locator.measured,
      resolvedHits: record.locator.resolvedHits,
      primaryHits: record.locator.primaryHits,
      fallbackHits: record.locator.fallbackHits,
      unresolved: record.locator.unresolved,
    },
    projectId: record.projectId,
    roleId: record.roleId,
    environment: record.environment,
    version: record.version,
    iterationFile: record.iterationFile,
    tag: record.tag,
    ...(record.platform ? { platform: record.platform } : {}),
    ...(record.platformImplementation
      ? { platformImplementation: record.platformImplementation }
      : {}),
    ...(record.platformRunId ? { platformRunId: record.platformRunId } : {}),
    ...(record.platformBatchId ? { platformBatchId: record.platformBatchId } : {}),
  };
}

function recordFromBatch(root, batch, summary, caseSummary, run) {
  const snapshot =
    (batch.caseSnapshots || []).find(
      (item) => item.automationCaseId === caseSummary.automationCaseId,
    ) || {};
  const matched = matchedRunTest(run, caseSummary.automationCaseId, snapshot.tag);
  const errors = [
    caseSummary.error,
    ...(Array.isArray(matched?.errors) ? matched.errors : []),
    run?.error,
  ].filter(Boolean);
  const outcome = outcomeFor(caseSummary.status);
  const failureCategory =
    outcome === 'failed'
      ? classifyAutomationFailure(errors) || caseSummary.failureCategory || ''
      : '';
  const locator = run?.locator || {
    measured: false,
    resolvedHits: 0,
    primaryHits: 0,
    fallbackHits: 0,
    unresolved: 0,
  };
  return {
    id: `${batch.id}:${caseSummary.automationCaseId}:${caseSummary.runId || ''}`,
    automationCaseId: caseSummary.automationCaseId,
    title: snapshot.title || caseSummary.title || caseSummary.automationCaseId,
    batchId: batch.id,
    rootBatchId: batch.rootBatchId || batch.id,
    parentBatchId: batch.parentBatchId || '',
    generation: finiteInt(batch.generation),
    runKind: batch.runKind || (batch.retryOfBatchId ? 'failed_retry' : 'standard'),
    runId: caseSummary.runId || '',
    status: caseSummary.status,
    outcome,
    failureCategory,
    startedAt: run?.startedAt || batch.createdAt || '',
    finishedAt: run?.finishedAt || batch.updatedAt || batch.createdAt || '',
    durationMs: finiteInt(caseSummary.durationMs),
    reportUrl: caseSummary.reportUrl || '',
    error: redactOperationalText(errors.join('\n')),
    selfHeal: { count: finiteInt(run?.selfHeal?.count) },
    selfHealEvents: Array.isArray(run?.selfHeal?.events)
      ? run.selfHeal.events.filter((event) => event && typeof event === 'object')
      : [],
    locator: {
      measured: locator.measured === true,
      resolvedHits: finiteInt(locator.resolvedHits),
      primaryHits: finiteInt(locator.primaryHits),
      fallbackHits: finiteInt(locator.fallbackHits),
      unresolved: finiteInt(locator.unresolved),
    },
    projectId: snapshot.projectId || caseSummary.projectId || '',
    roleId: snapshot.roleKey || caseSummary.roleId || '',
    environment: snapshot.environment || caseSummary.environment || '',
    version: snapshot.version || caseSummary.version || '',
    iterationFile: snapshot.iterationFile || '',
    tag: snapshot.tag || '',
    summary,
  };
}

export function loadAutomationExecutionRecords(root, options = {}) {
  const includeReview = options.includeReview === true;
  const runMap = new Map(listAutomationProjectRuns(root).map((run) => [run.id, run]));
  const records = [];
  const batches = listBatches(root);
  for (const batch of batches) {
    const runKind = batch.runKind || (batch.retryOfBatchId ? 'failed_retry' : 'standard');
    if (!includeReview && runKind === 'review') continue;
    const summary = batchSummary(root, batch);
    for (const item of summary.cases || []) {
      if (!TERMINAL_CASE_STATUSES.has(item.status)) continue;
      const run = item.runId ? runMap.get(item.runId) || null : null;
      records.push(recordFromBatch(root, batch, summary, item, run));
    }
  }
  records.push(...loadPlatformExecutionRecords(root, { includeReview: includeReview }));
  return records.sort((left, right) =>
    String(left.finishedAt).localeCompare(String(right.finishedAt)),
  );
}

function durationStats(records) {
  const values = records
    .filter((record) => record.outcome !== 'skipped')
    .map((record) => finiteInt(record.durationMs))
    .sort((left, right) => left - right);
  if (!values.length) return { totalMs: 0, averageMs: 0, p95Ms: 0, maxMs: 0 };
  const totalMs = values.reduce((sum, value) => sum + value, 0);
  const p95Index = Math.max(0, Math.ceil(values.length * 0.95) - 1);
  return {
    totalMs,
    averageMs: Math.round(totalMs / values.length),
    p95Ms: values[p95Index],
    maxMs: values[values.length - 1],
  };
}

export function computeFlakyMetrics(records = [], options = {}) {
  const windowSize = Math.max(1, Math.min(100, finiteInt(options.windowSize, DEFAULT_WINDOW_SIZE)));
  const sinceMs = options.since ? new Date(options.since).getTime() : Number.NEGATIVE_INFINITY;
  const untilMs = options.until ? new Date(options.until).getTime() : Number.POSITIVE_INFINITY;
  const filtered = [...records]
    .filter((record) => {
      const time = new Date(record.finishedAt || record.startedAt || 0).getTime();
      return Number.isFinite(time) && time >= sinceMs && time <= untilMs;
    })
    .sort((left, right) => String(left.finishedAt).localeCompare(String(right.finishedAt)));
  const window = filtered.slice(-windowSize);
  const passed = window.filter((record) => record.outcome === 'passed').length;
  const failed = window.filter((record) => record.outcome === 'failed').length;
  const skipped = window.filter((record) => record.outcome === 'skipped').length;
  const executed = passed + failed;
  const effective = window.filter((record) => ['passed', 'failed'].includes(record.outcome));
  let transitions = 0;
  for (let index = 1; index < effective.length; index += 1) {
    if (effective[index - 1].outcome !== effective[index].outcome) transitions += 1;
  }
  const transitionRate = effective.length > 1 ? transitions / (effective.length - 1) : 0;
  const mixedScore =
    executed > 0 && passed > 0 && failed > 0 ? (2 * Math.min(passed, failed)) / executed : 0;
  const flakeScore = mixedScore ? round((mixedScore + transitionRate) / 2) : 0;
  let classification = 'no_history';
  if (window.length) {
    if (executed < 2) classification = 'insufficient';
    else if (passed === 0) classification = 'broken';
    else if (failed === 0) classification = 'stable';
    else classification = 'flaky';
  }
  const failureCategories = {};
  for (const record of window) {
    if (record.outcome !== 'failed') continue;
    const category = record.failureCategory || 'unknown';
    failureCategories[category] = (failureCategories[category] || 0) + 1;
  }
  const measuredLocatorRuns = window.filter(
    (record) => record.outcome !== 'skipped' && record.locator?.measured === true,
  );
  const locator = {
    measuredRuns: measuredLocatorRuns.length,
    coverageRate: executed ? round(measuredLocatorRuns.length / executed) : 0,
    resolvedHits: measuredLocatorRuns.reduce(
      (sum, record) => sum + finiteInt(record.locator.resolvedHits),
      0,
    ),
    primaryHits: measuredLocatorRuns.reduce(
      (sum, record) => sum + finiteInt(record.locator.primaryHits),
      0,
    ),
    fallbackHits: window.reduce((sum, record) => sum + finiteInt(record.locator?.fallbackHits), 0),
    unresolved: window.reduce((sum, record) => sum + finiteInt(record.locator?.unresolved), 0),
    selfHealEvents: window.reduce((sum, record) => sum + finiteInt(record.selfHeal?.count), 0),
    locatorFailures: window.filter((record) => record.failureCategory === 'locator').length,
  };
  return {
    version: FLAKY_METRICS_VERSION,
    windowSize,
    samples: window.length,
    executed,
    passed,
    failed,
    skipped,
    passRate: executed ? round(passed / executed) : 0,
    failureRate: executed ? round(failed / executed) : 0,
    transitions,
    transitionRate: round(transitionRate),
    flakeScore,
    classification,
    confidence: executed >= 10 ? 'high' : executed >= 5 ? 'medium' : 'low',
    duration: durationStats(window),
    locator,
    failureCategories,
    firstRunAt: window[0]?.finishedAt || '',
    lastRunAt: window[window.length - 1]?.finishedAt || '',
  };
}

function suggestedTestId(automationCaseId, stepId) {
  const raw = `${automationCaseId}-${stepId}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `lantern-${raw || 'element'}`.slice(0, 64).replace(/-+$/g, '');
}

export function buildSelfHealSuggestions(records = [], options = {}) {
  const threshold = Math.max(2, Math.min(100, finiteInt(options.threshold, 2)));
  const groups = new Map();
  for (const record of records) {
    for (const event of Array.isArray(record.selfHealEvents) ? record.selfHealEvents : []) {
      if (!event?.primary || !event?.selected) continue;
      const stepId = clean(event.stepId, 80) || 'step';
      const key = [record.automationCaseId, stepId, JSON.stringify(event.primary)].join('|');
      const current = groups.get(key) || {
        automationCaseId: record.automationCaseId,
        title: record.title,
        stepId,
        action: clean(event.action, 40),
        occurrences: 0,
        lastAt: '',
        primary: event.primary,
        selected: event.selected,
        source: clean(event.source, 120),
        stability: clean(event.stability, 40),
      };
      current.occurrences += 1;
      if (String(event.at || record.finishedAt) >= current.lastAt) {
        current.lastAt = String(event.at || record.finishedAt);
        current.primary = event.primary;
        current.selected = event.selected;
        current.source = clean(event.source, 120);
        current.stability = clean(event.stability, 40);
      }
      groups.set(key, current);
    }
  }
  return [...groups.values()]
    .filter((item) => item.occurrences >= threshold)
    .map((item) => {
      const dataTestId = suggestedTestId(item.automationCaseId, item.stepId);
      const accessibleName =
        clean(item.selected?.name, 120) ||
        clean(item.primary?.name, 120) ||
        clean(item.selected?.value, 120) ||
        clean(item.primary?.value, 120) ||
        item.stepId;
      const role = clean(item.selected?.role || item.primary?.role, 40);
      const digest = crypto
        .createHash('sha1')
        .update(`${item.automationCaseId}|${item.stepId}|${JSON.stringify(item.primary)}`)
        .digest('hex')
        .slice(0, 12);
      return {
        id: `suggestion_${digest}`,
        ...item,
        priority: item.occurrences >= 5 ? 'high' : 'medium',
        recommendation: {
          dataTestId,
          role,
          accessibleName,
          summary: `已自动回退 ${item.occurrences} 次；为元素补稳定标识 ${dataTestId}，避免继续依赖当前首选定位器。`,
          accessibility:
            role && accessibleName
              ? `保留显式或隐式 role="${role}" 与可访问名称 "${accessibleName}"，并将 ${dataTestId} 作为优先定位器。`
              : `补充 aria-label="${accessibleName}" 或可见 label，并为元素增加 data-testid="${dataTestId}"。`,
        },
      };
    })
    .sort(
      (left, right) =>
        right.occurrences - left.occurrences ||
        String(right.lastAt).localeCompare(String(left.lastAt)),
    );
}

export function listSelfHealSuggestions(root, raw = {}) {
  const state = readStabilityState(root);
  const records = loadAutomationExecutionRecords(root);
  const automationCaseId = clean(raw.automationCaseId, 200);
  const query = clean(raw.query, 200).toLowerCase();
  const selectedRecords = automationCaseId
    ? records.filter((record) => record.automationCaseId === automationCaseId)
    : records;
  let suggestions = buildSelfHealSuggestions(selectedRecords, {
    threshold: raw.threshold,
  });
  if (query) {
    suggestions = suggestions.filter(
      (item) =>
        item.automationCaseId.toLowerCase().includes(query) ||
        item.stepId.toLowerCase().includes(query) ||
        item.title.toLowerCase().includes(query),
    );
  }
  const limit = Math.max(1, Math.min(100, finiteInt(raw.limit, 20) || 20));
  const offset = finiteInt(raw.offset, 0);
  const items = suggestions.slice(offset, offset + limit);
  return {
    revision: state.revision,
    suggestions: items,
    total: suggestions.length,
    limit,
    offset,
    nextOffset: offset + items.length < suggestions.length ? offset + items.length : null,
  };
}

function caseScopes(records) {
  const groups = new Map();
  for (const record of records) {
    const key = [
      record.projectId || 'unassigned',
      record.roleId || 'anonymous',
      record.environment || 'default',
      record.version || 'unversioned',
    ].join('|');
    const current = groups.get(key) || {
      projectId: record.projectId,
      roleId: record.roleId,
      environment: record.environment,
      version: record.version,
      records: [],
    };
    current.records.push(record);
    groups.set(key, current);
  }
  return [...groups.values()]
    .map((group) => ({
      projectId: group.projectId,
      roleId: group.roleId,
      environment: group.environment,
      version: group.version,
      metrics: computeFlakyMetrics(group.records, { windowSize: 20 }),
    }))
    .sort(
      (left, right) =>
        right.metrics.samples - left.metrics.samples ||
        String(right.metrics.lastRunAt).localeCompare(String(left.metrics.lastRunAt)),
    )
    .slice(0, 10);
}

function reviewStatus(task, attempts) {
  if (task.decision || task.status === 'closed') return 'closed';
  if (
    attempts.some(
      (attempt) =>
        ['creating', 'pending', 'running', 'rerun_pending'].includes(attempt.status) &&
        attempt.status !== 'error',
    )
  ) {
    return 'rerun_pending';
  }
  return attempts.length ? 'needs_manual_review' : 'open';
}

function reviewAttemptView(root, task, rawAttempt) {
  if (rawAttempt.platformRunId) {
    let run;
    try {
      run = getPlatformRun(root, rawAttempt.platformRunId);
    } catch {
      return {
        ...rawAttempt,
        status: rawAttempt.status === 'creating' ? 'error' : 'missing',
        outcome: '',
        error: '平台复核运行不存在',
      };
    }
    const terminal = [
      'passed',
      'failed',
      'blocked',
      'cancelled',
      'interrupted',
      'pending_confirmation',
    ].includes(run.status);
    return {
      ...rawAttempt,
      status: terminal
        ? 'completed'
        : ['queued', 'running', 'cancelling'].includes(run.status)
          ? 'pending'
          : 'pending',
      outcome: terminal
        ? run.status === 'passed'
          ? 'passed'
          : run.status === 'failed'
            ? 'failed'
            : 'incomplete'
        : '',
      runId: run.id,
      platformRunId: run.id,
      platformStatus: run.status,
      reportUrl: '',
      durationMs: finiteInt(run.durationMs),
      error: redactOperationalText(run.error || ''),
      finishedAt: run.finishedAt || '',
    };
  }
  const batch = rawAttempt.batchId ? readBatch(root, rawAttempt.batchId) : null;
  if (!batch) {
    return {
      ...rawAttempt,
      status: rawAttempt.status === 'creating' ? 'error' : 'missing',
      outcome: '',
      error: rawAttempt.status === 'creating' ? '复核批次未成功登记' : '复核批次不存在',
    };
  }
  if (!FINAL_BATCH_STATUSES.has(batch.status)) {
    return {
      ...rawAttempt,
      status: ['pending', 'running'].includes(batch.status) ? batch.status : 'pending',
      outcome: '',
      error: batch.error || '',
    };
  }
  const summary = batchSummary(root, batch);
  const item = summary.cases.find((entry) => entry.automationCaseId === task.automationCaseId);
  const outcome =
    item && TERMINAL_CASE_STATUSES.has(item.status) ? outcomeFor(item.status) : 'incomplete';
  return {
    ...rawAttempt,
    status: 'completed',
    outcome,
    runId: item?.runId || '',
    reportUrl: item?.reportUrl || '',
    durationMs: finiteInt(item?.durationMs),
    error: redactOperationalText(item?.error || batch.error || ''),
    finishedAt: batch.updatedAt || batch.createdAt || '',
    batchStatus: batch.status,
  };
}

function reviewView(root, task) {
  const attempts = (Array.isArray(task.attempts) ? task.attempts : []).map((attempt) =>
    reviewAttemptView(root, task, attempt),
  );
  const status = reviewStatus(task, attempts);
  const pending = attempts.some((attempt) =>
    ['creating', 'pending', 'running'].includes(attempt.status),
  );
  const passed = attempts.filter((attempt) => attempt.outcome === 'passed').length;
  const failed = attempts.filter((attempt) => attempt.outcome === 'failed').length;
  const incomplete = attempts.filter((attempt) => attempt.outcome === 'incomplete').length;
  const maxReruns = Math.max(1, Math.min(5, finiteInt(task.maxReruns, 2)));
  return {
    ...task,
    maxReruns,
    attempts,
    rerunsUsed: attempts.length,
    rerunsRemaining: Math.max(0, maxReruns - attempts.length),
    status,
    pending,
    canRerun: status !== 'closed' && !pending && attempts.length < maxReruns,
    canDecide: !pending,
    rerunSummary: {
      total: attempts.length,
      passed,
      failed,
      incomplete,
      pending: attempts.filter((attempt) =>
        ['creating', 'pending', 'running'].includes(attempt.status),
      ).length,
    },
    nextAction:
      status === 'closed'
        ? '复核已完成'
        : pending
          ? '等待复核批次结束'
          : attempts.length
            ? '人工核对原始失败与重跑证据并给出结论'
            : '按上限触发受控重跑，或直接人工判断',
  };
}

function findTask(state, id) {
  const task = state.reviews.find((item) => item.id === id);
  if (!task) fail('复核任务不存在', 404, 'REVIEW_NOT_FOUND');
  return task;
}

function compactMetrics(metrics) {
  return {
    classification: metrics.classification,
    confidence: metrics.confidence,
    samples: metrics.samples,
    executed: metrics.executed,
    passed: metrics.passed,
    failed: metrics.failed,
    skipped: metrics.skipped,
    passRate: metrics.passRate,
    failureRate: metrics.failureRate,
    flakeScore: metrics.flakeScore,
    transitions: metrics.transitions,
    duration: metrics.duration,
    locator: metrics.locator,
    failureCategories: metrics.failureCategories,
    firstRunAt: metrics.firstRunAt,
    lastRunAt: metrics.lastRunAt,
  };
}

function caseRows(root, records, state, options = {}) {
  const byCase = new Map();
  for (const record of records) {
    const list = byCase.get(record.automationCaseId) || [];
    list.push(record);
    byCase.set(record.automationCaseId, list);
  }
  const links = new Map(
    readAutomationLinks(root).items.map((item) => [item.automationCaseId, item]),
  );
  const ids = new Set([
    ...byCase.keys(),
    ...Object.keys(state.cases || {}),
    ...state.reviews.map((item) => item.automationCaseId),
  ]);
  const windowSize = Math.max(1, Math.min(100, finiteInt(options.windowSize, DEFAULT_WINDOW_SIZE)));
  const rows = [];
  for (const automationCaseId of ids) {
    const allRecords = byCase.get(automationCaseId) || [];
    const metrics = computeFlakyMetrics(allRecords, {
      windowSize,
      since: options.since,
      until: options.until,
    });
    const latest = allRecords[allRecords.length - 1] || null;
    const link = links.get(automationCaseId);
    const governance = state.cases?.[automationCaseId] || null;
    const reviews = state.reviews.filter((item) => item.automationCaseId === automationCaseId);
    const activeReviews = reviews.map((task) => reviewView(root, task));
    rows.push({
      automationCaseId,
      title: latest?.title || link?.title || governance?.title || automationCaseId,
      projectId: latest?.projectId || link?.projectId || '',
      projectName: link?.projectName || '',
      roleId: latest?.roleId || link?.actorRoleId || '',
      environment: latest?.environment || '',
      version: latest?.version || link?.iteration || '',
      iterationFile: latest?.iterationFile || link?.iterationFile || '',
      classification: metrics.classification,
      metrics,
      scopes: caseScopes(allRecords),
      isolated: governance?.isolated === true,
      isolationHistory: Array.isArray(governance?.history) ? governance.history : [],
      isolation:
        governance?.isolated === true
          ? {
              isolated: true,
              category: governance.category,
              reason: governance.reason,
              note: governance.note || '',
              isolatedAt: governance.isolatedAt || '',
              evidence: governance.evidence || null,
              history: Array.isArray(governance.history) ? governance.history : [],
            }
          : null,
      reviews: activeReviews,
      openReviewCount: activeReviews.filter((item) => item.status !== 'closed').length,
      selfHealSuggestions: buildSelfHealSuggestions(allRecords),
      history: allRecords.slice(-50).reverse().map(compactRecord),
      trend: allRecords.slice(-50).map((record) => ({
        batchId: record.batchId,
        runId: record.runId,
        status: record.outcome,
        finishedAt: record.finishedAt,
        durationMs: record.durationMs,
        locatorResolved: record.locator.measured ? record.locator.resolvedHits : null,
        selfHealed: record.selfHeal.count,
      })),
      latest,
    });
  }
  return rows;
}

function sortFlakyRows(rows) {
  const rank = {
    isolated: 0,
    flaky: 1,
    broken: 2,
    insufficient: 3,
    stable: 4,
    no_history: 5,
  };
  return rows.sort((left, right) => {
    const leftRank = left.isolated ? rank.isolated : (rank[left.classification] ?? 9);
    const rightRank = right.isolated ? rank.isolated : (rank[right.classification] ?? 9);
    if (leftRank !== rightRank) return leftRank - rightRank;
    if (right.metrics.flakeScore !== left.metrics.flakeScore) {
      return right.metrics.flakeScore - left.metrics.flakeScore;
    }
    return String(right.metrics.lastRunAt).localeCompare(String(left.metrics.lastRunAt));
  });
}

function filterRows(rows, raw) {
  const query = clean(raw.query, 200).toLowerCase();
  const classification = clean(raw.classification, 40);
  const projectId = clean(raw.projectId, 160);
  const environment = clean(raw.environment, 80);
  const version = clean(raw.version, 500);
  const isolatedFilter =
    raw.isolated === true || raw.isolated === 'true'
      ? true
      : raw.isolated === false || raw.isolated === 'false'
        ? false
        : null;
  return rows.filter(
    (row) =>
      (!query ||
        row.automationCaseId.toLowerCase().includes(query) ||
        row.title.toLowerCase().includes(query)) &&
      (!classification || row.classification === classification) &&
      (!projectId || row.projectId === projectId) &&
      (!environment || row.environment === environment) &&
      (!version || row.version === version) &&
      (isolatedFilter === null || row.isolated === isolatedFilter),
  );
}

export function listAutomationStability(root, raw = {}) {
  const state = readStabilityState(root);
  const records = loadAutomationExecutionRecords(root);
  const rows = sortFlakyRows(
    filterRows(
      caseRows(root, records, state, {
        since: raw.since,
        until: raw.until,
        windowSize: raw.windowSize,
      }),
      raw,
    ),
  );
  const limit = Math.max(1, Math.min(100, finiteInt(raw.limit, 20) || 20));
  const offset = finiteInt(raw.offset, 0);
  const items = rows.slice(offset, offset + limit);
  const count = (classification) =>
    rows.filter((row) => row.classification === classification).length;
  return {
    revision: state.revision,
    cases: items,
    total: rows.length,
    limit,
    offset,
    nextOffset: offset + items.length < rows.length ? offset + items.length : null,
    summary: {
      total: rows.length,
      isolated: rows.filter((row) => row.isolated).length,
      flaky: count('flaky'),
      broken: count('broken'),
      insufficient: count('insufficient'),
      stable: count('stable'),
      noHistory: count('no_history'),
      needsReview: rows.filter((row) => row.openReviewCount > 0).length,
    },
  };
}

export function getAutomationStability(root, automationCaseId) {
  const id = clean(automationCaseId, 200);
  if (!id) fail('缺少 automationCaseId');
  const state = readStabilityState(root);
  const records = loadAutomationExecutionRecords(root);
  const row = sortFlakyRows(caseRows(root, records, state)).find(
    (item) => item.automationCaseId === id,
  );
  if (!row) fail('没有找到该自动化用例的执行历史或治理记录', 404);
  return { revision: state.revision, case: row };
}

function defaultIsolationCategory(metrics) {
  if (metrics.locator.selfHealEvents || metrics.locator.locatorFailures) return 'locator';
  if (metrics.failureCategories.environment) return 'environment';
  if (metrics.failureCategories.test_data) return 'data';
  if (metrics.classification === 'flaky') return 'flaky';
  return 'unknown';
}

function evidenceFor(records, metrics, raw) {
  const requested = new Set(
    (Array.isArray(raw.evidenceBatchIds) ? raw.evidenceBatchIds : [])
      .map((item) => clean(item, 120))
      .filter(Boolean),
  );
  const owned = new Set(records.map((record) => record.batchId));
  const missing = [...requested].filter((batchId) => !owned.has(batchId));
  if (missing.length) {
    fail(`证据批次不属于该自动化用例：${missing.join('、')}`, 422);
  }
  const selected = requested.size
    ? records.filter((record) => requested.has(record.batchId))
    : records.slice(-10);
  return {
    metrics: compactMetrics(metrics),
    batchIds: [...new Set(selected.map((record) => record.batchId))],
    runIds: [...new Set(selected.map((record) => record.runId).filter(Boolean))],
    runs: selected.map(compactRecord),
  };
}

export function isolateAutomationCase(root, automationCaseId, raw = {}) {
  const id = clean(automationCaseId, 200);
  const state = readStabilityState(root);
  const records = loadAutomationExecutionRecords(root).filter(
    (record) => record.automationCaseId === id,
  );
  const row = caseRows(root, records, state).find((item) => item.automationCaseId === id);
  if (!row) fail('自动化用例不存在或没有执行历史', 404);
  const reason = clean(raw.reason, 500);
  if (!reason) fail('隔离必须填写原因');
  const category = STABILITY_CATEGORIES.includes(raw.category)
    ? raw.category
    : defaultIsolationCategory(row.metrics);
  const evidence = evidenceFor(records, row.metrics, raw);
  const next = mutateStabilityState(root, raw.expectedRevision, (draft) => {
    const previous = draft.cases[id] || {
      automationCaseId: id,
      title: row.title,
      history: [],
    };
    const history = Array.isArray(previous.history) ? previous.history.slice() : [];
    if (previous.isolated) {
      history.push({
        category: previous.category,
        reason: previous.reason,
        note: previous.note || '',
        isolatedAt: previous.isolatedAt || '',
        releasedAt: previous.releasedAt || '',
        releaseReason: previous.releaseReason || '',
      });
    }
    draft.cases[id] = {
      ...previous,
      automationCaseId: id,
      title: row.title,
      isolated: true,
      category,
      reason,
      note: clean(raw.note, 1000),
      isolatedAt: new Date().toISOString(),
      isolatedBy: clean(raw.actor, 120) || 'user',
      releasedAt: '',
      releaseReason: '',
      evidence,
      history: history.slice(-20),
    };
    return draft;
  });
  return {
    revision: next.revision,
    case: getAutomationStability(root, id).case,
  };
}

export function releaseAutomationCase(root, automationCaseId, raw = {}) {
  const id = clean(automationCaseId, 200);
  const releaseReason = clean(raw.reason, 500);
  if (!releaseReason) fail('解除隔离必须填写原因');
  const next = mutateStabilityState(root, raw.expectedRevision, (draft) => {
    const current = draft.cases[id];
    if (!current?.isolated) fail('自动化用例当前没有隔离', 409, 'CASE_NOT_ISOLATED');
    const releasedAt = new Date().toISOString();
    const releasedBy = clean(raw.actor, 120) || 'user';
    const history = Array.isArray(current.history) ? current.history.slice() : [];
    history.push({
      category: current.category,
      reason: current.reason,
      note: current.note || '',
      isolatedAt: current.isolatedAt || '',
      releasedAt,
      releasedBy,
      releaseReason,
    });
    draft.cases[id] = {
      ...current,
      isolated: false,
      releasedAt,
      releasedBy,
      releaseReason,
      history: history.slice(-20),
    };
    return draft;
  });
  return {
    revision: next.revision,
    case: getAutomationStability(root, id).case,
  };
}

export function isolatedCaseGate(root, ids, options = {}) {
  if (options.allow === true || options.runKind === 'review') return [];
  const wanted = new Set((Array.isArray(ids) ? ids : []).map((item) => String(item || '')));
  const state = readStabilityState(root);
  return Object.values(state.cases || {})
    .filter((item) => item?.isolated === true && wanted.has(item.automationCaseId))
    .map((item) => ({
      automationCaseId: item.automationCaseId,
      category: item.category || 'unknown',
      reason: item.reason || '',
    }));
}

export function listStabilityReviews(root, raw = {}) {
  const state = readStabilityState(root);
  const automationCaseId = clean(raw.automationCaseId, 200);
  const status = clean(raw.status, 40);
  let reviews = state.reviews
    .filter((task) => !automationCaseId || task.automationCaseId === automationCaseId)
    .map((task) => reviewView(root, task))
    .filter((task) => !status || task.status === status);
  reviews = reviews.sort((left, right) =>
    String(right.updatedAt || right.createdAt).localeCompare(
      String(left.updatedAt || left.createdAt),
    ),
  );
  const limit = Math.max(1, Math.min(100, finiteInt(raw.limit, 20) || 20));
  const offset = finiteInt(raw.offset, 0);
  const items = reviews.slice(offset, offset + limit);
  return {
    revision: state.revision,
    reviews: items,
    total: reviews.length,
    limit,
    offset,
    nextOffset: offset + items.length < reviews.length ? offset + items.length : null,
  };
}

export function getStabilityReview(root, id) {
  const state = readStabilityState(root);
  const task = findTask(state, clean(id, 120));
  return { revision: state.revision, review: reviewView(root, task) };
}

export function createStabilityReview(root, raw = {}) {
  const automationCaseId = clean(raw.automationCaseId, 200);
  if (!automationCaseId) fail('缺少 automationCaseId');
  const reason = clean(raw.reason, 500);
  if (!reason) fail('创建复核任务必须填写原因');
  const state = readStabilityState(root);
  const idempotencyKey = clean(raw.idempotencyKey, 120);
  if (idempotencyKey) {
    const existing = state.reviews.find((task) => task.idempotencyKey === idempotencyKey);
    if (existing) {
      return {
        revision: state.revision,
        review: reviewView(root, existing),
        duplicate: true,
      };
    }
  }
  const records = loadAutomationExecutionRecords(root).filter(
    (record) => record.automationCaseId === automationCaseId,
  );
  const failed = records.filter((record) => record.outcome === 'failed');
  if (!failed.length) fail('该自动化用例没有失败历史，不需要创建复核任务', 409);
  const active = state.reviews.find(
    (task) =>
      task.automationCaseId === automationCaseId && !task.decision && task.status !== 'closed',
  );
  if (active) fail('该自动化用例已有未关闭的复核任务', 409, 'REVIEW_ALREADY_OPEN');
  const metrics = computeFlakyMetrics(records);
  const baselineRecord = failed[failed.length - 1];
  const maxRerunsInput = Number(raw.maxReruns);
  const maxReruns = Number.isFinite(maxRerunsInput)
    ? Math.max(1, Math.min(5, Math.trunc(maxRerunsInput)))
    : 2;
  const now = new Date().toISOString();
  const task = {
    id: `review_${crypto.randomUUID()}`,
    automationCaseId,
    title: baselineRecord.title,
    status: 'open',
    reason,
    note: clean(raw.note, 1000),
    createdAt: now,
    updatedAt: now,
    createdBy: clean(raw.actor, 120) || 'user',
    idempotencyKey,
    maxReruns,
    attempts: [],
    decision: '',
    decisionNote: '',
    decidedAt: '',
    environment: baselineRecord.environment || '',
    baseline: {
      batchId: baselineRecord.batchId,
      rootBatchId: baselineRecord.rootBatchId,
      runId: baselineRecord.runId,
      status: baselineRecord.outcome,
      failureCategory: baselineRecord.failureCategory || '',
      finishedAt: baselineRecord.finishedAt,
      metrics: compactMetrics(metrics),
      evidence: compactRecord(baselineRecord),
    },
  };
  const next = mutateStabilityState(root, raw.expectedRevision, (draft) => {
    draft.reviews.push(task);
    return draft;
  });
  return {
    revision: next.revision,
    review: reviewView(root, task),
  };
}

export async function triggerStabilityReviewRerun(root, id, raw = {}) {
  const state = readStabilityState(root);
  const task = findTask(state, clean(id, 120));
  const current = reviewView(root, task);
  const idempotencyKey =
    clean(raw.idempotencyKey, 120) || `stability-review:${task.id}:${current.rerunsUsed + 1}`;
  const existingAttempt = task.attempts.find(
    (attempt) => attempt.idempotencyKey === idempotencyKey,
  );
  if (existingAttempt?.batchId) {
    const batch = readBatch(root, existingAttempt.batchId);
    if (batch) {
      return {
        revision: state.revision,
        review: reviewView(root, task),
        batch,
        duplicate: true,
      };
    }
  }
  if (existingAttempt?.platformRunId) {
    try {
      const platformRun = getPlatformRun(root, existingAttempt.platformRunId);
      return {
        revision: state.revision,
        review: reviewView(root, task),
        platformRun,
        duplicate: true,
      };
    } catch {
      // 平台运行记录缺失时按新的复核重跑处理。
    }
  }
  if (current.status === 'closed') fail('复核任务已关闭，不能继续重跑', 409);
  if (current.pending) fail('已有复核重跑批次正在排队或运行', 409, 'REVIEW_RERUN_PENDING');
  if (current.rerunsUsed >= current.maxReruns) {
    fail(
      `复核任务已达到重跑上限（${current.maxReruns} 次），请人工判定`,
      409,
      'REVIEW_RERUN_LIMIT',
    );
  }
  if (!Number.isInteger(Number(raw.expectedRevision))) {
    fail('触发复核重跑必须携带 expectedRevision');
  }
  const attemptNo = current.rerunsUsed + 1;
  const reserved = mutateStabilityState(root, raw.expectedRevision, (draft) => {
    const target = findTask(draft, task.id);
    const view = reviewView(root, target);
    if (view.pending || view.status === 'closed' || view.rerunsUsed >= view.maxReruns) {
      fail('复核任务状态已变化，请重新读取', 409);
    }
    if (target.attempts.some((attempt) => attempt.idempotencyKey === idempotencyKey)) {
      fail('相同幂等键已存在', 409, 'IDEMPOTENCY_CONFLICT');
    }
    target.attempts.push({
      attempt: attemptNo,
      idempotencyKey,
      batchId: '',
      platformRunId: '',
      status: 'creating',
      triggeredAt: new Date().toISOString(),
      triggeredBy: clean(raw.actor, 120) || 'user',
    });
    target.status = 'rerun_pending';
    target.updatedAt = new Date().toISOString();
    return draft;
  });
  const isPlatform = task.automationCaseId.startsWith('platform:');
  if (isPlatform) {
    const { rerunPlatformRunForReview } = await import('../uiauto-explorer/platform-runs.mjs');
    try {
      const rerun = rerunPlatformRunForReview(root, task.baseline.evidence?.platformRunId, {
        idempotencyKey,
        reviewTaskId: task.id,
      });
      const updated = mutateStabilityState(root, reserved.revision, (draft) => {
        const target = findTask(draft, task.id);
        const attempt = target.attempts.find((item) => item.idempotencyKey === idempotencyKey);
        if (attempt) {
          attempt.platformRunId = rerun.run.id;
          attempt.queueTaskId = rerun.run.queueTaskId || '';
          attempt.status = 'pending';
        }
        return draft;
      });
      return {
        revision: updated.revision,
        review: reviewView(root, findTask(updated, task.id)),
        platformRun: rerun.run,
        duplicate: rerun.duplicate,
      };
    } catch (error) {
      try {
        mutateStabilityState(root, reserved.revision, (draft) => {
          const target = findTask(draft, task.id);
          target.attempts = target.attempts.filter(
            (attempt) => attempt.idempotencyKey !== idempotencyKey,
          );
          target.status = target.attempts.length ? 'needs_manual_review' : 'open';
          target.updatedAt = new Date().toISOString();
          return draft;
        });
      } catch {
        // 保留原来的平台创建错误。
      }
      throw error;
    }
  }
  const { getBatch, startBatch, stopBatch } = await import('./service.mjs');
  let batch;
  try {
    batch = startBatch(
      root,
      {
        automationCaseIds: [task.automationCaseId],
        env: task.environment || '',
        idempotencyKey,
        includeIsolated: true,
      },
      {
        runKind: 'review',
        parentBatchId: task.baseline.batchId || '',
        rootBatchId: task.baseline.rootBatchId || task.baseline.batchId || '',
        retryOfBatchId: task.baseline.batchId || '',
        generation: 1,
        reviewTaskId: task.id,
        reviewAttempt: attemptNo,
      },
    );
  } catch (error) {
    try {
      mutateStabilityState(root, reserved.revision, (draft) => {
        const target = findTask(draft, task.id);
        target.attempts = target.attempts.filter(
          (attempt) => attempt.idempotencyKey !== idempotencyKey,
        );
        target.status = target.attempts.length ? 'needs_manual_review' : 'open';
        target.updatedAt = new Date().toISOString();
        return draft;
      });
    } catch {
      // 原始启动错误更重要；创建占位会在下一次读取时明确显示为 error。
    }
    throw error;
  }
  let nextRevision = reserved.revision;
  try {
    const committed = mutateStabilityState(root, reserved.revision, (draft) => {
      const target = findTask(draft, task.id);
      const attempt = target.attempts.find((item) => item.idempotencyKey === idempotencyKey);
      if (!attempt) fail('复核重跑占位记录不存在', 409);
      attempt.batchId = batch.id;
      attempt.status = 'pending';
      attempt.batchCreatedAt = batch.createdAt || '';
      target.status = 'rerun_pending';
      target.updatedAt = new Date().toISOString();
      return draft;
    });
    nextRevision = committed.revision;
  } catch (error) {
    try {
      stopBatch(root, batch.id);
    } catch {
      // 保留原始治理版本冲突。
    }
    throw error;
  }
  const latest = readStabilityState(root);
  return {
    revision: nextRevision || latest.revision,
    review: reviewView(root, findTask(latest, task.id)),
    batch: getBatch(root, batch.id),
  };
}

export function decideStabilityReview(root, id, raw = {}) {
  const decision = clean(raw.decision, 40);
  if (!REVIEW_DECISIONS.has(decision)) {
    fail('复核结论必须是 flaky / defect / environment / inconclusive');
  }
  const note = clean(raw.note, 2000);
  if (!note) fail('给出复核结论前必须填写依据');
  const next = mutateStabilityState(root, raw.expectedRevision, (draft) => {
    const task = findTask(draft, clean(id, 120));
    const view = reviewView(root, task);
    if (view.pending) fail('复核重跑尚未结束，不能提交结论', 409, 'REVIEW_RERUN_PENDING');
    task.decision = decision;
    task.decisionNote = note;
    task.decidedAt = new Date().toISOString();
    task.decidedBy = clean(raw.actor, 120) || 'user';
    task.status = 'closed';
    task.updatedAt = new Date().toISOString();
    return draft;
  });
  return {
    revision: next.revision,
    review: getStabilityReview(root, id).review,
  };
}
