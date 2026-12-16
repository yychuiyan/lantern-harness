export const REPLAY_PREVIEW_VERSION = 1;

function targetStep(bundle, stepId = '') {
  const steps = Array.isArray(bundle?.steps) ? bundle.steps : [];
  if (stepId) return steps.find((step) => step.stepId === stepId) || null;
  return (
    steps.find(
      (step) =>
        step.status === 'error' ||
        (step.assertions || []).some((assertion) => assertion.status !== 'passed') ||
        (step.locatorSeqs || []).length > 0 ||
        (step.recoverySeqs || []).length > 0,
    ) ||
    steps[steps.length - 1] ||
    null
  );
}

function shrinkStep(step) {
  return {
    stepId: step.stepId,
    tool: step.tool,
    status: step.status,
    action: step.action,
    ref: step.ref,
    observationIds: [...(step.observationIds || [])],
    resourceIds: [...(step.resourceIds || [])],
    assertionStatuses: (step.assertions || []).map((item) => ({
      seq: item.seq,
      status: item.status,
    })),
    networkCount: (step.networkSeqs || []).length,
    consoleCount: (step.consoleSeqs || []).length,
    locatorCount: (step.locatorSeqs || []).length,
    recoveryCount: (step.recoverySeqs || []).length,
    durationMs: Number(step.durationMs) || 0,
  };
}

/**
 * 仅生成安全的重放计划。失败步骤引用的是临时 ref，且可能处于中间数据状态，
 * 因此不直接执行，也不把失败步骤当作可以自动确认的写入动作。
 */
export function createReplayPreview(bundle, options = {}) {
  const steps = Array.isArray(bundle?.steps) ? bundle.steps : [];
  const target = targetStep(bundle, String(options.stepId || ''));
  if (!target) {
    return {
      version: REPLAY_PREVIEW_VERSION,
      executable: false,
      target: null,
      reason: '没有可重放的结构化步骤',
      warnings: ['Bundle 没有步骤索引'],
    };
  }
  const index = steps.findIndex((step) => step.stepId === target.stepId);
  const prerequisites = steps.slice(0, Math.max(0, index)).map(shrinkStep);
  const assertions = (target.assertions || []).filter((item) => item.status !== 'passed');
  return {
    version: REPLAY_PREVIEW_VERSION,
    bundleId: bundle.id || '',
    runId: bundle.runId || '',
    executable: false,
    requiresUserConfirmation: true,
    target: shrinkStep(target),
    prerequisites,
    reasons: [
      '临时 ref 与页面代次不能跨运行复用，必须先重新打开环境并获取新快照',
      '失败步骤可能依赖夹具或前序写入动作，必须先核对数据状态和清理结果',
      ...(assertions.length ? ['目标步骤存在失败断言，重放后必须重新采集独立证据'] : []),
      ...(target.status === 'error' ? ['目标工具调用曾失败，需先确认失败原因是否已修复'] : []),
    ],
    requiredSetup: [
      '确认目标环境与允许来源',
      ...(bundle.manifest?.inputs?.fixtureIds?.length ? ['恢复或重新建立关联测试数据夹具'] : []),
      '重新打开浏览器并获取新的页面观测',
    ],
    suggestedAction: {
      type: 'agent_run',
      targetUrlAvailable: Boolean(bundle.manifest?.target?.url),
      startStep: target.stepId,
      prerequisiteStepCount: prerequisites.length,
    },
    workspaceLinks: {
      caseExecution: `/case-execution/?run=${encodeURIComponent(bundle.runId || '')}`,
      defectWorkbench: `/pm/bugs/?sourceRun=${encodeURIComponent(bundle.runId || '')}&stepId=${encodeURIComponent(target.stepId)}`,
      manualHandoff: `/case-execution/?handoff=${encodeURIComponent(bundle.runId || '')}&step=${encodeURIComponent(target.stepId)}`,
    },
    warnings: ['当前只生成重放预览，不自动执行动作', '不要复用旧 ref、旧截图或旧断言通过结果'],
  };
}

export function createReplayRunRequest(options = {}) {
  const bundle = options.bundle || {};
  const preview =
    options.preview ||
    createReplayPreview(bundle, {
      stepId: String(options.stepId || ''),
    });
  if (!preview.target) {
    throw Object.assign(new Error('没有可重放的失败步骤'), { statusCode: 409 });
  }
  const idempotencyKey = String(options.idempotencyKey || '').trim();
  if (!idempotencyKey || idempotencyKey.length > 120) {
    throw Object.assign(new Error('受控重放必须提供 1-120 字符的 idempotencyKey'), {
      statusCode: 400,
    });
  }
  const sourceFixtures = Array.isArray(bundle.manifest?.inputs?.fixtureIds)
    ? bundle.manifest.inputs.fixtureIds
    : [];
  const fixtureIds = Array.isArray(options.fixtureIds)
    ? [...new Set(options.fixtureIds.map(String).filter(Boolean))]
    : [];
  if (sourceFixtures.length && !fixtureIds.length) {
    throw Object.assign(new Error('原运行关联了夹具，重放前必须使用新的幂等命名空间重新准备夹具'), {
      statusCode: 428,
    });
  }
  const target = preview.target;
  const title = `受控重放 ${target.stepId} · ${target.tool || '步骤'}`.slice(0, 200);
  const text = [
    `从 Bundle ${bundle.id || ''} 的步骤 ${target.stepId} 重新执行受控重放。`,
    `历史步骤工具：${target.tool || '未知'}；历史状态：${target.status || '未知'}；历史动作：${target.action || '未记录'}。`,
    '不要复用旧 ref、旧截图或旧断言结果。先重新打开目标页面并 snapshot，确认当前流程后再执行。',
    ...preview.reasons,
  ].join('\n');
  const sourceRun = options.sourceRun || {};
  const targetUrl = String(options.url || sourceRun.target?.url || '').trim();
  if (!targetUrl) {
    throw Object.assign(new Error('重放缺少目标 URL'), { statusCode: 400 });
  }
  const networkRules =
    options.networkRules !== undefined ? options.networkRules : sourceRun.networkRules || [];
  const acceptanceCriteria = [
    '重新获取当前页面观测并完成目标步骤',
    '重新采集独立证据，不引用旧通过结果',
    '前置夹具或数据缺失时停止并标记阻塞',
  ];
  return {
    idempotencyKey,
    projectId: String(sourceRun.projectId || bundle.manifest?.inputs?.projectId || ''),
    goal: {
      title,
      text,
      acceptanceCriteria,
    },
    acceptanceCriteria,
    title,
    url: targetUrl,
    storageStatePath: String(options.storageStatePath || ''),
    allowedOrigins: [
      ...(sourceRun.target?.allowedOrigins || bundle.manifest?.target?.allowedOrigins || []),
    ],
    environment: options.environment || bundle.manifest?.environment || sourceRun.environment || {},
    fixtureIds,
    networkRules,
    ...(options.budget ? { budget: options.budget } : {}),
    replayContext: {
      version: REPLAY_PREVIEW_VERSION,
      sourceRunId: String(bundle.runId || ''),
      sourceBundleId: String(bundle.id || ''),
      stepId: target.stepId,
      targetTool: target.tool || '',
      targetStatus: target.status || '',
      prerequisiteStepCount: preview.prerequisites.length,
      requiresFreshObservation: true,
      reusedOldRefs: false,
    },
  };
}
