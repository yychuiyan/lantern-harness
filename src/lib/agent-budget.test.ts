import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  agentBudgetSnapshot,
  beforeAgentRound,
  beforeAgentTool,
  checkAgentBudgetDeadline,
  createAgentBudget,
  recordAgentToolFailure,
  recordAgentToolSuccess,
  recordAgentUsage,
  restoreAgentBudget,
} from '../../builtin/agent/budget.mjs';

const errorCode = (result: unknown) => (result as { code?: string }).code;

describe('Agent 预算', () => {
  it('限制模型轮次、工具数、时间和连续重复动作', () => {
    const state = createAgentBudget(
      { maxRounds: 2, maxTools: 3, maxElapsedMs: 1000, maxRepeatedActions: 2 },
      1000,
    );
    assert.equal(beforeAgentRound(state, 1100).ok, true);
    assert.equal(beforeAgentRound(state, 1200).ok, true);
    assert.equal(errorCode(beforeAgentRound(state, 1300)), 'round_limit');

    const tools = createAgentBudget({ maxTools: 3, maxRepeatedActions: 2 }, 1000);
    assert.equal(beforeAgentTool(tools, 'click', { ref: 'e1' }, 1100).ok, true);
    assert.equal(beforeAgentTool(tools, 'click', { ref: 'e2' }, 1200).ok, true);
    assert.equal(beforeAgentTool(tools, 'click', { ref: 'e3' }, 1300).ok, true);
    assert.equal(errorCode(beforeAgentTool(tools, 'click', { ref: 'e4' }, 1400)), 'tool_limit');

    const repeated = createAgentBudget({ maxTools: 20, maxRepeatedActions: 2 }, 1000);
    assert.equal(beforeAgentTool(repeated, 'click', { ref: 'e1' }, 1100).ok, true);
    assert.equal(beforeAgentTool(repeated, 'click', { ref: 'e1' }, 1200).ok, true);
    assert.equal(
      errorCode(beforeAgentTool(repeated, 'click', { ref: 'e1' }, 1300)),
      'repeat_limit',
    );

    const timed = createAgentBudget({ maxElapsedMs: 1000, maxTools: 20 }, 1000);
    assert.equal(errorCode(beforeAgentTool(timed, 'click', { ref: 'e1' }, 2101)), 'time_limit');
    assert.equal(
      errorCode(checkAgentBudgetDeadline(createAgentBudget({ maxElapsedMs: 1000 }, 1000), 2101)),
      'time_limit',
    );
  });

  it('快照只暴露计数和限制，不暴露动作参数或输入值', () => {
    const state = createAgentBudget({ maxTools: 5 }, 1000);
    beforeAgentTool(state, 'fill', { ref: 'e1', text: 'secret-password' }, 1100);
    const snapshot = agentBudgetSnapshot(state, 1200);
    assert.equal(snapshot.used.tools, 1);
    assert.equal(JSON.stringify(snapshot).includes('secret-password'), false);
    assert.equal(snapshot.limits.maxTools, 5);
  });

  it('暂停后从检查点恢复时沿用已用轮次、工具数和时间起点', () => {
    const original = createAgentBudget({ maxRounds: 5, maxTools: 10, maxElapsedMs: 10_000 }, 1000);
    beforeAgentRound(original, 1100);
    beforeAgentTool(original, 'click', { ref: 'e1' }, 1200);
    const snapshot = agentBudgetSnapshot(original, 1300);
    const restored = restoreAgentBudget(
      { maxRounds: 5, maxTools: 10, maxElapsedMs: 10_000 },
      snapshot,
      5000,
    );
    assert.equal(restored.rounds, 1);
    assert.equal(restored.tools, 1);
    assert.equal(agentBudgetSnapshot(restored, 5000).used.elapsedMs, 4000);
    assert.equal(restored.startedAt, 1000);
  });

  it('按真实 Token 用量估算费用，并在连续工具失败超限时停止', () => {
    const tokenBudget = createAgentBudget({ maxTokens: 1000, maxEstimatedCost: 0.01 }, 1000);
    assert.equal(
      recordAgentUsage(tokenBudget, { prompt_tokens: 600, completion_tokens: 401 }, 1100).code,
      'token_limit',
    );

    const costBudget = createAgentBudget(
      {
        maxTokens: 100_000,
        maxEstimatedCost: 0.001,
        inputCostPerMillion: 1000,
        outputCostPerMillion: 2000,
      },
      1000,
    );
    assert.equal(
      recordAgentUsage(costBudget, { prompt_tokens: 1001, completion_tokens: 0 }, 1100).code,
      'cost_limit',
    );

    const errors = createAgentBudget({ maxToolErrors: 2 }, 1000);
    assert.equal(recordAgentToolFailure(errors, 1100).ok, true);
    assert.equal(recordAgentToolFailure(errors, 1200).ok, true);
    recordAgentToolSuccess(errors);
    assert.equal(recordAgentToolFailure(errors, 1300).ok, true);
    assert.equal(recordAgentToolFailure(errors, 1400).ok, true);
    assert.equal(recordAgentToolFailure(errors, 1500).code, 'error_limit');
  });
});
