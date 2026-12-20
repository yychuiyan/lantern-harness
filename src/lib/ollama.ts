export const OLLAMA_DEFAULT_BASE_URL = 'http://127.0.0.1:11434';

export interface OllamaModel {
  name: string;
  digest: string;
  size: number | null;
  modifiedAt: string;
  family: string;
  families: string[];
  parameterSize: string;
  quantizationLevel: string;
}

export interface OllamaDiscovery {
  contractVersion: number;
  providerType: 'ollama';
  baseURL: string;
  status: 'ready' | 'no_models';
  version: string;
  models: OllamaModel[];
  modelCount: number;
  checkedAt: string;
}

export interface OllamaConnectionTest {
  contractVersion: number;
  ok: true;
  providerType: 'ollama';
  status: 'ready';
  baseURL: string;
  version: string;
  model: string;
  capabilities: {
    completion: boolean;
    tools: boolean;
    vision: boolean;
    embeddings: boolean;
    declared: string[];
  };
  contextWindow?: number;
  generation: {
    tested: boolean;
    ok: boolean | null;
    latencyMs: number | null;
    response: string;
  };
  checkedAt: string;
}

async function configRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/__tb_config${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  const json = (await res.json().catch(() => null)) as
    (T & { ok?: boolean; error?: string; code?: string }) | null;
  if (!res.ok || !json?.ok) {
    const error = new Error(json?.error || `Ollama 请求失败（${res.status}）`);
    (error as Error & { code?: string }).code = json?.code;
    throw error;
  }
  return json;
}

export function ollamaChatBaseURL(baseURL: string): string {
  const root = (baseURL.trim() || OLLAMA_DEFAULT_BASE_URL).replace(/\/+$/, '');
  return /\/v1$/i.test(root) ? root : `${root}/v1`;
}

export async function discoverOllama(baseURL: string): Promise<OllamaDiscovery> {
  const query = new URLSearchParams({
    baseURL: baseURL.trim() || OLLAMA_DEFAULT_BASE_URL,
  });
  return configRequest(`/ollama/discover?${query.toString()}`);
}

export async function testOllamaConnection(params: {
  baseURL?: string;
  model: string;
  runGeneration?: boolean;
  timeoutMs?: number;
}): Promise<OllamaConnectionTest> {
  return configRequest('/ollama/test', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}
