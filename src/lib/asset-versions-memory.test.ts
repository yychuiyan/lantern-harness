import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  EMPTY_PUBLISH_FORM,
  normalizePublishFormMemory,
  normalizeTargetAssetMemory,
  restorableInstallPreview,
} from './asset-versions-memory';

describe('跨空间版本页面记忆', () => {
  it('发布表单只恢复支持的类型和有界文本', () => {
    assert.deepEqual(normalizePublishFormMemory(null), EMPTY_PUBLISH_FORM);
    const form = normalizePublishFormMemory({
      assetType: 'skill',
      sourceSpaceId: 'space-a',
      assetId: 'skill-1',
      runId: 'run-1',
      bundleId: 'bundle-1',
      note: 'n'.repeat(3000),
    });
    assert.equal(form.assetType, 'skill');
    assert.equal(form.assetId, 'skill-1');
    assert.equal(form.note.length, 2000);
    assert.equal(normalizePublishFormMemory({ assetType: 'unsupported' }).assetType, 'template');
  });

  it('目标资产按版本保存且丢弃非法项', () => {
    assert.deepEqual(
      normalizeTargetAssetMemory({
        av_1: 'restored',
        av_2: 42,
        '': 'empty',
      }),
      { av_1: 'restored' },
    );
  });

  it('只恢复未过期且结构完整的安装预览', () => {
    const preview = {
      id: 'preview-1',
      revision: 'revision-1',
      operation: 'install',
      versionId: 'av_1',
      assetType: 'template',
      assetName: '模板',
      targetSpace: { id: 'space-b', name: '空间 B' },
      targetAssetId: 'shared',
      currentHash: '',
      contentHash: 'hash',
      diff: [],
      summary: { added: 0, changed: 0, removed: 0, unchanged: 0 },
      createdAt: '2026-12-20T12:00:00.000Z',
      expiresAt: '2026-12-20T12:30:00.000Z',
      secretsReturned: false,
    };
    assert.equal(
      restorableInstallPreview(preview, Date.parse('2026-12-20T12:10:00.000Z'))?.id,
      'preview-1',
    );
    assert.equal(restorableInstallPreview(preview, Date.parse('2026-12-20T12:30:00.000Z')), null);
    assert.equal(
      restorableInstallPreview(
        { ...preview, revision: '' },
        Date.parse('2026-12-20T12:10:00.000Z'),
      ),
      null,
    );
  });
});
