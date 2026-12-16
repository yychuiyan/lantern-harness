/**
 * UI 自动化探索的跨层契约。
 *
 * 步骤、定位器、观测、资源与运行状态分别带版本；新增动作只能先扩展动作注册表，
 * 再由步骤归一化、定位器校验、执行器和出码共同消费。
 */
import {
  ACTION_CONTRACT_VERSION,
  ACTIONS,
  GENERATED_ACTION_NAMES,
  GENERATED_LOCATOR_REQUIRED_ACTIONS,
  RUNTIME_ACTION_NAMES,
} from './actions.mjs';

export const AUTOMATION_CONTRACT_VERSION = 1;

export const STEP_ACTIONS = GENERATED_ACTION_NAMES;
export const ACTION_LOCATOR_REQUIRED = GENERATED_LOCATOR_REQUIRED_ACTIONS;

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
    actionVersion: ACTION_CONTRACT_VERSION,
    actions: [...STEP_ACTIONS],
    runtimeActions: RUNTIME_ACTION_NAMES.map((name) => ({
      name,
      risk: ACTIONS[name].risk,
      generated: ACTIONS[name].generated,
      locatorRequired: ACTIONS[name].locatorRequired,
    })),
    locatorKinds: [...LOCATOR_KINDS],
    runStates: [...EXPLORATION_RUN_STATES],
  };
}
