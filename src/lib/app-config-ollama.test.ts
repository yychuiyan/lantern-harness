import assert from 'node:assert/strict';
import { test } from 'node:test';

import { flushAppConfig, settingsFromCache, updateAppConfig } from './app-config';
import { getActiveModelCaps } from './settings';

test('Ollama 配置无需 API Key，并转换为 OpenAI-compatible /v1 地址', async () => {
  updateAppConfig({
    model: {
      activeId: 'p_local',
      reasoningEffort: 'high',
      providers: [
        {
          id: 'p_local',
          name: 'Ollama 本地',
          providerType: 'ollama',
          baseURL: 'http://127.0.0.1:11434',
          model: 'qwen3:8b',
          contextWindow: 32768,
          supportsTools: true,
          supportsVision: false,
        },
      ],
    },
  });
  const settings = settingsFromCache();
  assert.equal(settings?.providerType, 'ollama');
  assert.equal(settings?.baseURL, 'http://127.0.0.1:11434/v1');
  assert.equal(settings?.apiKey, '');
  assert.equal(settings?.model, 'qwen3:8b');
  assert.deepEqual(getActiveModelCaps(), {
    contextWindow: 32768,
    supportsTools: true,
    supportsVision: false,
  });

  updateAppConfig({
    model: {
      activeId: 'p_remote',
      reasoningEffort: 'high',
      providers: [
        {
          id: 'p_remote',
          name: '远程',
          providerType: 'openai-compatible',
          baseURL: 'https://api.example.com/v1',
          model: 'demo',
          apiKey: '',
        },
      ],
    },
  });
  assert.equal(settingsFromCache(), null, '普通提供商仍必须配置 API Key');
  await flushAppConfig();
});
