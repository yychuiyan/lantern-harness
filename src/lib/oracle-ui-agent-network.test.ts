import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import connect from 'connect';
import { after, before, describe, it } from 'node:test';

import { __resetSpaceContext, setActiveRoot } from '../../builtin/session/space-context.mjs';
import { lhUiautoPlugin } from '../../lh-plugins/lh-uiauto.mjs';
import { stopAllExplorers } from '../../lh-plugins/uiauto-explorer/sessions.mjs';

let space = '';
let projectDir = '';
let apiBase = '';
let targetBase = '';
let oracleServer: http.Server;
let targetServer: http.Server;
let apiHits = 0;

async function listen(server: http.Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  return address.port;
}

async function request<T>(
  route: string,
  init?: RequestInit,
): Promise<{ status: number; data: T & { ok?: boolean; error?: string } }> {
  const response = await fetch(`${apiBase}${route}`, init);
  const data = await response.json();
  return { status: response.status, data };
}

before(async () => {
  space = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-ui-agent-network-space-'));
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-ui-agent-network-project-'));
  __resetSpaceContext();
  setActiveRoot(space);
  fs.writeFileSync(
    path.join(projectDir, 'package.json'),
    JSON.stringify({ name: 'network-project', devDependencies: { playwright: '*' } }),
  );
  fs.symlinkSync(
    path.resolve('node_modules'),
    path.join(projectDir, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  targetServer = http.createServer((request, response) => {
    const route = new URL(request.url || '/', 'http://127.0.0.1').pathname;
    if (route === '/api/order') {
      apiHits += 1;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ status: 'real-order' }));
      return;
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(
      `<!doctype html><title>UI Agent 网络模拟</title><button id="result">loading</button>
      <script>fetch('/api/order').then(r => r.json()).then(x => document.getElementById('result').textContent = x.status)</script>`,
    );
  });
  const targetPort = await listen(targetServer);
  targetBase = `http://127.0.0.1:${targetPort}`;

  const app = connect();
  const configure = lhUiautoPlugin().configureServer as unknown as (server: {
    config: { root: string };
    middlewares: connect.Server;
  }) => void;
  configure({ config: { root: space }, middlewares: app });
  oracleServer = http.createServer(app);
  const apiPort = await listen(oracleServer);
  apiBase = `http://127.0.0.1:${apiPort}/__tb_uiauto`;
});

after(async () => {
  stopAllExplorers();
  await new Promise<void>((resolve) => oracleServer?.close(() => resolve()));
  await new Promise<void>((resolve) => targetServer?.close(() => resolve()));
  __resetSpaceContext();
  fs.rmSync(space, { recursive: true, force: true });
  fs.rmSync(projectDir, { recursive: true, force: true });
});

describe('UI Agent 网络模拟设置', () => {
  it('规则随生成会话保存，关闭并重开浏览器后继续生效', async () => {
    const createdProject = await request<{ project: { id: string } }>('/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        dir: projectDir,
        name: '网络模拟项目',
        framework: 'playwright',
      }),
    });
    assert.equal(createdProject.status, 200, JSON.stringify(createdProject.data));
    const prepared = await request<{ session: { id: string } }>('/agent/prepare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: createdProject.data.project.id,
        title: '订单网络模拟',
        headed: false,
        target: 'ts',
        baseURL: targetBase,
        source: '打开订单页并读取状态',
      }),
    });
    assert.equal(prepared.status, 200);
    const sessionId = prepared.data.session.id;
    const rules = [
      {
        id: 'mock-order',
        match: { method: 'GET', resourceType: 'fetch', urlPattern: `${targetBase}/api/order` },
        action: 'mock',
        response: { status: 200, body: { status: 'mocked-order' } },
      },
    ];

    const opened = await request<{ snapshot: string }>('/agent/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        url: '/',
        settle: 100,
        networkRules: rules,
      }),
    });
    assert.equal(opened.status, 200, JSON.stringify(opened.data));
    assert.match(opened.data.snapshot, /mocked-order/);
    assert.equal(apiHits, 0);

    const session = await request<{
      session: {
        networkRules: Array<{
          id: string;
          action: string;
          response?: { headers?: Record<string, string>; body?: { status?: string } };
        }>;
      };
    }>(`/agent/session?id=${encodeURIComponent(sessionId)}`);
    assert.equal(session.data.session.networkRules.length, 1);
    assert.equal(session.data.session.networkRules[0].id, 'mock-order');
    assert.equal(session.data.session.networkRules[0].action, 'mock');
    assert.equal(session.data.session.networkRules[0].response?.body?.status, 'mocked-order');
    assert.match(
      session.data.session.networkRules[0].response?.headers?.['content-type'] || '',
      /application\/json/,
    );

    const closed = await request('/agent/close', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    });
    assert.equal(closed.status, 200);

    const reopened = await request<{ snapshot: string }>('/agent/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, url: '/', settle: 100 }),
    });
    assert.equal(reopened.status, 200, JSON.stringify(reopened.data));
    assert.match(reopened.data.snapshot, /mocked-order/);
    assert.equal(apiHits, 0);

    const network = await request<{
      simulations: Array<{ matchedRuleId?: string; simulated?: boolean }>;
      simulationManifest: { simulated?: boolean };
    }>('/agent/network', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    });
    assert.equal(network.data.simulationManifest.simulated, true);
    assert.ok(
      network.data.simulations.some(
        (item) => item.matchedRuleId === 'mock-order' && item.simulated === true,
      ),
    );
  });
});
