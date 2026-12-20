import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import connect from 'connect';
import { after, before, beforeEach, describe, it } from 'node:test';

import {
  lhReportsPlugin,
  REPORT_PROMPT_FILE,
  REPORT_ROOT_DIR,
} from '../../lh-plugins/lh-reports.mjs';
import { DOC_ROOT_DIRS } from '../../lh-plugins/lh-project-docs.mjs';
import { spaceLocalFile } from '../../builtin/session/space-layout.mjs';
import { __resetSpaceContext, setActiveRoot } from '../../builtin/session/space-context.mjs';
import {
  getSpaceSkill,
  listSpaceSkills,
  updateSpaceSkill,
} from '../../builtin/session/space-skills.mjs';

const PROMPTS_DIR = DOC_ROOT_DIRS.prompts.dirName;

describe('lh-reports', () => {
  let tmp = '';
  let server: http.Server | null = null;
  let base = '';

  const promptFile = () => path.join(tmp, PROMPTS_DIR, REPORT_PROMPT_FILE);
  const reportDir = (name: string) => path.join(tmp, REPORT_ROOT_DIR, name);

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-reports-'));
    __resetSpaceContext();
    setActiveRoot(tmp);

    const app = connect();
    const plugin = lhReportsPlugin();
    const configureServer = plugin.configureServer as unknown as (server: {
      config: { root: string };
      middlewares: connect.Server;
    }) => void;
    configureServer({ config: { root: tmp }, middlewares: app });

    const started = http.createServer(app);
    server = started;
    await new Promise<void>((resolve) => started.listen(0, '127.0.0.1', resolve));
    const addr = started.address();
    if (!addr || typeof addr === 'string') throw new Error('未能取得监听端口');
    base = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server?.close(() => resolve(undefined)));
    __resetSpaceContext();
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  beforeEach(() => {
    // 每个用例从「插件关闭」的干净状态开始
    fs.rmSync(path.join(tmp, PROMPTS_DIR), { recursive: true, force: true });
    fs.rmSync(path.join(tmp, REPORT_ROOT_DIR), { recursive: true, force: true });
    fs.rmSync(spaceLocalFile(tmp, 'reports.json'), { force: true });
  });

  async function sync(enabled: boolean) {
    const res = await fetch(`${base}/__tb_reports/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    assert.equal(res.ok, true);
    return (await res.json()) as {
      ok: boolean;
      created?: boolean;
      removed?: boolean;
      enabled: boolean;
      file?: string;
    };
  }

  it('打开时生成提示词，关闭时保留（不删用户文件）', async () => {
    assert.equal(fs.existsSync(promptFile()), false);

    const on = await sync(true);
    assert.equal(on.ok, true);
    assert.equal(on.created, true);
    assert.equal(fs.existsSync(promptFile()), true);
    const body = fs.readFileSync(promptFile(), 'utf8');
    assert.ok(body.includes('工作汇报'));

    const off = await sync(false);
    assert.equal(off.ok, true);
    assert.equal(off.enabled, false);
    assert.equal(off.removed, false);
    // 提示词管理页面里的文件要一直在：关闭只是停用
    assert.equal(fs.existsSync(promptFile()), true);
    assert.equal(fs.readFileSync(promptFile(), 'utf8'), body);
  });

  it('关闭后重新打开仍是原来那份，改过的内容不丢', async () => {
    await sync(true);
    fs.writeFileSync(promptFile(), '我自己的汇报提示词\n', 'utf8');

    await sync(false);
    assert.equal(fs.readFileSync(promptFile(), 'utf8'), '我自己的汇报提示词\n');

    const again = await sync(true);
    assert.equal(again.created, false);
    assert.equal(fs.readFileSync(promptFile(), 'utf8'), '我自己的汇报提示词\n');
  });

  it('读取接口返回当前空间的提示词正文', async () => {
    await sync(true);
    const skill = listSpaceSkills(tmp).find(
      (item: { legacyPath?: string; id: string }) => item.legacyPath === REPORT_PROMPT_FILE,
    );
    assert.ok(skill);
    const current = getSpaceSkill(tmp, skill.id);
    updateSpaceSkill(tmp, skill.id, { hash: current.hash, content: '自定义正文\n' });

    const res = await fetch(`${base}/__tb_reports/prompt`);
    assert.equal(res.ok, true);
    const data = (await res.json()) as { exists: boolean; content?: string };
    assert.equal(data.exists, true);
    assert.equal(data.content, '自定义正文\n');
  });

  it('文件不存在时读取返回空正文', async () => {
    const res = await fetch(`${base}/__tb_reports/prompt`);
    assert.equal(res.ok, true);
    const data = (await res.json()) as { exists: boolean; content?: string };
    assert.equal(data.exists, false);
    assert.equal(data.content, '');
  });

  it('打开插件不预建 工作汇报 目录，真正写入汇报文件后才出现', async () => {
    await sync(true);
    assert.equal(fs.existsSync(path.join(tmp, REPORT_ROOT_DIR)), false);

    // 列表接口在目录不存在时返回空列表，也不顺手铺目录
    const res = await fetch(`${base}/__tb_reports/list?kind=day`);
    assert.equal(res.ok, true);
    const data = (await res.json()) as { items: unknown[] };
    assert.equal(data.items.length, 0);
    assert.equal(fs.existsSync(path.join(tmp, REPORT_ROOT_DIR)), false);

    // 写入方（fs 工具 / 用户）落文件时才建出对应目录
    fs.mkdirSync(reportDir('日报'), { recursive: true });
    fs.writeFileSync(path.join(reportDir('日报'), '2026-10-18.md'), '# 日报', 'utf8');
    assert.equal(fs.existsSync(reportDir('日报')), true);
    assert.equal(fs.existsSync(reportDir('周报')), false);
  });

  it('列表按类型返回文件，带生成日期与文件名', async () => {
    await sync(true);
    fs.mkdirSync(reportDir('日报'), { recursive: true });
    fs.mkdirSync(reportDir('周报'), { recursive: true });
    fs.writeFileSync(path.join(reportDir('日报'), '2026-10-18.md'), '# 今天的日报', 'utf8');
    fs.writeFileSync(path.join(reportDir('周报'), '2026-W42.md'), '# 本周', 'utf8');
    // 非文本文件不进列表
    fs.writeFileSync(path.join(reportDir('日报'), 'x.docx'), 'binary', 'utf8');

    const res = await fetch(`${base}/__tb_reports/list?kind=day`);
    assert.equal(res.ok, true);
    const data = (await res.json()) as {
      dir: string;
      items: { name: string; generatedAt: number; url: string }[];
    };
    assert.equal(data.dir, '工作汇报/日报');
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].name, '2026-10-18.md');
    assert.ok(data.items[0].generatedAt > 0);
    assert.ok(data.items[0].url.includes('/__tb_reports/file?'));
  });

  it('页面读取接口能取回文件正文，且不能跳出汇报目录', async () => {
    await sync(true);
    fs.mkdirSync(reportDir('月报'), { recursive: true });
    const file = path.join(reportDir('月报'), '2026-10.md');
    fs.writeFileSync(file, '# 十月月报', 'utf8');

    const res = await fetch(`${base}/__tb_reports/file?kind=month&name=2026-10.md`);
    assert.equal(res.ok, true);
    assert.equal((await res.text()).trim(), '# 十月月报');

    const escape = await fetch(`${base}/__tb_reports/file?kind=month&name=../../secret.md`);
    assert.equal(escape.ok, false);
  });

  it('在本地打开：文件不存在或跳出目录时拒绝，不调用系统程序', async () => {
    await sync(true);
    const missing = await fetch(`${base}/__tb_reports/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'day', name: '不存在.md' }),
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);

    const escape = await fetch(`${base}/__tb_reports/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'day', name: '../../secret.md' }),
    });
    assert.equal(escape.ok, false);

    const badKind = await fetch(`${base}/__tb_reports/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'nope', name: '2026-10-18.md' }),
    });
    assert.equal(badKind.ok, false);
  });

  it('删除汇报：单条与批量，且不能跳出目录', async () => {
    await sync(true);
    fs.mkdirSync(reportDir('周报'), { recursive: true });
    const a = path.join(reportDir('周报'), '周报（2026.10.12-2026.10.18）.md');
    const b = path.join(reportDir('周报'), '周报（2026.10.19-2026.10.25）.md');
    const keep = path.join(reportDir('周报'), '周报（2026.10.26-2026.11.01）.md');
    fs.writeFileSync(a, '# a', 'utf8');
    fs.writeFileSync(b, '# b', 'utf8');
    fs.writeFileSync(keep, '# keep', 'utf8');

    const one = await fetch(`${base}/__tb_reports/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'week', names: ['周报（2026.10.12-2026.10.18）.md'] }),
    });
    assert.equal(one.ok, true);
    const oneData = (await one.json()) as { deleted: string[]; missing: string[] };
    assert.deepEqual(oneData.deleted, ['周报（2026.10.12-2026.10.18）.md']);
    assert.deepEqual(oneData.missing, []);
    assert.equal(fs.existsSync(a), false);
    assert.equal(fs.existsSync(b), true);

    const batch = await fetch(`${base}/__tb_reports/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'week',
        names: ['周报（2026.10.19-2026.10.25）.md', '不存在.md', '../逃逸.md'],
      }),
    });
    assert.equal(batch.ok, true);
    const batchData = (await batch.json()) as { deleted: string[]; missing: string[] };
    assert.deepEqual(batchData.deleted, ['周报（2026.10.19-2026.10.25）.md']);
    assert.ok(batchData.missing.includes('不存在.md'));
    assert.equal(fs.existsSync(b), false);
    assert.equal(fs.existsSync(keep), true);

    const empty = await fetch(`${base}/__tb_reports/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'week', names: [] }),
    });
    assert.equal(empty.ok, false);
    assert.equal(empty.status, 400);

    const allMissing = await fetch(`${base}/__tb_reports/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'week', names: ['早就没了.md'] }),
    });
    assert.equal(allMissing.ok, false);
    assert.equal(allMissing.status, 404);
  });

  it('关闭插件不删已有汇报', async () => {
    await sync(true);
    fs.mkdirSync(reportDir('日报'), { recursive: true });
    fs.writeFileSync(path.join(reportDir('日报'), '2026-10-18.md'), '# 保留', 'utf8');

    await sync(false);
    assert.equal(fs.existsSync(promptFile()), true);
    assert.equal(fs.readFileSync(path.join(reportDir('日报'), '2026-10-18.md'), 'utf8'), '# 保留');
  });

  it('汇报归档要求 revision 和确认，幂等键不重复写文件', async () => {
    await sync(true);
    const save = (overrides: Record<string, unknown> = {}) =>
      fetch(`${base}/__tb_reports/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'week',
          name: '2026-W42.md',
          content: '# 本周工作\n\n- 完成接口回归',
          expectedRevision: 'new',
          confirm: true,
          idempotencyKey: 'report-week-42',
          ...overrides,
        }),
      });
    const stale = await save({ expectedRevision: 'stale' });
    assert.equal(stale.status, 409);
    const saved = await save();
    assert.equal(saved.ok, true);
    const data = (await saved.json()) as { created: boolean; duplicate: boolean; path: string };
    assert.equal(data.created, true);
    assert.equal(data.duplicate, false);
    assert.equal(data.path, '工作汇报/周报/2026-W42.md');
    const duplicate = await save();
    assert.equal((await duplicate.json()).duplicate, true);
    assert.equal(
      fs.readFileSync(path.join(reportDir('周报'), '2026-W42.md'), 'utf8'),
      '# 本周工作\n\n- 完成接口回归\n',
    );
    await sync(false);
    const disabled = await save({
      name: 'disabled.md',
      idempotencyKey: 'report-disabled',
    });
    assert.equal(disabled.status, 403);
  });

  it('固定使用插件默认技能，不再暴露手动切换接口', async () => {
    await sync(true);
    const mine = path.join(tmp, PROMPTS_DIR, '我的汇报.md');
    fs.writeFileSync(mine, '按我的格式写\n', 'utf8');

    const listRes = await fetch(`${base}/__tb_reports/prompts`);
    assert.equal(listRes.status, 404);

    const pick = await fetch(`${base}/__tb_reports/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: '我的汇报.md' }),
    });
    assert.equal(pick.status, 404);

    const prompt = await fetch(`${base}/__tb_reports/prompt`);
    const data = (await prompt.json()) as { file: string; content: string; exists: boolean };
    assert.equal(data.file, REPORT_PROMPT_FILE);
    assert.ok(data.content.trim().length > 0);
    assert.equal(fs.existsSync(mine), true);
    assert.equal(data.exists, true);
  });
});
