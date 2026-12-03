import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchDocsHealth, fetchDocsTree, listDocs } from './project-docs';
import { fetchFsHealth, fetchWorkspace } from './fs-tools';
import { hydrateAppConfig } from './app-config';
import { fetchLocalStartupRead } from './local-startup-read';

test('首次打开超时后，自动恢复用例库、默认工作区及空间插件配置', async (t) => {
  const attempts = new Map<string, number>();
  const projectRoot = 'D:\\Lantern\\项目空间';
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const count = (attempts.get(url) ?? 0) + 1;
    attempts.set(url, count);
    if (count === 1 && init?.method !== 'POST') {
      throw new DOMException('首次空间初始化较慢', 'TimeoutError');
    }
    const bodies: Record<string, unknown> = {
      '/__tb_cases/health': { ok: true },
      '/__tb_cases/tree': { tree: [], totalFiles: 1 },
      '/__tb_cases/list': {
        path: '.',
        entries: [{ name: '回归.md', path: '功能测试用例/回归.md', type: 'file' }],
      },
      '/__tb_fs/health': { ok: true, projectRoot, workspace: projectRoot },
      '/__tb_fs/workspace': {
        projectRoot,
        workspace: projectRoot,
        isProject: true,
        items: [{ id: 'ws_project', path: projectRoot, name: '项目空间', addedAt: 0 }],
      },
      '/__tb_config': { config: { version: 1, plugins: { cases: true } } },
    };
    assert.ok(url in bodies, `未知请求：${url}`);
    return Response.json(bodies[url]);
  });
  assert.equal(await fetchDocsHealth('cases'), true);
  assert.equal((await listDocs('cases')).entries[0].name, '回归.md');
  assert.equal((await fetchDocsTree('cases')).totalFiles, 1);
  assert.equal((await fetchFsHealth())?.ok, true);
  const workspace = await fetchWorkspace();
  assert.equal(workspace?.workspace, projectRoot);
  assert.equal(workspace?.items[0].id, 'ws_project');
  assert.equal((await hydrateAppConfig()).plugins.cases, true);
  for (const [url, count] of attempts) assert.equal(count, url.endsWith('/list') ? 1 : 2);
});

test('首次服务暂未就绪时重试，第二次使用更长等待窗口', async (t) => {
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    signals.push(init.signal!);
    return signals.length === 1 ? new Response('', { status: 503 }) : Response.json({ ok: true });
  });
  assert.equal((await fetchLocalStartupRead('/__tb_fs/workspace', 10)).ok, true);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
});

test('接口不存在不重试；持续断连最多尝试两次并保留离线回退', async (t) => {
  let calls = 0;
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response('', { status: 404 });
  });
  assert.equal(await fetchDocsHealth('cases'), false);
  assert.equal(calls, 1);
  calls = 0;
  fetchMock.mock.mockImplementation(async () => {
    calls++;
    throw new TypeError('网络断连');
  });
  assert.equal(await fetchWorkspace(), null);
  assert.equal(calls, 2);
});
