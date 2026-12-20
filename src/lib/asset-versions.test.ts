import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { createSpaceSkill, getSpaceSkill } from '../../builtin/session/space-skills.mjs';
import { businessMapFilePath } from '../../lh-plugins/lh-business-map.mjs';
import {
  applyAssetInstall,
  previewAssetInstall,
  publishAssetVersion,
} from '../../lh-plugins/asset-governance/service.mjs';

function tempRoots() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-asset-versions-'));
  return {
    base,
    repositoryRoot: path.join(base, 'repository'),
    sourceRoot: path.join(base, 'space-a'),
    targetRoot: path.join(base, 'space-b'),
  };
}

describe('跨空间资产版本仓库', () => {
  it('模板版本可跨空间预览、显式安装并回滚到历史版本', () => {
    const roots = tempRoots();
    try {
      fs.mkdirSync(path.join(roots.sourceRoot, '测试模板库', 'shared'), { recursive: true });
      fs.mkdirSync(roots.targetRoot, { recursive: true });
      const sourceFile = path.join(roots.sourceRoot, '测试模板库', 'shared', 'case.md');
      fs.writeFileSync(sourceFile, '# 模板 v1\n', 'utf8');
      const published = publishAssetVersion(
        {
          sourceRoot: roots.sourceRoot,
          sourceSpace: { id: 'space-a', name: '空间 A' },
          assetType: 'template',
          assetId: 'shared',
          note: '首个跨空间模板版本',
        },
        { repositoryRoot: roots.repositoryRoot },
      ).version;
      assert.equal(published.immutable, true);
      assert.equal(published.fileCount, 1);
      assert.match(published.contentHash, /^[a-f0-9]{64}$/);

      const firstPreview = previewAssetInstall(
        {
          versionId: published.id,
          targetRoot: roots.targetRoot,
          targetSpace: { id: 'space-b', name: '空间 B' },
        },
        { repositoryRoot: roots.repositoryRoot },
      ).preview;
      assert.equal(firstPreview.summary.added, 1);
      assert.throws(
        () =>
          applyAssetInstall(
            { targetRoot: roots.targetRoot, previewId: firstPreview.id },
            { repositoryRoot: roots.repositoryRoot },
          ),
        (error: any) => error.code === 'ASSET_INSTALL_CONFIRMATION_REQUIRED',
      );
      const installed = applyAssetInstall(
        {
          targetRoot: roots.targetRoot,
          previewId: firstPreview.id,
          expectedRevision: firstPreview.revision,
          confirm: true,
          idempotencyKey: 'install-template-v1',
        },
        { repositoryRoot: roots.repositoryRoot },
      ).installation;
      assert.equal(installed.operation, 'install');
      assert.equal(
        fs.readFileSync(path.join(roots.targetRoot, '测试模板库', 'shared', 'case.md'), 'utf8'),
        '# 模板 v1\n',
      );

      fs.writeFileSync(
        path.join(roots.targetRoot, '测试模板库', 'shared', 'case.md'),
        '# 本地暂改\n',
        'utf8',
      );
      const rollbackPreview = previewAssetInstall(
        {
          versionId: published.id,
          targetRoot: roots.targetRoot,
          targetSpace: { id: 'space-b', name: '空间 B' },
          operation: 'rollback',
        },
        { repositoryRoot: roots.repositoryRoot },
      ).preview;
      assert.equal(rollbackPreview.operation, 'rollback');
      assert.equal(rollbackPreview.summary.changed, 1);
      const rolledBack = applyAssetInstall(
        {
          targetRoot: roots.targetRoot,
          previewId: rollbackPreview.id,
          expectedRevision: rollbackPreview.revision,
          confirm: true,
          idempotencyKey: 'rollback-template-v1',
        },
        { repositoryRoot: roots.repositoryRoot },
      ).installation;
      assert.equal(rolledBack.operation, 'rollback');
      assert.ok(rolledBack.backupVersionId);
      assert.equal(
        fs.readFileSync(path.join(roots.targetRoot, '测试模板库', 'shared', 'case.md'), 'utf8'),
        '# 模板 v1\n',
      );
    } finally {
      fs.rmSync(roots.base, { recursive: true, force: true });
    }
  });

  it('技能按标准资源覆盖且业务地图安装保留目标 revision 递增', () => {
    const roots = tempRoots();
    try {
      fs.mkdirSync(roots.sourceRoot, { recursive: true });
      fs.mkdirSync(roots.targetRoot, { recursive: true });
      const skill = createSpaceSkill(roots.sourceRoot, '版本技能', '# 规则\n版本一');
      fs.writeFileSync(
        path.join(roots.sourceRoot, '技能管理', skill.id, 'SKILL.md'),
        '---\nname: 版本技能\ndescription: 可版本化\n---\n\n# 版本技能\n',
        'utf8',
      );
      const skillVersion = publishAssetVersion(
        {
          sourceRoot: roots.sourceRoot,
          sourceSpace: { id: 'space-a', name: '空间 A' },
          assetType: 'skill',
          assetId: skill.id,
        },
        { repositoryRoot: roots.repositoryRoot },
      ).version;
      const skillPreview = previewAssetInstall(
        {
          versionId: skillVersion.id,
          targetRoot: roots.targetRoot,
          targetSpace: { id: 'space-b', name: '空间 B' },
          targetAssetId: skill.id,
        },
        { repositoryRoot: roots.repositoryRoot },
      ).preview;
      applyAssetInstall(
        {
          targetRoot: roots.targetRoot,
          previewId: skillPreview.id,
          expectedRevision: skillPreview.revision,
          confirm: true,
        },
        { repositoryRoot: roots.repositoryRoot },
      );
      assert.match(getSpaceSkill(roots.targetRoot, skill.id).content, /版本一/);

      const sourceMap = businessMapFilePath(roots.sourceRoot);
      fs.mkdirSync(path.dirname(sourceMap), { recursive: true });
      fs.writeFileSync(
        sourceMap,
        JSON.stringify({
          version: 3,
          revision: 7,
          systems: [{ id: 'sys-a', name: '订单系统' }],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        }),
        'utf8',
      );
      const mapVersion = publishAssetVersion(
        {
          sourceRoot: roots.sourceRoot,
          sourceSpace: { id: 'space-a', name: '空间 A' },
          assetType: 'business_map',
          assetId: 'business-map',
        },
        { repositoryRoot: roots.repositoryRoot },
      ).version;
      const mapPreview = previewAssetInstall(
        {
          versionId: mapVersion.id,
          targetRoot: roots.targetRoot,
          targetSpace: { id: 'space-b', name: '空间 B' },
        },
        { repositoryRoot: roots.repositoryRoot },
      ).preview;
      applyAssetInstall(
        {
          targetRoot: roots.targetRoot,
          previewId: mapPreview.id,
          expectedRevision: mapPreview.revision,
          confirm: true,
        },
        { repositoryRoot: roots.repositoryRoot },
      );
      const installedMap = JSON.parse(
        fs.readFileSync(businessMapFilePath(roots.targetRoot), 'utf8'),
      );
      assert.equal(installedMap.revision, 1);
      assert.equal(installedMap.systems[0].name, '订单系统');
    } finally {
      fs.rmSync(roots.base, { recursive: true, force: true });
    }
  });

  it('脱敏证据包以不可变归档跨空间保存，不伪装成新的执行记录', () => {
    const roots = tempRoots();
    try {
      fs.mkdirSync(roots.targetRoot, { recursive: true });
      const bundleDir = path.join(
        roots.sourceRoot,
        '.lantern',
        'local',
        'case-execution',
        'bundles',
        'run-demo',
        'bundle-demo',
      );
      fs.mkdirSync(bundleDir, { recursive: true });
      const bundle = {
        bundleVersion: 2,
        id: 'bundle-demo',
        runId: 'run-demo',
        generatedAt: '2026-12-20T12:00:00.000Z',
        runStatus: 'completed',
        resultStatus: '通过',
        resources: [{ id: 'res-1', kind: 'observation', redacted: true }],
        steps: [{ id: 'step-1', title: '打开页面' }],
        diagnostics: { usage: {} },
      };
      fs.writeFileSync(path.join(bundleDir, 'bundle.json'), JSON.stringify(bundle), 'utf8');
      fs.writeFileSync(path.join(bundleDir, 'bundle.zip'), Buffer.from('PK demo archive'));
      const version = publishAssetVersion(
        {
          sourceRoot: roots.sourceRoot,
          sourceSpace: { id: 'space-a', name: '空间 A' },
          assetType: 'evidence_bundle',
          runId: 'run-demo',
          bundleId: 'bundle-demo',
        },
        { repositoryRoot: roots.repositoryRoot },
      ).version;
      assert.equal(version.assetType, 'evidence_bundle');
      assert.equal(version.metadata.runStatus, 'completed');
      const preview = previewAssetInstall(
        {
          versionId: version.id,
          targetRoot: roots.targetRoot,
          targetSpace: { id: 'space-b', name: '空间 B' },
        },
        { repositoryRoot: roots.repositoryRoot },
      ).preview;
      applyAssetInstall(
        {
          targetRoot: roots.targetRoot,
          previewId: preview.id,
          expectedRevision: preview.revision,
          confirm: true,
        },
        { repositoryRoot: roots.repositoryRoot },
      );
      const archive = path.join(roots.targetRoot, '证据包归档', version.id);
      assert.equal(fs.readFileSync(path.join(archive, 'bundle.zip'), 'utf8'), 'PK demo archive');
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(archive, 'bundle.json'), 'utf8')).id,
        'bundle-demo',
      );
      assert.equal(
        fs.existsSync(
          path.join(roots.targetRoot, '.lantern', 'local', 'case-execution', 'bundles', 'run-demo'),
        ),
        false,
      );
    } finally {
      fs.rmSync(roots.base, { recursive: true, force: true });
    }
  });
});
