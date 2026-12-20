import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createAppiumAdapter,
  emitAppiumScript,
  probeAppiumAdapter,
} from '../../lh-plugins/uiauto-explorer/appium-adapter.mjs';
import {
  emitMiniProgramScript,
  openMiniProgramAdapter,
  probeMiniProgramAdapter,
} from '../../lh-plugins/uiauto-explorer/miniprogram-adapter.mjs';
import { probePlatformAdapter } from '../../lh-plugins/uiauto-explorer/platform-adapters.mjs';

const ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify({ value }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Appium 原生 App 受控适配器', () => {
  it('探测回环 Appium Server 并通过探测结果更新能力矩阵', async () => {
    const fetchImpl = async () => jsonResponse({ ready: true, build: { version: '3.1.0' } });
    const probe = await probePlatformAdapter('appium-native', {
      serverUrl: 'http://127.0.0.1:4723',
      fetchImpl,
    });
    assert.equal(probe.adapter.available, true);
    assert.equal(probe.adapter.status, 'available');
    assert.equal((probe.probe as any).build, '3.1.0');
    const remote = await probeAppiumAdapter({
      serverUrl: 'https://device-cloud.example.test',
      fetchImpl,
    });
    assert.equal(remote.available, false);
    assert.equal(remote.reason, 'APPIUM_LOCAL_SERVER_REQUIRED');
  });

  it('创建 W3C 会话、读取层级与截图、执行已授权动作并清理', async () => {
    const calls: string[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      const method = init?.method || 'GET';
      calls.push(`${method} ${new URL(url).pathname}`);
      if (url.endsWith('/status')) return jsonResponse({ ready: true });
      if (url.endsWith('/session') && method === 'POST') {
        return jsonResponse({ sessionId: 'appium-session-1' });
      }
      if (url.endsWith('/source'))
        return jsonResponse('<hierarchy><button id="submit" /></hierarchy>');
      if (url.endsWith('/screenshot'))
        return jsonResponse(Buffer.from('png-demo').toString('base64'));
      if (url.endsWith('/element')) return jsonResponse({ [ELEMENT_KEY]: 'element-1' });
      return jsonResponse({});
    };
    const adapter = await createAppiumAdapter({
      serverUrl: 'http://127.0.0.1:4723',
      capabilities: {
        platformName: 'Android',
        'appium:automationName': 'UiAutomator2',
        'appium:appPackage': 'com.example.orders',
      },
      allowedActions: ['snapshot', 'screenshot', 'tap'],
      fetchImpl,
    });
    const snapshot = await adapter.snapshot();
    assert.equal(snapshot.kind, 'ui-hierarchy');
    assert.match(snapshot.content, /hierarchy/);
    const screenshot = await adapter.screenshot();
    assert.equal(screenshot.kind, 'screenshot');
    assert.equal(screenshot.bytes, 8);
    assert.match(screenshot.sha256, /^[a-f0-9]{64}$/);
    const tapped = await adapter.action({
      action: 'tap',
      locator: { strategy: 'accessibility id', value: 'submit-order' },
    });
    assert.equal(tapped.ok, true);
    await assert.rejects(
      () => adapter.action({ action: 'input', locator: { value: 'none' }, text: 'x' }),
      (error: any) => error.code === 'APPIUM_ACTION_BLOCKED',
    );
    assert.equal((await adapter.close()).closed, true);
    assert.ok(calls.includes('DELETE /session/appium-session-1'));
  });

  it('脚本生成不内置敏感输入，使用环境变量引用', () => {
    const script = emitAppiumScript(
      [
        {
          action: 'input',
          locator: { strategy: 'id', value: 'username' },
          sensitive: true,
          envName: 'APP_USERNAME',
        },
      ],
      'javascript',
    );
    assert.match(script, /process\.env\["APP_USERNAME"\]/);
    assert.equal(script.includes('literal-secret'), false);
  });
});

describe('微信小程序开发者工具受控适配器', () => {
  function mockElement() {
    return {
      tagName: async () => 'button',
      attribute: async (name: string) => (name === 'id' ? 'submit' : ''),
      text: async () => '提交订单',
      visible: async () => true,
      tap: async () => undefined,
      input: async () => undefined,
    };
  }

  function mockMiniProgram() {
    const element = mockElement();
    const page = {
      path: 'pages/order/index',
      query: { id: '1' },
      $$: async (selector: string) =>
        selector === 'button' || selector === 'button#submit' ? [element] : [],
    };
    return {
      currentPage: async () => page,
      screenshot: async () => Buffer.from('mini-png'),
      pageScrollTo: async () => undefined,
      navigateBack: async () => undefined,
      close: async () => undefined,
    };
  }

  it('仅在运行时包和回环配置可用后标记 available', async () => {
    const unavailable = await probeMiniProgramAdapter({});
    assert.equal(unavailable.available, false);
    assert.equal(unavailable.reason, 'MINIPROGRAM_AUTOMATOR_PACKAGE_MISSING');
    const ready = await probeMiniProgramAdapter({
      automator: {},
      wsEndpoint: 'ws://127.0.0.1:9420',
    });
    assert.equal(ready.available, true);
    assert.equal(ready.status, 'available');
    const remote = await probeMiniProgramAdapter({
      automator: {},
      wsEndpoint: 'wss://devtools.example.test/socket',
    });
    assert.equal(remote.available, false);
    assert.equal(remote.reason, 'MINIPROGRAM_LOCAL_DEVTOOLS_REQUIRED');
  });

  it('读取组件树、采集截图、执行唯一组件动作并拒绝未授权动作', async () => {
    const adapter = await openMiniProgramAdapter({
      automator: {},
      wsEndpoint: 'ws://127.0.0.1:9420',
      miniProgram: mockMiniProgram(),
      allowedActions: ['snapshot', 'screenshot', 'tap'],
    });
    const snapshot = await adapter.snapshot();
    assert.equal(snapshot.kind, 'component-tree');
    assert.equal(snapshot.page.path, 'pages/order/index');
    assert.equal(snapshot.nodes[0].dataTestId, '');
    assert.equal(snapshot.nodes[0].text, '提交订单');
    const screenshot = await adapter.screenshot();
    assert.equal(screenshot.kind, 'screenshot');
    assert.equal(screenshot.bytes, 8);
    const tapped = await adapter.action({ action: 'tap', selector: 'button#submit' });
    assert.equal(tapped.ok, true);
    await assert.rejects(
      () => adapter.action({ action: 'navigateTo', url: '/pages/home/index' }),
      (error: any) => error.code === 'MINIPROGRAM_ACTION_BLOCKED',
    );
    assert.equal((await adapter.close()).cleanup, 'ok');
  });

  it('脚本生成保留小程序目标，不冒充 Appium 或 Playwright', () => {
    const script = emitMiniProgramScript([
      { action: 'tap', selector: 'button#submit' },
      { action: 'input', selector: 'input#phone', sensitive: true, envName: 'PHONE' },
    ]);
    assert.match(script, /miniprogram-automator/);
    assert.match(script, /process\.env\["PHONE"\]/);
    assert.equal(script.includes('appium'), false);
  });
});
