import { caseContentFingerprint, recordManualVerification } from './assets.mjs';
import { assertTargetUrl, assessExecutionEvidence } from '../../builtin/case-workflow-contract.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getUserConfigDir } from '../../cli/user-config.mjs';
import { guardCredentialExecution } from '../credential-governance/service.mjs';
import { resolveModelForSpace } from '../lh-config.mjs';
import { readPluginPrompt } from '../plugin-prompts.mjs';
import {
  callExplorer,
  hasExplorer,
  startExplorer,
  stopExplorer,
} from '../uiauto-explorer/sessions.mjs';
import { saveObservation } from '../uiauto-explorer/observations.mjs';
import { CASE_EXECUTION_PROMPT_FILE } from '../case-execution-prompt.mjs';
import { EXECUTION_STATUSES, applyCaseExecutionResult, loadCaseDocument } from './files.mjs';
import { buildRunTrajectory } from './trajectory.mjs';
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
import { classifyRecoverySignal } from '../../builtin/agent/recovery.mjs';
import {
  createNetworkRuleSet,
  serializeNetworkRuleSet,
} from '../../builtin/oracle/network-mocks.mjs';
import { cleanupRunFixtures, normalizeRunFixtureIds } from '../../builtin/oracle/run-fixtures.mjs';
import {
  AGENT_PROMPT_VERSION,
  AGENT_RUNTIME_VERSION,
  createRunManifest,
} from '../../builtin/trace/run-manifest.mjs';

const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PACKAGE_META = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
const MODEL_TIMEOUT_MS = 90_000;
const MODEL_HEARTBEAT_MS = 5_000;
const AI_RESULT_STATUSES = ['通过', '不通过', '阻塞', '跳过'];
const ACTIVE = new Map();
const AUTH_ACTIVE = new Map();
const CLIENTS = new Map();
const INTERRUPTED_FIXTURE_CLEANUPS = new Map();

const str = (value, max = 4000) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const now = () => new Date().toISOString();

function normalizeNetworkRules(value) {
  try {
    return serializeNetworkRuleSet(createNetworkRuleSet(value || []));
  } catch (error) {
    throw Object.assign(
      new Error(`网络模拟规则不合法：${error instanceof Error ? error.message : String(error)}`),
      { statusCode: 400 },
    );
  }
}

export const caseExecutionRoot = (root) => path.join(root, '.lantern', 'local', 'case-execution');

const runsDir = (root) => path.join(caseExecutionRoot(root), 'runs');
const runPath = (root, runId) => path.join(runsDir(root), `${runId}.json`);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function safeId(value) {
  const id = str(value, 80);
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw Object.assign(new Error('执行编号无效'), { statusCode: 400 });
  }
  return id;
}

function targetUrl(value) {
  let url;
  try {
    url = new URL(str(value, 2000));
  } catch {
    throw Object.assign(new Error('请填写有效的 HTTP / HTTPS 测试地址'), { statusCode: 400 });
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw Object.assign(new Error('测试地址必须是有效的 HTTP / HTTPS 地址'), {
      statusCode: 400,
    });
  }
  return url.href;
}

function authRoot() {
  return path.join(getUserConfigDir(), 'case-execution', 'auth');
}

function authKey(root, url) {
  const space = crypto.createHash('sha256').update(path.resolve(root)).digest('hex');
  const origin = crypto.createHash('sha256').update(new URL(url).origin).digest('hex');
  return path.join(authRoot(), space, `${origin}.json`);
}

function savedAuthPath(root, url) {
  const file = authKey(root, url);
  return fs.existsSync(file) ? file : '';
}

function normalizeResult(raw) {
  const status = AI_RESULT_STATUSES.includes(str(raw?.status, 20)) ? str(raw?.status, 20) : '阻塞';
  return {
    status,
    actualResult: str(raw?.actualResult ?? raw?.actual_result, 30000),
    rationale: str(raw?.rationale, 12000),
    unverified: Array.isArray(raw?.unverified)
      ? raw.unverified
          .map((item) => str(item, 1000))
          .filter(Boolean)
          .slice(0, 100)
      : [],
    blocker: str(raw?.blocker, 4000),
    stepResults: Array.isArray(raw?.stepResults)
      ? raw.stepResults
          .slice(0, 100)
          .map((item) => ({
            expected: str(item?.expected, 4000),
            actual: str(item?.actual, 4000),
            passed: item?.passed === true,
            evidence: str(item?.evidence, 2000),
          }))
          .filter((item) => item.expected || item.actual || item.evidence)
      : [],
  };
}

function emptyRun({ casePath, rowIndex, caseData, fileHash, target, authPath }) {
  const at = now();
  return {
    version: 1,
    id: crypto.randomUUID(),
    casePath,
    rowIndex,
    case: caseData,
    fileHash,
    target: {
      url: target,
      authPath: authPath || '',
    },
    fixtureIds: [],
    fixtureCleanup: null,
    status: 'idle',
    runId: '',
    seq: 0,
    events: [],
    progress: {
      label: '等待执行',
      elapsedSeconds: 0,
      toolCount: 0,
    },
    result: null,
    confirmed: null,
    error: '',
    createdAt: at,
    updatedAt: at,
  };
}

function emptyGoalRun({ goal, target, authPath }) {
  const at = now();
  return {
    version: 1,
    kind: 'goal',
    id: crypto.randomUUID(),
    goal,
    target: {
      url: target,
      authPath: authPath || '',
    },
    fixtureIds: [],
    fixtureCleanup: null,
    replayContext: null,
    status: 'idle',
    runId: '',
    seq: 0,
    events: [],
    progress: {
      label: '等待执行',
      elapsedSeconds: 0,
      toolCount: 0,
    },
    result: null,
    confirmed: null,
    error: '',
    createdAt: at,
    updatedAt: at,
  };
}

function publicRun(run) {
  return {
    ...run,
    target: { ...run.target, authPath: run.target.authPath ? '[local]' : '' },
  };
}

function normalizeBudget(raw) {
  return raw && typeof raw === 'object'
    ? {
        maxRounds: Number(raw.maxRounds) || undefined,
        maxTools: Number(raw.maxTools) || undefined,
        maxElapsedMs: Number(raw.maxElapsedMs) || undefined,
        maxRepeatedActions: Number(raw.maxRepeatedActions) || undefined,
        maxTokens: Number(raw.maxTokens) || undefined,
        maxToolErrors: Number(raw.maxToolErrors) || undefined,
        maxEstimatedCost: raw.maxEstimatedCost == null ? undefined : Number(raw.maxEstimatedCost),
        inputCostPerMillion:
          raw.inputCostPerMillion == null ? undefined : Number(raw.inputCostPerMillion),
        outputCostPerMillion:
          raw.outputCostPerMillion == null ? undefined : Number(raw.outputCostPerMillion),
      }
    : {};
}

function appendEvent(run, event, root) {
  run.seq += 1;
  const item = {
    id: crypto.randomUUID(),
    seq: run.seq,
    at: now(),
    ...event,
  };
  run.events.push(item);
  run.events = run.events.slice(-800);
  run.updatedAt = now();
  for (const res of CLIENTS.get(`${root}\0${run.id}`) || []) {
    if (res.destroyed || res.writableEnded) continue;
    res.write(`data: ${JSON.stringify(item)}\n\n`);
  }
  return item;
}

async function cleanupRunFixtureData(root, run, reason) {
  if (!Array.isArray(run.fixtureIds) || run.fixtureIds.length === 0) return null;
  if (run.fixtureCleanup) return run.fixtureCleanup;
  let cleanup;
  try {
    cleanup = await cleanupRunFixtures({ root, run, reason });
  } catch (error) {
    cleanup = {
      version: 1,
      status: 'cleanup_failed',
      clean: false,
      reason: String(reason || 'completed'),
      fixtureIds: [...run.fixtureIds],
      items: [],
      unresolved: run.fixtureIds.length,
      error: String(error?.message || error).slice(0, 1000),
      startedAt: now(),
      finishedAt: now(),
    };
  }
  run.fixtureCleanup = cleanup;
  const codes = [
    ...new Set(
      (cleanup.items || [])
        .flatMap((item) => (Array.isArray(item.warnings) ? item.warnings : []))
        .map((warning) => String(warning?.code || ''))
        .filter(Boolean),
    ),
  ].slice(0, 20);
  appendEvent(
    run,
    {
      type: 'fixture.cleanup',
      title: cleanup.clean ? '测试数据已清理' : '测试数据清理失败',
      detail: cleanup.clean
        ? `已清理 ${run.fixtureIds.length} 组夹具`
        : `仍有 ${Number(cleanup.unresolved) || 0} 项未清理，请查看 fixtureCleanup`,
      status: cleanup.clean ? 'done' : 'error',
      cleanupReason: cleanup.reason || reason,
      fixtureIds: [...run.fixtureIds],
      unresolved: Number(cleanup.unresolved) || 0,
      warningCodes: codes,
    },
    root,
  );
  return cleanup;
}

function scheduleInterruptedFixtureCleanup(root, run) {
  if (!Array.isArray(run.fixtureIds) || run.fixtureIds.length === 0 || run.fixtureCleanup) return;
  const key = `${root}\0${run.id}`;
  if (INTERRUPTED_FIXTURE_CLEANUPS.has(key)) return;
  const task = cleanupRunFixtureData(root, run, 'interrupted')
    .then(() => saveRun(root, run))
    .catch((error) => {
      run.fixtureCleanup = {
        version: 1,
        status: 'cleanup_failed',
        clean: false,
        reason: 'interrupted',
        fixtureIds: [...run.fixtureIds],
        items: [],
        unresolved: run.fixtureIds.length,
        error: String(error?.message || error).slice(0, 1000),
        startedAt: now(),
        finishedAt: now(),
      };
      saveRun(root, run);
    })
    .finally(() => {
      if (INTERRUPTED_FIXTURE_CLEANUPS.get(key) === task) {
        INTERRUPTED_FIXTURE_CLEANUPS.delete(key);
      }
    });
  INTERRUPTED_FIXTURE_CLEANUPS.set(key, task);
}

function saveRun(root, run) {
  run.updatedAt = now();
  writeJson(runPath(root, run.id), run);
}

function loadRun(root, runId) {
  const run = readJson(runPath(root, safeId(runId)), null);
  if (!run) throw Object.assign(new Error('执行记录不存在'), { statusCode: 404 });
  if (run.status === 'running' && !ACTIVE.has(`${root}\0${run.id}`)) {
    run.status = 'interrupted';
    run.error = '服务重启导致执行中断，请重新执行或手动记录结果';
    appendEvent(run, { type: 'error', title: '执行中断', detail: run.error }, root);
    saveRun(root, run);
    scheduleInterruptedFixtureCleanup(root, run);
  }
  return run;
}

function listRuns(root, casePath = '') {
  if (!fs.existsSync(runsDir(root))) return [];
  return fs
    .readdirSync(runsDir(root))
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJson(path.join(runsDir(root), name), null))
    .filter(Boolean)
    .filter((run) => !casePath || run.casePath === casePath)
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
    .slice(0, 200)
    .map((run) => publicRun(loadRun(root, run.id)));
}

export function recoverInterruptedRuns(root) {
  if (!fs.existsSync(runsDir(root))) return 0;
  let recovered = 0;
  for (const name of fs.readdirSync(runsDir(root))) {
    if (!name.endsWith('.json')) continue;
    const runId = name.slice(0, -5);
    const saved = readJson(path.join(runsDir(root), name), null);
    if (!saved || saved.status !== 'running' || ACTIVE.has(`${root}\0${saved.id}`)) continue;
    loadRun(root, runId);
    recovered += 1;
  }
  return recovered;
}

function findRunByIdempotencyKey(root, key) {
  if (!key || !fs.existsSync(runsDir(root))) return null;
  for (const name of fs.readdirSync(runsDir(root))) {
    if (!name.endsWith('.json')) continue;
    const run = readJson(path.join(runsDir(root), name), null);
    if (run?.idempotencyKey === key) return run;
  }
  return null;
}

function shotsDir(root, runId) {
  return path.join(caseExecutionRoot(root), 'shots', runId);
}

function clip(value, max = 12000) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}\n...（已截断）` : text;
}

const TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'case_browser_open',
      description: '打开当前测试目标地址。第一次执行必须先调用。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '默认使用任务目标；可传相对路径' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'case_browser_snapshot',
      description: '读取当前页面可交互元素快照，ref 只在本页有效。',
      parameters: {
        type: 'object',
        properties: {
          depth: { type: 'number' },
          targetRef: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'case_browser_click',
      description: '点击页面元素，成功后自动返回新快照。',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['ref'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'case_browser_fill',
      description: '清空并填写输入框。',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          text: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['ref', 'text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'case_browser_select',
      description: '选择下拉选项。',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          value: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['ref', 'value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'case_browser_press',
      description: '按键盘按键。',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          ref: { type: 'string' },
        },
        required: ['key'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'case_browser_hover',
      description: '悬停到页面元素。',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['ref'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'case_browser_wait',
      description: '等待页面出现指定文案或等待指定毫秒。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          ms: { type: 'number' },
          timeout: { type: 'number' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'case_browser_screenshot',
      description: '保存当前页面截图作为执行证据。',
      parameters: {
        type: 'object',
        properties: { label: { type: 'string' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'case_browser_console',
      description: '读取当前页面控制台错误、警告和 pageerror。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'case_browser_network',
      description: '读取最近失败的网络请求。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'case_locator_probe',
      description: '把当前页面 ref 解析为唯一、可写入脚本的用户语义定位器。',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['ref'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'case_browser_expect',
      description: '验证当前 ref 对应元素可见、隐藏或包含指定文本；这是可核验断言。',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          text: { type: 'string' },
          state: { type: 'string', enum: ['visible', 'hidden'] },
          note: { type: 'string' },
        },
        required: ['ref'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish_case_execution',
      description: '提交本条用例的最终执行结论。完成所有可执行步骤后必须调用。',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: AI_RESULT_STATUSES },
          actualResult: { type: 'string' },
          rationale: { type: 'string' },
          unverified: { type: 'array', items: { type: 'string' } },
          blocker: { type: 'string' },
          stepResults: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                expected: { type: 'string' },
                actual: { type: 'string' },
                passed: { type: 'boolean' },
                evidence: { type: 'string' },
              },
            },
          },
        },
        required: ['status', 'actualResult', 'rationale'],
      },
    },
  },
];

const FINISH_TOOL = TOOL_DEFS.find((item) => item.function.name === 'finish_case_execution');
TOOL_DEFS.push({
  type: 'function',
  function: {
    ...FINISH_TOOL.function,
    name: 'finish_agent_run',
    description: '提交目标驱动 Agent 的最终执行结论；完成观察和必要操作后必须调用。',
  },
});

function modelMessages(skill, run) {
  if (run.kind === 'goal') {
    return [
      {
        role: 'system',
        content: `你是目标驱动的 Web 测试 Agent。目标地址：${run.target.url}
根据业务目标自行观察页面、决定下一步并持续验证，不要预设页面元素或固定步骤。
每次操作前先读取快照；页面变化、失败、弹窗或登录状态变化时重新观察后有限修正。
只有真实页面证据支持才能判定“通过”；无法验证时标记“阻塞”并说明原因。
最终必须调用 finish_agent_run。
安全边界：只操作已授权站点；验证码、支付、短信、系统原生窗口、文件选择器或不可逆高风险动作必须阻塞或请求人工接管。`,
      },
      {
        role: 'user',
        content: JSON.stringify({
          goal: run.goal,
          targetUrl: run.target.url,
          budget: run.budget || {},
        }),
      },
    ];
  }
  return [
    {
      role: 'system',
      content: `${skill}

当前任务只执行一条测试用例。目标地址：${run.target.url}
你可以使用提供的浏览器工具。每次操作前先读取快照，元素 ref 在页面变化后会失效。
只有真正观察到预期结果才能判定通过。最终必须调用 finish_case_execution。
安全边界：只操作当前目标站点；遇到验证码、登录墙、系统原生弹窗、文件选择器、支付、短信验证码或不可逆高风险动作时标记阻塞。`,
    },
    {
      role: 'user',
      content: JSON.stringify({
        case: run.case,
        targetUrl: run.target.url,
        requiredExecutionColumns: {
          status: true,
          actualResult: true,
        },
      }),
    },
  ];
}

async function callModel(settings, messages, signal) {
  const url = new URL(settings.baseURL.replace(/\/+$/, '') + '/chat/completions');
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: settings.model,
      messages,
      tools: TOOL_DEFS,
      tool_choice: 'auto',
      temperature: 0.1,
      stream: false,
    }),
    signal,
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 400);
    throw new Error(`模型请求失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`);
  }
  const data = await response.json();
  return {
    usage: data.usage || {},
    message: data.choices?.[0]?.message || {},
  };
}

async function executeTool(root, run, name, args, stepId = '') {
  if (name === 'case_browser_open') {
    const result = await callExplorer(run.id, 'open', {
      url: assertTargetUrl(
        str(args.url, 2000) || run.target.url,
        run.target.url,
        run.target.allowedOrigins || [],
      ),
      settle: 450,
    });
    return withExplorerObservation(root, run, result, stepId, {
      url: result.url,
      title: result.title,
      count: result.count,
      snapshot: clip(result.snapshot),
    });
  }
  if (name === 'case_browser_snapshot') {
    const result = await callExplorer(run.id, 'snapshot', {
      depth: Number(args.depth) || 7,
      targetRef: str(args.targetRef, 40),
    });
    return withExplorerObservation(root, run, result, stepId, {
      url: result.url,
      title: result.title,
      count: result.count,
      snapshot: clip(result.snapshot),
    });
  }
  if (name === 'case_locator_probe') {
    const ref = str(args.ref, 40);
    if (!ref) throw new Error('缺少 ref');
    const result = await callExplorer(run.id, 'probe', { ref });
    appendEvent(
      run,
      {
        type: 'locator',
        title: '定位器绑定',
        stepId,
        ref,
        recommended: result.recommended || null,
        confidence: result.confidence || '',
        warning: result.warning || '',
      },
      root,
    );
    return {
      ok: true,
      ref,
      recommended: result.recommended || null,
      confidence: result.confidence || '',
      warning: result.warning || '',
    };
  }
  if (
    name === 'case_browser_click' ||
    name === 'case_browser_fill' ||
    name === 'case_browser_select' ||
    name === 'case_browser_hover'
  ) {
    const action = name.replace('case_browser_', '');
    const result = await callExplorer(
      run.id,
      'action',
      {
        action,
        ref: str(args.ref, 40),
        text: str(args.text, 8000),
        value: str(args.value, 8000),
        note: str(args.note, 200),
      },
      90_000,
    );
    return withExplorerObservation(root, run, result, stepId, {
      ok: true,
      url: result.url,
      snapshot: clip(result.snapshot, 9000),
      dialogs: result.dialogs || [],
      artifacts: result.artifacts || [],
      pages: result.pages || [],
    });
  }
  if (name === 'case_browser_press') {
    const result = await callExplorer(run.id, 'action', {
      action: 'press',
      ref: str(args.ref, 40),
      key: str(args.key, 40),
    });
    return withExplorerObservation(root, run, result, stepId, {
      ok: true,
      url: result.url,
      snapshot: clip(result.snapshot, 9000),
      dialogs: result.dialogs || [],
      pages: result.pages || [],
    });
  }
  if (name === 'case_browser_expect') {
    const state = str(args.state, 20) === 'hidden' ? 'hidden' : 'visible';
    const result = await callExplorer(
      run.id,
      'action',
      {
        action: 'expect',
        ref: str(args.ref, 40),
        text: str(args.text, 2000),
        state,
        note: str(args.note, 200),
      },
      90_000,
    );
    return withExplorerObservation(root, run, result, stepId, {
      ok: true,
      assertion: 'passed',
      url: result.url,
      snapshot: clip(result.snapshot, 9000),
    });
  }
  if (name === 'case_browser_wait') {
    const result = await callExplorer(
      run.id,
      'waitFor',
      {
        text: str(args.text, 200),
        ms: Number(args.ms) || 0,
        timeout: Math.min(60_000, Math.max(1000, Number(args.timeout) || 15_000)),
      },
      90_000,
    );
    return withExplorerObservation(root, run, result, stepId, {
      ok: true,
      url: result.url,
      snapshot: clip(result.snapshot, 9000),
      dialogs: result.dialogs || [],
      pages: result.pages || [],
    });
  }
  if (name === 'case_browser_screenshot') {
    const result = await callExplorer(run.id, 'screenshot', {
      label: str(args.label, 80) || `step-${run.progress.toolCount}`,
    });
    const url = `/__tb_case_run/runs/${encodeURIComponent(run.id)}/shots/${encodeURIComponent(result.file)}`;
    appendEvent(
      run,
      { type: 'screenshot', title: '执行截图', detail: result.file, url, stepId },
      root,
    );
    return { ok: true, file: result.file, url };
  }
  if (name === 'case_browser_console') {
    const result = await callExplorer(run.id, 'console', {});
    const messages = (result.messages || []).slice(-40);
    appendEvent(
      run,
      {
        type: 'console',
        title: '控制台检查',
        stepId,
        detail: `${messages.length} 条消息`,
        messageCount: messages.length,
        warningCount: messages.filter((item) => item.type === 'warning').length,
        errorCount: messages.filter((item) => item.type === 'error' || item.type === 'pageerror')
          .length,
      },
      root,
    );
    return { count: messages.length, messages };
  }
  if (name === 'case_browser_network') {
    const result = await callExplorer(run.id, 'network', {});
    const simulations = (result.simulations || []).slice(-40);
    appendEvent(
      run,
      {
        type: 'network',
        title: '网络检查',
        stepId,
        detail: `${result.requests?.length || 0} 条失败请求，${simulations.length} 条模拟决策`,
        requestCount: result.requests?.length || 0,
        simulationCount: simulations.length,
        simulated: result.simulationManifest?.simulated === true,
        matchedRules: [
          ...new Set(simulations.map((item) => String(item.matchedRuleId || '')).filter(Boolean)),
        ].slice(0, 20),
      },
      root,
    );
    return {
      count: result.requests?.length || 0,
      requests: (result.requests || []).slice(-40),
      simulations: (result.simulations || []).slice(-40),
      simulationManifest: result.simulationManifest || null,
    };
  }
  throw new Error(`未知工具：${name}`);
}

function updateCheckpoint(run, patch = {}) {
  const previous = run.checkpoint && typeof run.checkpoint === 'object' ? run.checkpoint : {};
  run.checkpoint = {
    version: 1,
    resumeCount: Number(previous.resumeCount) || 0,
    savedAt: now(),
    phase: str(patch.phase || previous.phase, 60),
    round: Number.isFinite(Number(patch.round)) ? Number(patch.round) : Number(previous.round) || 0,
    toolCount: Number(run.progress?.toolCount) || 0,
    lastUrl: str(patch.lastUrl || previous.lastUrl, 1000),
    lastAction: str(patch.lastAction || previous.lastAction, 300),
    handoffNote: str(patch.handoffNote ?? previous.handoffNote, 2000),
    budgetState: run.budgetState || previous.budgetState || null,
  };
}

function toolEventMeta(name, args = {}) {
  const text = typeof args.text === 'string' ? args.text : '';
  const value = typeof args.value === 'string' ? args.value : '';
  return {
    tool: name,
    action: str(args.action, 30),
    ref: str(args.ref, 40),
    key: str(args.key, 40),
    url: name === 'case_browser_open' ? str(args.url, 1000) : '',
    state: str(args.state, 20),
    textTemplate:
      text.includes('${') || ['case_browser_expect', 'case_browser_wait'].includes(name)
        ? str(text, 200)
        : '',
    valueTemplate: value.includes('${') ? str(value, 200) : '',
    inputKind: text ? (text.includes('${') ? 'env' : 'literal') : '',
  };
}

function toolRetryKey(name, args = {}) {
  return JSON.stringify({
    name,
    action: args.action || '',
    ref: args.ref || '',
    targetRef: args.targetRef || '',
    frameRef: args.frameRef || '',
    pageId: args.pageId || '',
    key: args.key || '',
    text: typeof args.text === 'string' ? args.text : '',
    value: typeof args.value === 'string' ? args.value : '',
  });
}

function withExplorerObservation(root, run, result, stepId, output) {
  try {
    const observation = saveObservation(caseExecutionRoot(root), run.id, result, {
      runId: run.id,
      stepId,
    });
    return {
      ...output,
      observationId: observation.id,
      observation,
    };
  } catch (error) {
    return {
      ...output,
      observationError: String(error?.message || error).slice(0, 300),
    };
  }
}

async function executeRun(root, run, skill, settings, signal, resume = false) {
  const active = ACTIVE.get(`${root}\0${run.id}`);
  try {
    const browserWasOpen = hasExplorer(run.id);
    run.status = 'running';
    saveRun(root, run);
    appendEvent(
      run,
      {
        type: 'status',
        title: resume ? '从检查点继续' : '开始执行',
        detail: run.case?.title || run.goal?.title || '目标驱动测试',
      },
      root,
    );
    fs.mkdirSync(caseExecutionRoot(root), { recursive: true });
    if (run.target.authPath && !fs.existsSync(run.target.authPath)) {
      throw new Error('目标登录态不存在，请先填写登录态文件或完成手动登录');
    }
    await startExplorer({
      baseDir: caseExecutionRoot(root),
      project: { dir: PACKAGE_ROOT },
      sessionId: run.id,
      baseURL: run.target.url,
      headed: true,
      storageState: run.target.authPath,
      allowedOrigins: [new URL(run.target.url).origin, ...(run.target.allowedOrigins || [])],
      networkRules: Array.isArray(run.networkRules) ? run.networkRules : [],
    });
    fs.mkdirSync(shotsDir(root, run.id), { recursive: true });
    const messages = modelMessages(skill, run);
    const finishToolName = run.kind === 'goal' ? 'finish_agent_run' : 'finish_case_execution';
    const startedAt = Date.now();
    const budget = resume
      ? restoreAgentBudget(run.budget || {}, run.budgetState || null, startedAt)
      : createAgentBudget(run.budget || {}, startedAt);
    run.budgetState = agentBudgetSnapshot(budget);
    if (resume && run.checkpoint) {
      const fromHandoff =
        browserWasOpen &&
        (run.checkpoint.phase === 'human_takeover' || Boolean(run.checkpoint.handoffNote));
      run.checkpoint.resumeCount = (Number(run.checkpoint.resumeCount) || 0) + 1;
      messages.push({
        role: 'user',
        content: `从检查点恢复（第 ${run.checkpoint.resumeCount} 次）。${
          fromHandoff
            ? '浏览器保持人工接管后的当前页面，不要先重新 open；直接 snapshot 核对当前状态。'
            : '浏览器会话已重新打开，请重新 open/snapshot 核对当前页面。'
        }上次页面：${run.checkpoint.lastUrl || run.target.url}；上次动作：${run.checkpoint.lastAction || '无'}${
          run.checkpoint.handoffNote ? `；人工接管备注：${run.checkpoint.handoffNote}` : ''
        }。不要假定旧 ref 或旧页面状态仍然有效。`,
      });
    }
    updateCheckpoint(run, {
      phase: resume ? 'resumed' : 'starting',
      round: budget.rounds,
      lastUrl: run.checkpoint?.lastUrl || run.target.url,
    });
    saveRun(root, run);
    let result = null;
    const failedToolKeys = new Set();
    while (!result) {
      if (signal.aborted) throw signal.reason || new Error('已停止');
      const budgetRound = beforeAgentRound(budget);
      if (!budgetRound.ok) {
        result = normalizeResult({
          status: '阻塞',
          actualResult: budgetRound.message,
          rationale: 'Agent 已达到配置的安全预算，停止继续尝试。',
          blocker: budgetRound.message,
        });
        run.budgetState = budgetRound.snapshot;
        appendEvent(
          run,
          {
            type: 'budget',
            title: '达到执行预算',
            detail: budgetRound.message,
            code: budgetRound.code,
          },
          root,
        );
        break;
      }
      run.budgetState = budgetRound.snapshot;
      const round = budget.rounds - 1;
      run.progress.elapsedSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      run.progress.label = `AI 正在执行（第 ${round + 1} 轮）`;
      updateCheckpoint(run, { phase: 'model', round: round + 1 });
      saveRun(root, run);
      const heartbeat = setInterval(() => {
        run.progress.elapsedSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        run.budgetState = agentBudgetSnapshot(budget);
        updateCheckpoint(run, { phase: 'model', round: round + 1 });
        run.progress.label = `AI 正在执行（已等待 ${run.progress.elapsedSeconds} 秒）`;
        appendEvent(
          run,
          {
            type: 'progress',
            title: run.progress.label,
            detail: `${run.progress.toolCount} 次工具调用`,
          },
          root,
        );
        saveRun(root, run);
      }, MODEL_HEARTBEAT_MS);
      let response;
      const modelStartedAt = Date.now();
      try {
        response = await callModel(settings, messages, signal);
      } finally {
        clearInterval(heartbeat);
      }
      const modelLatencyMs = Date.now() - modelStartedAt;
      const message = response.message || {};
      const usageBudget = recordAgentUsage(budget, response.usage || {});
      run.budgetState = usageBudget.snapshot;
      appendEvent(
        run,
        {
          type: 'model',
          title: `模型第 ${round + 1} 轮`,
          round: round + 1,
          latencyMs: modelLatencyMs,
          inputTokens: usageBudget.snapshot.used.inputTokens,
          outputTokens: usageBudget.snapshot.used.outputTokens,
          estimatedCost: usageBudget.snapshot.used.estimatedCost,
          toolCallCount: Array.isArray(message.tool_calls) ? message.tool_calls.length : 0,
        },
        root,
      );
      saveRun(root, run);
      if (!usageBudget.ok) {
        result = normalizeResult({
          status: '阻塞',
          actualResult: usageBudget.message,
          rationale: '模型消耗已达到 Token 或费用预算，不再继续执行。',
          blocker: usageBudget.message,
        });
        appendEvent(
          run,
          {
            type: 'budget',
            title: '达到用量预算',
            detail: usageBudget.message,
            code: usageBudget.code,
          },
          root,
        );
        saveRun(root, run);
        break;
      }
      const deadline = checkAgentBudgetDeadline(budget);
      run.budgetState = deadline.snapshot;
      if (!deadline.ok) {
        result = normalizeResult({
          status: '阻塞',
          actualResult: deadline.message,
          rationale: '模型返回时已超过 Agent 时间预算，不再执行后续动作。',
          blocker: deadline.message,
        });
        appendEvent(
          run,
          {
            type: 'budget',
            title: '达到时间预算',
            detail: deadline.message,
            code: deadline.code,
          },
          root,
        );
        break;
      }
      messages.push(message);
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      if (!toolCalls.length) {
        const content = str(message.content, 30000);
        if (content) {
          try {
            const parsed = JSON.parse(
              content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''),
            );
            result = normalizeResult(parsed);
            break;
          } catch {
            messages.push({
              role: 'user',
              content: `请继续执行；完成后必须调用 ${finishToolName}，不要只返回普通文本。`,
            });
            continue;
          }
        }
        messages.push({
          role: 'user',
          content: `请继续执行，并在完成时调用 ${finishToolName}。`,
        });
        continue;
      }
      for (const call of toolCalls) {
        if (signal.aborted) throw signal.reason || new Error('已停止');
        const name = str(call?.function?.name, 100);
        let args = {};
        try {
          args = JSON.parse(str(call?.function?.arguments, 20000) || '{}');
        } catch {
          messages.push({
            role: 'tool',
            tool_call_id: str(call?.id, 200),
            content: JSON.stringify({ error: '工具参数不是合法 JSON' }),
          });
          continue;
        }
        if (name === 'finish_case_execution' || name === 'finish_agent_run') {
          result = normalizeResult(args);
          messages.push({
            role: 'tool',
            tool_call_id: str(call?.id, 200),
            content: JSON.stringify({ ok: true, accepted: true }),
          });
          break;
        }
        const retryKey = toolRetryKey(name, args);
        const isRetry = failedToolKeys.has(retryKey);
        if (isRetry) {
          run.progress.retryCount = (Number(run.progress.retryCount) || 0) + 1;
        }
        const budgetTool = beforeAgentTool(budget, name, args);
        run.budgetState = budgetTool.snapshot;
        if (!budgetTool.ok) {
          result = normalizeResult({
            status: '阻塞',
            actualResult: budgetTool.message,
            rationale: 'Agent 已达到工具调用安全预算，停止重复或无界操作。',
            blocker: budgetTool.message,
          });
          appendEvent(
            run,
            {
              type: 'budget',
              title: '达到工具预算',
              detail: budgetTool.message,
              code: budgetTool.code,
            },
            root,
          );
          break;
        }
        run.progress.toolCount += 1;
        const stepId = `step_${String(run.progress.toolCount).padStart(4, '0')}`;
        const toolStartedAt = Date.now();
        appendEvent(
          run,
          {
            type: 'tool',
            title: name,
            detail: str(args.note, 300) || '执行浏览器操作',
            status: 'running',
            stepId,
            callId: str(call?.id, 200),
            retry: isRetry,
            ...toolEventMeta(name, args),
          },
          root,
        );
        try {
          const previousUrl = run.checkpoint?.lastUrl || '';
          const output = await executeTool(root, run, name, args, stepId);
          failedToolKeys.delete(retryKey);
          recordAgentToolSuccess(budget);
          run.budgetState = agentBudgetSnapshot(budget);
          if (output.assertion) {
            appendEvent(
              run,
              {
                type: 'assertion',
                title: name,
                detail: str(args.text, 500) || `状态：${str(args.state, 30) || 'visible'}`,
                status: output.assertion === 'passed' ? 'passed' : 'failed',
                stepId,
                ref: str(args.ref, 40),
              },
              root,
            );
          }
          if (output.snapshot) {
            const snapshot = String(output.snapshot)
              .replace(/(Bearer\s+)[A-Za-z0-9._~+\/=-]+/gi, '$1[已隐藏]')
              .replace(
                /((?:password|token|api[_-]?key|authorization)\s*[:=]\s*)[^\s,;]+/gi,
                '$1[已隐藏]',
              );
            appendEvent(
              run,
              {
                type: 'observation',
                title: '页面观察证据',
                url: output.url || '',
                stepId,
                observationId: output.observationId || '',
                detail: clip(snapshot, 12000),
              },
              root,
            );
          }
          messages.push({
            role: 'tool',
            tool_call_id: str(call?.id, 200),
            content: JSON.stringify(output),
          });
          const recovery = classifyRecoverySignal({
            name,
            output,
            previousUrl,
          });
          if (recovery) {
            appendEvent(
              run,
              {
                type: 'recovery',
                title: recovery.title,
                detail: recovery.instruction,
                code: recovery.code,
                stepId,
              },
              root,
            );
            messages.push({
              role: 'user',
              content: `【恢复建议】${recovery.title}：${recovery.instruction}`,
            });
          }
          appendEvent(
            run,
            {
              type: 'tool',
              title: name,
              detail: str(args.note, 300) || '已完成',
              status: 'done',
              stepId,
              callId: str(call?.id, 200),
              observationId: output.observationId || '',
              retry: isRetry,
              durationMs: Date.now() - toolStartedAt,
              ...toolEventMeta(name, args),
            },
            root,
          );
          updateCheckpoint(run, {
            phase: recovery?.requiresReobserve ? 'recovering' : 'observing',
            lastAction: recovery ? `${name}: ${recovery.code}` : name,
            lastUrl: output.url || run.checkpoint?.lastUrl || run.target.url,
          });
          saveRun(root, run);
        } catch (error) {
          failedToolKeys.add(retryKey);
          const messageText = error instanceof Error ? error.message : String(error);
          if (name === 'case_browser_expect') {
            appendEvent(
              run,
              {
                type: 'assertion',
                title: name,
                detail: messageText,
                status: 'failed',
                stepId,
                ref: str(args.ref, 40),
              },
              root,
            );
          }
          messages.push({
            role: 'tool',
            tool_call_id: str(call?.id, 200),
            content: JSON.stringify({ error: messageText }),
          });
          const recovery = classifyRecoverySignal({ name, error: messageText });
          if (recovery) {
            appendEvent(
              run,
              {
                type: 'recovery',
                title: recovery.title,
                detail: recovery.instruction,
                code: recovery.code,
                stepId,
              },
              root,
            );
            messages.push({
              role: 'user',
              content: `【恢复建议】${recovery.title}：${recovery.instruction}`,
            });
          }
          appendEvent(
            run,
            {
              type: 'tool',
              title: name,
              detail: messageText,
              status: 'error',
              stepId,
              callId: str(call?.id, 200),
              retry: isRetry,
              durationMs: Date.now() - toolStartedAt,
              ...toolEventMeta(name, args),
            },
            root,
          );
          updateCheckpoint(run, {
            phase: 'recovering',
            lastAction: `${name}: ${recovery?.code || messageText}`,
          });
          saveRun(root, run);
          const errorBudget = recordAgentToolFailure(budget);
          run.budgetState = errorBudget.snapshot;
          if (!errorBudget.ok) {
            result = normalizeResult({
              status: '阻塞',
              actualResult: errorBudget.message,
              rationale: '连续工具失败已达到恢复预算，停止继续尝试。',
              blocker: errorBudget.message,
            });
            appendEvent(
              run,
              {
                type: 'budget',
                title: '达到失败重试预算',
                detail: errorBudget.message,
                code: errorBudget.code,
              },
              root,
            );
            saveRun(root, run);
            break;
          }
        }
      }
    }
    if (!result) {
      result = normalizeResult({
        status: '阻塞',
        actualResult: 'AI 执行达到工具轮次上限，未形成最终结论。',
        rationale: '执行过程未完成全部步骤或未观察到可判定结果。',
        blocker: '达到工具轮次上限',
      });
    }
    if (!run.result && !result.actualResult) {
      result.actualResult = result.blocker || result.rationale || '未完成执行';
    }
    run.evidenceAssessment = assessExecutionEvidence(result, run.events);
    if (result.status === '通过' && !run.evidenceAssessment.sufficient) {
      result.status = '阻塞';
      result.blocker = '证据不足：' + run.evidenceAssessment.issues.join('；');
      result.unverified = [...new Set([...result.unverified, ...run.evidenceAssessment.issues])];
    }
    run.result = result;
    const cleanupReason =
      result.status === '不通过'
        ? 'assertion_failed'
        : result.status === '阻塞' && /预算|超时|timeout/i.test(result.blocker || '')
          ? 'timeout'
          : 'completed';
    await cleanupRunFixtureData(root, run, cleanupReason);
    run.status = 'awaiting_confirmation';
    run.progress.label = '执行完成，等待确认';
    appendEvent(
      run,
      {
        type: 'result',
        title: '执行完成',
        detail: `${result.status} · ${result.actualResult.slice(0, 160)}`,
      },
      root,
    );
    saveRun(root, run);
  } catch (error) {
    const handoff = active?.handoffRequested === true;
    if (handoff) {
      run.status = 'awaiting_takeover';
      run.error = '';
      updateCheckpoint(run, { phase: 'human_takeover' });
      if (run.events[run.events.length - 1]?.type !== 'handoff') {
        appendEvent(
          run,
          {
            type: 'handoff',
            title: '等待人工接管',
            detail: '浏览器保持打开，请处理后恢复任务',
          },
          root,
        );
      }
      saveRun(root, run);
      return;
    }
    const paused = active?.pauseRequested === true;
    if (paused) {
      run.status = 'paused';
      run.error = '用户暂停执行';
      updateCheckpoint(run, { phase: 'paused' });
      if (run.events[run.events.length - 1]?.type !== 'paused') {
        appendEvent(
          run,
          {
            type: 'paused',
            title: '执行已暂停',
            detail: '检查点已保存，可从当前预算和最近观察继续',
          },
          root,
        );
      }
      saveRun(root, run);
      return;
    }
    const aborted = signal.aborted;
    const message = aborted ? '执行已停止' : error instanceof Error ? error.message : String(error);
    run.status = aborted ? 'stopped' : 'error';
    run.error = message;
    run.result = normalizeResult({
      status: '阻塞',
      actualResult: message,
      rationale: '执行未能完成。',
      blocker: message,
      unverified: ['全部执行步骤'],
    });
    appendEvent(
      run,
      {
        type: 'error',
        title: run.status === 'stopped' ? '执行已停止' : '执行失败',
        detail: message,
      },
      root,
    );
    await cleanupRunFixtureData(
      root,
      run,
      aborted ? 'stopped' : /timeout|超时/i.test(message) ? 'timeout' : 'error',
    );
    saveRun(root, run);
  } finally {
    if (
      Array.isArray(run.fixtureIds) &&
      run.fixtureIds.length > 0 &&
      !run.fixtureCleanup &&
      ['awaiting_confirmation', 'stopped', 'error'].includes(run.status)
    ) {
      await cleanupRunFixtureData(root, run, run.status);
      saveRun(root, run);
    }
    if (hasExplorer(run.id) && !active?.keepExplorer) stopExplorer(run.id);
    active?.controller?.abort();
    const key = `${root}\0${run.id}`;
    for (const client of CLIENTS.get(key) || []) {
      if (!client.destroyed && !client.writableEnded) client.end();
    }
    CLIENTS.delete(key);
    ACTIVE.delete(`${root}\0${run.id}`);
  }
}

function skillText(root) {
  return (
    readPluginPrompt(CASE_EXECUTION_PROMPT_FILE, root).trim() ||
    '执行当前单条测试用例，真实操作并给出通过、不通过、阻塞或跳过的可核验结论。'
  );
}

function startRunInternal(root, raw, executionPolicy = {}) {
  const idempotencyKey = str(raw.idempotencyKey, 120);
  if (idempotencyKey) {
    const existing = findRunByIdempotencyKey(root, idempotencyKey);
    if (existing) return publicRun(loadRun(root, existing.id));
  }
  if (!executionPolicy.queueManaged && ACTIVE.size) {
    throw Object.assign(new Error('当前空间已有用例正在执行'), { statusCode: 409 });
  }
  if (!executionPolicy.queueManaged) {
    guardCredentialExecution(root, {
      executor: 'case_execution',
      environment: raw.credentialEnvironment ?? raw.environment?.name ?? 'local',
      confirmCredentialUse: raw.confirmCredentialUse === true,
    });
  }
  const casePath = str(raw.casePath, 1000);
  const rowIndex = Number(raw.rowIndex);
  const url = targetUrl(raw.url || raw.targetUrl);
  const networkRules = normalizeNetworkRules(raw.networkRules);
  const fixtureIds = normalizeRunFixtureIds(root, raw.fixtureIds, idempotencyKey);
  const authPath = str(raw.storageStatePath, 2000) || savedAuthPath(root, url) || '';
  const authAbs = authPath ? path.resolve(authPath) : '';
  if (authAbs && (!fs.existsSync(authAbs) || !fs.statSync(authAbs).isFile()))
    throw Object.assign(new Error('登录态文件不存在'), { statusCode: 400 });
  return (async () => {
    const document = await loadCaseDocument(root, casePath);
    if (!executionPolicy.queueManaged && ACTIVE.size)
      throw Object.assign(new Error('已有用例正在执行，请等待结束'), { statusCode: 409 });
    if (!document.executable) {
      throw Object.assign(new Error(document.executionIssue), {
        statusCode: 422,
      });
    }
    if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= document.cases.length) {
      throw Object.assign(new Error('用例行不存在'), { statusCode: 404 });
    }
    const caseData = document.cases[rowIndex];
    const run = emptyRun({
      casePath,
      rowIndex,
      caseData,
      fileHash: document.fileHash,
      target: url,
      authPath: authAbs,
    });
    run.idempotencyKey = idempotencyKey;
    run.budget = normalizeBudget(raw.budget);
    run.networkRules = networkRules;
    run.fixtureIds = fixtureIds;
    run.projectId = str(raw.projectId, 120);
    run.target.allowedOrigins = (Array.isArray(raw.allowedOrigins) ? raw.allowedOrigins : [])
      .slice(0, 20)
      .map((value) => new URL(targetUrl(value)).origin);
    run.environment = {
      name: str(raw.environment?.name, 100),
      role: str(raw.environment?.role, 100),
      build: str(raw.environment?.build, 200),
      dataNote: str(raw.environment?.dataNote, 2000),
    };
    run.caseId = caseData.id;
    run.caseFingerprint = caseContentFingerprint(caseData);
    run.provenance = document.provenance;
    if (document.provenance?.stale)
      throw Object.assign(new Error('需求基线已变化，请重新生成或重新关联用例后执行'), {
        statusCode: 409,
      });
    const settings = resolveModelForSpace(root);
    if (
      !settings.baseURL ||
      !settings.model ||
      (settings.providerType !== 'ollama' && !settings.apiKey)
    ) {
      throw Object.assign(new Error('请先在模型设置中配置可用模型'), { statusCode: 400 });
    }
    const skill = skillText(root);
    run.manifest = createRunManifest(
      {
        runId: run.id,
        kind: run.kind === 'goal' ? 'goal' : 'case',
        packageName: PACKAGE_META.name,
        packageVersion: PACKAGE_META.version,
        runtimeVersion: AGENT_RUNTIME_VERSION,
        promptVersion: AGENT_PROMPT_VERSION,
        skillText: skill,
        model: settings,
        environment: run.environment,
        target: {
          url: run.target.url,
          allowedOrigins: [new URL(run.target.url).origin, ...(run.target.allowedOrigins || [])],
        },
        inputs: {
          projectId: run.projectId,
          casePath: run.casePath || '',
          caseFileHash: run.fileHash || '',
          networkRules: run.networkRules || [],
          fixtureIds: run.fixtureIds || [],
        },
      },
      new Date(),
    );
    const controller = new AbortController();
    run.status = 'running';
    run.runId = run.id;
    saveRun(root, run);
    ACTIVE.set(`${root}\0${run.id}`, {
      controller,
      run,
      pauseRequested: false,
      handoffRequested: false,
      keepExplorer: false,
    });
    void executeRun(root, run, skill, settings, controller.signal);
    return publicRun(run);
  })();
}

export function startGoalRun(root, raw) {
  const idempotencyKey = str(raw.idempotencyKey, 120);
  if (idempotencyKey) {
    const existing = findRunByIdempotencyKey(root, idempotencyKey);
    if (existing) return publicRun(loadRun(root, existing.id));
  }
  if (ACTIVE.size) {
    throw Object.assign(new Error('当前空间已有 AI 任务正在执行'), { statusCode: 409 });
  }
  guardCredentialExecution(root, {
    executor: 'case_execution',
    environment: raw.credentialEnvironment ?? raw.environment?.name ?? 'local',
    confirmCredentialUse: raw.confirmCredentialUse === true,
  });
  const goalInput = raw.goal;
  const goalText = str(
    typeof goalInput === 'string' ? goalInput : goalInput?.text || goalInput?.goal,
    4000,
  );
  if (!goalText) throw Object.assign(new Error('业务目标不能为空'), { statusCode: 400 });
  const url = targetUrl(raw.url || raw.targetUrl);
  const networkRules = normalizeNetworkRules(raw.networkRules);
  const fixtureIds = normalizeRunFixtureIds(root, raw.fixtureIds, idempotencyKey);
  const authPath = str(raw.storageStatePath, 2000) || savedAuthPath(root, url) || '';
  const authAbs = authPath ? path.resolve(authPath) : '';
  if (authAbs && (!fs.existsSync(authAbs) || !fs.statSync(authAbs).isFile())) {
    throw Object.assign(new Error('登录态文件不存在'), { statusCode: 400 });
  }
  const settings = resolveModelForSpace(root);
  if (
    !settings.baseURL ||
    !settings.model ||
    (settings.providerType !== 'ollama' && !settings.apiKey)
  ) {
    throw Object.assign(new Error('请先在模型设置中配置可用模型'), { statusCode: 400 });
  }
  const acceptanceCriteria = (
    Array.isArray(raw.acceptanceCriteria)
      ? raw.acceptanceCriteria
      : Array.isArray(goalInput?.acceptanceCriteria)
        ? goalInput.acceptanceCriteria
        : []
  )
    .map((item) => str(item, 1000))
    .filter(Boolean)
    .slice(0, 30);
  const goal = {
    title: str(raw.title || goalInput?.title, 200) || goalText.slice(0, 80),
    text: goalText,
    acceptanceCriteria,
  };
  const run = emptyGoalRun({ goal, target: url, authPath: authAbs });
  run.networkRules = networkRules;
  run.fixtureIds = fixtureIds;
  run.projectId = str(raw.projectId, 120);
  run.target.allowedOrigins = (Array.isArray(raw.allowedOrigins) ? raw.allowedOrigins : [])
    .slice(0, 20)
    .map((value) => new URL(targetUrl(value)).origin);
  run.environment = {
    name: str(raw.environment?.name, 100),
    role: str(raw.environment?.role, 100),
    build: str(raw.environment?.build, 200),
    dataNote: str(raw.environment?.dataNote, 2000),
  };
  if (raw.replayContext && typeof raw.replayContext === 'object') {
    run.replayContext = {
      version: 1,
      sourceRunId: str(raw.replayContext.sourceRunId, 120),
      sourceBundleId: str(raw.replayContext.sourceBundleId, 120),
      stepId: str(raw.replayContext.stepId, 120),
      targetTool: str(raw.replayContext.targetTool, 120),
      targetStatus: str(raw.replayContext.targetStatus, 60),
      prerequisiteStepCount: Number(raw.replayContext.prerequisiteStepCount) || 0,
      requiresFreshObservation: true,
      reusedOldRefs: false,
    };
  }
  run.idempotencyKey = idempotencyKey;
  run.budget = normalizeBudget(raw.budget);
  const skill = skillText(root);
  run.manifest = createRunManifest(
    {
      runId: run.id,
      kind: run.kind === 'goal' ? 'goal' : 'case',
      packageName: PACKAGE_META.name,
      packageVersion: PACKAGE_META.version,
      runtimeVersion: AGENT_RUNTIME_VERSION,
      promptVersion: AGENT_PROMPT_VERSION,
      skillText: skill,
      model: settings,
      environment: run.environment,
      target: {
        url: run.target.url,
        allowedOrigins: [new URL(run.target.url).origin, ...(run.target.allowedOrigins || [])],
      },
      inputs: {
        projectId: run.projectId,
        networkRules: run.networkRules || [],
        fixtureIds: run.fixtureIds || [],
        replay: run.replayContext,
      },
    },
    new Date(),
  );
  const controller = new AbortController();
  run.status = 'running';
  run.runId = run.id;
  if (run.replayContext) {
    appendEvent(
      run,
      {
        type: 'replay',
        title: '受控步骤重放',
        detail: `来自运行 ${run.replayContext.sourceRunId} 的 ${run.replayContext.stepId}`,
        sourceRunId: run.replayContext.sourceRunId,
        sourceBundleId: run.replayContext.sourceBundleId,
        stepId: run.replayContext.stepId,
        reusedOldRefs: false,
      },
      root,
    );
  }
  saveRun(root, run);
  ACTIVE.set(`${root}\0${run.id}`, {
    controller,
    run,
    pauseRequested: false,
    handoffRequested: false,
    keepExplorer: false,
  });
  void executeRun(root, run, skill, settings, controller.signal);
  return publicRun(run);
}

export function startRun(root, raw) {
  return startRunInternal(root, raw);
}

export function startQueuedRun(root, raw) {
  return startRunInternal(root, raw, { queueManaged: true });
}

export function getRun(root, runId) {
  return publicRun(loadRun(root, runId));
}

export function exportRunTrajectory(root, runId, raw = {}) {
  return buildRunTrajectory(loadRun(root, runId), {
    target: raw.target === 'python' ? 'python' : 'ts',
  });
}

export function listExecutionRuns(root, casePath) {
  return listRuns(root, str(casePath, 1000));
}

export function stopRun(root, runId) {
  const run = loadRun(root, runId);
  const active = ACTIVE.get(`${root}\0${run.id}`);
  if (!active) return publicRun(run);
  active.pauseRequested = false;
  active.controller.abort(new Error('用户停止执行'));
  if (hasExplorer(run.id)) stopExplorer(run.id);
  run.status = 'stopped';
  run.error = '用户停止执行';
  appendEvent(run, { type: 'status', title: '执行已停止', status: 'stopped' }, root);
  saveRun(root, run);
  return publicRun(run);
}

export function pauseRun(root, runId) {
  const run = loadRun(root, runId);
  if (run.status === 'paused') return publicRun(run);
  const active = ACTIVE.get(`${root}\0${run.id}`);
  if (!active || run.status !== 'running') {
    throw Object.assign(new Error('当前任务不能暂停'), { statusCode: 409 });
  }
  active.pauseRequested = true;
  run.status = 'paused';
  run.error = '用户暂停执行';
  updateCheckpoint(run, { phase: 'paused' });
  appendEvent(
    run,
    {
      type: 'paused',
      title: '执行已暂停',
      detail: '检查点已保存，可从当前预算和最近观察继续',
    },
    root,
  );
  saveRun(root, run);
  active.controller.abort(new Error('用户暂停执行'));
  if (hasExplorer(run.id)) stopExplorer(run.id);
  return publicRun(run);
}

export function requestHumanTakeover(root, runId, raw = {}) {
  const run = loadRun(root, runId);
  if (run.status === 'awaiting_takeover') return publicRun(run);
  const active = ACTIVE.get(`${root}\0${run.id}`);
  if (!active || run.status !== 'running') {
    throw Object.assign(new Error('当前任务不能人工接管'), { statusCode: 409 });
  }
  const note = str(raw.note, 2000);
  active.handoffRequested = true;
  active.keepExplorer = true;
  run.status = 'awaiting_takeover';
  run.error = '';
  if (note) run.checkpoint = { ...(run.checkpoint || {}), handoffNote: note };
  updateCheckpoint(run, { phase: 'human_takeover' });
  appendEvent(
    run,
    {
      type: 'handoff',
      title: '等待人工接管',
      detail: note || '浏览器保持打开，请在窗口内处理后恢复任务',
    },
    root,
  );
  saveRun(root, run);
  active.controller.abort(new Error('人工接管'));
  return publicRun(run);
}

export function resumeRun(root, runId, raw = {}) {
  if (ACTIVE.size) {
    throw Object.assign(new Error('当前空间已有 AI 任务正在执行'), { statusCode: 409 });
  }
  const run = loadRun(root, runId);
  if (!['paused', 'interrupted', 'awaiting_takeover'].includes(run.status)) {
    throw Object.assign(new Error('只有暂停或中断的任务可以继续'), { statusCode: 409 });
  }
  if (!run.checkpoint) {
    throw Object.assign(new Error('该任务没有可用检查点，请重新执行'), { statusCode: 409 });
  }
  const settings = resolveModelForSpace(root);
  if (
    !settings.baseURL ||
    !settings.model ||
    (settings.providerType !== 'ollama' && !settings.apiKey)
  ) {
    throw Object.assign(new Error('请先在模型设置中配置可用模型'), { statusCode: 400 });
  }
  const controller = new AbortController();
  const note = str(raw.note, 2000);
  if (note) run.checkpoint.handoffNote = note;
  run.status = 'running';
  run.error = '';
  run.runId = run.id;
  appendEvent(
    run,
    {
      type: 'resumed',
      title: '继续执行',
      detail: `从第 ${Number(run.checkpoint.resumeCount) + 1} 次恢复检查点开始`,
    },
    root,
  );
  saveRun(root, run);
  ACTIVE.set(`${root}\0${run.id}`, {
    controller,
    run,
    pauseRequested: false,
    handoffRequested: false,
    keepExplorer: false,
  });
  void executeRun(root, run, skillText(root), settings, controller.signal, true);
  return publicRun(run);
}

export async function confirmRun(root, runId, raw) {
  const run = loadRun(root, runId);
  if (run.status === 'running') {
    throw Object.assign(new Error('用例仍在执行，请等待结束或先停止'), { statusCode: 409 });
  }
  const status = str(raw.status, 20);
  const actualResult = str(raw.actualResult, 30000);
  if (!EXECUTION_STATUSES.includes(status)) {
    throw Object.assign(new Error('用例状态无效'), { statusCode: 400 });
  }
  if (!actualResult) {
    throw Object.assign(new Error('实际结果不能为空'), { statusCode: 400 });
  }
  if (run.kind === 'goal') {
    run.status = 'confirmed';
    run.confirmed = {
      status,
      actualResult,
      at: now(),
    };
    appendEvent(
      run,
      {
        type: 'applied',
        title: '目标执行结果已确认',
        detail: `${status} · ${actualResult.slice(0, 200)}`,
      },
      root,
    );
    saveRun(root, run);
    return { ok: true, run: publicRun(run), applied: false };
  }
  const currentDocument = await loadCaseDocument(root, run.casePath);
  const currentCase = run.caseId
    ? currentDocument.cases.find((item) => item.id === run.caseId)
    : currentDocument.cases[run.rowIndex];
  if (
    !currentCase ||
    (run.caseFingerprint && caseContentFingerprint(currentCase) !== run.caseFingerprint) ||
    currentDocument.provenance?.stale ||
    (run.provenance?.baselineId &&
      currentDocument.provenance?.baselineId !== run.provenance.baselineId)
  ) {
    throw Object.assign(new Error('用例内容或需求基线已变化，请重新执行；历史结果保留'), {
      statusCode: 409,
    });
  }
  const applied = await applyCaseExecutionResult(root, {
    path: run.casePath,
    expectedFileHash: raw.expectedFileHash || run.fileHash,
    rowIndex: currentCase.rowIndex,
    status,
    actualResult,
    executor: str(raw.executor, 200) || '人工验证',
    executedAt: now().replace('T', ' ').slice(0, 19),
    evidence: run.events
      .filter((event) => event.type === 'screenshot')
      .map((event) => event.url)
      .slice(-8)
      .join('\n'),
    defectNo: raw.defectNo === undefined ? currentCase.defectNo : str(raw.defectNo, 200),
  });
  recordManualVerification(
    root,
    await loadCaseDocument(root, run.casePath),
    currentCase.rowIndex,
    run.environment,
  );
  run.fileHash = applied.fileHash;
  run.status = 'confirmed';
  run.confirmed = {
    status,
    actualResult,
    at: now(),
    backup: applied.backup,
    fileHash: applied.fileHash,
  };
  appendEvent(
    run,
    {
      type: 'applied',
      title: '结果已写入用例文件',
      detail: `${status} · ${actualResult.slice(0, 120)}`,
    },
    root,
  );
  saveRun(root, run);
  return { run: publicRun(run), applied };
}

export async function applyManualResult(root, raw) {
  const status = str(raw.status, 20);
  const actualResult = str(raw.actualResult, 30000);
  if (!EXECUTION_STATUSES.includes(status)) {
    throw Object.assign(new Error('用例状态无效'), { statusCode: 400 });
  }
  if (!actualResult) {
    throw Object.assign(new Error('实际结果不能为空'), { statusCode: 400 });
  }
  return applyCaseExecutionResult(root, {
    path: str(raw.casePath, 1000),
    expectedFileHash: str(raw.expectedFileHash, 80),
    rowIndex: Number(raw.rowIndex),
    status,
    actualResult,
    executor: str(raw.executor, 200) || '人工',
    executedAt: now().replace('T', ' ').slice(0, 19),
    evidence: str(raw.evidence, 4000),
    defectNo: str(raw.defectNo, 200),
  });
}

export function subscribeRun(root, runId, after, res) {
  const run = loadRun(root, runId);
  const key = `${root}\0${run.id}`;
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  for (const event of run.events.filter((item) => Number(item.seq) > Number(after || 0))) {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  if (run.status !== 'running') {
    res.end();
    return;
  }
  const set = CLIENTS.get(key) || new Set();
  set.add(res);
  CLIENTS.set(key, set);
  reqOnClose(res, () => {
    set.delete(res);
    if (!set.size) CLIENTS.delete(key);
  });
}

function reqOnClose(res, fn) {
  res.once('close', fn);
  res.once('finish', fn);
}

export async function startManualLogin(root, raw) {
  if (AUTH_ACTIVE.size) {
    throw Object.assign(new Error('已有登录窗口正在等待完成'), { statusCode: 409 });
  }
  const url = targetUrl(raw.url);
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const id = crypto.randomUUID();
  const session = { id, root, url, browser, context, page, status: 'awaiting_login' };
  AUTH_ACTIVE.set(root, session);
  return { ok: true, authId: id, status: session.status, url: page.url() };
}

export async function completeManualLogin(root) {
  const session = AUTH_ACTIVE.get(root);
  if (!session) {
    throw Object.assign(new Error('没有等待完成的登录窗口'), { statusCode: 404 });
  }
  const pageUrl = new URL(session.page.url());
  if (pageUrl.origin !== new URL(session.url).origin) {
    throw Object.assign(new Error('请先完成登录并进入目标业务系统'), { statusCode: 409 });
  }
  const state = await session.context.storageState();
  const file = authKey(root, session.url);
  writeJson(file, state);
  await session.browser.close().catch(() => undefined);
  AUTH_ACTIVE.delete(root);
  return { ok: true, status: 'ready', authPath: file };
}

export async function cancelManualLogin(root) {
  const session = AUTH_ACTIVE.get(root);
  if (!session) return { ok: true, status: 'idle' };
  await session.browser.close().catch(() => undefined);
  AUTH_ACTIVE.delete(root);
  return { ok: true, status: 'cancelled' };
}

export function savedAuthFor(root, raw) {
  const url = targetUrl(raw.url);
  const file = savedAuthPath(root, url);
  return { exists: Boolean(file) };
}

export function shotPath(root, runId, file) {
  const base = path.resolve(shotsDir(root, safeId(runId)));
  const abs = path.resolve(base, path.basename(str(file, 200)));
  if (!abs.startsWith(base + path.sep)) {
    throw Object.assign(new Error('截图路径无效'), { statusCode: 400 });
  }
  return abs;
}
