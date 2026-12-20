import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { createSpaceSkill, getSpaceSkill } from '../../builtin/session/space-skills.mjs';
import { businessMapFilePath } from '../../lh-plugins/lh-business-map.mjs';
import {
  applyAssetInstall,
  inspectAssetDrift,
  previewAssetRetention,
  previewAssetInstall,
  pruneAssetVersions,
  publishAssetVersion,
  runAssetSyncPolicy,
  saveAssetSyncPolicy,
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

  it('需求、用例、报告、自动化项目和脚本进入版本，并排除项目秘密与缓存', () => {
    const roots = tempRoots();
    try {
      fs.mkdirSync(path.join(roots.targetRoot), { recursive: true });
      const requirement = path.join(roots.sourceRoot, '需求文档库', 'orders', 'req.md');
      const testCase = path.join(roots.sourceRoot, '用例管理', '功能测试', 'orders.xlsx');
      const report = path.join(roots.sourceRoot, '报告管理', '功能测试报告', 'orders.md');
      fs.mkdirSync(path.dirname(requirement), { recursive: true });
      fs.mkdirSync(path.dirname(testCase), { recursive: true });
      fs.mkdirSync(path.dirname(report), { recursive: true });
      fs.writeFileSync(requirement, '# 订单需求 v1\n', 'utf8');
      fs.writeFileSync(testCase, 'case-binary-v1', 'utf8');
      fs.writeFileSync(report, '# 订单测试报告\n', 'utf8');

      const projectDir = path.join(roots.base, 'external-playwright');
      fs.mkdirSync(path.join(projectDir, 'tests'), { recursive: true });
      fs.mkdirSync(path.join(projectDir, 'node_modules', 'secret'), { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, 'tests', 'order.spec.ts'),
        "test('order', async () => {});\n",
        'utf8',
      );
      fs.writeFileSync(path.join(projectDir, '.env'), 'API_TOKEN=do-not-version\n', 'utf8');
      fs.writeFileSync(path.join(projectDir, '.env.example'), 'API_TOKEN=\n', 'utf8');
      fs.writeFileSync(
        path.join(projectDir, 'node_modules', 'secret', 'token.txt'),
        'dependency-cache',
        'utf8',
      );
      const projectStoreDir = path.join(roots.sourceRoot, '自动化项目');
      fs.mkdirSync(projectStoreDir, { recursive: true });
      fs.writeFileSync(
        path.join(projectStoreDir, '自动化项目.json'),
        JSON.stringify({
          version: 2,
          projects: [
            {
              id: 'pw-orders',
              name: '订单 Playwright',
              dir: projectDir,
              framework: 'playwright',
              fileName: '订单用例',
            },
          ],
        }),
        'utf8',
      );

      const requirementVersion = publishAssetVersion(
        {
          sourceRoot: roots.sourceRoot,
          sourceSpace: { id: 'space-a', name: '空间 A' },
          assetType: 'requirement_document',
          assetId: 'orders/req.md',
        },
        { repositoryRoot: roots.repositoryRoot },
      ).version;
      const testCaseVersion = publishAssetVersion(
        {
          sourceRoot: roots.sourceRoot,
          sourceSpace: { id: 'space-a', name: '空间 A' },
          assetType: 'test_case',
          assetId: '功能测试/orders.xlsx',
        },
        { repositoryRoot: roots.repositoryRoot },
      ).version;
      const reportVersion = publishAssetVersion(
        {
          sourceRoot: roots.sourceRoot,
          sourceSpace: { id: 'space-a', name: '空间 A' },
          assetType: 'test_report',
          assetId: '功能测试报告/orders.md',
        },
        { repositoryRoot: roots.repositoryRoot },
      ).version;
      const projectVersion = publishAssetVersion(
        {
          sourceRoot: roots.sourceRoot,
          sourceSpace: { id: 'space-a', name: '空间 A' },
          assetType: 'automation_project',
          assetId: 'pw-orders',
        },
        { repositoryRoot: roots.repositoryRoot },
      ).version;
      const scriptVersion = publishAssetVersion(
        {
          sourceRoot: roots.sourceRoot,
          sourceSpace: { id: 'space-a', name: '空间 A' },
          assetType: 'automation_script',
          projectId: 'pw-orders',
          scriptPath: 'tests/order.spec.ts',
        },
        { repositoryRoot: roots.repositoryRoot },
      ).version;

      assert.equal(requirementVersion.assetType, 'requirement_document');
      assert.equal(testCaseVersion.assetType, 'test_case');
      assert.equal(reportVersion.assetType, 'test_report');
      assert.equal(projectVersion.metadata.excludedSensitiveFiles, true);
      assert.equal(projectVersion.fileCount, 2);
      assert.equal(
        (projectVersion as any).files.some((item: any) => item.path === '.env'),
        false,
      );
      assert.equal(
        (projectVersion as any).files.some((item: any) => item.path.includes('node_modules')),
        false,
      );
      assert.equal(scriptVersion.metadata.projectId, 'pw-orders');
      assert.equal(scriptVersion.fileCount, 1);

      for (const version of [requirementVersion, testCaseVersion, reportVersion, projectVersion]) {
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
            idempotencyKey: `install-${version.id}`,
          },
          { repositoryRoot: roots.repositoryRoot },
        );
      }
      assert.equal(
        fs.readFileSync(path.join(roots.targetRoot, '需求文档库', 'orders', 'req.md'), 'utf8'),
        '# 订单需求 v1\n',
      );
      assert.equal(
        fs.existsSync(
          path.join(
            roots.targetRoot,
            '自动化项目',
            '版本资产',
            'pw-orders',
            'tests',
            'order.spec.ts',
          ),
        ),
        true,
      );
      assert.equal(
        fs.existsSync(path.join(roots.targetRoot, '自动化项目', '版本资产', 'pw-orders', '.env')),
        false,
      );
    } finally {
      fs.rmSync(roots.base, { recursive: true, force: true });
    }
  });

  it('同步策略自动升级无漂移目标，检测本地漂移并阻止冲突覆盖', () => {
    const roots = tempRoots();
    try {
      fs.mkdirSync(roots.targetRoot, { recursive: true });
      const sourceFile = path.join(roots.sourceRoot, '需求文档库', 'orders.md');
      fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
      fs.writeFileSync(sourceFile, '# 需求 v1\n', 'utf8');
      const v1 = publishAssetVersion(
        {
          sourceRoot: roots.sourceRoot,
          sourceSpace: { id: 'space-a', name: '空间 A' },
          assetType: 'requirement_document',
          assetId: 'orders.md',
        },
        { repositoryRoot: roots.repositoryRoot },
      ).version;
      const installV1 = previewAssetInstall(
        {
          versionId: v1.id,
          targetRoot: roots.targetRoot,
          targetSpace: { id: 'space-b', name: '空间 B' },
        },
        { repositoryRoot: roots.repositoryRoot },
      ).preview;
      applyAssetInstall(
        {
          targetRoot: roots.targetRoot,
          previewId: installV1.id,
          expectedRevision: installV1.revision,
          confirm: true,
        },
        { repositoryRoot: roots.repositoryRoot },
      );
      const policy = saveAssetSyncPolicy(
        {
          targetRoot: roots.targetRoot,
          assetType: 'requirement_document',
          assetId: 'orders.md',
          sourceSpaceId: 'space-a',
          autoApply: true,
          intervalMinutes: 5,
        },
        { repositoryRoot: roots.repositoryRoot },
      ).policy;

      fs.writeFileSync(sourceFile, '# 需求 v2\n', 'utf8');
      const v2 = publishAssetVersion(
        {
          sourceRoot: roots.sourceRoot,
          sourceSpace: { id: 'space-a', name: '空间 A' },
          assetType: 'requirement_document',
          assetId: 'orders.md',
        },
        { repositoryRoot: roots.repositoryRoot },
      ).version;
      const updated = runAssetSyncPolicy(
        { targetRoot: roots.targetRoot, policyId: policy.id },
        { repositoryRoot: roots.repositoryRoot },
      ).result;
      assert.equal(updated.status, 'updated');
      assert.equal(updated.versionId, v2.id);
      assert.equal(
        fs.readFileSync(path.join(roots.targetRoot, '需求文档库', 'orders.md'), 'utf8'),
        '# 需求 v2\n',
      );

      fs.writeFileSync(
        path.join(roots.targetRoot, '需求文档库', 'orders.md'),
        '# 本地人工修改\n',
        'utf8',
      );
      const drift = inspectAssetDrift(
        {
          targetRoot: roots.targetRoot,
          assetType: 'requirement_document',
          targetAssetId: 'orders.md',
        },
        { repositoryRoot: roots.repositoryRoot },
      );
      assert.equal(drift.drifted, true);

      fs.writeFileSync(sourceFile, '# 需求 v3\n', 'utf8');
      publishAssetVersion(
        {
          sourceRoot: roots.sourceRoot,
          sourceSpace: { id: 'space-a', name: '空间 A' },
          assetType: 'requirement_document',
          assetId: 'orders.md',
        },
        { repositoryRoot: roots.repositoryRoot },
      );
      const conflict = runAssetSyncPolicy(
        { targetRoot: roots.targetRoot, policyId: policy.id },
        { repositoryRoot: roots.repositoryRoot },
      ).result;
      assert.equal(conflict.status, 'conflict');
      assert.equal(conflict.reason, 'target_drifted');
      assert.equal(
        fs.readFileSync(path.join(roots.targetRoot, '需求文档库', 'orders.md'), 'utf8'),
        '# 本地人工修改\n',
      );
    } finally {
      fs.rmSync(roots.base, { recursive: true, force: true });
    }
  });

  it('版本保留策略先预览，显式确认后只清理未受保护旧版本', async () => {
    const roots = tempRoots();
    try {
      const sourceFile = path.join(roots.sourceRoot, '测试模板库', 'shared', 'case.md');
      fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
      const versions: any[] = [];
      for (let index = 1; index <= 4; index += 1) {
        fs.writeFileSync(sourceFile, `# 模板 v${index}\n`, 'utf8');
        versions.push(
          publishAssetVersion(
            {
              sourceRoot: roots.sourceRoot,
              sourceSpace: { id: 'space-a', name: '空间 A' },
              assetType: 'template',
              assetId: 'shared',
            },
            { repositoryRoot: roots.repositoryRoot },
          ).version,
        );
        await new Promise((resolve) => setTimeout(resolve, 3));
      }
      const preview = previewAssetRetention(
        {
          keepLatest: 1,
          keepDays: 0,
          pinnedVersionIds: [versions[0].id],
        },
        { repositoryRoot: roots.repositoryRoot },
      );
      assert.equal(preview.candidates.length, 2);
      assert.throws(
        () =>
          pruneAssetVersions(
            { keepLatest: 1, keepDays: 0, pinnedVersionIds: [versions[0].id] },
            { repositoryRoot: roots.repositoryRoot },
          ),
        (error: any) => error.code === 'ASSET_RETENTION_CONFIRMATION_REQUIRED',
      );
      const pruned = pruneAssetVersions(
        {
          keepLatest: 1,
          keepDays: 0,
          pinnedVersionIds: [versions[0].id],
          confirm: true,
        },
        { repositoryRoot: roots.repositoryRoot },
      );
      assert.equal(pruned.removed.length, 2);
      assert.equal(pruned.reclaimedBytes > 0, true);
    } finally {
      fs.rmSync(roots.base, { recursive: true, force: true });
    }
  });
});
