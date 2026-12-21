import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveUpdateTarget, type UpdateInfo } from './update';

function info(overrides: Partial<UpdateInfo> = {}): UpdateInfo {
  return {
    ok: true,
    current: '0.2.53',
    latest: '0.2.54',
    hasUpdate: true,
    mode: 'global',
    pm: 'npm',
    registry: 'https://registry.npmjs.org/',
    checkedAt: '2026-12-20T00:00:00.000Z',
    error: '',
    status: null,
    logPath: '',
    ...overrides,
  };
}

describe('resolveUpdateTarget', () => {
  it('旧状态把当前版本当成安装目标时，改用已知最新版本', () => {
    assert.equal(
      resolveUpdateTarget(
        info({
          status: {
            phase: 'installing',
            from: '0.2.52',
            to: '0.2.53',
            startedAt: '',
            finishedAt: '',
            error: '',
          },
        }),
      ),
      '0.2.54',
    );
  });

  it('正常更新继续展示本次安装目标，并去掉 v 前缀', () => {
    assert.equal(
      resolveUpdateTarget(
        info({
          current: '0.2.52',
          latest: '0.2.54',
          status: {
            phase: 'downloading',
            from: '0.2.52',
            to: 'v0.2.53',
            startedAt: '',
            finishedAt: '',
            error: '',
          },
        }),
      ),
      '0.2.53',
    );
  });

  it('没有更新状态时直接使用最新版本', () => {
    assert.equal(resolveUpdateTarget(info()), '0.2.54');
    assert.equal(resolveUpdateTarget(null), '');
  });
});
