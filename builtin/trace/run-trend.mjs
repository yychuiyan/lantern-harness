export const RUN_TREND_VERSION = 1;

function outcome(bundle) {
  const status = String(bundle?.resultStatus || '');
  if (status === '通过') return 'passed';
  if (status === '不通过') return 'failed';
  if (status === '阻塞') return 'blocked';
  return 'pending';
}

function dimensions(bundle) {
  return {
    projectId: String(bundle?.manifest?.inputs?.projectId || 'unknown'),
    casePath: String(bundle?.manifest?.inputs?.casePath || '(goal)'),
    packageVersion: String(bundle?.manifest?.code?.packageVersion || 'unknown'),
    environment: String(bundle?.manifest?.environment?.name || 'unknown'),
    model: String(bundle?.manifest?.model?.model || 'unknown'),
  };
}

function matchesFilters(bundle, filters = {}) {
  const item = dimensions(bundle);
  return ['projectId', 'casePath', 'packageVersion', 'environment', 'model'].every(
    (key) => !filters[key] || item[key] === String(filters[key]),
  );
}

function emptyAggregate() {
  return {
    runs: 0,
    passed: 0,
    failed: 0,
    blocked: 0,
    pending: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCost: 0,
    modelLatencyMs: 0,
    toolDurationMs: 0,
    retries: 0,
    failureCategories: {},
  };
}

function addAggregate(target, bundle) {
  const usage = bundle?.diagnostics?.usage || {};
  target.runs += 1;
  target[outcome(bundle)] += 1;
  target.inputTokens += Number(usage.inputTokens) || 0;
  target.outputTokens += Number(usage.outputTokens) || 0;
  target.estimatedCost += Number(usage.estimatedCost) || 0;
  target.modelLatencyMs += Number(usage.totalModelLatencyMs) || 0;
  target.toolDurationMs += Number(usage.totalToolDurationMs) || 0;
  target.retries += Number(usage.retries) || 0;
  const category = String(bundle?.diagnostics?.failure?.category || 'unknown');
  target.failureCategories[category] = (target.failureCategories[category] || 0) + 1;
}

function finalize(aggregate) {
  const completed = aggregate.passed + aggregate.failed + aggregate.blocked;
  return {
    ...aggregate,
    estimatedCost: Number(aggregate.estimatedCost.toFixed(6)),
    passRate: completed ? Math.round((aggregate.passed / completed) * 1000) / 10 : 0,
  };
}

export function summarizeRunBundles(bundles = [], options = {}) {
  const allowed = ['projectId', 'casePath', 'packageVersion', 'environment', 'model'];
  const groupBy = (Array.isArray(options.groupBy) ? options.groupBy : allowed)
    .map(String)
    .filter((key) => allowed.includes(key));
  const selected = (Array.isArray(bundles) ? bundles : []).filter((bundle) =>
    matchesFilters(bundle, options.filters || {}),
  );
  const total = emptyAggregate();
  const groups = new Map();
  for (const bundle of selected) {
    addAggregate(total, bundle);
    const item = dimensions(bundle);
    const keyObject = Object.fromEntries(
      (groupBy.length ? groupBy : allowed).map((key) => [key, item[key]]),
    );
    const key = JSON.stringify(keyObject);
    const group = groups.get(key) || { key: keyObject, ...emptyAggregate() };
    addAggregate(group, bundle);
    groups.set(key, group);
  }
  return {
    version: RUN_TREND_VERSION,
    groupBy: groupBy.length ? groupBy : allowed,
    totals: finalize(total),
    groups: [...groups.values()]
      .map((group) => ({ ...group, ...finalize(group) }))
      .sort(
        (left, right) =>
          right.runs - left.runs ||
          String(left.key.casePath || '').localeCompare(String(right.key.casePath || '')),
      ),
  };
}
