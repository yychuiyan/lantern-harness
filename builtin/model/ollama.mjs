/**
 * 原生 Ollama 本地模型探测与连接测试。
 *
 * 仅允许 loopback HTTP(S) 地址，避免设置页成为任意内网 / 外网请求代理。
 * 生成仍复用 Ollama 的 OpenAI-compatible `/v1/chat/completions`。
 */

export const OLLAMA_CONTRACT_VERSION = 1;
export const OLLAMA_DEFAULT_BASE_URL = 'http://127.0.0.1:11434';
export const OLLAMA_PROVIDER_TYPE = 'ollama';
export const OPENAI_COMPATIBLE_PROVIDER_TYPE = 'openai-compatible';
export const MODEL_PROVIDER_TYPES = Object.freeze([
  OPENAI_COMPATIBLE_PROVIDER_TYPE,
  OLLAMA_PROVIDER_TYPE,
]);

const MAX_MODELS = 500;

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function fail(message, statusCode = 400, code = 'OLLAMA_INPUT_INVALID') {
  throw Object.assign(new Error(message), { statusCode, code });
}

export function normalizeModelProviderType(value) {
  return value === OLLAMA_PROVIDER_TYPE ? OLLAMA_PROVIDER_TYPE : OPENAI_COMPATIBLE_PROVIDER_TYPE;
}

function isLoopbackHostname(hostname) {
  const host = String(hostname || '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  return octets.every((part) => part >= 0 && part <= 255) && octets[0] === 127;
}

/** 归一化 Ollama 根地址；只接受本机 loopback，不含路径、查询和凭据。 */
export function normalizeOllamaBaseURL(value = '') {
  const raw = clean(value, 500) || OLLAMA_DEFAULT_BASE_URL;
  let url;
  try {
    url = new URL(raw);
    if (url.pathname === '/v1' || url.pathname === '/v1/') url.pathname = '/';
  } catch {
    fail('Ollama 地址不是合法 URL', 400, 'OLLAMA_BASE_URL_INVALID');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    fail('Ollama 地址只支持 http / https', 400, 'OLLAMA_BASE_URL_INVALID');
  }
  if (url.username || url.password) {
    fail('Ollama 地址不能包含账号密码', 400, 'OLLAMA_BASE_URL_INVALID');
  }
  if (url.search || url.hash) {
    fail('Ollama 地址不能包含查询参数或锚点', 400, 'OLLAMA_BASE_URL_INVALID');
  }
  if (url.pathname && url.pathname !== '/') {
    fail('Ollama 地址请填写服务根地址，不要附加 API 路径', 400, 'OLLAMA_BASE_URL_INVALID');
  }
  if (!isLoopbackHostname(url.hostname)) {
    fail(
      '原生 Ollama 探测只允许 localhost / 127.0.0.0/8 / ::1；远程服务请使用 OpenAI-compatible 配置',
      400,
      'OLLAMA_LOOPBACK_REQUIRED',
    );
  }
  return `${url.protocol}//${url.host}`;
}

export function ollamaOpenAIBaseURL(baseURL) {
  return `${normalizeOllamaBaseURL(baseURL)}/v1`;
}

export function redactedBaseURL(value) {
  try {
    const url = new URL(String(value || ''));
    return `${url.protocol}//${url.host}`;
  } catch {
    return '';
  }
}

function endpoint(baseURL, path) {
  return `${normalizeOllamaBaseURL(baseURL)}${path}`;
}

async function requestJson(url, options = {}, timeoutMs = 6000) {
  let response;
  try {
    response = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  } catch {
    fail('无法连接 Ollama 本地服务，请确认服务已启动且地址正确', 503, 'OLLAMA_UNAVAILABLE');
  }
  let body;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    const detail = clean(body?.error || '', 240);
    fail(
      detail || `Ollama 返回 HTTP ${response.status}`,
      response.status === 404 ? 404 : 502,
      response.status === 404 ? 'OLLAMA_ENDPOINT_NOT_FOUND' : 'OLLAMA_REQUEST_FAILED',
    );
  }
  if (!body || typeof body !== 'object') {
    fail('Ollama 返回了无效 JSON', 502, 'OLLAMA_RESPONSE_INVALID');
  }
  return body;
}

function modelSummary(raw) {
  const details = raw?.details && typeof raw.details === 'object' ? raw.details : {};
  return {
    name: clean(raw?.name || raw?.model, 180),
    digest: clean(raw?.digest, 100).slice(0, 24),
    size: Number.isFinite(Number(raw?.size)) ? Math.max(0, Math.trunc(Number(raw.size))) : null,
    modifiedAt: clean(raw?.modified_at, 80),
    family: clean(details.family, 80),
    families: Array.isArray(details.families)
      ? details.families
          .map((item) => clean(item, 80))
          .filter(Boolean)
          .slice(0, 12)
      : [],
    parameterSize: clean(details.parameter_size, 40),
    quantizationLevel: clean(details.quantization_level, 40),
  };
}

function contextWindowFromShow(show) {
  const info = show?.model_info && typeof show.model_info === 'object' ? show.model_info : {};
  for (const [key, value] of Object.entries(info)) {
    if (!/(?:context_length|context_window|num_ctx)$/i.test(key)) continue;
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return Math.trunc(number);
  }
  return undefined;
}

/** 无生成：读取版本、可用模型和健康状态。 */
export async function discoverOllama(baseURL, options = {}) {
  const normalizedBaseURL = normalizeOllamaBaseURL(baseURL);
  const timeoutMs = Math.max(500, Math.min(30_000, Number(options.timeoutMs) || 6000));
  const fetchJson = options.fetchJson || requestJson;
  let version;
  let tags;
  try {
    [version, tags] = await Promise.all([
      fetchJson(endpoint(normalizedBaseURL, '/api/version'), { method: 'GET' }, timeoutMs),
      fetchJson(endpoint(normalizedBaseURL, '/api/tags'), { method: 'GET' }, timeoutMs),
    ]);
  } catch (error) {
    throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), {
      statusCode: error?.statusCode || 503,
      code: error?.code || 'OLLAMA_UNAVAILABLE',
    });
  }
  const models = (Array.isArray(tags.models) ? tags.models : [])
    .slice(0, MAX_MODELS)
    .map(modelSummary)
    .filter((item) => item.name);
  return {
    contractVersion: OLLAMA_CONTRACT_VERSION,
    providerType: OLLAMA_PROVIDER_TYPE,
    baseURL: redactedBaseURL(normalizedBaseURL),
    status: models.length ? 'ready' : 'no_models',
    version: clean(version.version, 80),
    models,
    modelCount: models.length,
    checkedAt: new Date().toISOString(),
  };
}

/** 验证服务、模型存在，并可选执行一条最小生成。 */
export async function testOllamaConnection(input = {}, options = {}) {
  const baseURL = normalizeOllamaBaseURL(input.baseURL);
  const model = clean(input.model, 180);
  if (!model) fail('连接测试需要选择 Ollama 模型', 400, 'OLLAMA_MODEL_REQUIRED');
  const timeoutMs = Math.max(
    1000,
    Math.min(60_000, Number(options.timeoutMs || input.timeoutMs) || 15000),
  );
  const fetchJson = options.fetchJson || requestJson;
  const discovered = await discoverOllama(baseURL, { fetchJson, timeoutMs });
  if (!discovered.models.some((item) => item.name === model)) {
    fail(`Ollama 中没有模型 ${model}`, 404, 'OLLAMA_MODEL_NOT_FOUND');
  }
  const show = await fetchJson(
    endpoint(baseURL, '/api/show'),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
    },
    timeoutMs,
  );
  const capabilityNames = Array.isArray(show.capabilities)
    ? show.capabilities.map((item) => clean(item, 40).toLowerCase()).filter(Boolean)
    : [];
  const startedAt = Date.now();
  let generation = { tested: false, ok: null, latencyMs: null, response: '' };
  if (input.runGeneration !== false) {
    const chat = await fetchJson(
      endpoint(baseURL, '/api/chat'),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          messages: [{ role: 'user', content: 'Reply with OK.' }],
          options: { num_predict: 8, temperature: 0 },
        }),
      },
      timeoutMs,
    );
    generation = {
      tested: true,
      ok: true,
      latencyMs: Date.now() - startedAt,
      response: clean(chat?.message?.content, 200),
    };
  }
  return {
    contractVersion: OLLAMA_CONTRACT_VERSION,
    ok: true,
    providerType: OLLAMA_PROVIDER_TYPE,
    status: 'ready',
    baseURL: redactedBaseURL(baseURL),
    version: discovered.version,
    model,
    capabilities: {
      completion: capabilityNames.includes('completion') || capabilityNames.length === 0,
      tools: capabilityNames.includes('tools'),
      vision: capabilityNames.includes('vision'),
      embeddings: capabilityNames.includes('embedding'),
      declared: capabilityNames,
    },
    contextWindow: contextWindowFromShow(show),
    generation,
    checkedAt: new Date().toISOString(),
  };
}

export function ollamaContractSummary() {
  return {
    version: OLLAMA_CONTRACT_VERSION,
    providerTypes: [...MODEL_PROVIDER_TYPES],
    defaultBaseURL: OLLAMA_DEFAULT_BASE_URL,
    loopbackOnly: true,
    endpoints: ['/api/version', '/api/tags', '/api/show', '/api/chat'],
    chatProtocol: 'openai-compatible-v1',
  };
}
