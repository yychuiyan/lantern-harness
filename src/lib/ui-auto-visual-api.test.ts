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
let targetServer: http.Server;
let apiServer: http.Server;

async function listen(server: http.Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  return address.port;
}

async function request<T>(
  route: string,
  init?: RequestInit,
): Promise<{ status: number; data: T & { ok?: boolean; error?: string; code?: string } }> {
  const response = await fetch(`${apiBase}${route}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
  });
  const data = await response.json();
  return { status: response.status, data };
}

function targetHtml(mode: string) {
  if (mode === 'a11y-good') {
    return `<!doctype html>
      <html lang="zh-CN">
        <head>
          <meta charset="utf-8" />
          <title>无障碍通过页面</title>
          <style>
            body { margin: 24px; font-family: sans-serif; background: #fff; color: #111; }
            button:focus, input:focus { outline: 2px solid #0b57d0; outline-offset: 2px; }
          </style>
        </head>
        <body>
          <main>
            <h1>账户设置</h1>
            <label for="name">显示名称</label>
            <input id="name" />
            <button type="button">保存</button>
            <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" alt="图标说明" />
          </main>
        </body>
      </html>`;
  }
  if (mode === 'a11y-trap') {
    return `<!doctype html>
      <html lang="zh-CN">
        <head><meta charset="utf-8" /><title>焦点陷阱页面</title></head>
        <body>
          <main>
            <h1>焦点陷阱</h1>
            <button id="first" type="button">第一个</button>
            <button id="second" type="button">第二个</button>
          </main>
          <script>
            document.getElementById('second').addEventListener('focus', () => {
              document.getElementById('first').focus();
            });
          </script>
        </body>
      </html>`;
  }
  if (mode === 'a11y-bad') {
    return `<!doctype html>
      <html>
        <head>
          <meta charset="utf-8" />
          <title>无障碍问题页面</title>
          <style>
            body { margin: 24px; font-family: sans-serif; background: #fff; color: #222; }
            .low { color: #bbb; background: #fff; }
            button {
              appearance: none;
              border: 0;
              padding: 2px;
              background: #fff;
              color: #222;
              font: inherit;
            }
            button:focus {
              outline: none;
              box-shadow: none;
              background-color: #fff;
              border-color: transparent;
              color: #222;
              text-decoration: none;
            }
            .custom { display: inline-block; padding: 2px; }
          </style>
        </head>
        <body>
          <main>
            <h1>问题页面</h1>
            <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" />
            <p class="low">对比度不足的说明文字</p>
            <button type="button">无焦点样式</button>
            <div class="custom" role="button" tabindex="2">高优先级按钮</div>
          </main>
        </body>
      </html>`;
  }
  const color = mode === 'content' ? '#d9483b' : '#2878c8';
  const left = mode === 'layout' ? 72 : 20;
  return `<!doctype html>
  <html>
    <head>
      <meta charset="utf-8" />
      <title>视觉差异验证</title>
      <style>
        html, body { margin: 0; background: #fff; font-family: sans-serif; }
        #panel { position: absolute; top: 20px; left: ${left}px; width: 40px; height: 40px; background: ${color}; }
        #caption { position: absolute; top: 10px; left: 150px; color: #222; }
      </style>
    </head>
    <body>
      <div id="panel"></div>
      <span id="caption">视觉差异固定页面</span>
    </body>
  </html>`;
}

before(async () => {
  space = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-visual-api-space-'));
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-visual-api-project-'));
  __resetSpaceContext();
  setActiveRoot(space);
  fs.writeFileSync(
    path.join(projectDir, 'package.json'),
    JSON.stringify({ name: 'visual-project', devDependencies: { playwright: '*' } }),
  );
  fs.symlinkSync(
    path.resolve('node_modules'),
    path.join(projectDir, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  targetServer = http.createServer((request, response) => {
    const url = new URL(request.url || '/', 'http://127.0.0.1');
    if (url.searchParams.get('csp') === '1') {
      response.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; img-src data:",
      );
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(targetHtml(url.searchParams.get('mode') || 'base'));
  });
  const targetPort = await listen(targetServer);
  targetBase = `http://127.0.0.1:${targetPort}`;

  const app = connect();
  const configure = lhUiautoPlugin().configureServer as unknown as (server: {
    config: { root: string };
    middlewares: connect.Server;
  }) => void;
  configure({ config: { root: space }, middlewares: app });
  apiServer = http.createServer(app);
  const apiPort = await listen(apiServer);
  apiBase = `http://127.0.0.1:${apiPort}/__tb_uiauto`;
});

after(async () => {
  stopAllExplorers();
  await new Promise<void>((resolve) => apiServer?.close(() => resolve()));
  await new Promise<void>((resolve) => targetServer?.close(() => resolve()));
  __resetSpaceContext();
  fs.rmSync(space, { recursive: true, force: true });
  fs.rmSync(projectDir, { recursive: true, force: true });
});

describe('视觉观察与截图差异 API', () => {
  it('捕获基线、比较内容与布局变化，并保存基线和差异图片', async () => {
    const createdProject = await request<{ project: { id: string } }>('/projects', {
      method: 'POST',
      body: JSON.stringify({ dir: projectDir, name: '视觉项目', framework: 'playwright' }),
    });
    assert.equal(createdProject.status, 200, JSON.stringify(createdProject.data));
    const prepared = await request<{ session: { id: string } }>('/agent/prepare', {
      method: 'POST',
      body: JSON.stringify({
        projectId: createdProject.data.project.id,
        title: '订单卡片视觉回归',
        target: 'ts',
        baseURL: targetBase,
        source: '验证固定区域视觉变化',
      }),
    });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.data));
    const sessionId = prepared.data.session.id;
    const clip = { x: 0, y: 0, width: 220, height: 90 };

    const notOpen = await request('/agent/visual/capture', {
      method: 'POST',
      body: JSON.stringify({ sessionId, key: 'orders/card', clip }),
    });
    assert.equal(notOpen.status, 409);
    assert.equal(notOpen.data.code, 'VISUAL_BROWSER_NOT_OPEN');

    const opened = await request('/agent/open', {
      method: 'POST',
      body: JSON.stringify({ sessionId, url: '/?mode=base', settle: 50 }),
    });
    assert.equal(opened.status, 200, JSON.stringify(opened.data));
    const captured = await request<{
      observation: { id: string; width: number; height: number; sha256: string; imageUrl: string };
    }>('/agent/visual/capture', {
      method: 'POST',
      body: JSON.stringify({
        sessionId,
        key: 'orders/card',
        label: '订单卡片基线',
        stepId: 'p1',
        clip,
      }),
    });
    assert.equal(captured.status, 200, JSON.stringify(captured.data));
    assert.equal(captured.data.observation.width, 220);
    assert.equal(captured.data.observation.height, 90);
    assert.match(captured.data.observation.sha256, /^[a-f0-9]{64}$/);
    assert.match(captured.data.observation.imageUrl, /\/visual\/observations\/vis_/);

    const beforeSet = await request<{ revision: number }>('/visual/baselines');
    assert.equal(beforeSet.status, 200);
    assert.equal(beforeSet.data.revision, 0);
    const set = await request<{
      revision: number;
      baseline: { observationId: string; baselineVersion: number };
    }>('/visual/baselines', {
      method: 'POST',
      body: JSON.stringify({
        key: 'orders/card',
        observationId: captured.data.observation.id,
        expectedRevision: 0,
        actor: 'visual-test',
      }),
    });
    assert.equal(set.status, 200, JSON.stringify(set.data));
    assert.equal(set.data.revision, 1);
    assert.equal(set.data.baseline.baselineVersion, 1);

    const identical = await request<{
      comparison: { id: string; classification: string; status: string };
    }>('/agent/visual/compare', {
      method: 'POST',
      body: JSON.stringify({ sessionId, key: 'orders/card', clip }),
    });
    assert.equal(identical.status, 200, JSON.stringify(identical.data));
    assert.equal(identical.data.comparison.status, 'passed');
    assert.equal(identical.data.comparison.classification, 'identical');

    await request('/agent/open', {
      method: 'POST',
      body: JSON.stringify({ sessionId, url: '/?mode=content', settle: 50 }),
    });
    const content = await request<{
      comparison: {
        id: string;
        classification: string;
        status: string;
        images: Record<string, { imageUrl: string }>;
      };
    }>('/agent/visual/compare', {
      method: 'POST',
      body: JSON.stringify({
        sessionId,
        key: 'orders/card',
        clip,
        ignoreRegions: [{ x: 0, y: 50, width: 220, height: 40, label: '空白区域' }],
      }),
    });
    assert.equal(content.status, 200, JSON.stringify(content.data));
    assert.equal(content.data.comparison.status, 'different');
    assert.equal(content.data.comparison.classification, 'content');
    assert.match(content.data.comparison.images.diff.imageUrl, /\/visual\/comparisons\/cmp_/);

    const image = await request<{
      kind: string;
      mediaType: string;
      width: number;
      height: number;
      sha256: string;
      data: string;
    }>('/visual/image', {
      method: 'POST',
      body: JSON.stringify({
        comparisonId: content.data.comparison.id,
        kind: 'diff',
        forModel: true,
      }),
    });
    assert.equal(image.status, 200, JSON.stringify(image.data));
    assert.equal(image.data.kind, 'diff');
    assert.equal(image.data.mediaType, 'image/png');
    assert.equal(image.data.width, 220);
    assert.equal(image.data.height, 90);
    assert.equal(Buffer.from(image.data.data, 'base64').length > 0, true);
    assert.match(image.data.sha256, /^[a-f0-9]{64}$/);
    const imageResponse = await fetch(
      `${apiBase.replace(/\/__tb_uiauto$/, '')}${content.data.comparison.images.diff.imageUrl}`,
    );
    assert.equal(imageResponse.status, 200);
    assert.equal(imageResponse.headers.get('content-type'), 'image/png');
    assert.equal((await imageResponse.arrayBuffer()).byteLength > 0, true);

    await request('/agent/open', {
      method: 'POST',
      body: JSON.stringify({ sessionId, url: '/?mode=layout', settle: 50 }),
    });
    const layout = await request<{
      comparison: { classification: string; regions: Array<{ kind: string }> };
    }>('/agent/visual/compare', {
      method: 'POST',
      body: JSON.stringify({ sessionId, key: 'orders/card', clip }),
    });
    assert.equal(layout.status, 200, JSON.stringify(layout.data));
    assert.equal(layout.data.comparison.classification, 'layout');
    assert.ok(layout.data.comparison.regions.some((region) => region.kind === 'layout'));

    const comparisons = await request<{ total: number }>(
      '/visual/comparisons?key=orders%2Fcard&limit=10',
    );
    assert.equal(comparisons.status, 200);
    assert.equal(comparisons.data.total, 3);
    const detail = await request(`/visual/comparisons/${content.data.comparison.id}`);
    assert.equal(detail.status, 200);
    const baseline = await request(`/visual/baselines/${encodeURIComponent('orders/card')}`);
    assert.equal(baseline.status, 200);

    const removed = await request('/visual/baselines/orders%2Fcard', {
      method: 'DELETE',
      body: JSON.stringify({ expectedRevision: set.data.revision }),
    });
    assert.equal(removed.status, 200, JSON.stringify(removed.data));
  });

  it('用真实 Chromium 扫描 WCAG、对比度和 Tab 顺序，并持久化无障碍审计', async () => {
    const a11yProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-a11y-api-project-'));
    try {
      fs.writeFileSync(
        path.join(a11yProjectDir, 'package.json'),
        JSON.stringify({ name: 'a11y-project', devDependencies: { playwright: '*' } }),
      );
      fs.symlinkSync(
        path.resolve('node_modules'),
        path.join(a11yProjectDir, 'node_modules'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const createdProject = await request<{ project: { id: string } }>('/projects', {
        method: 'POST',
        body: JSON.stringify({ dir: a11yProjectDir, name: '无障碍项目', framework: 'playwright' }),
      });
      assert.equal(createdProject.status, 200, JSON.stringify(createdProject.data));
      const prepared = await request<{ session: { id: string } }>('/agent/prepare', {
        method: 'POST',
        body: JSON.stringify({
          projectId: createdProject.data.project.id,
          title: '页面无障碍审计',
          target: 'ts',
          baseURL: targetBase,
          source: '扫描 WCAG 与键盘焦点',
        }),
      });
      assert.equal(prepared.status, 200, JSON.stringify(prepared.data));
      const sessionId = prepared.data.session.id;

      const notOpen = await request('/agent/accessibility/scan', {
        method: 'POST',
        body: JSON.stringify({ sessionId }),
      });
      assert.equal(notOpen.status, 409);
      assert.equal(notOpen.data.code, 'ACCESSIBILITY_BROWSER_NOT_OPEN');

      await request('/agent/open', {
        method: 'POST',
        body: JSON.stringify({ sessionId, url: '/?mode=a11y-good&csp=1', settle: 50 }),
      });
      const good = await request<{
        audit: {
          id: string;
          status: string;
          summary: { contrast: { violations: number } };
          keyboard: { missingFocusIndicators: number; tabbableCount: number };
        };
      }>('/agent/accessibility/scan', {
        method: 'POST',
        body: JSON.stringify({
          sessionId,
          stepId: 'p1',
          failOnImpact: 'serious',
          keyboard: true,
          maxTabs: 10,
        }),
      });
      assert.equal(good.status, 200, JSON.stringify(good.data));
      assert.equal(good.data.audit.status, 'passed');
      assert.equal(good.data.audit.summary.contrast.violations, 0);
      assert.equal(good.data.audit.keyboard.missingFocusIndicators, 0);
      assert.equal(good.data.audit.keyboard.tabbableCount >= 2, true);

      await request('/agent/open', {
        method: 'POST',
        body: JSON.stringify({ sessionId, url: '/?mode=a11y-bad', settle: 50 }),
      });
      const bad = await request<{
        audit: {
          id: string;
          status: string;
          violations: Array<{ id: string }>;
          summary: { contrast: { violations: number } };
          keyboard: {
            positiveTabindexCount: number;
            missingFocusIndicators: number;
            order: Array<{ role: string; name: string }>;
            issues: Array<{ id: string }>;
          };
        };
      }>('/agent/accessibility/scan', {
        method: 'POST',
        body: JSON.stringify({
          sessionId,
          stepId: 'p2',
          failOnImpact: 'serious',
          keyboard: true,
          maxTabs: 8,
        }),
      });
      assert.equal(bad.status, 200, JSON.stringify(bad.data));
      assert.equal(bad.data.audit.status, 'issues');
      const ids = bad.data.audit.violations.map((item) => item.id);
      assert.ok(ids.includes('image-alt'));
      assert.ok(ids.includes('color-contrast'));
      assert.equal(bad.data.audit.summary.contrast.violations > 0, true);
      assert.equal(bad.data.audit.keyboard.positiveTabindexCount, 1);
      assert.equal(bad.data.audit.keyboard.missingFocusIndicators >= 1, true);
      assert.equal(bad.data.audit.keyboard.order[0]?.name, '高优先级按钮');
      assert.ok(bad.data.audit.keyboard.issues.some((issue) => issue.id === 'positive-tabindex'));
      assert.ok(
        bad.data.audit.keyboard.issues.some((issue) => issue.id === 'focus-indicator-missing'),
      );

      await request('/agent/open', {
        method: 'POST',
        body: JSON.stringify({ sessionId, url: '/?mode=a11y-trap', settle: 50 }),
      });
      const trapped = await request<{
        audit: {
          status: string;
          keyboard: {
            cycleDetected: boolean;
            possibleTrap: boolean;
            issues: Array<{ id: string }>;
          };
        };
      }>('/agent/accessibility/scan', {
        method: 'POST',
        body: JSON.stringify({
          sessionId,
          failOnImpact: 'serious',
          keyboard: true,
          maxTabs: 6,
        }),
      });
      assert.equal(trapped.status, 200, JSON.stringify(trapped.data));
      assert.equal(trapped.data.audit.status, 'issues');
      assert.equal(trapped.data.audit.keyboard.cycleDetected, true);
      assert.equal(trapped.data.audit.keyboard.possibleTrap, true);
      assert.ok(
        trapped.data.audit.keyboard.issues.some((issue) => issue.id === 'keyboard-focus-trap'),
      );

      const list = await request<{ total: number }>('/accessibility/audits?status=issues&limit=10');
      assert.equal(list.status, 200);
      assert.equal(list.data.total, 2);
      const detail = await request(`/accessibility/audits/${bad.data.audit.id}`);
      assert.equal(detail.status, 200);
      const unconfirmed = await request('/accessibility/prune', {
        method: 'POST',
        body: JSON.stringify({ retainDays: 30 }),
      });
      assert.equal(unconfirmed.status, 400);
      const pruned = await request<{ removed: number }>('/accessibility/prune', {
        method: 'POST',
        body: JSON.stringify({ retainDays: 30, confirm: true }),
      });
      assert.equal(pruned.status, 200);
      assert.equal(pruned.data.removed, 0);

      await request('/agent/close', {
        method: 'POST',
        body: JSON.stringify({ sessionId }),
      });
      const closed = await request('/agent/accessibility/scan', {
        method: 'POST',
        body: JSON.stringify({ sessionId }),
      });
      assert.equal(closed.status, 409);
      assert.equal(closed.data.code, 'ACCESSIBILITY_BROWSER_NOT_OPEN');
    } finally {
      fs.rmSync(a11yProjectDir, { recursive: true, force: true });
    }
  });
});
