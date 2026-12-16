import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { classifyRecoverySignal } from '../../builtin/agent/recovery.mjs';

describe('Agent 异常恢复分类', () => {
  it('区分对话框、登录失效、慢加载、旧引用、空页和普通工具错误', () => {
    assert.equal(
      classifyRecoverySignal({ output: { dialogs: [{ type: 'alert' }] } })?.code,
      'dialog_handled',
    );
    const login = classifyRecoverySignal({ error: 'HTTP 401 Unauthorized: 登录失效' });
    assert.equal(login?.code, 'login_required');
    assert.equal(login?.blocking, true);
    assert.equal(classifyRecoverySignal({ error: '等待超时 timed out' })?.code, 'slow_loading');
    assert.equal(
      classifyRecoverySignal({
        output: { url: 'https://example.test/rejected' },
        previousUrl: 'https://example.test/form',
      })?.code,
      'flow_changed',
    );
    assert.equal(
      classifyRecoverySignal({ error: 'ref e3 已失效，元素不在页面上' })?.code,
      'stale_observation',
    );
    assert.equal(classifyRecoverySignal({ output: { count: 0 } })?.code, 'empty_page');
    assert.equal(
      classifyRecoverySignal({ name: 'click', error: '元素不可见' })?.code,
      'tool_error',
    );
    assert.equal(classifyRecoverySignal({ output: { ok: true, count: 3 } }), null);
  });
});
