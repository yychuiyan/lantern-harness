import path from 'node:path';

import { listSpaces } from '../cli/spaces.mjs';
import { assetGovernanceContractSummary } from '../builtin/asset-governance/contracts.mjs';
import { getBaseRoot, getDataRoot } from '../builtin/session/space-context.mjs';
import { isPluginOnInSpace } from './plugin-prompts.mjs';
import {
  applyAssetInstall,
  diffAssetVersions,
  getAssetVersion,
  inspectAssetDrift,
  listAssetInstallations,
  listAssetSyncPolicies,
  listAssetVersions,
  previewAssetRetention,
  previewAssetInstall,
  pruneAssetVersions,
  publishAssetVersion,
  readAssetVersionFile,
  runAssetSyncPolicy,
  runDueAssetSyncPolicies,
  saveAssetSyncPolicy,
} from './asset-governance/service.mjs';

export const ASSET_VERSIONS_API = '/__tb_asset_versions';
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求内容超过 2MB'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = (await readBody(req)).trim();
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('JSON 请求体必须是对象');
    }
    return value;
  } catch (error) {
    throw Object.assign(new Error(error instanceof Error ? error.message : 'JSON 请求体不合法'), {
      statusCode: 400,
      code: 'ASSET_VERSION_BODY_INVALID',
    });
  }
}

function sameOrigin(req) {
  if (!req.headers.origin) return true;
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function decodePart(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw Object.assign(new Error('资产版本编号编码不合法'), {
      statusCode: 400,
      code: 'ASSET_VERSION_ID_INVALID',
    });
  }
}

function spacesFor(root) {
  const listed = listSpaces(getBaseRoot());
  const current = path.resolve(root);
  const spaces = listed.spaces
    .filter((space) => space.exists)
    .map((space) => ({
      id: space.id,
      name: space.name,
      isCurrent: path.resolve(space.path) === current,
      isPublic: space.isPublic === true,
    }));
  if (!spaces.some((space) => space.isCurrent)) {
    spaces.unshift({
      id: 'current',
      name: path.basename(root) || '当前空间',
      isCurrent: true,
      isPublic: false,
    });
  }
  return spaces;
}

function resolveSpaceRecord(root, id, fallbackCurrent = true) {
  const spaces = listSpaces(getBaseRoot()).spaces.filter((space) => space.exists);
  const wanted = String(id || '').trim();
  if (!wanted && fallbackCurrent) {
    return (
      spaces.find((space) => path.resolve(space.path) === path.resolve(root)) || {
        id: 'current',
        name: path.basename(root) || '当前空间',
        path: path.resolve(root),
      }
    );
  }
  const found = spaces.find((space) => space.id === wanted || space.name === wanted);
  if (!found) {
    throw Object.assign(new Error('目标数据空间不存在'), {
      statusCode: 404,
      code: 'ASSET_VERSION_SPACE_NOT_FOUND',
    });
  }
  return found;
}

function publicSpace(space) {
  return { id: space.id, name: space.name };
}

export function lhAssetVersionsPlugin() {
  return {
    name: 'lh-asset-versions',
    configureServer(server) {
      const refreshPolicies = () => {
        try {
          const root = getDataRoot();
          runDueAssetSyncPolicies({
            targetRoot: root,
            targetSpace: { id: 'current', name: path.basename(root) || '当前空间' },
          });
        } catch {
          // 单个空间策略失败不会阻断本地服务；结果在下一次运行或手工同步时重新记录。
        }
      };
      const timer = setInterval(refreshPolicies, 60_000);
      timer.unref?.();
      server.httpServer?.once('close', () => clearInterval(timer));
      server.middlewares.use(async (req, res, next) => {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        if (
          parsed.pathname !== ASSET_VERSIONS_API &&
          !parsed.pathname.startsWith(`${ASSET_VERSIONS_API}/`)
        ) {
          return next();
        }
        const tail = parsed.pathname.slice(ASSET_VERSIONS_API.length) || '/';
        const method = req.method || 'GET';
        try {
          const root = getDataRoot();
          const enabled = isPluginOnInSpace('assetVersions', root);
          if (method === 'GET' && tail === '/health') {
            return sendJson(res, 200, { ok: true, enabled });
          }
          if (method === 'GET' && tail === '/contract') {
            return sendJson(res, 200, {
              ok: true,
              contract: assetGovernanceContractSummary(),
            });
          }
          if (!enabled) {
            return sendJson(res, 403, {
              ok: false,
              code: 'ASSET_VERSIONS_DISABLED',
              error: '请先在插件仓库开启「跨空间版本治理」',
            });
          }
          if (!sameOrigin(req) && method !== 'GET') {
            return sendJson(res, 403, {
              ok: false,
              code: 'ASSET_VERSIONS_ORIGIN_FORBIDDEN',
              error: '版本写入必须来自当前 Lantern 页面或本机客户端',
            });
          }
          if (method === 'GET' && tail === '/spaces') {
            return sendJson(res, 200, { ok: true, spaces: spacesFor(root) });
          }
          if (method === 'POST' && tail === '/publish') {
            const body = await readJsonBody(req);
            const source = resolveSpaceRecord(root, body.sourceSpaceId, true);
            const result = publishAssetVersion({
              ...body,
              sourceRoot: source.path,
              sourceSpace: publicSpace(source),
            });
            return sendJson(res, result.duplicate ? 200 : 201, { ok: true, ...result });
          }
          if (method === 'GET' && tail === '/versions') {
            return sendJson(res, 200, {
              ok: true,
              ...listAssetVersions({
                query: parsed.searchParams.get('query') || '',
                assetType: parsed.searchParams.get('assetType') || '',
                sourceSpaceId: parsed.searchParams.get('sourceSpaceId') || '',
                limit: Number(parsed.searchParams.get('limit')),
              }),
            });
          }
          if (method === 'POST' && /^\/versions\/[^/]+\/diff$/.test(tail)) {
            const id = decodePart(tail.split('/')[2] || '');
            const body = await readJsonBody(req);
            return sendJson(res, 200, {
              ok: true,
              ...diffAssetVersions(id, body.baseVersionId),
            });
          }
          if (method === 'GET' && /^\/versions\/[^/]+\/files$/.test(tail)) {
            const id = decodePart(tail.split('/')[2] || '');
            const filePath = parsed.searchParams.get('path') || '';
            return sendJson(res, 200, {
              ok: true,
              file: readAssetVersionFile(id, filePath),
            });
          }
          if (method === 'GET' && /^\/versions\/[^/]+$/.test(tail)) {
            const id = decodePart(tail.slice('/versions/'.length));
            return sendJson(res, 200, { ok: true, ...getAssetVersion(id) });
          }
          if (method === 'POST' && (tail === '/preview' || tail === '/rollback/preview')) {
            const body = await readJsonBody(req);
            const target = resolveSpaceRecord(root, body.targetSpaceId, true);
            const result = previewAssetInstall({
              ...body,
              targetRoot: target.path,
              targetSpace: publicSpace(target),
              operation:
                tail === '/rollback/preview' || body.operation === 'rollback'
                  ? 'rollback'
                  : 'install',
            });
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (method === 'POST' && (tail === '/install' || tail === '/rollback')) {
            const body = await readJsonBody(req);
            const target = resolveSpaceRecord(root, body.targetSpaceId, true);
            const result = applyAssetInstall({
              ...body,
              targetRoot: target.path,
            });
            return sendJson(res, result.duplicate ? 200 : 201, { ok: true, ...result });
          }
          if (method === 'GET' && tail === '/installations') {
            const target = resolveSpaceRecord(root, parsed.searchParams.get('spaceId'), true);
            return sendJson(res, 200, {
              ok: true,
              ...listAssetInstallations(target.path, {
                limit: Number(parsed.searchParams.get('limit')),
              }),
            });
          }
          if (method === 'GET' && tail === '/policies') {
            const target = resolveSpaceRecord(root, parsed.searchParams.get('spaceId'), true);
            return sendJson(res, 200, {
              ok: true,
              ...listAssetSyncPolicies(target.path),
            });
          }
          if (method === 'POST' && tail === '/policies') {
            const body = await readJsonBody(req);
            const target = resolveSpaceRecord(root, body.targetSpaceId, true);
            return sendJson(res, 201, {
              ok: true,
              ...saveAssetSyncPolicy({
                ...body,
                targetRoot: target.path,
                targetSpace: publicSpace(target),
              }),
            });
          }
          if (method === 'POST' && tail === '/policies/run') {
            const body = await readJsonBody(req);
            const target = resolveSpaceRecord(root, body.targetSpaceId, true);
            return sendJson(res, 200, {
              ok: true,
              ...runAssetSyncPolicy({
                ...body,
                targetRoot: target.path,
                targetSpace: publicSpace(target),
              }),
            });
          }
          if (method === 'POST' && tail === '/policies/run-due') {
            const body = await readJsonBody(req);
            const target = resolveSpaceRecord(root, body.targetSpaceId, true);
            return sendJson(res, 200, {
              ok: true,
              ...runDueAssetSyncPolicies({
                ...body,
                targetRoot: target.path,
                targetSpace: publicSpace(target),
                force: body.force === true,
              }),
            });
          }
          if (method === 'GET' && tail === '/drift') {
            const target = resolveSpaceRecord(root, parsed.searchParams.get('spaceId'), true);
            return sendJson(res, 200, {
              ok: true,
              ...inspectAssetDrift({
                targetRoot: target.path,
                assetType: parsed.searchParams.get('assetType') || '',
                targetAssetId: parsed.searchParams.get('targetAssetId') || '',
              }),
            });
          }
          if (method === 'POST' && tail === '/retention/preview') {
            const body = await readJsonBody(req);
            return sendJson(res, 200, {
              ok: true,
              ...previewAssetRetention({
                ...body,
                targetRoots: listSpaces(getBaseRoot())
                  .spaces.filter((space) => space.exists)
                  .map((space) => space.path),
              }),
            });
          }
          if (method === 'POST' && tail === '/retention/prune') {
            const body = await readJsonBody(req);
            return sendJson(res, 200, {
              ok: true,
              ...pruneAssetVersions({
                ...body,
                targetRoots: listSpaces(getBaseRoot())
                  .spaces.filter((space) => space.exists)
                  .map((space) => space.path),
              }),
            });
          }
          return sendJson(res, 404, {
            ok: false,
            code: 'ASSET_VERSION_ROUTE_NOT_FOUND',
            error: '跨空间版本治理路由不存在',
          });
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 400, {
            ok: false,
            code: String(error?.code || 'ASSET_VERSION_REQUEST_FAILED'),
            error: String(error?.message || error).slice(0, 1000),
          });
        }
      });
    },
  };
}
