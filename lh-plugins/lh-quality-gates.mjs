import { qualityGatesContractSummary } from '../builtin/quality-gates/contracts.mjs';
import { getDataRoot } from '../builtin/session/space-context.mjs';
import { isPluginOnInSpace } from './plugin-prompts.mjs';
import {
  createQualityPlan,
  evaluateAndArchiveQualityPlan,
  getQualityPlan,
  listQualityPlansView,
  previewQualityPlan,
  qualityGateTrend,
  signOffQualityPlan,
  updateManualQualityItem,
  updateQualityPlan,
} from './quality-gates/service.mjs';

export const QUALITY_GATES_API = '/__tb_quality_gates';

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
      code: 'QUALITY_GATES_BODY_INVALID',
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
    throw Object.assign(new Error('质量计划编号编码不合法'), { statusCode: 400 });
  }
}

export function lhQualityGatesPlugin() {
  return {
    name: 'lh-quality-gates',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        if (
          parsed.pathname !== QUALITY_GATES_API &&
          !parsed.pathname.startsWith(`${QUALITY_GATES_API}/`)
        ) {
          return next();
        }
        const tail = parsed.pathname.slice(QUALITY_GATES_API.length) || '/';
        const method = req.method || 'GET';
        try {
          const root = getDataRoot();
          const enabled = isPluginOnInSpace('qualityGates', root);
          if (method === 'GET' && tail === '/health') {
            return sendJson(res, 200, { ok: true, enabled });
          }
          if (method === 'GET' && tail === '/contract') {
            return sendJson(res, 200, { ok: true, contract: qualityGatesContractSummary() });
          }
          if (!enabled) {
            return sendJson(res, 403, {
              ok: false,
              code: 'QUALITY_GATES_DISABLED',
              error: '请先在插件仓库开启「质量门禁」',
            });
          }
          if (!sameOrigin(req) && method !== 'GET') {
            return sendJson(res, 403, {
              ok: false,
              code: 'QUALITY_GATES_ORIGIN_FORBIDDEN',
              error: '质量门禁写入必须来自当前 Lantern 页面或本地客户端',
            });
          }
          if (method === 'POST' && tail === '/preview') {
            return sendJson(res, 200, {
              ok: true,
              plan: previewQualityPlan(await readJsonBody(req)),
            });
          }
          if (method === 'POST' && tail === '/plans') {
            const result = createQualityPlan(root, await readJsonBody(req));
            return sendJson(res, result.duplicate ? 200 : 201, { ok: true, ...result });
          }
          if (method === 'GET' && tail === '/plans') {
            const project = parsed.searchParams.get('project') || '';
            const limit = Number(parsed.searchParams.get('limit'));
            return sendJson(res, 200, {
              ok: true,
              plans: listQualityPlansView(root, {
                project,
                limit: Number.isFinite(limit) ? limit : 100,
              }),
            });
          }
          if (method === 'GET' && /^\/plans\/[^/]+$/.test(tail)) {
            const id = decodePart(tail.slice('/plans/'.length));
            return sendJson(res, 200, { ok: true, ...getQualityPlan(root, id) });
          }
          if (method === 'PUT' && /^\/plans\/[^/]+$/.test(tail)) {
            const id = decodePart(tail.slice('/plans/'.length));
            return sendJson(res, 200, {
              ok: true,
              ...updateQualityPlan(root, id, await readJsonBody(req)),
            });
          }
          if (method === 'POST' && /^\/plans\/[^/]+\/manual-check$/.test(tail)) {
            const id = decodePart(tail.split('/')[2] || '');
            const body = await readJsonBody(req);
            return sendJson(res, 200, {
              ok: true,
              ...updateManualQualityItem(root, id, body.itemId, body),
            });
          }
          if (method === 'POST' && /^\/plans\/[^/]+\/evaluate$/.test(tail)) {
            const id = decodePart(tail.split('/')[2] || '');
            return sendJson(res, 200, {
              ok: true,
              ...evaluateAndArchiveQualityPlan(root, id),
            });
          }
          if (method === 'POST' && /^\/plans\/[^/]+\/signoff$/.test(tail)) {
            const id = decodePart(tail.split('/')[2] || '');
            return sendJson(res, 200, {
              ok: true,
              ...signOffQualityPlan(root, id, await readJsonBody(req)),
            });
          }
          if (method === 'GET' && tail === '/trends') {
            const project = parsed.searchParams.get('project') || '';
            const limit = Number(parsed.searchParams.get('limit'));
            return sendJson(res, 200, {
              ok: true,
              ...qualityGateTrend(root, {
                project,
                limit: Number.isFinite(limit) ? limit : 100,
              }),
            });
          }
          return sendJson(res, 404, {
            ok: false,
            code: 'QUALITY_GATES_ROUTE_NOT_FOUND',
            error: '质量门禁路由不存在',
          });
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 400, {
            ok: false,
            code: String(error?.code || 'QUALITY_GATES_REQUEST_FAILED'),
            error: String(error?.message || error).slice(0, 1000),
          });
        }
      });
    },
  };
}
