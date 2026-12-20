import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  getPlatformAdapter,
  getPlatformCapabilityMatrix,
  listPlatformAdapters,
  normalizePlatformAdapterManifest,
  platformAdapterContractSummary,
  PLATFORM_FAMILIES,
} from '../../lh-plugins/uiauto-explorer/platform-adapters.mjs';

describe('跨平台 UI 自动化能力矩阵', () => {
  it('默认只把 Playwright 标为可用，原生和小程序需运行时探测', () => {
    const adapters = listPlatformAdapters();
    assert.deepEqual(
      adapters.map((adapter: any) => adapter.family),
      ['browser', 'mobile-web', 'native-app', 'mini-program'],
    );
    const browser = getPlatformAdapter('playwright-browser');
    assert.equal(browser.available, true);
    assert.equal(browser.realDevice, false);
    assert.ok(browser.capabilities.includes('semantic-actions'));
    assert.ok(browser.evidenceKinds.includes('dom-snapshot'));

    const mobileWeb = getPlatformAdapter('playwright-mobile-emulation');
    assert.equal(mobileWeb.available, true);
    assert.equal(mobileWeb.realDevice, false);
    assert.equal(mobileWeb.emulation, true);
    assert.ok(mobileWeb.limitations.some((item: string) => item.includes('不是真机')));

    const native = getPlatformAdapter('appium-native');
    assert.equal(native.available, false);
    assert.equal(native.status, 'unavailable');
    assert.equal(native.unavailableReason, 'APPIUM_RUNTIME_NOT_PROBED');
    assert.equal(native.realDevice, true);
    assert.ok(native.capabilities.includes('native-ui-hierarchy'));
    assert.ok(native.dependencies.some((item: any) => item.name === 'UiAutomator2 driver'));

    const miniProgram = getPlatformAdapter('wechat-miniprogram-automator');
    assert.equal(miniProgram.available, false);
    assert.equal(miniProgram.status, 'unavailable');
    assert.equal(miniProgram.unavailableReason, 'MINIPROGRAM_RUNTIME_NOT_PROBED');
    assert.equal(miniProgram.realDevice, false);
    assert.equal(miniProgram.emulation, true);
    assert.ok(miniProgram.evidenceKinds.includes('component-tree'));
    assert.ok(miniProgram.dependencies.some((item: any) => item.name === '微信开发者工具'));
  });

  it('按平台族查询真实可用数量，并声明当前不开启执行写入', () => {
    const matrix = getPlatformCapabilityMatrix();
    assert.deepEqual(
      matrix.families.map((item: any) => item.id),
      PLATFORM_FAMILIES,
    );
    assert.equal(matrix.summary.totalFamilies, 4);
    assert.equal(matrix.summary.availableFamilies, 2);
    assert.equal(matrix.summary.unavailableFamilies, 2);
    assert.equal(matrix.summary.availableAdapters, 2);
    assert.equal(matrix.summary.plannedAdapters, 0);
    assert.equal(matrix.summary.unavailableAdapters, 2);
    assert.equal(matrix.summary.executionWriteEnabled, false);
    assert.equal(matrix.families.find((item: any) => item.id === 'native-app')?.available, false);
    const nativeOnly = getPlatformCapabilityMatrix({ family: 'native-app' });
    assert.equal(nativeOnly.families.length, 1);
    assert.equal(
      nativeOnly.adapters.every((item: any) => item.family === 'native-app'),
      true,
    );
    assert.throws(
      () => getPlatformCapabilityMatrix({ family: 'desktop' }),
      (error: any) => error.code === 'PLATFORM_FAMILY_INVALID',
    );
  });

  it('校验外部 Manifest，拒绝伪造 available 和未知能力', () => {
    const manifest = normalizePlatformAdapterManifest({
      id: 'example-appium',
      label: '示例 Appium',
      family: 'native-app',
      status: 'planned',
      available: false,
      implementation: 'appium',
      realDevice: true,
      emulation: false,
      runtime: {
        kind: 'external-command',
        name: 'Appium',
        command: 'appium',
      },
      dependencies: [{ name: 'appium', kind: 'service', required: true, purpose: '会话' }],
      capabilities: ['observe', 'native-ui-hierarchy'],
      evidenceKinds: ['ui-hierarchy', 'screenshot'],
      scriptTargets: ['appium-python'],
      unavailableReason: 'ADAPTER_NOT_IMPLEMENTED',
    });
    assert.equal(manifest.contractVersion, 1);
    assert.equal(manifest.available, false);
    assert.equal(manifest.dependencies[0].installed, false);
    assert.throws(
      () =>
        normalizePlatformAdapterManifest({
          ...manifest,
          status: 'planned',
          available: true,
        }),
      (error: any) => error.code === 'PLATFORM_ADAPTER_MANIFEST_INVALID',
    );
    assert.throws(
      () =>
        normalizePlatformAdapterManifest({
          ...manifest,
          capabilities: ['tap-by-magic'],
        }),
      (error: any) => error.code === 'PLATFORM_ADAPTER_MANIFEST_INVALID',
    );
    assert.throws(
      () =>
        normalizePlatformAdapterManifest({
          ...manifest,
          unavailableReason: '',
        }),
      (error: any) => error.code === 'PLATFORM_ADAPTER_MANIFEST_INVALID',
    );
    const summary = platformAdapterContractSummary();
    assert.equal(summary.version, 1);
    assert.equal(summary.executionWriteEnabled, false);
    assert.ok(summary.families.includes('mini-program'));
  });
});
