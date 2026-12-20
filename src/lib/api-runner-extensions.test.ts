import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';

import { importOpenApiScenario } from '../../builtin/api-runner/openapi.mjs';
import { executeApiScenario } from '../../builtin/api-runner/engine.mjs';

async function listen(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function readBuffer(request: http.IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe('API 执行器深度能力', () => {
  it('支持 form、multipart、GraphQL、条件、循环、并行与脚本钩子', async () => {
    const observed: Array<{ url: string; type: string; body: string }> = [];
    const service = await listen(async (request, response) => {
      const body = (await readBuffer(request)).toString('utf8');
      observed.push({
        url: request.url || '/',
        type: String(request.headers['content-type'] || ''),
        body,
      });
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ ok: true, items: [1, 2, 3] }));
    });
    try {
      const result = await executeApiScenario({
        baseURL: service.url,
        variables: { ids: ['a', 'b'] },
        requests: [
          {
            id: 'form',
            method: 'POST',
            url: '/form',
            bodyType: 'form',
            body: { name: 'lantern' },
            script: {
              preRequest: "ctx.request.headers['X-Script'] = 'yes';",
            },
            assertions: [{ type: 'status', expected: 200 }],
          },
          {
            id: 'multipart',
            method: 'POST',
            url: '/upload',
            bodyType: 'multipart',
            body: {
              title: { value: 'report' },
              file: {
                base64: Buffer.from('hello').toString('base64'),
                filename: 'a.txt',
                contentType: 'text/plain',
              },
            },
            assertions: [{ type: 'status', expected: 200 }],
          },
          {
            id: 'graphql',
            method: 'POST',
            url: '/graphql',
            bodyType: 'graphql',
            body: { query: 'query { ping }', variables: { n: 1 } },
            assertions: [{ type: 'status', expected: 200 }],
          },
          {
            id: 'loop',
            url: '/items/{{item}}',
            repeat: { forEach: 'ids', itemVariable: 'item' },
            assertions: [{ type: 'status', expected: 200 }],
          },
          {
            id: 'skip',
            url: '/never',
            when: 'false',
            assertions: [{ type: 'status', expected: 200 }],
          },
          {
            id: 'parallel',
            url: '/parallel',
            repeat: { count: 3, concurrency: 3 },
            assertions: [{ type: 'status', expected: 200 }],
          },
        ],
      });
      assert.equal(result.status, 'passed', JSON.stringify(result, null, 2));
      assert.equal(result.steps.filter((step) => step.status === 'passed').length, 8);
      assert.ok(result.steps.some((step) => step.skipped && step.id === 'skip'));
      assert.ok(observed.some((item) => item.url === '/items/a'));
      assert.ok(observed.some((item) => item.url === '/items/b'));
      assert.equal(observed.filter((item) => item.url === '/parallel').length, 3);
      assert.match(observed.find((item) => item.url === '/form')?.type || '', /urlencoded/);
      assert.match(observed.find((item) => item.url === '/upload')?.type || '', /multipart/);
      assert.match(observed.find((item) => item.url === '/graphql')?.body || '', /"query":"query/);
    } finally {
      await service.close();
    }
  });

  it('imports OpenAPI JSON and YAML as an explicit review scenario', () => {
    const document = `
openapi: 3.0.3
info:
  title: Demo API
  version: 1.0.0
servers:
  - url: http://127.0.0.1:4100/v1
paths:
  /users/{id}:
    get:
      operationId: getUser
      parameters:
        - in: path
          name: id
          required: true
          schema:
            type: string
            example: u-1
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                type: object
  /users:
    post:
      operationId: createUser
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                name:
                  type: string
      responses:
        "201":
          description: created
`;
    const imported = importOpenApiScenario(document);
    assert.equal(imported.operationCount, 2);
    assert.equal(imported.scenario.baseURL, 'http://127.0.0.1:4100/v1/');
    assert.equal(imported.scenario.requests.length, 2);
    const get: any = imported.scenario.requests.find((item: any) => item.id === 'getUser');
    assert.equal(get.url, '/users/{{id}}');
    assert.equal((imported.scenario.variables as any).id, 'u-1');
    const post: any = imported.scenario.requests.find((item: any) => item.id === 'createUser');
    assert.deepEqual(post.body, { name: 'string' });
    assert.equal(post.assertions[0].expected, 201);
  });
});
