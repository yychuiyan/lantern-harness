export const STEP_INDEX_VERSION = 1;

export function buildRunSteps(events = []) {
  const steps = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    const stepId = String(event.stepId || '');
    if (!stepId) continue;
    const step = steps.get(stepId) || {
      stepId,
      tool: '',
      status: 'running',
      action: '',
      ref: '',
      pageId: '',
      frameRef: '',
      callId: '',
      durationMs: 0,
      observationIds: [],
      resourceIds: [],
      networkSeqs: [],
      consoleSeqs: [],
      locatorSeqs: [],
      assertions: [],
      recoverySeqs: [],
      firstSeq: Number(event.seq) || 0,
      lastSeq: Number(event.seq) || 0,
    };
    step.firstSeq = Math.min(step.firstSeq || Number(event.seq) || 0, Number(event.seq) || 0);
    step.lastSeq = Math.max(step.lastSeq, Number(event.seq) || 0);
    if (event.type === 'tool') {
      step.tool = String(event.title || step.tool);
      if (event.status && event.status !== 'running') step.status = String(event.status);
      for (const key of ['action', 'ref', 'pageId', 'frameRef', 'callId']) {
        if (event[key]) step[key] = String(event[key]);
      }
      if (Number.isFinite(Number(event.durationMs))) {
        step.durationMs = Math.max(0, Number(event.durationMs));
      }
      if (event.observationId && !step.observationIds.includes(event.observationId)) {
        step.observationIds.push(String(event.observationId));
      }
    } else if (event.type === 'observation') {
      const id = String(event.observationId || '');
      if (id && !step.observationIds.includes(id)) step.observationIds.push(id);
    } else if (event.type === 'screenshot') {
      step.resourceIds.push(`screenshot-${Number(event.seq) || 0}`);
    } else if (event.type === 'network') {
      step.networkSeqs.push(Number(event.seq) || 0);
    } else if (event.type === 'console') {
      step.consoleSeqs.push(Number(event.seq) || 0);
    } else if (event.type === 'locator') {
      step.locatorSeqs.push(Number(event.seq) || 0);
    } else if (event.type === 'assertion') {
      step.assertions.push({
        seq: Number(event.seq) || 0,
        status: String(event.status || ''),
        title: String(event.title || ''),
        detail: String(event.detail || '').slice(0, 1000),
        ref: String(event.ref || ''),
      });
    } else if (event.type === 'recovery') {
      step.recoverySeqs.push(Number(event.seq) || 0);
    }
    steps.set(stepId, step);
  }
  return [...steps.values()]
    .map((step) => ({
      ...step,
      observationIds: [...new Set(step.observationIds)],
      resourceIds: [
        ...new Set([...step.resourceIds, ...step.observationIds.map((id) => `observation-${id}`)]),
      ],
      networkSeqs: [...new Set(step.networkSeqs)],
      consoleSeqs: [...new Set(step.consoleSeqs)],
      locatorSeqs: [...new Set(step.locatorSeqs)],
      recoverySeqs: [...new Set(step.recoverySeqs)],
    }))
    .sort((left, right) => left.firstSeq - right.firstSeq);
}
