export const FAILURE_DIAGNOSTICS_VERSION = 1;

export const FAILURE_CATEGORIES = Object.freeze([
  'product_defect',
  'script_locator',
  'data',
  'environment',
  'model',
  'unknown',
]);

const LABELS = Object.freeze({
  product_defect: '产品缺陷',
  script_locator: '脚本 / 定位器问题',
  data: '数据问题',
  environment: '环境问题',
  model: '模型 / 执行预算问题',
  unknown: '需要人工判断',
});

function evidenceSeq(events, predicate) {
  return (events || [])
    .filter(predicate)
    .map((event) => Number(event.seq) || 0)
    .filter(Boolean)
    .slice(-20);
}

/**
 * 分类只用于诊断导航，不自动改变用例通过 / 失败状态。
 */
export function classifyRunFailure(run = {}) {
  const events = Array.isArray(run.events) ? run.events : [];
  const result = run.result || {};
  const blocker = String(result.blocker || run.error || '');
  const fixtureFailed =
    run.fixtureCleanup?.status === 'cleanup_failed' || run.fixtureCleanup?.clean === false;
  const locatorSeqs = evidenceSeq(events, (event) => {
    const text = `${event.type || ''} ${event.title || ''} ${event.detail || ''}`;
    return /(?:ref.*失效|定位器|locator|stale|detached|元素不在页面)/i.test(text);
  });
  const environmentSeqs = evidenceSeq(events, (event) => {
    const text = `${event.type || ''} ${event.title || ''} ${event.detail || ''}`;
    return /(?:timeout|timed?\s*out|超时|ECONN|ENOTFOUND|网络|浏览器进程|browser was closed|登录失效|401)/i.test(
      text,
    );
  });
  const modelSeqs = evidenceSeq(
    events,
    (event) => event.type === 'budget' || event.code === 'error_limit',
  );
  const failedToolSeqs = evidenceSeq(
    events,
    (event) => event.type === 'tool' && event.status === 'error',
  );

  if (fixtureFailed) {
    return {
      version: FAILURE_DIAGNOSTICS_VERSION,
      category: 'data',
      label: LABELS.data,
      confidence: 'high',
      reasons: ['测试数据清理失败，仍存在未解决夹具'],
      evidenceSeq: [],
    };
  }
  if (result.status === '不通过' && run.evidenceAssessment?.sufficient !== false) {
    return {
      version: FAILURE_DIAGNOSTICS_VERSION,
      category: 'product_defect',
      label: LABELS.product_defect,
      confidence: 'high',
      reasons: ['执行得到充分证据，且业务结果为不通过'],
      evidenceSeq: evidenceSeq(events, (event) => event.type === 'result') || [],
    };
  }
  if (locatorSeqs.length) {
    return {
      version: FAILURE_DIAGNOSTICS_VERSION,
      category: 'script_locator',
      label: LABELS.script_locator,
      confidence: 'medium',
      reasons: ['运行中出现引用失效或定位器失败'],
      evidenceSeq: locatorSeqs,
    };
  }
  if (environmentSeqs.length) {
    return {
      version: FAILURE_DIAGNOSTICS_VERSION,
      category: 'environment',
      label: LABELS.environment,
      confidence: 'medium',
      reasons: ['运行中出现网络、浏览器、登录或超时环境信号'],
      evidenceSeq: environmentSeqs,
    };
  }
  if (modelSeqs.length || /(?:预算|Token|费用|模型请求失败|工具轮次|连续工具失败)/i.test(blocker)) {
    return {
      version: FAILURE_DIAGNOSTICS_VERSION,
      category: 'model',
      label: LABELS.model,
      confidence: 'medium',
      reasons: ['达到模型 / 工具预算或模型调用失败'],
      evidenceSeq: modelSeqs,
    };
  }
  if (failedToolSeqs.length) {
    return {
      version: FAILURE_DIAGNOSTICS_VERSION,
      category: 'script_locator',
      label: LABELS.script_locator,
      confidence: 'low',
      reasons: ['工具调用失败，但缺少更明确的环境或定位器信号'],
      evidenceSeq: failedToolSeqs,
    };
  }
  return {
    version: FAILURE_DIAGNOSTICS_VERSION,
    category: 'unknown',
    label: LABELS.unknown,
    confidence: 'low',
    reasons: blocker ? [blocker.slice(0, 300)] : ['没有足够的失败诊断信号'],
    evidenceSeq: [],
  };
}
