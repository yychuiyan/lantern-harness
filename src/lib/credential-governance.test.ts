import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  credentialGovernanceContractSummary,
  normalizeCredentialEnvironment,
  normalizeCredentialInput,
} from '../../builtin/credential-governance/contracts.mjs';
import {
  deleteCredential,
  deleteExecutorPolicy,
  getCredential,
  guardCredentialExecution,
  listCredentialAudit,
  listExecutorPolicies,
  preflightCredentialUse,
  previewCredential,
  registerCredential,
  rotateCredential,
  updateCredential,
  upsertExecutorPolicy,
} from '../../lh-plugins/credential-governance/service.mjs';
import { submitApiRun } from '../../lh-plugins/api-testing/service.mjs';

function credentialInput(reference: string, overrides: Record<string, unknown> = {}) {
  return {
    name: '接口 Token',
    kind: 'env',
    reference,
    useCases: ['api'],
    environments: ['test', 'staging'],
    risk: 'medium',
    rotationIntervalDays: 90,
    expiresAt: '',
    note: '',
    ...overrides,
  };
}

describe('凭据治理契约', () => {
  it('只接受引用，拒绝明文密封字段并保持个人模式', () => {
    const contract = credentialGovernanceContractSummary();
    assert.equal(contract.mode, 'personal-single-user');
    assert.equal(contract.teamMode, false);
    assert.equal(contract.security.referencesOnly, true);
    assert.equal(contract.security.plaintextSecretsAccepted, false);
    assert.deepEqual(contract.kinds, ['env', 'secret_file', 'storage_state', 'provider_ref']);

    assert.throws(
      () =>
        normalizeCredentialInput(credentialInput('API_TOKEN', { token: 'literal-secret' }), {
          root: '/tmp',
        }),
      (error: any) => error.code === 'CREDENTIAL_SECRET_VALUE_REJECTED',
    );
    assert.throws(
      () => normalizeCredentialInput(credentialInput('lower-case'), { root: '/tmp' }),
      /环境变量名/,
    );
    assert.throws(
      () =>
        normalizeCredentialInput(credentialInput('literal-secret', { kind: 'provider_ref' }), {
          root: '/tmp',
        }),
      /env:NAME 或 secret:/,
    );
  });

  it('文件引用在预览中只返回文件名提示，不返回绝对路径', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-credential-preview-'));
    try {
      const preview = previewCredential(
        root,
        credentialInput('auth/admin.json', {
          kind: 'storage_state',
          useCases: ['ui_automation', 'case_execution'],
        }),
      );
      assert.equal(preview.referenceHint, '<local-file>/admin.json');
      assert.equal(preview.referenceIsLocalPath, true);
      assert.equal(preview.reference, undefined);
      assert.equal(JSON.stringify(preview).includes(root), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('凭据登记、轮换与审计', () => {
  it('只保存引用和状态，运行态秘密值不进入登记或审计', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-credential-register-'));
    const name = `LANTERN_CREDENTIAL_TEST_${Date.now()}`;
    const secret = 'runtime-secret-value-123';
    process.env[name] = secret;
    try {
      const created = registerCredential(root, {
        ...credentialInput(name),
        idempotencyKey: 'credential-create-1',
      });
      assert.equal(created.duplicate, false);
      assert.equal(created.credential.health.status, 'ready');
      assert.equal(created.credential.referenceHint, name);
      assert.equal(created.credential.secretsReturned, false);
      assert.equal(JSON.stringify(created).includes(secret), false);

      const duplicate = registerCredential(root, {
        ...credentialInput(name),
        idempotencyKey: 'credential-create-1',
      });
      assert.equal(duplicate.duplicate, true);
      assert.equal(duplicate.credential.id, created.credential.id);

      const rotated = rotateCredential(root, created.credential.id, {
        expectedRevision: created.credential.revision,
        rotatedAt: '2026-01-01T00:00:00.000Z',
        note: '测试轮换记录',
      });
      assert.equal(rotated.credential.revision, 2);
      assert.equal(rotated.credential.lastRotatedAt, '2026-01-01T00:00:00.000Z');

      const audit = listCredentialAudit(root);
      assert.ok(audit.events.some((event: any) => event.type === 'credential_rotated'));
      assert.equal(JSON.stringify(audit).includes(secret), false);
      const registry = fs.readFileSync(
        path.join(root, '.lantern', 'local', 'credential-governance', 'registry.json'),
        'utf8',
      );
      assert.equal(registry.includes(secret), false);
      assert.ok(registry.includes(name));
    } finally {
      delete process.env[name];
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('storageState 路径只在本机登记，返回视图和审计不泄露绝对路径', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-credential-file-'));
    try {
      fs.mkdirSync(path.join(root, 'auth'), { recursive: true });
      const file = path.join(root, 'auth', 'user.json');
      fs.writeFileSync(file, '{"cookies":[],"origins":[]}', 'utf8');
      const created = registerCredential(root, {
        ...credentialInput('auth/user.json', {
          kind: 'storage_state',
          useCases: ['ui_automation', 'case_execution'],
        }),
        idempotencyKey: 'credential-file-1',
      });
      assert.equal(created.credential.health.status, 'ready');
      assert.equal(created.credential.insideSpace, true);
      assert.equal(created.credential.referenceHint, '<local-file>/user.json');
      assert.equal(JSON.stringify(created).includes(root), false);
      assert.equal(JSON.stringify(listCredentialAudit(root)).includes(root), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('更新要求 revision，删除凭据会同步从 Executor Policy 解绑', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-credential-delete-'));
    const name = `LANTERN_CREDENTIAL_DELETE_${Date.now()}`;
    process.env[name] = 'runtime-secret-value-delete';
    try {
      const created = registerCredential(root, {
        ...credentialInput(name),
        idempotencyKey: 'credential-delete-1',
      });
      const updated = updateCredential(root, created.credential.id, {
        expectedRevision: created.credential.revision,
        name: '更新后的接口 Token',
        note: '仅登记引用',
      });
      assert.equal(updated.credential.revision, 2);
      assert.throws(
        () =>
          updateCredential(root, created.credential.id, {
            expectedRevision: 1,
            name: '过期覆盖',
          }),
        (error: any) => error.code === 'CREDENTIAL_REVISION_CONFLICT',
      );
      const policy = upsertExecutorPolicy(root, {
        executor: 'api_run',
        allowedEnvironments: ['test'],
        credentialIds: [created.credential.id],
        requireConfirmation: false,
        enabled: true,
        note: '',
      });
      assert.deepEqual(policy.policy.credentialIds, [created.credential.id]);
      const removed = deleteCredential(root, created.credential.id, {
        expectedRevision: updated.credential.revision,
      });
      assert.equal(removed.deleted, true);
      assert.equal(removed.policiesUpdated, 1);
      const policies = listExecutorPolicies(root).policies;
      assert.deepEqual(policies[0].credentialIds, []);
      assert.throws(
        () => getCredential(root, created.credential.id),
        (error: any) => error.code === 'CREDENTIAL_NOT_FOUND',
      );
    } finally {
      delete process.env[name];
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Executor Policy 与执行前检查', () => {
  it('按环境、用途、健康状态给出 allow / warn / confirm / block', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-credential-preflight-'));
    const name = `LANTERN_CREDENTIAL_POLICY_${Date.now()}`;
    process.env[name] = 'runtime-secret-policy';
    try {
      const credential = registerCredential(root, {
        ...credentialInput(name),
        environments: ['test', 'production'],
        risk: 'high',
        idempotencyKey: 'credential-policy-1',
      }).credential;
      const policy = upsertExecutorPolicy(root, {
        executor: 'api_run',
        allowedEnvironments: ['test', 'production'],
        credentialIds: [credential.id],
        requireConfirmation: false,
        enabled: true,
        note: '',
      }).policy;
      assert.equal(policy.revision, 1);

      const allowed = preflightCredentialUse(root, {
        executor: 'api_run',
        environment: 'test',
        audit: false,
      });
      assert.equal(allowed.decision, 'confirm');
      assert.equal(allowed.requiresConfirmation, true);
      const confirmed = preflightCredentialUse(root, {
        executor: 'api_run',
        environment: 'test',
        confirmHighRisk: true,
        audit: false,
      });
      assert.equal(confirmed.decision, 'allow');
      assert.equal(confirmed.allowed, true);

      const production = preflightCredentialUse(root, {
        executor: 'api_run',
        environment: 'production',
        audit: false,
      });
      assert.equal(production.decision, 'confirm');
      const productionConfirmed = preflightCredentialUse(root, {
        executor: 'api_run',
        environment: 'production',
        confirmHighRisk: true,
      });
      assert.equal(productionConfirmed.decision, 'allow');

      const missingPolicy = preflightCredentialUse(root, {
        executor: 'perf_run',
        environment: 'test',
        audit: false,
      });
      assert.equal(missingPolicy.decision, 'block');
      assert.match(missingPolicy.blockers[0], /尚未配置/);

      upsertExecutorPolicy(root, {
        executor: 'api_run',
        allowedEnvironments: ['test'],
        credentialIds: [credential.id],
        requireConfirmation: false,
        enabled: true,
        note: '',
        expectedRevision: policy.revision,
      });
      const blockedEnv = preflightCredentialUse(root, {
        executor: 'api_run',
        environment: 'staging',
        confirmHighRisk: true,
        audit: false,
      });
      assert.equal(blockedEnv.decision, 'block');

      deleteExecutorPolicy(root, 'api_run', { expectedRevision: 2 });
      assert.equal(listExecutorPolicies(root).policies.length, 0);
    } finally {
      delete process.env[name];
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('过期、缺失与高风险到期轮换会阻断执行前检查', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-credential-expired-'));
    const name = `LANTERN_CREDENTIAL_EXPIRED_${Date.now()}`;
    process.env[name] = 'runtime-secret-expired';
    try {
      const expired = registerCredential(root, {
        ...credentialInput(name, {
          environments: ['test'],
          risk: 'high',
          expiresAt: '2020-01-01T00:00:00.000Z',
        }),
        idempotencyKey: 'credential-expired-1',
      }).credential;
      upsertExecutorPolicy(root, {
        executor: 'perf_run',
        allowedEnvironments: ['test'],
        credentialIds: [expired.id],
        requireConfirmation: false,
        enabled: true,
        note: '',
      });
      const result = preflightCredentialUse(root, {
        executor: 'perf_run',
        environment: 'test',
        confirmHighRisk: true,
        audit: false,
      });
      assert.equal(result.decision, 'block');
      assert.ok(result.blockers.some((message: string) => /过期/.test(message)));

      const dueName = `LANTERN_CREDENTIAL_DUE_${Date.now()}`;
      process.env[dueName] = 'runtime-secret-due';
      const due = registerCredential(root, {
        ...credentialInput(dueName, {
          environments: ['production'],
          risk: 'high',
          rotationIntervalDays: 1,
        }),
        idempotencyKey: 'credential-missing-1',
      }).credential;
      const rotated = rotateCredential(root, due.id, {
        expectedRevision: due.revision,
        rotatedAt: '2020-01-01T00:00:00.000Z',
      }).credential;
      upsertExecutorPolicy(root, {
        executor: 'case_execution',
        allowedEnvironments: ['production'],
        credentialIds: [rotated.id],
        requireConfirmation: false,
        enabled: true,
        note: '',
      });
      const missing = preflightCredentialUse(root, {
        executor: 'case_execution',
        environment: 'production',
        confirmHighRisk: true,
        audit: false,
      });
      assert.equal(missing.decision, 'block');
      assert.ok(missing.blockers.some((message: string) => /轮换已到期/.test(message)));
      delete process.env[dueName];
      const missingReference = preflightCredentialUse(root, {
        executor: 'case_execution',
        environment: 'production',
        confirmHighRisk: true,
        audit: false,
      });
      assert.equal(missingReference.decision, 'block');
      assert.ok(missingReference.blockers.some((message: string) => /缺少环境变量/.test(message)));
    } finally {
      delete process.env[name];
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('真实执行门禁', () => {
  it('off 保持向后兼容，warn 只观察，enforce 在 API 服务层阻断并可显式确认重试', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-credential-gate-'));
    const name = `LANTERN_CREDENTIAL_GATE_${Date.now()}`;
    process.env[name] = 'runtime-secret-gate';
    const scenario = {
      name: '门禁测试',
      baseURL: 'https://example.com',
      requests: [
        {
          id: 'ping',
          url: '/ping',
          assertions: [{ type: 'status', expected: 200 }],
        },
      ],
    };
    try {
      assert.equal(normalizeCredentialEnvironment('UAT-2'), 'test');
      assert.equal(normalizeCredentialEnvironment('production-cn'), 'production');
      assert.equal(normalizeCredentialEnvironment('custom-sandbox'), '');
      const credential = registerCredential(root, {
        ...credentialInput(name, {
          environments: ['test'],
          risk: 'high',
        }),
        idempotencyKey: 'credential-gate-1',
      }).credential;

      const off = guardCredentialExecution(root, {
        executor: 'api_run',
        environment: 'test',
      });
      assert.equal(off.enforced, false);
      assert.equal(off.allowed, true);

      upsertExecutorPolicy(root, {
        executor: 'api_run',
        allowedEnvironments: ['test'],
        credentialIds: [credential.id],
        requireConfirmation: true,
        enforcementMode: 'warn',
        enabled: true,
        note: '',
      });
      const observed = guardCredentialExecution(root, {
        executor: 'api_run',
        environment: 'test',
      });
      assert.equal(observed.enforcementMode, 'warn');
      assert.equal((observed as any).observedDecision, 'confirm');
      assert.equal(observed.allowed, true);

      upsertExecutorPolicy(root, {
        executor: 'api_run',
        allowedEnvironments: ['test'],
        credentialIds: [credential.id],
        requireConfirmation: true,
        enforcementMode: 'enforce',
        enabled: true,
        note: '',
        expectedRevision: 1,
      });
      const granted = preflightCredentialUse(root, {
        executor: 'api_run',
        environment: 'test',
        confirmHighRisk: true,
      });
      assert.equal(granted.decision, 'allow');
      assert.equal((granted as any).confirmationGrant?.oneTime, true);
      const withGrant = guardCredentialExecution(root, {
        executor: 'api_run',
        environment: 'test',
      });
      assert.equal((withGrant as any).confirmationSource, 'one-time-grant');
      assert.equal(withGrant.allowed, true);
      assert.throws(
        () =>
          guardCredentialExecution(root, {
            executor: 'api_run',
            environment: 'test',
          }),
        (error: any) => error.code === 'CREDENTIAL_CONFIRMATION_REQUIRED',
      );
      assert.throws(
        () =>
          submitApiRun(root, {
            idempotencyKey: 'api-gate-blocked',
            credentialEnvironment: 'test',
            scenario,
          }),
        (error: any) =>
          error.code === 'CREDENTIAL_CONFIRMATION_REQUIRED' &&
          error.credentialGate?.retryWith?.confirmCredentialUse === true,
      );
      const submitted = submitApiRun(root, {
        idempotencyKey: 'api-gate-confirmed',
        credentialEnvironment: 'test',
        confirmCredentialUse: true,
        scenario,
      });
      assert.equal(submitted.run.status, 'queued');
      const audit = listCredentialAudit(root, { limit: 50 }).events;
      assert.ok(
        audit.some(
          (event: any) =>
            event.type === 'executor_execution_gate' &&
            event.executor === 'api_run' &&
            event.confirmed === true,
        ),
      );
      assert.equal(JSON.stringify(audit).includes('runtime-secret-gate'), false);
    } finally {
      delete process.env[name];
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('无法识别的环境在 enforce 下阻断，不会被误当成 local', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-credential-env-'));
    try {
      upsertExecutorPolicy(root, {
        executor: 'case_execution',
        allowedEnvironments: ['local'],
        credentialIds: [],
        requireConfirmation: false,
        enforcementMode: 'enforce',
        enabled: true,
        note: '',
      });
      assert.throws(
        () =>
          guardCredentialExecution(root, {
            executor: 'case_execution',
            environment: 'custom-sandbox',
          }),
        (error: any) =>
          error.code === 'CREDENTIAL_ENVIRONMENT_UNRESOLVED' &&
          error.credentialGate?.decision === 'block',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
