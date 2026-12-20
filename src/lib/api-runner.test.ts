import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';

import {
  normalizeApiScenario,
  parseApiJsonPath,
  readApiJsonPath,
} from '../../builtin/api-runner/contracts.mjs';
import { executeApiScenario } from '../../builtin/api-runner/engine.mjs';

async function listen(handler: http.RequestListener): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function readBody(request: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

describe('API 场景契约', () => {
  it('规范化 baseURL、环境变量引用、断言和 JSON 路径', () => {
    const scenario = normalizeApiScenario({
      name: '创建用户',
      baseURL: 'http://127.0.0.1:3000/api',
      variables: { userName: '张三' },
      requests: [
        {
          id: 'create',
          method: 'post',
          url: 'users',
          headers: { Authorization: 'Bearer {{env:API_TOKEN}}' },
          body: { name: '{{userName}}' },
          assertions: [{ type: 'status', expected: 201 }],
          extract: { userId: '$.data["user-id"]' },
        },
      ],
    });
    assert.equal(scenario.baseURL, 'http://127.0.0.1:3000/api/');
    assert.deepEqual(scenario.allowedOrigins, ['http://127.0.0.1:3000']);
    assert.equal(scenario.requests[0].method, 'POST');
    assert.equal(scenario.requests[0].assertions[0].operator, 'equals');
    assert.deepEqual(scenario.requests[0].extract[0].tokens, ['data', 'user-id']);
    assert.deepEqual(parseApiJsonPath('$.items[0].name'), ['items', 0, 'name']);
    assert.equal(readApiJsonPath({ items: [{ name: 'A' }] }, ['items', 0, 'name']), 'A');
  });

  it('拒绝无断言、重复 ID、未授权绝对 URL 和非法正则', () => {
    assert.throws(
      () =>
        normalizeApiScenario({
          baseURL: 'http://127.0.0.1:3000',
          requests: [{ id: 'a', url: '/a', assertions: [] }],
        }),
      (error: any) => error.code === 'API_SCENARIO_INVALID',
    );
    assert.throws(
      () =>
        normalizeApiScenario({
          baseURL: 'http://127.0.0.1:3000',
          requests: [
            { id: 'a', url: '/a', assertions: [{ type: 'status', expected: 200 }] },
            { id: 'a', url: '/b', assertions: [{ type: 'status', expected: 200 }] },
          ],
        }),
      /请求 id 重复/,
    );
    assert.throws(
      () =>
        normalizeApiScenario({
          requests: [
            {
              id: 'a',
              url: 'https://other.example.test/a',
              assertions: [{ type: 'status', expected: 200 }],
            },
          ],
        }),
      /allowedOrigins/,
    );
    assert.throws(
      () =>
        normalizeApiScenario({
          baseURL: 'http://127.0.0.1:3000',
          requests: [
            {
              id: 'a',
              url: '/a',
              assertions: [{ type: 'text', operator: 'matches', expected: '[' }],
            },
          ],
        }),
      /正则不合法/,
    );
    assert.throws(
      () =>
        normalizeApiScenario({
          baseURL: 'http://127.0.0.1:3000',
          requests: [
            {
              id: 'literal-header',
              url: '/a',
              headers: { Authorization: 'Bearer literal-secret' },
              assertions: [{ type: 'status', expected: 200 }],
            },
          ],
        }),
      /敏感请求头 Authorization/,
    );
    assert.throws(
      () =>
        normalizeApiScenario({
          baseURL: 'http://127.0.0.1:3000',
          requests: [
            {
              id: 'literal-body',
              url: '/a',
              body: { password: 'literal-secret' },
              assertions: [{ type: 'status', expected: 200 }],
            },
          ],
        }),
      /必须使用 \{\{env:NAME\}\} 引用/,
    );
    assert.throws(
      () =>
        normalizeApiScenario({
          baseURL: 'http://127.0.0.1:3000',
          requests: [
            {
              id: 'literal-query',
              url: '/a?token=literal-secret',
              assertions: [{ type: 'status', expected: 200 }],
            },
          ],
        }),
      /敏感查询参数 token/,
    );
  });
});

describe('API 场景执行', () => {
  it('串行执行请求、引用环境变量、提取响应并脱敏证据', async () => {
    const envToken = 'env-secret-token-123';
    const returnedToken = 'returned-secret-token-456';
    const seen: Array<{ url: string; authorization: string; body: string }> = [];
    const service = await listen(async (request, response) => {
      const body = await readBody(request);
      seen.push({
        url: request.url || '/',
        authorization: String(request.headers.authorization || ''),
        body,
      });
      response.setHeader('Content-Type', 'application/json');
      if (request.method === 'POST' && request.url === '/api/login') {
        assert.equal(request.headers.authorization, `Bearer ${envToken}`);
        response.end(
          JSON.stringify({
            ok: true,
            token: returnedToken,
            user: { id: 'u-42', name: 'Lantern API' },
          }),
        );
        return;
      }
      if (request.method === 'GET' && request.url === '/api/users/u-42') {
        assert.equal(request.headers.authorization, `Bearer ${returnedToken}`);
        response.end(
          JSON.stringify({
            id: 'u-42',
            name: 'Lantern API',
            token: returnedToken,
          }),
        );
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: 'not found' }));
    });
    try {
      const result = await executeApiScenario(
        {
          name: '登录并读取用户',
          baseURL: `${service.url}/api`,
          variables: { expectedName: 'Lantern API' },
          requests: [
            {
              id: 'login',
              method: 'POST',
              url: 'login',
              headers: { Authorization: 'Bearer {{env:API_TOKEN}}' },
              body: { name: '{{expectedName}}' },
              assertions: [
                { type: 'status', expected: 200 },
                { type: 'json', path: '$.user.name', expected: '{{expectedName}}' },
                { type: 'json', path: '$.token', operator: 'exists' },
              ],
              extract: {
                authToken: '$.token',
                userId: '$.user.id',
              },
            },
            {
              id: 'read',
              method: 'GET',
              url: 'users/{{userId}}',
              headers: { Authorization: 'Bearer {{authToken}}' },
              assertions: [
                { type: 'status', expected: 200 },
                { type: 'json', path: '$.name', expected: 'Lantern API' },
                { type: 'header', name: 'content-type', operator: 'contains', expected: 'json' },
                { type: 'responseTime', operator: 'less_than', expected: 5000 },
              ],
            },
          ],
        },
        { environment: { API_TOKEN: envToken } },
      );
      assert.equal(result.status, 'passed', JSON.stringify(result, null, 2));
      assert.deepEqual(result.summary, {
        total: 2,
        passed: 2,
        failed: 0,
        blocked: 0,
        skipped: 0,
      });
      assert.equal(seen[0].body, JSON.stringify({ name: 'Lantern API' }));
      assert.match(seen[1].url || '', /\/api\/users\/u-42$/);
      const serialized = JSON.stringify(result);
      assert.equal(serialized.includes(envToken), false);
      assert.equal(serialized.includes(returnedToken), false);
      assert.ok(serialized.includes('[redacted]'));
    } finally {
      await service.close();
    }
  });

  it('断言失败时返回 failed，且不会伪造通过', async () => {
    const service = await listen((_request, response) => {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ ok: true }));
    });
    try {
      const result = await executeApiScenario({
        baseURL: service.url,
        requests: [
          {
            id: 'status',
            url: '/status',
            assertions: [
              { type: 'status', expected: 201 },
              { type: 'json', path: '$.ok', expected: false },
            ],
          },
        ],
      });
      assert.equal(result.status, 'failed');
      assert.equal(result.steps[0].status, 'failed');
      assert.equal(result.steps[0].assertions[0].passed, false);
      assert.equal(result.steps[0].assertions[1].passed, false);
      assert.equal(result.summary.failed, 1);
    } finally {
      await service.close();
    }
  });

  it('允许同源重定向，阻断跳往未授权 origin 的重定向', async () => {
    let targetHits = 0;
    const target = await listen((_request, response) => {
      targetHits += 1;
      response.end('target');
    });
    const source = await listen((request, response) => {
      if (request.url === '/same') {
        response.statusCode = 302;
        response.setHeader('Location', '/final');
        response.end();
        return;
      }
      if (request.url === '/final') {
        response.end('ok');
        return;
      }
      response.statusCode = 302;
      response.setHeader('Location', `${target.url}/target`);
      response.end();
    });
    try {
      const allowed = await executeApiScenario({
        baseURL: source.url,
        requests: [
          {
            id: 'redirect',
            url: '/same',
            assertions: [{ type: 'text', expected: 'ok' }],
          },
        ],
      });
      assert.equal(allowed.status, 'passed');
      assert.equal(allowed.steps[0].redirects.length, 1);

      const blocked = await executeApiScenario({
        baseURL: source.url,
        requests: [
          {
            id: 'cross-origin',
            url: '/outside',
            assertions: [{ type: 'status', expected: 200 }],
          },
        ],
      });
      assert.equal(blocked.status, 'blocked');
      assert.equal(blocked.steps[0].errorCode, 'API_ORIGIN_NOT_ALLOWED');
      assert.equal(targetHits, 0);
    } finally {
      await source.close();
      await target.close();
    }
  });

  it('响应正文超过证据上限时裁剪，同时保留完整状态集合', async () => {
    const service = await listen((_request, response) => {
      response.setHeader('Content-Type', 'text/plain');
      response.end('x'.repeat(70_000));
    });
    try {
      const result = await executeApiScenario({
        baseURL: service.url,
        requests: [
          {
            id: 'large',
            url: '/large',
            assertions: [{ type: 'text', operator: 'contains', expected: 'xxx' }],
          },
        ],
      });
      assert.equal(result.status, 'passed');
      assert.equal(result.steps[0].response.bodyText.length, 64 * 1024);
      assert.equal(result.steps[0].response.truncated, false);
    } finally {
      await service.close();
    }
  });
});
