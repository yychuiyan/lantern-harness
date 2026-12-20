import { perfRunnerContractSummary } from '../builtin/perf-runner/contracts.mjs';
import { importPerfProject } from '../builtin/perf-runner/importers.mjs';
import { getDataRoot } from '../builtin/session/space-context.mjs';
import { isPluginOnInSpace } from './plugin-prompts.mjs';
import {
  cancelPerfRun,
  getPerfRun,
  listPerfRuns,
  previewPerfScenario,
  submitPerfRun,
} from './performance-testing/service.mjs';

export const PERF_RUN_API = '/__tb_perf_runner';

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
      code: 'PERF_RUN_BODY_INVALID',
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

export function lhPerfTestingPlugin() {
  return {
    name: 'lh-perf-testing',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        if (parsed.pathname !== PERF_RUN_API && !parsed.pathname.startsWith(`${PERF_RUN_API}/`)) {
          return next();
        }
        const tail = parsed.pathname.slice(PERF_RUN_API.length) || '/';
        const method = req.method || 'GET';
        try {
          const root = getDataRoot();
          const enabled = isPluginOnInSpace('perfTesting', root);
          if (method === 'GET' && tail === '/health') {
            return sendJson(res, 200, { ok: true, enabled });
          }
          if (method === 'GET' && tail === '/contract') {
            return sendJson(res, 200, { ok: true, contract: perfRunnerContractSummary() });
          }
          if (!enabled) {
            return sendJson(res, 403, {
              ok: false,
              code: 'PERF_TESTING_DISABLED',
              error: '请先在插件仓库开启「性能测试执行」',
            });
          }
          if (!sameOrigin(req) && method !== 'GET') {
            return sendJson(res, 403, {
              ok: false,
              code: 'PERF_RUN_ORIGIN_FORBIDDEN',
              error: '性能运行请求必须来自当前 Lantern 页面或本地客户端',
            });
          }
          if (method === 'POST' && tail === '/preview') {
            return sendJson(res, 200, {
              ok: true,
              scenario: previewPerfScenario(await readJsonBody(req)),
            });
          }
          if (method === 'POST' && tail === '/import') {
            return sendJson(res, 200, {
              ok: true,
              ...importPerfProject(await readJsonBody(req)),
            });
          }
          if (method === 'POST' && tail === '/runs') {
            const result = submitPerfRun(root, await readJsonBody(req));
            return sendJson(res, result.duplicate ? 200 : 201, { ok: true, ...result });
          }
          if (method === 'GET' && tail === '/runs') {
            const limit = Number(parsed.searchParams.get('limit'));
            const status = parsed.searchParams.get('status') || '';
            return sendJson(res, 200, {
              ok: true,
              runs: listPerfRuns(root, {
                limit: Number.isFinite(limit) ? limit : 100,
                status,
              }),
            });
          }
          if (method === 'GET' && /^\/runs\/[^/]+$/.test(tail)) {
            const id = decodePart(tail.slice('/runs/'.length));
            return sendJson(res, 200, { ok: true, run: getPerfRun(root, id) });
          }
          if (method === 'POST' && /^\/runs\/[^/]+\/cancel$/.test(tail)) {
            const id = decodePart(tail.split('/')[2] || '');
            return sendJson(res, 200, { ok: true, run: cancelPerfRun(root, id) });
          }
          return sendJson(res, 404, {
            ok: false,
            code: 'PERF_RUN_ROUTE_NOT_FOUND',
            error: '性能运行路由不存在',
          });
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 400, {
            ok: false,
            code: String(error?.code || 'PERF_RUN_REQUEST_FAILED'),
            error: String(error?.message || error).slice(0, 1000),
            ...(error?.credentialGate ? { credentialGate: error.credentialGate } : {}),
          });
        }
      });
    },
  };
}
