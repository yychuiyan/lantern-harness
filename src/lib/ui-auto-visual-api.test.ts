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
  if (mode.startsWith('object-')) {
    const color =
      mode === 'object-red' ? '#dc2626' : mode === 'object-blank' ? 'transparent' : '#2563eb';
    const draw =
      mode === 'object-blank'
        ? "ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 180, 100);"
        : `ctx.fillStyle = '#f8fafc'; ctx.fillRect(0, 0, 180, 100);
           ctx.fillStyle = '${color}';
           ctx.fillRect(18, 58, 24, 28);
           ctx.fillRect(56, 38, 24, 48);
           ctx.fillRect(94, 22, 24, 64);
           ctx.strokeStyle = '${color}'; ctx.lineWidth = 6;
           ctx.beginPath(); ctx.moveTo(16, 48); ctx.lineTo(64, 24);
           ctx.lineTo(104, 36); ctx.lineTo(164, 12); ctx.stroke();`;
    return `<!doctype html>
      <html lang="zh-CN">
        <head><meta charset="utf-8" /><title>视觉对象页面</title></head>
        <body style="margin:0;background:#fff">
          <canvas id="sales-chart" role="img" tabindex="0"
            aria-label="销售趋势图" data-testid="sales-chart"
            width="180" height="100" style="position:absolute;left:40px;top:80px;width:180px;height:100px"
            onclick="void 0"></canvas>
          <script>
            const canvas = document.getElementById('sales-chart');
            const ctx = canvas.getContext('2d');
            ${draw}
          </script>
        </body>
      </html>`;
  }
  if (mode === 'anchor-a' || mode === 'anchor-b') {
    const name = mode === 'anchor-a' ? '保存订单' : '继续提交';
    return `<!doctype html>
      <html lang="zh-CN">
        <head>
          <meta charset="utf-8" />
          <title>视觉锚点页面</title>
          <style>
            html, body { margin: 0; background: #fff; font-family: sans-serif; }
            .primary, .decoy {
              position: absolute; top: 96px; width: 180px; height: 56px;
              border: 0; border-radius: 10px; color: #fff; font-size: 24px;
              display: grid; place-items: center;
            }
            .primary { left: 80px; background: #2563eb; }
            .decoy { left: 520px; background: #dc2626; }
          </style>
        </head>
        <body>
          <main>
            <button class="primary" id="anchor-primary" type="button" aria-label="${name}" aria-hidden="false">
              <span aria-hidden="true">→</span>
            </button>
            <button class="decoy" id="anchor-decoy" type="button" aria-label="删除订单">
              <span aria-hidden="true">×</span>
            </button>
          </main>
        </body>
      </html>`;
  }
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
        headed: false,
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
          headed: false,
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

  it('用真实 Chromium 捕获视觉锚点并只返回更新后的语义定位器', async () => {
    const anchorProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-anchor-project-'));
    try {
      fs.writeFileSync(
        path.join(anchorProjectDir, 'package.json'),
        JSON.stringify({ name: 'anchor-project', devDependencies: { playwright: '*' } }),
      );
      fs.symlinkSync(
        path.resolve('node_modules'),
        path.join(anchorProjectDir, 'node_modules'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const createdProject = await request<{ project: { id: string } }>('/projects', {
        method: 'POST',
        body: JSON.stringify({
          dir: anchorProjectDir,
          name: '视觉锚点项目',
          framework: 'playwright',
        }),
      });
      assert.equal(createdProject.status, 200, JSON.stringify(createdProject.data));
      const prepared = await request<{ session: { id: string } }>('/agent/prepare', {
        method: 'POST',
        body: JSON.stringify({
          projectId: createdProject.data.project.id,
          title: '视觉锚点辅助定位',
          headed: false,
          target: 'ts',
          baseURL: targetBase,
          source: '元素名称变化后通过视觉锚点重新绑定语义定位器',
          strictRefs: true,
        }),
      });
      assert.equal(prepared.status, 200, JSON.stringify(prepared.data));
      const sessionId = prepared.data.session.id;
      const opened = await request<{ snapshot: string }>('/agent/open', {
        method: 'POST',
        body: JSON.stringify({ sessionId, url: '/?mode=anchor-a', settle: 50 }),
      });
      assert.equal(opened.status, 200, JSON.stringify(opened.data));
      const targetRef = /button "保存订单"[^\n]*\[ref=([^\]]+)\]/.exec(opened.data.snapshot)?.[1];
      assert.ok(targetRef, '初始快照应包含主按钮的临时 ref');
      const captured = await request<{
        revision: number;
        anchor: {
          id: string;
          locator: { kind: string; role: string; name: string };
          semantic: { name: string; strong: boolean };
          viewport: { width: number; height: number };
          region: { x: number; y: number; width: number; height: number };
          imageUrl: string;
          signature: { width: number; height: number };
        };
        coordinateActionAllowed: boolean;
      }>('/agent/visual/anchor/capture', {
        method: 'POST',
        body: JSON.stringify({
          sessionId,
          ref: targetRef,
          key: 'orders/primary',
          stepId: 'p1',
        }),
      });
      assert.equal(captured.status, 200, JSON.stringify(captured.data));
      assert.equal(captured.data.revision, 1);
      assert.equal(captured.data.coordinateActionAllowed, false);
      assert.equal(captured.data.anchor.locator.kind, 'role');
      assert.equal(captured.data.anchor.semantic.name, '保存订单');
      assert.equal(captured.data.anchor.semantic.strong, true);
      assert.equal(captured.data.anchor.region.width, 180);
      assert.match(captured.data.anchor.imageUrl, /\/visual\/anchors\/anc_.*\/image/);

      const renamed = await request('/agent/open', {
        method: 'POST',
        body: JSON.stringify({ sessionId, url: '/?mode=anchor-b', settle: 50 }),
      });
      assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
      const resolved = await request<{
        anchor: { id: string };
        resolution: {
          matched: boolean;
          scope: string;
          nameChanged: boolean;
          visual: { score: number };
          recommended: Record<string, unknown>;
          alternatives: Array<{ locator: Record<string, unknown> }>;
          coordinateActionAllowed: boolean;
        };
      }>('/agent/visual/anchor/resolve', {
        method: 'POST',
        body: JSON.stringify({
          sessionId,
          anchorId: captured.data.anchor.id,
          scope: 'region',
          threshold: 0.86,
          margin: 0.04,
        }),
      });
      assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
      assert.equal(
        resolved.data.resolution.matched,
        true,
        JSON.stringify(resolved.data.resolution),
      );
      assert.equal(resolved.data.resolution.scope, 'region');
      assert.equal(resolved.data.resolution.nameChanged, true);
      assert.equal(resolved.data.resolution.visual.score, 1);
      assert.equal(resolved.data.resolution.recommended.kind, 'role');
      assert.equal(resolved.data.resolution.recommended.role, 'button');
      assert.equal(resolved.data.resolution.recommended.name, '继续提交');
      assert.equal('x' in resolved.data.resolution.recommended, false);
      assert.equal('y' in resolved.data.resolution.recommended, false);
      assert.equal(resolved.data.resolution.coordinateActionAllowed, false);

      const listed = await request<{
        total: number;
        revision: number;
        anchors: Array<{ id: string }>;
      }>('/visual/anchors?sessionId=' + sessionId);
      assert.equal(listed.status, 200);
      assert.equal(listed.data.total, 1);
      assert.equal(listed.data.anchors[0].id, captured.data.anchor.id);
      const detail = await request(`/visual/anchors/${captured.data.anchor.id}`);
      assert.equal(detail.status, 200);
      const image = await request<{
        kind: string;
        anchorId: string;
        width: number;
        height: number;
        data: string;
      }>('/visual/image', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'anchor',
          anchorId: captured.data.anchor.id,
          forModel: true,
        }),
      });
      assert.equal(image.status, 200, JSON.stringify(image.data));
      assert.equal(image.data.kind, 'anchor');
      assert.equal(image.data.anchorId, captured.data.anchor.id);
      assert.equal(image.data.width, 180);
      assert.equal(image.data.height, 56);
      assert.equal(Buffer.from(image.data.data, 'base64').subarray(1, 4).toString(), 'PNG');

      const unconfirmed = await request('/visual/anchors/prune', {
        method: 'POST',
        body: JSON.stringify({ retainDays: 30 }),
      });
      assert.equal(unconfirmed.status, 400);
      assert.equal(unconfirmed.data.code, 'VISUAL_ANCHOR_CONFIRM_REQUIRED');
      const pruned = await request<{ removed: number }>('/visual/anchors/prune', {
        method: 'POST',
        body: JSON.stringify({ retainDays: 30, confirm: true }),
      });
      assert.equal(pruned.status, 200);
      assert.equal(pruned.data.removed, 0);

      await request('/agent/close', {
        method: 'POST',
        body: JSON.stringify({ sessionId }),
      });
    } finally {
      fs.rmSync(anchorProjectDir, { recursive: true, force: true });
    }
  });

  it('用真实 Chromium 捕获 Canvas 视觉对象、识别空白并比较对象变化', async () => {
    const objectProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-object-project-'));
    try {
      fs.writeFileSync(
        path.join(objectProjectDir, 'package.json'),
        JSON.stringify({ name: 'object-project', devDependencies: { playwright: '*' } }),
      );
      fs.symlinkSync(
        path.resolve('node_modules'),
        path.join(objectProjectDir, 'node_modules'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const createdProject = await request<{ project: { id: string } }>('/projects', {
        method: 'POST',
        body: JSON.stringify({
          dir: objectProjectDir,
          name: '视觉对象项目',
          framework: 'playwright',
        }),
      });
      assert.equal(createdProject.status, 200, JSON.stringify(createdProject.data));
      const prepared = await request<{ session: { id: string } }>('/agent/prepare', {
        method: 'POST',
        body: JSON.stringify({
          projectId: createdProject.data.project.id,
          title: 'Canvas 图表证据',
          headed: false,
          target: 'ts',
          baseURL: targetBase,
          source: '保存图表对象并判断空白和外观变化',
          strictRefs: true,
        }),
      });
      assert.equal(prepared.status, 200, JSON.stringify(prepared.data));
      const sessionId = prepared.data.session.id;
      const captureCanvas = async (mode: string, key: string) => {
        const opened = await request<{ snapshot: string }>('/agent/open', {
          method: 'POST',
          body: JSON.stringify({ sessionId, url: `/?mode=${mode}`, settle: 50 }),
        });
        assert.equal(opened.status, 200, JSON.stringify(opened.data));
        const ref = /img "销售趋势图"[^\n]*\[ref=([^\]]+)\]/.exec(opened.data.snapshot)?.[1];
        assert.ok(ref, `快照应包含图表 ref：${opened.data.snapshot}`);
        const captured = await request<{
          revision: number;
          object: {
            id: string;
            kind: string;
            kindSource: string;
            name: string;
            imageUrl: string;
            analysis: {
              blank: boolean;
              edgeDensity: number;
              contentCoverage: number;
            };
          };
          coordinateActionAllowed: boolean;
        }>('/agent/visual/object/capture', {
          method: 'POST',
          body: JSON.stringify({
            sessionId,
            ref,
            key,
            kindHint: 'chart',
            stepId: 'p1',
          }),
        });
        assert.equal(captured.status, 200, JSON.stringify(captured.data));
        return captured.data;
      };

      const blue = await captureCanvas('object-blue', 'dashboard/chart-blue');
      assert.equal(blue.revision, 1);
      assert.equal(blue.object.kind, 'chart');
      assert.equal(blue.object.kindSource, 'explicit');
      assert.equal(blue.object.name, '销售趋势图');
      assert.equal(blue.object.analysis.blank, false);
      assert.equal(blue.object.analysis.edgeDensity > 0, true);
      assert.equal(blue.object.analysis.contentCoverage > 0, true);
      assert.match(blue.object.imageUrl, /\/visual\/objects\/vobj_.*\/image/);
      assert.equal(blue.coordinateActionAllowed, false);

      const blueAgain = await captureCanvas('object-blue', 'dashboard/chart-blue-2');
      const red = await captureCanvas('object-red', 'dashboard/chart-red');
      const blank = await captureCanvas('object-blank', 'dashboard/chart-blank');
      assert.equal(blank.object.analysis.blank, true);
      assert.equal(blank.object.analysis.edgeDensity, 0);

      const identical = await request<{
        comparison: {
          status: string;
          exact: boolean;
          comparable: boolean;
          metrics: { score: number };
        };
      }>('/visual/objects/compare', {
        method: 'POST',
        body: JSON.stringify({
          baselineId: blue.object.id,
          candidateId: blueAgain.object.id,
        }),
      });
      assert.equal(identical.status, 200, JSON.stringify(identical.data));
      assert.equal(identical.data.comparison.status, 'identical');
      assert.equal(identical.data.comparison.exact, true);
      assert.equal(identical.data.comparison.metrics.score, 1);

      const changed = await request<{
        comparison: { status: string; exact: boolean; metrics: { colorScore: number } };
      }>('/visual/objects/compare', {
        method: 'POST',
        body: JSON.stringify({
          baselineId: blue.object.id,
          candidateId: red.object.id,
        }),
      });
      assert.equal(changed.status, 200, JSON.stringify(changed.data));
      assert.equal(changed.data.comparison.status, 'changed');
      assert.equal(changed.data.comparison.exact, false);
      assert.equal(changed.data.comparison.metrics.colorScore < 1, true);

      const listed = await request<{
        total: number;
        objects: Array<{ id: string; kind: string }>;
      }>('/visual/objects?sessionId=' + sessionId + '&kind=chart');
      assert.equal(listed.status, 200);
      assert.equal(listed.data.total, 4);
      assert.equal(
        listed.data.objects.every((item) => item.kind === 'chart'),
        true,
      );
      const detail = await request(`/visual/objects/${blue.object.id}`);
      assert.equal(detail.status, 200);
      const image = await request<{
        kind: string;
        objectId: string;
        width: number;
        height: number;
        data: string;
      }>('/visual/image', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'object',
          objectId: blue.object.id,
          forModel: true,
        }),
      });
      assert.equal(image.status, 200, JSON.stringify(image.data));
      assert.equal(image.data.kind, 'object');
      assert.equal(image.data.objectId, blue.object.id);
      assert.equal(image.data.width, 180);
      assert.equal(image.data.height, 100);
      assert.equal(Buffer.from(image.data.data, 'base64').subarray(1, 4).toString(), 'PNG');

      const unconfirmed = await request('/visual/objects/prune', {
        method: 'POST',
        body: JSON.stringify({ retainDays: 30 }),
      });
      assert.equal(unconfirmed.status, 400);
      assert.equal(unconfirmed.data.code, 'VISUAL_OBJECT_CONFIRM_REQUIRED');
      const pruned = await request<{ removed: number }>('/visual/objects/prune', {
        method: 'POST',
        body: JSON.stringify({ retainDays: 30, confirm: true }),
      });
      assert.equal(pruned.status, 200);
      assert.equal(pruned.data.removed, 0);

      await request('/agent/close', {
        method: 'POST',
        body: JSON.stringify({ sessionId }),
      });
    } finally {
      fs.rmSync(objectProjectDir, { recursive: true, force: true });
    }
  });
});

describe('跨浏览器与响应式设备矩阵 API', () => {
  it('隔离运行 Chromium / Firefox / WebKit，阻断缺失浏览器并可停止和比较', async () => {
    const matrixProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-matrix-api-project-'));
    try {
      fs.mkdirSync(path.join(matrixProjectDir, 'tests'), { recursive: true });
      fs.writeFileSync(
        path.join(matrixProjectDir, 'package.json'),
        JSON.stringify({ name: 'matrix-project', type: 'module' }),
      );
      fs.symlinkSync(
        path.resolve('node_modules'),
        path.join(matrixProjectDir, 'node_modules'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      fs.writeFileSync(
        path.join(matrixProjectDir, 'playwright.config.mjs'),
        "export default { testDir: 'tests', use: { baseURL: 'http://127.0.0.1' } };\n",
      );
      fs.writeFileSync(
        path.join(matrixProjectDir, 'tests/matrix-smoke.spec.mjs'),
        `import { test, expect } from 'playwright/test';
test('响应式矩阵固定页', async ({ page }) => {
  await page.setContent('<main><h1>矩阵通过</h1></main>');
  await expect(page.getByRole('heading', { name: '矩阵通过' })).toBeVisible();
});\n`,
      );
      fs.writeFileSync(
        path.join(matrixProjectDir, 'tests/matrix-stop.spec.mjs'),
        `import { test } from 'playwright/test';
test('等待停止信号', async () => {
  await new Promise((resolve) => setTimeout(resolve, 30000));
});\n`,
      );
      const createdProject = await request<{ project: { id: string } }>('/projects', {
        method: 'POST',
        body: JSON.stringify({
          dir: matrixProjectDir,
          name: '浏览器矩阵项目',
          framework: 'playwright',
        }),
      });
      assert.equal(createdProject.status, 200, JSON.stringify(createdProject.data));
      const projectId = createdProject.data.project.id;

      const profiles = await request<{
        profiles: Array<{ id: string; targets: Array<{ browser: string }> }>;
      }>('/matrix/profiles');
      assert.equal(profiles.status, 200);
      assert.equal(profiles.data.profiles.length, 3);

      const started = await request<{ run: { id: string; status: string } }>('/matrix/runs', {
        method: 'POST',
        body: JSON.stringify({
          projectId,
          file: 'tests/matrix-smoke.spec.mjs',
          targets: [
            { id: 'chromium', browser: 'chromium', viewport: { width: 1280, height: 800 } },
            { id: 'firefox', browser: 'firefox', viewport: { width: 1280, height: 800 } },
            { id: 'webkit', browser: 'webkit', viewport: { width: 1280, height: 800 } },
          ],
          timeoutMs: 60_000,
        }),
      });
      assert.equal(started.status, 200, JSON.stringify(started.data));
      const runId = started.data.run.id;
      let completed: any;
      for (let attempt = 0; attempt < 600; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const detail = await request<{ run: any }>(`/matrix/runs/${runId}`);
        assert.equal(detail.status, 200, JSON.stringify(detail.data));
        completed = detail.data.run;
        if (completed.status !== 'running') break;
      }
      assert.ok(completed && completed.status !== 'running', '矩阵运行应在超时前结束');
      const chromium = completed.results.find((item: any) => item.targetId === 'chromium');
      assert.equal(chromium.status, 'passed');
      assert.equal(chromium.summary.passed, 1);
      assert.equal(chromium.tests[0].status, 'passed');
      const runRoot = path.join(space, '.lantern', 'local', 'uiauto', 'matrices', 'runs', runId);
      assert.equal(fs.existsSync(path.join(runRoot, chromium.artifacts.report)), true);
      assert.equal(fs.existsSync(path.join(runRoot, chromium.artifacts.log)), true);
      assert.equal(fs.existsSync(path.join(runRoot, chromium.artifacts.config)), true);
      for (const targetId of ['firefox', 'webkit']) {
        const target = completed.results.find((item: any) => item.targetId === targetId);
        assert.ok(['passed', 'blocked'].includes(target.status), JSON.stringify(target));
        if (target.status === 'blocked') {
          assert.equal(target.diagnostics[0].code, 'BROWSER_NOT_INSTALLED');
        } else {
          assert.equal(target.summary.passed, 1);
        }
      }
      const hasBlocked = completed.results.some((item: any) => item.status === 'blocked');
      assert.equal(completed.status, hasBlocked ? 'partial' : 'passed');
      assert.equal(completed.summary.passedTargets >= 1, true);
      assert.equal(completed.analysis.summary.consistentFailures, 0);

      const list = await request<{ total: number; runs: Array<{ id: string }> }>(
        `/matrix/runs?projectId=${projectId}&limit=10`,
      );
      assert.equal(list.status, 200);
      assert.equal(list.data.total, 1);
      assert.equal(list.data.runs[0].id, runId);
      const unconfirmedPrune = await request('/matrix/prune', {
        method: 'POST',
        body: JSON.stringify({ retainDays: 30 }),
      });
      assert.equal(unconfirmedPrune.status, 400);
      assert.equal(unconfirmedPrune.data.code, 'MATRIX_PRUNE_CONFIRM_REQUIRED');
      const pruned = await request<{ removed: number }>('/matrix/prune', {
        method: 'POST',
        body: JSON.stringify({ retainDays: 30, confirm: true }),
      });
      assert.equal(pruned.status, 200);
      assert.equal(pruned.data.removed, 0);
      const comparison = await request<{
        comparison: { summary: { regressedTests: number }; targetChanges: unknown[] };
      }>(`/matrix/compare?baseline=${runId}&candidate=${runId}`);
      assert.equal(comparison.status, 200, JSON.stringify(comparison.data));
      assert.equal(comparison.data.comparison.summary.regressedTests, 0);
      assert.equal(comparison.data.comparison.targetChanges.length, 3);

      const stopStart = await request<{ run: { id: string } }>('/matrix/runs', {
        method: 'POST',
        body: JSON.stringify({
          projectId,
          file: 'tests/matrix-stop.spec.mjs',
          targets: [{ id: 'chromium', browser: 'chromium' }],
          timeoutMs: 60_000,
        }),
      });
      assert.equal(stopStart.status, 200, JSON.stringify(stopStart.data));
      const stopRunId = stopStart.data.run.id;
      const stopped = await request<{ stopped: boolean }>(`/matrix/runs/${stopRunId}/stop`, {
        method: 'POST',
        body: '{}',
      });
      assert.equal(stopped.status, 200, JSON.stringify(stopped.data));
      assert.equal(stopped.data.stopped, true);
      let stoppedRun: any;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const detail = await request<{ run: any }>(`/matrix/runs/${stopRunId}`);
        stoppedRun = detail.data.run;
        if (stoppedRun.status !== 'running') break;
      }
      assert.equal(stoppedRun.status, 'stopped');
      assert.ok(
        stoppedRun.results.every((item: any) =>
          ['stopped', 'passed', 'failed', 'blocked'].includes(item.status),
        ),
      );
    } finally {
      fs.rmSync(matrixProjectDir, { recursive: true, force: true });
    }
  });

  it('报告跨平台适配器真实状态，未探测的原生和小程序不标为可用', async () => {
    const platforms = await request<{
      summary: {
        availableFamilies: number;
        unavailableFamilies: number;
        executionWriteEnabled: boolean;
      };
      families: Array<{ id: string; available: boolean }>;
      adapters: Array<{ id: string; available: boolean; realDevice: boolean }>;
    }>('/platforms');
    assert.equal(platforms.status, 200, JSON.stringify(platforms.data));
    assert.equal(platforms.data.summary.availableFamilies, 2);
    assert.equal(platforms.data.summary.unavailableFamilies, 2);
    assert.equal(platforms.data.summary.executionWriteEnabled, false);
    assert.equal(
      platforms.data.families.find((item) => item.id === 'native-app')?.available,
      false,
    );
    const native = await request<{
      families: Array<{ id: string }>;
      adapters: Array<{ id: string; available: boolean; unavailableReason: string }>;
    }>('/platforms?family=native-app');
    assert.equal(native.status, 200);
    assert.deepEqual(
      native.data.families.map((item) => item.id),
      ['native-app'],
    );
    assert.equal(native.data.adapters[0].id, 'appium-native');
    assert.equal(native.data.adapters[0].available, false);
    assert.equal(native.data.adapters[0].unavailableReason, 'APPIUM_RUNTIME_NOT_PROBED');
    const adapter = await request<{ adapter: { id: string; available: boolean } }>(
      '/platforms?adapterId=playwright-mobile-emulation',
    );
    assert.equal(adapter.status, 200);
    assert.equal(adapter.data.adapter.available, true);
    assert.equal(adapter.data.adapter.id, 'playwright-mobile-emulation');
  });
});
