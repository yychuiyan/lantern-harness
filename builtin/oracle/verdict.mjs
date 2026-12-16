import { isDeepStrictEqual } from 'node:util';

import { ORACLE_CONTRACT_VERSION, VERDICT_STATES, createAssertionSpec } from './contracts.mjs';
import { ORACLE_EVIDENCE_VERSION, verifyOracleEvidenceIntegrity } from './evidence.mjs';

export const ORACLE_VERDICT_VERSION = 1;

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function parsePath(path) {
  if (Array.isArray(path)) return path;
  const text = String(path || '');
  if (!text) return [];
  const tokens = [];
  const matcher = /(?:^|\.)([^.[\]]+)|\[(\d+)\]|\[['"]([^'"]+)['"]\]/g;
  let cursor = 0;
  for (const match of text.matchAll(matcher)) {
    if (match.index !== cursor) break;
    tokens.push(match[1] ?? match[2] ?? match[3]);
    cursor = match.index + match[0].length;
  }
  if (cursor !== text.length || tokens.length > 24) {
    throw new Error('断言取值路径不合法');
  }
  return tokens;
}

function readPath(value, path) {
  let current = value;
  const segments = parsePath(path);
  for (const segment of segments) {
    if (
      current === null ||
      current === undefined ||
      (typeof current !== 'object' && typeof current !== 'function')
    ) {
      return { found: false, value: undefined };
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) {
      return { found: false, value: undefined };
    }
    current = current[segment];
  }
  return { found: true, value: current };
}

function includes(actual, expected) {
  if (typeof actual === 'string') return actual.includes(String(expected));
  if (Array.isArray(actual)) return actual.some((item) => isDeepStrictEqual(item, expected));
  return false;
}

function numberValue(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value;
}

function compare(assertion, actual, customRules) {
  const expected = assertion.expected;
  switch (assertion.operator) {
    case 'equals':
      return { passed: isDeepStrictEqual(actual, expected), reason: '' };
    case 'not_equals':
      return { passed: !isDeepStrictEqual(actual, expected), reason: '' };
    case 'contains':
      return { passed: includes(actual, expected), reason: '' };
    case 'not_contains':
      return { passed: !includes(actual, expected), reason: '' };
    case 'includes':
      return { passed: includes(actual, expected), reason: '' };
    case 'not_includes':
      return { passed: !includes(actual, expected), reason: '' };
    case 'ordered_equals':
      return {
        passed:
          Array.isArray(actual) && Array.isArray(expected) && isDeepStrictEqual(actual, expected),
        reason: '',
      };
    case 'matches': {
      if (typeof actual !== 'string') {
        return { passed: false, reason: 'actual_not_string' };
      }
      return { passed: new RegExp(expected).test(actual), reason: '' };
    }
    case 'exists': {
      const expectedExists = expected !== false;
      const actualExists = actual !== undefined && actual !== null;
      return { passed: actualExists === expectedExists, reason: '' };
    }
    case 'truthy':
      return { passed: Boolean(actual), reason: '' };
    case 'falsy':
      return { passed: !actual, reason: '' };
    case 'greater_than':
    case 'greater_than_or_equal':
    case 'less_than':
    case 'less_than_or_equal': {
      const left = numberValue(actual);
      const right = numberValue(expected);
      if (left === null || right === null) return { passed: false, reason: 'numeric_comparison' };
      const passed =
        assertion.operator === 'greater_than'
          ? left > right
          : assertion.operator === 'greater_than_or_equal'
            ? left >= right
            : assertion.operator === 'less_than'
              ? left < right
              : left <= right;
      return { passed, reason: '' };
    }
    case 'length_equals': {
      const actualLength =
        typeof actual === 'string' || Array.isArray(actual)
          ? actual.length
          : actual && typeof actual === 'object'
            ? Object.keys(actual).length
            : null;
      return { passed: actualLength !== null && actualLength === Number(expected), reason: '' };
    }
    case 'custom': {
      const rule = customRules?.[assertion.customRule];
      if (typeof rule !== 'function') {
        return {
          passed: false,
          manual: true,
          code: 'custom_rule_missing',
          reason: `未注册自定义规则 ${assertion.customRule}`,
        };
      }
      try {
        const outcome = rule(clone(actual), clone(expected), {
          assertion: createAssertionSpec(assertion),
        });
        if (typeof outcome === 'boolean') return { passed: outcome, reason: '' };
        if (!outcome || typeof outcome !== 'object' || typeof outcome.passed !== 'boolean') {
          return {
            passed: false,
            manual: true,
            code: 'custom_rule_invalid_result',
            reason: '自定义规则没有返回布尔结果',
          };
        }
        return {
          passed: outcome.passed,
          reason: String(outcome.reason || '').slice(0, 500),
        };
      } catch (error) {
        return {
          passed: false,
          manual: true,
          code: 'custom_rule_error',
          reason: String(error?.message || error).slice(0, 500),
        };
      }
    }
    default:
      return {
        passed: false,
        manual: true,
        code: 'unknown_operator',
        reason: '不支持的断言操作符',
      };
  }
}

function createLookup(evidence) {
  if (evidence && typeof evidence.get === 'function') {
    return (evidenceRef) => evidence.get(evidenceRef);
  }
  const records = new Map();
  for (const item of Array.isArray(evidence) ? evidence : []) {
    if (item?.evidenceRef) records.set(item.evidenceRef, item);
  }
  return (evidenceRef) => records.get(evidenceRef);
}

function baseResult(assertion) {
  return {
    assertionId: assertion.id,
    name: assertion.name,
    source: assertion.source,
    providerId: assertion.providerId,
    evidenceRef: assertion.evidenceRef,
    operator: assertion.operator,
    expected: clone(assertion.expected),
    actual: undefined,
    status: 'needs_manual',
    reasonCode: 'not_evaluated',
    reason: '尚未评估',
    evidenceDigest: '',
    simulated: false,
  };
}

function manual(assertion, code, reason) {
  return {
    ...baseResult(assertion),
    status: 'needs_manual',
    reasonCode: code,
    reason,
  };
}

function evaluateAssertion(assertion, lookup, customRules) {
  const fact = lookup(assertion.evidenceRef);
  if (!fact) return manual(assertion, 'evidence_missing', '找不到断言引用的证据');
  const result = {
    ...baseResult(assertion),
    evidenceDigest: String(fact.digest || ''),
    simulated: fact.simulated === true,
  };
  if (fact.source !== assertion.source) {
    return {
      ...result,
      reasonCode: 'evidence_source_mismatch',
      reason: `证据来源为 ${fact.source}，断言要求 ${assertion.source}`,
    };
  }
  if (fact.providerId !== assertion.providerId) {
    return {
      ...result,
      reasonCode: 'evidence_provider_mismatch',
      reason: '证据提供方与断言配置不一致',
    };
  }
  if (fact.version !== ORACLE_EVIDENCE_VERSION || !verifyOracleEvidenceIntegrity(fact).ok) {
    return {
      ...result,
      reasonCode: 'evidence_integrity_failed',
      reason: '证据记录内容或摘要不合法',
    };
  }
  if (fact.status !== 'available') {
    return {
      ...result,
      reasonCode: `evidence_${fact.status}`,
      reason: `证据状态为 ${fact.status}，不能据此判定通过或失败`,
    };
  }
  if (result.simulated && !assertion.allowSimulated) {
    return {
      ...result,
      reasonCode: 'simulation_not_allowed',
      reason: '断言使用了模拟证据，但该断言未显式允许模拟',
    };
  }

  let extracted;
  try {
    extracted = readPath(fact.observed, assertion.path);
  } catch (error) {
    return {
      ...result,
      reasonCode: 'invalid_path',
      reason: String(error?.message || error),
    };
  }
  if (!extracted.found && assertion.operator !== 'exists') {
    return {
      ...result,
      reasonCode: 'evidence_path_missing',
      reason: '证据中不存在断言要求的取值路径',
    };
  }

  const comparison = compare(assertion, extracted.value, customRules);
  if (comparison.manual) {
    return {
      ...result,
      actual: clone(extracted.value),
      reasonCode: comparison.code,
      reason: comparison.reason,
    };
  }
  return {
    ...result,
    actual: clone(extracted.value),
    status: comparison.passed ? 'passed' : 'failed',
    reasonCode: comparison.passed ? 'assertion_passed' : 'assertion_mismatch',
    reason: comparison.passed ? '确定性规则匹配' : comparison.reason || '实际值与预期值不一致',
  };
}

function sourceSummary(results, requiredSources) {
  const states = new Map();
  for (const source of requiredSources)
    states.set(source, { source, status: 'uncovered', count: 0 });
  for (const result of results) {
    const state = states.get(result.source) || {
      source: result.source,
      status: 'passed',
      count: 0,
    };
    state.count += 1;
    if (result.status === 'failed') state.status = 'failed';
    else if (result.status === 'needs_manual' && state.status !== 'failed') {
      state.status = 'needs_manual';
    } else if (state.status === 'uncovered') {
      state.status = 'passed';
    }
    states.set(result.source, state);
  }
  return [...states.values()];
}

/**
 * 只接受已采集证据和结构化断言。模型文本不参与状态计算。
 */
export function evaluateOracle(input = {}) {
  if (!Array.isArray(input.assertions) || input.assertions.length === 0) {
    return {
      version: ORACLE_VERDICT_VERSION,
      contractVersion: ORACLE_CONTRACT_VERSION,
      state: 'needs_manual',
      passed: false,
      simulated: false,
      summary: {
        assertions: 0,
        passed: 0,
        failed: 0,
        needsManual: 1,
        requiredSources: 0,
        missingSources: 0,
        simulatedAssertions: 0,
      },
      assertions: [],
      sources: [],
      reasonCode: 'no_assertions',
      reason: '没有可执行的确定性断言，不能判定通过',
    };
  }

  const assertions = input.assertions.map((item, index) => createAssertionSpec(item, index));
  const requiredSources = [
    ...new Set(
      (Array.isArray(input.requiredSources)
        ? input.requiredSources
        : assertions.map((item) => item.source)
      ).map((item) => String(item)),
    ),
  ];
  const allowedSources = new Set(['ui', 'api', 'database', 'file', 'custom']);
  for (const source of requiredSources) {
    if (!allowedSources.has(source)) throw new Error(`必需证据来源不合法：${source}`);
  }

  const lookup = createLookup(input.evidence);
  const customRules =
    input.customRules && typeof input.customRules === 'object' ? input.customRules : {};
  const results = assertions.map((assertion) => evaluateAssertion(assertion, lookup, customRules));
  const sources = sourceSummary(results, requiredSources);
  const hasCoverageGap = sources.some((item) => item.status === 'uncovered');
  const passed = results.filter((item) => item.status === 'passed').length;
  const failed = results.filter((item) => item.status === 'failed').length;
  const needsManual = results.filter((item) => item.status === 'needs_manual').length;
  const simulatedAssertions = results.filter((item) => item.simulated).length;
  const state =
    failed > 0 ? 'failed' : needsManual > 0 || hasCoverageGap ? 'needs_manual' : 'passed';
  if (!VERDICT_STATES.includes(state)) throw new Error('Oracle 判定状态不合法');

  const uncovered = sources
    .filter((item) => item.status === 'uncovered')
    .map((item) => item.source);
  const reasonCode =
    state === 'passed'
      ? 'all_assertions_passed'
      : state === 'failed'
        ? 'assertion_failed'
        : uncovered.length > 0
          ? 'required_source_uncovered'
          : 'evidence_insufficient';
  const reason =
    state === 'passed'
      ? '所有必需确定性断言均通过'
      : state === 'failed'
        ? '至少一条确定性断言失败'
        : uncovered.length > 0
          ? `缺少必需来源的断言：${uncovered.join('、')}`
          : '部分断言的证据不足或不允许使用模拟证据';

  return {
    version: ORACLE_VERDICT_VERSION,
    contractVersion: ORACLE_CONTRACT_VERSION,
    state,
    passed: state === 'passed',
    simulated: simulatedAssertions > 0,
    summary: {
      assertions: assertions.length,
      passed,
      failed,
      needsManual,
      requiredSources: requiredSources.length,
      missingSources: uncovered.length,
      simulatedAssertions,
    },
    assertions: results,
    sources,
    reasonCode,
    reason,
  };
}

/**
 * 模型解释只是可读附注，不能修改断言明细、证据摘要或通过状态。
 */
export function attachOracleExplanation(verdict, explanation) {
  return {
    ...structuredClone(verdict),
    modelExplanation: String(explanation || '')
      .trim()
      .slice(0, 4000),
  };
}
