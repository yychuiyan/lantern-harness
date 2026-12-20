import { Readable } from 'node:stream';

import { modelSecretManagerSummary } from '../builtin/model/secret-store.mjs';
import { getDataRoot } from '../builtin/session/space-context.mjs';
import { guardCredentialExecution } from './credential-governance/service.mjs';
import { resolveModelForSpace, resolveModelProviderForSpace } from './lh-config.mjs';
import {
  normalizeModelProviderType,
  ollamaOpenAIBaseURL,
  OLLAMA_PROVIDER_TYPE,
} from '../builtin/model/ollama.mjs';

export const MODEL_GATEWAY_API = '/__tb_model_gateway';
const MAX_BODY_BYTES = 16 * 1024 * 1024;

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
        reject(
          Object.assign(new Error('模型请求超过 16MB'), {
            statusCode: 413,
            code: 'MODEL_GATEWAY_BODY_TOO_LARGE',
          }),
        );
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
      throw new Error('请求体必须是对象');
    }
    return value;
  } catch (error) {
    throw Object.assign(new Error(error instanceof Error ? error.message : '请求体不合法'), {
      statusCode: 400,
      code: 'MODEL_GATEWAY_BODY_INVALID',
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

export function lhModelGatewayPlugin() {
  return {
    name: 'lh-model-gateway',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        if (
          parsed.pathname !== MODEL_GATEWAY_API &&
          !parsed.pathname.startsWith(`${MODEL_GATEWAY_API}/`)
        ) {
          return next();
        }
        const tail = parsed.pathname.slice(MODEL_GATEWAY_API.length) || '/';
        const method = req.method || 'GET';
        try {
          if (method === 'GET' && tail === '/health') {
            return sendJson(res, 200, {
              ok: true,
              mode: 'personal-local-proxy',
              secretsReturned: false,
            });
          }
          if (method === 'GET' && tail === '/contract') {
            return sendJson(res, 200, {
              ok: true,
              contract: {
                version: 1,
                mode: 'personal-local-proxy',
                endpoint: `${MODEL_GATEWAY_API}/chat/completions`,
                browserKeysRequired: false,
                serverManagedCredentials: true,
                credentialGovernanceExecutor: 'model',
                secrets: modelSecretManagerSummary(),
                remoteGateway: false,
              },
            });
          }
          if (method === 'GET' && tail === '/models') {
            const root = getDataRoot();
            guardCredentialExecution(root, {
              executor: 'model',
              environment: parsed.searchParams.get('credentialEnvironment') || 'local',
              consumeConfirmationGrant: false,
            });
            const model = resolveModelForSpace(root);
            if (!model.baseURL) {
              return sendJson(res, 400, {
                ok: false,
                code: 'MODEL_GATEWAY_NOT_CONFIGURED',
                error: '请先在设置中配置模型提供商',
              });
            }
            let upstream;
            try {
              upstream = await fetch(`${model.baseURL.replace(/\/+$/, '')}/models`, {
                headers: model.apiKey ? { Authorization: `Bearer ${model.apiKey}` } : {},
                signal: AbortSignal.timeout(10_000),
              });
            } catch {
              return sendJson(res, 502, {
                ok: false,
                code: 'MODEL_GATEWAY_UPSTREAM_FAILED',
                error: '本机模型网关无法读取模型列表',
              });
            }
            const text = await upstream.text();
            res.statusCode = upstream.status;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store');
            res.end(text.slice(0, 2 * 1024 * 1024));
            return;
          }
          if (method === 'POST' && tail === '/models/discover') {
            if (!sameOrigin(req)) {
              return sendJson(res, 403, {
                ok: false,
                code: 'MODEL_GATEWAY_ORIGIN_FORBIDDEN',
                error: '模型发现只接受当前 Lantern 页面或本机客户端请求',
              });
            }
            const root = getDataRoot();
            const body = await readJsonBody(req);
            guardCredentialExecution(root, {
              executor: 'model',
              environment: body.credentialEnvironment ?? 'local',
              consumeConfirmationGrant: false,
            });
            const providerId = String(body.providerId || '').trim();
            const stored = providerId ? resolveModelProviderForSpace(root, providerId) : null;
            const providerType = normalizeModelProviderType(
              body.providerType || stored?.providerType,
            );
            const rawBase = String(body.baseURL || stored?.baseURL || '').trim();
            let baseURL = rawBase;
            if (!rawBase) {
              return sendJson(res, 400, {
                ok: false,
                code: 'MODEL_DISCOVERY_ADDRESS_REQUIRED',
                error: '请先填写模型服务地址',
              });
            }
            let parsed;
            try {
              parsed = new URL(rawBase);
            } catch {
              return sendJson(res, 400, {
                ok: false,
                code: 'MODEL_DISCOVERY_ADDRESS_INVALID',
                error: '模型服务地址不是合法 URL',
              });
            }
            if (
              !['http:', 'https:'].includes(parsed.protocol) ||
              parsed.username ||
              parsed.password
            ) {
              return sendJson(res, 400, {
                ok: false,
                code: 'MODEL_DISCOVERY_ADDRESS_INVALID',
                error: '模型服务地址只支持不含账号密码的 HTTP / HTTPS',
              });
            }
            if (providerType === OLLAMA_PROVIDER_TYPE) {
              baseURL = ollamaOpenAIBaseURL(rawBase);
            }
            const typedKey = String(body.apiKey || '').trim();
            const apiKey =
              providerType === OLLAMA_PROVIDER_TYPE ? '' : typedKey || stored?.apiKey || '';
            let upstream;
            try {
              upstream = await fetch(`${baseURL.replace(/\/+$/, '')}/models`, {
                headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
                signal: AbortSignal.timeout(10_000),
              });
            } catch {
              return sendJson(res, 502, {
                ok: false,
                code: 'MODEL_DISCOVERY_UPSTREAM_FAILED',
                error: '本机模型网关无法读取模型列表',
              });
            }
            const text = await upstream.text();
            res.statusCode = upstream.status;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store');
            res.end(text.slice(0, 2 * 1024 * 1024));
            return;
          }
          if (method === 'POST' && tail === '/chat/completions') {
            if (!sameOrigin(req)) {
              return sendJson(res, 403, {
                ok: false,
                code: 'MODEL_GATEWAY_ORIGIN_FORBIDDEN',
                error: '模型网关只接受当前 Lantern 页面或本机客户端请求',
              });
            }
            const root = getDataRoot();
            const body = await readJsonBody(req);
            guardCredentialExecution(root, {
              executor: 'model',
              environment: body.credentialEnvironment ?? 'local',
              confirmCredentialUse: body.confirmCredentialUse === true,
            });
            const model = resolveModelForSpace(root);
            if (!model.baseURL || !model.model) {
              return sendJson(res, 400, {
                ok: false,
                code: 'MODEL_GATEWAY_NOT_CONFIGURED',
                error: '请先在设置中配置模型提供商',
              });
            }
            const payload = { ...body };
            delete payload.credentialEnvironment;
            delete payload.confirmCredentialUse;
            payload.model = model.model;
            const controller = new AbortController();
            const abort = () => controller.abort();
            req.once('aborted', abort);
            res.once('close', abort);
            let upstream;
            try {
              upstream = await fetch(`${model.baseURL.replace(/\/+$/, '')}/chat/completions`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...(model.apiKey ? { Authorization: `Bearer ${model.apiKey}` } : {}),
                },
                body: JSON.stringify(payload),
                signal: controller.signal,
              });
            } catch (error) {
              return sendJson(res, 502, {
                ok: false,
                code: 'MODEL_GATEWAY_UPSTREAM_FAILED',
                error:
                  error instanceof Error && error.name === 'AbortError'
                    ? '模型请求已取消'
                    : '本机模型网关无法连接模型提供商',
              });
            }
            res.statusCode = upstream.status;
            res.setHeader(
              'Content-Type',
              upstream.headers.get('content-type') || 'application/json; charset=utf-8',
            );
            res.setHeader('Cache-Control', 'no-store');
            if (!upstream.body) {
              res.end();
              return;
            }
            Readable.fromWeb(upstream.body)
              .on('error', () => {
                if (!res.writableEnded) res.end();
              })
              .pipe(res);
            return;
          }
          return sendJson(res, 404, {
            ok: false,
            code: 'MODEL_GATEWAY_ROUTE_NOT_FOUND',
            error: '模型网关路由不存在',
          });
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 400, {
            ok: false,
            code: String(error?.code || 'MODEL_GATEWAY_REQUEST_FAILED'),
            error: String(error?.message || error).slice(0, 1000),
            ...(error?.credentialGate ? { credentialGate: error.credentialGate } : {}),
          });
        }
      });
    },
  };
}
