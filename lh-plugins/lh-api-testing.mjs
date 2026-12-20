import { apiRunnerContractSummary } from '../builtin/api-runner/contracts.mjs';
import { importOpenApiScenario } from '../builtin/api-runner/openapi.mjs';
import { getDataRoot } from '../builtin/session/space-context.mjs';
import { isPluginOnInSpace } from './plugin-prompts.mjs';
import {
  cancelApiRun,
  getApiRun,
  listApiRuns,
  previewApiRun,
  submitApiRun,
} from './api-testing/service.mjs';

export const API_RUN_API = '/__tb_api_runner';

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
      code: 'API_RUN_BODY_INVALID',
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
    throw Object.assign(new Error('运行编号编码不合法'), { statusCode: 400 });
  }
}

export function lhApiTestingPlugin() {
  return {
    name: 'lh-api-testing',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        if (parsed.pathname !== API_RUN_API && !parsed.pathname.startsWith(`${API_RUN_API}/`)) {
          return next();
        }
        const tail = parsed.pathname.slice(API_RUN_API.length) || '/';
        const method = req.method || 'GET';
        try {
          const root = getDataRoot();
          const enabled = isPluginOnInSpace('apiTesting', root);
          if (method === 'GET' && tail === '/health') {
            return sendJson(res, 200, { ok: true, enabled });
          }
          if (method === 'GET' && tail === '/contract') {
            return sendJson(res, 200, { ok: true, contract: apiRunnerContractSummary() });
          }
          if (!enabled) {
            return sendJson(res, 403, {
              ok: false,
              code: 'API_TESTING_DISABLED',
              error: '请先在插件仓库开启「接口测试执行」',
            });
          }
          if (!sameOrigin(req) && method !== 'GET') {
            return sendJson(res, 403, {
              ok: false,
              code: 'API_RUN_ORIGIN_FORBIDDEN',
              error: 'API 运行请求必须来自当前 Lantern 页面或本地客户端',
            });
          }
          if (method === 'POST' && tail === '/preview') {
            return sendJson(res, 200, {
              ok: true,
              scenario: previewApiRun(await readJsonBody(req)),
            });
          }
          if (method === 'POST' && tail === '/openapi/import') {
            const body = await readJsonBody(req);
            return sendJson(res, 200, {
              ok: true,
              format: 'openapi',
              ...importOpenApiScenario(body.document ?? body.text ?? body, {
                baseURL: body.baseURL || '',
                name: body.name || '',
              }),
            });
          }
          if (method === 'POST' && tail === '/runs') {
            const result = submitApiRun(root, await readJsonBody(req));
            return sendJson(res, result.duplicate ? 200 : 201, { ok: true, ...result });
          }
          if (method === 'GET' && tail === '/runs') {
            const limit = Number(parsed.searchParams.get('limit'));
            const status = parsed.searchParams.get('status') || '';
            return sendJson(res, 200, {
              ok: true,
              runs: listApiRuns(root, {
                limit: Number.isFinite(limit) ? limit : 100,
                status,
              }),
            });
          }
          if (method === 'GET' && /^\/runs\/[^/]+$/.test(tail)) {
            const id = decodePart(tail.slice('/runs/'.length));
            return sendJson(res, 200, { ok: true, run: getApiRun(root, id) });
          }
          if (method === 'POST' && /^\/runs\/[^/]+\/cancel$/.test(tail)) {
            const id = decodePart(tail.split('/')[2] || '');
            return sendJson(res, 200, { ok: true, run: cancelApiRun(root, id) });
          }
          return sendJson(res, 404, {
            ok: false,
            code: 'API_RUN_ROUTE_NOT_FOUND',
            error: 'API 运行路由不存在',
          });
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 400, {
            ok: false,
            code: String(error?.code || 'API_RUN_REQUEST_FAILED'),
            error: String(error?.message || error).slice(0, 1000),
            ...(error?.credentialGate ? { credentialGate: error.credentialGate } : {}),
          });
        }
      });
    },
  };
}
