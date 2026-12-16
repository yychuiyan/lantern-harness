import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildRunTrajectory } from '../../lh-plugins/case-execution/trajectory.mjs';

const run = {
  id: 'run-trajectory',
  status: 'confirmed',
  confirmed: { status: '通过' },
  goal: { title: '查询订单', text: '输入订单号并确认页面显示已完成' },
  target: { url: 'https://example.test/orders' },
  events: [
    {
      type: 'tool',
      tool: 'case_browser_open',
      action: 'open',
      url: 'https://example.test/orders',
      status: 'done',
    },
    {
      type: 'locator',
      ref: 'e1',
      recommended: { kind: 'role', role: 'button', name: '查询', exact: true },
    },
    {
      type: 'tool',
      tool: 'case_browser_click',
      action: 'click',
      ref: 'e1',
      status: 'done',
      detail: '点击查询',
    },
    { type: 'locator', ref: 'e2', recommended: { kind: 'label', value: '订单号', exact: true } },
    {
      type: 'tool',
      tool: 'case_browser_fill',
      action: 'fill',
      ref: 'e2',
      status: 'done',
      detail: '填写订单号',
      inputKind: 'literal',
    },
    { type: 'locator', ref: 'e3', recommended: { kind: 'text', value: '已完成', exact: true } },
    {
      type: 'tool',
      tool: 'case_browser_expect',
      action: 'expect',
      ref: 'e3',
      status: 'done',
      textTemplate: '已完成',
      state: 'visible',
      detail: '确认结果',
    },
  ],
};

describe('成功 Agent 轨迹转脚本', () => {
  it('只接受人工确认通过的结果，并生成 TypeScript/pytest 预览', () => {
    const ts = buildRunTrajectory(run, { target: 'ts' });
    assert.equal(ts.ir.steps.length, 4);
    assert.match(ts.code, /getByRole\("button", \{ name: "查询", exact: true \}\)/);
    assert.match(
      ts.code,
      /getByLabel\("订单号", \{ exact: true \}\)\.fill\(process\.env\.LANTERN_INPUT_1 \?\? ''\)/,
    );
    assert.match(ts.code, /toContainText\("已完成"\)/);
    assert.deepEqual(ts.warnings, []);

    const python = buildRunTrajectory(run, { target: 'python' });
    assert.match(python.code, /get_by_label\("订单号", exact=True\)\.fill/);
    assert.throws(
      () => buildRunTrajectory({ ...run, status: 'awaiting_confirmation' }),
      /只有人工确认通过/,
    );
  });

  it('缺少定位器时跳过动作并给出警告，不臆造 CSS', () => {
    const result = buildRunTrajectory({
      ...run,
      events: [
        run.events[0],
        {
          type: 'tool',
          tool: 'case_browser_click',
          action: 'click',
          ref: 'missing',
          status: 'done',
        },
      ],
    });
    assert.equal(
      result.ir.steps.some((step: { action: string }) => step.action === 'click'),
      false,
    );
    assert.equal(result.skipped.length, 1);
    assert.match(result.warnings.join(' '), /缺少唯一定位器/);
  });
});
