import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ORACLE_CONTRACT_VERSION,
  createAssertionSpec,
  createOracleContractSummary,
  createProviderDescriptor,
  normalizeCredentialReference,
  publicProviderDescriptor,
  resolveProviderCredentials,
} from '../../builtin/oracle/contracts.mjs';
import {
  createOracleEvidenceStore,
  oracleEvidenceDigest,
  verifyOracleEvidenceIntegrity,
} from '../../builtin/oracle/evidence.mjs';

describe('Oracle Provider 与证据契约', () => {
  it('Provider 只保存凭证引用，公开视图不泄露引用或明文', async () => {
    const provider = createProviderDescriptor({
      id: 'orders-api',
      kind: 'http',
      label: '订单接口',
      capabilities: { read: true, mock: true },
      connection: { baseUrl: 'https://api.example.test', timeoutMs: 5000 },
      credentials: { token: { ref: 'secret:qa/orders-token' } },
      policy: { environment: 'test', allowSimulatedEvidence: true },
    });
    const publicView = publicProviderDescriptor(provider);
    assert.equal(publicView.contractVersion, ORACLE_CONTRACT_VERSION);
    assert.deepEqual(publicView.credentialBindings, ['token']);
    assert.equal('credentials' in publicView, false);
    assert.equal(JSON.stringify(publicView).includes('qa/orders-token'), false);

    const resolved = await resolveProviderCredentials(provider, async (ref) =>
      ref === 'secret:qa/orders-token' ? 'actual-secret-value' : '',
    );
    assert.deepEqual(resolved, { token: 'actual-secret-value' });
  });

  it('拒绝把明文凭证放在连接、元数据或环境配置中', () => {
    assert.equal(normalizeCredentialReference('env:ORDERS_API_TOKEN'), 'env:ORDERS_API_TOKEN');
    assert.throws(() => normalizeCredentialReference('plain-token'), /不能直接传入明文凭证/);
    assert.throws(
      () =>
        createProviderDescriptor({
          id: 'bad-api',
          kind: 'http',
          capabilities: { read: true },
          connection: { authorization: 'Bearer abcdefghijklmnop' },
        }),
      /凭证字段/,
    );
    assert.throws(
      () =>
        createProviderDescriptor({
          id: 'bad-url',
          kind: 'http',
          capabilities: { read: true },
          connection: { baseUrl: 'https://user:password@example.test/api' },
        }),
      /不能内嵌用户名或密码/,
    );
    assert.throws(
      () =>
        createProviderDescriptor({
          id: 'prod-writer',
          kind: 'http',
          capabilities: { read: true, write: true },
          policy: { environment: 'production', allowWrite: true, approval: 'none' },
        }),
      /生产环境写入必须配置明确的审批策略/,
    );
  });

  it('断言只能引用注册的证据来源、Provider、操作符和证据 ID', () => {
    const assertion = createAssertionSpec(
      {
        id: 'order-status-api',
        name: '订单接口返回已支付',
        source: 'api',
        providerId: 'orders-api',
        evidenceRef: 'ev_order_lookup',
        path: 'body.status',
        operator: 'equals',
        expected: 'paid',
      },
      0,
    );
    assert.equal(assertion.contractVersion, ORACLE_CONTRACT_VERSION);
    assert.equal(assertion.path, 'body.status');
    assert.equal(createOracleContractSummary().verdictStates.includes('needs_manual'), true);
    assert.throws(
      () =>
        createAssertionSpec({
          source: 'model',
          providerId: 'orders-api',
          evidenceRef: 'ev_1',
        }),
      /证据来源不合法/,
    );
    assert.throws(
      () =>
        createAssertionSpec({
          source: 'api',
          providerId: 'orders-api',
          evidenceRef: 'ev_1',
          operator: 'matches',
          expected: '[',
        }),
      /正则表达式不合法/,
    );
  });

  it('证据记录保留缺失与错误状态，并用摘要检测内容篡改', () => {
    const store = createOracleEvidenceStore();
    const fact = store.record({
      evidenceRef: 'ev_order_db',
      source: 'database',
      providerId: 'orders-db',
      operation: 'query',
      observed: { row: { id: 'ORD-1', status: 'paid' } },
    });
    assert.equal(fact.status, 'available');
    assert.equal(fact.digest, oracleEvidenceDigest(fact));
    assert.deepEqual(verifyOracleEvidenceIntegrity(fact), {
      ok: true,
      code: '',
      message: '',
    });
    const tampered = { ...fact, observed: { row: { id: 'ORD-1', status: 'cancelled' } } };
    assert.equal(verifyOracleEvidenceIntegrity(tampered).code, 'evidence_integrity_failed');

    const missing = store.record({
      evidenceRef: 'ev_order_missing',
      source: 'api',
      providerId: 'orders-api',
      operation: 'read',
      status: 'missing',
      observed: null,
    });
    assert.equal(missing.status, 'missing');
    assert.equal(store.listPublic({ source: 'api' }).length, 1);
    assert.throws(
      () =>
        store.record({
          evidenceRef: 'ev_order_db',
          source: 'database',
          providerId: 'orders-db',
          observed: {},
        }),
      /证据引用已存在/,
    );
  });
});
