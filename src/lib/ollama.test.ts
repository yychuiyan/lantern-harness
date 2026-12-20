import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';

import {
  discoverOllama,
  normalizeModelProviderType,
  normalizeOllamaBaseURL,
  OLLAMA_DEFAULT_BASE_URL,
  ollamaOpenAIBaseURL,
  ollamaContractSummary,
  testOllamaConnection,
} from '../../builtin/model/ollama.mjs';
import { ollamaChatBaseURL } from './ollama';
import { PROVIDER_PRESETS } from './settings';

describe('Ollama 地址与配置边界', () => {
  it('默认地址与 /v1 归一化为本机根地址，并拒绝远程和凭据', () => {
    assert.equal(normalizeOllamaBaseURL(), OLLAMA_DEFAULT_BASE_URL);
    assert.equal(normalizeOllamaBaseURL('http://localhost:11434/v1/'), 'http://localhost:11434');
    assert.equal(normalizeOllamaBaseURL('http://127.12.0.1:11434'), 'http://127.12.0.1:11434');
    assert.equal(normalizeOllamaBaseURL('http://[::1]:11434'), 'http://[::1]:11434');
    assert.equal(ollamaOpenAIBaseURL('http://127.0.0.1:11434'), 'http://127.0.0.1:11434/v1');
    assert.equal(ollamaChatBaseURL('http://127.0.0.1:11434'), 'http://127.0.0.1:11434/v1');
    const ollamaPreset = PROVIDER_PRESETS.find((item) => item.label === 'Ollama（本地）');
    assert.equal(ollamaPreset?.providerType, 'ollama');
    assert.equal(ollamaPreset?.baseURL, 'http://127.0.0.1:11434');
    assert.equal(normalizeModelProviderType('ollama'), 'ollama');
    assert.equal(normalizeModelProviderType('anything'), 'openai-compatible');
    assert.throws(
      () => normalizeOllamaBaseURL('https://remote.example:11434'),
      (error: any) => error.code === 'OLLAMA_LOOPBACK_REQUIRED',
    );
    assert.throws(
      () => normalizeOllamaBaseURL('http://user:pass@127.0.0.1:11434'),
      (error: any) => error.code === 'OLLAMA_BASE_URL_INVALID',
    );
    assert.throws(
      () => normalizeOllamaBaseURL('http://127.0.0.1:11434/api'),
      (error: any) => error.code === 'OLLAMA_BASE_URL_INVALID',
    );
    assert.throws(
      () => normalizeOllamaBaseURL('http://127.0.0.1:11434?x=1'),
      (error: any) => error.code === 'OLLAMA_BASE_URL_INVALID',
    );
  });
});

describe('Ollama 发现与连接测试', () => {
  it('并行读取版本和 tags，返回脱敏模型摘要', async () => {
    const calls: string[] = [];
    const result = await discoverOllama('http://127.0.0.1:11434', {
      fetchJson: async (url: string) => {
        calls.push(url);
        if (url.endsWith('/api/version')) return { version: '0.12.3' };
        return {
          models: [
            {
              name: 'qwen3:8b',
              digest: 'abcdef1234567890abcdef',
              size: 5_000_000_000,
              modified_at: '2026-12-20T00:00:00Z',
              details: {
                family: 'qwen3',
                parameter_size: '8.2B',
                quantization_level: 'Q4_K_M',
              },
            },
          ],
        };
      },
    });
    assert.deepEqual(calls.sort(), [
      'http://127.0.0.1:11434/api/tags',
      'http://127.0.0.1:11434/api/version',
    ]);
    assert.equal(result.status, 'ready');
    assert.equal(result.version, '0.12.3');
    assert.equal(result.modelCount, 1);
    assert.equal(result.models[0].name, 'qwen3:8b');
    assert.equal(result.models[0].digest, 'abcdef1234567890abcdef');
    assert.equal(result.models[0].parameterSize, '8.2B');
  });

  it('连接测试读取模型能力、上下文，并执行一次最小生成', async () => {
    const calls: Array<{ url: string; options: any }> = [];
    const result = await testOllamaConnection(
      {
        baseURL: 'http://127.0.0.1:11434',
        model: 'qwen3:8b',
      },
      {
        fetchJson: async (url: string, options: any) => {
          calls.push({ url, options });
          if (url.endsWith('/api/version')) return { version: '0.12.3' };
          if (url.endsWith('/api/tags')) return { models: [{ name: 'qwen3:8b' }] };
          if (url.endsWith('/api/show')) {
            return {
              capabilities: ['completion', 'tools', 'vision'],
              model_info: { 'qwen3.context_length': 32768 },
            };
          }
          if (url.endsWith('/api/chat')) return { message: { content: 'OK' } };
          throw new Error(`unexpected ${url}`);
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.version, '0.12.3');
    assert.equal(result.model, 'qwen3:8b');
    assert.equal(result.capabilities.tools, true);
    assert.equal(result.capabilities.vision, true);
    assert.equal(result.capabilities.embeddings, false);
    assert.equal(result.contextWindow, 32768);
    assert.equal(result.generation.tested, true);
    assert.equal(result.generation.response, 'OK');
    assert.equal(calls.find((item) => item.url.endsWith('/api/show'))?.options.method, 'POST');
    assert.equal(calls.find((item) => item.url.endsWith('/api/chat'))?.options.method, 'POST');
  });

  it('模型未安装时阻断，并允许只读能力测试而不生成', async () => {
    await assert.rejects(
      () =>
        testOllamaConnection(
          { baseURL: 'http://127.0.0.1:11434', model: 'missing:latest' },
          {
            fetchJson: async (url: string) => {
              if (url.endsWith('/api/version')) return { version: '1' };
              return { models: [{ name: 'qwen3:8b' }] };
            },
          },
        ),
      (error: any) => error.code === 'OLLAMA_MODEL_NOT_FOUND',
    );
    const urls: string[] = [];
    const result = await testOllamaConnection(
      { baseURL: 'http://localhost:11434', model: 'qwen3:8b', runGeneration: false },
      {
        fetchJson: async (url: string) => {
          urls.push(url);
          if (url.endsWith('/api/version')) return { version: '1' };
          if (url.endsWith('/api/tags')) return { models: [{ name: 'qwen3:8b' }] };
          return { capabilities: ['completion'] };
        },
      },
    );
    assert.equal(result.generation.tested, false);
    assert.equal(
      urls.some((url) => url.endsWith('/api/chat')),
      false,
    );
    assert.equal(ollamaContractSummary().chatProtocol, 'openai-compatible-v1');
  });

  it('原生探测禁止重定向，避免越过 loopback 边界', async () => {
    let redirectedHits = 0;
    const target = http.createServer((_request, response) => {
      redirectedHits += 1;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ version: '0.12.3', models: [] }));
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetAddress = target.address();
    if (!targetAddress || typeof targetAddress === 'string') {
      throw new Error('重定向目标没有端口');
    }
    const source = http.createServer((_request, response) => {
      response.statusCode = 302;
      response.setHeader('Location', `http://127.0.0.1:${targetAddress.port}`);
      response.end();
    });
    await new Promise<void>((resolve) => source.listen(0, '127.0.0.1', resolve));
    const sourceAddress = source.address();
    if (!sourceAddress || typeof sourceAddress === 'string') {
      throw new Error('重定向来源没有端口');
    }
    try {
      await assert.rejects(
        () => discoverOllama(`http://127.0.0.1:${sourceAddress.port}`),
        (error: any) => error.code === 'OLLAMA_UNAVAILABLE',
      );
      assert.equal(redirectedHits, 0);
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => source.close(() => resolve())),
        new Promise<void>((resolve) => target.close(() => resolve())),
      ]);
    }
  });
});
