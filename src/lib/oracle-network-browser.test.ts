import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';

import {
  callExplorer,
  startExplorer,
  stopAllExplorers,
} from '../../lh-plugins/uiauto-explorer/sessions.mjs';

let root = '';
let server: http.Server;
let target = '';
const hits = new Map<string, number>();

function hit(route: string) {
  hits.set(route, (hits.get(route) || 0) + 1);
}

async function listen(serverToStart: http.Server) {
  await new Promise<void>((resolve) => serverToStart.listen(0, '127.0.0.1', resolve));
  const address = serverToStart.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  return `http://127.0.0.1:${address.port}`;
}

function page(script: string) {
  return `<!doctype html>
  <title>网络模拟</title>
  <button id="result">loading</button>
  <script>
    const result = document.getElementById('result');
    ${script}
  </script>`;
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-browser-network-'));
  server = http.createServer((request, response) => {
    const route = new URL(request.url || '/', 'http://127.0.0.1').pathname;
    hit(route);
    if (route === '/mock-page') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(
        page(
          `fetch('/api/order').then(r => r.json()).then(x => result.textContent = x.status).catch(() => result.textContent = 'failed')`,
        ),
      );
      return;
    }
    if (route === '/block-page') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(
        page(
          `fetch('/api/blocked').then(r => r.json()).then(x => result.textContent = x.status).catch(() => result.textContent = 'blocked')`,
        ),
      );
      return;
    }
    if (route === '/real-page') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(
        page(
          `fetch('/api/real').then(r => r.json()).then(x => result.textContent = x.status).catch(() => result.textContent = 'failed')`,
        ),
      );
      return;
    }
    if (route === '/api/order') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ status: 'real-order' }));
      return;
    }
    if (route === '/api/blocked') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ status: 'real-blocked' }));
      return;
    }
    if (route === '/api/real') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ status: 'real' }));
      return;
    }
    response.statusCode = 404;
    response.end('not found');
  });
  target = await listen(server);
});

afterEach(() => {
  stopAllExplorers();
  hits.clear();
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
});

describe('浏览器网络 Mock 与阻断接线', () => {
  it('启动时安装规则，Mock 请求不访问真实上游，Block 请求被浏览器中止', async () => {
    const sessionId = 'network-startup-rules';
    await startExplorer({
      baseDir: root,
      project: { dir: path.resolve('.') },
      sessionId,
      baseURL: target,
      headed: false,
      storageState: '',
      allowedOrigins: [target],
      networkRules: [
        {
          id: 'mock-order',
          label: '模拟已支付订单',
          match: { method: 'GET', resourceType: 'fetch', urlPattern: `${target}/api/order` },
          action: 'mock',
          response: { status: 200, body: { status: 'mocked-order' } },
        },
        {
          id: 'block-order',
          match: { method: 'GET', resourceType: 'fetch', urlPattern: `${target}/api/blocked` },
          action: 'block',
        },
      ],
    });

    const mocked = await callExplorer(sessionId, 'open', { url: '/mock-page', settle: 100 });
    assert.match(mocked.snapshot, /mocked-order/);
    assert.equal(hits.get('/api/order') || 0, 0);

    const blocked = await callExplorer(sessionId, 'open', { url: '/block-page', settle: 100 });
    assert.match(blocked.snapshot, /blocked/);
    assert.equal(hits.get('/api/blocked') || 0, 0);

    const network = await callExplorer(sessionId, 'network', {});
    assert.equal(network.simulationManifest.simulated, true);
    assert.equal(network.simulationManifest.counts.mock, 1);
    assert.equal(network.simulationManifest.counts.block, 1);
    assert.ok(
      network.simulations.some(
        (item: { matchedRuleId?: string; simulated?: boolean; action?: string }) =>
          item.matchedRuleId === 'mock-order' && item.simulated && item.action === 'mock',
      ),
    );
    assert.ok(
      network.simulations.some(
        (item: { matchedRuleId?: string; action?: string }) =>
          item.matchedRuleId === 'block-order' && item.action === 'block',
      ),
    );
  });

  it('运行中更新规则后无需重启浏览器即可从真实响应切换为模拟响应', async () => {
    const sessionId = 'network-live-update';
    await startExplorer({
      baseDir: root,
      project: { dir: path.resolve('.') },
      sessionId,
      baseURL: target,
      headed: false,
      storageState: '',
      allowedOrigins: [target],
    });
    const real = await callExplorer(sessionId, 'open', { url: '/real-page', settle: 100 });
    assert.match(real.snapshot, /real/);
    assert.equal(hits.get('/api/real'), 1);

    await callExplorer(sessionId, 'configureNetwork', {
      rules: [
        {
          id: 'mock-real',
          match: { method: 'GET', resourceType: 'fetch', urlPattern: `${target}/api/real` },
          action: 'mock',
          response: { status: 200, body: { status: 'now-mocked' } },
        },
      ],
    });
    const mocked = await callExplorer(sessionId, 'open', { url: '/real-page', settle: 100 });
    assert.match(mocked.snapshot, /now-mocked/);
    assert.equal(hits.get('/api/real'), 1);
    const network = await callExplorer(sessionId, 'network', {});
    assert.ok(
      network.simulations.some(
        (item: { matchedRuleId?: string; simulated?: boolean }) =>
          item.matchedRuleId === 'mock-real' && item.simulated,
      ),
    );
  });

  it('文档导航即使命中 Mock 也不能绕过允许来源守卫', async () => {
    const sessionId = 'network-navigation-guard';
    await startExplorer({
      baseDir: root,
      project: { dir: path.resolve('.') },
      sessionId,
      baseURL: target,
      headed: false,
      storageState: '',
      allowedOrigins: [target],
      networkRules: [
        {
          id: 'mock-outside-document',
          match: { resourceType: 'document', urlPattern: 'https://outside.example.test/*' },
          action: 'mock',
          response: {
            status: 200,
            headers: { 'content-type': 'text/html' },
            body: '<title>outside</title><h1>outside</h1>',
          },
        },
      ],
    });
    await assert.rejects(
      callExplorer(sessionId, 'open', {
        url: 'https://outside.example.test/secret',
        settle: 0,
      }),
      /跨域导航已拦截/,
    );
  });
});
