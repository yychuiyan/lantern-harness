import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  AUTOMATION_CONTRACT_VERSION,
  STEP_ACTIONS,
  automationContractSummary,
} from '../../lh-plugins/uiauto-explorer/contracts.mjs';
import {
  STEP_ACTIONS as IR_STEP_ACTIONS,
  normalizeIr,
  normalizeLocator,
} from '../../lh-plugins/uiauto-explorer/ir.mjs';
import { buildLocator } from '../../lh-plugins/uiauto-explorer/locators.mjs';

describe('自动化探索契约', () => {
  it('步骤归一化和定位器校验消费同一份版本化契约', () => {
    const summary = automationContractSummary();
    assert.equal(AUTOMATION_CONTRACT_VERSION, 1);
    assert.deepEqual(summary.actions, [...STEP_ACTIONS]);
    assert.deepEqual(IR_STEP_ACTIONS, STEP_ACTIONS);
    assert.equal(
      summary.runtimeActions.some(
        (item: { name: string; risk: string }) =>
          item.name === 'upload' && item.risk === 'file-read',
      ),
      true,
    );
    assert.deepEqual(summary.locatorKinds, [
      'testid',
      'role',
      'label',
      'placeholder',
      'text',
      'attr',
      'css',
    ]);
    assert.equal(normalizeLocator({ kind: 'role', role: 'button', name: '保存' })?.kind, 'role');
    assert.equal(normalizeLocator({ kind: 'xpath', value: '//button' }), null);

    const ir = normalizeIr({
      steps: [{ action: 'not-in-contract', url: '/' }],
    });
    assert.equal(ir.steps.length, 0);
    assert.throws(
      () => buildLocator({}, { kind: 'xpath', value: '//button' }),
      /不支持的定位器类型/,
    );
  });
});
