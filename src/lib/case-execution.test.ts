import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { normalizeCaseExecutionStatus, summarizeCaseExecution } from './case-execution';
import { startRun } from '../../lh-plugins/case-execution/service.mjs';

describe('用例执行统计口径', () => {
  it('兼容 P/F 等历史状态', () => {
    assert.equal(normalizeCaseExecutionStatus('P'), '通过');
    assert.equal(normalizeCaseExecutionStatus('F'), '不通过');
    assert.equal(normalizeCaseExecutionStatus('blocked'), '阻塞');
    assert.equal(normalizeCaseExecutionStatus('N/A'), '跳过');
    assert.equal(normalizeCaseExecutionStatus(''), '待验证');
  });

  it('已执行不包含待验证，并按状态拆分数量', () => {
    const summary = summarizeCaseExecution([
      { status: '通过' },
      { status: 'P' },
      { status: '不通过' },
      { status: 'F' },
      { status: '阻塞' },
      { status: '跳过' },
      { status: '待验证' },
      { status: '' },
    ]);
    assert.deepEqual(summary, {
      total: 8,
      executed: 6,
      pending: 2,
      passed: 2,
      failed: 2,
      blocked: 1,
      skipped: 1,
      executionRate: 75,
    });
  });

  it('空文件不产生虚假执行率', () => {
    assert.deepEqual(summarizeCaseExecution([]), {
      total: 0,
      executed: 0,
      pending: 0,
      passed: 0,
      failed: 0,
      blocked: 0,
      skipped: 0,
      executionRate: 0,
    });
  });
});

describe('AI 用例执行 Job 幂等', () => {
  it('相同幂等键重复启动会返回原执行记录', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-case-job-'));
    try {
      const id = '00000000-0000-4000-8000-000000000010';
      const dir = path.join(root, '.lantern', 'local', 'case-execution', 'runs');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${id}.json`),
        JSON.stringify({
          version: 1,
          id,
          runId: id,
          idempotencyKey: 'agent:key:1',
          casePath: '用例管理/示例.xlsx',
          rowIndex: 0,
          target: { url: 'https://example.test', authPath: '' },
          status: 'confirmed',
          seq: 2,
          events: [],
          result: { status: '通过' },
          createdAt: '2026-12-16T14:00:00.000Z',
          updatedAt: '2026-12-16T14:01:00.000Z',
        }),
      );
      const repeated = startRun(root, {
        idempotencyKey: 'agent:key:1',
        casePath: '用例管理/其他.xlsx',
        rowIndex: 9,
        url: 'https://example.test',
      });
      assert.equal(repeated.id, id);
      assert.equal(repeated.status, 'confirmed');
      assert.equal(repeated.casePath, '用例管理/示例.xlsx');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
