import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildBatchShards,
  compareBatchSummaries,
  normalizeBatchShardPolicy,
  snapshotAutomationCase,
  summarizeAutomationBatch,
} from '../../lh-plugins/case-automation/batch-shards.mjs';

function snapshot(id: string, overrides: Record<string, unknown> = {}) {
  return snapshotAutomationCase(
    {
      automationCaseId: id,
      title: id,
      projectId: 'project-a',
      actorRoleId: 'qa',
      requiredRoleIds: ['qa'],
      iteration: 'v1',
      ...overrides,
    },
    String(overrides.env || 'test'),
  );
}

describe('自动化批次分片与汇总', () => {
  it('按项目、角色、环境和版本确定分组，并对大组顺序切块', () => {
    const cases = [
      snapshot('A'),
      snapshot('B'),
      snapshot('C', { iteration: 'v2' }),
      snapshot('D', { projectId: 'project-b' }),
    ];
    const { policy, shards } = buildBatchShards(cases, {
      dimensions: ['version', 'project', 'role', 'environment'],
      maxShardSize: 1,
    });

    assert.deepEqual(policy.dimensions, ['project', 'role', 'environment', 'version']);
    assert.equal(shards.length, 4);
    assert.deepEqual(
      shards
        .map((shard) => shard.automationCaseIds)
        .flat()
        .sort(),
      ['A', 'B', 'C', 'D'],
    );
    assert.equal(new Set(shards.map((shard) => shard.id)).size, 4);
    assert.ok(
      shards.some(
        (shard) =>
          shard.filters.project === 'project-a' &&
          shard.filters.role === 'qa' &&
          shard.filters.environment === 'test' &&
          shard.filters.version === 'v1',
      ),
    );
    assert.equal(
      Math.max(...shards.map((shard) => shard.automationCaseIds.length)),
      policy.maxShardSize,
    );

    const grouped = buildBatchShards(cases, {
      dimensions: ['project'],
      maxShardSize: 100,
    }).shards;
    assert.equal(grouped.length, 2);
    assert.equal(
      grouped.find((shard) => shard.filters.project === 'project-a')?.automationCaseIds.length,
      3,
    );
  });

  it('拒绝未知分片维度并限制单分片数量', () => {
    assert.throws(() => normalizeBatchShardPolicy({ dimensions: ['browser'] }), /只支持/);
    assert.equal(normalizeBatchShardPolicy({ maxShardSize: 999 }).maxShardSize, 100);
    assert.equal(normalizeBatchShardPolicy({ maxShardSize: 0 }).maxShardSize, 20);
  });

  it('汇总四维结果和真实 Worker 用量，并区分恢复、回归与不可比较批次', () => {
    const snapshots = [snapshot('A'), snapshot('B'), snapshot('C')];
    const batch = {
      id: 'batch-1',
      status: 'completed',
      env: 'test',
      automationCaseIds: ['A', 'B', 'C'],
    };
    const baselineShards = [
      {
        id: 'shard-1',
        status: 'completed',
        automationCaseIds: ['A', 'B', 'C'],
        items: [
          { automationCaseId: 'A', status: 'passed', runId: 'run-a', durationMs: 20 },
          { automationCaseId: 'B', status: 'failed', runId: 'run-b', durationMs: 40 },
          { automationCaseId: 'C', status: 'failed', runId: 'run-c', durationMs: 60 },
        ],
        usage: {
          workerId: 'worker-1',
          attempts: 2,
          queuedAt: '2026-12-17T00:00:00.000Z',
          startedAt: '2026-12-17T00:00:01.000Z',
          finishedAt: '2026-12-17T00:00:04.000Z',
          queueMs: 1000,
          executionMs: 3000,
        },
      },
    ];
    const baseline = summarizeAutomationBatch(batch, baselineShards, snapshots);
    assert.equal(baseline.total, 3);
    assert.equal(baseline.passed, 1);
    assert.equal(baseline.failed, 2);
    assert.equal(baseline.passRate, 0.3333);
    assert.equal(baseline.complete, true);
    assert.equal(baseline.resources.attempts, 2);
    assert.equal(baseline.resources.executionMs, 3000);
    assert.deepEqual(baseline.resources.workers, ['worker-1']);
    assert.equal(baseline.dimensions.project[0]?.total, 3);
    assert.equal(baseline.dimensions.version[0]?.failed, 2);

    const improved = summarizeAutomationBatch(
      { ...batch, id: 'batch-2' },
      [
        {
          ...baselineShards[0],
          items: [
            { automationCaseId: 'A', status: 'passed' },
            { automationCaseId: 'B', status: 'passed' },
            { automationCaseId: 'C', status: 'failed' },
          ],
        },
      ],
      snapshots,
    );
    const comparison = compareBatchSummaries(baseline, improved);
    assert.equal(comparison.comparable, true);
    assert.deepEqual(comparison.recovered, ['B']);
    assert.deepEqual(comparison.regressions, []);
    assert.deepEqual(comparison.stillFailed, ['C']);
    assert.equal(comparison.verdict, 'improved');

    const regressed = summarizeAutomationBatch(
      { ...batch, id: 'batch-3' },
      [
        {
          ...baselineShards[0],
          items: [
            { automationCaseId: 'A', status: 'failed' },
            { automationCaseId: 'B', status: 'passed' },
            { automationCaseId: 'C', status: 'passed' },
          ],
        },
      ],
      snapshots,
    );
    const mixed = compareBatchSummaries(baseline, regressed);
    assert.deepEqual(mixed.regressions, ['A']);
    assert.deepEqual(mixed.recovered, ['B', 'C']);
    assert.equal(mixed.verdict, 'regressed');

    const running = summarizeAutomationBatch(
      { ...batch, id: 'batch-running', status: 'running' },
      [
        {
          ...baselineShards[0],
          status: 'running',
          items: [{ automationCaseId: 'A', status: 'running' }],
        },
      ],
      snapshots,
    );
    assert.equal(running.complete, false);
    assert.equal(compareBatchSummaries(baseline, running).comparable, false);
  });
});
