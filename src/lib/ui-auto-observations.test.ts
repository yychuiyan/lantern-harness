/**
 * 页面观测存储与严格快照代次：长流程证据可回查，敏感值不原样落盘。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  deleteObservations,
  diffObservations,
  listObservations,
  observationFilePath,
  readObservation,
  saveObservation,
  selectObservationSnapshot,
  semanticObservationText,
} from '../../lh-plugins/uiauto-explorer/observations.mjs';
import {
  nextSnapshotGeneration,
  refMatchesSnapshotGeneration,
} from '../../lh-plugins/uiauto-explorer/snapshot.mjs';

const temps: string[] = [];

function tempBase(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-observation-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('浏览器观测存储', () => {
  it('保存快照后返回轻量引用，并能按 observationId 回读', () => {
    const base = tempBase();
    const meta = saveObservation(
      base,
      'gen_demo',
      {
        url: 'https://example.test/orders',
        title: '订单列表',
        count: 2,
        truncated: false,
        generation: 'g3',
        strictRefs: true,
        snapshot: '- button "查询" [ref=g3-e1]\n- text: 共 2 条 [ref=g3-e2]',
      },
      {
        capturedAt: '2026-12-16T08:00:00.000Z',
        runId: 'exp_demo',
        stepId: 'p2',
      },
    );

    assert.match(meta.id, /^obs_[a-z0-9]+_[a-f0-9]{12}$/);
    assert.equal(meta.generation, 'g3');
    assert.equal(meta.runId, 'exp_demo');
    assert.equal(meta.stepId, 'p2');
    assert.equal(meta.strictRefs, true);
    assert.equal(meta.url, 'https://example.test/orders');
    assert.equal('snapshot' in meta, false);
    assert.equal(fs.existsSync(observationFilePath(base, 'gen_demo', meta.id)), true);

    const full = readObservation(base, 'gen_demo', meta.id);
    assert.equal(full?.snapshot.includes('ref=g3-e1'), true);
    assert.equal(full?.title, '订单列表');
    assert.equal(listObservations(base, 'gen_demo', { stepId: 'p2' }).length, 1);
    assert.equal(listObservations(base, 'gen_demo', { stepId: 'p3' }).length, 0);
  });

  it('令牌、密码和敏感查询参数落盘前脱敏', () => {
    const base = tempBase();
    const meta = saveObservation(base, 'gen_secret', {
      url: 'https://example.test/callback?token=topsecret&ok=1',
      title: '登录结果',
      count: 1,
      snapshot:
        '- text: Authorization Bearer abc.def.ghi [ref=e1]\n' +
        '- text: password=hunter2 [ref=e2]\n' +
        '- textbox "用户名" [value="admin@example.com" ref=e3]\n' +
        '- text: 联系 sales@example.com 13800138000 110105199001011234 [ref=e4]',
      generation: 'g1',
    });
    const full = readObservation(base, 'gen_secret', meta.id);
    assert.equal(meta.redacted, true);
    assert.doesNotMatch(
      full?.snapshot || '',
      /topsecret|abc\.def\.ghi|hunter2|admin@example\.com|sales@example\.com|13800138000|110105199001011234/,
    );
    assert.match(full?.snapshot || '', /\[REDACTED\]/);
    assert.match(full?.snapshot || '', /value="\[REDACTED:[a-f0-9]{8}\]"/);
    assert.match(full?.snapshot || '', /\[REDACTED_EMAIL:[a-f0-9]{8}\]/);
    assert.match(full?.snapshot || '', /\[REDACTED_PHONE:[a-f0-9]{8}\]/);
    assert.match(full?.snapshot || '', /\[REDACTED_ID:[a-f0-9]{8}\]/);
    assert.match(full?.url || '', /token=\[REDACTED\]/);

    const rawFile = fs.readFileSync(observationFilePath(base, 'gen_secret', meta.id), 'utf8');
    assert.doesNotMatch(
      rawFile,
      /topsecret|abc\.def\.ghi|hunter2|admin@example\.com|sales@example\.com|13800138000|110105199001011234/,
    );
  });

  it('列表按时间倒序并限制数量，损坏记录不影响其他证据', () => {
    const base = tempBase();
    const old = saveObservation(
      base,
      'gen_list',
      { snapshot: '- text: old', generation: 'g1' },
      { capturedAt: '2026-12-16T08:00:00.000Z' },
    );
    const fresh = saveObservation(
      base,
      'gen_list',
      { snapshot: '- text: new', generation: 'g2' },
      { capturedAt: '2026-12-16T08:01:00.000Z' },
    );
    fs.writeFileSync(
      path.join(path.dirname(observationFilePath(base, 'gen_list', old.id)), 'broken.json'),
      '{',
    );

    const items = listObservations(base, 'gen_list', { limit: 1 });
    assert.equal(items.length, 1);
    assert.equal(items[0].id, fresh.id);
  });

  it('拒绝通过 ID 跳出会话观测目录', () => {
    const base = tempBase();
    assert.throws(() => saveObservation(base, '../outside', { snapshot: 'x' }), /会话 ID 不合法/);
    assert.throws(() => observationFilePath(base, 'gen_ok', '../../secret'), /观测 ID 不合法/);
  });

  it('只按明确 ID 删除历史观测，缺失项单独返回', () => {
    const base = tempBase();
    const first = saveObservation(base, 'gen_delete', { snapshot: '- text: first' });
    const second = saveObservation(base, 'gen_delete', { snapshot: '- text: second' });

    const result = deleteObservations(base, 'gen_delete', [first.id, 'obs_missing']);
    assert.deepEqual(result.deleted, [first.id]);
    assert.deepEqual(result.missing, ['obs_missing']);
    assert.equal(readObservation(base, 'gen_delete', first.id), null);
    assert.ok(readObservation(base, 'gen_delete', second.id));

    assert.throws(
      () => deleteObservations(base, 'gen_delete', [second.id, '../secret']),
      /观测 ID 不合法/,
    );
    assert.ok(readObservation(base, 'gen_delete', second.id), '校验失败时不能先删掉合法项');
  });
});

describe('严格引用代次', () => {
  it('每次快照递增，只有同代 ref 可用于操作', () => {
    const first = nextSnapshotGeneration('');
    const second = nextSnapshotGeneration(first);
    assert.equal(first, 'g1');
    assert.equal(second, 'g2');
    assert.equal(refMatchesSnapshotGeneration('g1-e12', first), true);
    assert.equal(refMatchesSnapshotGeneration('fr2-g1-e12', first), true);
    assert.equal(refMatchesSnapshotGeneration('g1-e12', second), false);
    assert.equal(refMatchesSnapshotGeneration('d2-e12', second), false);
  });
});

describe('观测增量与按需读取', () => {
  it('比较时忽略 ref 变化，只报告语义内容增删', () => {
    const before = semanticObservationText(
      '- button "查询" [ref=g1-e1]\n- text: 共 2 条 [ref=g1-e2]',
    );
    const after = semanticObservationText(
      '- button "查询" [ref=g2-e7]\n- text: 共 3 条 [ref=g2-e8]',
    );
    assert.doesNotMatch(before, /ref=/);
    assert.equal(before.split('\n')[0], after.split('\n')[0]);

    const base = tempBase();
    const first = saveObservation(
      base,
      'gen_diff',
      { snapshot: '- button "查询" [ref=g1-e1]\n- text: 共 2 条 [ref=g1-e2]' },
      { capturedAt: '2026-12-16T09:00:00.000Z' },
    );
    const second = saveObservation(
      base,
      'gen_diff',
      {
        snapshot:
          '- button "查询" [ref=g2-e7]\n- text: 共 3 条 [ref=g2-e8]\n- button "导出" [ref=g2-e9]',
      },
      { capturedAt: '2026-12-16T09:01:00.000Z' },
    );
    const diff = diffObservations(base, 'gen_diff', first.id, second.id);
    assert.equal(diff?.added, 2);
    assert.equal(diff?.removed, 1);
    assert.equal(
      diff?.changes.some((item) => item.type === 'added' && item.text.includes('共 3 条')),
      true,
    );
    assert.equal(
      diff?.changes.some((item) => item.type === 'added' && item.text.includes('导出')),
      true,
    );
    assert.equal(
      diff?.changes.some((item) => item.text.includes('ref=')),
      false,
    );
  });

  it('按元素子树、相对深度和文本读取历史快照', () => {
    const snapshot = [
      '- button "顶部" [ref=g1-e1]',
      '- button "保存" [ref=g1-e2]',
      '-   textbox "姓名" [ref=g1-e3]',
      '-     text: 姓名 [ref=g1-e4]',
      '- button "删除" [ref=g1-e5]',
      '- button "底部" [ref=g1-e6]',
    ].join('\n');

    const subtree = selectObservationSnapshot(snapshot, { focusRef: 'g1-e2' });
    assert.match(subtree.text, /保存/);
    assert.match(subtree.text, /姓名/);
    assert.doesNotMatch(subtree.text, /删除|底部/);

    const shallow = selectObservationSnapshot(snapshot, {
      focusRef: 'g1-e2',
      depth: 1,
    });
    assert.match(shallow.text, /textbox "姓名"/);
    assert.doesNotMatch(shallow.text, /text: 姓名/);

    const filtered = selectObservationSnapshot(snapshot, {
      query: '姓名',
      maxLines: 1,
    });
    assert.equal(filtered.summary.returnedLines, 1);
    assert.equal(filtered.summary.truncated, true);
    assert.match(filtered.text, /姓名/);
  });
});
