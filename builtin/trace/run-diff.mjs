export const RUN_DIFF_VERSION = 1;

function valueAt(value, path) {
  return String(path)
    .split('.')
    .reduce((current, key) => (current == null ? undefined : current[key]), value);
}

function manifestChanges(base, current) {
  const paths = [
    'code.packageVersion',
    'code.runtimeVersion',
    'prompt.version',
    'prompt.skillHash',
    'model.model',
    'model.reasoningEffort',
    'environment.name',
    'environment.build',
    'inputs.caseFileHash',
    'inputs.networkRulesHash',
    'inputs.fixtureIds',
  ];
  const changes = [];
  for (const path of paths) {
    const before = valueAt(base?.manifest || {}, path);
    const after = valueAt(current?.manifest || {}, path);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      changes.push({ path, before, after });
    }
  }
  return changes;
}

function usageDiff(base, current) {
  const before = base?.diagnostics?.usage || {};
  const after = current?.diagnostics?.usage || {};
  return {
    rounds: Number(after.rounds || 0) - Number(before.rounds || 0),
    inputTokens: Number(after.inputTokens || 0) - Number(before.inputTokens || 0),
    outputTokens: Number(after.outputTokens || 0) - Number(before.outputTokens || 0),
    estimatedCost: Number(
      (Number(after.estimatedCost || 0) - Number(before.estimatedCost || 0)).toFixed(6),
    ),
    totalModelLatencyMs:
      Number(after.totalModelLatencyMs || 0) - Number(before.totalModelLatencyMs || 0),
    toolCalls: Number(after.toolCalls || 0) - Number(before.toolCalls || 0),
    totalToolDurationMs:
      Number(after.totalToolDurationMs || 0) - Number(before.totalToolDurationMs || 0),
  };
}

function stepSignature(step) {
  return {
    tool: step.tool || '',
    status: step.status || '',
    action: step.action || '',
    ref: step.ref || '',
    assertionStatuses: (step.assertions || []).map((item) => item.status),
    observationCount: (step.observationIds || []).length,
    networkCount: (step.networkSeqs || []).length,
    consoleCount: (step.consoleSeqs || []).length,
    locatorCount: (step.locatorSeqs || []).length,
    recoveryCount: (step.recoverySeqs || []).length,
  };
}

function compareStep(base, current) {
  const before = stepSignature(base);
  const after = stepSignature(current);
  const fields = [];
  for (const key of Object.keys(before)) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
      fields.push({ field: key, before: before[key], after: after[key] });
    }
  }
  return {
    stepId: current.stepId || base.stepId,
    baseStepId: base.stepId || '',
    changed: fields.length > 0,
    fields,
    durationDeltaMs: Number(current.durationMs || 0) - Number(base.durationMs || 0),
    base: before,
    current: after,
  };
}

export function diffRunBundles(base, current) {
  if (!base || !current || base.bundleVersion !== current.bundleVersion) {
    return {
      version: RUN_DIFF_VERSION,
      comparable: false,
      reason: 'Bundle 版本不一致或输入不合法',
      summary: { added: 0, removed: 0, changed: 0, unchanged: 0 },
      manifestChanges: [],
      usage: usageDiff({}, {}),
      steps: { added: [], removed: [], changed: [], unchanged: [] },
      firstDivergence: null,
    };
  }
  const baseSteps = Array.isArray(base.steps) ? base.steps : [];
  const currentSteps = Array.isArray(current.steps) ? current.steps : [];
  const baseById = new Map(baseSteps.map((step, index) => [step.stepId || `#${index}`, step]));
  const currentById = new Map(
    currentSteps.map((step, index) => [step.stepId || `#${index}`, step]),
  );
  const added = [];
  const removed = [];
  const changed = [];
  const unchanged = [];
  for (const [id, step] of currentById) {
    const previous = baseById.get(id);
    if (!previous) {
      added.push({ stepId: id, step: stepSignature(step) });
      continue;
    }
    const compared = compareStep(previous, step);
    if (compared.changed) changed.push(compared);
    else unchanged.push({ stepId: id, durationDeltaMs: compared.durationDeltaMs });
  }
  for (const [id, step] of baseById) {
    if (!currentById.has(id)) removed.push({ stepId: id, step: stepSignature(step) });
  }
  const orderedDiffs = [
    ...added.map((item) => ({
      kind: 'added',
      stepId: item.stepId,
      position: currentSteps.findIndex((step) => step.stepId === item.stepId),
    })),
    ...removed.map((item) => ({
      kind: 'removed',
      stepId: item.stepId,
      position: baseSteps.findIndex((step) => step.stepId === item.stepId),
    })),
    ...changed.map((item) => ({
      kind: 'changed',
      stepId: item.stepId,
      position: currentSteps.findIndex((step) => step.stepId === item.stepId),
    })),
  ].sort((left, right) => left.position - right.position);
  return {
    version: RUN_DIFF_VERSION,
    comparable: true,
    reason: '',
    base: { id: base.id, runId: base.runId, generatedAt: base.generatedAt },
    current: { id: current.id, runId: current.runId, generatedAt: current.generatedAt },
    summary: {
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      unchanged: unchanged.length,
    },
    status: {
      runStatus: { before: base.runStatus || '', after: current.runStatus || '' },
      resultStatus: { before: base.resultStatus || '', after: current.resultStatus || '' },
      failure: {
        before: base.diagnostics?.failure?.category || '',
        after: current.diagnostics?.failure?.category || '',
      },
    },
    manifestChanges: manifestChanges(base, current),
    usage: usageDiff(base, current),
    steps: { added, removed, changed, unchanged },
    firstDivergence: orderedDiffs[0] || null,
  };
}
