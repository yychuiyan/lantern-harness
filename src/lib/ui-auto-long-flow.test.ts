/**
 * 长流程观测协议基准：35 次连续快照中，每次只向调用方返回受限变化和按需片段。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  diffObservations,
  listObservations,
  readObservation,
  saveObservation,
} from '../../lh-plugins/uiauto-explorer/observations.mjs';

const temps: string[] = [];

function tempBase(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-long-flow-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('长流程观测基准', () => {
  it('35 次大快照只返回语义增量和受限分段，不随历史长度传递整页', () => {
    const base = tempBase();
    const stable = Array.from({ length: 300 }, (_, index) => {
      return `- button "模块 ${index + 1}" [ref=PLACEHOLDER]`;
    });
    let previous = '';
    let maxDiffPayload = 0;

    for (let step = 1; step <= 35; step += 1) {
      const generation = `g${step}`;
      const lines = stable.map((line) => line.replace('PLACEHOLDER', `${generation}-e${step}`));
      lines.push(`- text: 当前步骤 ${step} [ref=${generation}-e999]`);
      const saved = saveObservation(
        base,
        'gen_long',
        {
          url: 'https://example.test/long-flow',
          title: '长流程',
          count: lines.length,
          snapshot: lines.join('\n'),
          generation,
          strictRefs: true,
        },
        {
          capturedAt: new Date(Date.UTC(2026, 11, 16, 11, 0, step)).toISOString(),
          runId: 'exp_long',
          stepId: `p${step}`,
        },
      );
      if (previous) {
        const diff = diffObservations(base, 'gen_long', previous, saved.id, {
          maxChanges: 20,
        });
        assert.equal(diff?.added, 1);
        assert.equal(diff?.removed, 1);
        assert.ok((diff?.changes.length || 0) <= 20);
        maxDiffPayload = Math.max(maxDiffPayload, JSON.stringify(diff).length);
      }
      previous = saved.id;
    }

    assert.ok(maxDiffPayload < 4000, `增量结果过大：${maxDiffPayload}`);
    const latest = listObservations(base, 'gen_long', { runId: 'exp_long', limit: 100 });
    assert.equal(latest.length, 35);
    assert.equal(latest[0].stepId, 'p35');

    const segment = readObservation(base, 'gen_long', latest[0].id, {
      query: '当前步骤',
      maxLines: 20,
    });
    assert.equal(segment?.selection.returnedLines, 1);
    assert.match(segment?.snapshot || '', /当前步骤 35/);
    assert.doesNotMatch(segment?.snapshot || '', /模块 1"/);
  });
});
