import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import connect from 'connect';

import { __resetSpaceContext, ensureSpaceContext } from '../../builtin/session/space-context.mjs';
import { lhCredentialGovernancePlugin } from '../../lh-plugins/lh-credential-governance.mjs';

async function jsonRequest(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; data: any }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  return { status: response.status, data: await response.json() };
}

async function startBridge(
  root: string,
): Promise<{ url: string; close: () => Promise<void>; activeRoot: string }> {
  __resetSpaceContext();
  const activeRoot = ensureSpaceContext(root);
  const app = connect();
  lhCredentialGovernancePlugin().configureServer({ middlewares: app });
  app.use((_request, response) => {
    response.statusCode = 404;
    response.end('not found');
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('桥接服务没有端口');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    activeRoot,
  };
}

function enablePlugin(root: string): void {
  const file = path.join(root, '.lantern', 'local', 'app.config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ plugins: { credentialGovernance: true } }), 'utf8');
}

describe('凭据治理 HTTP', () => {
  it('提供预览、登记、轮换、Executor Policy、预检与审计且不返回明文', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-credential-http-'));
    const bridge = await startBridge(root);
    enablePlugin(bridge.activeRoot);
    const envName = `LANTERN_CREDENTIAL_HTTP_${Date.now()}`;
    const secret = 'http-runtime-secret-123';
    process.env[envName] = secret;
    try {
      const contract = await jsonRequest(`${bridge.url}/__tb_credential_governance/contract`);
      assert.equal(contract.status, 200);
      assert.equal(contract.data.contract.security.referencesOnly, true);
      assert.equal(contract.data.contract.security.teamMode, false);

      const input = {
        name: '接口 Token',
        kind: 'env',
        reference: envName,
        useCases: ['api'],
        environments: ['test', 'production'],
        risk: 'high',
        rotationIntervalDays: 90,
        expiresAt: '',
        note: '',
      };
      const preview = await jsonRequest(`${bridge.url}/__tb_credential_governance/preview`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
      assert.equal(preview.status, 200);
      assert.equal(preview.data.credential.referenceHint, envName);
      assert.equal(JSON.stringify(preview.data).includes(secret), false);

      const registered = await jsonRequest(`${bridge.url}/__tb_credential_governance/credentials`, {
        method: 'POST',
        body: JSON.stringify({ ...input, idempotencyKey: 'credential-http-1' }),
      });
      assert.equal(registered.status, 201, JSON.stringify(registered.data));
      const credential = registered.data.credential;
      assert.equal(credential.health.status, 'ready');

      const duplicate = await jsonRequest(`${bridge.url}/__tb_credential_governance/credentials`, {
        method: 'POST',
        body: JSON.stringify({ ...input, idempotencyKey: 'credential-http-1' }),
      });
      assert.equal(duplicate.status, 200);
      assert.equal(duplicate.data.duplicate, true);
      assert.equal(duplicate.data.credential.id, credential.id);

      const rotated = await jsonRequest(
        `${bridge.url}/__tb_credential_governance/credentials/${credential.id}/rotate`,
        {
          method: 'POST',
          body: JSON.stringify({
            expectedRevision: credential.revision,
            note: 'HTTP 测试轮换',
          }),
        },
      );
      assert.equal(rotated.status, 200);
      assert.equal(rotated.data.credential.revision, 2);

      const savedPolicy = await jsonRequest(`${bridge.url}/__tb_credential_governance/policies`, {
        method: 'POST',
        body: JSON.stringify({
          executor: 'api_run',
          allowedEnvironments: ['test', 'production'],
          credentialIds: [credential.id],
          requireConfirmation: false,
          enabled: true,
          note: '',
        }),
      });
      assert.equal(savedPolicy.status, 200);
      assert.equal(savedPolicy.data.policy.executor, 'api_run');

      const confirm = await jsonRequest(`${bridge.url}/__tb_credential_governance/preflight`, {
        method: 'POST',
        body: JSON.stringify({ executor: 'api_run', environment: 'production' }),
      });
      assert.equal(confirm.data.decision, 'confirm');
      assert.equal(confirm.data.allowed, false);

      const allowed = await jsonRequest(`${bridge.url}/__tb_credential_governance/preflight`, {
        method: 'POST',
        body: JSON.stringify({
          executor: 'api_run',
          environment: 'production',
          confirmHighRisk: true,
        }),
      });
      assert.equal(allowed.data.decision, 'allow');
      assert.equal(allowed.data.allowed, true);
      assert.equal(JSON.stringify(allowed.data).includes(secret), false);

      const list = await jsonRequest(
        `${bridge.url}/__tb_credential_governance/credentials?useCase=api&environment=test`,
      );
      assert.equal(list.data.credentials.length, 1);
      const audit = await jsonRequest(`${bridge.url}/__tb_credential_governance/audit?limit=50`);
      assert.ok(audit.data.events.some((event: any) => event.type === 'executor_preflight'));
      assert.equal(JSON.stringify(audit.data).includes(secret), false);
    } finally {
      delete process.env[envName];
      await bridge.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('插件关闭时健康检查可见，但写操作和预检被拒绝', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-credential-off-'));
    const bridge = await startBridge(root);
    try {
      const health = await jsonRequest(`${bridge.url}/__tb_credential_governance/health`);
      assert.equal(health.data.enabled, false);
      const blocked = await jsonRequest(`${bridge.url}/__tb_credential_governance/preflight`, {
        method: 'POST',
        body: JSON.stringify({ executor: 'api_run', environment: 'test' }),
      });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.data.code, 'CREDENTIAL_GOVERNANCE_DISABLED');
    } finally {
      await bridge.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
