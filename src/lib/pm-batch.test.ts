import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { applyPmBatch, pmEntityPath, previewPmBatch } from '../../lh-plugins/lh-pm.mjs';

function seed(root: string, entity: string, items: unknown[]) {
  const file = pmEntityPath(root, entity);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, items }), 'utf8');
}

function readItems(root: string, entity: string): any[] {
  return JSON.parse(fs.readFileSync(pmEntityPath(root, entity), 'utf8')).items;
}

describe('项目四类记录批量关系调整', () => {
  it('预览跨项目迁移的引用清理，确认后才原子应用并拒绝过期预览', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-pm-batch-'));
    try {
      seed(root, 'projects', [
        { id: 'pj1', name: '项目一' },
        { id: 'pj2', name: '项目二' },
      ]);
      seed(root, 'iterations', [{ id: 'it1', name: '迭代一', projectId: 'pj1' }]);
      seed(root, 'requirements', [
        { id: 'rq1', title: '订单需求', projectId: 'pj1', iterationId: 'it1' },
      ]);
      seed(root, 'bugs', [
        {
          id: 'bg1',
          title: '订单缺陷',
          projectId: 'pj1',
          iterationId: 'it1',
          requirementId: 'rq1',
        },
      ]);
      const input = {
        updates: [
          {
            entity: 'iterations',
            id: 'it1',
            patch: { projectId: 'pj2' },
          },
        ],
      };
      const preview = previewPmBatch(root, input);
      assert.equal(preview.persisted, false);
      assert.equal(preview.changes[0].fields.includes('projectId'), true);
      assert.equal(preview.impact.clearedRelations, 2);
      assert.equal(preview.impact.afterCounts.requirements, 1);
      assert.equal(readItems(root, 'iterations')[0].projectId, 'pj1');

      assert.throws(
        () =>
          applyPmBatch(root, {
            ...input,
            previewRevision: preview.previewRevision,
            confirm: false,
          }),
        /显式确认/,
      );
      const applied = applyPmBatch(root, {
        ...input,
        previewRevision: preview.previewRevision,
        confirm: true,
      });
      assert.equal(applied.persisted, true);
      assert.equal(applied.impact.clearedRelations, 2);
      assert.equal(readItems(root, 'iterations')[0].projectId, 'pj2');
      assert.equal(readItems(root, 'requirements')[0].iterationId, '');
      assert.equal(readItems(root, 'bugs')[0].iterationId, '');

      assert.throws(
        () =>
          applyPmBatch(root, {
            ...input,
            previewRevision: preview.previewRevision,
            confirm: true,
          }),
        (error: any) => error.code === 'PM_BATCH_PREVIEW_CONFLICT',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('预览删除项目的级联对象数量', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-pm-batch-'));
    try {
      seed(root, 'projects', [{ id: 'pj1', name: '项目一' }]);
      seed(root, 'iterations', [{ id: 'it1', name: '迭代一', projectId: 'pj1' }]);
      seed(root, 'requirements', [
        { id: 'rq1', title: '需求一', projectId: 'pj1', iterationId: 'it1' },
      ]);
      seed(root, 'bugs', [{ id: 'bg1', title: '缺陷一', projectId: 'pj1', iterationId: 'it1' }]);
      const preview = previewPmBatch(root, {
        deletes: [{ entity: 'projects', ids: ['pj1'] }],
      });
      assert.equal(preview.impact.cascadedRecords, 3);
      assert.equal(preview.impact.afterCounts.projects, 0);
      assert.equal(preview.impact.afterCounts.iterations, 0);
      assert.equal(readItems(root, 'projects').length, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
