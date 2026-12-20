import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createLanternMcpServer } from '../../cli/mcp-server.mjs';

function readBody(request: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve(text ? JSON.parse(text) : {});
    });
    request.on('error', reject);
  });
}

test('MCP 暴露跨空间资产发布、差异、预览和确认安装', async () => {
  const calls: Array<{ path: string; body?: any }> = [];
  const versionId = 'av_demo';
  const preview = {
    id: 'avp_demo',
    revision: 'preview-revision-1',
    operation: 'install',
    versionId,
    assetType: 'template',
    assetName: '稳定模板',
    targetSpace: { id: 'space-b', name: '空间 B' },
    targetAssetId: 'shared',
    currentHash: '',
    contentHash: 'hash',
    diff: [{ path: 'case.md', status: 'added', before: null, after: { size: 12, sha256: 'x' } }],
    summary: { added: 1, changed: 0, removed: 0, unchanged: 0 },
    createdAt: '2026-12-20T12:00:00.000Z',
    expiresAt: '2026-12-20T12:30:00.000Z',
    secretsReturned: false,
  };
  const server = http.createServer(async (request, response) => {
    const pathname = new URL(request.url || '/', 'http://local').pathname;
    const body = request.method === 'POST' ? await readBody(request) : undefined;
    calls.push({ path: pathname, body });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (pathname === '/__tb_spaces') {
      response.end(JSON.stringify({ ok: true, activeId: 'space-a' }));
      return;
    }
    if (pathname === '/__tb_asset_versions/publish') {
      response.end(
        JSON.stringify({
          ok: true,
          duplicate: false,
          version: {
            id: versionId,
            label: 'v1',
            assetType: 'template',
            assetId: 'shared',
            name: '稳定模板',
            sourceSpace: { id: 'space-a', name: '空间 A' },
            contentHash: 'hash',
            immutable: true,
          },
        }),
      );
      return;
    }
    if (pathname === '/__tb_asset_versions/versions') {
      response.end(
        JSON.stringify({
          ok: true,
          versions: [
            {
              id: versionId,
              label: 'v1',
              assetType: 'template',
              assetId: 'shared',
              name: '稳定模板',
              sourceSpace: { id: 'space-a', name: '空间 A' },
              contentHash: 'hash',
              immutable: true,
            },
          ],
          total: 1,
        }),
      );
      return;
    }
    if (pathname === `/__tb_asset_versions/versions/${versionId}`) {
      response.end(
        JSON.stringify({
          ok: true,
          version: {
            id: versionId,
            label: 'v1',
            assetType: 'template',
            files: [{ path: 'case.md', sha256: 'x', size: 12 }],
          },
        }),
      );
      return;
    }
    if (pathname === `/__tb_asset_versions/versions/${versionId}/diff`) {
      response.end(
        JSON.stringify({
          ok: true,
          summary: preview.summary,
          diff: preview.diff,
        }),
      );
      return;
    }
    if (pathname === '/__tb_asset_versions/preview') {
      response.end(JSON.stringify({ ok: true, preview }));
      return;
    }
    if (pathname === '/__tb_asset_versions/install') {
      response.end(
        JSON.stringify({
          ok: true,
          duplicate: false,
          installation: {
            id: 'avi_demo',
            operation: body.operation,
            versionId,
            targetSpaceId: 'space-b',
            targetAssetId: 'shared',
          },
        }),
      );
      return;
    }
    if (pathname === '/__tb_asset_versions/installations') {
      response.end(JSON.stringify({ ok: true, installations: [] }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ ok: false, error: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  const client = new Client({ name: 'asset-versions-mcp-test', version: '1' });
  const mcp = createLanternMcpServer({
    apiBase: `http://127.0.0.1:${address.port}`,
    version: 'test',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(clientTransport), mcp.connect(serverTransport)]);
    const tools = await client.listTools();
    for (const name of [
      'lantern_asset_version_publish',
      'lantern_asset_version_list',
      'lantern_asset_version_get',
      'lantern_asset_version_diff',
      'lantern_asset_version_preview',
      'lantern_asset_version_apply',
      'lantern_asset_version_file',
      'lantern_asset_version_installations',
    ]) {
      assert.ok(
        tools.tools.some((tool) => tool.name === name),
        `缺少 ${name}`,
      );
    }
    const published = await client.callTool({
      name: 'lantern_asset_version_publish',
      arguments: {
        assetType: 'template',
        assetId: 'shared',
        note: 'MCP 发布',
        idempotencyKey: 'asset-mcp-publish-1',
      },
    });
    assert.equal((published.structuredContent as any)?.version?.id, versionId);
    const previewed = await client.callTool({
      name: 'lantern_asset_version_preview',
      arguments: {
        versionId,
        targetSpaceId: 'space-b',
        operation: 'install',
      },
    });
    assert.equal((previewed.structuredContent as any)?.preview?.revision, 'preview-revision-1');
    const installed = await client.callTool({
      name: 'lantern_asset_version_apply',
      arguments: {
        operation: 'install',
        previewId: 'avp_demo',
        expectedRevision: 'preview-revision-1',
        targetSpaceId: 'space-b',
        confirm: true,
        idempotencyKey: 'asset-mcp-install-1',
      },
    });
    assert.equal((installed.structuredContent as any)?.installation?.id, 'avi_demo');
    const applyCall = calls.find((call) => call.path === '/__tb_asset_versions/install');
    assert.equal(applyCall?.body?.confirm, true);
    assert.equal(applyCall?.body?.expectedRevision, 'preview-revision-1');
    assert.equal(applyCall?.body?.idempotencyKey, 'asset-mcp-install-1');
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
