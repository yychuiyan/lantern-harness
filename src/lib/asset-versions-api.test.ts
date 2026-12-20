import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import connect from 'connect';

import { __resetSpaceContext, ensureSpaceContext } from '../../builtin/session/space-context.mjs';
import { lhAssetVersionsPlugin } from '../../lh-plugins/lh-asset-versions.mjs';

async function jsonRequest(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; data: any }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  return { status: response.status, data: await response.json() };
}

async function startBridge(root: string) {
  __resetSpaceContext();
  const activeRoot = ensureSpaceContext(root);
  const app = connect();
  lhAssetVersionsPlugin().configureServer({ middlewares: app });
  app.use((_request, response) => {
    response.statusCode = 404;
    response.end('not found');
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('桥接服务没有端口');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    activeRoot,
  };
}

describe('跨空间版本治理 HTTP', () => {
  it('发布模板、预览、显式安装并保留幂等与安装记录', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-asset-http-'));
    const previousConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(root, 'user-config');
    const bridge = await startBridge(root);
    try {
      const configFile = path.join(bridge.activeRoot, '.lantern', 'local', 'app.config.json');
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.writeFileSync(configFile, JSON.stringify({ plugins: { assetVersions: true } }), 'utf8');
      const templateRoot = path.join(bridge.activeRoot, '测试模板库', 'shared');
      fs.mkdirSync(templateRoot, { recursive: true });
      fs.writeFileSync(path.join(templateRoot, 'case.md'), '# HTTP 模板\n', 'utf8');

      const contract = await jsonRequest(`${bridge.url}/__tb_asset_versions/contract`);
      assert.equal(contract.status, 200);
      assert.equal(contract.data.contract.remoteSync, false);

      const published = await jsonRequest(`${bridge.url}/__tb_asset_versions/publish`, {
        method: 'POST',
        body: JSON.stringify({
          assetType: 'template',
          assetId: 'shared',
          note: 'HTTP 发布',
          idempotencyKey: 'asset-http-publish-1',
        }),
      });
      assert.equal(published.status, 201, JSON.stringify(published.data));
      const version = published.data.version;
      assert.equal(version.label, 'v1');

      const duplicate = await jsonRequest(`${bridge.url}/__tb_asset_versions/publish`, {
        method: 'POST',
        body: JSON.stringify({
          assetType: 'template',
          assetId: 'shared',
          idempotencyKey: 'asset-http-publish-1',
        }),
      });
      assert.equal(duplicate.status, 200);
      assert.equal(duplicate.data.duplicate, true);

      const listed = await jsonRequest(
        `${bridge.url}/__tb_asset_versions/versions?assetType=template`,
      );
      assert.equal(listed.data.versions.length, 1);

      const preview = await jsonRequest(`${bridge.url}/__tb_asset_versions/preview`, {
        method: 'POST',
        body: JSON.stringify({
          versionId: version.id,
          targetAssetId: 'restored',
        }),
      });
      assert.equal(preview.status, 200, JSON.stringify(preview.data));
      assert.equal(preview.data.preview.summary.added, 1);

      const installed = await jsonRequest(`${bridge.url}/__tb_asset_versions/install`, {
        method: 'POST',
        body: JSON.stringify({
          previewId: preview.data.preview.id,
          expectedRevision: preview.data.preview.revision,
          confirm: true,
          idempotencyKey: 'asset-http-install-1',
        }),
      });
      assert.equal(installed.status, 201, JSON.stringify(installed.data));
      assert.equal(
        fs.readFileSync(path.join(bridge.activeRoot, '测试模板库', 'restored', 'case.md'), 'utf8'),
        '# HTTP 模板\n',
      );

      const installations = await jsonRequest(`${bridge.url}/__tb_asset_versions/installations`);
      assert.equal(installations.data.installations.length, 1);
      assert.equal(installations.data.installations[0].versionId, version.id);
    } finally {
      await bridge.close();
      if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousConfigHome;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
