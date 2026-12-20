import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { spaceLocalFile } from '../../builtin/session/space-layout.mjs';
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

  it('文件证据跨实例恢复，并保留分页、revision 与完整性校验', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-oracle-evidence-'));
    try {
      const first = createOracleEvidenceStore({ root });
      first.record(
        {
          evidenceRef: 'ev_persisted_order',
          source: 'database',
          providerId: 'orders-db',
          operation: 'query',
          observed: { row: { id: 'ORD-1', status: 'paid' } },
        },
        new Date('2026-12-20T10:00:00.000Z'),
      );
      first.record(
        {
          evidenceRef: 'ev_persisted_api',
          source: 'api',
          providerId: 'orders-api',
          operation: 'read',
          observed: { body: { status: 'paid' } },
        },
        new Date('2026-12-20T10:01:00.000Z'),
      );

      const reopened = createOracleEvidenceStore({ root });
      const fact = reopened.get('ev_persisted_order');
      assert.equal(fact?.observed.row.status, 'paid');
      assert.deepEqual(verifyOracleEvidenceIntegrity(fact), {
        ok: true,
        code: '',
        message: '',
      });
      const page = reopened.listPage({ limit: 1, offset: 0 });
      assert.equal(page.total, 2);
      assert.equal(page.items.length, 1);
      assert.equal(page.nextOffset, 1);
      assert.match(page.revision, /^[a-f0-9]{64}$/);
      assert.equal(reopened.listPublic({ source: 'api' }).length, 1);

      const directory = spaceLocalFile(root, 'oracle', 'evidence');
      for (const name of fs.readdirSync(directory)) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(directory, name);
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (stored.evidenceRef !== 'ev_persisted_order') continue;
        stored.observed.row.status = 'cancelled';
        fs.writeFileSync(file, `${JSON.stringify(stored)}\n`);
      }
      const corrupted = createOracleEvidenceStore({ root }).get('ev_persisted_order');
      assert.equal(verifyOracleEvidenceIntegrity(corrupted).code, 'evidence_integrity_failed');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
