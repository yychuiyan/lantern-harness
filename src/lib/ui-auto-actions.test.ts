import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  ACTION_CONTRACT_VERSION,
  INTERACTIVE_ACTION_NAMES,
  RUNTIME_ACTION_NAMES,
  getActionDefinition,
  runtimeActionSchema,
} from '../../lh-plugins/uiauto-explorer/actions.mjs';
import {
  normalizeDialogPolicy,
  resolveApprovedUploadFiles,
  safeDownloadFileName,
} from '../../lh-plugins/uiauto-explorer/action-policy.mjs';
import { STEP_ACTIONS } from '../../lh-plugins/uiauto-explorer/contracts.mjs';
import { UI_AUTO_AGENT_TOOLS } from './ui-auto-agent';

const temps: string[] = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-action-policy-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('浏览器动作注册表', () => {
  it('生成动作只是运行时动作的子集，风险与参数使用同一来源', () => {
    assert.equal(ACTION_CONTRACT_VERSION, 1);
    assert.ok(RUNTIME_ACTION_NAMES.includes('upload'));
    assert.ok(RUNTIME_ACTION_NAMES.includes('download'));
    assert.ok(INTERACTIVE_ACTION_NAMES.includes('dblclick'));
    assert.ok(INTERACTIVE_ACTION_NAMES.includes('drag'));
    assert.ok(INTERACTIVE_ACTION_NAMES.includes('switchPage'));
    assert.ok(INTERACTIVE_ACTION_NAMES.includes('closePage'));
    const clickSchema = runtimeActionSchema('click') as {
      properties: Record<string, { type?: string }>;
    };
    assert.equal(clickSchema.properties.dialogPolicy?.type, 'string');
    assert.equal(STEP_ACTIONS.includes('upload'), false);
    assert.equal(STEP_ACTIONS.includes('dblclick'), false);
    assert.equal(STEP_ACTIONS.includes('click'), true);
    assert.equal(getActionDefinition('upload')?.risk, 'file-read');
    assert.deepEqual(runtimeActionSchema('upload').required, ['ref', 'files']);

    const names = UI_AUTO_AGENT_TOOLS.map((tool) => tool.function.name);
    for (const name of [
      'ui_browser_dblclick',
      'ui_browser_rightclick',
      'ui_browser_drag',
      'ui_browser_upload',
      'ui_browser_download',
      'ui_browser_reload',
      'ui_browser_switchPage',
      'ui_browser_closePage',
    ]) {
      assert.equal(names.includes(name), true, `缺少 ${name}`);
    }
    const uploadTool = UI_AUTO_AGENT_TOOLS.find(
      (tool) => tool.function.name === 'ui_browser_upload',
    );
    assert.match(uploadTool?.function.description || '', /file-read/);
  });
});

describe('文件动作安全策略', () => {
  it('上传只允许项目目录内真实文件，越界路径和越界符号链接都拒绝', () => {
    const root = tempDir();
    const project = path.join(root, 'project');
    const outside = path.join(root, 'outside.txt');
    fs.mkdirSync(path.join(project, 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(project, 'fixtures', 'ok.txt'), 'ok');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(project, 'fixtures', 'link.txt'));

    const approved = resolveApprovedUploadFiles(project, ['fixtures/ok.txt']);
    assert.equal(approved.length, 1);
    assert.equal(approved[0].endsWith('/fixtures/ok.txt'), true);
    assert.throws(() => resolveApprovedUploadFiles(project, ['../outside.txt']), /不在批准目录内/);
    assert.throws(
      () => resolveApprovedUploadFiles(project, ['fixtures/link.txt']),
      /不在批准目录内/,
    );
  });

  it('下载文件名去掉目录和危险字符，并保留时间前缀防重名', () => {
    const name = safeDownloadFileName('../../订单?.pdf', 1700000000000);
    assert.equal(name.includes('/'), false);
    assert.equal(name.includes('?'), false);
    assert.match(name, /^1700000000000-/);
  });

  it('对话框默认安全取消，只有显式 accept 才确认', () => {
    assert.equal(normalizeDialogPolicy(undefined), 'dismiss');
    assert.equal(normalizeDialogPolicy('dismiss'), 'dismiss');
    assert.equal(normalizeDialogPolicy('accept'), 'accept');
    assert.equal(normalizeDialogPolicy('ACCEPT'), 'dismiss');
  });
});
