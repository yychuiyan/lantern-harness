import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createOracleEvidenceStore } from '../../builtin/oracle/evidence.mjs';
import { attachOracleExplanation, evaluateOracle } from '../../builtin/oracle/verdict.mjs';

function makeEvidence() {
  const store = createOracleEvidenceStore();
  store.record({
    evidenceRef: 'ev_ui',
    source: 'ui',
    providerId: 'browser',
    operation: 'inspect',
    observed: { page: { orderStatus: '已支付' } },
  });
  store.record({
    evidenceRef: 'ev_api',
    source: 'api',
    providerId: 'orders-api',
    operation: 'read',
    observed: { body: { status: 'paid', id: 'ORD-1' } },
  });
  store.record({
    evidenceRef: 'ev_db',
    source: 'database',
    providerId: 'orders-db',
    operation: 'query',
    observed: { rows: [{ id: 'ORD-1', status: 'paid' }] },
  });
  return store;
}

function assertions() {
  return [
    {
      id: 'a-ui',
      source: 'ui',
      providerId: 'browser',
      evidenceRef: 'ev_ui',
      path: 'page.orderStatus',
      operator: 'equals',
      expected: '已支付',
    },
    {
      id: 'a-api',
      source: 'api',
      providerId: 'orders-api',
      evidenceRef: 'ev_api',
      path: 'body.status',
      operator: 'equals',
      expected: 'paid',
    },
    {
      id: 'a-db',
      source: 'database',
      providerId: 'orders-db',
      evidenceRef: 'ev_db',
      path: 'rows[0].status',
      operator: 'equals',
      expected: 'paid',
    },
  ];
}

describe('确定性 Oracle 判定', () => {
  it('页面、接口和数据库三个独立来源一致时才通过', () => {
    const verdict = evaluateOracle({
      assertions: assertions(),
      evidence: makeEvidence(),
      requiredSources: ['ui', 'api', 'database'],
    });
    assert.equal(verdict.state, 'passed');
    assert.equal(verdict.passed, true);
    assert.deepEqual(verdict.summary, {
      assertions: 3,
      passed: 3,
      failed: 0,
      needsManual: 0,
      requiredSources: 3,
      missingSources: 0,
      simulatedAssertions: 0,
    });
    assert.deepEqual(
      verdict.sources.map((item) => item.status),
      ['passed', 'passed', 'passed'],
    );
  });

  it('任一来源不一致必须失败，不能由其他通过项掩盖', () => {
    const items = assertions();
    items[2] = { ...items[2], expected: 'refunded' };
    const verdict = evaluateOracle({
      assertions: items,
      evidence: makeEvidence(),
      requiredSources: ['ui', 'api', 'database'],
    });
    assert.equal(verdict.state, 'failed');
    assert.equal(verdict.passed, false);
    assert.equal(verdict.summary.failed, 1);
    const failed = verdict.assertions.find((item) => item.assertionId === 'a-db');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.expected, 'refunded');
    assert.equal(failed.actual, 'paid');
    assert.equal(failed.evidenceRef, 'ev_db');
    assert.equal(failed.evidenceDigest.length, 64);
  });

  it('缺少证据或必需来源时进入人工确认，不允许默认通过', () => {
    const store = makeEvidence();
    const verdict = evaluateOracle({
      assertions: [
        ...assertions(),
        {
          id: 'a-file',
          source: 'file',
          providerId: 'receipt-file',
          evidenceRef: 'ev_receipt',
          operator: 'exists',
          expected: true,
        },
      ],
      evidence: store,
      requiredSources: ['ui', 'api', 'database', 'file'],
    });
    assert.equal(verdict.state, 'needs_manual');
    assert.equal(verdict.passed, false);
    assert.equal(
      verdict.assertions.find((item) => item.assertionId === 'a-file')?.reasonCode,
      'evidence_missing',
    );
    assert.equal(verdict.sources.find((item) => item.source === 'file')?.status, 'needs_manual');

    const noAssertions = evaluateOracle({ assertions: [], evidence: store });
    assert.equal(noAssertions.state, 'needs_manual');
    assert.equal(noAssertions.reasonCode, 'no_assertions');
  });

  it('缺失或错误状态的证据不会被当成零值断言', () => {
    const store = createOracleEvidenceStore();
    store.record({
      evidenceRef: 'ev_timeout',
      source: 'api',
      providerId: 'orders-api',
      operation: 'read',
      status: 'timeout',
      observed: null,
    });
    const verdict = evaluateOracle({
      assertions: [
        {
          source: 'api',
          providerId: 'orders-api',
          evidenceRef: 'ev_timeout',
          operator: 'exists',
          expected: false,
        },
      ],
      evidence: store,
    });
    assert.equal(verdict.state, 'needs_manual');
    assert.equal(verdict.assertions[0].reasonCode, 'evidence_timeout');
  });

  it('模拟证据默认要求人工确认，显式允许时通过但仍标记 simulated', () => {
    const store = createOracleEvidenceStore();
    store.record({
      evidenceRef: 'ev_mock',
      source: 'api',
      providerId: 'orders-api',
      operation: 'mock',
      simulated: true,
      observed: { body: { status: 'paid' } },
    });
    const base = {
      source: 'api',
      providerId: 'orders-api',
      evidenceRef: 'ev_mock',
      path: 'body.status',
      operator: 'equals',
      expected: 'paid',
    };
    const blocked = evaluateOracle({ assertions: [base], evidence: store });
    assert.equal(blocked.state, 'needs_manual');
    assert.equal(blocked.assertions[0].reasonCode, 'simulation_not_allowed');
    assert.equal(blocked.simulated, true);

    const allowed = evaluateOracle({
      assertions: [{ ...base, allowSimulated: true }],
      evidence: store,
    });
    assert.equal(allowed.state, 'passed');
    assert.equal(allowed.simulated, true);
    assert.equal(allowed.summary.simulatedAssertions, 1);
  });

  it('证据来源、提供方或摘要不一致时不能通过', () => {
    const store = makeEvidence();
    const wrongProvider = evaluateOracle({
      assertions: [{ ...assertions()[1], providerId: 'another-api' }],
      evidence: store,
    });
    assert.equal(wrongProvider.state, 'needs_manual');
    assert.equal(wrongProvider.assertions[0].reasonCode, 'evidence_provider_mismatch');

    const fact = store.get('ev_api');
    fact.observed.body.status = 'cancelled';
    const tampered = evaluateOracle({
      assertions: [assertions()[1]],
      evidence: [fact],
    });
    assert.equal(tampered.state, 'needs_manual');
    assert.equal(tampered.assertions[0].reasonCode, 'evidence_integrity_failed');
  });

  it('自定义规则来自注册代码，模型附注不能改变判定结果', () => {
    const store = createOracleEvidenceStore();
    store.record({
      evidenceRef: 'ev_order',
      source: 'api',
      providerId: 'orders-api',
      operation: 'read',
      observed: { amount: 100, discount: 20 },
    });
    const assertion = {
      source: 'api',
      providerId: 'orders-api',
      evidenceRef: 'ev_order',
      path: '',
      operator: 'custom',
      customRule: 'payable-amount',
      expected: { payable: 80 },
    };
    const missingRule = evaluateOracle({ assertions: [assertion], evidence: store });
    assert.equal(missingRule.state, 'needs_manual');
    assert.equal(missingRule.assertions[0].reasonCode, 'custom_rule_missing');

    const verdict = evaluateOracle({
      assertions: [assertion],
      evidence: store,
      customRules: {
        'payable-amount': (
          actual: { amount: number; discount: number },
          expected: { payable: number },
        ) => actual.amount - actual.discount === expected.payable,
      },
    });
    assert.equal(verdict.state, 'passed');
    const explained = attachOracleExplanation(verdict, '模型认为可能通过');
    assert.equal(explained.modelExplanation, '模型认为可能通过');
    assert.equal(explained.state, verdict.state);
    assert.deepEqual(explained.assertions, verdict.assertions);
  });
});
