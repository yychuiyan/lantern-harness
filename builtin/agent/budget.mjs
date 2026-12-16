import crypto from 'node:crypto';

export const AGENT_BUDGET_VERSION = 1;
export const DEFAULT_AGENT_BUDGET = Object.freeze({
  maxRounds: 60,
  maxTools: 160,
  maxElapsedMs: 15 * 60 * 1000,
  maxRepeatedActions: 3,
  maxTokens: 200_000,
  maxEstimatedCost: 0,
  maxToolErrors: 6,
});

function limit(value, fallback, min = 1, max = 10_000) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(number)));
}

export function createAgentBudget(options = {}, now = Date.now()) {
  return {
    version: AGENT_BUDGET_VERSION,
    limits: {
      maxRounds: limit(options.maxRounds, DEFAULT_AGENT_BUDGET.maxRounds, 1, 200),
      maxTools: limit(options.maxTools, DEFAULT_AGENT_BUDGET.maxTools, 1, 2000),
      maxElapsedMs: limit(
        options.maxElapsedMs,
        DEFAULT_AGENT_BUDGET.maxElapsedMs,
        1000,
        24 * 60 * 60 * 1000,
      ),
      maxRepeatedActions: limit(
        options.maxRepeatedActions,
        DEFAULT_AGENT_BUDGET.maxRepeatedActions,
        1,
        20,
      ),
      maxTokens: limit(options.maxTokens, DEFAULT_AGENT_BUDGET.maxTokens, 100, 100_000_000),
      maxEstimatedCost: Math.max(
        0,
        Number.isFinite(Number(options.maxEstimatedCost))
          ? Number(options.maxEstimatedCost)
          : DEFAULT_AGENT_BUDGET.maxEstimatedCost,
      ),
      maxToolErrors: limit(options.maxToolErrors, DEFAULT_AGENT_BUDGET.maxToolErrors, 1, 100),
    },
    pricing: {
      inputPerMillion: Math.max(0, Number(options.inputCostPerMillion) || 0),
      outputPerMillion: Math.max(0, Number(options.outputCostPerMillion) || 0),
    },
    startedAt: Number(now) || Date.now(),
    rounds: 0,
    tools: 0,
    lastActionKey: '',
    repeatedActions: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCost: 0,
    consecutiveToolErrors: 0,
    stopReason: '',
  };
}

export function restoreAgentBudget(options = {}, snapshot = null, now = Date.now()) {
  const state = createAgentBudget(options, snapshot?.startedAt || now);
  if (!snapshot || snapshot.version !== AGENT_BUDGET_VERSION) return state;
  state.rounds = Math.max(0, Number(snapshot.used?.rounds) || 0);
  state.tools = Math.max(0, Number(snapshot.used?.tools) || 0);
  state.repeatedActions = Math.max(0, Number(snapshot.used?.repeatedActions) || 0);
  state.inputTokens = Math.max(0, Number(snapshot.used?.inputTokens) || 0);
  state.outputTokens = Math.max(0, Number(snapshot.used?.outputTokens) || 0);
  state.estimatedCost = Math.max(0, Number(snapshot.used?.estimatedCost) || 0);
  state.consecutiveToolErrors = Math.max(0, Number(snapshot.used?.consecutiveToolErrors) || 0);
  state.lastActionKey = String(snapshot.lastActionKey || '');
  state.stopReason = '';
  return state;
}

function stop(state, code, message) {
  if (!state.stopReason) state.stopReason = message;
  return { ok: false, code, message, snapshot: agentBudgetSnapshot(state) };
}

export function beforeAgentRound(state, now = Date.now()) {
  if (state.stopReason) return stop(state, 'stopped', state.stopReason);
  if (Number(now) - state.startedAt > state.limits.maxElapsedMs) {
    return stop(state, 'time_limit', '达到 Agent 运行时间预算');
  }
  if (state.rounds + 1 > state.limits.maxRounds) {
    return stop(state, 'round_limit', '达到 Agent 模型轮次预算');
  }
  state.rounds += 1;
  return { ok: true, snapshot: agentBudgetSnapshot(state, now) };
}

export function checkAgentBudgetDeadline(state, now = Date.now()) {
  if (state.stopReason) return stop(state, 'stopped', state.stopReason);
  if (Number(now) - state.startedAt > state.limits.maxElapsedMs) {
    return stop(state, 'time_limit', '达到 Agent 运行时间预算');
  }
  return { ok: true, snapshot: agentBudgetSnapshot(state, now) };
}

function actionKey(name, args) {
  const selected = {
    name,
    action: args?.action,
    ref: args?.ref,
    targetRef: args?.targetRef,
    pageId: args?.pageId,
    frameRef: args?.frameRef,
    key: args?.key,
    values: args?.values,
    files: Array.isArray(args?.files) ? args.files.map((item) => String(item)) : undefined,
    text: typeof args?.text === 'string' ? args.text : undefined,
    value: typeof args?.value === 'string' ? args.value : undefined,
  };
  return crypto.createHash('sha256').update(JSON.stringify(selected)).digest('hex');
}

export function beforeAgentTool(state, name, args = {}, now = Date.now()) {
  if (state.stopReason) return stop(state, 'stopped', state.stopReason);
  if (Number(now) - state.startedAt > state.limits.maxElapsedMs) {
    return stop(state, 'time_limit', '达到 Agent 运行时间预算');
  }
  if (state.tools + 1 > state.limits.maxTools) {
    return stop(state, 'tool_limit', '达到 Agent 工具调用预算');
  }
  const key = actionKey(name, args);
  state.repeatedActions = key === state.lastActionKey ? state.repeatedActions + 1 : 1;
  state.lastActionKey = key;
  if (state.repeatedActions > state.limits.maxRepeatedActions) {
    return stop(state, 'repeat_limit', '连续重复相同动作超过预算');
  }
  state.tools += 1;
  return { ok: true, snapshot: agentBudgetSnapshot(state, now) };
}

export function recordAgentUsage(state, usage = {}, now = Date.now()) {
  const input = Math.max(0, Number(usage.prompt_tokens ?? usage.input_tokens) || 0);
  const output = Math.max(0, Number(usage.completion_tokens ?? usage.output_tokens) || 0);
  state.inputTokens += input;
  state.outputTokens += output;
  state.estimatedCost +=
    (input / 1_000_000) * state.pricing.inputPerMillion +
    (output / 1_000_000) * state.pricing.outputPerMillion;
  if (state.inputTokens + state.outputTokens > state.limits.maxTokens) {
    return stop(state, 'token_limit', '达到 Agent Token 预算');
  }
  if (state.limits.maxEstimatedCost > 0 && state.estimatedCost > state.limits.maxEstimatedCost) {
    return stop(state, 'cost_limit', '达到 Agent 估算费用预算');
  }
  return { ok: true, snapshot: agentBudgetSnapshot(state, now) };
}

export function recordAgentToolSuccess(state) {
  state.consecutiveToolErrors = 0;
}

export function recordAgentToolFailure(state, now = Date.now()) {
  state.consecutiveToolErrors += 1;
  if (state.consecutiveToolErrors > state.limits.maxToolErrors) {
    return stop(state, 'error_limit', '连续工具失败超过预算');
  }
  return { ok: true, snapshot: agentBudgetSnapshot(state, now) };
}

export function agentBudgetSnapshot(state, now = Date.now()) {
  return {
    version: state.version,
    startedAt: state.startedAt,
    lastActionKey: state.lastActionKey || '',
    limits: { ...state.limits },
    pricing: { ...state.pricing },
    used: {
      rounds: state.rounds,
      tools: state.tools,
      elapsedMs: Math.max(0, Number(now) - state.startedAt),
      repeatedActions: state.repeatedActions,
      inputTokens: state.inputTokens,
      outputTokens: state.outputTokens,
      estimatedCost: Number(state.estimatedCost.toFixed(6)),
      consecutiveToolErrors: state.consecutiveToolErrors,
    },
    stopReason: state.stopReason || '',
  };
}
