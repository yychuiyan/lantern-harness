import { credentialGovernanceContractSummary } from '../builtin/credential-governance/contracts.mjs';
import { getDataRoot } from '../builtin/session/space-context.mjs';
import { isPluginOnInSpace } from './plugin-prompts.mjs';
import {
  deleteCredential,
  deleteExecutorPolicy,
  getCredential,
  listCredentialAudit,
  listCredentials,
  listExecutorPolicies,
  preflightCredentialUse,
  previewCredential,
  registerCredential,
  rotateCredential,
  updateCredential,
  upsertExecutorPolicy,
} from './credential-governance/service.mjs';

export const CREDENTIAL_GOVERNANCE_API = '/__tb_credential_governance';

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
      code: 'CREDENTIAL_GOVERNANCE_BODY_INVALID',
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
    throw Object.assign(new Error('凭据编号编码不合法'), { statusCode: 400 });
  }
}

export function lhCredentialGovernancePlugin() {
  return {
    name: 'lh-credential-governance',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        if (
          parsed.pathname !== CREDENTIAL_GOVERNANCE_API &&
          !parsed.pathname.startsWith(`${CREDENTIAL_GOVERNANCE_API}/`)
        ) {
          return next();
        }
        const tail = parsed.pathname.slice(CREDENTIAL_GOVERNANCE_API.length) || '/';
        const method = req.method || 'GET';
        try {
          const root = getDataRoot();
          const enabled = isPluginOnInSpace('credentialGovernance', root);
          if (method === 'GET' && tail === '/health') {
            return sendJson(res, 200, { ok: true, enabled });
          }
          if (method === 'GET' && tail === '/contract') {
            return sendJson(res, 200, {
              ok: true,
              contract: credentialGovernanceContractSummary(),
            });
          }
          if (!enabled) {
            return sendJson(res, 403, {
              ok: false,
              code: 'CREDENTIAL_GOVERNANCE_DISABLED',
              error: '请先在插件仓库开启「凭据治理」',
            });
          }
          if (!sameOrigin(req) && method !== 'GET') {
            return sendJson(res, 403, {
              ok: false,
              code: 'CREDENTIAL_GOVERNANCE_ORIGIN_FORBIDDEN',
              error: '凭据治理写入必须来自当前 Lantern 页面或本地客户端',
            });
          }
          if (method === 'POST' && tail === '/preview') {
            return sendJson(res, 200, {
              ok: true,
              credential: previewCredential(root, await readJsonBody(req)),
            });
          }
          if (method === 'POST' && tail === '/credentials') {
            const result = registerCredential(root, await readJsonBody(req));
            return sendJson(res, result.duplicate ? 200 : 201, { ok: true, ...result });
          }
          if (method === 'GET' && tail === '/credentials') {
            return sendJson(res, 200, {
              ok: true,
              ...listCredentials(root, {
                query: parsed.searchParams.get('query') || '',
                useCase: parsed.searchParams.get('useCase') || '',
                environment: parsed.searchParams.get('environment') || '',
                status: parsed.searchParams.get('status') || '',
                limit: Number(parsed.searchParams.get('limit')),
              }),
            });
          }
          if (method === 'GET' && /^\/credentials\/[^/]+$/.test(tail)) {
            const id = decodePart(tail.slice('/credentials/'.length));
            return sendJson(res, 200, { ok: true, ...getCredential(root, id) });
          }
          if (method === 'PUT' && /^\/credentials\/[^/]+$/.test(tail)) {
            const id = decodePart(tail.slice('/credentials/'.length));
            return sendJson(res, 200, {
              ok: true,
              ...updateCredential(root, id, await readJsonBody(req)),
            });
          }
          if (method === 'POST' && /^\/credentials\/[^/]+\/rotate$/.test(tail)) {
            const id = decodePart(tail.split('/')[2] || '');
            return sendJson(res, 200, {
              ok: true,
              ...rotateCredential(root, id, await readJsonBody(req)),
            });
          }
          if (method === 'DELETE' && /^\/credentials\/[^/]+$/.test(tail)) {
            const id = decodePart(tail.slice('/credentials/'.length));
            return sendJson(res, 200, {
              ok: true,
              ...deleteCredential(root, id, await readJsonBody(req)),
            });
          }
          if (method === 'GET' && tail === '/policies') {
            return sendJson(res, 200, { ok: true, ...listExecutorPolicies(root) });
          }
          if (method === 'POST' && tail === '/policies') {
            return sendJson(res, 200, {
              ok: true,
              ...upsertExecutorPolicy(root, await readJsonBody(req)),
            });
          }
          if (method === 'DELETE' && /^\/policies\/[^/]+$/.test(tail)) {
            const executor = decodePart(tail.slice('/policies/'.length));
            return sendJson(res, 200, {
              ok: true,
              ...deleteExecutorPolicy(root, executor, await readJsonBody(req)),
            });
          }
          if (method === 'POST' && tail === '/preflight') {
            return sendJson(res, 200, {
              ok: true,
              ...preflightCredentialUse(root, await readJsonBody(req)),
            });
          }
          if (method === 'GET' && tail === '/audit') {
            return sendJson(res, 200, {
              ok: true,
              ...listCredentialAudit(root, {
                limit: Number(parsed.searchParams.get('limit')),
              }),
            });
          }
          return sendJson(res, 404, {
            ok: false,
            code: 'CREDENTIAL_GOVERNANCE_ROUTE_NOT_FOUND',
            error: '凭据治理路由不存在',
          });
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 400, {
            ok: false,
            code: String(error?.code || 'CREDENTIAL_GOVERNANCE_REQUEST_FAILED'),
            error: String(error?.message || error).slice(0, 1000),
          });
        }
      });
    },
  };
}
