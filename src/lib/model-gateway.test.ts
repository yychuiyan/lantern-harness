import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import connect from 'connect';

import { writeModelSecret } from '../../builtin/model/secret-store.mjs';
import { __resetSpaceContext, ensureSpaceContext } from '../../builtin/session/space-context.mjs';
import {
  registerCredential,
  upsertExecutorPolicy,
} from '../../lh-plugins/credential-governance/service.mjs';
import { lhModelGatewayPlugin } from '../../lh-plugins/lh-model-gateway.mjs';

async function jsonRequest(url: string, init: RequestInit = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  return { status: response.status, data: await response.json() };
}

test('本机模型网关代持引用密钥、统一门禁且不向浏览器返回 Key', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-model-gateway-'));
  const previousConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(root, 'user-config');
  const upstreamCalls: Array<{ url: string; auth: string; body?: any }> = [];
  const upstream = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    upstreamCalls.push({
      url: request.url || '',
      auth: String(request.headers.authorization || ''),
      body,
    });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (request.url === '/v1/models') {
      response.end(JSON.stringify({ data: [{ id: 'gpt-test' }] }));
      return;
    }
    response.end(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
      }),
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('上游没有端口');
  const upstreamURL = `http://127.0.0.1:${address.port}/v1`;
  __resetSpaceContext();
  const dataRoot = ensureSpaceContext(root);
  fs.mkdirSync(path.join(dataRoot, '.lantern', 'config'), { recursive: true });
  fs.copyFileSync(
    path.join(process.cwd(), 'config', 'app.defaults.json'),
    path.join(dataRoot, '.lantern', 'config', 'app.defaults.json'),
  );
  const apiKeyRef = writeModelSecret('provider-test', 'runtime-model-secret');
  const modelsFile = path.join(root, 'user-config', 'lantern-harness', 'models.json');
  fs.mkdirSync(path.dirname(modelsFile), { recursive: true });
  fs.writeFileSync(
    modelsFile,
    JSON.stringify({
      activeId: 'provider-test',
      reasoningEffort: 'high',
      providers: [
        {
          id: 'provider-test',
          name: '测试模型',
          providerType: 'openai-compatible',
          baseURL: upstreamURL,
          apiKeyRef,
          model: 'gpt-test',
        },
      ],
    }),
    'utf8',
  );
  const app = connect();
  lhModelGatewayPlugin().configureServer({ middlewares: app });
  app.use((_req, res) => {
    res.statusCode = 404;
    res.end('not found');
  });
  const bridge = http.createServer(app);
  await new Promise<void>((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  const bridgeAddress = bridge.address();
  if (!bridgeAddress || typeof bridgeAddress === 'string') throw new Error('网关没有端口');
  const gatewayURL = `http://127.0.0.1:${bridgeAddress.port}`;
  try {
    const models = await jsonRequest(`${gatewayURL}/__tb_model_gateway/models`);
    assert.equal(models.status, 200);
    assert.equal(models.data.data[0].id, 'gpt-test');
    assert.equal(JSON.stringify(models.data).includes('runtime-model-secret'), false);

    const discovered = await jsonRequest(`${gatewayURL}/__tb_model_gateway/models/discover`, {
      method: 'POST',
      body: JSON.stringify({
        providerId: 'provider-test',
        providerType: 'openai-compatible',
        baseURL: upstreamURL,
      }),
    });
    assert.equal(discovered.status, 200);
    assert.equal(discovered.data.data[0].id, 'gpt-test');
    assert.equal(upstreamCalls.at(-1)?.auth, 'Bearer runtime-model-secret');
    assert.equal(JSON.stringify(discovered.data).includes('runtime-model-secret'), false);

    const completion = await jsonRequest(`${gatewayURL}/__tb_model_gateway/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({
        model: 'client-can-not-override',
        messages: [{ role: 'user', content: 'ping' }],
        stream: false,
      }),
    });
    assert.equal(completion.status, 200);
    assert.equal(completion.data.choices[0].message.content, 'ok');
    assert.equal(JSON.stringify(completion.data).includes('runtime-model-secret'), false);
    assert.equal(upstreamCalls.at(-1)?.auth, 'Bearer runtime-model-secret');
    assert.equal(upstreamCalls.at(-1)?.body.model, 'gpt-test');

    const credential = registerCredential(dataRoot, {
      name: '缺失的模型 Key',
      kind: 'env',
      reference: 'LANTERN_MODEL_MISSING_FOR_TEST',
      useCases: ['model'],
      environments: ['local'],
      risk: 'medium',
      rotationIntervalDays: 90,
      expiresAt: '',
      note: '',
      idempotencyKey: 'gateway-enforce-test',
    }).credential;
    upsertExecutorPolicy(dataRoot, {
      executor: 'model',
      allowedEnvironments: ['local'],
      credentialIds: [credential.id],
      requireConfirmation: false,
      enforcementMode: 'enforce',
      enabled: true,
      note: '',
    });
    const blocked = await jsonRequest(`${gatewayURL}/__tb_model_gateway/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'ping' }],
        stream: false,
      }),
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, 'CREDENTIAL_EXECUTION_BLOCKED');
  } finally {
    await new Promise<void>((resolve) => bridge.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousConfigHome;
    __resetSpaceContext();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
