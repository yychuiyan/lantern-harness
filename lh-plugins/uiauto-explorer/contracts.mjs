/**
 * UI 自动化探索的跨层契约。
 *
 * 步骤、定位器、观测、资源与运行状态分别带版本；步骤归一化和定位器校验
 * 共同消费这里的声明，避免各层各自维护一套枚举。
 */
export const AUTOMATION_CONTRACT_VERSION = 1;

export const STEP_ACTIONS = Object.freeze([
  'goto',
  'click',
  'fill',
  'select',
  'press',
  'hover',
  'expect',
  'expectUrl',
  'wait',
  'screenshot',
]);

export const ACTION_LOCATOR_REQUIRED = Object.freeze([
  'click',
  'fill',
  'select',
  'press',
  'hover',
  'expect',
]);

export const LOCATOR_KINDS = Object.freeze([
  'testid',
  'role',
  'label',
  'placeholder',
  'text',
  'attr',
  'css',
]);

export const EXPLORATION_RUN_STATES = Object.freeze([
  'draft',
  'exploring',
  'verified',
  'failed',
  'written',
]);

export function automationContractSummary() {
  return {
    version: AUTOMATION_CONTRACT_VERSION,
    actions: [...STEP_ACTIONS],
    locatorRequiredActions: [...ACTION_LOCATOR_REQUIRED],
    locatorKinds: [...LOCATOR_KINDS],
    runStates: [...EXPLORATION_RUN_STATES],
  };
}
