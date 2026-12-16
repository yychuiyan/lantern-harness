import assert from 'node:assert/strict';
import http from 'node:http';

import { chromium } from 'playwright';

import { classifyRecoverySignal } from '../../builtin/agent/recovery.mjs';

const pages = {
  '/login-expired': '<h1>登录已失效</h1><button>重新登录</button>',
  '/dialog': '<button onclick="alert(\'请确认\')">触发弹窗</button>',
  '/slow':
    "<button onclick=\"setTimeout(()=>document.body.insertAdjacentHTML('beforeend','<p id=done>加载完成</p>'),300)\">加载</button>",
  '/branch': '<a id="reject" href="/rejected">提交退回</a>',
  '/rejected': '<h1>退回流程</h1><button>继续处理</button>',
};

const server = http.createServer((request, response) => {
  const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
  const body = pages[pathname];
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.statusCode = body ? 200 : 404;
  response.end(body || 'not found');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ headless: true });
const results = [];

try {
  const page = await browser.newPage();

  await page.goto(`${base}/login-expired`);
  const login = classifyRecoverySignal({
    output: { snapshot: await page.locator('body').innerText() },
  });
  assert.equal(login?.code, 'login_required');
  results.push({ scenario: 'login_expired', code: login.code, blocking: login.blocking });

  await page.goto(`${base}/dialog`);
  let capturedDialog = null;
  page.once('dialog', async (dialog) => {
    capturedDialog = { type: dialog.type(), message: dialog.message(), policy: 'dismiss' };
    await dialog.dismiss();
  });
  await page.getByRole('button', { name: '触发弹窗' }).click();
  assert.ok(capturedDialog);
  const dialog = classifyRecoverySignal({ output: { dialogs: [capturedDialog] } });
  assert.equal(dialog?.code, 'dialog_handled');
  results.push({ scenario: 'unexpected_dialog', code: dialog.code });

  await page.goto(`${base}/slow`);
  await page.getByRole('button', { name: '加载' }).click();
  let timeoutMessage = '';
  try {
    await page.getByText('加载完成').waitFor({ timeout: 60 });
  } catch (error) {
    timeoutMessage = error instanceof Error ? error.message : String(error);
  }
  const slow = classifyRecoverySignal({ error: timeoutMessage });
  assert.equal(slow?.code, 'slow_loading');
  await page.getByText('加载完成').waitFor({ timeout: 2000 });
  results.push({ scenario: 'slow_loading', code: slow.code, recovered: true });

  const beforeBranch = page.url();
  await page.goto(`${base}/branch`);
  const branchOrigin = page.url();
  await page.locator('#reject').click();
  await page.waitForURL('**/rejected');
  const branch = classifyRecoverySignal({
    previousUrl: branchOrigin,
    output: { url: page.url() },
  });
  assert.equal(branch?.code, 'flow_changed');
  assert.notEqual(page.url(), beforeBranch);
  results.push({ scenario: 'flow_branch', code: branch.code, path: new URL(page.url()).pathname });

  process.stdout.write(`${JSON.stringify({ ok: true, scenarios: results }, null, 2)}\n`);
} finally {
  await browser.close();
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}
