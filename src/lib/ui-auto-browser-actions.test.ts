/**
 * 真实 Chromium 验证多页面、iframe、对话框和下载动作。
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { after, before, describe, it } from 'node:test';

const root = process.cwd();
const runnerPath = path.join(root, 'lh-plugins/uiauto-explorer/runner.mjs');
const fixturePath = path.join(root, 'tests/fixtures/ui-auto-site/serve.mjs');
const baseURL = 'http://127.0.0.1:4323/';

let fixture: ChildProcessWithoutNullStreams;
let runner: ChildProcessWithoutNullStreams;
let shotDir = '';
let nextId = 1;
const pending = new Map<
  number,
  { resolve: (value: Record<string, any>) => void; reject: (error: Error) => void }
>();

function waitForLine(
  child: ChildProcessWithoutNullStreams,
  predicate: (line: string) => boolean,
  timeoutMs = 10_000,
) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      rl.close();
      reject(new Error('等待子进程输出超时'));
    }, timeoutMs);
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!predicate(line)) return;
      clearTimeout(timer);
      rl.close();
      resolve();
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rl.close();
      reject(new Error(`子进程提前退出（code=${code}）`));
    });
  });
}

async function command(cmd: string, args: Record<string, unknown> = {}) {
  const id = nextId++;
  return await new Promise<Record<string, any>>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`执行 ${cmd} 超时`));
    }, 20_000);
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    runner.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`);
  });
}

function refForLine(snapshot: string, text: string) {
  const line = snapshot.split('\n').find((item) => item.includes(text) && item.includes('[ref='));
  assert.ok(line, `快照中未找到「${text}」`);
  const match = /\[ref=([^\]]+)\]/.exec(line);
  assert.ok(match, `「${text}」缺少 ref`);
  return match[1];
}

before(async () => {
  fixture = spawn(process.execPath, [fixturePath], {
    cwd: root,
    env: { ...process.env, UI_FIXTURE_PORT: '4323', UI_FIXTURE_CROSS_PORT: '4322' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  await waitForLine(fixture, (line) => line.includes('UI fixture ready'));

  shotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-ui-actions-'));
  runner = spawn(process.execPath, [
    runnerPath,
    JSON.stringify({
      projectDir: root,
      shotDir,
      baseURL,
      headed: false,
      slowMo: 0,
      allowedOrigins: [baseURL, 'http://127.0.0.1:4322/'],
    }),
  ]);
  const rl = readline.createInterface({ input: runner.stdout });
  rl.on('line', (line) => {
    let message: Record<string, any>;
    try {
      message = JSON.parse(line);
    } catch {
      // 忽略非 JSON 日志
      return;
    }
    if (message.type === 'ready') {
      const waiter = pending.get(0);
      waiter?.resolve(message);
      pending.delete(0);
      return;
    }
    if (message.id == null) return;
    const waiter = pending.get(Number(message.id));
    if (!waiter) return;
    pending.delete(Number(message.id));
    if (message.ok) waiter.resolve(message.result || {});
    else waiter.reject(new Error(String(message.error || '浏览器命令失败')));
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('浏览器进程启动超时')), 10_000);
    pending.set(0, {
      resolve: () => {
        clearTimeout(timer);
        resolve();
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
  });
});

after(async () => {
  runner?.kill('SIGTERM');
  fixture?.kill('SIGTERM');
  if (shotDir) fs.rmSync(shotDir, { recursive: true, force: true });
});

describe('浏览器复杂动作', () => {
  it('管理页面、iframe、对话框和受控下载', async () => {
    const opened = await command('open', { url: baseURL });
    assert.equal(opened.pageId, 'pg1');
    assert.equal(Array.isArray(opened.pages), true);
    assert.equal(opened.pages.length, 1);
    assert.equal(opened.frames.length >= 3, true);

    const sameFrame = opened.frames.find((frame: any) => frame.url.endsWith('/same-origin.html'));
    assert.ok(sameFrame);
    const frameSnapshot = await command('snapshot', { frameRef: sameFrame.id });
    assert.equal(frameSnapshot.frameId, sameFrame.id);
    assert.match(frameSnapshot.snapshot, /同源按钮/);

    const mainFrame = opened.frames.find((frame: any) => frame.main);
    const mainSnapshot = await command('snapshot', { frameRef: mainFrame.id });
    const popupRef = refForLine(mainSnapshot.snapshot, '打开新窗口');
    const popup = await command('action', {
      action: 'click',
      ref: popupRef,
      settle: 500,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(popup.pages.length >= 2, true);
    assert.match((await command('state')).url, /\/popup\.html$/);

    const switched = await command('action', { action: 'switchPage', pageId: 'pg1' });
    assert.equal(switched.pageId, 'pg1');
    const alertRef = refForLine(switched.snapshot, '触发 alert');
    const dismissed = await command('action', {
      action: 'click',
      ref: alertRef,
      dialogPolicy: 'dismiss',
    });
    assert.equal(dismissed.dialogs.at(-1)?.type, 'alert');
    assert.equal(dismissed.dialogs.at(-1)?.policy, 'dismiss');

    const downloadRef = refForLine(dismissed.snapshot, '下载文本文件');
    const downloaded = await command('action', { action: 'download', ref: downloadRef });
    assert.equal(downloaded.artifacts.length, 1);
    assert.equal(downloaded.artifacts[0].kind, 'download');
    assert.equal(
      fs.existsSync(path.join(path.dirname(shotDir), 'downloads', downloaded.artifacts[0].file)),
      true,
    );
  });
});
