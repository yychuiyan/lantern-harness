/**
 * 本地应用配置 + 会话历史：
 * - 默认：包内 `config/app.defaults.json`，落到空间 `.lantern/config/app.defaults.json`（绝不含 apiKey）
 * - 本地：`.lantern/local/app.config.json`（gitignore；不含模型密钥）
 * - 模型：`~/.config/lantern-harness/models.json`（全局，不跟空间走；可含 apiKey）
 * - Key 优先级：`.env` 的 TW_API_KEY > 当前激活提供商 providers[].apiKey > 旧 model.apiKey
 * - 会话：`.lantern/local/sessions.json`
 * - 用例套件：`.lantern/local/case-suites.json`
 * `astro dev` 与 `lantern` CLI 本地服务均可。
 */
import fs from 'node:fs';
import path from 'node:path';
import { appendDeepseekSessionLog } from './session-log-deepseek.mjs';
import {
  appendSessionsJsonl,
  listCheckpoints,
  maybeWriteCheckpoint,
  readLatestCheckpoint,
} from './session-persist.mjs';
import { querySessionIndex, syncSessionQueryIndex } from './session-query-sqlite.mjs';
import { getDataRoot, getPublicSpaceRoot } from '../builtin/session/space-context.mjs';
import { spaceConfigFile, spaceLocalFile } from '../builtin/session/space-layout.mjs';
import {
  autoEnableDetectedPlugins,
  markPluginsDisabled,
  markPluginsEnabled,
} from '../builtin/session/lh-nav-groups.mjs';
import { getGlobalModelsPath } from '../cli/user-config.mjs';
import { ensureContentDirs } from '../cli/data-root.mjs';
import { listStorageDomains } from './storage-domain.mjs';
import {
  discoverOllama,
  normalizeModelProviderType,
  OLLAMA_CONTRACT_VERSION,
  OLLAMA_PROVIDER_TYPE,
  ollamaOpenAIBaseURL,
  redactedBaseURL,
  testOllamaConnection,
} from '../builtin/model/ollama.mjs';
import {
  materializeModelSecrets,
  providerCredentialConfigured,
  resolveProviderApiKey,
} from '../builtin/model/secret-store.mjs';

const PREFIX = '/__tb_config';
const SESS_PREFIX = '/__tb_sessions';
const CASES_PREFIX = '/__tb_case_suites';
const CASE_SESS_PREFIX = '/__tb_case_sessions';

/** 轻量读取数据目录下 `.env`（不依赖 vite，供 CLI 本地服务使用） */
function loadDotEnv(root) {
  const out = {};
  try {
    const fp = path.join(root, '.env');
    if (!fs.existsSync(fp)) return out;
    for (const line of fs.readFileSync(fp, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const i = t.indexOf('=');
      if (i <= 0) continue;
      const key = t.slice(0, i).trim();
      let val = t.slice(i + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      out[key] = val;
    }
  } catch {
    // ignore
  }
  return out;
}

function defaultsPath(root) {
  return spaceConfigFile(root, 'app.defaults.json');
}

function localConfigPath(root) {
  return spaceLocalFile(root, 'app.config.json');
}

function emptyModelBlock() {
  return { activeId: '', reasoningEffort: 'high', providers: [] };
}

function modelHasProviders(model) {
  return Boolean(model && Array.isArray(model.providers) && model.providers.length);
}

function readGlobalModel() {
  const raw = readJson(getGlobalModelsPath(), null);
  if (!raw || typeof raw !== 'object') return null;
  return raw;
}

function writeGlobalModel(model) {
  writeJson(getGlobalModelsPath(), materializeModelSecrets(model));
}

function findLegacySpaceModel(currentRoot) {
  const candidates = [currentRoot];
  try {
    const pub = getPublicSpaceRoot();
    if (pub && path.resolve(pub) !== path.resolve(currentRoot)) candidates.push(pub);
  } catch {
    // ignore
  }
  for (const root of candidates) {
    const local = readJson(localConfigPath(root), null);
    const model = local?.model;
    if (modelHasProviders(model)) return model;
    if (model && (model.apiKey || model.baseURL || model.model)) return model;
  }
  return null;
}

function resolveGlobalModel(currentRoot) {
  const existing = readGlobalModel();
  if (modelHasProviders(existing)) {
    const normalized = { ...emptyModelBlock(), ...materializeModelSecrets(existing) };
    if (JSON.stringify(normalized) !== JSON.stringify(existing)) {
      writeGlobalModel(normalized);
    }
    return normalized;
  }
  const legacy = findLegacySpaceModel(currentRoot);
  if (legacy) {
    const next = { ...emptyModelBlock(), ...legacy };
    writeGlobalModel(next);
    return next;
  }
  return existing ? { ...emptyModelBlock(), ...existing } : emptyModelBlock();
}

function stripModel(config) {
  if (!config || typeof config !== 'object') return config;
  const { model: _m, ...rest } = config;
  return rest;
}

function sessionsPath(root) {
  return spaceLocalFile(root, 'sessions.json');
}

function caseSuitesPath(root) {
  return spaceLocalFile(root, 'case-suites.json');
}

function caseSessionsPath(root) {
  return spaceLocalFile(root, 'case-sessions.json');
}

function readJson(fp, fallback) {
  try {
    if (!fs.existsSync(fp)) return fallback;
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(fp, data) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function deepMerge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      base?.[k] &&
      typeof base[k] === 'object'
    ) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

/** 合并 defaults：本地缺省字段用 defaults 补齐；providers 整表以本地为准（含 apiKey） */
function mergeWithDefaults(defaults, local) {
  const safeDefaults = structuredClone(defaults);
  if (safeDefaults.model && typeof safeDefaults.model === 'object') {
    delete safeDefaults.model.apiKey;
    if (Array.isArray(safeDefaults.model.providers)) {
      safeDefaults.model.providers = safeDefaults.model.providers.map((p) => {
        if (!p || typeof p !== 'object') return p;
        const { apiKey: _k, ...rest } = p;
        return rest;
      });
    }
  }
  const localModel = local?.model && typeof local.model === 'object' ? local.model : null;
  const merged = deepMerge(safeDefaults, local && typeof local === 'object' ? local : {});
  const dPlugins =
    safeDefaults.plugins && typeof safeDefaults.plugins === 'object' ? safeDefaults.plugins : {};
  const lPlugins = merged.plugins && typeof merged.plugins === 'object' ? merged.plugins : {};
  merged.plugins = { ...dPlugins, ...lPlugins };
  for (const [id, enabled] of Object.entries(dPlugins)) {
    if (typeof lPlugins[id] !== 'boolean') merged.plugins[id] = enabled;
  }
  if (!merged.model || typeof merged.model !== 'object')
    merged.model = { providers: [], activeId: '' };
  // providers 数组不要被 deepMerge 搞乱：有本地则整段替换
  if (localModel && Array.isArray(localModel.providers)) {
    merged.model.providers = localModel.providers;
    if (typeof localModel.activeId === 'string') merged.model.activeId = localModel.activeId;
  } else if (!Array.isArray(merged.model.providers)) {
    merged.model.providers = [];
  }
  merged.version = safeDefaults.version ?? 1;
  return merged;
}

function ensureLocalConfig(root) {
  const defaults = readJson(defaultsPath(root), null);
  if (!defaults) {
    throw new Error('缺少空间配置 .lantern/config/app.defaults.json');
  }
  const fp = localConfigPath(root);
  let local = readJson(fp, null);
  if (!local) {
    local = stripModel(structuredClone(defaults));
    writeJson(fp, local);
  } else {
    const merged = stripModel(mergeWithDefaults(defaults, local));
    // 补字段或清掉已迁走的 model
    if (local.model || JSON.stringify(merged) !== JSON.stringify(stripModel(local))) {
      writeJson(fp, merged);
      local = merged;
    }
  }
  return mergeWithDefaults(defaults, local);
}

function readApiKey(root, localConfig) {
  const env = loadDotEnv(root);
  const runtimeEnv = { ...process.env, ...env };
  const fromEnv = String(runtimeEnv.TW_API_KEY ?? '').trim();
  if (fromEnv) return fromEnv;
  const providers = localConfig?.model?.providers;
  const activeId = localConfig?.model?.activeId;
  if (Array.isArray(providers) && providers.length) {
    const active = providers.find((p) => p && p.id === activeId) ?? providers[0];
    const resolved = resolveProviderApiKey(active, runtimeEnv);
    if (resolved) return resolved;
  }
  const legacy = resolveProviderApiKey(localConfig?.model, runtimeEnv);
  if (legacy) return legacy;
  return '';
}

function activeModelProvider(model) {
  const providers = Array.isArray(model?.providers) ? model.providers : [];
  return providers.find((item) => item?.id === model?.activeId) || providers[0] || null;
}

function providerType(provider) {
  return normalizeModelProviderType(provider?.providerType);
}

export function resolveModelForSpace(root) {
  const model = resolveGlobalModel(root);
  const config = { ...ensureLocalConfig(root), model };
  const providers = Array.isArray(model.providers) ? model.providers : [];
  const provider = providers.find((item) => item.id === model.activeId) || providers[0] || model;
  const type = providerType(provider);
  const rawBaseURL = String(provider?.baseURL || '').trim();
  return {
    baseURL:
      type === OLLAMA_PROVIDER_TYPE ? ollamaOpenAIBaseURL(rawBaseURL || undefined) : rawBaseURL,
    model: String(provider?.model || '').trim(),
    apiKey: type === OLLAMA_PROVIDER_TYPE ? '' : readApiKey(root, config),
    reasoningEffort: String(model.reasoningEffort || '').trim(),
    providerType: type,
  };
}

export function resolveModelProviderForSpace(root, providerId = '') {
  const model = resolveGlobalModel(root);
  const config = { ...ensureLocalConfig(root), model };
  const providers = Array.isArray(model.providers) ? model.providers : [];
  const wanted = String(providerId || '').trim();
  const provider =
    (wanted ? providers.find((item) => item?.id === wanted) : null) ||
    providers.find((item) => item?.id === model.activeId) ||
    providers[0] ||
    model;
  const type = providerType(provider);
  const rawBaseURL = String(provider?.baseURL || '').trim();
  const env = { ...process.env, ...loadDotEnv(root) };
  return {
    baseURL:
      type === OLLAMA_PROVIDER_TYPE ? ollamaOpenAIBaseURL(rawBaseURL || undefined) : rawBaseURL,
    model: String(provider?.model || '').trim(),
    apiKey:
      type === OLLAMA_PROVIDER_TYPE
        ? ''
        : String(
            resolveProviderApiKey(provider, env) || (wanted ? '' : readApiKey(root, config)),
          ).trim(),
    providerType: type,
  };
}

function configResponseApiKey(root, config) {
  void root;
  void config;
  return '';
}

function publicModelConfig(root, model) {
  const env = { ...process.env, ...loadDotEnv(root) };
  const providers = (Array.isArray(model?.providers) ? model.providers : []).map((provider) => ({
    id: typeof provider?.id === 'string' ? provider.id : '',
    name: typeof provider?.name === 'string' ? provider.name : '',
    providerType: providerType(provider),
    baseURL: typeof provider?.baseURL === 'string' ? provider.baseURL : '',
    apiKeyRef: typeof provider?.apiKeyRef === 'string' ? provider.apiKeyRef : '',
    credentialConfigured:
      providerType(provider) === OLLAMA_PROVIDER_TYPE ||
      providerCredentialConfigured(provider, env),
    model: typeof provider?.model === 'string' ? provider.model : '',
    availableModels: Array.isArray(provider?.availableModels)
      ? provider.availableModels.filter((item) => typeof item === 'string')
      : [],
    contextWindow:
      Number.isFinite(Number(provider?.contextWindow)) && Number(provider.contextWindow) > 0
        ? Math.trunc(Number(provider.contextWindow))
        : undefined,
    supportsTools: provider?.supportsTools !== false,
    supportsVision: provider?.supportsVision === true,
  }));
  return {
    activeId: typeof model?.activeId === 'string' ? model.activeId : '',
    reasoningEffort: model?.reasoningEffort || 'high',
    providers,
    secretsReturned: false,
  };
}

async function buildModelStatus(root, options = {}) {
  const model = resolveGlobalModel(root);
  const active = activeModelProvider(model);
  const runtimeEnv = { ...process.env, ...loadDotEnv(root) };
  const envKey = String(runtimeEnv.TW_API_KEY ?? '').trim();
  const providers = (Array.isArray(model.providers) ? model.providers : []).map((provider) => {
    const type = providerType(provider);
    return {
      id: String(provider.id || ''),
      name: String(provider.name || ''),
      providerType: type,
      model: String(provider.model || ''),
      host: redactedBaseURL(provider.baseURL),
      configured:
        Boolean(String(provider.baseURL || '').trim() && String(provider.model || '').trim()) &&
        (type === OLLAMA_PROVIDER_TYPE ||
          Boolean(resolveProviderApiKey(provider, runtimeEnv) || envKey)),
      credentialRequired: type !== OLLAMA_PROVIDER_TYPE,
      credentialConfigured: Boolean(resolveProviderApiKey(provider, runtimeEnv) || envKey),
      capabilities: {
        contextWindow:
          Number.isFinite(Number(provider.contextWindow)) && Number(provider.contextWindow) > 0
            ? Math.trunc(Number(provider.contextWindow))
            : null,
        supportsTools: provider.supportsTools !== false,
        supportsVision: provider.supportsVision === true,
        source: 'declared',
      },
    };
  });
  const activeView = active
    ? providers.find((item) => item.id === active.id) || providers[0] || null
    : null;
  let health = {
    status: active ? 'configured' : 'not_configured',
    checked: false,
    detail: active ? '非 Ollama 提供商未发起模型请求' : '尚未配置模型提供商',
  };
  if (active && providerType(active) === OLLAMA_PROVIDER_TYPE && options.probe !== false) {
    try {
      const discovered = await discoverOllama(active.baseURL, { timeoutMs: 4000 });
      const selectedAvailable = discovered.models.some((item) => item.name === active.model);
      health = {
        status: selectedAvailable
          ? 'ready'
          : discovered.models.length
            ? 'model_unavailable'
            : 'no_models',
        checked: true,
        version: discovered.version,
        modelCount: discovered.modelCount,
        selectedAvailable,
        models: discovered.models.map((item) => item.name).slice(0, 100),
        detail: selectedAvailable
          ? 'Ollama 服务与所选模型可用'
          : discovered.models.length
            ? 'Ollama 服务可用，但所选模型未安装'
            : 'Ollama 服务可用，但没有已安装模型',
      };
    } catch (error) {
      health = {
        status: 'unavailable',
        checked: true,
        code: error?.code || 'OLLAMA_UNAVAILABLE',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return {
    contractVersion: OLLAMA_CONTRACT_VERSION,
    checkedAt: new Date().toISOString(),
    activeProviderId: String(model.activeId || activeView?.id || ''),
    active: activeView,
    providers,
    providerCount: providers.length,
    health,
    secretsReturned: false,
  };
}

function sanitizeForLocalWrite(config) {
  return structuredClone(config);
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * @returns {import('vite').Plugin}
 */
export function lhConfigPlugin() {
  return {
    name: 'lh-config',
    configureServer(server) {
      // 数据根惰性读取：切换数据空间后无需重启即可生效
      server.middlewares.use(async (req, res, next) => {
        const url = req.url?.split('?')[0] ?? '';
        const root = getDataRoot();

        try {
          if (url === `${PREFIX}/health` && req.method === 'GET') {
            return sendJson(res, 200, { ok: true, mode: 'file' });
          }

          if (url === `${PREFIX}/ollama/discover` && req.method === 'GET') {
            const requestUrl = new URL(req.url || '', 'http://local');
            try {
              const result = await discoverOllama(
                requestUrl.searchParams.get('baseURL') || undefined,
              );
              return sendJson(res, 200, { ok: true, ...result });
            } catch (error) {
              return sendJson(res, Number(error?.statusCode) || 400, {
                ok: false,
                error: error instanceof Error ? error.message : String(error),
                code: error?.code || 'OLLAMA_DISCOVER_FAILED',
              });
            }
          }

          if (url === `${PREFIX}/ollama/test` && req.method === 'POST') {
            const body = JSON.parse((await readBody(req)) || '{}');
            try {
              const result = await testOllamaConnection(body);
              return sendJson(res, 200, { ok: true, ...result });
            } catch (error) {
              return sendJson(res, Number(error?.statusCode) || 400, {
                ok: false,
                error: error instanceof Error ? error.message : String(error),
                code: error?.code || 'OLLAMA_TEST_FAILED',
              });
            }
          }

          if (url === `${PREFIX}/model-status` && req.method === 'GET') {
            const requestUrl = new URL(req.url || '', 'http://local');
            return sendJson(
              res,
              200,
              await buildModelStatus(root, {
                probe: requestUrl.searchParams.get('probe') !== '0',
              }),
            );
          }

          if (url === `${PREFIX}/storage-domains` && req.method === 'GET') {
            return sendJson(res, 200, {
              ok: true,
              root,
              domains: listStorageDomains(root),
            });
          }

          if (url === PREFIX && req.method === 'GET') {
            const model = resolveGlobalModel(root);
            const spaceCfg = ensureLocalConfig(root);
            // 从别的机器拷进来的空间：有内容的内容目录 / 已被分组引用的目录就是插件开关的依据
            const auto = autoEnableDetectedPlugins(
              root,
              spaceCfg.plugins ?? {},
              spaceCfg.navGroups ?? [],
            );
            if (auto.changed) {
              spaceCfg.plugins = auto.plugins;
              writeJson(localConfigPath(root), stripModel(spaceCfg));
            }
            const publicModel = publicModelConfig(root, model);
            const config = { ...spaceCfg, model: publicModel };
            return sendJson(res, 200, {
              ok: true,
              config,
              configTarget: root,
              apiKey: '',
              credentialConfigured: Boolean(activeModelProvider(publicModel)?.credentialConfigured),
              paths: {
                defaults: defaultsPath(root),
                local: localConfigPath(root),
                models: getGlobalModelsPath(),
              },
            });
          }

          if (url === PREFIX && req.method === 'PUT') {
            const body = JSON.parse((await readBody(req)) || '{}');
            const configTarget =
              typeof body.configTarget === 'string' ? path.resolve(body.configTarget) : '';
            if (!configTarget || configTarget !== path.resolve(root)) {
              return sendJson(res, 409, {
                ok: false,
                error: '数据空间已切换，已拒绝旧空间的配置写入，请刷新页面后重试',
              });
            }
            const defaults = readJson(defaultsPath(root), {});
            const incoming = body.config ?? body;
            const merged = sanitizeForLocalWrite(mergeWithDefaults(defaults, incoming));
            // 手动关掉 / 打开的插件记进识别账本：自动识别不再把它打开
            const beforePlugins = ensureLocalConfig(root).plugins ?? {};
            const afterPlugins = merged.plugins ?? {};
            const turnedOff = Object.keys(afterPlugins).filter(
              (id) => beforePlugins[id] === true && afterPlugins[id] === false,
            );
            const turnedOn = Object.keys(afterPlugins).filter(
              (id) => afterPlugins[id] === true && beforePlugins[id] !== true,
            );
            if (turnedOff.length) markPluginsDisabled(root, turnedOff);
            if (turnedOn.length) markPluginsEnabled(root, turnedOn);
            // 打开内容库插件时才铺对应目录（新装空间默认是干净目录）
            if (turnedOn.length) ensureContentDirs(root, turnedOn);
            if (incoming?.model) writeGlobalModel(incoming.model);
            writeJson(localConfigPath(root), stripModel(merged));
            const config = {
              ...merged,
              model: publicModelConfig(root, resolveGlobalModel(root)),
            };
            return sendJson(res, 200, {
              ok: true,
              config,
              apiKey: '',
              credentialConfigured: Boolean(
                activeModelProvider(config.model)?.credentialConfigured,
              ),
            });
          }

          if (url === SESS_PREFIX && req.method === 'GET') {
            const store = readJson(sessionsPath(root), null);
            return sendJson(res, 200, { ok: true, store });
          }

          if (url === SESS_PREFIX && req.method === 'PUT') {
            const body = JSON.parse((await readBody(req)) || '{}');
            const store = body.store ?? body;
            if (!store || !Array.isArray(store.sessions)) {
              return sendJson(res, 400, { error: 'invalid store' });
            }
            const next = {
              sessions: store.sessions,
              activeId: store.activeId ?? store.sessions[0]?.id ?? '',
            };
            writeJson(sessionsPath(root), next);
            try {
              appendSessionsJsonl(root, next);
            } catch {
              // ignore jsonl errors
            }
            try {
              maybeWriteCheckpoint(root, next);
            } catch {
              // ignore checkpoint errors
            }
            try {
              await syncSessionQueryIndex(root, next);
            } catch {
              // ignore sqlite index errors
            }
            return sendJson(res, 200, { ok: true });
          }

          if (url === `${SESS_PREFIX}/query` && req.method === 'GET') {
            const u = new URL(req.url || '', 'http://local');
            const q = String(u.searchParams.get('q') || '').trim();
            const includeArchived = u.searchParams.get('archived') === '1';
            const limit = Number(u.searchParams.get('limit') || 20);
            if (!q) return sendJson(res, 200, { ok: true, backend: 'sqlite', hits: [] });
            let result = await querySessionIndex(root, q, { limit, includeArchived });
            if (!result.ok && result.error === 'index missing; sync first') {
              const store = readJson(sessionsPath(root), null);
              if (store) await syncSessionQueryIndex(root, store);
              result = await querySessionIndex(root, q, { limit, includeArchived });
            }
            return sendJson(res, result.ok ? 200 : 200, result);
          }

          if (url === `${SESS_PREFIX}/checkpoints` && req.method === 'GET') {
            return sendJson(res, 200, { ok: true, checkpoints: listCheckpoints(root) });
          }

          if (url.startsWith(`${SESS_PREFIX}/checkpoints/`) && req.method === 'GET') {
            const sessionId = decodeURIComponent(url.slice(`${SESS_PREFIX}/checkpoints/`.length));
            const cp = readLatestCheckpoint(root, sessionId);
            if (!cp) return sendJson(res, 404, { ok: false, error: 'checkpoint not found' });
            return sendJson(res, 200, { ok: true, checkpoint: cp });
          }

          if (url === `${SESS_PREFIX}/log` && req.method === 'POST') {
            const body = JSON.parse((await readBody(req)) || '{}');
            const sessionId = String(body.sessionId ?? '').trim();
            if (!sessionId) {
              return sendJson(res, 400, { error: 'sessionId is required' });
            }
            const messages = Array.isArray(body.messages) ? body.messages : [];
            if (!messages.length) {
              return sendJson(res, 400, { error: 'messages is required' });
            }
            try {
              const result = appendDeepseekSessionLog(root, {
                sessionId,
                model: typeof body.model === 'string' ? body.model : '',
                messages,
              });
              return sendJson(res, 200, { ok: true, ...result });
            } catch (e) {
              return sendJson(res, 500, {
                error: e instanceof Error ? e.message : String(e),
              });
            }
          }

          if (url === CASES_PREFIX && req.method === 'GET') {
            const store = readJson(caseSuitesPath(root), { suites: [] });
            return sendJson(res, 200, { ok: true, store });
          }

          if (url === CASES_PREFIX && req.method === 'PUT') {
            const body = JSON.parse((await readBody(req)) || '{}');
            const store = body.store ?? body;
            if (!store || !Array.isArray(store.suites)) {
              return sendJson(res, 400, { error: 'invalid store' });
            }
            writeJson(caseSuitesPath(root), { suites: store.suites });
            return sendJson(res, 200, { ok: true });
          }

          if (url === CASE_SESS_PREFIX && req.method === 'GET') {
            const store = readJson(caseSessionsPath(root), { sessions: [], activeId: '' });
            return sendJson(res, 200, { ok: true, store });
          }

          if (url === CASE_SESS_PREFIX && req.method === 'PUT') {
            const body = JSON.parse((await readBody(req)) || '{}');
            const store = body.store ?? body;
            if (!store || !Array.isArray(store.sessions)) {
              return sendJson(res, 400, { error: 'invalid store' });
            }
            writeJson(caseSessionsPath(root), {
              sessions: store.sessions,
              activeId: store.activeId ?? store.sessions[0]?.id ?? '',
            });
            return sendJson(res, 200, { ok: true });
          }

          // 会话回合 API 由 session-runs 插件处理
          if (url.startsWith(`${SESS_PREFIX}/runs`)) {
            return next();
          }
          if (
            url.startsWith(PREFIX) ||
            url.startsWith(SESS_PREFIX) ||
            url.startsWith(CASES_PREFIX) ||
            url.startsWith(CASE_SESS_PREFIX)
          ) {
            return sendJson(res, 404, { error: 'not found' });
          }
          return next();
        } catch (e) {
          return sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
        }
      });
    },
  };
}
