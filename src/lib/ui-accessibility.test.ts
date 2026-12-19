import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  getAccessibilityAudit,
  listAccessibilityAudits,
  normalizeAccessibilityScanOptions,
  pruneAccessibilityAudits,
  saveAccessibilityAudit,
  summarizeAccessibilityResults,
} from '../../lh-plugins/uiauto-explorer/accessibility.mjs';

const temps: string[] = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-a11y-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

const rawAxe = {
  testEngine: { version: '4.14.1' },
  violations: [
    {
      id: 'color-contrast',
      impact: 'serious',
      help: 'Elements must meet minimum color contrast ratio thresholds',
      description: '文字需要满足对比度',
      helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/color-contrast',
      tags: ['wcag2aa', 'wcag21aa'],
      nodes: [
        {
          html: '<p style="color:#aaa">联系 user@example.com</p>',
          target: ['main > p'],
          failureSummary: 'Fix any of the following: Contrast too low',
          impact: 'serious',
        },
        {
          html: '<span style="color:#bbb">token=secret</span>',
          target: ['main > span'],
          failureSummary: 'Fix contrast',
          impact: 'serious',
        },
      ],
    },
    {
      id: 'image-alt',
      impact: 'critical',
      help: 'Images must have alternate text',
      description: '图片需要替代文本',
      helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/image-alt',
      tags: ['wcag2a', 'wcag2aa'],
      nodes: [
        {
          html: '<img src="hero.png">',
          target: ['main > img'],
          failureSummary: 'Add alt',
          impact: 'critical',
        },
      ],
    },
    {
      id: 'landmark-unique',
      impact: 'moderate',
      help: 'Landmarks should have a unique role or label',
      description: '地标需唯一',
      helpUrl: 'https://example.test/rules/landmark',
      tags: ['best-practice'],
      nodes: [],
    },
  ],
  incomplete: [
    {
      id: 'color-contrast',
      impact: 'serious',
      help: 'Unable to determine contrast',
      description: '背景图导致对比度无法确认',
      helpUrl: 'https://example.test/incomplete',
      tags: ['wcag2aa'],
      nodes: [
        {
          html: '<button>保存</button>',
          target: ['main > button'],
          failureSummary: 'Review',
          impact: 'serious',
        },
      ],
    },
  ],
};

describe('无障碍审计结果归一化', () => {
  it('按 impact 排序、截断节点并脱敏 HTML 与失败摘要', () => {
    const summary = summarizeAccessibilityResults(rawAxe, {
      failOnImpact: 'serious',
      maxViolations: 2,
      maxNodesPerViolation: 1,
    });
    assert.equal(summary.status, 'issues');
    assert.equal(summary.engine.name, 'axe-core');
    assert.equal(summary.engine.version, '4.14.1');
    assert.equal(summary.summary.violations, 3);
    assert.equal(summary.summary.violationNodes, 3);
    assert.equal(summary.summary.blockingViolations, 2);
    assert.equal(summary.summary.truncatedViolations, 1);
    assert.equal(summary.summary.byImpact.critical.rules, 1);
    assert.equal(summary.summary.byImpact.serious.nodes, 2);
    assert.equal(summary.summary.contrast.violations, 1);
    assert.equal(summary.summary.contrast.violationNodes, 2);
    assert.equal(summary.summary.contrast.incomplete, 1);
    assert.equal(summary.violations[0].id, 'image-alt');
    assert.equal(summary.violations[0].impact, 'critical');
    assert.equal(summary.violations[1].id, 'color-contrast');
    assert.equal(summary.violations[1].nodeCount, 2);
    assert.equal(summary.violations[1].nodes.length, 1);
    assert.equal(summary.violations[1].truncatedNodes, 1);
    assert.match(summary.violations[1].nodes[0].html, /REDACTED_EMAIL/);
    assert.equal(summary.incomplete[0].id, 'color-contrast');
  });

  it('仅存在低于门槛的违规时保持 passed，并校验标签与参数范围', () => {
    const onlyModerate = {
      ...rawAxe,
      violations: rawAxe.violations.filter((item) => item.impact === 'moderate'),
      incomplete: [],
    };
    const summary = summarizeAccessibilityResults(onlyModerate, {
      failOnImpact: 'serious',
    });
    assert.equal(summary.status, 'passed');
    assert.equal(summary.summary.violations, 1);
    assert.equal(summary.summary.blockingViolations, 0);
    const options = normalizeAccessibilityScanOptions({
      tags: ['wcag22aa', 'wcag21aa', 'wcag21aa'],
      maxTabs: 999,
      maxViolations: 0,
      maxNodesPerViolation: 1000,
      failOnImpact: 'critical',
    });
    assert.deepEqual(options.tags, ['wcag21aa', 'wcag22aa']);
    assert.equal(options.maxTabs, 200);
    assert.equal(options.maxViolations, 1);
    assert.equal(options.maxNodesPerViolation, 100);
    assert.equal(options.failOnImpact, 'critical');
    assert.throws(
      () => normalizeAccessibilityScanOptions({ tags: ['wcag99'] }),
      (error: any) => error.code === 'ACCESSIBILITY_TAG_INVALID',
    );
  });
});

describe('无障碍审计持久化与清理', () => {
  it('保存 axe 与键盘问题，按键盘严重问题更新状态并支持列表和清理', () => {
    const base = path.join(tempDir(), 'cache');
    const axeSummary = summarizeAccessibilityResults(rawAxe, {
      failOnImpact: 'serious',
    });
    const audit = saveAccessibilityAudit(
      base,
      {
        options: { failOnImpact: 'serious', tags: ['wcag2a', 'wcag2aa'] },
        axeSummary,
        keyboard: {
          enabled: true,
          focusableCount: 3,
          tabbableCount: 2,
          positiveTabindexCount: 1,
          scannedTabs: 1,
          possibleTrap: true,
          missingFocusIndicators: 1,
          order: [
            {
              key: 'f1',
              tag: 'button',
              role: 'button',
              name: '保存',
              id: 'save',
              testId: 'save-button',
              tabIndex: 2,
              focusVisible: true,
              focusIndicator: false,
            },
          ],
          issues: [
            {
              id: 'keyboard-focus-trap',
              impact: 'critical',
              message: '可能存在键盘焦点陷阱',
              count: 1,
              elements: [{ tag: 'button', role: 'button', name: '保存' }],
            },
          ],
        },
        frames: { totalFrames: 3, skippedFrames: 2 },
      },
      {
        sessionId: 'gen_a11y',
        runId: 'exp_a11y',
        stepId: 'p1',
        url: 'https://example.test/orders?token=secret&email=user@example.com',
        title: '订单 user@example.com',
        capturedAt: '2020-01-01T00:00:00.000Z',
      },
    );
    assert.match(audit.id, /^a11y_/);
    assert.equal(audit.status, 'issues');
    assert.equal(audit.summary.blockingFindings, 3);
    assert.equal(audit.scope.skippedFrames, 2);
    assert.equal(audit.keyboard.possibleTrap, true);
    assert.equal(audit.keyboard.issues[0].id, 'keyboard-focus-trap');
    assert.doesNotMatch(audit.url, /secret|user@example/);
    assert.match(audit.url, /token=\[REDACTED\]/);
    assert.equal(getAccessibilityAudit(base, audit.id).id, audit.id);
    assert.equal(listAccessibilityAudits(base, { status: 'issues' }).total, 1);
    assert.throws(
      () => pruneAccessibilityAudits(base, { retainDays: 30 }),
      (error: any) => error.code === 'CONFIRM_REQUIRED',
    );
    const pruned = pruneAccessibilityAudits(base, { retainDays: 30, confirm: true });
    assert.equal(pruned.removed, 1);
    assert.equal(listAccessibilityAudits(base).total, 0);
  });
});
