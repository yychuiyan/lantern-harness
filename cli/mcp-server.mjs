/**
 * Lantern MCP Bridge：让任意 MCP 客户端通过结构化工具读写当前 Lantern 数据空间。
 *
 * 首版采用委托分析模式：
 * - 调用方模型或编排器负责推理；
 * - Lantern 提供技能正文、需求源文、存储、编号、校验与 revision；
 * - Bridge 不直接改 JSON，所有写入都走现有 HTTP API。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod/v4';

import { DEFECT_API } from '../lh-plugins/lh-defect-submit.mjs';
import { QUEUE_API } from '../lh-plugins/lh-queue.mjs';
import { analysisRevision } from '../lh-plugins/req-analysis-revision.mjs';
import { mcpCapabilityManifest } from '../builtin/mcp/capabilities.mjs';
import {
  automationBatchJobEvents,
  automationBatchToJob,
} from '../builtin/jobs/automation-batch-adapter.mjs';
import {
  caseExecutionJobEvents,
  caseExecutionToJob,
} from '../builtin/jobs/case-execution-job-adapter.mjs';
import { casePlanJobEvents, casePlanToJob } from '../builtin/jobs/case-plan-job-adapter.mjs';
import { queueTaskJobEvents, queueTaskToJob } from '../builtin/jobs/queue-task-adapter.mjs';
import { buildJobRunBundle, jobEvidenceResources } from '../builtin/jobs/evidence-resources.mjs';
import { INTERACTIVE_ACTION_NAMES } from '../lh-plugins/uiauto-explorer/actions.mjs';
import { startLocalServer } from './server.mjs';
import {
  normalizeModelProviderType,
  ollamaOpenAIBaseURL,
  OLLAMA_PROVIDER_TYPE,
} from '../builtin/model/ollama.mjs';

const API_PREFIX = '/__tb_';
const DOC_API = `${API_PREFIX}requirements`;
const REQ_API = `${API_PREFIX}reqanalysis`;
const SKILL_API = `${API_PREFIX}fs/skill-store`;
const CONFIG_API = `/${API_PREFIX.slice(1)}config`;
const API_RUN_API = '/__tb_api_runner';
const PERF_RUN_API = '/__tb_perf_runner';
const QUALITY_GATES_API = '/__tb_quality_gates';
const CREDENTIAL_GOVERNANCE_API = '/__tb_credential_governance';
const ASSET_VERSIONS_API = '/__tb_asset_versions';
const BUSINESS_MAP_API = `/${API_PREFIX.slice(1)}business_map`;
const REQ_BREAKDOWN_API = `/${API_PREFIX.slice(1)}req_breakdowns`;
const CASE_EXECUTION_API = `/${API_PREFIX.slice(1)}case_run`;
const CASE_REVIEW_API = `/${API_PREFIX.slice(1)}casereview`;
const CASE_BLINDSPOT_API = `/${API_PREFIX.slice(1)}caseblindspot`;
const TEST_REPORT_REVIEW_API = `/${API_PREFIX.slice(1)}test_report_review`;
const MEMORY_API = `/${API_PREFIX.slice(1)}memory`;
const UI_AUTO_API = `/${API_PREFIX.slice(1)}uiauto`;
const CASE_AUTOMATION_API = `/${API_PREFIX.slice(1)}case_automation`;
const ORACLE_API = `/${API_PREFIX.slice(1)}oracle`;
const SKILL_PROMPT_ROUTES = {
  '需求分析提示词.md': `/${API_PREFIX.slice(1)}reqanalysis/prompt`,
  '原文结构提示词.md': `/${API_PREFIX.slice(1)}reqanalysis/prompt`,
  '用户故事审查提示词.md': `/${API_PREFIX.slice(1)}storyreview/prompt`,
  '测试点生成提示词.md': `/${API_PREFIX.slice(1)}testpoints/prompt`,
};
const REQUIREMENT_WORKFLOW_PLUGINS = ['requirements', 'reqAnalysis', 'storyReview', 'testPoints'];
const ALLOWED_REQUIREMENT_EXT = new Set(['.md', '.txt', '.docx', '.csv', '.xlsx', '.xls']);
const MAX_IMPORT_BYTES = 12 * 1024 * 1024;
const MAX_BUSINESS_MATERIAL_BYTES = 25 * 1024 * 1024;
const DEFAULT_SOURCE_CHARS = 80_000;
const businessEvidenceInput = z.array(z.record(z.string(), z.unknown())).optional();
const businessDependencyInput = z
  .array(
    z.object({
      system: z.string(),
      label: z.string().optional(),
    }),
  )
  .optional();
const matrixTargetInput = z.object({
  id: z.string().max(64).optional(),
  name: z.string().max(100).optional(),
  browser: z.enum(['chromium', 'firefox', 'webkit']).optional(),
  device: z.string().max(120).optional(),
  viewport: z
    .object({
      width: z.number().int().min(240).max(3840),
      height: z.number().int().min(240).max(2160),
    })
    .optional(),
  locale: z.string().max(40).optional(),
  timezoneId: z.string().max(80).optional(),
  colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
  reducedMotion: z.enum(['reduce', 'no-preference']).optional(),
  isMobile: z.boolean().optional(),
  hasTouch: z.boolean().optional(),
  deviceScaleFactor: z.number().min(1).max(4).optional(),
});

class BridgeError extends Error {
  constructor(message, status = 0, details = null) {
    super(message);
    this.name = 'BridgeError';
    this.status = status;
    this.details = details;
  }
}

function cleanBase(value) {
  return String(value || '')
    .replace(/\/+$/, '')
    .trim();
}

function sha256(text) {
  return crypto
    .createHash('sha256')
    .update(String(text ?? ''), 'utf8')
    .digest('hex');
}

function safeJsonParse(text, fallback = null) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

async function apiRequest(
  apiBase,
  route,
  {
    method = 'GET',
    body,
    rawBody,
    contentType = 'application/json',
    timeoutMs = 30_000,
    raw = false,
  } = {},
) {
  const url = `${cleanBase(apiBase)}${route}`;
  const hasBody = body !== undefined || rawBody !== undefined;
  const response = await fetch(url, {
    method,
    headers: hasBody ? { 'Content-Type': contentType } : undefined,
    body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  const data = raw ? text : safeJsonParse(text, { raw: text });
  if (!response.ok || (data && typeof data === 'object' && data.ok === false)) {
    const message =
      data && typeof data === 'object' && 'error' in data
        ? String(data.error)
        : `Lantern HTTP ${response.status}`;
    throw new BridgeError(message, response.status, data);
  }
  return data;
}

function toolResult(data, summary = '') {
  const structured =
    data && typeof data === 'object' && !Array.isArray(data) ? data : { value: data };
  const json = JSON.stringify(structured, null, 2);
  return {
    content: [{ type: 'text', text: summary ? `${summary}\n\n${json}` : json }],
    structuredContent: structured,
  };
}

function toolError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const details =
    error instanceof BridgeError && error.details ? { details: error.details } : undefined;
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message, ...details }) }],
    structuredContent: { ok: false, error: message, ...details },
  };
}

function protectedTool(handler) {
  return async (args, extra) => {
    try {
      return await handler(args, extra);
    } catch (error) {
      return toolError(error);
    }
  };
}

function choice(value, title) {
  return { const: value, title };
}

function singleChoiceField(title, options, defaultValue, description = '') {
  return {
    type: 'string',
    title,
    ...(description ? { description } : {}),
    oneOf: options,
    ...(defaultValue ? { default: defaultValue } : {}),
  };
}

function multiChoiceField(title, options, defaultValue = [], description = '', minItems = 0) {
  return {
    type: 'array',
    title,
    ...(description ? { description } : {}),
    ...(minItems > 0 ? { minItems } : {}),
    items: { type: 'string', enum: options.map((item) => item.value) },
    default: defaultValue,
  };
}

function parseChoiceId(value, fallback = '') {
  const raw = String(value || '');
  const index = raw.indexOf('::');
  return index >= 0 ? raw.slice(index + 2) : raw || fallback;
}

function parseLeadingId(value) {
  const raw = String(value || '');
  const index = raw.indexOf('::');
  return index >= 0 ? raw.slice(0, index) : raw;
}

function setupFallback(reason, setup = null) {
  return {
    ok: false,
    action: 'fallback',
    reason,
    warnings: setup?.warnings || [],
    recommended: setup?.recommended || null,
    available: setup
      ? {
          caseTypes: setup.caseTypes || [],
          analyses: (setup.analyses || []).slice(0, 30),
          sources: (setup.sources || []).slice(0, 30),
          breakdowns: (setup.breakdowns || []).slice(0, 30),
          businessSystems: setup.businessSystems || [],
          templates: (setup.templates || []).slice(0, 60),
        }
      : null,
    message:
      '配置窗口不可用或未完成确认。请展示原因和推荐配置，等待用户重新打开窗口或在聊天中确认；不得自动使用推荐配置生成。',
  };
}

function unconfirmedSetup(result, setup, stage) {
  return {
    ...setupFallback(`${stage}未确认（客户端返回 ${result.action || '未知动作'}）`, setup),
    action: result.action === 'decline' ? 'decline' : 'cancel',
    requiresConfirmation: true,
    message: `${stage}未确认，未开始生成。客户端返回结果无法区分人工拒绝与客户端自动拒绝，不能据此认定用户取消。若未看到窗口，请检查客户端表单能力及 MCP elicitation 审批设置（Codex 的 never 策略可能阻止表单）；可重新打开窗口或改用聊天确认，确认前不得自动使用推荐配置生成。`,
  };
}

function chatSetupPayload(setup, args = {}) {
  const recommended = setup.recommended || {};
  return {
    ok: true,
    action: 'chat',
    mode: 'chat',
    warnings: setup.warnings || [],
    recommended: {
      ...recommended,
      storyIds: args.storyIds,
      testPointIds: args.testPointIds,
      storySelection: Array.isArray(args.storyIds) ? 'selected' : 'all',
      testPointSelection: Array.isArray(args.testPointIds) ? 'selected' : 'all',
    },
    selectedAnalysis: setup.selectedAnalysis
      ? {
          id: setup.selectedAnalysis.id,
          title: setup.selectedAnalysis.title,
          sourcePath: setup.selectedAnalysis.sourcePath,
          storyCount: setup.selectedAnalysis.stories?.length || 0,
          testPointCount: setup.selectedAnalysis.testPoints?.length || 0,
          stories: (setup.selectedAnalysis.stories || []).slice(0, 20),
          testPoints: (setup.selectedAnalysis.testPoints || []).slice(0, 20),
        }
      : null,
    available: {
      caseTypes: setup.caseTypes || [],
      outputFormats: setup.outputFormats || [],
      analyses: setup.analyses || [],
      sources: (setup.sources || []).slice(0, 30),
      breakdowns: setup.breakdowns || [],
      businessSystems: setup.businessSystems || [],
      templates: (setup.templates || []).slice(0, 60).map((template) => ({
        id: template.id,
        title: template.title,
        caseTypeId: template.caseTypeId,
        caseTypeLabel: template.caseTypeLabel,
        headers: template.headers,
      })),
    },
    message:
      '请把推荐配置和 available 中真实的需求、用例类型、对应类型模板、输出格式、XMind、业务系统按组列成带具体名称的编号选项，不要只显示字段名或编造候选。用户可回复编号、名称或“按推荐配置生成”；已指定的故事和测试点范围须保留。用户确认后再调用 lantern_case_generation_context。',
  };
}

async function loadBusinessMapStore(apiBase) {
  const data = await apiRequest(apiBase, BUSINESS_MAP_API);
  if (!data.store || !Array.isArray(data.store.systems))
    throw new BridgeError('Lantern 业务地图数据不可用', 502);
  return data.store;
}

async function requireBusinessMapRevision(apiBase, expectedRevision) {
  if (Number.isFinite(Number(expectedRevision)) && Number(expectedRevision) >= 0)
    return Number(expectedRevision);
  const store = await loadBusinessMapStore(apiBase);
  throw new BridgeError('修改业务地图必须提供 expectedRevision；请先读取最新 map', 428, {
    currentRevision: store.revision,
  });
}

function requireBusinessSystem(store, systemId) {
  const system = store.systems.find((item) => item.id === systemId);
  if (!system) throw new BridgeError(`业务系统不存在：${systemId}`, 404);
  return system;
}

function businessMapSummary(store) {
  return {
    ok: true,
    revision: store.revision,
    updatedAt: store.updatedAt || '',
    systems: store.systems.map((system) => ({
      id: system.id,
      name: system.name,
      description: system.description || '',
      entryUrl: system.entryUrl || '',
      sourceDir: system.sourceDir || '',
      directoryCount: system.directories.length,
      functionCount: system.functions.length,
      flowCount: system.flows.length,
      updatedAt: system.updatedAt || '',
    })),
  };
}

function stripBusinessEvidence(item, includeEvidence) {
  if (includeEvidence || !item || typeof item !== 'object') return item;
  const { evidence: _evidence, ...rest } = item;
  return rest;
}

function projectBusinessSystem(system, args) {
  const includeEvidence = args.includeEvidence === true;
  const query = String(args.query || '')
    .trim()
    .toLowerCase();
  let directories = [...system.directories];
  let functions = [...system.functions];
  let flows = [...system.flows];

  if (args.directoryId) {
    const directoryIds = new Set([args.directoryId]);
    const queue = [args.directoryId];
    while (queue.length) {
      const parentId = queue.shift();
      for (const directory of directories) {
        if (directory.parentId === parentId && !directoryIds.has(directory.id)) {
          directoryIds.add(directory.id);
          queue.push(directory.id);
        }
      }
    }
    directories = directories.filter((directory) => directoryIds.has(directory.id));
    functions = functions.filter((fn) => directoryIds.has(fn.directoryId));
    flows = flows.filter((flow) =>
      flow.steps.some((step) => functions.some((fn) => fn.id === step.functionId)),
    );
  }

  if (args.functionId) {
    functions = functions.filter((fn) => fn.id === args.functionId);
    const functionIds = new Set(functions.map((fn) => fn.id));
    flows = flows.filter((flow) => flow.steps.some((step) => functionIds.has(step.functionId)));
  }

  if (args.flowId) {
    flows = flows.filter((flow) => flow.id === args.flowId);
    const functionIds = new Set(flows.flatMap((flow) => flow.steps.map((step) => step.functionId)));
    if (functionIds.size) functions = functions.filter((fn) => functionIds.has(fn.id));
  }

  if (query) {
    directories = directories.filter((directory) =>
      [directory.name, ...(directory.menuPath || [])].join(' ').toLowerCase().includes(query),
    );
    functions = functions.filter((fn) =>
      [fn.id, fn.code, fn.name, fn.purpose, fn.entry, fn.domain, fn.module, ...(fn.roles || [])]
        .join(' ')
        .toLowerCase()
        .includes(query),
    );
    flows = flows.filter((flow) =>
      [flow.id, flow.code, flow.name, flow.result].join(' ').toLowerCase().includes(query),
    );
  }

  return {
    system: {
      id: system.id,
      name: system.name,
      description: system.description || '',
      entryUrl: system.entryUrl || '',
      sourceDir: system.sourceDir || '',
      analysisScope: system.analysisScope || '',
      docs: system.docs,
      createdAt: system.createdAt,
      updatedAt: system.updatedAt,
    },
    directories: directories.map((item) => stripBusinessEvidence(item, includeEvidence)),
    functions: functions.map((item) => stripBusinessEvidence(item, includeEvidence)),
    flows: flows.map((flow) => ({
      ...stripBusinessEvidence(flow, includeEvidence),
      steps: flow.steps.map((step) => stripBusinessEvidence(step, includeEvidence)),
    })),
  };
}

async function loadBusinessModelSettings(apiBase) {
  const data = await apiRequest(apiBase, CONFIG_API);
  const config = data.config && typeof data.config === 'object' ? data.config : {};
  const modelConfig = config.model && typeof config.model === 'object' ? config.model : {};
  const providers = Array.isArray(modelConfig.providers) ? modelConfig.providers : [];
  const provider =
    providers.find((item) => item.id === modelConfig.activeId) || providers[0] || modelConfig;
  const providerType = normalizeModelProviderType(provider.providerType);
  const rawBaseURL = String(provider.baseURL || '').trim();
  const settings = {
    baseURL:
      providerType === OLLAMA_PROVIDER_TYPE
        ? ollamaOpenAIBaseURL(rawBaseURL || undefined)
        : rawBaseURL,
    model: String(provider.model || '').trim(),
    apiKey:
      providerType === OLLAMA_PROVIDER_TYPE
        ? ''
        : String(data.apiKey || provider.apiKey || '').trim(),
    providerType,
    ...(modelConfig.reasoningEffort
      ? { reasoningEffort: String(modelConfig.reasoningEffort) }
      : {}),
  };
  if (
    !settings.baseURL ||
    !settings.model ||
    (settings.providerType !== OLLAMA_PROVIDER_TYPE && !settings.apiKey)
  ) {
    throw new BridgeError('请先在 Lantern 设置中配置可用的模型提供商', 400);
  }
  return settings;
}

async function waitForBusinessAssistant(apiBase, systemId, timeoutMs, afterSeq = 0) {
  const deadline = Date.now() + Math.max(1000, Math.min(Number(timeoutMs) || 25_000, 55_000));
  let latest = null;
  while (Date.now() < deadline) {
    const data = await apiRequest(
      apiBase,
      `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/assistant`,
    );
    latest = data.session;
    if (latest?.status !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!latest) {
    const data = await apiRequest(
      apiBase,
      `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/assistant`,
    );
    latest = data.session;
  }
  return {
    ok: true,
    session: {
      ...latest,
      events: (latest?.events || []).filter(
        (event) => Number(event.seq) > Math.max(0, Number(afterSeq) || 0),
      ),
    },
  };
}

async function waitForCaseExecution(apiBase, runId, timeoutMs, afterSeq = 0) {
  const deadline = Date.now() + Math.max(1000, Math.min(Number(timeoutMs) || 25_000, 55_000));
  let latest = null;
  while (Date.now() < deadline) {
    const data = await apiRequest(
      apiBase,
      `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}`,
    );
    latest = data.run;
    if (latest?.status !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!latest) {
    const data = await apiRequest(
      apiBase,
      `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}`,
    );
    latest = data.run;
  }
  return {
    ok: true,
    run: {
      ...latest,
      events: (latest?.events || []).filter(
        (event) => Number(event.seq) > Math.max(0, Number(afterSeq) || 0),
      ),
    },
  };
}

async function waitForCaseAutomationBatch(apiBase, batchId, timeoutMs) {
  const deadline = Date.now() + Math.max(1000, Math.min(Number(timeoutMs) || 25_000, 55_000));
  let latest = null;
  while (Date.now() < deadline) {
    const data = await apiRequest(
      apiBase,
      `${CASE_AUTOMATION_API}/runs/${encodeURIComponent(batchId)}`,
    );
    latest = data.batch;
    if (!['pending', 'running'].includes(latest?.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!latest) {
    const data = await apiRequest(
      apiBase,
      `${CASE_AUTOMATION_API}/runs/${encodeURIComponent(batchId)}`,
    );
    latest = data.batch;
  }
  return { ok: true, batch: latest };
}

async function waitForExecutionPlan(apiBase, planId, timeoutMs) {
  const deadline = Date.now() + Math.max(1000, Math.min(Number(timeoutMs) || 25_000, 55_000));
  let latest = null;
  while (Date.now() < deadline) {
    const data = await apiRequest(
      apiBase,
      `${CASE_EXECUTION_API}/plans/${encodeURIComponent(planId)}`,
    );
    latest = data.plan;
    if (latest?.status !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!latest) {
    const data = await apiRequest(
      apiBase,
      `${CASE_EXECUTION_API}/plans/${encodeURIComponent(planId)}`,
    );
    latest = data.plan;
  }
  return { ok: true, plan: latest };
}

async function waitForQueueTask(apiBase, taskId, timeoutMs, afterSeq = 0) {
  const deadline = Date.now() + Math.max(1000, Math.min(Number(timeoutMs) || 25_000, 55_000));
  let latest = null;
  while (Date.now() < deadline) {
    const data = await apiRequest(apiBase, `${QUEUE_API}/tasks/${encodeURIComponent(taskId)}`);
    latest = data.task;
    if (['succeeded', 'failed', 'blocked', 'cancelled'].includes(latest?.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!latest) {
    const data = await apiRequest(apiBase, `${QUEUE_API}/tasks/${encodeURIComponent(taskId)}`);
    latest = data.task;
  }
  const eventData = await apiRequest(
    apiBase,
    `${QUEUE_API}/tasks/${encodeURIComponent(taskId)}/events?afterSeq=${encodeURIComponent(
      String(afterSeq),
    )}&limit=200`,
  );
  return {
    ok: true,
    task: latest,
    events: Array.isArray(eventData.events) ? eventData.events : [],
  };
}

function automationBatchIdFromJob(jobId) {
  const id = String(jobId || '');
  if (!id.startsWith('job_batch_') || id.length <= 'job_batch_'.length) {
    throw new BridgeError('该 Job ID 不是自动化批次', 400);
  }
  return id.slice('job_batch_'.length);
}

function caseExecutionIdFromJob(jobId) {
  const id = String(jobId || '');
  if (!id.startsWith('job_agent_') || id.length <= 'job_agent_'.length) {
    throw new BridgeError('该 Job ID 不是 AI 用例运行', 400);
  }
  return id.slice('job_agent_'.length);
}

function casePlanIdFromJob(jobId) {
  const id = String(jobId || '');
  if (!id.startsWith('job_queue_') || id.length <= 'job_queue_'.length) {
    throw new BridgeError('该 Job ID 不是队列计划', 400);
  }
  return id.slice('job_queue_'.length);
}

function queueTaskIdFromJob(jobId) {
  const id = String(jobId || '');
  if (!id.startsWith('job_task_') || id.length <= 'job_task_'.length) {
    throw new BridgeError('该 Job ID 不是持久队列任务', 400);
  }
  return id.slice('job_task_'.length);
}

async function currentSpaceId(apiBase) {
  const spaces = await apiRequest(apiBase, `/${API_PREFIX.slice(1)}spaces`);
  return String(spaces.activeId || 'current');
}

async function readUnifiedJob(apiBase, jobId) {
  const spaceId = await currentSpaceId(apiBase);
  if (String(jobId).startsWith('job_batch_')) {
    const batchId = automationBatchIdFromJob(jobId);
    const data = await apiRequest(
      apiBase,
      `${CASE_AUTOMATION_API}/runs/${encodeURIComponent(batchId)}`,
    );
    if (!data.batch) throw new BridgeError('自动化任务不存在', 404);
    return {
      job: automationBatchToJob(data.batch, { spaceId }),
      sourceKind: 'automation_batch',
      source: data.batch,
    };
  }
  if (String(jobId).startsWith('job_agent_')) {
    const runId = caseExecutionIdFromJob(jobId);
    const data = await apiRequest(
      apiBase,
      `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}`,
    );
    if (!data.run) throw new BridgeError('AI 用例运行不存在', 404);
    return {
      job: caseExecutionToJob(data.run, { spaceId }),
      sourceKind: 'agent_run',
      source: data.run,
    };
  }
  if (String(jobId).startsWith('job_queue_')) {
    const planId = casePlanIdFromJob(jobId);
    const data = await apiRequest(
      apiBase,
      `${CASE_EXECUTION_API}/plans/${encodeURIComponent(planId)}`,
    );
    if (!data.plan) throw new BridgeError('队列计划不存在', 404);
    return {
      job: casePlanToJob(data.plan, { spaceId }),
      sourceKind: 'queue_batch',
      source: data.plan,
    };
  }
  if (String(jobId).startsWith('job_task_')) {
    const taskId = queueTaskIdFromJob(jobId);
    const data = await apiRequest(apiBase, `${QUEUE_API}/tasks/${encodeURIComponent(taskId)}`);
    if (!data.task) throw new BridgeError('持久队列任务不存在', 404);
    return {
      job: queueTaskToJob(data.task, { spaceId }),
      sourceKind: 'queue_task',
      source: data.task,
    };
  }
  throw new BridgeError('未知 Job ID 类型', 400);
}

async function readJobEvidenceResource(apiBase, resource, options = {}) {
  const offset = Math.max(0, Number(options.offset) || 0);
  const maxBytes = Math.max(1024, Math.min(64_000, Number(options.maxBytes) || 24_000));
  const base = new URL(`${apiBase.replace(/\/+$/, '')}/`);
  const target = new URL(String(resource.uri || ''), base);
  if (target.origin !== base.origin || !target.pathname.startsWith('/__tb_')) {
    throw new BridgeError('证据地址不在当前 Lantern 服务范围内', 400);
  }
  const isUiAutoLog = target.pathname === `${UI_AUTO_API}/run` && target.searchParams.has('id');
  if (isUiAutoLog) target.searchParams.set('offset', String(offset));
  const response = await fetch(target, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new BridgeError(`读取证据失败（HTTP ${response.status}）`, response.status);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  if (resource.kind === 'screenshot' || contentType.startsWith('image/')) {
    if (buffer.length > 8 * 1024 * 1024) {
      throw new BridgeError('截图超过 8MB，不能发送给模型', 413);
    }
    return {
      kind: 'image',
      mimeType: resource.mediaType || contentType.split(';')[0] || 'image/png',
      bytes: buffer.length,
      data: buffer.toString('base64'),
    };
  }

  const text = buffer.toString('utf8');
  if (contentType.includes('application/json')) {
    const data = JSON.parse(text);
    if (isUiAutoLog) {
      const log = typeof data.log === 'string' ? data.log : '';
      const clipped = log.length > maxBytes ? log.slice(0, maxBytes) : log;
      return {
        kind: 'json',
        bytes: buffer.length,
        data: { ...data, log: clipped },
        offset,
        nextOffset:
          Number.isFinite(Number(data.nextOffset)) && Number(data.nextOffset) > offset
            ? Number(data.nextOffset)
            : offset + clipped.length,
        truncated: clipped.length < log.length,
      };
    }
    return { kind: 'json', bytes: buffer.length, data };
  }
  const slice = text.slice(offset, offset + maxBytes);
  return {
    kind: 'text',
    bytes: buffer.length,
    text: slice,
    offset,
    nextOffset: offset + slice.length,
    truncated: offset + slice.length < text.length,
  };
}

async function loadRequirementBreakdownList(apiBase) {
  const data = await apiRequest(apiBase, `${REQ_BREAKDOWN_API}/list`);
  if (!Array.isArray(data.entries)) throw new BridgeError('需求拆解库数据不可用', 502);
  return { revision: Number(data.revision) || 0, entries: data.entries };
}

async function requireRequirementBreakdownRevision(apiBase, expectedRevision) {
  if (Number.isFinite(Number(expectedRevision)) && Number(expectedRevision) >= 0)
    return Number(expectedRevision);
  const data = await loadRequirementBreakdownList(apiBase);
  throw new BridgeError('修改需求拆解库必须提供 expectedRevision', 428, {
    currentRevision: data.revision,
  });
}

function parseBridgeArgs(argv = []) {
  const out = { url: '', dataRoot: '', port: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === '--url') out.url = String(argv[++i] || '');
    else if (value.startsWith('--url=')) out.url = value.slice('--url='.length);
    else if (value === '--data-root') out.dataRoot = String(argv[++i] || '');
    else if (value.startsWith('--data-root=')) out.dataRoot = value.slice('--data-root='.length);
    else if (value === '--port') out.port = Number(argv[++i]) || 0;
    else if (value.startsWith('--port=')) out.port = Number(value.slice('--port='.length)) || 0;
  }
  return out;
}

async function probeLantern(apiBase) {
  try {
    const data = await apiRequest(apiBase, `/${API_PREFIX.slice(1)}spaces`, {
      timeoutMs: 1500,
    });
    return data && typeof data === 'object' && Array.isArray(data.spaces);
  } catch {
    return false;
  }
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function ensureLanternApi({ url = '', dataRoot, port = 0 }) {
  const requested = cleanBase(url);
  if (requested) {
    if (!(await probeLantern(requested))) {
      throw new Error(`无法连接 Lantern 服务：${requested}`);
    }
    return { apiBase: requested, localServer: null };
  }

  const defaultBase = `http://127.0.0.1:${Number(port) || 4321}`;
  if (await probeLantern(defaultBase)) {
    return { apiBase: defaultBase, localServer: null };
  }

  if (!dataRoot) throw new Error('没有可用的 Lantern 服务，也没有配置数据池根');
  const chosenPort = Number(port) || (await freePort());
  const started = await startLocalServer({
    dataRoot,
    host: '127.0.0.1',
    port: chosenPort,
  });
  return {
    apiBase: cleanBase(started.url),
    localServer: started.server,
  };
}

async function listSpaceSkills(apiBase) {
  const data = await apiRequest(apiBase, SKILL_API, {
    method: 'POST',
    body: { action: 'list' },
  });
  return Array.isArray(data.skills) ? data.skills : [];
}

async function readSpaceSkill(apiBase, id) {
  const data = await apiRequest(apiBase, SKILL_API, {
    method: 'POST',
    body: { action: 'read', id: String(id || '').replace(/^space:/, '') },
  });
  return data.skill;
}

async function findSpaceSkillByLegacy(apiBase, legacyPath, { includeDisabled = false } = {}) {
  const skills = await listSpaceSkills(apiBase);
  return (
    skills.find(
      (item) => item.legacyPath === legacyPath && (includeDisabled || item.active !== false),
    ) || null
  );
}

async function requirementDocs(apiBase) {
  const data = await apiRequest(apiBase, `/${REQ_API.slice(1)}/list`);
  return Array.isArray(data.docs) ? data.docs : [];
}

async function findAnalysis(apiBase, { analysisId, sourcePath }) {
  const docs = await requirementDocs(apiBase);
  if (analysisId) return docs.find((doc) => doc.id === analysisId) || null;
  if (sourcePath) return docs.find((doc) => doc.sourcePath === sourcePath) || null;
  return null;
}

async function listRequirementEntries(apiBase, parent) {
  const data = await apiRequest(apiBase, `/${DOC_API.slice(1)}/list`, {
    method: 'POST',
    body: { path: parent || '.' },
  });
  return Array.isArray(data.entries) ? data.entries : [];
}

function uniqueUploadName(entries, originalName, ext) {
  const taken = new Set(
    (Array.isArray(entries) ? entries : [])
      .map((entry) => String(entry?.name || ''))
      .filter(Boolean),
  );
  if (!taken.has(originalName)) return originalName;
  const stem = path.basename(originalName, ext);
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  let name = `${stem}-${stamp}${ext}`;
  for (let suffix = 2; taken.has(name); suffix += 1) {
    name = `${stem}-${stamp}-${suffix}${ext}`;
  }
  return name;
}

async function readRequirementSource(apiBase, sourcePath) {
  const route = `/${REQ_API.slice(1)}/source?path=${encodeURIComponent(sourcePath)}`;
  return await apiRequest(apiBase, route, { timeoutMs: 60_000 });
}

async function withAnalysisSkillContext(apiBase, skillFile) {
  let entry = await findSpaceSkillByLegacy(apiBase, skillFile, { includeDisabled: true });
  if (!entry && SKILL_PROMPT_ROUTES[skillFile]) {
    // 新空间尚未打开过插件页时，先按插件边界补种子提示词，再迁移为空间技能。
    await apiRequest(apiBase, SKILL_PROMPT_ROUTES[skillFile]);
    await apiRequest(apiBase, SKILL_API, {
      method: 'POST',
      body: { action: 'migrate' },
    });
    entry = await findSpaceSkillByLegacy(apiBase, skillFile, { includeDisabled: true });
  }
  if (!entry) {
    throw new BridgeError(`未找到技能：${skillFile}`, 404);
  }
  if (entry.active === false) {
    throw new BridgeError(`技能已停用：${skillFile}`, 409, {
      skillId: entry.id,
      legacyPath: skillFile,
    });
  }
  return await readSpaceSkill(apiBase, entry.id);
}

async function prepareRequirementWorkflow(apiBase) {
  const current = await apiRequest(apiBase, CONFIG_API);
  const config = current.config || {};
  const plugins = config.plugins || {};
  const missing = REQUIREMENT_WORKFLOW_PLUGINS.filter((id) => plugins[id] !== true);
  if (missing.length) {
    await apiRequest(apiBase, CONFIG_API, {
      method: 'PUT',
      body: {
        configTarget: current.configTarget,
        config: {
          ...config,
          plugins: Object.fromEntries([
            ...Object.entries(plugins),
            ...REQUIREMENT_WORKFLOW_PLUGINS.map((id) => [id, true]),
          ]),
        },
      },
    });
  }
  await Promise.all(
    [
      `/${API_PREFIX.slice(1)}reqanalysis/prompt`,
      `/${API_PREFIX.slice(1)}storyreview/prompt`,
      `/${API_PREFIX.slice(1)}testpoints/prompt`,
    ].map((route) => apiRequest(apiBase, route)),
  );
  await apiRequest(apiBase, SKILL_API, {
    method: 'POST',
    body: { action: 'migrate' },
  });
  const skills = await listSpaceSkills(apiBase);
  const enabled = Object.fromEntries(REQUIREMENT_WORKFLOW_PLUGINS.map((id) => [id, true]));
  return {
    enabled,
    changed: missing.length > 0,
    missing,
    skillCount: skills.filter((skill) => skill.active !== false).length,
    skills: skills
      .filter((skill) => skill.active !== false)
      .map((skill) => ({
        id: skill.id,
        name: skill.name,
        variant: skill.variant,
        version: skill.version,
        legacyPath: skill.legacyPath,
      })),
  };
}

function artifactUrl(apiBase, doc) {
  return `${cleanBase(apiBase)}/requirement-analysis/?id=${encodeURIComponent(doc.id)}`;
}

function requireExpectedRevision(analysis, expectedRevision) {
  const currentRevision = analysisRevision(analysis);
  if (!expectedRevision) {
    throw new BridgeError('修改已有需求分析必须提供 expectedRevision；请先重新读取最新内容', 428, {
      analysisId: analysis.id,
      currentRevision,
      currentUpdatedAt: analysis.updatedAt || '',
    });
  }
  if (expectedRevision !== currentRevision) {
    throw new BridgeError('需求分析已被更新，请重新读取后再修改', 409, {
      analysisId: analysis.id,
      currentRevision,
      currentUpdatedAt: analysis.updatedAt || '',
    });
  }
  return currentRevision;
}

const REPORT_DATE = /^\d{4}-\d{2}-\d{2}$/;
const REPORT_SOURCE_LABELS = {
  todos: '待办事项',
  tasks: '任务管理',
  testStats: '通用测试统计',
  caseExec: '用例执行统计',
};
const REPORT_SOURCE_ROUTES = {
  todos: '/__tb_todos',
  tasks: '/__tb_tasks',
  testStats: '/__tb_test_stats',
  caseExec: '/__tb_case_exec',
};

function localDateString(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function reportDateRange(input = {}, now = new Date()) {
  const from = String(input.from || '').trim();
  const to = String(input.to || '').trim();
  if (from || to) {
    if (!REPORT_DATE.test(from) || !REPORT_DATE.test(to)) {
      throw new BridgeError('自定义汇报区间必须同时提供 YYYY-MM-DD 格式的 from 和 to');
    }
    if (from > to) throw new BridgeError('汇报开始日期不能晚于结束日期');
    const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000;
    if (days > 366) throw new BridgeError('单次汇报区间最多 366 天');
    return { from, to, label: `自定义区间（${from} ~ ${to}）` };
  }
  const kind = ['day', 'week', 'month'].includes(input.kind) ? input.kind : 'week';
  if (kind === 'day') {
    const day = localDateString(now);
    return { from: day, to: day, label: `日报（${day}）` };
  }
  if (kind === 'month') {
    const fromDate = new Date(now.getFullYear(), now.getMonth(), 1);
    const toDate = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    return {
      from: localDateString(fromDate),
      to: localDateString(toDate),
      label: `月报（${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}）`,
    };
  }
  const offset = now.getDay() === 0 ? -6 : 1 - now.getDay();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
  return {
    from: localDateString(monday),
    to: localDateString(sunday),
    label: `周报（${localDateString(monday)} ~ ${localDateString(sunday)}）`,
  };
}

function reportOverlaps(start, end, from, to) {
  const first = REPORT_DATE.test(start) ? start : REPORT_DATE.test(end) ? end : '';
  const second = REPORT_DATE.test(end) ? end : REPORT_DATE.test(start) ? start : '';
  if (!first || !second) return false;
  const low = first <= second ? first : second;
  const high = first <= second ? second : first;
  return low <= to && high >= from;
}

function reportItemInRange(source, item, from, to) {
  if (source === 'todos' || source === 'tasks') {
    if (item.startDate || item.dueDate) {
      return reportOverlaps(item.startDate, item.dueDate, from, to);
    }
    const created = String(item.createdAt || '').slice(0, 10);
    return REPORT_DATE.test(created) && created >= from && created <= to;
  }
  if (source === 'testStats') {
    return (
      item.draft !== true &&
      REPORT_DATE.test(String(item.date || '')) &&
      item.date >= from &&
      item.date <= to
    );
  }
  if (source === 'caseExec') {
    if (item.draft === true) return false;
    const date = String(item.date || '');
    if (REPORT_DATE.test(date) && date >= from && date <= to) return true;
    return reportOverlaps(String(item.startDate || date), String(item.endDate || date), from, to);
  }
  return false;
}

function reportSourceMarkdown(source, status) {
  const title = `### ${REPORT_SOURCE_LABELS[source]}`;
  if (status.status === 'missing') {
    return `${title}\n\n数据源读取失败：${status.error || '未知错误'}。此项是缺失，不是零记录。\n`;
  }
  if (!status.items.length) return `${title}\n\n已成功读取，本期无相关记录。\n`;
  const lines = [title, ''];
  for (const item of status.items) {
    if (source === 'todos' || source === 'tasks') {
      lines.push(
        `- ${item.title || '（无标题）'}（${item.status || '未设置状态'}${item.startDate || item.dueDate ? ` · ${item.startDate || '—'} ~ ${item.dueDate || '—'}` : ''}）`,
      );
    } else if (source === 'testStats') {
      lines.push(
        `- ${item.date} · ${(item.dimensions || []).join(' / ') || '未选维度'}：${item.count}`,
      );
    } else {
      lines.push(
        `- ${item.date || '—'} · ${item.project || '（无项目）'}：总数 ${item.total ?? 0} · 待执行 ${item.pending ?? 0} · 已执行 ${item.executed ?? 0}`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * @param {{ apiBase: string, version?: string }} opts
 */
export function createLanternMcpServer({ apiBase, version = '1.0.0' }) {
  const server = new McpServer(
    { name: 'lantern-harness', version, title: 'Lantern Harness Capabilities' },
    {
      instructions:
        'Lantern 提供测试业务规则、需求文档、需求分析、需求拆解库、测试点、按功能/接口/性能/自动化类型分派的用例生成、UI 自动化项目与脚本生成、自动化批量运行、缺陷规则与提交、业务地图和确定性校验。MCP 客户端或编排器可以做前置规划、后置复核和失败接管，Lantern 负责业务执行、校验与正式持久化。需求分析可列举和批量删除；需求拆解库通过 lantern_requirement_breakdown_* 管理本地 XMind 文件；用户只说“生成测试用例”时先用 lantern_case_generation_setup 获取类型、需求、故事、测试点、模板、XMind、多个业务地图系统和输出格式候选，默认在聊天中用编号选项确认，再把配置传给 lantern_case_generation_context 并校验、保存；UI 自动化项目通过 lantern_uiauto_* 管理，功能用例转换与正式运行通过 lantern_case_automation_* 管理；用例执行通过 lantern_case_execution_* 对单条用例启动 AI 浏览器执行、等待、停止、确认写回和同步统计；业务地图系统、目录、功能、流程、登录状态和本地资料可通过对应 lantern_business_* 工具管理，AI 目录/流程识别通过 lantern_business_assistant_* 启动和控制，Lantern 模型失败但页面检查点可用时通过 assistant_context 交给 MCP 客户端继续；缺陷规则、草稿、提交和回执通过 lantern_defect_* 管理。业务地图写入必须携带 expectedRevision。需要推理时先读取上下文，生成结构化结果后通过 Lantern 保存工具写回。通用测试统计通过 lantern_test_stats_* 查询、按日期/维度汇总、维护记录和维度；写入必须携带最新 expectedRevision，冲突后重新读取。外接 MCP（如腾讯文档）通过 lantern_mcp_tools 发现、lantern_mcp_call 调用，复用当前空间连接和权限。不要用浏览器点击 Lantern 页面。',
    },
  );
  const reportContexts = new Map();
  const reportPreviews = new Map();
  const workflowPreviews = new Map();
  const workflowApplied = new Map();

  function trimMemory(map, max = 50) {
    while (map.size > max) map.delete(map.keys().next().value);
  }

  function workflowHash(base64, text) {
    return base64 !== undefined
      ? crypto.createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex')
      : sha256(text);
  }

  async function readTemplateState(documentPath) {
    try {
      const data = await apiRequest(apiBase, '/__tb_templates/read', {
        method: 'POST',
        body: { path: documentPath },
      });
      return data.encoding === 'base64'
        ? {
            exists: true,
            encoding: 'base64',
            contentBase64: data.contentBase64 || '',
            revision: workflowHash(data.contentBase64 || '', ''),
          }
        : {
            exists: true,
            encoding: 'utf-8',
            content: data.content || '',
            revision: workflowHash(undefined, data.content || ''),
          };
    } catch (error) {
      if (error instanceof BridgeError && error.status === 404) {
        return { exists: false, encoding: 'utf-8', content: '', revision: 'new' };
      }
      throw error;
    }
  }

  async function buildWorkflowPreview(input) {
    const changes = Array.isArray(input.changes) ? input.changes.slice(0, 100) : [];
    if (!changes.length) throw new BridgeError('changes 至少包含一项', 400);
    const operations = [];
    const conflicts = [];
    const seen = new Set();
    const skills = await listSpaceSkills(apiBase);
    for (let index = 0; index < changes.length; index += 1) {
      const change = changes[index];
      const scope = change.scope;
      const action = change.action;
      if (scope === 'skill') {
        const target = action === 'create' ? `name:${change.name || ''}` : `id:${change.id || ''}`;
        if (seen.has(`${scope}:${target}`)) {
          conflicts.push({ index, code: 'DUPLICATE_TARGET', message: '同一技能在批次中重复出现' });
          continue;
        }
        seen.add(`${scope}:${target}`);
        if (action === 'create') {
          const name = String(change.name || '').trim();
          if (!name || String(change.content || '').trim().length < 1) {
            conflicts.push({ index, code: 'INVALID_SKILL', message: '新技能需要 name 和 content' });
            continue;
          }
          if (skills.some((skill) => skill.name === name || skill.legacyPath === `${name}.md`)) {
            conflicts.push({
              index,
              code: 'SKILL_NAME_EXISTS',
              message: `技能名称已存在：${name}`,
            });
            continue;
          }
          operations.push({
            index,
            scope,
            action,
            name,
            content: String(change.content),
            previewHash: sha256(String(change.content)),
          });
          continue;
        }
        if (action === 'update') {
          let current;
          try {
            current = await readSpaceSkill(apiBase, String(change.id || ''));
          } catch {
            conflicts.push({
              index,
              code: 'SKILL_NOT_FOUND',
              message: `技能不存在：${change.id || ''}`,
            });
            continue;
          }
          if (!change.expectedHash || change.expectedHash !== current.hash) {
            conflicts.push({
              index,
              code: 'SKILL_HASH_CONFLICT',
              message: '技能 expectedHash 缺失或与当前版本不一致',
              currentHash: current.hash,
            });
            continue;
          }
          const content = change.content === undefined ? current.content : String(change.content);
          const instructions =
            change.instructions === undefined ? current.instructions : String(change.instructions);
          const description =
            change.description === undefined ? current.description : String(change.description);
          if (
            content === current.content &&
            instructions === current.instructions &&
            description === current.description
          ) {
            operations.push({ index, scope, action: 'noop', id: current.id, reason: '内容未变化' });
          } else {
            operations.push({
              index,
              scope,
              action,
              id: current.id,
              patch: {
                hash: current.hash,
                content,
                instructions,
                description,
              },
              beforeHash: current.hash,
              afterHash: sha256(`${content}\0${instructions}`),
            });
          }
          continue;
        }
        conflicts.push({
          index,
          code: 'SKILL_ACTION_UNSUPPORTED',
          message: '技能批量操作只支持 create / update',
        });
        continue;
      }
      if (scope === 'template') {
        const documentPath = String(change.path || '')
          .trim()
          .replace(/^\/+/, '');
        const target = documentPath;
        if (!documentPath || seen.has(`${scope}:${target}`)) {
          conflicts.push({
            index,
            code: !documentPath ? 'TEMPLATE_PATH_REQUIRED' : 'DUPLICATE_TARGET',
            message: !documentPath ? '模板操作需要 path' : '同一模板在批次中重复出现',
          });
          continue;
        }
        seen.add(`${scope}:${target}`);
        const current = await readTemplateState(documentPath);
        if (action === 'write') {
          const hasText = typeof change.content === 'string';
          const hasBinary =
            typeof change.contentBase64 === 'string' && change.contentBase64.length > 0;
          if (!hasText && !hasBinary) {
            conflicts.push({
              index,
              code: 'TEMPLATE_CONTENT_REQUIRED',
              message: '模板写入需要 content 或 contentBase64',
            });
            continue;
          }
          const expected = String(change.expectedRevision || '').trim();
          if (!expected || expected !== current.revision) {
            conflicts.push({
              index,
              code: current.exists
                ? 'TEMPLATE_REVISION_CONFLICT'
                : 'TEMPLATE_NEW_REVISION_REQUIRED',
              message: current.exists
                ? '模板 expectedRevision 缺失或与当前内容不一致'
                : '新建模板的 expectedRevision 必须为 new',
              currentRevision: current.revision,
            });
            continue;
          }
          const afterBase64 = hasBinary
            ? String(change.contentBase64)
            : Buffer.from(String(change.content), 'utf8').toString('base64');
          const afterRevision = workflowHash(afterBase64, '');
          if (current.exists && afterRevision === current.revision) {
            operations.push({
              index,
              scope,
              action: 'noop',
              path: documentPath,
              reason: '内容未变化',
            });
          } else {
            operations.push({
              index,
              scope,
              action: hasBinary ? 'write-binary' : 'write-text',
              path: documentPath,
              ...(hasBinary ? { contentBase64: afterBase64 } : { content: String(change.content) }),
              expectedRevision: current.revision,
              afterRevision,
            });
          }
          continue;
        }
        if (!current.exists) {
          conflicts.push({
            index,
            code: 'TEMPLATE_NOT_FOUND',
            message: `模板不存在：${documentPath}`,
          });
          continue;
        }
        if (String(change.expectedRevision || '') !== current.revision) {
          conflicts.push({
            index,
            code: 'TEMPLATE_REVISION_CONFLICT',
            message: '模板 expectedRevision 缺失或与当前内容不一致',
            currentRevision: current.revision,
          });
          continue;
        }
        if (action === 'rename') {
          if (!String(change.name || '').trim()) {
            conflicts.push({ index, code: 'TEMPLATE_NAME_REQUIRED', message: '重命名需要 name' });
            continue;
          }
          operations.push({
            index,
            scope,
            action,
            path: documentPath,
            name: String(change.name).trim(),
            expectedRevision: current.revision,
          });
          continue;
        }
        if (action === 'delete') {
          operations.push({
            index,
            scope,
            action,
            path: documentPath,
            expectedRevision: current.revision,
          });
          continue;
        }
        conflicts.push({
          index,
          code: 'TEMPLATE_ACTION_UNSUPPORTED',
          message: '模板批量操作只支持 write / rename / delete',
        });
        continue;
      }
      conflicts.push({
        index,
        code: 'SCOPE_UNSUPPORTED',
        message: 'scope 只支持 skill 或 template',
      });
    }
    const previewRevision = sha256(JSON.stringify({ changes, operations, conflicts }));
    const previewId = crypto.randomUUID();
    const preview = {
      previewId,
      previewRevision,
      input: { changes },
      operations,
      conflicts,
      canApply: conflicts.length === 0 && operations.length > 0,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    };
    workflowPreviews.set(previewId, preview);
    trimMemory(workflowPreviews);
    return preview;
  }

  server.registerTool(
    'lantern_status',
    {
      title: 'Lantern 状态',
      description: '检查 Lantern 本地能力服务、当前活动空间和可用空间列表。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => {
      const spaces = await apiRequest(apiBase, `/${API_PREFIX.slice(1)}spaces`);
      return toolResult({
        ok: true,
        apiBase,
        activeId: spaces.activeId || '',
        spaces: spaces.spaces || [],
      });
    }),
  );

  server.registerTool(
    'lantern_capabilities',
    {
      title: '读取 Lantern MCP 能力清单',
      description:
        '返回服务版本、稳定工具域、功能开关、交互工具与持久化 Job 模式，以及观测、截图和自动化契约版本。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => toolResult(mcpCapabilityManifest({ version }))),
  );

  server.registerTool(
    'lantern_model_status',
    {
      title: '读取模型能力与本地健康状态',
      description:
        '返回当前全局模型提供商的脱敏能力、提供商类型、主机、配置状态和健康检查；Ollama 会只读探测版本与已安装模型，不返回 API Key、Cookie、密码或原始私有配置。',
      inputSchema: {
        probe: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ probe }) => {
      const query = probe === false ? '?probe=0' : '';
      return toolResult(await apiRequest(apiBase, `${CONFIG_API}/model-status${query}`));
    }),
  );

  server.registerTool(
    'lantern_oracle_providers',
    {
      title: '列出 Lantern Oracle Provider',
      description:
        '返回当前空间脱敏后的只读连接器能力、环境、审批策略和配置 revision；不返回凭证引用值或本机敏感路径。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => {
      const data = await apiRequest(apiBase, `${ORACLE_API}/providers`);
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_oracle_provider_preview',
    {
      title: '预览 Oracle Provider 配置',
      description:
        '校验文件、HTTP 和 SQLite Provider 配置并返回脱敏结果；可写 HTTP / 文件 Provider 必须显式配置方法、路径或文件白名单，不会保存配置，也不接受明文凭证。',
      inputSchema: {
        providers: z.array(z.record(z.string(), z.unknown())).min(1).max(50),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ providers }) => {
      const data = await apiRequest(apiBase, `${ORACLE_API}/providers/preview`, {
        method: 'POST',
        body: { providers },
      });
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_oracle_provider_apply',
    {
      title: '保存 Oracle Provider 配置',
      description:
        '按 expectedRevision 保存已校验的 Provider 引用配置；凭证只能使用 env: 或 secret: 引用，不接受明文密钥。',
      inputSchema: {
        expectedRevision: z.string().min(1).max(128),
        providers: z.array(z.record(z.string(), z.unknown())).max(50),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    protectedTool(async ({ expectedRevision, providers }) => {
      const data = await apiRequest(apiBase, `${ORACLE_API}/providers`, {
        method: 'PUT',
        body: { expectedRevision, providers },
      });
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_oracle_query',
    {
      title: '执行只读 Oracle 查询',
      description:
        '通过已配置 Provider 读取 HTTP、SQLite、文件或白名单环境变量，只生成脱敏证据引用；拒绝写方法、跨源、目录穿越和 SQL 写操作。',
      inputSchema: {
        providerId: z.string().min(1).max(120),
        label: z.string().max(200).optional(),
        method: z.enum(['GET', 'HEAD', 'OPTIONS']).optional(),
        path: z.string().max(1000).optional(),
        url: z.string().max(4000).optional(),
        query: z.record(z.string(), z.unknown()).optional(),
        sql: z.string().max(20_000).optional(),
        params: z
          .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .max(100)
          .optional(),
        filePath: z.string().max(1000).optional(),
        keys: z.array(z.string()).max(50).optional(),
        maxRows: z.number().int().min(1).max(2000).optional(),
        maxBytes: z
          .number()
          .int()
          .min(256)
          .max(5 * 1024 * 1024)
          .optional(),
        timeoutMs: z.number().int().min(1).max(60_000).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protectedTool(async (args) => {
      const data = await apiRequest(apiBase, `${ORACLE_API}/query`, {
        method: 'POST',
        body: args,
        timeoutMs: 65_000,
      });
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_oracle_fixture_preview',
    {
      title: '预览测试数据夹具',
      description:
        '为显式允许写入的 SQLite 表、HTTP 白名单请求或白名单新文件生成隔离命名空间和结构化计划；校验目标、敏感字段、运行环境和审批要求，不写入测试数据。',
      inputSchema: {
        idempotencyKey: z.string().min(1).max(120),
        projectId: z.string().max(240).optional(),
        runId: z.string().max(240).optional(),
        providerId: z.string().min(1).max(120),
        operations: z
          .array(
            z.object({
              id: z.string().max(120).optional(),
              table: z.string().min(1).max(64).optional(),
              values: z.record(z.string(), z.unknown()).optional(),
              method: z.enum(['POST', 'PUT', 'PATCH']).optional(),
              path: z.string().min(1).max(500).optional(),
              resourceId: z.string().min(1).max(200).optional(),
              query: z.record(z.string(), z.unknown()).optional(),
              body: z.unknown().optional(),
              content: z.unknown().optional(),
            }),
          )
          .min(1)
          .max(50),
        expiresInMs: z.number().int().min(1000).max(3_600_000).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    protectedTool(async (args) => {
      const data = await apiRequest(apiBase, `${ORACLE_API}/fixtures/preview`, {
        method: 'POST',
        body: args,
      });
      if (data.plan?.approvalUrl?.startsWith('/')) {
        data.plan.approvalUrl = `${cleanBase(apiBase)}${data.plan.approvalUrl}`;
      }
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_oracle_fixture_apply',
    {
      title: '应用测试数据夹具',
      description:
        '按预览 revision 应用结构化 SQLite 插入、HTTP 白名单请求或文件新建；高风险计划必须提供本地审批页批准的 approvalId，失败时自动逆序清理已写资源。',
      inputSchema: {
        planId: z.string().min(1).max(120),
        expectedRevision: z.string().min(1).max(128),
        approvalId: z.string().min(1).max(120).optional(),
        approvalConfirmed: z.boolean().optional(),
        approvalNote: z.string().max(1000).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async (args) => {
      const data = await apiRequest(apiBase, `${ORACLE_API}/fixtures/apply`, {
        method: 'POST',
        body: args,
        timeoutMs: 65_000,
      });
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_oracle_approval_get',
    {
      title: '读取高风险写入审批',
      description:
        '读取本机审批页记录的待确认 / 已批准 / 已拒绝 / 已使用状态、风险和有效期；不返回页面确认凭证。',
      inputSchema: { approvalId: z.string().min(1).max(120) },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ approvalId }) => {
      const data = await apiRequest(
        apiBase,
        `${ORACLE_API}/approvals/${encodeURIComponent(approvalId)}/status`,
      );
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_oracle_audit_list',
    {
      title: '读取 Oracle 写操作审计',
      description:
        '按时间读取高风险审批、一次性授权消费、夹具写入和清理审计事件；不包含审批页面凭证、SQLite 路径或字段值。',
      inputSchema: {
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ limit = 100 }) => {
      const data = await apiRequest(apiBase, `${ORACLE_API}/audit?limit=${limit}`);
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_oracle_fixture_cleanup',
    {
      title: '清理测试数据夹具',
      description:
        '按持久化账本逆序清理精确 SQLite 主键、HTTP 资源和本次新建文件；单项失败不影响其他资源，无法清理时返回告警和未解决数量。',
      inputSchema: {
        fixtureId: z.string().min(1).max(120),
        maxAttempts: z.number().int().min(1).max(20).optional(),
        timeoutMs: z.number().int().min(1).max(120_000).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async (args) => {
      const data = await apiRequest(apiBase, `${ORACLE_API}/fixtures/cleanup`, {
        method: 'POST',
        body: args,
        timeoutMs: 65_000,
      });
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_oracle_fixtures',
    {
      title: '列出测试数据清理账本',
      description: '列出当前空间持久化 fixture 账本、执行状态和是否仍有未清理资源。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => {
      const data = await apiRequest(apiBase, `${ORACLE_API}/fixtures`);
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_oracle_fixture_get',
    {
      title: '读取测试数据清理账本',
      description: '按 fixtureId 读取持久化账本、逐项写入状态和逆序清理告警。',
      inputSchema: { fixtureId: z.string().min(1).max(120) },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ fixtureId }) => {
      const data = await apiRequest(
        apiBase,
        `${ORACLE_API}/fixtures/${encodeURIComponent(fixtureId)}`,
      );
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_oracle_evidence_list',
    {
      title: '列出 Oracle 证据',
      description:
        '按来源或 Provider 分页列出当前空间持久化的脱敏证据摘要，并返回 total、nextOffset 与 revision；重启后仍可读取，不返回正文。',
      inputSchema: {
        source: z.enum(['ui', 'api', 'database', 'file', 'custom']).optional(),
        providerId: z.string().max(120).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ source, providerId, limit = 50, offset = 0 }) => {
      const query = new URLSearchParams();
      if (source) query.set('source', source);
      if (providerId) query.set('providerId', providerId);
      query.set('limit', String(limit));
      query.set('offset', String(offset));
      const suffix = query.size ? `?${query}` : '';
      const data = await apiRequest(apiBase, `${ORACLE_API}/evidence${suffix}`);
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_oracle_evidence_read',
    {
      title: '读取 Oracle 证据',
      description: '按 evidenceRef 读取已脱敏的 JSON 证据正文和 SHA-256 摘要。',
      inputSchema: {
        evidenceRef: z.string().min(1).max(120),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ evidenceRef }) => {
      const data = await apiRequest(
        apiBase,
        `${ORACLE_API}/evidence/${encodeURIComponent(evidenceRef)}`,
      );
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_oracle_evaluate',
    {
      title: '预览确定性 Oracle 判定',
      description:
        '只依据已采集证据和结构化断言判定 passed、failed 或 needs_manual；任一断言失败即失败，证据不足要求人工确认，不接受模型自定义规则代码。',
      inputSchema: {
        requiredSources: z
          .array(z.enum(['ui', 'api', 'database', 'file', 'custom']))
          .max(5)
          .optional(),
        assertions: z
          .array(
            z.object({
              id: z.string().max(120).optional(),
              name: z.string().max(200).optional(),
              source: z.enum(['ui', 'api', 'database', 'file', 'custom']),
              providerId: z.string().min(1).max(120),
              evidenceRef: z.string().min(1).max(120),
              path: z.union([z.string().max(400), z.array(z.string().max(80)).max(24)]).optional(),
              operator: z.enum([
                'equals',
                'not_equals',
                'contains',
                'not_contains',
                'includes',
                'not_includes',
                'ordered_equals',
                'matches',
                'exists',
                'truthy',
                'falsy',
                'greater_than',
                'greater_than_or_equal',
                'less_than',
                'less_than_or_equal',
                'length_equals',
                'custom',
              ]),
              expected: z.unknown().optional(),
              customRule: z.string().max(120).optional(),
              allowSimulated: z.boolean().optional(),
            }),
          )
          .min(1)
          .max(100),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ assertions, requiredSources }) => {
      const data = await apiRequest(apiBase, `${ORACLE_API}/evaluate`, {
        method: 'POST',
        body: { assertions, requiredSources },
      });
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_job_submit',
    {
      title: '提交 Lantern 异步任务',
      description:
        '按统一 Job 信封提交可持久化任务；支持 automation_batch、agent_run、queue_batch 和持久队列 queue_task（含 api_run / perf_run / platform_run），并使用幂等键避免重复执行。提交 perf_run 时必须在 payload 中单独传入 confirmLoad=true；platform_run 在 payload 提供 target 与 plan。',
      inputSchema: {
        kind: z.enum(['automation_batch', 'agent_run', 'queue_batch', 'queue_task']),
        idempotencyKey: z.string().min(1).max(120),
        automationCaseIds: z.array(z.string()).min(1).optional(),
        env: z.string().max(80).optional(),
        shardPolicy: z
          .object({
            dimensions: z
              .array(z.enum(['project', 'role', 'environment', 'version']))
              .max(4)
              .optional(),
            maxShardSize: z.number().int().min(1).max(100).optional(),
          })
          .optional(),
        title: z.string().max(200).optional(),
        goal: z
          .union([
            z.string().min(1).max(4000),
            z.object({
              title: z.string().max(200).optional(),
              text: z.string().min(1).max(4000),
              acceptanceCriteria: z.array(z.string()).max(30).optional(),
            }),
          ])
          .optional(),
        acceptanceCriteria: z.array(z.string()).max(30).optional(),
        casePath: z.string().optional(),
        rowIndex: z.number().int().nonnegative().optional(),
        url: z.string().optional(),
        storageStatePath: z.string().optional(),
        allowedOrigins: z.array(z.string()).optional(),
        networkRules: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
        fixtureIds: z.array(z.string().min(1).max(120)).max(20).optional(),
        budget: z
          .object({
            maxRounds: z.number().int().min(1).max(200).optional(),
            maxTools: z.number().int().min(1).max(2000).optional(),
            maxElapsedMs: z.number().int().min(1000).max(86_400_000).optional(),
            maxRepeatedActions: z.number().int().min(1).max(20).optional(),
            maxTokens: z.number().int().min(100).max(100_000_000).optional(),
            maxToolErrors: z.number().int().min(1).max(100).optional(),
            maxEstimatedCost: z.number().nonnegative().optional(),
            inputCostPerMillion: z.number().nonnegative().optional(),
            outputCostPerMillion: z.number().nonnegative().optional(),
          })
          .optional(),
        environment: z
          .object({
            name: z.string(),
            role: z.string().optional(),
            build: z.string().optional(),
            dataNote: z.string().optional(),
          })
          .optional(),
        queueKind: z
          .enum([
            'agent_run',
            'automation_batch',
            'api_run',
            'perf_run',
            'platform_run',
            'case_item',
            'case_execution_plan',
            'custom',
          ])
          .optional(),
        payload: z.record(z.string(), z.unknown()).optional(),
        requirements: z
          .object({
            browsers: z.array(z.string()).max(50).optional(),
            os: z.array(z.string()).max(10).optional(),
            projects: z.array(z.string()).max(50).optional(),
            credentials: z.array(z.string()).max(50).optional(),
            tags: z.array(z.string()).max(50).optional(),
          })
          .optional(),
        resources: z.array(z.string()).max(100).optional(),
        priority: z.number().int().min(-1000).max(1000).optional(),
        maxAttempts: z.number().int().min(1).max(20).optional(),
        expectedFileHash: z.string().optional(),
        caseIds: z.array(z.string()).min(1).optional(),
        engine: z.enum(['browser', 'automation']).optional(),
        projectId: z.string().optional(),
        taskId: z.string().optional(),
        setupTaskId: z.string().optional(),
        cleanupTaskId: z.string().optional(),
        file: z.string().optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async (args) => {
      const spaceId = await currentSpaceId(apiBase);
      let job;
      if (args.kind === 'automation_batch') {
        if (!args.automationCaseIds?.length) {
          throw new BridgeError('提交 automation_batch 必须选择 automationCaseIds', 400);
        }
        const data = await apiRequest(apiBase, `${CASE_AUTOMATION_API}/runs`, {
          method: 'POST',
          body: {
            automationCaseIds: args.automationCaseIds,
            env: args.env,
            idempotencyKey: args.idempotencyKey,
            shardPolicy: args.shardPolicy,
          },
          timeoutMs: 30_000,
        });
        if (!data.batch) throw new BridgeError('自动化任务创建失败', 502);
        job = automationBatchToJob(data.batch, { spaceId });
      } else if (args.kind === 'agent_run') {
        if (args.goal) {
          if (!args.url) throw new BridgeError('目标驱动 agent_run 必须提供 url', 400);
          const data = await apiRequest(apiBase, `${CASE_EXECUTION_API}/goals`, {
            method: 'POST',
            body: {
              title: args.title,
              goal: args.goal,
              acceptanceCriteria: args.acceptanceCriteria,
              url: args.url,
              storageStatePath: args.storageStatePath,
              allowedOrigins: args.allowedOrigins,
              networkRules: args.networkRules,
              fixtureIds: args.fixtureIds,
              projectId: args.projectId,
              environment: args.environment,
              budget: args.budget,
              idempotencyKey: args.idempotencyKey,
            },
            timeoutMs: 60_000,
          });
          if (!data.run) throw new BridgeError('目标 Agent 任务创建失败', 502);
          job = caseExecutionToJob(data.run, { spaceId });
        } else {
          if (!args.casePath || args.rowIndex == null || !args.url) {
            throw new BridgeError(
              '提交 agent_run 必须提供 goal，或 casePath、rowIndex 和 url',
              400,
            );
          }
          const data = await apiRequest(apiBase, `${CASE_EXECUTION_API}/runs`, {
            method: 'POST',
            body: {
              casePath: args.casePath,
              rowIndex: args.rowIndex,
              url: args.url,
              storageStatePath: args.storageStatePath,
              allowedOrigins: args.allowedOrigins,
              networkRules: args.networkRules,
              fixtureIds: args.fixtureIds,
              projectId: args.projectId,
              environment: args.environment,
              budget: args.budget,
              idempotencyKey: args.idempotencyKey,
            },
            timeoutMs: 60_000,
          });
          if (!data.run) throw new BridgeError('AI 用例任务创建失败', 502);
          job = caseExecutionToJob(data.run, { spaceId });
        }
      } else if (args.kind === 'queue_batch') {
        if (
          !args.casePath ||
          !args.expectedFileHash ||
          !args.caseIds?.length ||
          !args.environment
        ) {
          throw new BridgeError(
            '提交 queue_batch 必须提供 casePath、expectedFileHash、caseIds 和 environment',
            400,
          );
        }
        const created = await apiRequest(apiBase, `${CASE_EXECUTION_API}/plans`, {
          method: 'POST',
          body: {
            casePath: args.casePath,
            expectedFileHash: args.expectedFileHash,
            caseIds: args.caseIds,
            engine: args.engine || 'browser',
            url: args.url,
            storageStatePath: args.storageStatePath,
            allowedOrigins: args.allowedOrigins,
            environment: args.environment,
            projectId: args.projectId,
            taskId: args.taskId,
            setupTaskId: args.setupTaskId,
            cleanupTaskId: args.cleanupTaskId,
            file: args.file,
            idempotencyKey: args.idempotencyKey,
          },
          timeoutMs: 30_000,
        });
        let plan = created.plan;
        if (!plan) throw new BridgeError('队列任务创建失败', 502);
        if (plan.status === 'draft') {
          const started = await apiRequest(
            apiBase,
            `${CASE_EXECUTION_API}/plans/${encodeURIComponent(plan.id)}/start`,
            { method: 'POST', body: {}, timeoutMs: 30_000 },
          );
          plan = started.plan || plan;
        }
        job = casePlanToJob(plan, { spaceId });
      } else if (args.queueKind === 'api_run') {
        if (!args.payload?.scenario || typeof args.payload.scenario !== 'object') {
          throw new BridgeError('提交 api_run 必须在 payload.scenario 提供 API 场景对象', 400);
        }
        const data = await apiRequest(apiBase, `${API_RUN_API}/runs`, {
          method: 'POST',
          body: {
            idempotencyKey: args.idempotencyKey,
            scenario: args.payload.scenario,
          },
          timeoutMs: 30_000,
        });
        if (!data.task) throw new BridgeError('API 运行任务创建失败', 502);
        job = queueTaskToJob(data.task, { spaceId });
      } else if (args.queueKind === 'perf_run') {
        if (!args.payload?.scenario || typeof args.payload.scenario !== 'object') {
          throw new BridgeError('提交 perf_run 必须在 payload.scenario 提供性能场景对象', 400);
        }
        if (args.payload.confirmLoad !== true) {
          throw new BridgeError(
            '提交 perf_run 必须在 payload.confirmLoad=true 明确确认开始性能负载',
            400,
          );
        }
        const data = await apiRequest(apiBase, `${PERF_RUN_API}/runs`, {
          method: 'POST',
          body: {
            idempotencyKey: args.idempotencyKey,
            scenario: args.payload.scenario,
            confirmLoad: true,
          },
          timeoutMs: 30_000,
        });
        if (!data.task) throw new BridgeError('性能运行任务创建失败', 502);
        job = queueTaskToJob(data.task, { spaceId });
      } else if (args.queueKind === 'platform_run') {
        if (!args.payload?.target || typeof args.payload.target !== 'object') {
          throw new BridgeError('提交 platform_run 必须在 payload.target 提供平台目标', 400);
        }
        if (!Array.isArray(args.payload?.plan) || !args.payload.plan.length) {
          throw new BridgeError('提交 platform_run 必须在 payload.plan 提供步骤', 400);
        }
        const data = await apiRequest(apiBase, `${UI_AUTO_API}/platform-runs`, {
          method: 'POST',
          body: {
            idempotencyKey: args.idempotencyKey,
            target: args.payload.target,
            plan: args.payload.plan,
            title: args.title || args.payload.title,
            caseKey: args.payload.caseKey,
            projectId: args.projectId || args.payload.projectId,
            environment: args.environment?.name || args.payload.environment,
            version: args.payload.version,
            roleId: args.environment?.role || args.payload.roleId,
            confirmCredentialUse: args.payload.confirmCredentialUse === true,
          },
          timeoutMs: 30_000,
        });
        if (!data.task) throw new BridgeError('平台运行任务创建失败', 502);
        job = queueTaskToJob(data.task, { spaceId });
      } else {
        const data = await apiRequest(apiBase, `${QUEUE_API}/tasks`, {
          method: 'POST',
          body: {
            idempotencyKey: args.idempotencyKey,
            kind: args.queueKind || 'custom',
            priority: args.priority,
            projectId: args.projectId,
            environment: args.environment?.name,
            role: args.environment?.role,
            build: args.environment?.build,
            requirements: args.requirements,
            resources: args.resources,
            payload: args.payload,
            maxAttempts: args.maxAttempts,
          },
          timeoutMs: 30_000,
        });
        if (!data.task) throw new BridgeError('持久队列任务创建失败', 502);
        job = queueTaskToJob(data.task, { spaceId });
      }
      return toolResult(
        { ok: true, job },
        '任务已提交；后续用 lantern_job_get / events / wait / cancel 管理。',
      );
    }),
  );

  server.registerTool(
    'lantern_api_run_preview',
    {
      title: '预览 API 测试场景',
      description:
        '只校验和规范化 HTTP API 场景，不执行网络请求。场景包含 baseURL、allowedOrigins、variables、requests、assertions 和 extract；凭据使用 {{env:NAME}} 引用。',
      inputSchema: {
        scenario: z.record(z.string(), z.unknown()),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ scenario }) => {
      const data = await apiRequest(apiBase, `${API_RUN_API}/preview`, {
        method: 'POST',
        body: scenario,
        timeoutMs: 30_000,
      });
      return toolResult({ ok: true, scenario: data.scenario });
    }),
  );

  server.registerTool(
    'lantern_api_import_openapi',
    {
      title: '导入 OpenAPI / Swagger 场景',
      description:
        '静态解析 OpenAPI 3.x 或 Swagger 2.0 JSON/YAML，返回包含请求、参数和断言的待审阅 API 场景。只转换不发送请求、不保存来源文档；导入后仍需预览并显式提交运行。',
      inputSchema: {
        document: z.string().min(1).max(1_500_000),
        name: z.string().max(200).optional(),
        baseURL: z.string().max(2000).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ document, name, baseURL }) => {
      const data = await apiRequest(apiBase, `${API_RUN_API}/openapi/import`, {
        method: 'POST',
        body: { document, name, baseURL },
        timeoutMs: 30_000,
      });
      return toolResult({
        ok: true,
        format: data.format || 'openapi',
        operationCount: data.operationCount,
        warnings: data.warnings || [],
        scenario: data.scenario,
        executed: false,
      });
    }),
  );

  server.registerTool(
    'lantern_api_run_submit',
    {
      title: '提交 API 测试运行',
      description:
        '将 HTTP API 场景提交为持久化队列任务并返回运行与统一 Job。每个请求至少包含确定性断言；只向 allowlist 中的 origin 发请求，环境变量只在执行内存中解析且不返回。',
      inputSchema: {
        scenario: z.record(z.string(), z.unknown()),
        idempotencyKey: z.string().min(1).max(120),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async ({ scenario, idempotencyKey }) => {
      const spaceId = await currentSpaceId(apiBase);
      const data = await apiRequest(apiBase, `${API_RUN_API}/runs`, {
        method: 'POST',
        body: { scenario, idempotencyKey },
        timeoutMs: 30_000,
      });
      if (!data.run || !data.task) throw new BridgeError('API 运行任务创建失败', 502);
      return toolResult({
        ok: true,
        run: data.run,
        job: queueTaskToJob(data.task, { spaceId }),
      });
    }),
  );

  server.registerTool(
    'lantern_api_run_list',
    {
      title: '查看 API 测试运行',
      description: '按状态分页读取当前空间的 API 场景运行摘要。',
      inputSchema: {
        status: z.string().max(40).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ status, limit }) => {
      const query = new URLSearchParams();
      if (status) query.set('status', status);
      if (limit) query.set('limit', String(limit));
      const suffix = query.toString() ? `?${query}` : '';
      const data = await apiRequest(apiBase, `${API_RUN_API}/runs${suffix}`);
      return toolResult({ ok: true, runs: data.runs || [] });
    }),
  );

  server.registerTool(
    'lantern_api_run_get',
    {
      title: '读取 API 测试运行详情',
      description:
        '读取场景快照、步骤、脱敏请求、响应摘要、断言结果和状态。环境变量值、Authorization、Cookie、密码与敏感响应字段不会返回。',
      inputSchema: { runId: z.string().min(1).max(80) },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ runId }) => {
      const data = await apiRequest(apiBase, `${API_RUN_API}/runs/${encodeURIComponent(runId)}`);
      return toolResult({ ok: true, run: data.run });
    }),
  );

  server.registerTool(
    'lantern_api_run_cancel',
    {
      title: '停止 API 测试运行',
      description: '停止排队或运行中的 API 场景，保留已完成步骤与证据。',
      inputSchema: { runId: z.string().min(1).max(80) },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ runId }) => {
      const data = await apiRequest(
        apiBase,
        `${API_RUN_API}/runs/${encodeURIComponent(runId)}/cancel`,
        { method: 'POST', body: {}, timeoutMs: 30_000 },
      );
      return toolResult({ ok: true, run: data.run });
    }),
  );

  server.registerTool(
    'lantern_perf_run_preview',
    {
      title: '预览性能测试场景',
      description:
        '只校验和规范化固定并发 HTTP 性能场景，不制造负载。场景必须声明 baseURL / allowedOrigins、单个 target、concurrency、durationSeconds、rampUpSeconds、maxRequests 和确定性 thresholds；凭据只允许使用 {{env:NAME}} 引用。',
      inputSchema: {
        scenario: z.record(z.string(), z.unknown()),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ scenario }) => {
      const data = await apiRequest(apiBase, `${PERF_RUN_API}/preview`, {
        method: 'POST',
        body: scenario,
        timeoutMs: 30_000,
      });
      return toolResult({ ok: true, scenario: data.scenario });
    }),
  );

  server.registerTool(
    'lantern_perf_import_script',
    {
      title: '导入 k6 / JMeter / Locust 脚本',
      description:
        '静态解析 k6 JavaScript、JMeter JMX 或 Locust Python 中的选项和 HTTP 步骤，返回 Lantern 性能场景、默认阈值和未导入动态能力提示。不执行来源脚本、不保存来源内容、不制造负载。',
      inputSchema: {
        source: z.string().min(1).max(1_500_000),
        format: z.enum(['k6', 'jmeter', 'locust']).optional(),
        name: z.string().max(200).optional(),
        baseURL: z.string().max(2000).optional(),
        concurrency: z.number().int().min(1).max(100).optional(),
        durationSeconds: z.number().min(1).max(3600).optional(),
        rampUpSeconds: z.number().min(0).optional(),
        maxRequests: z.number().int().min(1).max(200_000).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ source, ...options }) => {
      const data = await apiRequest(apiBase, `${PERF_RUN_API}/import`, {
        method: 'POST',
        body: { source, ...options },
        timeoutMs: 30_000,
      });
      return toolResult({
        ok: true,
        format: data.format,
        scenario: data.scenario,
        warnings: data.warnings || [],
        executed: false,
        sourceStored: false,
      });
    }),
  );

  server.registerTool(
    'lantern_perf_run_submit',
    {
      title: '提交性能测试运行',
      description:
        '提交固定并发 HTTP 性能负载为持久化队列任务。confirmLoad 必须独立传入 true，表示明确确认向授权 origin 施压；预览本身不会启动负载。同一 origin 与 API 场景运行互斥，失败不自动重放。',
      inputSchema: {
        scenario: z.record(z.string(), z.unknown()),
        confirmLoad: z.literal(true),
        idempotencyKey: z.string().min(1).max(120),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async ({ scenario, confirmLoad, idempotencyKey }) => {
      const spaceId = await currentSpaceId(apiBase);
      const data = await apiRequest(apiBase, `${PERF_RUN_API}/runs`, {
        method: 'POST',
        body: { scenario, confirmLoad, idempotencyKey },
        timeoutMs: 30_000,
      });
      if (!data.run || !data.task) throw new BridgeError('性能运行任务创建失败', 502);
      return toolResult({
        ok: true,
        run: data.run,
        job: queueTaskToJob(data.task, { spaceId }),
      });
    }),
  );

  server.registerTool(
    'lantern_perf_run_list',
    {
      title: '查看性能测试运行',
      description: '按状态读取当前空间的性能运行摘要、指标和阈值判定。',
      inputSchema: {
        status: z.string().max(40).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ status, limit }) => {
      const query = new URLSearchParams();
      if (status) query.set('status', status);
      if (limit) query.set('limit', String(limit));
      const suffix = query.toString() ? `?${query}` : '';
      const data = await apiRequest(apiBase, `${PERF_RUN_API}/runs${suffix}`);
      return toolResult({ ok: true, runs: data.runs || [] });
    }),
  );

  server.registerTool(
    'lantern_perf_run_get',
    {
      title: '读取性能测试运行详情',
      description:
        '读取性能场景快照、进度、吞吐、延迟分位、状态码与错误分布，以及逐条确定性阈值结果。环境变量值、Authorization、Cookie、密码等敏感信息不会返回。',
      inputSchema: { runId: z.string().min(1).max(80) },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ runId }) => {
      const data = await apiRequest(apiBase, `${PERF_RUN_API}/runs/${encodeURIComponent(runId)}`);
      return toolResult({ ok: true, run: data.run });
    }),
  );

  server.registerTool(
    'lantern_perf_run_cancel',
    {
      title: '停止性能测试运行',
      description: '停止排队或运行中的性能负载，保留取消前已采集的指标和进度。',
      inputSchema: { runId: z.string().min(1).max(80) },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ runId }) => {
      const data = await apiRequest(
        apiBase,
        `${PERF_RUN_API}/runs/${encodeURIComponent(runId)}/cancel`,
        { method: 'POST', body: {}, timeoutMs: 30_000 },
      );
      return toolResult({ ok: true, run: data.run });
    }),
  );

  server.registerTool(
    'lantern_quality_plan_preview',
    {
      title: '预览质量门禁计划',
      description:
        '校验质量门禁计划和确定性策略，不保存、不读取执行结果、也不生成发布结论。适用于个人使用，不包含团队角色或多人审批。',
      inputSchema: {
        plan: z.record(z.string(), z.unknown()),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ plan }) => {
      const data = await apiRequest(apiBase, `${QUALITY_GATES_API}/preview`, {
        method: 'POST',
        body: plan,
        timeoutMs: 30_000,
      });
      return toolResult({ ok: true, plan: data.plan });
    }),
  );

  server.registerTool(
    'lantern_quality_plan_create',
    {
      title: '创建质量门禁计划',
      description:
        '保存质量门禁测试计划，质量项引用当前空间的接口、性能、用例计划、自动化批次、单条执行、原生平台运行 / 批次记录或手工核对。使用幂等键避免重复创建。',
      inputSchema: {
        plan: z.record(z.string(), z.unknown()),
        idempotencyKey: z.string().min(1).max(120),
      },
      annotations: { destructiveHint: false },
    },
    protectedTool(async ({ plan, idempotencyKey }) => {
      const data = await apiRequest(apiBase, `${QUALITY_GATES_API}/plans`, {
        method: 'POST',
        body: { ...plan, idempotencyKey },
        timeoutMs: 30_000,
      });
      return toolResult({ ok: true, plan: data.plan, duplicate: data.duplicate === true });
    }),
  );

  server.registerTool(
    'lantern_quality_plan_update',
    {
      title: '更新质量门禁计划',
      description:
        '按 expectedRevision 更新计划名称、目标、质量项和门禁策略；旧版本拒绝覆盖。计划变化后，旧发布签核会因评估摘要变化而失效。',
      inputSchema: {
        planId: z.string().min(1).max(80),
        expectedRevision: z.number().int().min(1),
        plan: z.record(z.string(), z.unknown()),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ planId, expectedRevision, plan }) => {
      const data = await apiRequest(
        apiBase,
        `${QUALITY_GATES_API}/plans/${encodeURIComponent(planId)}`,
        {
          method: 'PUT',
          body: { ...plan, expectedRevision },
          timeoutMs: 30_000,
        },
      );
      return toolResult({ ok: true, plan: data.plan });
    }),
  );

  server.registerTool(
    'lantern_quality_plan_list',
    {
      title: '查看质量门禁计划',
      description: '按项目读取当前空间质量门禁计划、实时状态、通过率和发布建议。',
      inputSchema: {
        project: z.string().max(160).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ project, limit }) => {
      const query = new URLSearchParams();
      if (project) query.set('project', project);
      if (limit) query.set('limit', String(limit));
      const suffix = query.toString() ? `?${query}` : '';
      const data = await apiRequest(apiBase, `${QUALITY_GATES_API}/plans${suffix}`);
      return toolResult({ ok: true, plans: data.plans || [] });
    }),
  );

  server.registerTool(
    'lantern_quality_plan_get',
    {
      title: '读取质量门禁计划详情',
      description:
        '读取计划 revision、真实结果源逐项状态、确定性规则、通过率、发布签核是否仍有效、归档评估和历史。',
      inputSchema: { planId: z.string().min(1).max(80) },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ planId }) => {
      const data = await apiRequest(
        apiBase,
        `${QUALITY_GATES_API}/plans/${encodeURIComponent(planId)}`,
      );
      return toolResult({ ok: true, plan: data.plan });
    }),
  );

  server.registerTool(
    'lantern_quality_manual_check',
    {
      title: '更新手工核对项',
      description:
        '只更新 manual_check 类型质量项并增加计划 revision。失败或阻塞必须填写说明；该项会重新参与确定性门禁计算。',
      inputSchema: {
        planId: z.string().min(1).max(80),
        itemId: z.string().min(1).max(120),
        expectedRevision: z.number().int().min(1),
        manualState: z.enum(['pending', 'passed', 'failed', 'blocked']),
        note: z.string().max(2000).optional(),
      },
      annotations: { destructiveHint: false },
    },
    protectedTool(async ({ planId, itemId, expectedRevision, manualState, note }) => {
      const data = await apiRequest(
        apiBase,
        `${QUALITY_GATES_API}/plans/${encodeURIComponent(planId)}/manual-check`,
        {
          method: 'POST',
          body: { itemId, expectedRevision, manualState, note },
          timeoutMs: 30_000,
        },
      );
      return toolResult({ ok: true, plan: data.plan });
    }),
  );

  server.registerTool(
    'lantern_quality_evaluate',
    {
      title: '评估并归档质量门禁',
      description:
        '重新读取引用运行和手工项，确定性计算 passed / failed / blocked / pending 与 go / no_go / hold，并把评估快照写入趋势历史。',
      inputSchema: { planId: z.string().min(1).max(80) },
      annotations: { destructiveHint: false },
    },
    protectedTool(async ({ planId }) => {
      const data = await apiRequest(
        apiBase,
        `${QUALITY_GATES_API}/plans/${encodeURIComponent(planId)}/evaluate`,
        { method: 'POST', body: {}, timeoutMs: 30_000 },
      );
      return toolResult({ ok: true, plan: data.plan });
    }),
  );

  server.registerTool(
    'lantern_quality_signoff',
    {
      title: '提交发布签核',
      description:
        '仅在用户明确要求时提交本机单人发布结论。confirmRelease 必须独立传入 true，expectedEvaluationDigest 必须匹配当前评估；approved 只允许确定性门禁 passed，rejected 可用于不发布决定。',
      inputSchema: {
        planId: z.string().min(1).max(80),
        expectedRevision: z.number().int().min(1),
        expectedEvaluationDigest: z.string().min(1).max(128),
        decision: z.enum(['approved', 'rejected']),
        comment: z.string().max(2000).optional(),
        confirmRelease: z.literal(true),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(
      async ({
        planId,
        expectedRevision,
        expectedEvaluationDigest,
        decision,
        comment,
        confirmRelease,
      }) => {
        const data = await apiRequest(
          apiBase,
          `${QUALITY_GATES_API}/plans/${encodeURIComponent(planId)}/signoff`,
          {
            method: 'POST',
            body: {
              expectedRevision,
              expectedEvaluationDigest,
              decision,
              comment,
              confirmRelease,
            },
            timeoutMs: 30_000,
          },
        );
        return toolResult({ ok: true, plan: data.plan });
      },
    ),
  );

  server.registerTool(
    'lantern_quality_trend',
    {
      title: '查看质量趋势',
      description: '读取已归档评估快照的通过率、门禁状态分布和发布建议趋势，可按项目筛选。',
      inputSchema: {
        project: z.string().max(160).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ project, limit }) => {
      const query = new URLSearchParams();
      if (project) query.set('project', project);
      if (limit) query.set('limit', String(limit));
      const suffix = query.toString() ? `?${query}` : '';
      const data = await apiRequest(apiBase, `${QUALITY_GATES_API}/trends${suffix}`);
      return toolResult({ ok: true, project: data.project || '', trend: data.trend });
    }),
  );

  server.registerTool(
    'lantern_credential_preview',
    {
      title: '预览凭据引用',
      description:
        '校验凭据引用、用途、环境、风险和轮换配置，不保存。只接受 env、secret_file、storage_state 或 provider_ref 引用，拒绝 secret / token / password 等明文值字段。',
      inputSchema: {
        credential: z.record(z.string(), z.unknown()),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ credential }) => {
      const data = await apiRequest(apiBase, `${CREDENTIAL_GOVERNANCE_API}/preview`, {
        method: 'POST',
        body: credential,
        timeoutMs: 30_000,
      });
      return toolResult({ ok: true, credential: data.credential });
    }),
  );

  server.registerTool(
    'lantern_credential_register',
    {
      title: '登记凭据引用',
      description:
        '登记环境变量名、本地密钥文件、storageState 或 Provider 引用。治理记录不接收和返回明文密钥；文件绝对路径只在当前空间本机 registry 中保存，MCP 仅返回文件名提示。',
      inputSchema: {
        credential: z.record(z.string(), z.unknown()),
        idempotencyKey: z.string().min(1).max(120),
      },
      annotations: { destructiveHint: false },
    },
    protectedTool(async ({ credential, idempotencyKey }) => {
      const data = await apiRequest(apiBase, `${CREDENTIAL_GOVERNANCE_API}/credentials`, {
        method: 'POST',
        body: { ...credential, idempotencyKey },
        timeoutMs: 30_000,
      });
      return toolResult({
        ok: true,
        credential: data.credential,
        duplicate: data.duplicate === true,
      });
    }),
  );

  server.registerTool(
    'lantern_credential_list',
    {
      title: '查看凭据登记',
      description:
        '按关键词、用途、环境或健康状态列出当前空间凭据引用、过期 / 轮换状态和阻塞摘要；不返回秘密值或本地绝对路径。',
      inputSchema: {
        query: z.string().max(160).optional(),
        useCase: z.string().max(80).optional(),
        environment: z.string().max(80).optional(),
        status: z.string().max(80).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ query, useCase, environment, status, limit }) => {
      const search = new URLSearchParams();
      if (query) search.set('query', query);
      if (useCase) search.set('useCase', useCase);
      if (environment) search.set('environment', environment);
      if (status) search.set('status', status);
      if (limit) search.set('limit', String(limit));
      const suffix = search.toString() ? `?${search}` : '';
      const data = await apiRequest(apiBase, `${CREDENTIAL_GOVERNANCE_API}/credentials${suffix}`);
      return toolResult({
        ok: true,
        credentials: data.credentials || [],
        total: data.total || 0,
        summary: data.summary || {},
      });
    }),
  );

  server.registerTool(
    'lantern_credential_get',
    {
      title: '读取凭据登记详情',
      description:
        '读取单个凭据引用的用途、环境、风险、轮换日期、引用存在性和健康状态；不返回秘密值与本地绝对路径。',
      inputSchema: { credentialId: z.string().min(1).max(80) },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ credentialId }) => {
      const data = await apiRequest(
        apiBase,
        `${CREDENTIAL_GOVERNANCE_API}/credentials/${encodeURIComponent(credentialId)}`,
      );
      return toolResult({ ok: true, credential: data.credential });
    }),
  );

  server.registerTool(
    'lantern_credential_update',
    {
      title: '更新凭据治理属性',
      description:
        '按 expectedRevision 更新凭据名称、引用、用途、环境、风险、有效期或轮换间隔；仍拒绝任何明文秘密字段，旧 revision 拒绝覆盖。',
      inputSchema: {
        credentialId: z.string().min(1).max(80),
        expectedRevision: z.number().int().min(1),
        credential: z.record(z.string(), z.unknown()),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ credentialId, expectedRevision, credential }) => {
      const data = await apiRequest(
        apiBase,
        `${CREDENTIAL_GOVERNANCE_API}/credentials/${encodeURIComponent(credentialId)}`,
        {
          method: 'PUT',
          body: { ...credential, expectedRevision },
          timeoutMs: 30_000,
        },
      );
      return toolResult({ ok: true, credential: data.credential });
    }),
  );

  server.registerTool(
    'lantern_credential_rotate',
    {
      title: '记录凭据已轮换',
      description:
        '按 expectedRevision 记录环境变量、密钥文件、storageState 或 Provider 引用已在外部完成轮换；不会读取或修改秘密内容。',
      inputSchema: {
        credentialId: z.string().min(1).max(80),
        expectedRevision: z.number().int().min(1),
        rotatedAt: z.string().max(80).optional(),
        note: z.string().max(2000).optional(),
      },
      annotations: { destructiveHint: false },
    },
    protectedTool(async ({ credentialId, expectedRevision, rotatedAt, note }) => {
      const data = await apiRequest(
        apiBase,
        `${CREDENTIAL_GOVERNANCE_API}/credentials/${encodeURIComponent(credentialId)}/rotate`,
        {
          method: 'POST',
          body: { expectedRevision, rotatedAt, note },
          timeoutMs: 30_000,
        },
      );
      return toolResult({ ok: true, credential: data.credential });
    }),
  );

  server.registerTool(
    'lantern_credential_delete',
    {
      title: '删除凭据引用登记',
      description:
        '按 expectedRevision 删除本机凭据引用登记，并从 Executor Policy 自动解绑；不会删除实际环境变量、登录态或密钥文件。',
      inputSchema: {
        credentialId: z.string().min(1).max(80),
        expectedRevision: z.number().int().min(1),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ credentialId, expectedRevision }) => {
      const data = await apiRequest(
        apiBase,
        `${CREDENTIAL_GOVERNANCE_API}/credentials/${encodeURIComponent(credentialId)}`,
        {
          method: 'DELETE',
          body: { expectedRevision },
          timeoutMs: 30_000,
        },
      );
      return toolResult({
        ok: true,
        deleted: data.deleted === true,
        id: data.id,
        policiesUpdated: data.policiesUpdated || 0,
      });
    }),
  );

  server.registerTool(
    'lantern_executor_policy_list',
    {
      title: '查看 Executor Policy',
      description: '列出当前个人空间各 Executor 允许环境、绑定凭据、确认要求与 revision。',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => {
      const data = await apiRequest(apiBase, `${CREDENTIAL_GOVERNANCE_API}/policies`);
      return toolResult({ ok: true, policies: data.policies || [] });
    }),
  );

  server.registerTool(
    'lantern_executor_policy_save',
    {
      title: '保存 Executor Policy',
      description:
        '配置 Executor 允许环境、绑定凭据、确认要求和 enforcementMode（off / warn / enforce）；默认 off 不改变旧执行流程。更新已有策略必须提供 expectedRevision。只面向个人本机使用，不创建团队角色。',
      inputSchema: {
        policy: z.record(z.string(), z.unknown()),
        expectedRevision: z.number().int().min(1).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ policy, expectedRevision }) => {
      const data = await apiRequest(apiBase, `${CREDENTIAL_GOVERNANCE_API}/policies`, {
        method: 'POST',
        body: { ...policy, expectedRevision },
        timeoutMs: 30_000,
      });
      return toolResult({ ok: true, policy: data.policy });
    }),
  );

  server.registerTool(
    'lantern_executor_policy_delete',
    {
      title: '删除 Executor Policy',
      description: '按 expectedRevision 删除一个 Executor Policy 并写入本机审计。',
      inputSchema: {
        executor: z.enum([
          'api_run',
          'perf_run',
          'ui_automation',
          'case_execution',
          'oracle',
          'model',
        ]),
        expectedRevision: z.number().int().min(1),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ executor, expectedRevision }) => {
      const data = await apiRequest(
        apiBase,
        `${CREDENTIAL_GOVERNANCE_API}/policies/${encodeURIComponent(executor)}`,
        {
          method: 'DELETE',
          body: { expectedRevision },
          timeoutMs: 30_000,
        },
      );
      return toolResult({ ok: true, deleted: data.deleted === true, executor: data.executor });
    }),
  );

  server.registerTool(
    'lantern_credential_preflight',
    {
      title: '执行凭据与 Executor 预检',
      description:
        '确定性检查 Executor Policy、环境、凭据用途 / 环境匹配、引用存在性、过期与轮换，返回 allow / warn / confirm / block。高风险或 production 用 confirmHighRisk=true 确认后会生成匹配当前执行器、环境和策略 revision 的 10 分钟一次性本机授权；enforce 模式真实执行时自动消费。预检不读取或返回秘密值。',
      inputSchema: {
        executor: z.enum([
          'api_run',
          'perf_run',
          'ui_automation',
          'case_execution',
          'oracle',
          'model',
        ]),
        environment: z.enum(['local', 'test', 'staging', 'production']),
        confirmHighRisk: z.boolean().optional(),
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    protectedTool(async ({ executor, environment, confirmHighRisk }) => {
      const data = await apiRequest(apiBase, `${CREDENTIAL_GOVERNANCE_API}/preflight`, {
        method: 'POST',
        body: { executor, environment, confirmHighRisk: confirmHighRisk === true },
        timeoutMs: 30_000,
      });
      return toolResult({ ok: true, preflight: data });
    }),
  );

  server.registerTool(
    'lantern_credential_audit',
    {
      title: '查看凭据治理审计',
      description:
        '读取本机凭据登记、更新、轮换、删除、Policy、预检和真实执行门禁事件；只包含引用名称与摘要，不包含秘密值或本地绝对路径。',
      inputSchema: { limit: z.number().int().min(1).max(200).optional() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ limit }) => {
      const suffix = limit ? `?limit=${limit}` : '';
      const data = await apiRequest(apiBase, `${CREDENTIAL_GOVERNANCE_API}/audit${suffix}`);
      return toolResult({ ok: true, events: data.events || [] });
    }),
  );

  server.registerTool(
    'lantern_asset_version_publish',
    {
      title: '发布跨空间资产版本',
      description:
        '从本机已登记的数据空间发布不可变资产版本：模板、技能、业务地图、脱敏证据包、需求文档、功能用例、测试报告、自动化项目或脚本。自动化项目会排除 .env、登录态、密钥和运行缓存；只发布到本机共享仓库，不执行脚本、不远程同步。',
      inputSchema: {
        assetType: z.enum([
          'template',
          'skill',
          'business_map',
          'evidence_bundle',
          'requirement_document',
          'test_case',
          'test_report',
          'automation_project',
          'automation_script',
        ]),
        assetId: z.string().max(500).optional(),
        projectId: z.string().max(300).optional(),
        scriptPath: z.string().max(500).optional(),
        runId: z.string().max(160).optional(),
        bundleId: z.string().max(160).optional(),
        sourceSpaceId: z.string().max(160).optional(),
        name: z.string().max(300).optional(),
        note: z.string().max(2000).optional(),
        idempotencyKey: z.string().min(1).max(120),
      },
      annotations: { destructiveHint: false },
    },
    protectedTool(async ({ sourceSpaceId, idempotencyKey, ...body }) => {
      const data = await apiRequest(apiBase, `${ASSET_VERSIONS_API}/publish`, {
        method: 'POST',
        body: { ...body, sourceSpaceId, idempotencyKey },
        timeoutMs: 30_000,
      });
      return toolResult({ ok: true, version: data.version, duplicate: data.duplicate === true });
    }),
  );

  server.registerTool(
    'lantern_asset_version_list',
    {
      title: '查看跨空间资产版本',
      description: '列出本机共享版本仓库中的不可变资产版本，可按类型、来源空间和关键词筛选。',
      inputSchema: {
        assetType: z
          .enum([
            'template',
            'skill',
            'business_map',
            'evidence_bundle',
            'requirement_document',
            'test_case',
            'test_report',
            'automation_project',
            'automation_script',
          ])
          .optional(),
        sourceSpaceId: z.string().max(160).optional(),
        query: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ assetType, sourceSpaceId, query, limit }) => {
      const search = new URLSearchParams();
      if (assetType) search.set('assetType', assetType);
      if (sourceSpaceId) search.set('sourceSpaceId', sourceSpaceId);
      if (query) search.set('query', query);
      if (limit) search.set('limit', String(limit));
      const suffix = search.toString() ? `?${search}` : '';
      const data = await apiRequest(apiBase, `${ASSET_VERSIONS_API}/versions${suffix}`);
      return toolResult({ ok: true, versions: data.versions || [], total: data.total || 0 });
    }),
  );

  server.registerTool(
    'lantern_asset_version_get',
    {
      title: '读取资产版本详情',
      description: '读取不可变版本的来源空间、内容哈希、文件清单与版本说明。',
      inputSchema: { versionId: z.string().min(1).max(120) },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ versionId }) => {
      const data = await apiRequest(
        apiBase,
        `${ASSET_VERSIONS_API}/versions/${encodeURIComponent(versionId)}`,
      );
      return toolResult({ ok: true, version: data.version });
    }),
  );

  server.registerTool(
    'lantern_asset_version_diff',
    {
      title: '比较两个资产版本',
      description: '按文件哈希比较同一资产的两个不可变版本，返回新增、修改、删除和未变化文件。',
      inputSchema: {
        versionId: z.string().min(1).max(120),
        baseVersionId: z.string().min(1).max(120),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ versionId, baseVersionId }) => {
      const data = await apiRequest(
        apiBase,
        `${ASSET_VERSIONS_API}/versions/${encodeURIComponent(versionId)}/diff`,
        { method: 'POST', body: { baseVersionId } },
      );
      return toolResult({
        ok: true,
        summary: data.summary,
        diff: data.diff || [],
      });
    }),
  );

  server.registerTool(
    'lantern_asset_version_preview',
    {
      title: '预览资产安装或回滚',
      description:
        '只生成跨空间安装或回滚预览，列出目标空间、目标资产和文件差异，不写入资产。apply 时必须带预览 revision。',
      inputSchema: {
        versionId: z.string().min(1).max(120),
        targetSpaceId: z.string().max(160).optional(),
        targetAssetId: z.string().max(500).optional(),
        operation: z.enum(['install', 'rollback']).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ versionId, targetSpaceId, targetAssetId, operation }) => {
      const data = await apiRequest(apiBase, `${ASSET_VERSIONS_API}/preview`, {
        method: 'POST',
        body: { versionId, targetSpaceId, targetAssetId, operation },
      });
      return toolResult({ ok: true, preview: data.preview });
    }),
  );

  server.registerTool(
    'lantern_asset_version_apply',
    {
      title: '确认安装或回滚资产版本',
      description:
        '按用户确认过的预览 revision 安装或回滚到指定数据空间；覆盖前自动保留原资产快照。必须显式确认并使用幂等键。',
      inputSchema: {
        operation: z.enum(['install', 'rollback']),
        previewId: z.string().min(1).max(120),
        expectedRevision: z.string().min(1).max(120),
        targetSpaceId: z.string().max(160).optional(),
        confirm: z.literal(true),
        idempotencyKey: z.string().min(1).max(120),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(
      async ({
        operation,
        previewId,
        expectedRevision,
        targetSpaceId,
        confirm,
        idempotencyKey,
      }) => {
        const data = await apiRequest(apiBase, `${ASSET_VERSIONS_API}/${operation}`, {
          method: 'POST',
          body: { previewId, expectedRevision, targetSpaceId, confirm, idempotencyKey },
          timeoutMs: 60_000,
        });
        return toolResult({
          ok: true,
          installation: data.installation,
          duplicate: data.duplicate === true,
        });
      },
    ),
  );

  server.registerTool(
    'lantern_asset_version_file',
    {
      title: '读取版本内文件',
      description:
        '读取不可变版本中的单个文本文件；证据包 ZIP 以受限 base64 返回，便于本机核验，不读取源空间临时文件。',
      inputSchema: {
        versionId: z.string().min(1).max(120),
        path: z.string().min(1).max(500),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ versionId, path: filePath }) => {
      const search = new URLSearchParams({ path: filePath });
      const data = await apiRequest(
        apiBase,
        `${ASSET_VERSIONS_API}/versions/${encodeURIComponent(versionId)}/files?${search}`,
      );
      return toolResult({ ok: true, file: data.file });
    }),
  );

  server.registerTool(
    'lantern_asset_version_installations',
    {
      title: '查看资产安装记录',
      description: '读取指定或当前空间最近的安装、回滚、前一版本与自动备份版本记录。',
      inputSchema: {
        spaceId: z.string().max(160).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ spaceId, limit }) => {
      const search = new URLSearchParams();
      if (spaceId) search.set('spaceId', spaceId);
      if (limit) search.set('limit', String(limit));
      const suffix = search.toString() ? `?${search}` : '';
      const data = await apiRequest(apiBase, `${ASSET_VERSIONS_API}/installations${suffix}`);
      return toolResult({ ok: true, installations: data.installations || [] });
    }),
  );

  server.registerTool(
    'lantern_asset_version_drift',
    {
      title: '检查空间资产漂移',
      description:
        '比较指定空间当前资产内容与最近一次经版本仓库安装的哈希，识别安装后的本地改动；只读检查，不改写文件。',
      inputSchema: {
        spaceId: z.string().max(160).optional(),
        assetType: z.string().max(40).optional(),
        targetAssetId: z.string().max(500).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ spaceId, assetType, targetAssetId }) => {
      const search = new URLSearchParams();
      if (spaceId) search.set('spaceId', spaceId);
      if (assetType) search.set('assetType', assetType);
      if (targetAssetId) search.set('targetAssetId', targetAssetId);
      const suffix = search.toString() ? `?${search}` : '';
      const data = await apiRequest(apiBase, `${ASSET_VERSIONS_API}/drift${suffix}`);
      return toolResult({ ok: true, drift: data });
    }),
  );

  server.registerTool(
    'lantern_asset_sync_policy_save',
    {
      title: '保存资产同步策略',
      description:
        '为当前或指定空间保存资产同步策略，按分钟间隔检查新版本。默认只生成预览；autoApply=true 也只能在目标无漂移时自动升级，存在本地改动会转为冲突预览。',
      inputSchema: {
        assetType: z.enum([
          'template',
          'skill',
          'business_map',
          'evidence_bundle',
          'requirement_document',
          'test_case',
          'test_report',
          'automation_project',
          'automation_script',
        ]),
        assetId: z.string().min(1).max(500),
        assetName: z.string().max(300).optional(),
        targetAssetId: z.string().max(500).optional(),
        sourceSpaceId: z.string().max(160).optional(),
        versionId: z.string().max(120).optional(),
        targetSpaceId: z.string().max(160).optional(),
        autoApply: z.boolean().optional(),
        intervalMinutes: z.number().int().min(5).max(43_200).optional(),
        idempotencyKey: z.string().min(1).max(120),
      },
      annotations: { destructiveHint: false },
    },
    protectedTool(async (args) => {
      const data = await apiRequest(apiBase, `${ASSET_VERSIONS_API}/policies`, {
        method: 'POST',
        body: args,
      });
      return toolResult({ ok: true, policy: data.policy, duplicate: data.duplicate === true });
    }),
  );

  server.registerTool(
    'lantern_asset_sync_policy_list',
    {
      title: '查看资产同步策略',
      description: '列出指定或当前空间的定时资产同步策略、运行状态和下一次检查时间。',
      inputSchema: { spaceId: z.string().max(160).optional() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ spaceId }) => {
      const suffix = spaceId ? `?spaceId=${encodeURIComponent(spaceId)}` : '';
      const data = await apiRequest(apiBase, `${ASSET_VERSIONS_API}/policies${suffix}`);
      return toolResult({ ok: true, policies: data.policies || [] });
    }),
  );

  server.registerTool(
    'lantern_asset_sync_policy_run',
    {
      title: '运行资产同步策略',
      description:
        '立即检查一个同步策略并返回 up_to_date、preview_ready、conflict 或 updated；dryRun=true 不写入目标资产。',
      inputSchema: {
        policyId: z.string().min(1).max(120),
        targetSpaceId: z.string().max(160).optional(),
        dryRun: z.boolean().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ policyId, targetSpaceId, dryRun }) => {
      const data = await apiRequest(apiBase, `${ASSET_VERSIONS_API}/policies/run`, {
        method: 'POST',
        body: { policyId, targetSpaceId, dryRun },
        timeoutMs: 60_000,
      });
      return toolResult({ ok: true, policy: data.policy, result: data.result });
    }),
  );

  server.registerTool(
    'lantern_asset_retention_preview',
    {
      title: '预览资产版本清理',
      description:
        '按每组保留最近数量、保留天数和固定版本计算清理候选；安装记录引用、自动备份、固定版本和保留窗口内版本都会受保护。只预览不删除。',
      inputSchema: {
        keepLatest: z.number().int().min(1).max(500).optional(),
        keepDays: z.number().min(0).max(3650).optional(),
        pinnedVersionIds: z.array(z.string().max(120)).max(500).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) => {
      const data = await apiRequest(apiBase, `${ASSET_VERSIONS_API}/retention/preview`, {
        method: 'POST',
        body: args,
      });
      return toolResult({
        ok: true,
        candidates: data.candidates || [],
        kept: data.kept || [],
        reclaimedBytes: data.reclaimedBytes || 0,
      });
    }),
  );

  server.registerTool(
    'lantern_asset_retention_prune',
    {
      title: '确认清理资产旧版本',
      description:
        '按同一保留策略删除未被安装记录、固定版本或保留规则保护的旧版本。必须显式 confirm=true；不可恢复，建议先预览。',
      inputSchema: {
        keepLatest: z.number().int().min(1).max(500).optional(),
        keepDays: z.number().min(0).max(3650).optional(),
        pinnedVersionIds: z.array(z.string().max(120)).max(500).optional(),
        confirm: z.literal(true),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ confirm, ...args }) => {
      const data = await apiRequest(apiBase, `${ASSET_VERSIONS_API}/retention/prune`, {
        method: 'POST',
        body: { ...args, confirm },
        timeoutMs: 60_000,
      });
      return toolResult({
        ok: true,
        removed: data.removed || [],
        reclaimedBytes: data.reclaimedBytes || 0,
      });
    }),
  );

  server.registerTool(
    'lantern_job_get',
    {
      title: '读取 Lantern 异步任务',
      description: '按 jobId 读取统一状态、序号、预算、资源绑定和摘要。',
      inputSchema: { jobId: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ jobId }) => {
      const { job } = await readUnifiedJob(apiBase, jobId);
      return toolResult({ ok: true, job });
    }),
  );

  server.registerTool(
    'lantern_job_events',
    {
      title: '读取 Lantern 异步任务事件',
      description: '按 afterSeq 增量读取任务事件，避免重复传输已经确认的进度。',
      inputSchema: {
        jobId: z.string(),
        afterSeq: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ jobId, afterSeq = 0, limit = 100 }) => {
      const { job, sourceKind, source } = await readUnifiedJob(apiBase, jobId);
      let events;
      if (sourceKind === 'queue_task') {
        const data = await apiRequest(
          apiBase,
          `${QUEUE_API}/tasks/${encodeURIComponent(source.id)}/events?afterSeq=${encodeURIComponent(
            String(afterSeq),
          )}&limit=${encodeURIComponent(String(limit))}`,
        );
        events = queueTaskJobEvents(data.events, { afterSeq }).slice(0, limit);
      } else {
        events = (
          sourceKind === 'automation_batch'
            ? automationBatchJobEvents(source, { afterSeq })
            : sourceKind === 'agent_run'
              ? caseExecutionJobEvents(source, { afterSeq })
              : casePlanJobEvents(source, { afterSeq })
        ).slice(0, limit);
      }
      return toolResult({
        ok: true,
        jobId: job.id,
        seq: job.seq,
        events,
        truncated: events.length === limit,
      });
    }),
  );

  server.registerTool(
    'lantern_job_evidence',
    {
      title: '列出 Lantern 任务证据',
      description:
        '按 jobId 返回可读取的截图、报告、日志和运行记录引用；未实际生成的 trace 不会列出。',
      inputSchema: {
        jobId: z.string(),
        afterSeq: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ jobId, afterSeq = 0 }) => {
      const { job, sourceKind, source } = await readUnifiedJob(apiBase, jobId);
      const resources = jobEvidenceResources(job, sourceKind, source, { afterSeq });
      return toolResult({ ok: true, jobId, count: resources.length, resources });
    }),
  );

  server.registerTool(
    'lantern_job_evidence_read',
    {
      title: '读取 Lantern 任务证据',
      description:
        '按 evidenceId 读取文本证据或截图；文本支持 offset/maxBytes，截图以 MCP 图片内容返回并限制 8MB。',
      inputSchema: {
        jobId: z.string(),
        evidenceId: z.string(),
        offset: z.number().int().min(0).optional(),
        maxBytes: z.number().int().min(1024).max(64_000).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ jobId, evidenceId, offset = 0, maxBytes = 24_000 }) => {
      const { job, sourceKind, source } = await readUnifiedJob(apiBase, jobId);
      const resource = jobEvidenceResources(job, sourceKind, source).find(
        (item) => item.id === evidenceId,
      );
      if (!resource) throw new BridgeError('任务证据不存在', 404, { jobId, evidenceId });
      const result = await readJobEvidenceResource(apiBase, resource, { offset, maxBytes });
      if (result.kind === 'image') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ok: true, jobId, resource, bytes: result.bytes }, null, 2),
            },
            { type: 'image', mimeType: result.mimeType, data: result.data },
          ],
          structuredContent: {
            ok: true,
            jobId,
            resource,
            bytes: result.bytes,
          },
        };
      }
      return toolResult({
        ok: true,
        jobId,
        resource,
        ...result,
      });
    }),
  );

  server.registerTool(
    'lantern_job_bundle',
    {
      title: '生成 Lantern 任务 Run Bundle',
      description:
        '汇总统一 Job、afterSeq 之后的事件和证据资源引用，生成带 SHA-256 的运行清单；不内嵌大文件内容。',
      inputSchema: {
        jobId: z.string(),
        afterSeq: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ jobId, afterSeq = 0 }) => {
      const { job, sourceKind, source } = await readUnifiedJob(apiBase, jobId);
      const resources = jobEvidenceResources(job, sourceKind, source, { afterSeq });
      let events;
      if (sourceKind === 'queue_task') {
        const data = await apiRequest(
          apiBase,
          `${QUEUE_API}/tasks/${encodeURIComponent(source.id)}/events?afterSeq=${encodeURIComponent(
            String(afterSeq),
          )}&limit=200`,
        );
        events = queueTaskJobEvents(data.events, { afterSeq });
      } else {
        events =
          sourceKind === 'automation_batch'
            ? automationBatchJobEvents(source, { afterSeq })
            : sourceKind === 'agent_run'
              ? caseExecutionJobEvents(source, { afterSeq })
              : casePlanJobEvents(source, { afterSeq });
      }
      return toolResult(
        buildJobRunBundle({ job, resources, events }),
        'Run Bundle 只包含清单和引用，按需用 lantern_job_evidence_read 读取具体内容。',
      );
    }),
  );

  server.registerTool(
    'lantern_job_wait',
    {
      title: '等待 Lantern 异步任务',
      description: '轮询任务直到结束或达到本轮等待上限；同时返回 afterSeq 之后的新事件。',
      inputSchema: {
        jobId: z.string(),
        afterSeq: z.number().int().min(0).optional(),
        timeoutMs: z.number().int().min(1000).max(55_000).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ jobId, afterSeq = 0, timeoutMs = 25_000 }) => {
      const spaceId = await currentSpaceId(apiBase);
      if (String(jobId).startsWith('job_batch_')) {
        const batchId = automationBatchIdFromJob(jobId);
        const data = await waitForCaseAutomationBatch(apiBase, batchId, timeoutMs);
        return toolResult({
          ok: true,
          job: automationBatchToJob(data.batch, { spaceId }),
          events: automationBatchJobEvents(data.batch, { afterSeq }),
        });
      }
      if (String(jobId).startsWith('job_agent_')) {
        const runId = caseExecutionIdFromJob(jobId);
        const data = await waitForCaseExecution(apiBase, runId, timeoutMs, afterSeq);
        return toolResult({
          ok: true,
          job: caseExecutionToJob(data.run, { spaceId }),
          events: caseExecutionJobEvents(data.run, { afterSeq }),
        });
      }
      if (String(jobId).startsWith('job_queue_')) {
        const planId = casePlanIdFromJob(jobId);
        const data = await waitForExecutionPlan(apiBase, planId, timeoutMs);
        return toolResult({
          ok: true,
          job: casePlanToJob(data.plan, { spaceId }),
          events: casePlanJobEvents(data.plan, { afterSeq }),
        });
      }
      if (String(jobId).startsWith('job_task_')) {
        const taskId = queueTaskIdFromJob(jobId);
        const data = await waitForQueueTask(apiBase, taskId, timeoutMs, afterSeq);
        return toolResult({
          ok: true,
          job: queueTaskToJob(data.task, { spaceId }),
          events: queueTaskJobEvents(data.events, { afterSeq }),
        });
      }
      throw new BridgeError('未知 Job ID 类型', 400);
    }),
  );

  server.registerTool(
    'lantern_agent_trajectory_export',
    {
      title: '把成功 Agent 轨迹转为脚本预览',
      description:
        '仅对人工确认通过的目标 Agent 运行生成步骤 IR 和 Playwright TypeScript/Python 代码预览；不自动写入项目，缺少唯一定位器或断言会明确警告。',
      inputSchema: {
        jobId: z.string(),
        target: z.enum(['ts', 'python']).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ jobId, target = 'ts' }) => {
      const { job } = await readUnifiedJob(apiBase, jobId);
      if (job.kind !== 'agent_run') {
        throw new BridgeError('只有 agent_run 可以导出脚本轨迹', 409);
      }
      const runId = caseExecutionIdFromJob(jobId);
      return toolResult(
        await apiRequest(
          apiBase,
          `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}/trajectory?target=${encodeURIComponent(target)}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_run_bundle_export',
    {
      title: '导出离线 Run Bundle',
      description:
        '将 Agent Run 的版本清单、时间线、模型 / 工具耗时、Token、费用、失败分类和资源索引写入离线目录并生成 bundle.zip；默认不打包截图。',
      inputSchema: {
        runId: z.string().min(1).max(120),
        includeScreenshots: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    protectedTool(async ({ runId, includeScreenshots = false }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}/bundles`,
          {
            method: 'POST',
            body: { includeScreenshots },
            timeoutMs: 60_000,
          },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_run_bundle_list',
    {
      title: '列出 Run Bundle',
      description: '按 Agent runId 列出已导出的离线证据包、耗时费用摘要和失败分类。',
      inputSchema: { runId: z.string().min(1).max(120) },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ runId }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}/bundles`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_run_bundle_get',
    {
      title: '读取 Run Bundle',
      description: '读取已导出的版本清单、脱敏时间线、资源索引、失败诊断和下载地址。',
      inputSchema: {
        runId: z.string().min(1).max(120),
        bundleId: z.string().min(1).max(120),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ runId, bundleId }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}/bundles/${encodeURIComponent(bundleId)}`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_run_bundle_diff',
    {
      title: '比较两次 Run Bundle',
      description:
        '比较两个已导出 v2 Bundle 的清单、状态、失败分类、Token / 费用 / 耗时和结构化步骤，返回首个差异与步骤级增删改。',
      inputSchema: {
        baseRunId: z.string().min(1).max(120),
        baseBundleId: z.string().min(1).max(120),
        currentRunId: z.string().min(1).max(120),
        currentBundleId: z.string().min(1).max(120),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_EXECUTION_API}/bundles/diff`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_run_bundle_trend',
    {
      title: '汇总 Run Bundle 质量趋势',
      description:
        '按用例、版本、环境和模型聚合离线 Bundle 的通过率、失败分类、Token、费用、耗时和重试次数。',
      inputSchema: {
        casePath: z.string().max(1000).optional(),
        projectId: z.string().max(120).optional(),
        packageVersion: z.string().max(80).optional(),
        environment: z.string().max(120).optional(),
        model: z.string().max(160).optional(),
        groupBy: z
          .array(z.enum(['projectId', 'casePath', 'packageVersion', 'environment', 'model']))
          .max(5)
          .optional(),
        limit: z.number().int().min(1).max(2000).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(
      async ({ projectId, casePath, packageVersion, environment, model, groupBy, limit = 500 }) => {
        const query = new URLSearchParams({ limit: String(limit) });
        for (const [key, value] of Object.entries({
          projectId,
          casePath,
          packageVersion,
          environment,
          model,
        })) {
          if (value) query.set(key, String(value));
        }
        if (groupBy?.length) query.set('groupBy', groupBy.join(','));
        return toolResult(
          await apiRequest(apiBase, `${CASE_EXECUTION_API}/bundles/trend?${query}`),
        );
      },
    ),
  );

  server.registerTool(
    'lantern_run_bundle_resources',
    {
      title: '分页列出 Bundle 资源',
      description:
        '按 kind、offset、limit 增量读取离线 Bundle 资源索引；返回是否纳入、脱敏、大小、SHA-256 与省略原因。',
      inputSchema: {
        runId: z.string().min(1).max(120),
        bundleId: z.string().min(1).max(120),
        kind: z.enum(['run-record', 'observation', 'screenshot', 'trace']).optional(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ runId, bundleId, kind, offset = 0, limit = 50 }) => {
      const query = new URLSearchParams({ offset: String(offset), limit: String(limit) });
      if (kind) query.set('kind', kind);
      return toolResult(
        await apiRequest(
          apiBase,
          `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}/bundles/${encodeURIComponent(bundleId)}/resources?${query}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_run_bundle_resource_read',
    {
      title: '增量读取 Bundle 文本资源',
      description:
        '按 resourceId、offset、maxBytes 读取 JSON 文本资源；二进制截图与 trace 只返回索引和 ZIP 内路径，不直接注入模型。',
      inputSchema: {
        runId: z.string().min(1).max(120),
        bundleId: z.string().min(1).max(120),
        resourceId: z.string().min(1).max(120),
        offset: z.number().int().min(0).optional(),
        maxBytes: z.number().int().min(256).max(262_144).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ runId, bundleId, resourceId, offset = 0, maxBytes = 32_768 }) => {
      const query = new URLSearchParams({
        offset: String(offset),
        maxBytes: String(maxBytes),
      });
      return toolResult(
        await apiRequest(
          apiBase,
          `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}/bundles/${encodeURIComponent(bundleId)}/resources/${encodeURIComponent(resourceId)}?${query}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_run_bundle_replay_preview',
    {
      title: '生成失败步骤重放预览',
      description:
        '按 Bundle 步骤索引选择失败步骤并生成安全重放计划；只返回前置条件与警告，不自动复用旧 ref 或执行写入动作。',
      inputSchema: {
        runId: z.string().min(1).max(120),
        bundleId: z.string().min(1).max(120),
        stepId: z.string().max(120).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ runId, bundleId, stepId }) => {
      const query = stepId ? `?stepId=${encodeURIComponent(stepId)}` : '';
      return toolResult(
        await apiRequest(
          apiBase,
          `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}/bundles/${encodeURIComponent(bundleId)}/replay-preview${query}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_run_bundle_replay_start',
    {
      title: '启动受控失败步骤重放',
      description:
        '基于已导出的 Bundle 启动一条全新的 Agent Run：重新观察、重新采集证据，不复用旧 ref；原运行关联夹具时必须为新幂等键重新准备夹具。',
      inputSchema: {
        runId: z.string().min(1).max(120),
        bundleId: z.string().min(1).max(120),
        stepId: z.string().max(120).optional(),
        idempotencyKey: z.string().min(1).max(120),
        url: z.string().max(4000).optional(),
        storageStatePath: z.string().max(2000).optional(),
        fixtureIds: z.array(z.string().min(1).max(120)).max(20).optional(),
        networkRules: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
        environment: z
          .object({
            name: z.string().max(100),
            role: z.string().max(100).optional(),
            build: z.string().max(200).optional(),
            dataNote: z.string().max(2000).optional(),
          })
          .optional(),
        budget: z.record(z.string(), z.unknown()).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_EXECUTION_API}/runs/${encodeURIComponent(args.runId)}/bundles/${encodeURIComponent(args.bundleId)}/replay`,
          {
            method: 'POST',
            body: {
              stepId: args.stepId,
              idempotencyKey: args.idempotencyKey,
              url: args.url,
              storageStatePath: args.storageStatePath,
              fixtureIds: args.fixtureIds,
              networkRules: args.networkRules,
              environment: args.environment,
              budget: args.budget,
            },
            timeoutMs: 60_000,
          },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_job_pause',
    {
      title: '暂停 Lantern 异步任务',
      description:
        '暂停支持挂起的队列计划或正在运行、可恢复检查点的 Agent；其他执行器会明确报告冲突。',
      inputSchema: { jobId: z.string() },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ jobId }) => {
      const { job } = await readUnifiedJob(apiBase, jobId);
      if (job.kind === 'queue_batch') {
        const planId = casePlanIdFromJob(jobId);
        const data = await apiRequest(
          apiBase,
          `${CASE_EXECUTION_API}/plans/${encodeURIComponent(planId)}/stop`,
          { method: 'POST', body: { pause: true }, timeoutMs: 30_000 },
        );
        if (!data.plan) throw new BridgeError('任务暂停失败', 502);
        const spaceId = await currentSpaceId(apiBase);
        return toolResult({
          ok: true,
          job: casePlanToJob(data.plan, { spaceId }),
        });
      }
      if (job.kind === 'agent_run') {
        const runId = caseExecutionIdFromJob(jobId);
        const data = await apiRequest(
          apiBase,
          `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}/pause`,
          { method: 'POST', body: {}, timeoutMs: 30_000 },
        );
        if (!data.run) throw new BridgeError('任务暂停失败', 502);
        const spaceId = await currentSpaceId(apiBase);
        return toolResult({
          ok: true,
          job: caseExecutionToJob(data.run, { spaceId }),
        });
      }
      throw new BridgeError(`当前 ${job.kind} 执行器不支持暂停，只能取消`, 409, {
        jobId,
        jobKind: job.kind,
        supported: ['get', 'events', 'wait', 'cancel'],
      });
    }),
  );

  server.registerTool(
    'lantern_job_handoff',
    {
      title: '请求人工接管 Agent 运行',
      description:
        '暂停模型控制但保留当前有头浏览器，用户可在窗口中处理后通过 lantern_job_resume 附带备注继续。仅支持 agent_run。',
      inputSchema: {
        jobId: z.string(),
        note: z.string().max(2000).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ jobId, note }) => {
      const { job, source } = await readUnifiedJob(apiBase, jobId);
      if (job.kind !== 'agent_run') {
        throw new BridgeError('只有 agent_run 支持人工接管', 409, { jobKind: job.kind });
      }
      if (!['running', 'awaiting_takeover'].includes(String(source.status || ''))) {
        throw new BridgeError(`Agent 任务当前状态 ${source.status} 不能人工接管`, 409);
      }
      const runId = caseExecutionIdFromJob(jobId);
      const data = await apiRequest(
        apiBase,
        `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}/handoff`,
        { method: 'POST', body: { note }, timeoutMs: 30_000 },
      );
      if (!data.run) throw new BridgeError('人工接管请求失败', 502);
      const spaceId = await currentSpaceId(apiBase);
      return toolResult({
        ok: true,
        job: caseExecutionToJob(data.run, { spaceId }),
      });
    }),
  );

  server.registerTool(
    'lantern_job_resume',
    {
      title: '恢复 Lantern 异步任务',
      description:
        '恢复 queue_batch 或 agent_run；人工接管后的 agent_run 可附带处理备注，继续时沿用原检查点与剩余预算。',
      inputSchema: {
        jobId: z.string(),
        note: z.string().max(2000).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ jobId, note }) => {
      const { job, source } = await readUnifiedJob(apiBase, jobId);
      if (job.kind === 'queue_batch' && job.state !== 'waiting_user') {
        const planId = casePlanIdFromJob(jobId);
        if (['queued', 'paused', 'failed', 'cancelled'].includes(job.state)) {
          const data = await apiRequest(
            apiBase,
            `${CASE_EXECUTION_API}/plans/${encodeURIComponent(planId)}/start`,
            { method: 'POST', body: {}, timeoutMs: 30_000 },
          );
          if (!data.plan) throw new BridgeError('任务恢复失败', 502);
          const spaceId = await currentSpaceId(apiBase);
          return toolResult({
            ok: true,
            job: casePlanToJob(data.plan, { spaceId }),
          });
        }
        throw new BridgeError(`队列任务当前状态 ${source.status} 不能恢复`, 409);
      }
      if (job.kind === 'agent_run') {
        if (!['paused', 'interrupted', 'awaiting_takeover'].includes(String(source.status || ''))) {
          throw new BridgeError(`Agent 任务当前状态 ${source.status} 不能恢复`, 409);
        }
        const runId = caseExecutionIdFromJob(jobId);
        const data = await apiRequest(
          apiBase,
          `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}/resume`,
          { method: 'POST', body: { note }, timeoutMs: 30_000 },
        );
        if (!data.run) throw new BridgeError('任务恢复失败', 502);
        const spaceId = await currentSpaceId(apiBase);
        return toolResult({
          ok: true,
          job: caseExecutionToJob(data.run, { spaceId }),
        });
      }
      throw new BridgeError(`当前 ${job.kind} 执行器不支持恢复`, 409, {
        jobId,
        jobKind: job.kind,
        supported: ['get', 'events', 'wait', 'cancel'],
      });
    }),
  );

  server.registerTool(
    'lantern_job_cancel',
    {
      title: '取消 Lantern 异步任务',
      description: '请求停止任务并返回更新后的统一状态；已结束任务不会重新执行。',
      inputSchema: { jobId: z.string() },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ jobId }) => {
      const spaceId = await currentSpaceId(apiBase);
      if (String(jobId).startsWith('job_batch_')) {
        const batchId = automationBatchIdFromJob(jobId);
        const data = await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/runs/${encodeURIComponent(batchId)}/stop`,
          { method: 'POST', body: {}, timeoutMs: 30_000 },
        );
        if (!data.batch) throw new BridgeError('任务取消失败', 502);
        return toolResult({
          ok: true,
          job: automationBatchToJob(data.batch, { spaceId }),
        });
      }
      if (String(jobId).startsWith('job_agent_')) {
        const runId = caseExecutionIdFromJob(jobId);
        const data = await apiRequest(
          apiBase,
          `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}/stop`,
          { method: 'POST', body: {}, timeoutMs: 30_000 },
        );
        if (!data.run) throw new BridgeError('任务取消失败', 502);
        return toolResult({
          ok: true,
          job: caseExecutionToJob(data.run, { spaceId }),
        });
      }
      if (String(jobId).startsWith('job_queue_')) {
        const planId = casePlanIdFromJob(jobId);
        const data = await apiRequest(
          apiBase,
          `${CASE_EXECUTION_API}/plans/${encodeURIComponent(planId)}/stop`,
          { method: 'POST', body: {}, timeoutMs: 30_000 },
        );
        if (!data.plan) throw new BridgeError('任务取消失败', 502);
        return toolResult({
          ok: true,
          job: casePlanToJob(data.plan, { spaceId }),
        });
      }
      if (String(jobId).startsWith('job_task_')) {
        const taskId = queueTaskIdFromJob(jobId);
        const data = await apiRequest(
          apiBase,
          `${QUEUE_API}/tasks/${encodeURIComponent(taskId)}/cancel`,
          { method: 'POST', body: {}, timeoutMs: 30_000 },
        );
        if (!data.task) throw new BridgeError('任务取消失败', 502);
        return toolResult({
          ok: true,
          job: queueTaskToJob(data.task, { spaceId }),
        });
      }
      throw new BridgeError('未知 Job ID 类型', 400);
    }),
  );

  server.registerTool(
    'lantern_space_list',
    {
      title: '列出 Lantern 空间',
      description: '列出当前 Lantern 池根下的数据空间，并标记活动空间。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => {
      const data = await apiRequest(apiBase, `/${API_PREFIX.slice(1)}spaces`);
      return toolResult(data);
    }),
  );

  server.registerTool(
    'lantern_business_map_list',
    {
      title: '业务地图系统列表',
      description: '列出当前空间业务地图中的系统及目录、功能、流程数量，并返回当前 revision。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => toolResult(businessMapSummary(await loadBusinessMapStore(apiBase)))),
  );

  server.registerTool(
    'lantern_business_map_get',
    {
      title: '读取业务地图',
      description:
        '读取指定业务系统的目录、功能和流程。可按目录、功能、流程或关键词缩小范围；证据默认省略。',
      inputSchema: {
        systemId: z.string().describe('业务系统 ID'),
        directoryId: z.string().optional().describe('只返回该目录及其子目录'),
        functionId: z.string().optional().describe('只返回该功能及相关流程'),
        flowId: z.string().optional().describe('只返回该流程及相关功能'),
        query: z.string().optional().describe('按名称、编号、作用、角色等过滤'),
        includeEvidence: z.boolean().optional().describe('是否返回证据数组，默认 false'),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) => {
      const store = await loadBusinessMapStore(apiBase);
      const system = requireBusinessSystem(store, args.systemId);
      return toolResult({
        ok: true,
        revision: store.revision,
        ...projectBusinessSystem(system, args),
      });
    }),
  );

  server.registerTool(
    'lantern_business_login_status',
    {
      title: '读取业务系统登录状态',
      description:
        '读取业务系统已保存的登录方式、账号是否存在、是否已有可用登录态；不会返回密码、Cookie 或 Token。',
      inputSchema: { systemId: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ systemId }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/login`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_business_login_start',
    {
      title: '启动业务系统登录验证',
      description:
        '使用 Lantern 已保存的登录配置启动验证；manual=true 时打开登录页面等待用户完成验证码或扫码。不接收密码。',
      inputSchema: {
        systemId: z.string(),
        manual: z.boolean().optional().describe('是否强制进入手动登录页面'),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async ({ systemId, manual = false }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/login/start`,
          { method: 'POST', body: { manual }, timeoutMs: 90_000 },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_business_login_complete',
    {
      title: '保存已完成的业务登录态',
      description: '用户已在 Lantern 打开的登录页面完成验证码、扫码或 SSO 后，保存浏览器登录态。',
      inputSchema: { systemId: z.string() },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async ({ systemId }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/login/complete`,
          { method: 'POST', body: {}, timeoutMs: 60_000 },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_business_login_cancel',
    {
      title: '取消业务系统登录验证',
      description: '关闭当前业务系统的登录窗口，不修改已经保存的登录配置。',
      inputSchema: { systemId: z.string() },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ systemId }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/login/cancel`,
          { method: 'POST', body: {} },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_business_material_list',
    {
      title: '列出业务地图本地资料',
      description: '列出指定业务系统已上传的本地业务资料，返回文件名、大小和更新时间。',
      inputSchema: { systemId: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ systemId }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/materials`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_business_material_upload',
    {
      title: '上传业务地图本地资料',
      description:
        '把 MCP 客户端主机可访问的 Word、Excel、Markdown、XMind、PPTX 等本地资料上传到指定业务系统，供后续 AI 识别使用。',
      inputSchema: {
        systemId: z.string(),
        filePath: z.string().describe('本地文件绝对路径'),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ systemId, filePath }) => {
      const absolute = path.resolve(String(filePath || ''));
      const stat = fs.statSync(absolute);
      if (!stat.isFile()) throw new BridgeError('filePath 不是文件');
      if (stat.size > MAX_BUSINESS_MATERIAL_BYTES) {
        throw new BridgeError(`业务资料超过 ${MAX_BUSINESS_MATERIAL_BYTES / 1024 / 1024} MB`);
      }
      const content = fs.readFileSync(absolute);
      return toolResult(
        await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/materials?name=${encodeURIComponent(path.basename(absolute))}`,
          {
            method: 'POST',
            rawBody: content,
            contentType: 'application/octet-stream',
            timeoutMs: 90_000,
          },
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_business_material_delete',
    {
      title: '删除业务地图本地资料',
      description: '按文件名删除指定业务系统已上传的本地资料。',
      inputSchema: {
        systemId: z.string(),
        name: z.string().min(1),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ systemId, name }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/materials?name=${encodeURIComponent(name)}`,
          { method: 'DELETE' },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_business_system_save',
    {
      title: '新建或修改业务系统',
      description:
        '创建业务系统或修改系统名称、说明、入口、源码目录和文档范围。修改时必须携带 expectedRevision。',
      inputSchema: {
        expectedRevision: z.number().int().nonnegative().optional(),
        systemId: z.string().optional().describe('为空时新建'),
        name: z.string().optional(),
        description: z.string().optional(),
        entryUrl: z.string().optional(),
        sourceDir: z.string().optional(),
        analysisScope: z.string().optional(),
        docs: z
          .object({
            requirements: z.boolean().optional(),
            knowledge: z.boolean().optional(),
            scope: z.string().optional(),
          })
          .optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) => {
      const revision = await requireBusinessMapRevision(apiBase, args.expectedRevision);
      const system = {
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.entryUrl !== undefined ? { entryUrl: args.entryUrl } : {}),
        ...(args.sourceDir !== undefined ? { sourceDir: args.sourceDir } : {}),
        ...(args.analysisScope !== undefined ? { analysisScope: args.analysisScope } : {}),
        ...(args.docs !== undefined ? { docs: args.docs } : {}),
      };
      let data;
      if (args.systemId) {
        data = await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(args.systemId)}`,
          { method: 'PUT', body: { revision, system } },
        );
      } else {
        if (!String(args.name || '').trim()) throw new BridgeError('新建系统必须提供 name');
        data = await apiRequest(apiBase, `${BUSINESS_MAP_API}/systems`, {
          method: 'POST',
          body: { revision, system },
        });
      }
      const saved = requireBusinessSystem(data.store, args.systemId || data.systemId);
      return toolResult({
        ok: true,
        revision: data.store.revision,
        systemId: saved.id,
        system: projectBusinessSystem(saved, {}).system,
      });
    }),
  );

  server.registerTool(
    'lantern_business_system_delete',
    {
      title: '删除业务系统',
      description: '删除业务系统及其全部目录、功能、流程、AI 会话和本机资料。',
      inputSchema: {
        systemId: z.string(),
        expectedRevision: z.number().int().nonnegative().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ systemId, expectedRevision }) => {
      const revision = await requireBusinessMapRevision(apiBase, expectedRevision);
      const data = await apiRequest(
        apiBase,
        `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}`,
        { method: 'DELETE', body: { revision } },
      );
      return toolResult({ ok: true, revision: data.store.revision, deletedSystemId: systemId });
    }),
  );

  server.registerTool(
    'lantern_business_directory_save',
    {
      title: '新建或修改功能目录',
      description:
        '新建目录或修改目录名称、父目录、排序、菜单路径和入口。写入必须携带 expectedRevision。',
      inputSchema: {
        expectedRevision: z.number().int().nonnegative().optional(),
        systemId: z.string(),
        directoryId: z.string().optional().describe('为空时新建目录'),
        name: z.string().optional(),
        parentId: z.string().optional().describe('根目录为空字符串'),
        order: z.number().int().nonnegative().optional(),
        source: z.enum(['menu', 'ai', 'manual']).optional(),
        menuPath: z.array(z.string()).optional(),
        entryUrl: z.string().optional(),
        evidence: businessEvidenceInput,
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) => {
      const revision = await requireBusinessMapRevision(apiBase, args.expectedRevision);
      const directory = {
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.parentId !== undefined ? { parentId: args.parentId } : {}),
        ...(args.order !== undefined ? { order: args.order } : {}),
        ...(args.source !== undefined ? { source: args.source } : {}),
        ...(args.menuPath !== undefined ? { menuPath: args.menuPath } : {}),
        ...(args.entryUrl !== undefined ? { entryUrl: args.entryUrl } : {}),
        ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
      };
      let data;
      if (args.directoryId) {
        data = await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(args.systemId)}/directories/${encodeURIComponent(args.directoryId)}`,
          { method: 'PUT', body: { revision, directory } },
        );
      } else {
        if (!String(args.name || '').trim()) throw new BridgeError('新建目录必须提供 name');
        data = await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(args.systemId)}/directories`,
          { method: 'POST', body: { revision, directory } },
        );
      }
      return toolResult({
        ok: true,
        revision: data.store.revision,
        directory: data.directory,
      });
    }),
  );

  server.registerTool(
    'lantern_business_tree_move',
    {
      title: '移动或排序业务目录节点',
      description:
        '移动目录或功能到目标父级，并可通过 beforeId 指定插入位置。写入必须携带 expectedRevision。',
      inputSchema: {
        expectedRevision: z.number().int().nonnegative().optional(),
        systemId: z.string(),
        kind: z.enum(['directory', 'function']),
        id: z.string(),
        parentId: z.string().describe('目标父目录；根级为空字符串'),
        beforeId: z.string().optional().describe('插入到该同级节点之前；省略则追加'),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ expectedRevision, systemId, kind, id, parentId, beforeId }) => {
      const revision = await requireBusinessMapRevision(apiBase, expectedRevision);
      const data = await apiRequest(
        apiBase,
        `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/tree/move`,
        {
          method: 'POST',
          body: { revision, kind, id, parentId, ...(beforeId ? { beforeId } : {}) },
        },
      );
      return toolResult({ ok: true, revision: data.store.revision });
    }),
  );

  server.registerTool(
    'lantern_business_directory_delete',
    {
      title: '删除功能目录',
      description:
        '删除目录。非空目录首次调用会返回 impact；确认级联删除后传 cascade=true。写入必须携带 expectedRevision。',
      inputSchema: {
        expectedRevision: z.number().int().nonnegative().optional(),
        systemId: z.string(),
        directoryId: z.string(),
        cascade: z.boolean().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ expectedRevision, systemId, directoryId, cascade = false }) => {
      const revision = await requireBusinessMapRevision(apiBase, expectedRevision);
      const data = await apiRequest(
        apiBase,
        `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/directories/${encodeURIComponent(directoryId)}`,
        { method: 'DELETE', body: { revision, cascade } },
      );
      return toolResult({
        ok: true,
        revision: data.store.revision,
        deletedDirectoryId: directoryId,
        ...(data.impact ? { impact: data.impact } : {}),
      });
    }),
  );

  server.registerTool(
    'lantern_business_function_save',
    {
      title: '新建或修改业务功能',
      description:
        '新建功能或修改所属目录、名称、作用、角色、规则、证据等字段。写入必须携带 expectedRevision。',
      inputSchema: {
        expectedRevision: z.number().int().nonnegative().optional(),
        systemId: z.string(),
        functionId: z.string().optional().describe('为空时新建功能'),
        name: z.string().optional(),
        code: z.string().optional(),
        directoryId: z.string().optional(),
        order: z.number().int().nonnegative().optional(),
        domain: z.string().optional(),
        module: z.string().optional(),
        status: z.enum(['在用', '停用', '草稿']).optional(),
        purpose: z.string().optional(),
        roles: z.array(z.string()).optional(),
        entry: z.string().optional(),
        inputs: z.array(z.string()).optional(),
        outputs: z.array(z.string()).optional(),
        rules: z.array(z.string()).optional(),
        writes: z.array(z.string()).optional(),
        exceptions: z.array(z.string()).optional(),
        implementation: z.array(z.string()).optional(),
        evidence: businessEvidenceInput,
        confidence: z.enum(['high', 'medium', 'low']).optional(),
        source: z.enum(['ai', 'manual', 'mixed']).optional(),
        confirmed: z.boolean().optional(),
        lockedFields: z.array(z.string()).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) => {
      const revision = await requireBusinessMapRevision(apiBase, args.expectedRevision);
      const fn = {
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.code !== undefined ? { code: args.code } : {}),
        ...(args.directoryId !== undefined ? { directoryId: args.directoryId } : {}),
        ...(args.order !== undefined ? { order: args.order } : {}),
        ...(args.domain !== undefined ? { domain: args.domain } : {}),
        ...(args.module !== undefined ? { module: args.module } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.purpose !== undefined ? { purpose: args.purpose } : {}),
        ...(args.roles !== undefined ? { roles: args.roles } : {}),
        ...(args.entry !== undefined ? { entry: args.entry } : {}),
        ...(args.inputs !== undefined ? { inputs: args.inputs } : {}),
        ...(args.outputs !== undefined ? { outputs: args.outputs } : {}),
        ...(args.rules !== undefined ? { rules: args.rules } : {}),
        ...(args.writes !== undefined ? { writes: args.writes } : {}),
        ...(args.exceptions !== undefined ? { exceptions: args.exceptions } : {}),
        ...(args.implementation !== undefined ? { implementation: args.implementation } : {}),
        ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
        ...(args.confidence !== undefined ? { confidence: args.confidence } : {}),
        ...(args.source !== undefined ? { source: args.source } : {}),
        ...(args.confirmed !== undefined ? { confirmed: args.confirmed } : {}),
        ...(args.lockedFields !== undefined ? { lockedFields: args.lockedFields } : {}),
      };
      let data;
      if (args.functionId) {
        data = await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(args.systemId)}/functions/${encodeURIComponent(args.functionId)}`,
          { method: 'PUT', body: { revision, function: fn } },
        );
      } else {
        if (!String(args.name || '').trim()) throw new BridgeError('新建功能必须提供 name');
        data = await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(args.systemId)}/functions`,
          { method: 'POST', body: { revision, function: fn } },
        );
      }
      return toolResult({ ok: true, revision: data.store.revision, item: data.item });
    }),
  );

  server.registerTool(
    'lantern_business_function_delete',
    {
      title: '删除业务功能',
      description: '删除功能，并清空业务流程中对该功能的引用。写入必须携带 expectedRevision。',
      inputSchema: {
        expectedRevision: z.number().int().nonnegative().optional(),
        systemId: z.string(),
        functionId: z.string(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ expectedRevision, systemId, functionId }) => {
      const revision = await requireBusinessMapRevision(apiBase, expectedRevision);
      const data = await apiRequest(
        apiBase,
        `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/functions/${encodeURIComponent(functionId)}`,
        { method: 'DELETE', body: { revision } },
      );
      return toolResult({ ok: true, revision: data.store.revision, deletedFunctionId: functionId });
    }),
  );

  server.registerTool(
    'lantern_business_flow_save',
    {
      title: '新建或修改业务流程',
      description:
        '新建或修改业务流程及纵向步骤。系统步骤必须引用已存在功能；写入必须携带 expectedRevision。',
      inputSchema: {
        expectedRevision: z.number().int().nonnegative().optional(),
        systemId: z.string(),
        flowId: z.string().optional().describe('为空时新建流程'),
        name: z.string().optional(),
        result: z.string().optional(),
        status: z.enum(['健康', '待补全', '草稿']).optional(),
        steps: z
          .array(
            z.object({
              id: z.string().optional(),
              n: z.number().int().min(1).optional(),
              title: z.string(),
              role: z.string().optional(),
              system: z.string().optional(),
              functionId: z.string().optional(),
              input: z.string().optional(),
              output: z.string().optional(),
              next: z.string().optional(),
              branch: z.string().optional(),
              branchBroken: z.boolean().optional(),
              manual: z.boolean().optional(),
              dependencies: businessDependencyInput,
              evidence: businessEvidenceInput,
            }),
          )
          .optional(),
        evidence: businessEvidenceInput,
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) => {
      const revision = await requireBusinessMapRevision(apiBase, args.expectedRevision);
      const flow = {
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.result !== undefined ? { result: args.result } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.steps !== undefined ? { steps: args.steps } : {}),
        ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
      };
      let data;
      if (args.flowId) {
        data = await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(args.systemId)}/flows/${encodeURIComponent(args.flowId)}`,
          { method: 'PUT', body: { revision, flow } },
        );
      } else {
        if (!String(args.name || '').trim()) throw new BridgeError('新建流程必须提供 name');
        data = await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(args.systemId)}/flows`,
          { method: 'POST', body: { revision, flow } },
        );
      }
      return toolResult({ ok: true, revision: data.store.revision, item: data.item });
    }),
  );

  server.registerTool(
    'lantern_business_flow_delete',
    {
      title: '删除业务流程',
      description: '删除业务流程。写入必须携带 expectedRevision。',
      inputSchema: {
        expectedRevision: z.number().int().nonnegative().optional(),
        systemId: z.string(),
        flowId: z.string(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ expectedRevision, systemId, flowId }) => {
      const revision = await requireBusinessMapRevision(apiBase, expectedRevision);
      const data = await apiRequest(
        apiBase,
        `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/flows/${encodeURIComponent(flowId)}`,
        { method: 'DELETE', body: { revision } },
      );
      return toolResult({ ok: true, revision: data.store.revision, deletedFlowId: flowId });
    }),
  );

  server.registerTool(
    'lantern_business_assistant_get',
    {
      title: '读取业务地图 AI 会话',
      description:
        '读取指定系统的持久化 AI 会话、当前草案、消息和增量日志。afterSeq 用于只返回新事件。',
      inputSchema: {
        systemId: z.string(),
        afterSeq: z.number().int().nonnegative().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ systemId, afterSeq = 0 }) => {
      const data = await apiRequest(
        apiBase,
        `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/assistant`,
      );
      const session = data.session;
      return toolResult({
        ok: true,
        session: {
          ...session,
          events: (session?.events || []).filter(
            (event) => Number(event.seq) > Math.max(0, Number(afterSeq) || 0),
          ),
        },
      });
    }),
  );

  server.registerTool(
    'lantern_business_assistant_context',
    {
      title: '读取业务地图 AI 兜底上下文',
      description:
        '当 Lantern AI 超时、中断或失败但页面检查点仍可用时，读取菜单、页面目录、证据和当前功能，供任意 MCP 客户端或编排器继续推理；不会写入地图。',
      inputSchema: {
        systemId: z.string(),
        maxChars: z.number().int().min(4000).max(200000).optional(),
        maxCharsPerPage: z.number().int().min(200).max(8000).optional(),
        includeContent: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protectedTool(async ({ systemId, maxChars, maxCharsPerPage, includeContent }) => {
      const query = new URLSearchParams();
      if (maxChars !== undefined) query.set('maxChars', String(maxChars));
      if (maxCharsPerPage !== undefined) query.set('maxCharsPerPage', String(maxCharsPerPage));
      if (includeContent !== undefined) query.set('includeContent', String(includeContent));
      const suffix = query.size ? `?${query.toString()}` : '';
      return toolResult(
        await apiRequest(
          apiBase,
          `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/assistant/context${suffix}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_business_assistant_send',
    {
      title: '启动业务地图 AI 识别',
      description:
        '启动功能目录或业务流程识别回合，后台继续执行。使用 Lantern 当前模型配置，不接收模型密钥。',
      inputSchema: {
        expectedRevision: z.number().int().nonnegative().optional(),
        systemId: z.string(),
        phase: z.enum(['directory', 'flow']),
        message: z.string().min(1),
        refresh: z.boolean().optional().describe('是否强制重新扫描菜单和页面'),
        maxPages: z.number().int().min(1).max(300).optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async ({ expectedRevision, systemId, phase, message, refresh, maxPages }) => {
      const revision = await requireBusinessMapRevision(apiBase, expectedRevision);
      const settings = await loadBusinessModelSettings(apiBase);
      const data = await apiRequest(
        apiBase,
        `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/assistant/messages`,
        {
          method: 'POST',
          body: {
            revision,
            phase,
            message,
            ...(refresh !== undefined ? { refresh } : {}),
            ...(maxPages !== undefined ? { maxPages } : {}),
            settings,
          },
          timeoutMs: 60_000,
        },
      );
      return toolResult({ ok: true, session: data.session });
    }),
  );

  server.registerTool(
    'lantern_business_assistant_stop',
    {
      title: '停止业务地图 AI 识别',
      description: '停止当前系统的 AI 回合，保留会话历史和草案。',
      inputSchema: { systemId: z.string() },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ systemId }) => {
      const data = await apiRequest(
        apiBase,
        `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/assistant/stop`,
        { method: 'POST', body: {} },
      );
      return toolResult({ ok: true, session: data.session });
    }),
  );

  server.registerTool(
    'lantern_business_assistant_reset',
    {
      title: '重置业务地图 AI 会话',
      description: '清空指定系统的消息、日志和草案，不修改已经应用的正式业务地图。',
      inputSchema: { systemId: z.string() },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ systemId }) => {
      const data = await apiRequest(
        apiBase,
        `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/assistant/reset`,
        { method: 'POST', body: {} },
      );
      return toolResult({ ok: true, session: data.session });
    }),
  );

  server.registerTool(
    'lantern_business_assistant_apply',
    {
      title: '应用业务地图 AI 草案',
      description: '把当前等待确认的目录或流程草案写入正式地图。必须携带 expectedRevision。',
      inputSchema: {
        systemId: z.string(),
        expectedRevision: z.number().int().nonnegative().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ systemId, expectedRevision }) => {
      const revision = await requireBusinessMapRevision(apiBase, expectedRevision);
      const data = await apiRequest(
        apiBase,
        `${BUSINESS_MAP_API}/systems/${encodeURIComponent(systemId)}/assistant/apply`,
        { method: 'POST', body: { revision } },
      );
      return toolResult({
        ok: true,
        session: data.session,
        revision: data.store?.revision ?? revision + 1,
      });
    }),
  );

  server.registerTool(
    'lantern_business_assistant_wait',
    {
      title: '等待业务地图 AI 回合',
      description: '轮询当前 AI 会话，直到结束或超时；返回最新状态和 afterSeq 之后的日志。',
      inputSchema: {
        systemId: z.string(),
        timeoutMs: z.number().int().min(1000).max(55_000).optional(),
        afterSeq: z.number().int().nonnegative().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protectedTool(async ({ systemId, timeoutMs = 25_000, afterSeq = 0 }) =>
      toolResult(await waitForBusinessAssistant(apiBase, systemId, timeoutMs, afterSeq)),
    ),
  );

  const caseDesignInput = {
    analysisId: z.string().optional(),
    sourcePath: z.string().optional(),
    headers: z.array(z.string()).optional(),
    skillPath: z.string().optional(),
    caseType: z
      .string()
      .optional()
      .describe(
        '用例类型 ID 或名称：functional / api / performance / automation，也可用自定义类型',
      ),
    templateId: z.string().optional().describe('测试模板库内相对路径；省略时使用该类型最新模板'),
    requirementBreakdownId: z
      .string()
      .optional()
      .describe('需求拆解库条目 ID；省略时按需求内容自动匹配'),
    requirementBreakdownMode: z
      .enum(['auto', 'manual', 'none'])
      .optional()
      .describe('XMind 选择模式；manual 时严格使用 requirementBreakdownId'),
    businessSystemIds: z
      .array(z.string())
      .optional()
      .describe('业务地图系统 ID；省略时按需求、故事、测试点自动匹配全部相关系统'),
    businessSystemId: z.string().optional().describe('兼容旧调用的单个业务地图系统 ID'),
    businessSystemMode: z
      .enum(['auto', 'manual'])
      .optional()
      .describe('业务地图模式；manual 时空数组表示明确不引用'),
    storyIds: z.array(z.string()).optional().describe('本次生成选中的用户故事 ID'),
    testPointIds: z.array(z.string()).optional().describe('本次生成选中的测试点 ID'),
    storySelection: z
      .enum(['all', 'selected'])
      .optional()
      .describe('用户故事范围；selected 时严格使用 storyIds'),
    testPointSelection: z
      .enum(['all', 'selected'])
      .optional()
      .describe('测试点范围；selected 时严格使用 testPointIds'),
  };
  const caseDesignRows = { ...caseDesignInput, rows: z.array(z.record(z.string(), z.unknown())) };
  const caseSetupInput = {
    prompt: z.string().optional().describe('用户的原始生成请求，用于推荐需求与业务系统'),
    presentation: z
      .enum(['chat', 'form', 'browser'])
      .optional()
      .describe(
        '展示方式；chat 为聊天选项，form 请求客户端窗口，browser 使用 Lantern 浏览器配置窗口',
      ),
    setupId: z
      .string()
      .optional()
      .describe('读取浏览器配置窗口的状态；确认后返回 config，未确认时不得生成'),
    caseType: z.string().optional().describe('已知用例类型；省略时显示类型选择'),
    analysisId: z.string().optional().describe('已知需求分析 ID'),
    sourcePath: z.string().optional().describe('已知需求文档路径'),
    storyIds: z.array(z.string()).optional().describe('已知要选中的用户故事 ID'),
    testPointIds: z.array(z.string()).optional().describe('已知要选中的测试点 ID'),
  };
  const browserSetup = async (args) => {
    const result = args.setupId
      ? await apiRequest(
          apiBase,
          `/__tb_case_design/setup-window/${encodeURIComponent(args.setupId)}`,
        )
      : await apiRequest(apiBase, '/__tb_case_design/setup-window', { method: 'POST', body: args });
    const { setup, ...state } = result;
    return {
      ...state,
      configurationUrl: new URL(result.configurationPath, apiBase).href,
      warnings: setup?.warnings || [],
      message: `${result.message}${result.status === 'pending' ? '请向用户展示 configurationUrl；用户确认后携带 setupId 再次调用本工具读取 config。不得替用户点击确认。' : ''}`,
    };
  };
  const browserFallback = async (result, args) => {
    try {
      const window = await browserSetup({ ...args, setupId: undefined });
      return {
        ...result,
        setupId: window.setupId,
        configurationUrl: window.configurationUrl,
        message: `${result.message} 可打开 Lantern 浏览器配置窗口：${window.configurationUrl}。用户完成后携带 setupId 读取确认配置。`,
      };
    } catch (error) {
      return { ...result, browserError: error instanceof Error ? error.message : String(error) };
    }
  };
  server.registerTool(
    'lantern_case_generation_setup',
    {
      title: '确认测试用例生成配置',
      description:
        '扫描用例生成候选。chat 在聊天确认，form 尝试原生表单，不可用时返回浏览器窗口链接；browser 直接使用 Lantern 配置窗口。用户完成后以 setupId 读取确认配置。',
      inputSchema: caseSetupInput,
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) => {
      if (args.setupId || args.presentation === 'browser')
        return toolResult(await browserSetup(args));
      const setup = await apiRequest(apiBase, '/__tb_case_design/setup', {
        method: 'POST',
        body: args,
      });
      if ((args.presentation || 'chat') === 'chat') {
        return toolResult(
          chatSetupPayload(setup, args),
          '已读取生成候选，请在聊天中给用户展示编号选项。',
        );
      }
      const clientCapabilities = server.server.getClientCapabilities();
      if (!clientCapabilities?.elicitation) {
        return toolResult(
          await browserFallback(setupFallback('客户端未声明 MCP elicitation 能力', setup), args),
          '原生窗口不可用，已准备 Lantern 浏览器配置窗口。',
        );
      }

      const requirementOptions = [
        ...setup.analyses.map((item) =>
          choice(
            `analysis::${item.id}`,
            `需求分析 · ${item.title}（${item.storyCount} 故事 / ${item.testPointCount} 测试点）`,
          ),
        ),
        ...setup.sources
          .filter(
            (source) => !setup.analyses.some((analysis) => analysis.sourcePath === source.path),
          )
          .map((source) => choice(`source::${source.path}`, `需求文档 · ${source.path}`)),
      ];
      if (!requirementOptions.length) {
        return toolResult(
          setupFallback('当前空间没有可选的用户故事或需求文档', setup),
          '请先在 Lantern 导入需求或完成需求分析。',
        );
      }

      const recommended = setup.recommended || {};
      const recommendedRequirement = recommended.analysisId
        ? `analysis::${recommended.analysisId}`
        : recommended.sourcePath
          ? `source::${recommended.sourcePath}`
          : requirementOptions[0].const;
      const templateOptions = [
        choice('auto', '自动使用当前类型最新模板'),
        ...setup.templates.map((template) =>
          choice(`template::${template.id}`, `${template.caseTypeLabel} · ${template.title}`),
        ),
      ];
      const breakdownOptions = [
        choice('auto', '自动匹配最新 XMind'),
        choice('none', '不引用需求拆解库'),
        ...setup.breakdowns.map((entry) =>
          choice(`breakdown::${entry.id}`, `${entry.title} · ${entry.iteration}`),
        ),
      ];
      const businessOptions = setup.businessSystems.map((system) => ({
        value: `${system.id}::${system.name}（${system.functionCount} 功能 / ${system.flowCount} 流程）`,
      }));
      const recommendedBusinessValues =
        businessOptions
          .filter((option) =>
            (recommended.businessSystemIds || []).includes(parseLeadingId(option.value)),
          )
          .map((option) => option.value) || [];
      const formProperties = {
        case_type: singleChoiceField(
          '用例类型',
          setup.caseTypes.map((item) => choice(item.id, item.label)),
          recommended.caseType || setup.caseTypes[0]?.id,
        ),
        requirement: singleChoiceField(
          '需求来源',
          requirementOptions,
          recommendedRequirement,
          '可选择一个已分析需求或原始需求文档',
        ),
        template: singleChoiceField(
          '用例模板',
          templateOptions,
          setup.templates.some((item) => item.id === recommended.templateId)
            ? `template::${recommended.templateId}`
            : 'auto',
        ),
        xmind: singleChoiceField(
          '需求拆解 XMind',
          breakdownOptions,
          setup.breakdowns.some((item) => item.id === recommended.requirementBreakdownId)
            ? `breakdown::${recommended.requirementBreakdownId}`
            : 'auto',
        ),
        output_format: singleChoiceField(
          '输出格式',
          [choice('xlsx', 'Excel'), choice('csv', 'CSV'), choice('md', 'Markdown')],
          recommended.outputFormat || 'xlsx',
        ),
        ...(businessOptions.length
          ? {
              business_systems: multiChoiceField(
                '业务地图系统（可多选）',
                businessOptions,
                recommendedBusinessValues,
                '默认已选择根据需求内容匹配到的全部系统',
              ),
            }
          : {}),
      };

      let first;
      try {
        first = await server.server.elicitInput({
          mode: 'form',
          message: [
            '生成测试用例前，请确认本次生成范围和输出方式。',
            ...(setup.warnings || []),
          ].join('\n'),
          requestedSchema: {
            type: 'object',
            properties: formProperties,
            required: ['case_type', 'requirement', 'output_format'],
          },
        });
      } catch (error) {
        return toolResult(
          await browserFallback(
            setupFallback(
              `MCP elicitation 未显示：${error instanceof Error ? error.message : String(error)}`,
              setup,
            ),
            args,
          ),
          '配置窗口不可用，已返回推荐配置。',
        );
      }
      if (first.action !== 'accept' || !first.content) {
        return toolResult(
          await browserFallback(unconfirmedSetup(first, setup, '测试用例生成配置'), args),
        );
      }

      const requirementChoice = String(first.content.requirement || '');
      const selectedAnalysisId = requirementChoice.startsWith('analysis::')
        ? parseChoiceId(requirementChoice)
        : '';
      const selectedSourcePath = requirementChoice.startsWith('source::')
        ? parseChoiceId(requirementChoice)
        : '';
      const selectedCaseType = String(
        first.content.case_type || recommended.caseType || 'functional',
      );
      const selectedTemplateChoice = String(first.content.template || 'auto');
      const pickedTemplateId = selectedTemplateChoice.startsWith('template::')
        ? parseChoiceId(selectedTemplateChoice)
        : '';
      const pickedTemplate = setup.templates.find((item) => item.id === pickedTemplateId);
      const selectedTemplateId =
        pickedTemplate && pickedTemplate.caseTypeId === selectedCaseType ? pickedTemplateId : '';
      const xmindChoice = String(first.content.xmind || 'auto');
      const selectedBreakdownId = xmindChoice.startsWith('breakdown::')
        ? parseChoiceId(xmindChoice)
        : '';
      const selectedBusinessSystemIds = Array.isArray(first.content.business_systems)
        ? first.content.business_systems.map((value) => parseLeadingId(String(value)))
        : [];
      const outputFormat = ['xlsx', 'csv', 'md'].includes(String(first.content.output_format))
        ? String(first.content.output_format)
        : 'xlsx';

      const scopedSetup = await apiRequest(apiBase, '/__tb_case_design/setup', {
        method: 'POST',
        body: {
          prompt: args.prompt,
          caseType: selectedCaseType,
          analysisId: selectedAnalysisId,
          sourcePath: selectedSourcePath,
          templateId: selectedTemplateId,
          requirementBreakdownMode:
            xmindChoice === 'none' ? 'none' : xmindChoice === 'auto' ? 'auto' : 'manual',
          requirementBreakdownId: selectedBreakdownId || undefined,
          businessSystemIds: selectedBusinessSystemIds,
          businessSystemMode: 'manual',
          storyIds: args.storyIds,
          testPointIds: args.testPointIds,
          storySelection: args.storyIds ? 'selected' : 'all',
          testPointSelection: args.testPointIds ? 'selected' : 'all',
        },
      });
      let storyIds = args.storyIds?.length
        ? args.storyIds
        : scopedSetup.recommended?.storyIds || [];
      let testPointIds = args.testPointIds?.length
        ? args.testPointIds
        : scopedSetup.recommended?.testPointIds || [];
      const selectedAnalysis = scopedSetup.selectedAnalysis;
      if (selectedAnalysis?.stories?.length || selectedAnalysis?.testPoints?.length) {
        const secondProperties = {
          ...(selectedAnalysis.stories?.length
            ? {
                story_ids: multiChoiceField(
                  '用户故事（可多选）',
                  selectedAnalysis.stories.map((story) => ({
                    value: `${story.id}::${story.title}`,
                  })),
                  storyIds.length
                    ? selectedAnalysis.stories
                        .filter((story) => storyIds.includes(story.id))
                        .map((story) => `${story.id}::${story.title}`)
                    : selectedAnalysis.stories.map((story) => `${story.id}::${story.title}`),
                  '',
                  1,
                ),
              }
            : {}),
          ...(selectedAnalysis.testPoints?.length
            ? {
                test_point_ids: multiChoiceField(
                  '测试点（可多选）',
                  selectedAnalysis.testPoints.map((point) => ({
                    value: `${point.id}::${point.title}`,
                  })),
                  testPointIds.length
                    ? selectedAnalysis.testPoints
                        .filter((point) => testPointIds.includes(point.id))
                        .map((point) => `${point.id}::${point.title}`)
                    : selectedAnalysis.testPoints.map((point) => `${point.id}::${point.title}`),
                ),
              }
            : {}),
        };
        let second;
        try {
          second = await server.server.elicitInput({
            mode: 'form',
            message: '需求分析中已有用户故事和测试点，请确认本次要覆盖的范围。',
            requestedSchema: {
              type: 'object',
              properties: secondProperties,
            },
          });
        } catch (error) {
          return toolResult(
            await browserFallback(
              setupFallback(
                `故事 / 测试点选择窗口未显示：${error instanceof Error ? error.message : String(error)}`,
                scopedSetup,
              ),
              { ...args, ...scopedSetup.recommended, outputFormat },
            ),
            '子范围确认不可用，已准备浏览器配置窗口。',
          );
        }
        if (second.action !== 'accept' || !second.content) {
          return toolResult(
            await browserFallback(unconfirmedSetup(second, scopedSetup, '用户故事或测试点范围'), {
              ...args,
              caseType: selectedCaseType,
              analysisId: selectedAnalysisId,
              sourcePath: selectedSourcePath,
              templateId: selectedTemplateId,
              requirementBreakdownMode:
                xmindChoice === 'none' ? 'none' : xmindChoice === 'auto' ? 'auto' : 'manual',
              requirementBreakdownId: selectedBreakdownId,
              businessSystemIds: selectedBusinessSystemIds,
              businessSystemMode: 'manual',
              outputFormat,
              storyIds,
              testPointIds,
            }),
          );
        }
        storyIds = Array.isArray(second.content.story_ids)
          ? second.content.story_ids.map((value) => parseLeadingId(String(value)))
          : scopedSetup.recommended?.storyIds || [];
        testPointIds = Array.isArray(second.content.test_point_ids)
          ? second.content.test_point_ids.map((value) => parseLeadingId(String(value)))
          : scopedSetup.recommended?.testPointIds || [];
      }

      const resolvedTemplateId = selectedTemplateId || scopedSetup.recommended?.templateId || '';
      const resolvedBreakdownId =
        xmindChoice === 'none' || xmindChoice === 'auto' ? '' : selectedBreakdownId || '';
      const resolvedBusinessSystemIds = selectedBusinessSystemIds.length
        ? selectedBusinessSystemIds
        : [];
      const config = {
        caseType: selectedCaseType,
        analysisId: selectedAnalysisId,
        sourcePath: selectedSourcePath,
        storyIds,
        testPointIds,
        storySelection: 'selected',
        testPointSelection: 'selected',
        templateId: resolvedTemplateId,
        requirementBreakdownMode:
          xmindChoice === 'none' ? 'none' : xmindChoice === 'auto' ? 'auto' : 'manual',
        requirementBreakdownId: resolvedBreakdownId,
        businessSystemMode: 'manual',
        businessSystemIds: resolvedBusinessSystemIds,
        outputFormat,
        folder: scopedSetup.caseTypes?.find((item) => item.id === selectedCaseType)?.casesFolder,
      };
      return toolResult(
        {
          ok: true,
          action: 'accept',
          config,
          summary: {
            caseType:
              scopedSetup.caseTypes?.find((item) => item.id === selectedCaseType)?.label ||
              selectedCaseType,
            requirement: requirementChoice,
            storyCount: storyIds.length,
            testPointCount: testPointIds.length,
            templateId: resolvedTemplateId,
            requirementBreakdownId: resolvedBreakdownId,
            businessSystemIds: resolvedBusinessSystemIds,
            outputFormat,
          },
        },
        '生成配置已确认。',
      );
    }),
  );
  server.registerTool(
    'lantern_case_generation_context',
    {
      title: '读取用例生成上下文',
      description:
        '按 caseType 读取需求基线、类型技能、模板、执行就绪表头、需求拆解 XMind 和多个业务地图系统。由调用方模型或编排器生成 rows 后校验和保存。',
      inputSchema: caseDesignInput,
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_case_design/context', { method: 'POST', body: args }),
      ),
    ),
  );
  server.registerTool(
    'lantern_case_generation_validate',
    {
      title: '校验生成用例与需求覆盖',
      description: '确定性检查字段、真实 RO/US/TP 引用与覆盖；不保存，不使用模型自报覆盖率。',
      inputSchema: caseDesignRows,
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_case_design/validate', { method: 'POST', body: args }),
      ),
    ),
  );
  server.registerTool(
    'lantern_case_generation_save',
    {
      title: '保存生成用例',
      description:
        '在用例管理按 caseType 默认目录新建实际文件，补齐执行列并登记需求基线和稳定标识；必须传 context 返回的 revision 与 sourceFileHash。',
      inputSchema: {
        ...caseDesignRows,
        expectedRevision: z.string().optional(),
        expectedSourceFileHash: z.string().optional(),
        title: z.string(),
        format: z.enum(['xlsx', 'csv', 'md']).optional(),
        folder: z
          .string()
          .optional()
          .describe('用例管理内的相对分类目录，例如 功能测试；留空保存在根目录'),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_case_design/save', { method: 'POST', body: args }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_projects',
    {
      title: '列出 UI 自动化项目',
      description:
        '列出当前空间已挂载或生成的 UI 自动化项目，附带框架、目录、运行环境与可挂载状态。',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => toolResult(await apiRequest(apiBase, `${UI_AUTO_API}/projects`))),
  );

  server.registerTool(
    'lantern_uiauto_project_mount',
    {
      title: '挂载已有 UI 自动化项目',
      description:
        '把 MCP 客户端主机可访问的现有测试项目目录挂载到 Lantern；目录必须存在且能识别出 Playwright、pytest 或 Selenium。',
      inputSchema: {
        dir: z.string().describe('测试项目的绝对目录'),
        name: z.string().optional(),
        framework: z.enum(['playwright', 'pytest', 'selenium']).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/projects`, { method: 'POST', body: args }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_project_update',
    {
      title: '更新 UI 自动化项目配置',
      description:
        '修改项目展示名、探测目录、框架、被测地址、storageState 文件、登录策略和默认环境；不接收账号密码。',
      inputSchema: {
        projectId: z.string(),
        name: z.string().optional(),
        framework: z.enum(['playwright', 'pytest', 'selenium']).optional(),
        dir: z.string().optional(),
        baseURL: z.string().optional(),
        storageState: z.string().optional().describe('项目内或本机可访问的登录态文件路径'),
        loginStrategy: z.enum(['ask_each_time', 'ui_orchestrate', 'sso']).optional(),
        envName: z.string().optional(),
        promptFile: z.string().optional(),
        roles: z
          .array(
            z.object({
              id: z.string().optional(),
              name: z.string(),
              description: z.string().optional(),
              usernameEnv: z.string().optional(),
              passwordEnv: z.string().optional(),
              storageState: z.string().optional(),
              status: z.enum(['unbound', 'ready', 'invalid']).optional(),
              lastCheckedAt: z.string().optional(),
            }),
          )
          .optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ projectId, ...values }) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/projects`, {
          method: 'PATCH',
          body: { id: projectId, ...values },
        }),
      ),
    ),
  );

  const scaffoldInput = {
    parentDir: z.string().describe('新建项目所在父目录的绝对路径'),
    name: z.string().min(1),
    stack: z.string().optional().describe('默认 playwright'),
    baseURL: z.string().optional(),
    options: z.array(z.string()).optional(),
  };
  server.registerTool(
    'lantern_uiauto_project_scaffold_preview',
    {
      title: '预览 UI 自动化项目骨架',
      description:
        '对指定父目录和项目名执行结构检查与文件预览，不创建目录；用于用户确认将要生成的项目。',
      inputSchema: scaffoldInput,
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) => {
      const check = await apiRequest(apiBase, `${UI_AUTO_API}/scaffold/check`, {
        method: 'POST',
        body: args,
      });
      const preview = await apiRequest(apiBase, `${UI_AUTO_API}/scaffold/preview`, {
        method: 'POST',
        body: args,
      });
      return toolResult({ ok: check.ok && preview.ok, check, preview });
    }),
  );

  server.registerTool(
    'lantern_uiauto_project_scaffold_create',
    {
      title: '创建一个 UI 自动化项目',
      description:
        '按当前空间骨架在指定父目录创建并挂载 UI 自动化项目；不覆盖已有非空目录，不自动安装依赖。',
      inputSchema: scaffoldInput,
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/scaffold`, { method: 'POST', body: args }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_project_setup_start',
    {
      title: '开始安装 UI 自动化项目环境',
      description: '启动项目依赖与浏览器运行时安装；同一项目不能重复启动。',
      inputSchema: { projectId: z.string() },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async ({ projectId }) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/project/setup`, {
          method: 'POST',
          body: { projectId },
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_project_setup_get',
    {
      title: '读取 UI 自动化项目安装进度',
      description: '读取项目安装日志和当前状态；offset 用于只取新增日志。',
      inputSchema: {
        projectId: z.string(),
        offset: z.number().int().nonnegative().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ projectId, offset = 0 }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${UI_AUTO_API}/project/setup?projectId=${encodeURIComponent(projectId)}&offset=${offset}`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_project_setup_stop',
    {
      title: '停止 UI 自动化项目安装',
      description: '停止当前项目的安装任务并保留已有日志。',
      inputSchema: { projectId: z.string() },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ projectId }) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/project/setup/stop`, {
          method: 'POST',
          body: { projectId },
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_cases',
    {
      title: '读取待转换的功能用例',
      description: '读取功能用例文件中的稳定用例 ID、步骤、预期和当前执行状态。',
      inputSchema: { casePath: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ casePath }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/cases?path=${encodeURIComponent(casePath)}`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_iterations',
    {
      title: '列出 UI 自动化迭代文件',
      description:
        '读取指定 UI 项目的 tests/iteration 文件，并按源用例文件名版本自动给出建议迭代。',
      inputSchema: { projectId: z.string(), casePath: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ projectId, casePath = '' }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/iterations?projectId=${encodeURIComponent(projectId)}&casePath=${encodeURIComponent(casePath)}`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_status',
    {
      title: '读取功能用例自动化状态',
      description: '按用例 ID 返回自动化链接、脚本、运行、报告和过期状态。',
      inputSchema: { casePath: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ casePath }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/status?casePath=${encodeURIComponent(casePath)}`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_flows',
    {
      title: '读取冒烟回归流程用例',
      description: '读取已编排的冒烟/回归流程、来源原子用例、角色和检查点状态。',
      inputSchema: { casePath: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ casePath = '' }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/flows?casePath=${encodeURIComponent(casePath)}`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_flow_preview',
    {
      title: '预览冒烟回归流程用例',
      description:
        '校验原子用例、角色和业务地图 revision，预览流程检查点、Playwright 脚本与只追加的地图补丁；不写项目或业务地图。',
      inputSchema: {
        casePath: z.string(),
        automationCaseIds: z.array(z.string()).min(2),
        title: z.string(),
        kind: z.enum(['smoke', 'regression']),
        projectId: z.string(),
        iteration: z.string(),
        businessSystemId: z.string().optional(),
        businessFlowId: z.string().optional(),
        autoSupplementBusinessMap: z.boolean().optional(),
        expectedBusinessMapRevision: z.number().optional(),
        roleStorageStates: z.record(z.string(), z.string()).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_AUTOMATION_API}/flows/preview`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_flow_create',
    {
      title: '编排冒烟回归流程用例',
      description:
        '把已生成并绑定角色的多条原子自动化用例组合为冒烟或回归流程；可选原子补全业务地图流程和功能目录。',
      inputSchema: {
        casePath: z.string(),
        automationCaseIds: z.array(z.string()).min(2),
        title: z.string(),
        kind: z.enum(['smoke', 'regression']),
        projectId: z.string(),
        iteration: z.string(),
        businessSystemId: z.string().optional(),
        businessFlowId: z.string().optional(),
        autoSupplementBusinessMap: z.boolean().optional(),
        expectedBusinessMapRevision: z.number().optional(),
        roleStorageStates: z.record(z.string(), z.string()).optional(),
        pathConditions: z.array(z.string()).optional(),
        cleanup: z.array(z.string()).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_AUTOMATION_API}/flows`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_assess',
    {
      title: '评估并拆分功能用例为 UI 自动化用例',
      description:
        '调用 Lantern 当前模型评估明确选择的功能用例，生成自动化用例和 UI Plan；会保存评估记录，但不会修改正式地图或测试项目。',
      inputSchema: {
        casePath: z.string(),
        caseIds: z.array(z.string()).min(1).max(100),
        projectId: z.string(),
        iteration: z.string(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_AUTOMATION_API}/assess`, {
          method: 'POST',
          body: args,
          timeoutMs: 100_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_apply',
    {
      title: '应用自动化评估结果',
      description:
        '把用户确认过的评估结果写入自动化用例文件，只处理 selectedAutomationCaseIds，并创建绑定 automationCaseId、迭代文件和目标脚本的 UI 生成会话。',
      inputSchema: {
        assessmentId: z.string(),
        selectedSourceCaseIds: z.array(z.string()).min(1),
        selectedAutomationCaseIds: z.array(z.string()).min(1),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_AUTOMATION_API}/apply`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_run',
    {
      title: '正式运行自动化用例',
      description:
        '按 automationCaseId 启动已写入 iteration 文件的自动化测试批次；按项目、角色、环境、版本生成确定分片，返回批次 ID 供轮询。',
      inputSchema: {
        automationCaseIds: z.array(z.string()).min(1),
        env: z.string().optional(),
        idempotencyKey: z.string().min(1).max(120).optional(),
        includeIsolated: z
          .boolean()
          .optional()
          .describe('显式允许运行已隔离用例；默认阻断，复核任务重跑不需要此开关'),
        shardPolicy: z
          .object({
            dimensions: z
              .array(z.enum(['project', 'role', 'environment', 'version']))
              .max(4)
              .optional(),
            maxShardSize: z.number().int().min(1).max(100).optional(),
          })
          .optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_AUTOMATION_API}/runs`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_run_list',
    {
      title: '分页列出自动化运行批次',
      description: '按创建时间倒序分页读取批次，可按状态过滤；每条包含分片、子批次关系和汇总。',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
        status: z.string().optional(),
        rootBatchId: z.string().optional(),
        parentBatchId: z.string().optional(),
        triggerId: z.string().optional(),
        triggerKind: z.enum(['manual', 'api', 'ci', 'schedule']).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(
      async ({ limit, offset, status, rootBatchId, parentBatchId, triggerId, triggerKind }) => {
        const query = new URLSearchParams();
        if (limit !== undefined) query.set('limit', String(limit));
        if (offset !== undefined) query.set('offset', String(offset));
        if (status) query.set('status', status);
        if (rootBatchId) query.set('rootBatchId', rootBatchId);
        if (parentBatchId) query.set('parentBatchId', parentBatchId);
        if (triggerId) query.set('triggerId', triggerId);
        if (triggerKind) query.set('triggerKind', triggerKind);
        return toolResult(
          await apiRequest(apiBase, `${CASE_AUTOMATION_API}/runs${query.size ? `?${query}` : ''}`),
        );
      },
    ),
  );

  server.registerTool(
    'lantern_case_automation_run_get',
    {
      title: '读取自动化运行批次',
      description: '读取批次状态、逐 automationCaseId 结果、报告地址和中断原因。',
      inputSchema: { batchId: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ batchId }) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_AUTOMATION_API}/runs/${encodeURIComponent(batchId)}`),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_run_wait',
    {
      title: '等待自动化运行批次结束',
      description: '轮询批次直到结束或达到本轮最长等待时间。',
      inputSchema: {
        batchId: z.string(),
        timeoutMs: z.number().int().min(1000).max(55_000).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protectedTool(async ({ batchId, timeoutMs = 25_000 }) =>
      toolResult(await waitForCaseAutomationBatch(apiBase, batchId, timeoutMs)),
    ),
  );

  server.registerTool(
    'lantern_case_automation_run_stop',
    {
      title: '停止自动化运行批次',
      description: '停止当前批次和正在运行的项目进程，保留已有日志与报告。',
      inputSchema: { batchId: z.string() },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ batchId }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/runs/${encodeURIComponent(batchId)}/stop`,
          { method: 'POST', body: {} },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_run_summary',
    {
      title: '读取自动化批次汇总',
      description:
        '读取批次的分片、通过/失败/未运行数量、四维分布、逐用例结果与真实 Worker 资源用量。',
      inputSchema: { batchId: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ batchId }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/runs/${encodeURIComponent(batchId)}/summary`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_run_retry',
    {
      title: '仅重跑自动化失败子集',
      description:
        '从已完成批次选择失败项创建一个关联子批次；原批次结果保持不变，重复提交使用相同幂等键返回原子批次。',
      inputSchema: {
        batchId: z.string(),
        idempotencyKey: z.string().min(1).max(120).optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async ({ batchId, idempotencyKey }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/runs/${encodeURIComponent(batchId)}/retry`,
          {
            method: 'POST',
            body: { idempotencyKey },
          },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_run_compare',
    {
      title: '比较两个自动化批次',
      description:
        '按自动化用例比较基线批次与候选批次，列出恢复、回归、仍失败和资源耗时差值；未完成批次标记为不可比较。',
      inputSchema: {
        baselineBatchId: z.string(),
        candidateBatchId: z.string(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ baselineBatchId, candidateBatchId }) => {
      const query = new URLSearchParams({
        baseline: baselineBatchId,
        candidate: candidateBatchId,
      });
      return toolResult(
        await apiRequest(apiBase, `${CASE_AUTOMATION_API}/runs/compare?${query.toString()}`),
      );
    }),
  );

  server.registerTool(
    'lantern_case_automation_flaky_list',
    {
      title: '查询自动化 Flaky 指标',
      description:
        '按真实批次和项目运行记录汇总通过 / 失败、Flaky 分数、耗时、定位器命中与自愈、隔离状态和复核任务；复核批次不计入 Flaky 样本。',
      inputSchema: {
        query: z.string().optional(),
        classification: z
          .enum(['flaky', 'broken', 'insufficient', 'stable', 'no_history'])
          .optional(),
        isolated: z.boolean().optional(),
        projectId: z.string().optional(),
        environment: z.string().optional(),
        version: z.string().optional(),
        since: z.string().optional(),
        until: z.string().optional(),
        windowSize: z.number().int().min(1).max(100).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(
      async ({
        query,
        classification,
        isolated,
        projectId,
        environment,
        version,
        since,
        until,
        windowSize,
        limit,
        offset,
      }) => {
        const search = new URLSearchParams();
        if (query) search.set('query', query);
        if (classification) search.set('classification', classification);
        if (isolated !== undefined) search.set('isolated', String(isolated));
        if (projectId) search.set('projectId', projectId);
        if (environment) search.set('environment', environment);
        if (version) search.set('version', version);
        if (since) search.set('since', since);
        if (until) search.set('until', until);
        if (windowSize !== undefined) search.set('windowSize', String(windowSize));
        if (limit !== undefined) search.set('limit', String(limit));
        if (offset !== undefined) search.set('offset', String(offset));
        return toolResult(
          await apiRequest(
            apiBase,
            `${CASE_AUTOMATION_API}/stability/cases${search.size ? `?${search.toString()}` : ''}`,
          ),
        );
      },
    ),
  );

  server.registerTool(
    'lantern_case_automation_flaky_get',
    {
      title: '读取单条自动化 Flaky 证据',
      description:
        '读取一个 automationCaseId 的完整历史、分面指标、最近批次 / 运行证据、隔离状态和复核任务。',
      inputSchema: { automationCaseId: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ automationCaseId }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/stability/cases/${encodeURIComponent(automationCaseId)}`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_case_isolate',
    {
      title: '隔离自动化用例',
      description:
        '保存隔离原因、类别和真实执行证据；隔离后普通批次默认阻断。必须携带最新 expectedRevision，不修改原运行或源用例结果。',
      inputSchema: {
        automationCaseId: z.string(),
        expectedRevision: z.number().int().min(0),
        reason: z.string().min(1),
        category: z.enum(['flaky', 'locator', 'data', 'environment', 'unknown']).optional(),
        note: z.string().optional(),
        actor: z.string().optional(),
        evidenceBatchIds: z.array(z.string()).max(50).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ automationCaseId, ...body }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/stability/cases/${encodeURIComponent(automationCaseId)}/isolate`,
          { method: 'POST', body },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_case_release',
    {
      title: '解除自动化用例隔离',
      description: '记录解除原因并恢复普通运行资格；必须携带最新 expectedRevision。',
      inputSchema: {
        automationCaseId: z.string(),
        expectedRevision: z.number().int().min(0),
        reason: z.string().min(1),
        actor: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ automationCaseId, ...body }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/stability/cases/${encodeURIComponent(automationCaseId)}/release`,
          { method: 'POST', body },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_review_create',
    {
      title: '创建自动化复核任务',
      description:
        '为有失败历史的自动化用例创建复核任务，固化原始失败证据，并设置 1–5 次受控重跑上限；不会自动判为通过。',
      inputSchema: {
        automationCaseId: z.string(),
        expectedRevision: z.number().int().min(0),
        reason: z.string().min(1),
        note: z.string().optional(),
        maxReruns: z.number().int().min(1).max(5).optional(),
        actor: z.string().optional(),
        idempotencyKey: z.string().min(1).max(120).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_AUTOMATION_API}/stability/reviews`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_review_list',
    {
      title: '分页列出自动化复核任务',
      description: '读取复核任务状态、原始失败证据、已用 / 剩余重跑次数和人工结论。',
      inputSchema: {
        automationCaseId: z.string().optional(),
        status: z.enum(['open', 'rerun_pending', 'needs_manual_review', 'closed']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ automationCaseId, status, limit, offset }) => {
      const query = new URLSearchParams();
      if (automationCaseId) query.set('automationCaseId', automationCaseId);
      if (status) query.set('status', status);
      if (limit !== undefined) query.set('limit', String(limit));
      if (offset !== undefined) query.set('offset', String(offset));
      return toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/stability/reviews${query.size ? `?${query}` : ''}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_case_automation_review_get',
    {
      title: '读取自动化复核任务',
      description:
        '读取复核批次结果、耗时与限制；重跑通过只表示需要人工复核，不会把原失败改成通过。',
      inputSchema: { reviewId: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ reviewId }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/stability/reviews/${encodeURIComponent(reviewId)}`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_review_rerun',
    {
      title: '触发受控复核重跑',
      description:
        '为复核任务创建证据专用子批次，受剩余次数、单次幂等键和最新 expectedRevision 限制；不更新原关联、表格或来源用例。',
      inputSchema: {
        reviewId: z.string(),
        expectedRevision: z.number().int().min(0),
        idempotencyKey: z.string().min(1).max(120).optional(),
        actor: z.string().optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async ({ reviewId, ...body }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/stability/reviews/${encodeURIComponent(reviewId)}/rerun`,
          { method: 'POST', body },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_review_decide',
    {
      title: '提交自动化复核结论',
      description:
        '人工结论只能标记 flaky / defect / environment / inconclusive 并关闭复核任务，不修改原始运行或业务用例结果。',
      inputSchema: {
        reviewId: z.string(),
        expectedRevision: z.number().int().min(0),
        decision: z.enum(['flaky', 'defect', 'environment', 'inconclusive']),
        note: z.string().min(1),
        actor: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ reviewId, ...body }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/stability/reviews/${encodeURIComponent(reviewId)}/decision`,
          { method: 'POST', body },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_governance_suggestions',
    {
      title: '查询频繁自愈治理建议',
      description:
        '汇总同一自动化用例步骤的频繁自愈证据，给出稳定 data-testid 与无障碍 role / 可访问名称建议；不修改脚本。',
      inputSchema: {
        automationCaseId: z.string().optional(),
        query: z.string().optional(),
        threshold: z.number().int().min(2).max(100).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ automationCaseId, query, threshold, limit, offset }) => {
      const search = new URLSearchParams();
      if (automationCaseId) search.set('automationCaseId', automationCaseId);
      if (query) search.set('query', query);
      if (threshold !== undefined) search.set('threshold', String(threshold));
      if (limit !== undefined) search.set('limit', String(limit));
      if (offset !== undefined) search.set('offset', String(offset));
      return toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/stability/suggestions${
            search.size ? `?${search.toString()}` : ''
          }`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_case_automation_reexplore_create',
    {
      title: '从失败或隔离证据重新探索',
      description:
        '创建或复用绑定 automationCaseId 的生成会话，固化失败、Flaky、隔离和自愈证据及建议聚焦步骤；不自动改脚本，返回 uiSessionId 供现有探索工具继续。',
      inputSchema: {
        automationCaseId: z.string(),
        expectedRevision: z.number().int().min(0),
        reason: z.string().optional(),
        actor: z.string().optional(),
        focusStepIds: z.array(z.string()).max(20).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_AUTOMATION_API}/stability/reexplores`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_reexplore_list',
    {
      title: '分页列出重新探索请求',
      description: '读取重新探索请求、失败 / 隔离证据、聚焦步骤和绑定生成会话状态。',
      inputSchema: {
        automationCaseId: z.string().optional(),
        status: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ automationCaseId, status, limit, offset }) => {
      const search = new URLSearchParams();
      if (automationCaseId) search.set('automationCaseId', automationCaseId);
      if (status) search.set('status', status);
      if (limit !== undefined) search.set('limit', String(limit));
      if (offset !== undefined) search.set('offset', String(offset));
      return toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/stability/reexplores${
            search.size ? `?${search.toString()}` : ''
          }`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_case_automation_reexplore_get',
    {
      title: '读取重新探索请求',
      description: '读取请求证据、聚焦步骤和当前生成会话 / 脚本状态，继续探索前先核对。',
      inputSchema: { requestId: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ requestId }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/stability/reexplores/${encodeURIComponent(requestId)}`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_repair_preview',
    {
      title: '预览脚本修复候选',
      description:
        '根据最近一次自愈事件把已验证备选写成首选，返回真实文件前后哈希和可审阅 diff；只保存候选，不改项目脚本。',
      inputSchema: {
        automationCaseId: z.string(),
        expectedRevision: z.number().int().min(0),
        reason: z.string().optional(),
        stepId: z.string().optional(),
        batchId: z.string().optional(),
        runId: z.string().optional(),
        actor: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_AUTOMATION_API}/stability/repairs/preview`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_repair_list',
    {
      title: '分页列出脚本修复候选',
      description: '读取修复候选状态、来源运行、变更步骤和目标文件摘要。',
      inputSchema: {
        automationCaseId: z.string().optional(),
        status: z.enum(['draft', 'applied', 'rejected']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ automationCaseId, status, limit, offset }) => {
      const search = new URLSearchParams();
      if (automationCaseId) search.set('automationCaseId', automationCaseId);
      if (status) search.set('status', status);
      if (limit !== undefined) search.set('limit', String(limit));
      if (offset !== undefined) search.set('offset', String(offset));
      return toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/stability/repairs${search.size ? `?${search.toString()}` : ''}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_case_automation_repair_get',
    {
      title: '读取脚本修复候选 diff',
      description: '读取完整修复候选、逐文件 hash、行级 diff 与来源自愈证据，用于人工审阅。',
      inputSchema: { repairId: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ repairId }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/stability/repairs/${encodeURIComponent(repairId)}`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_repair_apply',
    {
      title: '应用已确认脚本修复候选',
      description:
        '仅在用户明确确认后应用候选；服务端复核最新 revision、文件哈希和生成会话哈希，任一变化拒绝整批写入，不自动解除隔离或运行测试。',
      inputSchema: {
        repairId: z.string(),
        expectedRevision: z.number().int().min(0),
        confirm: z.literal(true),
        actor: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ repairId, ...body }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/stability/repairs/${encodeURIComponent(repairId)}/apply`,
          { method: 'POST', body },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_repair_reject',
    {
      title: '拒绝脚本修复候选',
      description: '记录拒绝原因并关闭候选，不修改项目脚本或生成会话。',
      inputSchema: {
        repairId: z.string(),
        expectedRevision: z.number().int().min(0),
        reason: z.string().min(1),
        actor: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ repairId, ...body }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/stability/repairs/${encodeURIComponent(repairId)}/reject`,
          { method: 'POST', body },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_trigger_list',
    {
      title: '分页列出自动化触发器',
      description: '读取手动、API、CI 和定时触发器的配置、并发策略、下次运行时间与令牌摘要。',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
        kind: z.enum(['manual', 'api', 'ci', 'schedule']).optional(),
        enabled: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ limit, offset, kind, enabled }) => {
      const query = new URLSearchParams();
      if (limit !== undefined) query.set('limit', String(limit));
      if (offset !== undefined) query.set('offset', String(offset));
      if (kind) query.set('kind', kind);
      if (enabled !== undefined) query.set('enabled', String(enabled));
      return toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/triggers${query.size ? `?${query}` : ''}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_case_automation_trigger_save',
    {
      title: '创建或修改自动化触发器',
      description:
        '保存手动、API、CI 或固定间隔定时触发器。更新必须携带 expectedRevision；MCP 不返回明文 API 令牌，令牌只在本地 HTTP 创建或轮换响应中返回一次。',
      inputSchema: {
        id: z.string().optional(),
        expectedRevision: z.number().int().nonnegative().optional(),
        name: z.string().min(1).max(200),
        kind: z.enum(['manual', 'api', 'ci', 'schedule']),
        enabled: z.boolean().optional(),
        automationCaseIds: z.array(z.string()).min(1).max(500),
        env: z.string().max(80).optional(),
        shardPolicy: z
          .object({
            dimensions: z
              .array(z.enum(['project', 'role', 'environment', 'version']))
              .max(4)
              .optional(),
            maxShardSize: z.number().int().min(1).max(100).optional(),
          })
          .optional(),
        concurrencyPolicy: z.enum(['queue', 'skip', 'replace']).optional(),
        schedule: z
          .object({
            everyMinutes: z.number().int().min(1).max(10_080),
            startAt: z.string().optional(),
          })
          .optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_AUTOMATION_API}/triggers?includeToken=0`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_trigger_delete',
    {
      title: '删除自动化触发器',
      description: '按 expectedRevision 删除触发器；已创建的历史批次和调用回执继续保留。',
      inputSchema: {
        triggerId: z.string(),
        expectedRevision: z.number().int().nonnegative(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ triggerId, expectedRevision }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/triggers/${encodeURIComponent(triggerId)}`,
          {
            method: 'DELETE',
            body: { expectedRevision },
          },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_trigger_run',
    {
      title: '手动执行自动化触发器',
      description:
        '在本地立即执行一个已启用触发器，沿用其用例范围、分片和 queue / skip / replace 策略。',
      inputSchema: {
        triggerId: z.string(),
        idempotencyKey: z.string().min(1).max(120).optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async ({ triggerId, idempotencyKey }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/triggers/${encodeURIComponent(triggerId)}/run`,
          { method: 'POST', body: { idempotencyKey } },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_automation_trigger_runs',
    {
      title: '读取自动化触发调用回执',
      description:
        '分页读取 accepted / skipped / rejected 调用回执、幂等键和对应批次，不返回触发令牌。',
      inputSchema: {
        triggerId: z.string().optional(),
        status: z.enum(['accepted', 'skipped', 'rejected']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ triggerId, status, limit, offset }) => {
      const query = new URLSearchParams();
      if (triggerId) query.set('triggerId', triggerId);
      if (status) query.set('status', status);
      if (limit !== undefined) query.set('limit', String(limit));
      if (offset !== undefined) query.set('offset', String(offset));
      return toolResult(
        await apiRequest(
          apiBase,
          `${CASE_AUTOMATION_API}/trigger-runs${query.size ? `?${query}` : ''}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_uiauto_agent_session_get',
    {
      title: '读取 UI 自动化生成会话',
      description:
        '读取 Plan、IR、探索状态、建议脚本路径、草稿与项目变更；automationCaseId 会话可直接从应用结果中的 uiSessionId 打开。',
      inputSchema: { sessionId: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ sessionId }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${UI_AUTO_API}/agent/session?id=${encodeURIComponent(sessionId)}`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_open',
    {
      title: '打开 UI 自动化探索页面',
      description: '在会话绑定的项目中启动或复用只读受控浏览器并打开页面，返回当前可交互元素快照。',
      inputSchema: {
        sessionId: z.string(),
        url: z.string(),
        settle: z.number().int().min(0).max(10_000).optional(),
        view: z.enum(['full', 'reference']).optional(),
        stepId: z.string().optional(),
        networkRules: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/open`, {
          method: 'POST',
          body: args,
          timeoutMs: 60_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_network',
    {
      title: '读取 UI 自动化网络与模拟记录',
      description:
        '读取最近失败请求、导航拦截以及带规则 ID 的 mock/block 模拟记录；simulated=true 的响应不能被当成真实上游证据。',
      inputSchema: { sessionId: z.string() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protectedTool(async ({ sessionId }) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/network`, {
          method: 'POST',
          body: { sessionId },
          timeoutMs: 15_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_snapshot',
    {
      title: '读取 UI 自动化页面快照',
      description: '读取当前页面可交互元素引用、角色、文本和层级，供定位器绑定与步骤设计使用。',
      inputSchema: {
        sessionId: z.string(),
        depth: z.number().int().min(1).max(20).optional(),
        targetRef: z.string().optional(),
        frameRef: z.string().optional(),
        view: z.enum(['full', 'reference']).optional(),
        stepId: z.string().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/snapshot`, {
          method: 'POST',
          body: args,
          timeoutMs: 45_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_screenshot',
    {
      title: '截取 UI 自动化页面并交给视觉模型',
      description:
        '为当前页面生成截图证据并把 PNG 作为 MCP 图片内容返回，同时附带 runId、stepId、哈希和资源 ID；仅用于明确需要视觉判断的调用。',
      inputSchema: {
        sessionId: z.string(),
        label: z.string().min(1).max(60).optional(),
        fullPage: z.boolean().optional(),
        stepId: z.string().optional(),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    protectedTool(async (args) => {
      const shot = await apiRequest(apiBase, `${UI_AUTO_API}/agent/screenshot`, {
        method: 'POST',
        body: { ...args, allowModel: true },
        timeoutMs: 60_000,
      });
      const artifact = await apiRequest(apiBase, `${UI_AUTO_API}/agent/artifact`, {
        method: 'POST',
        body: { sessionId: args.sessionId, artifactId: shot.artifactId },
        timeoutMs: 30_000,
      });
      const { data, ...meta } = artifact;
      return {
        content: [
          { type: 'text', text: JSON.stringify(shot, null, 2) },
          {
            type: 'image',
            mimeType: String(meta.mimeType || 'image/png'),
            data,
          },
        ],
        structuredContent: shot,
      };
    }),
  );

  server.registerTool(
    'lantern_uiauto_visual_capture',
    {
      title: '捕获受控视觉观察',
      description:
        '对当前已打开的探索页面捕获确定性 PNG（字体稳定、禁用动画、隐藏光标、CSS 缩放），保存到独立视觉证据库；不修改基线，也不自动返回图片。',
      inputSchema: {
        sessionId: z.string(),
        key: z.string().min(1).max(160).optional(),
        label: z.string().min(1).max(60).optional(),
        fullPage: z.boolean().optional(),
        clip: z
          .object({
            x: z.number().min(0),
            y: z.number().min(0),
            width: z.number().positive(),
            height: z.number().positive(),
          })
          .optional(),
        stepId: z.string().optional(),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/visual/capture`, {
          method: 'POST',
          body: args,
          timeoutMs: 60_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_visual_anchor_capture',
    {
      title: '捕获语义元素的视觉锚点',
      description:
        '对已打开探索页面的临时 ref 元素保存视口内裁剪截图、已有语义定位器、强语义指纹和 16×16 视觉签名；仅支持主文档，不执行点击，不自动把图片送入模型。',
      inputSchema: {
        sessionId: z.string(),
        ref: z.string(),
        key: z.string().min(1).max(160).optional(),
        stepId: z.string().optional(),
        frameRef: z.string().optional(),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/visual/anchor/capture`, {
          method: 'POST',
          body: args,
          timeoutMs: 90_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_visual_anchor_resolve',
    {
      title: '用视觉锚点辅助解析语义定位器',
      description:
        '只在锚点捕获时的相同视口和限定区域内比较可见候选；视觉分数只筛选候选，结果仍要求 tag / role / testid 兼容、唯一且返回既有语义定位器，不允许坐标点击或坐标落盘。',
      inputSchema: {
        sessionId: z.string(),
        anchorId: z.string(),
        frameRef: z.string().optional(),
        scope: z.enum(['region', 'viewport']).optional(),
        threshold: z.number().min(0.7).max(1).optional(),
        margin: z.number().min(0).max(0.5).optional(),
        regionPadding: z.number().int().min(0).max(512).optional(),
        maxCandidates: z.number().int().min(1).max(80).optional(),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/visual/anchor/resolve`, {
          method: 'POST',
          body: args,
          timeoutMs: 150_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_visual_anchors',
    {
      title: '查询视觉锚点',
      description:
        '读取一个视觉锚点详情，或按会话 / key 分页列出锚点、语义定位器、视口、区域、图片哈希和最新 revision；不返回图片本体或签名网格。',
      inputSchema: {
        anchorId: z.string().optional(),
        sessionId: z.string().optional(),
        key: z.string().max(160).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ anchorId, sessionId, key, limit, offset }) => {
      if (anchorId) {
        return toolResult(
          await apiRequest(
            apiBase,
            `${UI_AUTO_API}/visual/anchors/${encodeURIComponent(anchorId)}`,
          ),
        );
      }
      const query = new URLSearchParams();
      if (sessionId) query.set('sessionId', sessionId);
      if (key) query.set('key', key);
      if (limit !== undefined) query.set('limit', String(limit));
      if (offset !== undefined) query.set('offset', String(offset));
      return toolResult(
        await apiRequest(
          apiBase,
          `${UI_AUTO_API}/visual/anchors${query.size ? `?${query.toString()}` : ''}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_uiauto_visual_anchor_prune',
    {
      title: '清理过期视觉锚点',
      description:
        '按保留天数删除过期视觉锚点及图片；必须显式确认 confirm=true，不影响视觉观察、基线、比较或项目脚本。',
      inputSchema: {
        retainDays: z.number().int().min(1).max(3650),
        confirm: z.literal(true),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/visual/anchors/prune`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_visual_object_capture',
    {
      title: '捕获视觉对象证据',
      description:
        '对已打开探索页面中 canvas / svg / img / video 或包含视觉子节点的 ref 保存裁剪图、类型推断、视口 / 区域、视觉签名及空白 / 内容指标；仅作证据，不返回点击动作或语义定位器。',
      inputSchema: {
        sessionId: z.string(),
        ref: z.string(),
        kindHint: z.enum(['canvas', 'chart', 'map', 'upload-preview', 'generic']).optional(),
        key: z.string().min(1).max(160).optional(),
        stepId: z.string().optional(),
        frameRef: z.string().optional(),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/visual/object/capture`, {
          method: 'POST',
          body: args,
          timeoutMs: 90_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_visual_object_compare',
    {
      title: '比较两次视觉对象捕获',
      description:
        '比较同一类型视觉对象的两次不可变捕获，返回 exact、尺寸变化、配色 / 结构 / 宽高比分数和 identical / changed / incomparable；不可比类型不会强行给出一致结论。',
      inputSchema: {
        baselineId: z.string(),
        candidateId: z.string(),
        threshold: z.number().min(0.7).max(1).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/visual/objects/compare`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_visual_objects',
    {
      title: '查询视觉对象证据',
      description:
        '读取一个视觉对象详情，或按会话 / key / 类型分页列出对象、推断来源、图片哈希、空白 / 内容指标和最新 revision；不返回图片本体。',
      inputSchema: {
        objectId: z.string().optional(),
        sessionId: z.string().optional(),
        key: z.string().max(160).optional(),
        kind: z.enum(['canvas', 'chart', 'map', 'upload-preview', 'generic']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ objectId, sessionId, key, kind, limit, offset }) => {
      if (objectId) {
        return toolResult(
          await apiRequest(
            apiBase,
            `${UI_AUTO_API}/visual/objects/${encodeURIComponent(objectId)}`,
          ),
        );
      }
      const query = new URLSearchParams();
      if (sessionId) query.set('sessionId', sessionId);
      if (key) query.set('key', key);
      if (kind) query.set('kind', kind);
      if (limit !== undefined) query.set('limit', String(limit));
      if (offset !== undefined) query.set('offset', String(offset));
      return toolResult(
        await apiRequest(
          apiBase,
          `${UI_AUTO_API}/visual/objects${query.size ? `?${query.toString()}` : ''}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_uiauto_visual_object_prune',
    {
      title: '清理过期视觉对象证据',
      description:
        '按保留天数删除过期视觉对象图片及记录；必须显式确认 confirm=true，不影响视觉观察、基线、锚点或比较。',
      inputSchema: {
        retainDays: z.number().int().min(1).max(3650),
        confirm: z.literal(true),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/visual/objects/prune`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_visual_baselines',
    {
      title: '列出视觉基线',
      description: '读取当前空间的视觉基线 key、observation、版本和最新 revision；不返回图片本体。',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () =>
      toolResult(await apiRequest(apiBase, `${UI_AUTO_API}/visual/baselines`)),
    ),
  );

  server.registerTool(
    'lantern_uiauto_visual_baseline_get',
    {
      title: '读取指定视觉基线',
      description: '按逻辑 key 读取当前基线 observation、版本、哈希和图片地址。',
      inputSchema: { key: z.string().min(1).max(160) },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ key }) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/visual/baselines/${encodeURIComponent(key)}`),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_visual_baseline_set',
    {
      title: '设置或替换视觉基线',
      description:
        '把明确选择的视觉观察设为基线。必须携带最新 expectedRevision；已有 key 的替换必须显式传 replaceExisting=true，不修改原观察文件。',
      inputSchema: {
        key: z.string().min(1).max(160),
        observationId: z.string(),
        expectedRevision: z.number().int().min(0),
        replaceExisting: z.boolean().optional(),
        actor: z.string().max(120).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/visual/baselines`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_visual_baseline_delete',
    {
      title: '删除视觉基线',
      description:
        '按 key 删除基线引用并携带最新 expectedRevision；历史观察和比较证据保留，不删除原始 PNG。',
      inputSchema: {
        key: z.string().min(1).max(160),
        expectedRevision: z.number().int().min(0),
        actor: z.string().max(120).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ key, ...body }) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/visual/baselines/${encodeURIComponent(key)}`, {
          method: 'DELETE',
          body,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_visual_compare',
    {
      title: '比较当前截图与视觉基线',
      description:
        '用当前 sessionId 捕获新截图，或用 actualVisualId 指定已有观察，与 key 指向的基线比较。返回内容 / 布局 / 噪声分类、区域 bbox、指标和三张证据地址；图片需另行显式读取。',
      inputSchema: {
        key: z.string().min(1).max(160),
        sessionId: z.string().optional(),
        actualVisualId: z.string().optional(),
        label: z.string().min(1).max(60).optional(),
        fullPage: z.boolean().optional(),
        clip: z
          .object({
            x: z.number().min(0),
            y: z.number().min(0),
            width: z.number().positive(),
            height: z.number().positive(),
          })
          .optional(),
        stepId: z.string().optional(),
        ignoreRegions: z
          .array(
            z.object({
              x: z.number().int().min(0),
              y: z.number().int().min(0),
              width: z.number().int().positive(),
              height: z.number().int().positive(),
              label: z.string().max(120).optional(),
            }),
          )
          .max(32)
          .optional(),
        pixelThreshold: z.number().int().min(1).max(255).optional(),
        minorThreshold: z.number().int().min(0).max(254).optional(),
        edgeThreshold: z.number().int().min(1).max(255).optional(),
        layoutEdgeSimilarity: z.number().min(0).max(1).optional(),
        layoutMinArea: z.number().int().min(16).max(100_000_000).optional(),
        minRegionPixels: z.number().int().min(1).max(10_000).optional(),
        maxNoisePixels: z.number().int().min(0).max(10_000).optional(),
        maxRegions: z.number().int().min(1).max(200).optional(),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    protectedTool(async (args) => {
      if (!args.sessionId && !args.actualVisualId) {
        throw new BridgeError('视觉比较需要 sessionId 或 actualVisualId', 400);
      }
      return toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/visual/compare`, {
          method: 'POST',
          body: args,
          timeoutMs: 90_000,
        }),
      );
    }),
  );

  server.registerTool(
    'lantern_uiauto_visual_comparisons',
    {
      title: '查询视觉比较结果',
      description: '读取一次视觉比较详情，或按 key / 状态 / 分类分页查询历史比较；不内嵌图片。',
      inputSchema: {
        comparisonId: z.string().optional(),
        key: z.string().max(160).optional(),
        status: z.enum(['passed', 'different']).optional(),
        classification: z.enum(['identical', 'noise', 'content', 'layout', 'mixed']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ comparisonId, key, status, classification, limit, offset }) => {
      if (comparisonId) {
        return toolResult(
          await apiRequest(
            apiBase,
            `${UI_AUTO_API}/visual/comparisons/${encodeURIComponent(comparisonId)}`,
          ),
        );
      }
      const query = new URLSearchParams();
      if (key) query.set('key', key);
      if (status) query.set('status', status);
      if (classification) query.set('classification', classification);
      if (limit !== undefined) query.set('limit', String(limit));
      if (offset !== undefined) query.set('offset', String(offset));
      return toolResult(
        await apiRequest(
          apiBase,
          `${UI_AUTO_API}/visual/comparisons${query.size ? `?${query.toString()}` : ''}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_uiauto_visual_image',
    {
      title: '按需读取视觉证据图片',
      description:
        '显式读取某次比较的 baseline / actual / diff、指定 observationId、视觉锚点或视觉对象图片。服务端复核哈希并限制模型读取为 8MB；读图不会修改基线或执行动作。',
      inputSchema: {
        comparisonId: z.string().optional(),
        observationId: z.string().optional(),
        anchorId: z.string().optional(),
        objectId: z.string().optional(),
        kind: z.enum(['baseline', 'actual', 'diff', 'anchor', 'object']).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protectedTool(async (args) => {
      if (!args.comparisonId && !args.observationId && !args.anchorId && !args.objectId) {
        throw new BridgeError(
          '读取视觉图片需要 comparisonId、observationId、anchorId 或 objectId',
          400,
        );
      }
      if (
        [args.comparisonId, args.observationId, args.anchorId, args.objectId].filter(Boolean)
          .length > 1
      ) {
        throw new BridgeError(
          'comparisonId、observationId、anchorId 与 objectId 只能提供一个',
          400,
        );
      }
      if (args.comparisonId && !['baseline', 'actual', 'diff'].includes(String(args.kind))) {
        throw new BridgeError('按 comparisonId 读图时必须指定 kind', 400);
      }
      if (args.anchorId && args.kind && args.kind !== 'anchor') {
        throw new BridgeError('读取视觉锚点图片时 kind 只能是 anchor', 400);
      }
      if (!args.anchorId && args.kind === 'anchor') {
        throw new BridgeError('kind=anchor 时必须提供 anchorId', 400);
      }
      if (args.objectId && args.kind && args.kind !== 'object') {
        throw new BridgeError('读取视觉对象图片时 kind 只能是 object', 400);
      }
      if (!args.objectId && args.kind === 'object') {
        throw new BridgeError('kind=object 时必须提供 objectId', 400);
      }
      const image = await apiRequest(apiBase, `${UI_AUTO_API}/visual/image`, {
        method: 'POST',
        body: {
          ...args,
          kind: args.anchorId ? 'anchor' : args.objectId ? 'object' : args.kind,
          forModel: true,
        },
        timeoutMs: 30_000,
      });
      const { data, ...meta } = image;
      return {
        content: [
          { type: 'text', text: JSON.stringify(meta, null, 2) },
          {
            type: 'image',
            mimeType: String(meta.mediaType || 'image/png'),
            data,
          },
        ],
        structuredContent: meta,
      };
    }),
  );

  server.registerTool(
    'lantern_uiauto_visual_prune',
    {
      title: '清理过期视觉证据',
      description:
        '按保留天数删除过期比较及其不再被基线或保留比较引用的观察；基线图片永不自动删除。必须显式 confirm=true。',
      inputSchema: {
        retainDays: z.number().int().min(1).max(3650),
        confirm: z.literal(true),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/visual/prune`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_accessibility_scan',
    {
      title: '扫描页面无障碍与键盘焦点',
      description:
        '对已打开的探索页面执行 axe-core WCAG 2.0/2.1/2.2 与对比度扫描，并可只按 Tab 审计键盘可达性、焦点顺序、焦点丢失、可能陷阱和焦点指示；不会触发 Enter / Space 或修改业务数据。',
      inputSchema: {
        sessionId: z.string(),
        stepId: z.string().optional(),
        tags: z
          .array(z.enum(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']))
          .min(1)
          .max(5)
          .optional(),
        includeBestPractices: z.boolean().optional(),
        keyboard: z.boolean().optional(),
        failOnImpact: z.enum(['minor', 'moderate', 'serious', 'critical']).optional(),
        maxTabs: z.number().int().min(1).max(200).optional(),
        maxViolations: z.number().int().min(1).max(500).optional(),
        maxNodesPerViolation: z.number().int().min(1).max(100).optional(),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/accessibility/scan`, {
          method: 'POST',
          body: args,
          timeoutMs: 120_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_accessibility_audits',
    {
      title: '查询无障碍与键盘审计记录',
      description:
        '读取一次无障碍审计详情，或按状态和会话分页查看历史；结果包含规则违规、对比度、键盘顺序与未扫描 frame 边界。',
      inputSchema: {
        auditId: z.string().optional(),
        status: z.enum(['passed', 'issues']).optional(),
        sessionId: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ auditId, status, sessionId, limit, offset }) => {
      if (auditId) {
        return toolResult(
          await apiRequest(
            apiBase,
            `${UI_AUTO_API}/accessibility/audits/${encodeURIComponent(auditId)}`,
          ),
        );
      }
      const query = new URLSearchParams();
      if (status) query.set('status', status);
      if (sessionId) query.set('sessionId', sessionId);
      if (limit !== undefined) query.set('limit', String(limit));
      if (offset !== undefined) query.set('offset', String(offset));
      return toolResult(
        await apiRequest(
          apiBase,
          `${UI_AUTO_API}/accessibility/audits${query.size ? `?${query.toString()}` : ''}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_uiauto_accessibility_prune',
    {
      title: '清理过期无障碍审计',
      description:
        '按保留天数删除已过期无障碍审计记录；必须显式 confirm=true，不修改原页面或项目脚本。',
      inputSchema: {
        retainDays: z.number().int().min(1).max(3650),
        confirm: z.literal(true),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/accessibility/prune`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_platforms',
    {
      title: '查询跨平台 UI 自动化适配能力',
      description:
        '返回 browser / mobile-web / native-app / mini-program 的版本化适配器 Manifest、真实 available 状态、依赖、能力和限制。Appium 与小程序适配器只有探测到本机运行时并通过显式配置后才标记 available。',
      inputSchema: {
        family: z.enum(['browser', 'mobile-web', 'native-app', 'mini-program']).optional(),
        adapterId: z.string().max(80).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ family, adapterId }) => {
      const query = new URLSearchParams();
      if (family) query.set('family', family);
      if (adapterId) query.set('adapterId', adapterId);
      return toolResult(
        await apiRequest(
          apiBase,
          `${UI_AUTO_API}/platforms${query.size ? `?${query.toString()}` : ''}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_probe',
    {
      title: '探测 Appium 或小程序运行时',
      description:
        '探测回环地址上的 Appium Server，或检查 miniprogram-automator、开发者工具 CLI、项目和回环自动化端口配置。不创建会话、不启动业务动作；外部依赖缺失时返回 unavailable。',
      inputSchema: {
        implementation: z.enum(['appium', 'miniprogram-automator']),
        serverUrl: z.string().max(2000).optional(),
        wsEndpoint: z.string().max(2000).optional(),
        projectPath: z.string().max(2000).optional(),
        cliPath: z.string().max(2000).optional(),
        port: z.number().int().min(1).max(65_535).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) => {
      const data = await apiRequest(apiBase, `${UI_AUTO_API}/platforms/probe`, {
        method: 'POST',
        body: { ...args, adapterId: args.implementation },
        timeoutMs: 15_000,
      });
      return toolResult({ ok: true, adapter: data.adapter, probe: data.probe });
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_session_open',
    {
      title: '打开受控原生 App 或小程序会话',
      description:
        '创建 Appium W3C WebDriver 会话或连接微信开发者工具。只允许回环地址；启动开发者工具项目需要显式 trustProject=true；allowedActions 决定允许执行的平台动作，会话只在内存中保留 30 分钟。',
      inputSchema: {
        implementation: z.enum(['appium', 'miniprogram-automator']),
        serverUrl: z.string().max(2000).optional(),
        capabilities: z.record(z.string(), z.unknown()).optional(),
        allowedActions: z.array(z.string().max(40)).max(20).optional(),
        wsEndpoint: z.string().max(2000).optional(),
        projectPath: z.string().max(2000).optional(),
        cliPath: z.string().max(2000).optional(),
        port: z.number().int().min(1).max(65_535).optional(),
        trustProject: z.boolean().optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async (args) => {
      const data = await apiRequest(apiBase, `${UI_AUTO_API}/platforms/sessions`, {
        method: 'POST',
        body: args,
        timeoutMs: 60_000,
      });
      return toolResult({ ok: true, session: data.session });
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_session_snapshot',
    {
      title: '读取原生 UI 层级或小程序组件树',
      description:
        '从当前受控平台会话读取 Appium ui-hierarchy 或小程序 component-tree，并保留平台证据种类；不会改写成 DOM 快照。',
      inputSchema: { sessionId: z.string().min(1).max(120) },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ sessionId }) => {
      const data = await apiRequest(
        apiBase,
        `${UI_AUTO_API}/platforms/sessions/${encodeURIComponent(sessionId)}/snapshot`,
        { timeoutMs: 30_000 },
      );
      return toolResult({ ok: true, snapshot: data.snapshot });
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_session_action',
    {
      title: '执行受控原生 App 或小程序动作',
      description:
        '在已授权的平台会话中执行 tap、input、clear、scroll、back、导航或设备动作；未列入 allowedActions 的动作会被阻断。输入文本不写日志，凭据应由调用方从本机秘密环境解析后短时传入。',
      inputSchema: {
        sessionId: z.string().min(1).max(120),
        action: z.string().min(1).max(40),
        locator: z.record(z.string(), z.unknown()).optional(),
        selector: z.string().max(300).optional(),
        text: z.string().max(10_000).optional(),
        url: z.string().max(500).optional(),
        top: z.number().min(0).max(1_000_000).optional(),
        durationMs: z.number().min(0).max(5000).optional(),
        startX: z.number().min(0).max(10_000).optional(),
        startY: z.number().min(0).max(10_000).optional(),
        endX: z.number().min(0).max(10_000).optional(),
        endY: z.number().min(0).max(10_000).optional(),
        appId: z.string().max(300).optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async ({ sessionId, ...body }) => {
      const data = await apiRequest(
        apiBase,
        `${UI_AUTO_API}/platforms/sessions/${encodeURIComponent(sessionId)}/action`,
        { method: 'POST', body, timeoutMs: 30_000 },
      );
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_session_screenshot',
    {
      title: '采集原生 App 或小程序截图证据',
      description: '从受控平台会话采集 PNG 截图并返回字节数、SHA-256 与受限 base64。',
      inputSchema: { sessionId: z.string().min(1).max(120) },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ sessionId }) => {
      const data = await apiRequest(
        apiBase,
        `${UI_AUTO_API}/platforms/sessions/${encodeURIComponent(sessionId)}/screenshot`,
        { timeoutMs: 30_000 },
      );
      return toolResult({ ok: true, screenshot: data.screenshot });
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_session_close',
    {
      title: '关闭受控平台会话',
      description:
        '关闭 Appium 或微信开发者工具会话并返回清理结果；清理失败会明确返回 failed，不能伪装成已完成清理。',
      inputSchema: { sessionId: z.string().min(1).max(120) },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ sessionId }) => {
      const data = await apiRequest(
        apiBase,
        `${UI_AUTO_API}/platforms/sessions/${encodeURIComponent(sessionId)}/close`,
        { method: 'POST', body: {}, timeoutMs: 30_000 },
      );
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_script_preview',
    {
      title: '生成 Appium 或小程序受控脚本预览',
      description:
        '根据显式动作清单生成 Appium JavaScript/Python 或 miniprogram-automator JavaScript 脚本。只返回文本，不写项目、不执行；敏感输入改用环境变量引用。',
      inputSchema: {
        implementation: z.enum(['appium', 'miniprogram-automator']),
        language: z.enum(['javascript', 'python']).optional(),
        actions: z.array(z.record(z.string(), z.unknown())).min(1).max(100),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) => {
      const data = await apiRequest(apiBase, `${UI_AUTO_API}/platforms/scripts/preview`, {
        method: 'POST',
        body: args,
      });
      return toolResult({ ok: true, script: data.script, executed: false });
    }),
  );

  const platformRunShape = {
    target: z.record(z.string(), z.unknown()),
    plan: z.array(z.record(z.string(), z.unknown())).min(1).max(50),
    title: z.string().max(200).optional(),
    caseKey: z.string().max(160).optional(),
    projectId: z.string().max(240).optional(),
    environment: z.string().max(120).optional(),
    version: z.string().max(200).optional(),
    roleId: z.string().max(120).optional(),
  };

  server.registerTool(
    'lantern_uiauto_platform_run_preview',
    {
      title: '预览原生平台持久运行',
      description:
        '校验 Appium 或小程序的长期运行计划，返回脱敏目标、用例 ID 和互斥资源键；不会探测运行时或执行动作。最后一个动作后可使用 assert_text 的 expected 验证层级文本，无断言为待确认。明文输入文本必须改为 textRef 环境引用。',
      inputSchema: platformRunShape,
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) => {
      const data = await apiRequest(apiBase, `${UI_AUTO_API}/platform-runs/preview`, {
        method: 'POST',
        body: args,
      });
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_run_submit',
    {
      title: '提交原生平台持久运行',
      description:
        '把 Appium 或小程序动作计划提交为持久 queue_task Job；只有本地 Worker 领取后才会探测并打开运行时。每个步骤、平台证据和清理回执会持久化。',
      inputSchema: {
        ...platformRunShape,
        idempotencyKey: z.string().min(1).max(160).optional(),
        confirmCredentialUse: z.boolean().optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async (args) => {
      const data = await apiRequest(apiBase, `${UI_AUTO_API}/platform-runs`, {
        method: 'POST',
        body: args,
        timeoutMs: 30_000,
      });
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_run_list',
    {
      title: '列出原生平台持久运行',
      description: '分页读取 Appium / 小程序运行状态、步骤、证据引用、失败分类和清理结果。',
      inputSchema: {
        status: z.string().max(40).optional(),
        projectId: z.string().max(240).optional(),
        environment: z.string().max(120).optional(),
        caseKey: z.string().max(160).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(args)) {
        if (value !== undefined && value !== '') query.set(key, String(value));
      }
      const suffix = query.size ? `?${query}` : '';
      const data = await apiRequest(apiBase, `${UI_AUTO_API}/platform-runs${suffix}`);
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_run_get',
    {
      title: '读取原生平台持久运行',
      description: '按运行 ID 读取步骤、平台证据引用、清理结果及对应统一 Job ID。',
      inputSchema: { runId: z.string().min(1).max(120) },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ runId }) => {
      const data = await apiRequest(
        apiBase,
        `${UI_AUTO_API}/platform-runs/${encodeURIComponent(runId)}`,
      );
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_run_cancel',
    {
      title: '取消原生平台持久运行',
      description:
        '请求取消排队或运行中的 Appium / 小程序任务；执行器会尝试关闭外部会话并记录清理结果。',
      inputSchema: { runId: z.string().min(1).max(120) },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async ({ runId }) => {
      const data = await apiRequest(
        apiBase,
        `${UI_AUTO_API}/platform-runs/${encodeURIComponent(runId)}/cancel`,
        { method: 'POST', body: {} },
      );
      return toolResult({ ok: true, ...data });
    }),
  );

  const platformBatchShape = {
    target: z.record(z.string(), z.unknown()),
    cases: z.array(z.record(z.string(), z.unknown())).min(1).max(50),
    title: z.string().max(200).optional(),
    projectId: z.string().max(240).optional(),
    environment: z.string().max(120).optional(),
    version: z.string().max(200).optional(),
    roleId: z.string().max(120).optional(),
  };

  server.registerTool(
    'lantern_uiauto_platform_batch_preview',
    {
      title: '预览原生平台批次',
      description:
        '把多个 Appium / 小程序用例计划展开为预览；目标资源相同会通过互斥键串行执行，不访问真实设备。',
      inputSchema: platformBatchShape,
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) => {
      const data = await apiRequest(apiBase, `${UI_AUTO_API}/platform-batches/preview`, {
        method: 'POST',
        body: args,
      });
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_batch_submit',
    {
      title: '提交原生平台批次',
      description:
        '为一个或多个 Appium / 小程序用例创建持久运行和父批次；每项运行都有独立统一 Job ID、证据与清理记录。',
      inputSchema: {
        ...platformBatchShape,
        idempotencyKey: z.string().min(1).max(160).optional(),
        confirmCredentialUse: z.boolean().optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async (args) => {
      const data = await apiRequest(apiBase, `${UI_AUTO_API}/platform-batches`, {
        method: 'POST',
        body: args,
        timeoutMs: 30_000,
      });
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_batch_list',
    {
      title: '列出原生平台批次',
      description: '分页读取平台批次、逐用例运行状态和汇总。',
      inputSchema: {
        status: z.string().max(40).optional(),
        projectId: z.string().max(240).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(args)) {
        if (value !== undefined && value !== '') query.set(key, String(value));
      }
      const suffix = query.size ? `?${query}` : '';
      const data = await apiRequest(apiBase, `${UI_AUTO_API}/platform-batches${suffix}`);
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_batch_get',
    {
      title: '读取原生平台批次',
      description: '读取批次汇总、每个用例的运行与统一 Job ID、证据数量及失败分类。',
      inputSchema: { batchId: z.string().min(1).max(120) },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ batchId }) => {
      const data = await apiRequest(
        apiBase,
        `${UI_AUTO_API}/platform-batches/${encodeURIComponent(batchId)}`,
      );
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_uiauto_platform_batch_cancel',
    {
      title: '取消原生平台批次',
      description: '请求取消批次内仍活动的平台运行，并保留已生成的证据和清理结果。',
      inputSchema: { batchId: z.string().min(1).max(120) },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async ({ batchId }) => {
      const data = await apiRequest(
        apiBase,
        `${UI_AUTO_API}/platform-batches/${encodeURIComponent(batchId)}/cancel`,
        { method: 'POST', body: {} },
      );
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_uiauto_matrix_profiles',
    {
      title: '查看浏览器与响应式设备矩阵预设',
      description:
        '返回 Playwright 支持的浏览器、桌面三浏览器 / 响应式视口 / 典型设备预设及目标数量与超时限制。',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () =>
      toolResult(await apiRequest(apiBase, `${UI_AUTO_API}/matrix/profiles`)),
    ),
  );

  server.registerTool(
    'lantern_uiauto_matrix_run',
    {
      title: '启动跨浏览器与设备矩阵运行',
      description:
        '按预设或显式 targets 在同一 Playwright 测试文件上串行运行多个浏览器 / 视口 / 设备目标；每个目标独立保存结果与日志，缺失浏览器返回阻断而不自动下载。',
      inputSchema: {
        projectId: z.string(),
        file: z.string().max(1024).optional(),
        grep: z.string().max(500).optional(),
        profileIds: z.array(z.string()).min(1).max(3).optional(),
        targets: z.array(matrixTargetInput).min(1).max(24).optional(),
        timeoutMs: z.number().int().min(10_000).max(600_000).optional(),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/matrix/runs`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_matrix_runs',
    {
      title: '列出浏览器矩阵运行',
      description:
        '按项目与状态分页查看矩阵运行摘要；完整逐目标测试结果使用 lantern_uiauto_matrix_get 读取。',
      inputSchema: {
        projectId: z.string().optional(),
        status: z
          .enum(['running', 'passed', 'failed', 'partial', 'blocked', 'stopped', 'interrupted'])
          .optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ projectId, status, limit, offset }) => {
      const query = new URLSearchParams();
      if (projectId) query.set('projectId', projectId);
      if (status) query.set('status', status);
      if (limit !== undefined) query.set('limit', String(limit));
      if (offset !== undefined) query.set('offset', String(offset));
      return toolResult(
        await apiRequest(
          apiBase,
          `${UI_AUTO_API}/matrix/runs${query.size ? `?${query.toString()}` : ''}`,
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_uiauto_matrix_get',
    {
      title: '读取浏览器矩阵运行详情',
      description:
        '读取一次矩阵运行的目标结果、测试级状态、浏览器专属失败分析、阻断诊断与产物相对路径。',
      inputSchema: { runId: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ runId }) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/matrix/runs/${encodeURIComponent(runId)}`),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_matrix_stop',
    {
      title: '停止浏览器矩阵运行',
      description: '请求停止正在运行的矩阵任务并终止当前目标进程；已完成目标的结果会保留。',
      inputSchema: { runId: z.string() },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ runId }) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/matrix/runs/${encodeURIComponent(runId)}/stop`, {
          method: 'POST',
          body: {},
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_matrix_compare',
    {
      title: '比较两次浏览器矩阵运行',
      description:
        '比较 baseline 与 candidate 的矩阵目标变化，并列出浏览器专属失败中的回归、恢复、新增失败与持续失败。',
      inputSchema: {
        baseline: z.string(),
        candidate: z.string(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ baseline, candidate }) => {
      const query = new URLSearchParams({ baseline, candidate });
      return toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/matrix/compare?${query.toString()}`),
      );
    }),
  );

  server.registerTool(
    'lantern_uiauto_matrix_prune',
    {
      title: '清理过期浏览器矩阵记录',
      description:
        '按保留天数删除已完成且超过期限的矩阵运行目录；必须显式确认 confirm=true，活动运行、未过期记录和损坏记录不会删除。',
      inputSchema: {
        retainDays: z.number().int().min(1).max(3650),
        confirm: z.literal(true),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/matrix/prune`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_observations',
    {
      title: '列出 UI 页面观测',
      description: '列出已落盘的页面快照摘要，可按探索运行 ID 或计划步骤筛选，不返回快照正文。',
      inputSchema: {
        sessionId: z.string(),
        limit: z.number().int().min(1).max(100).optional(),
        runId: z.string().optional(),
        stepId: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/observations`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_observation',
    {
      title: '读取指定 UI 页面观测',
      description:
        '按 observationId 读取历史快照，可按 ref 子树、语义深度、文本和行数筛选；不会操作浏览器或改变当前 ref。',
      inputSchema: {
        sessionId: z.string(),
        observationId: z.string(),
        focusRef: z.string().optional(),
        depth: z.number().int().min(0).max(20).optional(),
        query: z.string().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/observation`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_observation_diff',
    {
      title: '比较两次 UI 页面观测',
      description: '比较两次已保存快照，只返回新增、删除的语义页面内容；临时 ref 变化不计入差异。',
      inputSchema: {
        sessionId: z.string(),
        beforeObservationId: z.string(),
        afterObservationId: z.string(),
        maxChanges: z.number().int().min(1).max(500).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/observation-diff`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_observation_delete',
    {
      title: '删除指定 UI 页面观测',
      description:
        '只删除明确列出的 observationId，不提供清空全部；用于人工清理不再需要的历史证据。',
      inputSchema: {
        sessionId: z.string(),
        observationIds: z.array(z.string()).min(1).max(100),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/observation-delete`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_action',
    {
      title: '操作 UI 自动化探索页面',
      description:
        '点击、双击、右键、填写、多选、悬停、按键、勾选、拖拽、上传、下载、滚动、后退或刷新；上传只允许项目内文件，下载写入会话受控目录。',
      inputSchema: {
        sessionId: z.string(),
        action: z.enum([...INTERACTIVE_ACTION_NAMES]),
        ref: z.string().optional(),
        targetRef: z.string().optional(),
        frameRef: z.string().optional(),
        pageId: z.string().optional(),
        dialogPolicy: z.enum(['accept', 'dismiss']).optional(),
        dialogText: z.string().max(1000).optional(),
        text: z.string().optional(),
        value: z.string().optional(),
        values: z.array(z.string()).max(30).optional(),
        files: z.array(z.string()).max(20).optional(),
        key: z.string().optional(),
        timeout: z.number().int().min(1000).max(60_000).optional(),
        note: z.string().optional(),
        snapshot: z.boolean().optional(),
        settle: z.number().int().min(0).max(10_000).optional(),
        view: z.enum(['full', 'reference']).optional(),
        stepId: z.string().optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/action`, {
          method: 'POST',
          body: args,
          timeoutMs: 100_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_wait',
    {
      title: '等待 UI 自动化页面条件',
      description: '等待页面出现指定文本或固定时间；用于异步加载、提交结果和弹窗。',
      inputSchema: {
        sessionId: z.string(),
        text: z.string().optional(),
        ms: z.number().int().min(0).max(15_000).optional(),
        timeout: z.number().int().min(1000).max(60_000).optional(),
        frameRef: z.string().optional(),
        view: z.enum(['full', 'reference']).optional(),
        stepId: z.string().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/wait`, {
          method: 'POST',
          body: args,
          timeoutMs: 70_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_probe',
    {
      title: '探测 UI 元素定位器',
      description: '把页面引用解析为可写入脚本的定位器；提供 stepId 时同时回填当前 Plan 步骤。',
      inputSchema: {
        sessionId: z.string(),
        ref: z.string(),
        stepId: z.string().optional(),
        frameRef: z.string().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/probe`, {
          method: 'POST',
          body: args,
          timeoutMs: 45_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_save',
    {
      title: '保存 UI 自动化 Plan 与 IR',
      description:
        '保存生成会话的标题、计划、IR、说明和活动日志；mergePlan=true 时只合并不覆盖用户已有步骤。',
      inputSchema: {
        sessionId: z.string(),
        title: z.string().optional(),
        target: z.enum(['ts', 'python']).optional(),
        baseURL: z.string().optional(),
        source: z.string().optional(),
        plan: z.array(z.record(z.string(), z.unknown())).optional(),
        mergePlan: z.boolean().optional(),
        allowEmptyPlan: z.boolean().optional(),
        ir: z.record(z.string(), z.unknown()).nullable().optional(),
        activity: z.array(z.record(z.string(), z.unknown())).optional(),
        replaceActivity: z.boolean().optional(),
        narrative: z.string().optional(),
        status: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/save`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_emit',
    {
      title: '生成 UI 自动化脚本预览',
      description:
        '按会话 IR 或显式传入的 IR 渲染 spec、page object 和 fixture；只预览文件，不写项目。',
      inputSchema: {
        sessionId: z.string(),
        ir: z.record(z.string(), z.unknown()).optional(),
        target: z.enum(['ts', 'python']).optional(),
        tag: z.string().optional(),
        hasBaseURL: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ sessionId, ir, target, tag, hasBaseURL }) => {
      const detail = await apiRequest(
        apiBase,
        `${UI_AUTO_API}/agent/session?id=${encodeURIComponent(sessionId)}`,
      );
      const effectiveIr = ir || detail.session?.ir;
      if (!effectiveIr) throw new BridgeError('会话还没有 IR；先探索并保存步骤', 409);
      return toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/emit`, {
          method: 'POST',
          body: {
            sessionId,
            projectId: detail.session?.projectId,
            ir: effectiveIr,
            target: target || detail.session?.target,
            tag,
            hasBaseURL: hasBaseURL ?? Boolean(detail.session?.baseURL),
          },
          timeoutMs: 60_000,
        }),
      );
    }),
  );

  server.registerTool(
    'lantern_uiauto_agent_verify',
    {
      title: '试跑 UI 自动化草稿',
      description:
        '把会话 IR 或显式文件写入隔离草稿并运行验证；失败保留 trace、日志和现场，不写正式项目。',
      inputSchema: {
        sessionId: z.string(),
        ir: z.record(z.string(), z.unknown()).optional(),
        files: z
          .array(
            z.object({
              path: z.string(),
              content: z.string(),
              role: z.string().optional(),
            }),
          )
          .optional(),
        timeoutMs: z.number().int().min(10_000).max(180_000).optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/verify`, {
          method: 'POST',
          body: args,
          timeoutMs: Math.max(30_000, Number(args.timeoutMs) || 180_000) + 10_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_write',
    {
      title: '写入 UI 自动化测试项目',
      description:
        '把当前会话脚本合并进项目目标 iteration 文件；同 automationCaseId 只替换自己的测试块，保留其他用例。',
      inputSchema: {
        sessionId: z.string(),
        files: z
          .array(
            z.object({
              path: z.string(),
              content: z.string(),
              role: z.string().optional(),
              force: z.boolean().optional(),
            }),
          )
          .optional(),
        force: z.boolean().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/write`, {
          method: 'POST',
          body: args,
          timeoutMs: 60_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_uiauto_agent_close',
    {
      title: '结束 UI 自动化探索',
      description: '关闭受控浏览器并保存本轮控制台、网络和草稿摘要；会话与 Plan 保留。',
      inputSchema: { sessionId: z.string() },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ sessionId }) =>
      toolResult(
        await apiRequest(apiBase, `${UI_AUTO_API}/agent/close`, {
          method: 'POST',
          body: { sessionId },
          timeoutMs: 30_000,
        }),
      ),
    ),
  );
  server.registerTool(
    'lantern_case_review_context',
    {
      title: '读取用例审查上下文',
      description: '读取用例文件、文件哈希、确定性覆盖与当前空间审查技能，生成审查后调用 save。',
      inputSchema: { casePath: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ casePath }) => {
      const file = await apiRequest(
        apiBase,
        CASE_EXECUTION_API + '/cases?path=' + encodeURIComponent(casePath),
      );
      const entry = await findSpaceSkillByLegacy(apiBase, '用例质量评审提示词.md');
      if (!entry) throw new BridgeError('请先开启用例质量评审并准备技能', 422);
      return toolResult({
        ...file,
        skill: await readSpaceSkill(apiBase, entry.id),
        acceptance: await apiRequest(
          apiBase,
          '/__tb_case_design/acceptance?casePath=' + encodeURIComponent(casePath),
        ),
      });
    }),
  );
  server.registerTool(
    'lantern_case_review_save',
    {
      title: '保存用例审查报告',
      description: '文件哈希匹配后保存到页面同一份用例审查记录，不改用例正文。',
      inputSchema: {
        casePath: z.string(),
        expectedFileHash: z.string(),
        review: z.record(z.string(), z.unknown()),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ casePath, expectedFileHash, review }) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_casereview/report', {
          method: 'PUT',
          body: { path: casePath, expectedHash: expectedFileHash, review },
        }),
      ),
    ),
  );
  server.registerTool(
    'lantern_case_acceptance',
    {
      title: '读取用例验收与覆盖报告',
      description:
        '按需求基线计算设计覆盖、执行与人工判定结果；列出失效基线、未覆盖、待验证和阻塞，不自动放行发布。',
      inputSchema: { casePath: z.string(), environmentKey: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ casePath, environmentKey = '' }) =>
      toolResult(
        await apiRequest(
          apiBase,
          '/__tb_case_design/acceptance?casePath=' +
            encodeURIComponent(casePath) +
            '&environmentKey=' +
            encodeURIComponent(environmentKey),
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_execution_prepare_columns',
    {
      title: '预览或补齐执行列',
      description: '先 preview，用户确认后 apply；备份后补齐状态和实际结果，不支持直接写回 XLS。',
      inputSchema: {
        casePath: z.string(),
        mode: z.enum(['preview', 'apply']),
        expectedFileHash: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, CASE_EXECUTION_API + '/prepare-columns', {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );
  server.registerTool(
    'lantern_case_baseline_link',
    {
      title: '关联或更新用例需求基线',
      description:
        '先 preview，用户确认后 apply；保留历史结果并要求人工复核，不将旧通过自动计入新版本。',
      inputSchema: {
        casePath: z.string(),
        analysisId: z.string(),
        mode: z.enum(['preview', 'apply']),
        expectedFileHash: z.string().optional(),
        expectedRevision: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_case_design/link', { method: 'POST', body: args }),
      ),
    ),
  );
  server.registerTool(
    'lantern_case_execution_plans',
    {
      title: '列出执行计划',
      description: '读取当前空间计划、环境、用例范围和中断状态。',
      inputSchema: { casePath: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ casePath = '' }) =>
      toolResult(
        await apiRequest(
          apiBase,
          CASE_EXECUTION_API + '/plans?path=' + encodeURIComponent(casePath),
        ),
      ),
    ),
  );
  server.registerTool(
    'lantern_case_execution_plan_create',
    {
      title: '创建执行计划',
      description:
        '仅创建用户明确指定范围的计划，不自动启动；浏览器串行或现有自动化项目，环境与构建必填，结果需人工判定。',
      inputSchema: {
        casePath: z.string(),
        expectedFileHash: z.string(),
        caseIds: z.array(z.string()).min(1),
        engine: z.enum(['browser', 'automation']),
        url: z.string().optional(),
        storageStatePath: z.string().optional(),
        allowedOrigins: z.array(z.string()).optional(),
        environment: z.object({
          name: z.string().min(1),
          build: z.string().min(1),
          role: z.string().optional(),
          dataNote: z.string().optional(),
        }),
        projectId: z.string().optional(),
        file: z.string().optional(),
        taskId: z.string().optional(),
        setupTaskId: z.string().optional(),
        cleanupTaskId: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, CASE_EXECUTION_API + '/plans', { method: 'POST', body: args }),
      ),
    ),
  );
  server.registerTool(
    'lantern_case_execution_plan_result',
    {
      title: '人工验证计划用例结果',
      description:
        '用户核验报告后明确选择状态，校验计划范围与基线后继承该计划环境写回。不得由 AI 自行确认。',
      inputSchema: {
        planId: z.string(),
        caseId: z.string(),
        expectedFileHash: z.string(),
        status: z.enum(['待验证', '通过', '不通过', '阻塞', '跳过']),
        actualResult: z.string().min(1),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ planId, ...body }) =>
      toolResult(
        await apiRequest(
          apiBase,
          CASE_EXECUTION_API + '/plans/' + encodeURIComponent(planId) + '/result',
          { method: 'POST', body },
        ),
      ),
    ),
  );
  for (const action of ['get', 'start', 'stop'])
    server.registerTool(
      'lantern_case_execution_plan_' + action,
      {
        title: { get: '读取执行计划', start: '启动或继续执行计划', stop: '停止执行计划' }[action],
        description:
          action === 'start'
            ? '用户明确授权后执行已选择范围；继续仅处理未完成项，不自动写最终状态。'
            : '读取或停止当前计划并保留已有证据。',
        inputSchema: { planId: z.string() },
        annotations: { readOnlyHint: action === 'get', destructiveHint: action !== 'get' },
      },
      protectedTool(async ({ planId }) =>
        toolResult(
          await apiRequest(
            apiBase,
            CASE_EXECUTION_API +
              '/plans/' +
              encodeURIComponent(planId) +
              (action === 'get' ? '' : '/' + action),
            action === 'get' ? {} : { method: 'POST', body: {} },
          ),
        ),
      ),
    );

  server.registerTool(
    'lantern_case_execution_files',
    {
      title: '列出可执行用例文件',
      description: '列出用例管理中的用例文件、用例数量、是否具备状态和实际结果列。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => toolResult(await apiRequest(apiBase, `${CASE_EXECUTION_API}/files`))),
  );

  server.registerTool(
    'lantern_case_execution_cases',
    {
      title: '读取用例执行明细',
      description: '读取指定用例文件的字段、单条用例和当前执行状态。',
      inputSchema: { casePath: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ casePath }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${CASE_EXECUTION_API}/cases?path=${encodeURIComponent(casePath)}`,
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_execution_login_start',
    {
      title: '打开用例执行登录页面',
      description: '打开目标系统登录窗口，由用户完成登录；工具不接收账号密码。',
      inputSchema: { url: z.string() },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async ({ url }) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_EXECUTION_API}/auth/start`, {
          method: 'POST',
          body: { url },
          timeoutMs: 60_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_execution_login_complete',
    {
      title: '保存用例执行登录态',
      description: '用户完成登录后保存当前目标的浏览器 storageState。',
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async () =>
      toolResult(
        await apiRequest(apiBase, `${CASE_EXECUTION_API}/auth/complete`, {
          method: 'POST',
          body: {},
          timeoutMs: 60_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_execution_start',
    {
      title: '启动单条用例 AI 执行',
      description:
        '按用例文件路径和行号启动单条 AI 浏览器执行。只使用已有登录态路径，不接收账号密码。',
      inputSchema: {
        casePath: z.string(),
        rowIndex: z.number().int().nonnegative(),
        url: z.string(),
        storageStatePath: z.string().optional(),
        allowedOrigins: z.array(z.string()).optional(),
        environment: z
          .object({
            name: z.string(),
            role: z.string().optional(),
            build: z.string().optional(),
            dataNote: z.string().optional(),
          })
          .optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_EXECUTION_API}/runs`, {
          method: 'POST',
          body: args,
          timeoutMs: 60_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_execution_get',
    {
      title: '读取用例执行会话',
      description: '读取单条用例执行状态、进度、事件和待确认结果。',
      inputSchema: { runId: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ runId }) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}`),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_execution_wait',
    {
      title: '等待用例执行回合',
      description: '轮询单条用例执行，直到结束或超时，并返回 afterSeq 之后的日志。',
      inputSchema: {
        runId: z.string(),
        timeoutMs: z.number().int().min(1000).max(55_000).optional(),
        afterSeq: z.number().int().nonnegative().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protectedTool(async ({ runId, timeoutMs = 25_000, afterSeq = 0 }) =>
      toolResult(await waitForCaseExecution(apiBase, runId, timeoutMs, afterSeq)),
    ),
  );

  server.registerTool(
    'lantern_case_execution_stop',
    {
      title: '停止用例执行',
      description: '停止当前单条用例执行并保留已有日志和截图。',
      inputSchema: { runId: z.string() },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ runId }) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}/stop`, {
          method: 'POST',
          body: {},
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_execution_apply',
    {
      title: '确认并写回用例执行结果',
      description:
        '用户确认后，把状态和实际结果写回用例文件已有的执行列；文件被外部修改时拒绝覆盖。',
      inputSchema: {
        runId: z.string(),
        status: z.enum(['待验证', '通过', '不通过', '阻塞', '跳过']),
        actualResult: z.string(),
        executor: z.string().optional(),
        expectedFileHash: z.string().optional(),
        defectNo: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ runId, ...values }) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_EXECUTION_API}/runs/${encodeURIComponent(runId)}/apply`, {
          method: 'POST',
          body: values,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_blindspot_context',
    {
      title: '读取场景补全结果',
      description:
        '按用例文件读取当前场景补全和评审结果，返回条目 ID、是否已补全、文件哈希与过期状态。调用后由客户端模型判断要选哪些条目。',
      inputSchema: { casePath: z.string() },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ casePath }) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_REVIEW_API}/report?path=${encodeURIComponent(casePath)}`),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_blindspot_save',
    {
      title: '保存场景补全候选',
      description:
        '按文件哈希保存模型探测到的场景补全候选，不写用例正文；随后选择条目调用 draft 生成写入预览。',
      inputSchema: {
        casePath: z.string(),
        expectedFileHash: z.string(),
        blindspot: z.record(z.string(), z.unknown()),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ casePath, expectedFileHash, blindspot }) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_REVIEW_API}/report`, {
          method: 'PUT',
          body: { path: casePath, expectedHash: expectedFileHash, blindspot },
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_blindspot_draft',
    {
      title: '预览场景补全写回',
      description:
        '为明确选择的场景补全条目生成写入预览，返回 draftId、revision、用例编号和插入位置。不会修改用例文件。',
      inputSchema: {
        casePath: z.string(),
        selectedIds: z.array(z.string()).min(1).max(100),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ casePath, selectedIds }) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_BLINDSPOT_API}/draft`, {
          method: 'POST',
          body: { path: casePath, selectedIds },
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_blindspot_apply',
    {
      title: '应用场景补全草稿',
      description:
        '用户明确确认预览后，把场景补全草稿原子写入用例文件；校验草稿 revision 和文件哈希，成功后返回逐项回执。',
      inputSchema: {
        draftId: z.string().min(1),
        expectedRevision: z.string().min(1),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ draftId, expectedRevision }) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_BLINDSPOT_API}/apply`, {
          method: 'POST',
          body: { draftId, expectedRevision },
        }),
      ),
    ),
  );

  const reportKindInput = z.enum(['functional', 'api', 'perf']);
  const reportDateInput = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional();
  const reportStatsInput = z
    .object({
      total: z.number().int().nonnegative().optional(),
      passed: z.number().int().nonnegative().optional(),
      failed: z.number().int().nonnegative().optional(),
      blocked: z.number().int().nonnegative().optional(),
      skipped: z.number().int().nonnegative().optional(),
      pending: z.number().int().nonnegative().optional(),
      executed: z.number().int().nonnegative().optional(),
      defects: z.number().int().nonnegative().optional(),
    })
    .optional();

  server.registerTool(
    'lantern_test_report_context',
    {
      title: '读取测试报告材料',
      description:
        '按功能 / 接口 / 性能报告读取真实用例、测试统计、执行统计、目标报告和缺口，返回 context revision。',
      inputSchema: {
        kind: reportKindInput,
        reportPath: z.string().optional(),
        casePaths: z.array(z.string()).optional(),
        from: reportDateInput,
        to: reportDateInput,
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${TEST_REPORT_REVIEW_API}/context`, {
          method: 'POST',
          body: args,
          timeoutMs: 60_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_test_report_draft',
    {
      title: '保存测试报告草稿',
      description:
        '校验来源 revision 与声明统计后保存报告草稿，返回 draftId、revision、预览和缺口；不会修改正式报告。',
      inputSchema: {
        kind: reportKindInput,
        reportPath: z.string().min(1),
        casePaths: z.array(z.string()).min(1).max(200),
        from: reportDateInput,
        to: reportDateInput,
        body: z.string().min(1),
        declaredStats: reportStatsInput,
        expectedSourceRevision: z.string().min(1),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${TEST_REPORT_REVIEW_API}/draft`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_test_report_apply',
    {
      title: '应用测试报告草稿',
      description:
        '用户明确确认报告预览后，复核来源 revision 与哈希并原子写入目标报告，返回回执、报告路径和报告哈希。',
      inputSchema: {
        draftId: z.string().min(1),
        expectedRevision: z.string().min(1),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ draftId, expectedRevision }) =>
      toolResult(
        await apiRequest(apiBase, `${TEST_REPORT_REVIEW_API}/apply`, {
          method: 'POST',
          body: { draftId, expectedRevision },
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_memory_suggestion_context',
    {
      title: '读取 Lantern 记忆建议',
      description:
        '读取当前 Lantern 空间的待确认记忆建议、revision 和目标轨重复项。不会读取或修改宿主 Codex 记忆。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () =>
      toolResult(await apiRequest(apiBase, `${MEMORY_API}/suggestions/context`)),
    ),
  );

  server.registerTool(
    'lantern_memory_suggestion_draft',
    {
      title: '预览记忆建议处理',
      description:
        '对明确选择的 Lantern 记忆建议生成采纳或拒绝预览；目标轨已有相同内容时默认拦截。',
      inputSchema: {
        ids: z.array(z.string().min(1)).min(1).max(100),
        action: z.enum(['approve', 'reject']),
        expectedRevision: z.string().min(1),
        allowDuplicates: z.boolean().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${MEMORY_API}/suggestions/draft`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_memory_suggestion_apply',
    {
      title: '应用记忆建议处理',
      description:
        '用户明确确认预览后，按 draftId 和 revision 一次性采纳或拒绝所选 Lantern 记忆建议，并返回逐项回执。',
      inputSchema: {
        ids: z.array(z.string().min(1)).min(1).max(100),
        action: z.enum(['approve', 'reject']),
        expectedRevision: z.string().min(1),
        draftId: z.string().min(1),
        allowDuplicates: z.boolean().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${MEMORY_API}/suggestions/apply`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  const statsDate = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((value) => {
      const date = new Date(value + 'T00:00:00Z');
      return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
    }, '日期必须为真实的 YYYY-MM-DD 日期');
  const statsDimension = z.string().trim().min(1).max(40);
  const statsCount = z.number().int().min(0).max(9_999_999);
  const statsRow = {
    date: statsDate,
    dimensions: z.array(statsDimension).length(1),
    count: statsCount,
  };
  server.registerTool(
    'lantern_test_stats_list',
    {
      title: '查询通用测试统计',
      description:
        '读取当前空间测试统计与维度，按日期区间、维度或关键词筛选并分维度/日期汇总；默认排除空占位草稿。返回 revision 供后续写入。',
      inputSchema: {
        from: statsDate.optional(),
        to: statsDate.optional(),
        dimension: statsDimension.optional(),
        query: z.string().optional(),
        includeDrafts: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(
      async ({ from = '', to = '', dimension = '', query = '', includeDrafts = false }) => {
        if (from && to && from > to) throw new BridgeError('开始日期不能晚于结束日期');
        const data = await apiRequest(apiBase, '/__tb_test_stats');
        const needle = query.trim().toLowerCase();
        const items = (data.items || [])
          .filter(
            (item) =>
              (includeDrafts || !item.draft) &&
              (!from || item.date >= from) &&
              (!to || item.date <= to) &&
              (!dimension || item.dimensions?.includes(dimension)) &&
              (!needle ||
                [item.date, ...(item.dimensions || []), item.count]
                  .join(' ')
                  .toLowerCase()
                  .includes(needle)),
          )
          .sort(
            (a, b) =>
              b.date.localeCompare(a.date) ||
              b.createdAt.localeCompare(a.createdAt) ||
              a.id.localeCompare(b.id),
          );
        const byDimension = new Map(),
          byDate = new Map();
        for (const item of items) {
          byDate.set(item.date, (byDate.get(item.date) || 0) + item.count);
          for (const name of item.dimensions || [])
            byDimension.set(name, (byDimension.get(name) || 0) + item.count);
        }
        return toolResult({
          ok: true,
          revision: data.revision,
          dimensions: data.dimensions,
          items,
          summary: {
            records: items.length,
            dimensions: byDimension.size,
            total: items.reduce((sum, item) => sum + item.count, 0),
            byDimension: [...byDimension].map(([dimension, count]) => ({ dimension, count })),
            byDate: [...byDate].map(([date, count]) => ({ date, count })),
          },
          scope: { from, to, dimension, query, includeDrafts },
          note: '统计数量合计沿用页面口径，不代表需求覆盖率或通过率。',
        });
      },
    ),
  );
  server.registerTool(
    'lantern_test_stats_create',
    {
      title: '新增通用测试统计',
      description:
        '按明确的日期、单个维度和数量新增记录；新维度自动加入选项。expectedRevision 使用最近一次查询/写入返回值，重试前先读取核验，避免重复新增。',
      inputSchema: {
        expectedRevision: z.string().min(1),
        items: z.array(z.object(statsRow)).min(1).max(100),
        sessionId: z.string().max(120).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_test_stats', {
          method: 'POST',
          body: { ...args, mode: 'ai' },
        }),
      ),
    ),
  );
  server.registerTool(
    'lantern_test_stats_update',
    {
      title: '修改通用测试统计',
      description:
        '按真实记录 ID 增量修改已明确的字段，不传的字段保持不变；过期 revision 拒绝覆盖。',
      inputSchema: {
        expectedRevision: z.string().min(1),
        id: z.string().min(1),
        date: statsDate.optional(),
        dimensions: z.array(statsDimension).length(1).optional(),
        count: statsCount.optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) => {
      if (args.date === undefined && args.dimensions === undefined && args.count === undefined)
        throw new BridgeError('至少提供一个要修改的字段');
      return toolResult(
        await apiRequest(apiBase, '/__tb_test_stats', { method: 'PUT', body: args }),
      );
    }),
  );
  server.registerTool(
    'lantern_test_stats_delete',
    {
      title: '删除通用测试统计',
      description: '仅按用户明确指定的记录 ID 删除，不把筛选条件直接转为批量清空。',
      inputSchema: {
        expectedRevision: z.string().min(1),
        ids: z.array(z.string().min(1)).min(1).max(100),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(await apiRequest(apiBase, '/__tb_test_stats', { method: 'DELETE', body: args })),
    ),
  );
  server.registerTool(
    'lantern_test_stats_dimension_create',
    {
      title: '新增统计维度',
      description: '新增可用维度，不创建虚假统计记录；已有同名维度时返回当前选项。',
      inputSchema: { expectedRevision: z.string().min(1), name: statsDimension },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_test_stats/options', { method: 'POST', body: args }),
      ),
    ),
  );
  server.registerTool(
    'lantern_test_stats_dimension_rename',
    {
      title: '重命名统计维度',
      description: '同步修改引用该维度的记录；与已有维度同名时按页面规则合并选项。',
      inputSchema: {
        expectedRevision: z.string().min(1),
        from: statsDimension,
        to: statsDimension,
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_test_stats/options', { method: 'PUT', body: args }),
      ),
    ),
  );
  server.registerTool(
    'lantern_test_stats_dimension_delete',
    {
      title: '删除未使用的统计维度',
      description: '删除当前没有任何记录引用的维度；被引用时返回冲突及引用数量，不删除关联记录。',
      inputSchema: { expectedRevision: z.string().min(1), name: statsDimension },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_test_stats/options', { method: 'DELETE', body: args }),
      ),
    ),
  );

  server.registerTool(
    'lantern_case_execution_sync_stats',
    {
      title: '同步用例执行统计',
      description:
        '按用例文件生成统计预览，并在用户确认后同步到现有用例执行统计；已有手工统计不自动覆盖。',
      inputSchema: {
        casePath: z.string(),
        project: z.string(),
        date: z.string(),
        mode: z.enum(['preview', 'skip', 'overwrite']),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, `${CASE_EXECUTION_API}/stats/sync`, {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_requirement_breakdown_list',
    {
      title: '需求拆解库列表',
      description:
        '列出实际 XMind 拆解文件及项目、迭代、来源、文件状态，可按关键词、项目、迭代和类型过滤。',
      inputSchema: {
        query: z.string().optional(),
        project: z.string().optional(),
        iteration: z.string().optional(),
        kind: z.enum(['generated', 'uploaded']).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ query = '', project = '', iteration = '', kind = '' }) => {
      const data = await loadRequirementBreakdownList(apiBase);
      const needle = String(query).trim().toLowerCase();
      const entries = data.entries.filter(
        (entry) =>
          (!project || entry.project === project) &&
          (!iteration || entry.iteration === iteration) &&
          (!kind || entry.kind === kind) &&
          (!needle ||
            [
              entry.title,
              entry.fileName,
              entry.project,
              entry.iteration,
              entry.sourceTitle,
              entry.sourcePath,
              entry.note,
            ]
              .join(' ')
              .toLowerCase()
              .includes(needle)),
      );
      return toolResult({
        ok: true,
        revision: data.revision,
        count: entries.length,
        entries,
      });
    }),
  );

  server.registerTool(
    'lantern_requirement_breakdown_get',
    {
      title: '读取需求拆解条目',
      description: '读取单条拆解库记录；可选解析最新 XMind 文件，返回层级文本和主题列表。',
      inputSchema: {
        entryId: z.string(),
        includeContent: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ entryId, includeContent = false }) => {
      const data = await apiRequest(
        apiBase,
        `${REQ_BREAKDOWN_API}/entries/${encodeURIComponent(entryId)}${includeContent ? '?includeContent=1' : ''}`,
      );
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_requirement_breakdown_import',
    {
      title: '导入需求拆解 XMind',
      description: '把 MCP 客户端主机可访问的本地 .xmind 导入需求拆解库，按现有命名规则生成标题。',
      inputSchema: {
        filePath: z.string(),
        expectedRevision: z.number().int().nonnegative().optional(),
        project: z.string().optional(),
        iteration: z.string().optional(),
        note: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ filePath, expectedRevision, project, iteration, note }) => {
      const revision = await requireRequirementBreakdownRevision(apiBase, expectedRevision);
      const absolute = path.resolve(String(filePath || ''));
      const stat = fs.statSync(absolute);
      if (!stat.isFile() || !/\.xmind$/i.test(absolute))
        throw new BridgeError('filePath 必须是 .xmind 文件');
      const content = fs.readFileSync(absolute);
      return toolResult(
        await apiRequest(apiBase, `${REQ_BREAKDOWN_API}/import`, {
          method: 'POST',
          body: {
            name: path.basename(absolute),
            contentBase64: content.toString('base64'),
            expectedRevision: revision,
            ...(project ? { project } : {}),
            ...(iteration ? { iteration } : {}),
            ...(note ? { note } : {}),
          },
          timeoutMs: 60_000,
        }),
      );
    }),
  );

  server.registerTool(
    'lantern_requirement_breakdown_backfill_candidates',
    {
      title: '读取可补录历史分析',
      description:
        '列出已包含原文结构的需求分析，并标记是否已入库；用于选择 analysisIds 后再补录。',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => {
      const data = await apiRequest(apiBase, `${REQ_BREAKDOWN_API}/backfill`);
      return toolResult({ ok: true, ...data });
    }),
  );

  server.registerTool(
    'lantern_requirement_breakdown_record_analysis',
    {
      title: '历史分析补录到拆解库',
      description: '从已有且包含原文结构的需求分析生成 XMind 文件并加入拆解库。',
      inputSchema: {
        analysisIds: z.array(z.string()).min(1),
        expectedRevision: z.number().int().nonnegative().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ analysisIds, expectedRevision }) => {
      const revision = await requireRequirementBreakdownRevision(apiBase, expectedRevision);
      return toolResult(
        await apiRequest(apiBase, `${REQ_BREAKDOWN_API}/backfill`, {
          method: 'POST',
          body: { analysisIds, expectedRevision: revision },
          timeoutMs: 90_000,
        }),
      );
    }),
  );

  server.registerTool(
    'lantern_requirement_breakdown_retry',
    {
      title: '重新生成需求拆解 XMind',
      description: '按原需求分析重新生成缺失或损坏的自动拆解文件。',
      inputSchema: {
        entryId: z.string(),
        expectedRevision: z.number().int().nonnegative().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ entryId, expectedRevision }) => {
      const revision = await requireRequirementBreakdownRevision(apiBase, expectedRevision);
      return toolResult(
        await apiRequest(
          apiBase,
          `${REQ_BREAKDOWN_API}/entries/${encodeURIComponent(entryId)}/retry`,
          { method: 'POST', body: { expectedRevision: revision }, timeoutMs: 60_000 },
        ),
      );
    }),
  );

  server.registerTool(
    'lantern_requirement_breakdown_update',
    {
      title: '修改需求拆解条目',
      description: '修改拆解库条目的标题或备注；标题变更会同步重命名本地 XMind。',
      inputSchema: {
        entryId: z.string(),
        expectedRevision: z.number().int().nonnegative().optional(),
        title: z.string().optional(),
        note: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ entryId, expectedRevision, title, note }) => {
      const revision = await requireRequirementBreakdownRevision(apiBase, expectedRevision);
      return toolResult(
        await apiRequest(apiBase, `${REQ_BREAKDOWN_API}/entries/${encodeURIComponent(entryId)}`, {
          method: 'PUT',
          body: {
            expectedRevision: revision,
            ...(title !== undefined ? { title } : {}),
            ...(note !== undefined ? { note } : {}),
          },
        }),
      );
    }),
  );

  server.registerTool(
    'lantern_requirement_breakdown_open',
    {
      title: '本地打开需求拆解 XMind',
      description: '用系统默认 XMind 程序打开拆解库条目。',
      inputSchema: { entryId: z.string() },
      annotations: { openWorldHint: true },
    },
    protectedTool(async ({ entryId }) =>
      toolResult(
        await apiRequest(
          apiBase,
          `${REQ_BREAKDOWN_API}/entries/${encodeURIComponent(entryId)}/open`,
          { method: 'POST', body: {} },
        ),
      ),
    ),
  );

  server.registerTool(
    'lantern_requirement_breakdown_delete',
    {
      title: '删除需求拆解条目',
      description: '删除拆解库记录，并把对应 XMind 文件移入系统废纸篓。',
      inputSchema: {
        entryId: z.string(),
        expectedRevision: z.number().int().nonnegative().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ entryId, expectedRevision }) => {
      const revision = await requireRequirementBreakdownRevision(apiBase, expectedRevision);
      return toolResult(
        await apiRequest(apiBase, `${REQ_BREAKDOWN_API}/entries/${encodeURIComponent(entryId)}`, {
          method: 'DELETE',
          body: { expectedRevision: revision },
        }),
      );
    }),
  );

  server.registerTool(
    'lantern_mcp_tools',
    {
      title: '查询 Lantern 外接 MCP 工具',
      description:
        '发现当前 Lantern 活动空间已连接的外接 MCP 工具（包括腾讯文档），返回真实工具名、inputSchema、说明和连接错误。可按服务器或关键词筛选。先读取参数定义，再用 lantern_mcp_call 调用；不需要另配连接器或复制凭据。',
      inputSchema: {
        server: z.string().optional().describe('服务器名称，例如 tencent-docs'),
        query: z.string().optional().describe('工具名或说明中的关键词'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protectedTool(async ({ server: serverName, query }) => {
      const data = await apiRequest(apiBase, '/__tb_mcp/tools', { timeoutMs: 90_000 });
      const keyword = String(query || '')
        .trim()
        .toLowerCase();
      const tools = (data.tools || []).filter(
        (tool) =>
          (!serverName || tool.server === serverName) &&
          (!keyword || `${tool.name} ${tool.description || ''}`.toLowerCase().includes(keyword)),
      );
      return toolResult({ ...data, tools, count: tools.length });
    }),
  );

  server.registerTool(
    'lantern_mcp_call',
    {
      title: '调用 Lantern 外接 MCP 工具',
      description:
        '通过 Lantern 现有连接调用当前活动空间的外接 MCP，复用该空间凭据和远端权限。必须先用 lantern_mcp_tools 查询真实名称及 inputSchema；arguments 按该定义填写。支持读取和写入，写入须符合用户授权；缺陷提交优先走 lantern_defect_* 草稿和回执流程。返回远端原始内容、结构化结果或错误，不自动重试。',
      inputSchema: {
        name: z.string().min(1).describe('lantern_mcp_tools 返回的完整工具名'),
        arguments: z.record(z.string(), z.unknown()).default({}),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async ({ name, arguments: args }) => {
      // 重新发现以服从活动空间和配置变化，不允许猜名称绕过当前工具目录。
      const listed = await apiRequest(apiBase, '/__tb_mcp/tools', { timeoutMs: 90_000 });
      if (!(listed.tools || []).some((tool) => tool.name === name)) {
        throw new BridgeError('当前空间没有这个 MCP 工具；请重新调用 lantern_mcp_tools', 404, {
          errors: listed.errors || [],
        });
      }
      let result;
      try {
        result = await apiRequest(apiBase, '/__tb_mcp/call', {
          method: 'POST',
          body: { name, arguments: args },
          timeoutMs: 90_000,
        });
      } catch (error) {
        if (!(error instanceof BridgeError) || !error.details?.isError) throw error;
        result = error.details;
      }
      return {
        content: Array.isArray(result.content)
          ? result.content
          : [{ type: 'text', text: result.text || JSON.stringify(result) }],
        ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
        isError: Boolean(result.isError || result.ok === false),
      };
    }),
  );

  server.registerTool(
    'lantern_requirement_prepare',
    {
      title: '准备需求分析工作区',
      description:
        '启用需求文档库、需求分析、用户故事审查和测试点插件，补种技能并迁移为当前空间技能。首次导入或分析需求前调用；重复调用无副作用。',
      annotations: { destructiveHint: true },
    },
    protectedTool(async () => {
      const prepared = await prepareRequirementWorkflow(apiBase);
      return toolResult(
        { ok: true, ...prepared },
        prepared.changed ? '已准备需求分析工作区。' : '需求分析工作区已就绪。',
      );
    }),
  );

  server.registerTool(
    'lantern_skill_list',
    {
      title: '列出技能',
      description: '列出当前空间技能、内部变体、启用状态、插件推荐关系和版本。',
      inputSchema: {
        query: z.string().optional().describe('按名称、描述或变体过滤'),
        includeDisabled: z.boolean().optional().describe('是否包含已停用技能，默认 false'),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ query = '', includeDisabled = false }) => {
      const needle = String(query).trim().toLowerCase();
      const skills = (await listSpaceSkills(apiBase)).filter(
        (item) =>
          (includeDisabled || item.active !== false) &&
          (!needle ||
            `${item.name} ${item.variant} ${item.description}`.toLowerCase().includes(needle)),
      );
      return toolResult({ ok: true, count: skills.length, skills });
    }),
  );

  server.registerTool(
    'lantern_skill_load',
    {
      title: '加载技能',
      description: '按技能 ID 或当前空间内旧提示词路径加载完整技能规则与流程。',
      inputSchema: {
        id: z.string().optional().describe('技能 ID，可带 space: 前缀'),
        legacyPath: z.string().optional().describe('旧提示词文件名，例如 需求分析提示词.md'),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ id = '', legacyPath = '' }) => {
      let resolved = id;
      if (!resolved && legacyPath) {
        const entry = await findSpaceSkillByLegacy(apiBase, legacyPath);
        if (!entry) throw new BridgeError(`未找到技能：${legacyPath}`, 404);
        resolved = entry.id;
      }
      if (!resolved) throw new BridgeError('id 或 legacyPath 至少需要一个');
      return toolResult({ ok: true, skill: await readSpaceSkill(apiBase, resolved) });
    }),
  );

  server.registerTool(
    'lantern_skill_validate',
    {
      title: '校验技能输出',
      description:
        '使用 Lantern 技能校验器检查 rows、columns、sourceIds、编号、优先级、统计和章节等结构。',
      inputSchema: {
        id: z.string().describe('技能 ID'),
        input: z.record(z.string(), z.unknown()).describe('待校验的 JSON'),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ id, input }) => {
      const data = await apiRequest(apiBase, SKILL_API, {
        method: 'POST',
        body: { action: 'validate', id, input },
      });
      return toolResult(data);
    }),
  );

  server.registerTool(
    'lantern_requirement_list',
    {
      title: '需求文档列表',
      description: '列出 Lantern 需求文档库中的文件夹与文件。',
      inputSchema: {
        path: z.string().optional().describe('相对目录，默认根目录'),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ path: parent = '.' }) => {
      const entries = await listRequirementEntries(apiBase, parent);
      return toolResult({ ok: true, path: parent, entries });
    }),
  );

  server.registerTool(
    'lantern_requirement_import',
    {
      title: '导入需求文档',
      description:
        '把 MCP 客户端主机可访问的本地需求文档复制到 Lantern 需求文档库。支持 md、txt、docx、csv、xlsx、xls。',
      inputSchema: {
        filePath: z.string().describe('本地文件绝对路径'),
        folder: z.string().optional().describe('需求文档库内相对目录，默认根目录'),
        overwrite: z.boolean().optional().describe('同名时是否覆盖，默认 false'),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ filePath, folder = '.', overwrite = false }) => {
      const absolute = path.resolve(String(filePath || ''));
      const stat = fs.statSync(absolute);
      if (!stat.isFile()) throw new BridgeError('filePath 不是文件');
      if (stat.size > MAX_IMPORT_BYTES) throw new BridgeError('需求文档超过 12MB');
      const ext = path.extname(absolute).toLowerCase();
      if (!ALLOWED_REQUIREMENT_EXT.has(ext)) {
        throw new BridgeError(`不支持的需求文档类型：${ext || '(无扩展名)'}`);
      }
      let name = path.basename(absolute);
      const entries = await listRequirementEntries(apiBase, folder);
      if (entries.some((entry) => entry.name === name) && !overwrite) {
        name = uniqueUploadName(entries, name, ext);
      }
      const content = fs.readFileSync(absolute);
      const uploaded = await apiRequest(apiBase, `/${DOC_API.slice(1)}/upload`, {
        method: 'POST',
        body: {
          name,
          parent: folder,
          contentBase64: content.toString('base64'),
        },
        timeoutMs: 60_000,
      });
      return toolResult({
        ok: true,
        sourcePath: uploaded.path,
        originalPath: absolute,
        name,
        size: content.length,
        sha256: sha256(content),
        renamed: name !== path.basename(absolute),
      });
    }),
  );

  server.registerTool(
    'lantern_requirement_sources',
    {
      title: '可分析需求来源',
      description: '列出需求分析可选择的需求文档及格式支持情况。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => {
      const data = await apiRequest(apiBase, `/${REQ_API.slice(1)}/sources`);
      return toolResult(data);
    }),
  );

  server.registerTool(
    'lantern_requirement_context',
    {
      title: '需求拆解上下文',
      description:
        '读取需求源文、需求分析技能和原文结构技能。调用后应由客户端模型生成 outline 与 stories，再调用 lantern_requirement_analysis_save。',
      inputSchema: {
        sourcePath: z.string().optional().describe('需求文档库内相对路径'),
        analysisId: z.string().optional().describe('已有分析 ID，可替代 sourcePath'),
        maxChars: z.number().int().min(1000).max(120000).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ sourcePath = '', analysisId = '', maxChars = DEFAULT_SOURCE_CHARS }) => {
      const analysis = await findAnalysis(apiBase, { analysisId, sourcePath });
      if (analysisId && !analysis) throw new BridgeError('未找到需求分析', 404);
      const resolvedPath = sourcePath || analysis?.sourcePath;
      if (!resolvedPath) throw new BridgeError('未找到需求分析或来源文档', 404);
      const [source, analysisSkill, outlineSkill] = await Promise.all([
        readRequirementSource(apiBase, resolvedPath),
        withAnalysisSkillContext(apiBase, '需求分析提示词.md'),
        withAnalysisSkillContext(apiBase, '原文结构提示词.md'),
      ]);
      const content = String(source.content || '');
      const limit = Math.max(1000, Math.min(Number(maxChars) || DEFAULT_SOURCE_CHARS, 120000));
      return toolResult({
        ok: true,
        sourcePath: resolvedPath,
        sourceTitle: path.basename(resolvedPath),
        sourceHash: sha256(content),
        sourceFormat: source.format || path.extname(resolvedPath).slice(1),
        sourceTruncated: content.length > limit,
        content: content.slice(0, limit),
        existingAnalysisId: analysis?.id || '',
        existingAnalysisRevision: analysis ? analysisRevision(analysis) : '',
        existingAnalysisUpdatedAt: analysis?.updatedAt || '',
        skills: {
          analysis: {
            id: analysisSkill.id,
            version: analysisSkill.version,
            instructions: analysisSkill.instructions,
            rules: analysisSkill.content,
          },
          outline: {
            id: outlineSkill.id,
            version: outlineSkill.version,
            instructions: outlineSkill.instructions,
            rules: outlineSkill.content,
          },
        },
        nextTool: 'lantern_requirement_analysis_save',
        outputContract: {
          outline: [{ id: 'RO-1', title: '来源条目标题', quote: '原文证据' }],
          stories: [
            {
              id: '可省略；新故事由 Lantern 分配',
              title: '用户故事标题',
              role: '角色',
              goal: '目标',
              value: '业务价值',
              sourceRefs: ['RO-1'],
              priority: 'P0|P1|P2',
              preconditions: ['前置条件'],
              mainFlow: [{ actor: '角色', action: '动作', result: '结果' }],
              altFlows: [{ name: '替代流程', trigger: '触发条件', steps: ['步骤'] }],
              exceptions: [{ scenario: '异常场景', expected: '预期' }],
              postconditions: ['后置条件'],
              acceptance: [{ given: '前提', when: '操作', then: '结果' }],
              dimensions: ['functional'],
            },
          ],
        },
      });
    }),
  );

  server.registerTool(
    'lantern_requirement_analysis_get',
    {
      title: '读取需求分析',
      description: '按 analysisId 或 sourcePath 读取当前空间的需求分析完整记录。',
      inputSchema: {
        analysisId: z.string().optional(),
        sourcePath: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ analysisId = '', sourcePath = '' }) => {
      const analysis = await findAnalysis(apiBase, { analysisId, sourcePath });
      if (!analysis) throw new BridgeError('需求分析不存在', 404);
      return toolResult({
        ok: true,
        analysis,
        revision: analysisRevision(analysis),
        artifactUrl: artifactUrl(apiBase, analysis),
      });
    }),
  );

  server.registerTool(
    'lantern_requirement_analysis_list',
    {
      title: '需求分析列表',
      description: '列出当前空间已有需求分析，返回 ID、标题、来源、状态、故事数和 revision。',
      inputSchema: {
        query: z.string().optional().describe('按标题、来源路径或状态过滤'),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ query = '' }) => {
      const needle = String(query).trim().toLowerCase();
      const docs = (await requirementDocs(apiBase)).filter((doc) => {
        if (!needle) return true;
        return [doc.id, doc.title, doc.sourceTitle, doc.sourcePath, doc.status]
          .join(' ')
          .toLowerCase()
          .includes(needle);
      });
      return toolResult({
        ok: true,
        count: docs.length,
        analyses: docs.map((doc) => ({
          id: doc.id,
          title: doc.title || '',
          sourceTitle: doc.sourceTitle || '',
          sourcePath: doc.sourcePath || '',
          status: doc.status || '',
          storyCount: Array.isArray(doc.stories) ? doc.stories.length : 0,
          outlineCount: Array.isArray(doc.outline) ? doc.outline.length : 0,
          testPointCount: Array.isArray(doc.testPoints?.points) ? doc.testPoints.points.length : 0,
          updatedAt: doc.updatedAt || '',
          revision: analysisRevision(doc),
          artifactUrl: artifactUrl(apiBase, doc),
        })),
      });
    }),
  );

  server.registerTool(
    'lantern_requirement_analysis_delete',
    {
      title: '删除需求分析',
      description:
        '批量删除需求分析记录。只删除分析数据，不删除需求源文或已存在的需求拆解 XMind 文件。',
      inputSchema: {
        analysisIds: z.array(z.string()).min(1),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ analysisIds }) =>
      toolResult(
        await apiRequest(apiBase, `/${REQ_API.slice(1)}/delete`, {
          method: 'POST',
          body: { ids: analysisIds },
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_requirement_analysis_save',
    {
      title: '保存需求拆解',
      description:
        '保存或更新需求原文结构和用户故事。故事 ID、白名单字段和测试点失效规则由 Lantern 服务端处理。',
      inputSchema: {
        analysisId: z.string().optional(),
        sourcePath: z.string().optional(),
        title: z.string().optional(),
        sourceTitle: z.string().optional(),
        sourceHash: z.string().optional(),
        expectedRevision: z
          .string()
          .optional()
          .describe('更新已有分析时必填；来自 analysis_get 或 requirement_context'),
        outline: z.array(z.record(z.string(), z.unknown())).optional(),
        stories: z.array(z.record(z.string(), z.unknown())).describe('用户故事数组'),
        replaceStories: z.boolean().optional(),
        summary: z.string().optional(),
        status: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) => {
      const existing = await findAnalysis(apiBase, args);
      if (args.analysisId && !existing) {
        throw new BridgeError(`需求分析不存在：${args.analysisId}`, 404);
      }
      if (existing) requireExpectedRevision(existing, args.expectedRevision);
      const body = {
        ...(existing?.id ? { id: existing.id } : {}),
        ...(args.expectedRevision ? { expectedRevision: args.expectedRevision } : {}),
        ...(args.sourcePath ? { sourcePath: args.sourcePath } : {}),
        ...(args.title ? { title: args.title } : {}),
        ...(args.sourceTitle ? { sourceTitle: args.sourceTitle } : {}),
        ...(args.sourceHash ? { sourceHash: args.sourceHash } : {}),
        ...(args.outline ? { outline: args.outline } : {}),
        stories: args.stories,
        replaceStories: args.replaceStories !== false,
        ...(args.summary ? { summary: args.summary } : {}),
        ...(args.status ? { status: args.status } : {}),
      };
      if (!existing && !body.sourcePath) {
        throw new BridgeError('新建需求分析需要 sourcePath');
      }
      if (!existing && !body.sourceHash) {
        throw new BridgeError('新建需求分析需要 sourceHash；请先调用 lantern_requirement_context');
      }
      const sourcePathToCheck = body.sourcePath || existing?.sourcePath || '';
      if (body.sourceHash && sourcePathToCheck) {
        const source = await readRequirementSource(apiBase, sourcePathToCheck);
        const currentHash = sha256(String(source.content || ''));
        if (body.sourceHash !== currentHash) {
          throw new BridgeError('来源文档已更新，请重新读取需求上下文后再保存', 409, {
            sourcePath: sourcePathToCheck,
            expectedSourceHash: body.sourceHash,
            currentSourceHash: currentHash,
          });
        }
      }
      const data = existing
        ? await apiRequest(apiBase, `/${REQ_API.slice(1)}`, { method: 'PUT', body })
        : await apiRequest(apiBase, `/${REQ_API.slice(1)}/create`, { method: 'POST', body });
      return toolResult(
        {
          ok: true,
          analysisId: data.doc.id,
          revision: data.revision || analysisRevision(data.doc),
          updatedAt: data.doc.updatedAt || '',
          storyCount: data.doc.stories?.length || 0,
          outlineCount: data.doc.outline?.length || 0,
          artifactUrl: artifactUrl(apiBase, data.doc),
          doc: data.doc,
        },
        `已保存 ${data.doc.stories?.length || 0} 条用户故事。`,
      );
    }),
  );

  server.registerTool(
    'lantern_requirement_story_patch',
    {
      title: '修改单个用户故事',
      description:
        '按 storyId 增量修改一条用户故事，其他故事保持不变。必须提供最新 expectedRevision，避免覆盖 Lantern 页面中的并发编辑。',
      inputSchema: {
        analysisId: z.string(),
        storyId: z.string(),
        expectedRevision: z.string().describe('来自 analysis_get 或 requirement_context'),
        patch: z.record(z.string(), z.unknown()).describe('要覆盖的故事字段；不能修改 id'),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ analysisId, storyId, expectedRevision, patch }) => {
      const analysis = await findAnalysis(apiBase, { analysisId });
      if (!analysis) throw new BridgeError('需求分析不存在', 404);
      requireExpectedRevision(analysis, expectedRevision);
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new BridgeError('patch 必须是对象');
      }
      if (Object.keys(patch).length === 0) throw new BridgeError('patch 不能为空');
      if ('id' in patch && patch.id !== storyId) {
        throw new BridgeError('不能通过 patch 修改 storyId');
      }
      const stories = Array.isArray(analysis.stories) ? analysis.stories : [];
      const index = stories.findIndex((story) => story.id === storyId);
      if (index < 0) throw new BridgeError(`用户故事不存在：${storyId}`, 404);
      const nextStory = { ...stories[index], ...patch, id: storyId };
      const nextStories = stories.map((story, i) => (i === index ? nextStory : story));
      const data = await apiRequest(apiBase, `/${REQ_API.slice(1)}`, {
        method: 'PUT',
        body: { id: analysisId, expectedRevision, stories: nextStories },
      });
      return toolResult({
        ok: true,
        analysisId,
        revision: data.revision || analysisRevision(data.doc),
        updatedAt: data.doc.updatedAt || '',
        story: data.doc.stories?.find((story) => story.id === storyId) || nextStory,
        testPointsNeedReview: Boolean(data.doc.testPoints?.points?.length),
        artifactUrl: artifactUrl(apiBase, data.doc),
      });
    }),
  );

  server.registerTool(
    'lantern_requirement_story_delete',
    {
      title: '删除单个用户故事',
      description:
        '按 storyId 删除一条用户故事，并移除引用该故事的测试点。必须提供最新 expectedRevision。',
      inputSchema: {
        analysisId: z.string(),
        storyId: z.string(),
        expectedRevision: z.string().describe('来自 analysis_get 或 requirement_context'),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ analysisId, storyId, expectedRevision }) => {
      const analysis = await findAnalysis(apiBase, { analysisId });
      if (!analysis) throw new BridgeError('需求分析不存在', 404);
      requireExpectedRevision(analysis, expectedRevision);
      const stories = Array.isArray(analysis.stories) ? analysis.stories : [];
      if (!stories.some((story) => story.id === storyId)) {
        throw new BridgeError(`用户故事不存在：${storyId}`, 404);
      }
      const nextStories = stories.filter((story) => story.id !== storyId);
      const points = Array.isArray(analysis.testPoints?.points) ? analysis.testPoints.points : [];
      const nextPoints = points.filter((point) => point.storyId !== storyId);
      const removedPointCount = points.length - nextPoints.length;
      const body = { id: analysisId, expectedRevision, stories: nextStories };
      if (removedPointCount) {
        body.testPoints =
          nextPoints.length || analysis.testPoints?.summary
            ? {
                ...analysis.testPoints,
                at: new Date().toISOString(),
                points: nextPoints,
              }
            : null;
      }
      const data = await apiRequest(apiBase, `/${REQ_API.slice(1)}`, {
        method: 'PUT',
        body,
      });
      return toolResult({
        ok: true,
        analysisId,
        deletedStoryId: storyId,
        removedPointCount,
        revision: data.revision || analysisRevision(data.doc),
        updatedAt: data.doc.updatedAt || '',
        storyCount: data.doc.stories?.length || 0,
        reviewNeedsRefresh: Boolean(data.doc.check),
        artifactUrl: artifactUrl(apiBase, data.doc),
      });
    }),
  );

  server.registerTool(
    'lantern_requirement_review_save',
    {
      title: '保存故事审查',
      description: '保存用户故事审查报告、待确认缺口和忽略项，不修改故事正文。',
      inputSchema: {
        analysisId: z.string(),
        expectedRevision: z.string().describe('来自 analysis_get'),
        check: z.record(z.string(), z.unknown()),
        ignoredGaps: z.array(z.record(z.string(), z.unknown())).optional(),
        status: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ analysisId, expectedRevision, check, ignoredGaps, status }) => {
      const analysis = await findAnalysis(apiBase, { analysisId });
      if (!analysis) throw new BridgeError('需求分析不存在', 404);
      requireExpectedRevision(analysis, expectedRevision);
      const data = await apiRequest(apiBase, `/${REQ_API.slice(1)}`, {
        method: 'PUT',
        body: {
          id: analysisId,
          expectedRevision,
          check,
          ...(ignoredGaps ? { ignoredGaps } : {}),
          ...(status ? { status } : {}),
        },
      });
      return toolResult({
        ok: true,
        analysisId,
        revision: data.revision || analysisRevision(data.doc),
        updatedAt: data.doc.updatedAt || '',
        gapCount: data.doc.check?.gaps?.length || 0,
        artifactUrl: artifactUrl(apiBase, data.doc),
      });
    }),
  );

  server.registerTool(
    'lantern_requirement_review_context',
    {
      title: '故事审查上下文',
      description:
        '读取最新用户故事、来源正文和 Lantern 故事审查技能。生成审查结果后调用 lantern_requirement_review_save。',
      inputSchema: {
        analysisId: z.string(),
        maxChars: z.number().int().min(1000).max(120000).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ analysisId, maxChars = DEFAULT_SOURCE_CHARS }) => {
      const analysis = await findAnalysis(apiBase, { analysisId });
      if (!analysis) throw new BridgeError('需求分析不存在', 404);
      if (!analysis.stories?.length) throw new BridgeError('请先生成并保存用户故事');
      const [source, reviewSkill] = await Promise.all([
        readRequirementSource(apiBase, analysis.sourcePath),
        withAnalysisSkillContext(apiBase, '用户故事审查提示词.md'),
      ]);
      const content = String(source.content || '');
      const limit = Math.max(1000, Math.min(Number(maxChars) || DEFAULT_SOURCE_CHARS, 120000));
      return toolResult({
        ok: true,
        analysisId,
        revision: analysisRevision(analysis),
        updatedAt: analysis.updatedAt || '',
        sourcePath: analysis.sourcePath,
        sourceHash: sha256(content),
        sourceTruncated: content.length > limit,
        content: content.slice(0, limit),
        outline: analysis.outline || [],
        stories: analysis.stories,
        existingCheck: analysis.check || null,
        skill: {
          id: reviewSkill.id,
          version: reviewSkill.version,
          instructions: reviewSkill.instructions,
          rules: reviewSkill.content,
        },
        nextTool: 'lantern_requirement_review_save',
        outputContract: {
          check: {
            summary: '审查总体结论',
            coverage: { total: 0, covered: 0, rate: 0 },
            dimensions: [
              {
                key: 'functional',
                label: '功能',
                covered: true,
                stories: ['US-001'],
              },
            ],
            gaps: [
              {
                storyId: 'US-001',
                type: 'uncovered-outline|pending-confirm|missing-field|missing-scenario|missing-dimension|untestable-acceptance|conflict|over-split|other',
                severity: 'high|medium|low',
                title: '缺口标题',
                detail: '缺口说明',
                suggestion: '建议怎么补',
                origin: 'rule|model',
                selected: true,
              },
            ],
          },
        },
      });
    }),
  );

  server.registerTool(
    'lantern_testpoints_context',
    {
      title: '测试点生成上下文',
      description:
        '读取指定需求分析、用户故事和测试点技能。调用后生成 testPoints 对象并调用 lantern_testpoints_save。',
      inputSchema: {
        analysisId: z.string(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ analysisId }) => {
      const analysis = await findAnalysis(apiBase, { analysisId });
      if (!analysis) throw new BridgeError('需求分析不存在', 404);
      if (!analysis.stories?.length) throw new BridgeError('请先生成并保存用户故事');
      const skill = await withAnalysisSkillContext(apiBase, '测试点生成提示词.md');
      return toolResult({
        ok: true,
        analysisId,
        sourcePath: analysis.sourcePath,
        outline: analysis.outline || [],
        stories: analysis.stories,
        revision: analysisRevision(analysis),
        updatedAt: analysis.updatedAt || '',
        existingTestPoints: analysis.testPoints || null,
        skill: {
          id: skill.id,
          version: skill.version,
          instructions: skill.instructions,
          rules: skill.content,
        },
        nextTool: 'lantern_testpoints_save',
        outputContract: {
          summary: '测试点总体说明',
          points: [
            {
              storyId: 'US-001',
              dimension: 'functional|boundary|exception|business|nonfunctional',
              priority: 'P0|P1|P2|P3',
              title: '测试点',
              precondition: '前置条件',
              steps: ['步骤'],
              expected: '预期',
              supplemental: false,
            },
          ],
        },
      });
    }),
  );

  server.registerTool(
    'lantern_testpoints_save',
    {
      title: '保存测试点',
      description: '把测试点报告保存到指定需求分析；Lantern 会排序、重编号并做白名单归一化。',
      inputSchema: {
        analysisId: z.string(),
        expectedRevision: z.string().describe('来自 testpoints_context 或 analysis_get'),
        testPoints: z.record(z.string(), z.unknown()),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ analysisId, expectedRevision, testPoints }) => {
      const analysis = await findAnalysis(apiBase, { analysisId });
      if (!analysis) throw new BridgeError('需求分析不存在', 404);
      requireExpectedRevision(analysis, expectedRevision);
      const data = await apiRequest(apiBase, `/${REQ_API.slice(1)}`, {
        method: 'PUT',
        body: { id: analysisId, expectedRevision, testPoints },
      });
      return toolResult({
        ok: true,
        analysisId,
        revision: data.revision || analysisRevision(data.doc),
        updatedAt: data.doc.updatedAt || '',
        pointCount: data.doc.testPoints?.points?.length || 0,
        artifactUrl: artifactUrl(apiBase, data.doc),
      });
    }),
  );

  server.registerTool(
    'lantern_knowledge_search',
    {
      title: '检索知识库',
      description:
        '按关键词检索当前空间知识库 Markdown，返回真实路径、标题、分类、描述、摘要和内容 revision。只读，不把失败伪装为零结果。',
      inputSchema: {
        query: z.string().max(200),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_kb/mcp/search', {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_knowledge_read',
    {
      title: '读取知识库文档',
      description: '按知识库内文件名读取 Markdown 正文、frontmatter 元数据和 revision。',
      inputSchema: { path: z.string().min(1).max(200) },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ path: documentPath }) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_kb/mcp/read', {
          method: 'POST',
          body: { path: documentPath },
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_knowledge_documents',
    {
      title: '列出知识库文档',
      description: '读取当前空间知识库全部文档及分类、大小、更新时间和 revision。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () =>
      toolResult(
        await apiRequest(apiBase, '/__tb_kb/manage/list', {
          method: 'POST',
          body: {},
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_knowledge_document_write',
    {
      title: '写入知识库文档',
      description:
        '新建或更新根目录 Markdown。必须提供 expectedRevision：新文件为 new，更新使用最近读取的 revision；过期 revision 拒绝覆盖。',
      inputSchema: {
        path: z.string().min(1).max(200),
        content: z.string().max(800_000),
        expectedRevision: z.string().min(1).max(80),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_kb/manage/write', {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_knowledge_document_rename',
    {
      title: '重命名知识库文档',
      description: '在 revision 匹配时重命名知识库根目录 Markdown，不覆盖同名文件。',
      inputSchema: {
        path: z.string().min(1).max(200),
        name: z.string().min(1).max(200),
        expectedRevision: z.string().min(1).max(80),
      },
      annotations: { destructiveHint: false },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_kb/manage/rename', {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_knowledge_document_delete',
    {
      title: '删除知识库文档',
      description:
        '在 revision 匹配时把知识库文档移入当前空间可恢复的本地废纸篓，返回 trashId；不会永久删除。',
      inputSchema: {
        path: z.string().min(1).max(200),
        expectedRevision: z.string().min(1).max(80),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_kb/manage/delete', {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_knowledge_categories',
    {
      title: '查看知识库分类',
      description: '读取当前空间知识库分类与 revision。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => toolResult(await apiRequest(apiBase, '/__tb_kb/categories'))),
  );

  server.registerTool(
    'lantern_knowledge_category_update',
    {
      title: '维护知识库分类',
      description:
        '按 revision 新增、重命名或删除知识库分类。至少保留一个分类；分类改名不会改写既有文档 frontmatter。',
      inputSchema: {
        expectedRevision: z.string().min(1).max(80),
        action: z.enum(['add', 'rename', 'remove']),
        name: z.string().min(1).max(40),
        newName: z.string().min(1).max(40).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_kb/categories/update', {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_knowledge_generation_context',
    {
      title: '读取知识库生成上下文',
      description:
        '读取真实分类、标题提示、现有文档摘要、输出契约和 contextRevision。只返回上下文，不生成或写入。',
      inputSchema: {
        category: z.string().max(40).optional(),
        titleHint: z.string().max(200).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_kb/generate/context', {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_knowledge_generation_validate',
    {
      title: '校验知识库生成结果',
      description:
        '按 contextRevision 校验标题、分类、模型自检、正文长度和 Markdown 规格，返回问题、预览与 validationRevision；不写文件。',
      inputSchema: {
        contextRevision: z.string().min(1).max(80),
        payload: z.record(z.string(), z.unknown()),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_kb/generate/validate', {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_knowledge_generation_save',
    {
      title: '确认保存生成的知识库',
      description:
        '在 contextRevision、validationRevision 和质检全部通过后，以 confirm=true 写入唯一 Markdown 文件名。幂等键返回原回执，不重复建文件。',
      inputSchema: {
        contextRevision: z.string().min(1).max(80),
        validationRevision: z.string().min(1).max(80),
        payload: z.record(z.string(), z.unknown()),
        confirm: z.literal(true),
        idempotencyKey: z.string().min(1).max(120),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, '/__tb_kb/generate/save', {
          method: 'POST',
          body: args,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_workflow_batch_preview',
    {
      title: '预览技能与模板批量变更',
      description:
        '对技能创建/更新和模板文本或二进制写入、改名、可恢复删除做批量差异与冲突预览。技能更新必须带当前 hash，模板更新必须带当前内容 revision；返回 previewRevision，不写入。',
      inputSchema: {
        changes: z
          .array(
            z.object({
              scope: z.enum(['skill', 'template']),
              action: z.enum(['create', 'update', 'write', 'rename', 'delete']),
              id: z.string().max(160).optional(),
              name: z.string().max(200).optional(),
              content: z.string().max(800_000).optional(),
              contentBase64: z.string().max(2_000_000).optional(),
              instructions: z.string().max(800_000).optional(),
              description: z.string().max(800).optional(),
              expectedHash: z.string().max(120).optional(),
              path: z.string().max(500).optional(),
              expectedRevision: z.string().max(120).optional(),
            }),
          )
          .min(1)
          .max(100),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ changes }) => {
      const preview = await buildWorkflowPreview({ changes });
      return toolResult({
        ok: true,
        previewId: preview.previewId,
        previewRevision: preview.previewRevision,
        operations: preview.operations,
        conflicts: preview.conflicts,
        canApply: preview.canApply,
        expiresAt: preview.expiresAt,
        persisted: false,
      });
    }),
  );

  server.registerTool(
    'lantern_workflow_batch_apply',
    {
      title: '确认应用技能与模板批量变更',
      description:
        '按预览 revision 和显式 confirm=true 应用无冲突批次。应用前重新计算当前状态；若技能 hash、模板内容或冲突集合变化就拒绝。失败会返回已完成回执和未完成部分，不伪装成全部成功。',
      inputSchema: {
        previewId: z.string().uuid(),
        previewRevision: z.string().min(1).max(120),
        confirm: z.literal(true),
        idempotencyKey: z.string().min(1).max(120),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ previewId, previewRevision, confirm, idempotencyKey }) => {
      const duplicate = workflowApplied.get(idempotencyKey);
      if (duplicate) return toolResult({ ...duplicate, duplicate: true });
      const preview = workflowPreviews.get(previewId);
      if (!preview || Date.parse(preview.expiresAt) <= Date.now()) {
        throw new BridgeError('批量变更预览不存在或已过期，请重新预览', 404);
      }
      if (preview.previewRevision !== previewRevision) {
        throw new BridgeError('批量预览 revision 不匹配', 409);
      }
      const current = await buildWorkflowPreview(preview.input);
      if (current.previewRevision !== preview.previewRevision) {
        throw new BridgeError('技能、模板或冲突集合在预览后发生变化，请重新预览', 409, {
          previousRevision: preview.previewRevision,
          currentRevision: current.previewRevision,
          conflicts: current.conflicts,
        });
      }
      if (!preview.canApply) {
        throw new BridgeError('批量预览仍包含冲突，不能应用', 409, {
          conflicts: preview.conflicts,
        });
      }
      const receipts = [];
      let index = 0;
      try {
        for (const operation of preview.operations) {
          index = operation.index;
          if (operation.action === 'noop') {
            receipts.push({ index, status: 'skipped', reason: operation.reason });
            continue;
          }
          if (operation.scope === 'skill' && operation.action === 'create') {
            const data = await apiRequest(apiBase, SKILL_API, {
              method: 'POST',
              body: { action: 'create', name: operation.name, content: operation.content },
            });
            receipts.push({
              index,
              status: 'applied',
              scope: 'skill',
              action: 'create',
              id: data.skill?.id,
              version: data.skill?.version,
            });
            continue;
          }
          if (operation.scope === 'skill' && operation.action === 'update') {
            const data = await apiRequest(apiBase, SKILL_API, {
              method: 'POST',
              body: { action: 'save', id: operation.id, patch: operation.patch },
            });
            receipts.push({
              index,
              status: 'applied',
              scope: 'skill',
              action: 'update',
              id: operation.id,
              version: data.skill?.version,
              hash: data.skill?.hash,
            });
            continue;
          }
          if (operation.scope === 'template' && operation.action === 'write-text') {
            await apiRequest(apiBase, '/__tb_templates/write-text', {
              method: 'POST',
              body: { path: operation.path, content: operation.content },
            });
          } else if (operation.scope === 'template' && operation.action === 'write-binary') {
            await apiRequest(apiBase, '/__tb_templates/write-binary', {
              method: 'POST',
              body: { path: operation.path, contentBase64: operation.contentBase64 },
            });
          } else if (operation.scope === 'template' && operation.action === 'rename') {
            await apiRequest(apiBase, '/__tb_templates/rename', {
              method: 'POST',
              body: { path: operation.path, name: operation.name },
            });
          } else if (operation.scope === 'template' && operation.action === 'delete') {
            await apiRequest(apiBase, '/__tb_templates/delete', {
              method: 'POST',
              body: { path: operation.path },
            });
          } else {
            throw new BridgeError(`未知批量操作：${operation.scope}/${operation.action}`);
          }
          receipts.push({
            index,
            status: 'applied',
            scope: 'template',
            action: operation.action,
            path: operation.path,
          });
        }
      } catch (error) {
        throw new BridgeError(
          `批量应用在第 ${index + 1} 项失败，已完成 ${receipts.filter((item) => item.status === 'applied').length} 项`,
          error instanceof BridgeError ? error.status || 500 : 500,
          {
            complete: false,
            receipts,
            failedIndex: index,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      }
      const result = {
        ok: true,
        complete: true,
        duplicate: false,
        previewRevision,
        receipts,
        applied: receipts.filter((item) => item.status === 'applied').length,
        skipped: receipts.filter((item) => item.status === 'skipped').length,
      };
      workflowPreviews.delete(previewId);
      workflowApplied.set(idempotencyKey, result);
      trimMemory(workflowApplied);
      return toolResult(result);
    }),
  );

  server.registerTool(
    'lantern_todos',
    {
      title: '管理 Lantern 待办',
      description:
        '读取、创建、增量更新或删除当前空间的待办事项。与 Codex 临时任务清单不同，操作的是 Lantern 待办数据；写入仍经过 Lantern 的日期、状态、优先级和任务关联校验。',
      inputSchema: {
        action: z.enum(['list', 'create', 'update', 'delete']),
        id: z.string().max(64).optional(),
        ids: z.array(z.string().max(64)).max(100).optional(),
        item: z.record(z.string(), z.unknown()).optional(),
        items: z.array(z.record(z.string(), z.unknown())).max(100).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ action, id, ids, item, items }) => {
      if (action === 'list') return toolResult(await apiRequest(apiBase, '/__tb_todos'));
      if (action === 'create') {
        const rows = items || (item ? [item] : []);
        if (!rows.length) throw new BridgeError('创建待办需要 item 或 items');
        return toolResult(
          await apiRequest(apiBase, '/__tb_todos', {
            method: 'POST',
            body: { items: rows, mode: 'ai' },
          }),
        );
      }
      if (action === 'update') {
        if (!id && !item?.id) throw new BridgeError('更新待办需要 id');
        return toolResult(
          await apiRequest(apiBase, '/__tb_todos', {
            method: 'PUT',
            body: { ...(item || {}), id: id || item?.id },
          }),
        );
      }
      const removeIds = ids || (id ? [id] : []);
      if (!removeIds.length) throw new BridgeError('删除待办需要 id 或 ids');
      return toolResult(
        await apiRequest(apiBase, '/__tb_todos', {
          method: 'DELETE',
          body: { ids: removeIds },
        }),
      );
    }),
  );

  server.registerTool(
    'lantern_tasks',
    {
      title: '管理 Lantern 任务',
      description:
        '读取、创建、增量更新或删除当前空间的任务管理记录，保留任务状态、优先级、计划日期和待办关联语义。',
      inputSchema: {
        action: z.enum(['list', 'create', 'update', 'delete']),
        id: z.string().max(64).optional(),
        ids: z.array(z.string().max(64)).max(100).optional(),
        item: z.record(z.string(), z.unknown()).optional(),
        items: z.array(z.record(z.string(), z.unknown())).max(100).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ action, id, ids, item, items }) => {
      if (action === 'list') return toolResult(await apiRequest(apiBase, '/__tb_tasks'));
      if (action === 'create') {
        const rows = items || (item ? [item] : []);
        if (!rows.length) throw new BridgeError('创建任务需要 item 或 items');
        return toolResult(
          await apiRequest(apiBase, '/__tb_tasks', {
            method: 'POST',
            body: { items: rows, mode: 'ai' },
          }),
        );
      }
      if (action === 'update') {
        if (!id && !item?.id) throw new BridgeError('更新任务需要 id');
        return toolResult(
          await apiRequest(apiBase, '/__tb_tasks', {
            method: 'PUT',
            body: { ...(item || {}), id: id || item?.id },
          }),
        );
      }
      const removeIds = ids || (id ? [id] : []);
      if (!removeIds.length) throw new BridgeError('删除任务需要 id 或 ids');
      return toolResult(
        await apiRequest(apiBase, '/__tb_tasks', {
          method: 'DELETE',
          body: { ids: removeIds },
        }),
      );
    }),
  );

  server.registerTool(
    'lantern_pm_records',
    {
      title: '管理本地项目四类记录',
      description:
        '读取、创建、更新或删除当前空间的项目、迭代、需求与缺陷记录，真实 ID 和关系由 Lantern 校验。批量改挂项目、迭代或需求请使用 preview 后再确认 apply；这里的缺陷是本地看板，不是外部缺陷提交。',
      inputSchema: {
        action: z.enum(['list', 'create', 'update', 'delete', 'batch_preview', 'batch_apply']),
        entity: z.enum(['projects', 'iterations', 'requirements', 'bugs']).optional(),
        id: z.string().max(64).optional(),
        ids: z.array(z.string().max(64)).max(200).optional(),
        item: z.record(z.string(), z.unknown()).optional(),
        items: z.array(z.record(z.string(), z.unknown())).max(200).optional(),
        updates: z
          .array(
            z.object({
              entity: z.enum(['projects', 'iterations', 'requirements', 'bugs']),
              id: z.string().max(64),
              patch: z.record(z.string(), z.unknown()),
            }),
          )
          .max(200)
          .optional(),
        deletes: z
          .array(
            z.object({
              entity: z.enum(['projects', 'iterations', 'requirements', 'bugs']),
              ids: z.array(z.string().max(64)).min(1).max(200),
            }),
          )
          .max(200)
          .optional(),
        previewRevision: z.string().max(80).optional(),
        confirm: z.boolean().optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async (args) => {
      const { action, entity, id, ids, item, items, updates, deletes, previewRevision, confirm } =
        args;
      if (action === 'list') return toolResult(await apiRequest(apiBase, '/__tb_pm'));
      if (action === 'batch_preview' || action === 'batch_apply') {
        const route = action === 'batch_preview' ? '/batch/preview' : '/batch/apply';
        return toolResult(
          await apiRequest(apiBase, `/__tb_pm${route}`, {
            method: 'POST',
            body: {
              updates: updates || [],
              deletes: deletes || [],
              ...(previewRevision ? { previewRevision } : {}),
              ...(confirm ? { confirm } : {}),
            },
          }),
        );
      }
      if (!entity) throw new BridgeError('该操作需要 entity');
      if (action === 'create') {
        const rows = items || (item ? [item] : []);
        if (!rows.length) throw new BridgeError('创建记录需要 item 或 items');
        return toolResult(
          await apiRequest(apiBase, '/__tb_pm', {
            method: 'POST',
            body: { entity, items: rows },
          }),
        );
      }
      if (action === 'update') {
        if (!id && !item?.id) throw new BridgeError('更新记录需要 id');
        return toolResult(
          await apiRequest(apiBase, '/__tb_pm', {
            method: 'PUT',
            body: { ...(item || {}), entity, id: id || item?.id },
          }),
        );
      }
      const removeIds = ids || (id ? [id] : []);
      if (!removeIds.length) throw new BridgeError('删除记录需要 id 或 ids');
      return toolResult(
        await apiRequest(apiBase, '/__tb_pm', {
          method: 'DELETE',
          body: { entity, ids: removeIds },
        }),
      );
    }),
  );

  server.registerTool(
    'lantern_life_records',
    {
      title: '管理人生管理六类记录',
      description:
        '读取、创建、更新或删除当前空间的 KR 待办、KR 任务、Objective、OKR 复盘、年度计划与人生阶段。关系联动与合法状态由 Lantern 服务校验，不直接修改业务 JSON。',
      inputSchema: {
        action: z.enum(['list', 'create', 'update', 'delete']),
        entity: z.enum(['krTodos', 'krTasks', 'objectives', 'reviews', 'yearPlans', 'stages']),
        id: z.string().max(64).optional(),
        ids: z.array(z.string().max(64)).max(200).optional(),
        item: z.record(z.string(), z.unknown()).optional(),
        items: z.array(z.record(z.string(), z.unknown())).max(200).optional(),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ action, entity, id, ids, item, items }) => {
      if (action === 'list') return toolResult(await apiRequest(apiBase, '/__tb_life'));
      if (action === 'create') {
        const rows = items || (item ? [item] : []);
        if (!rows.length) throw new BridgeError('创建记录需要 item 或 items');
        return toolResult(
          await apiRequest(apiBase, '/__tb_life', {
            method: 'POST',
            body: { entity, items: rows },
          }),
        );
      }
      if (action === 'update') {
        if (!id && !item?.id) throw new BridgeError('更新记录需要 id');
        return toolResult(
          await apiRequest(apiBase, '/__tb_life', {
            method: 'PUT',
            body: { ...(item || {}), entity, id: id || item?.id },
          }),
        );
      }
      const removeIds = ids || (id ? [id] : []);
      if (!removeIds.length) throw new BridgeError('删除记录需要 id 或 ids');
      return toolResult(
        await apiRequest(apiBase, '/__tb_life', {
          method: 'DELETE',
          body: { entity, ids: removeIds },
        }),
      );
    }),
  );

  server.registerTool(
    'lantern_life_plan_review',
    {
      title: '审阅年度计划与 OKR 关系',
      description:
        '读取真实年度计划、Objective、KR 任务、KR 待办和复盘，检查孤立 Objective、年度不一致、复盘缺失和任务分布，返回可审阅的联动草案材料；只读，不代替应用修改。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => {
      const data = await apiRequest(apiBase, '/__tb_life');
      const yearPlans = data.yearPlans || [];
      const objectives = data.objectives || [];
      const krTasks = data.krTasks || [];
      const krTodos = data.krTodos || [];
      const reviews = data.reviews || [];
      const yearByPlan = new Map(yearPlans.map((plan) => [plan.id, plan.yearCycle || '']));
      const issues = [];
      const plans = yearPlans.map((plan) => {
        const linked = objectives.filter(
          (objective) =>
            objective.yearPlanId === plan.id ||
            (Array.isArray(plan.objectiveIds) && plan.objectiveIds.includes(objective.id)),
        );
        for (const objective of linked) {
          if (
            objective.yearPlanId &&
            plan.yearCycle &&
            objective.yearCycle &&
            objective.yearCycle !== plan.yearCycle
          ) {
            issues.push({
              code: 'YEAR_MISMATCH',
              objectiveId: objective.id,
              yearPlanId: plan.id,
              message: 'Objective 年度周期与年度计划不一致',
            });
          }
        }
        return {
          id: plan.id,
          title: plan.title,
          status: plan.status,
          yearCycle: plan.yearCycle || '',
          linkedObjectives: linked.map((objective) => ({
            id: objective.id,
            title: objective.title,
            status: objective.status,
            krTaskCount: krTasks.filter((item) => item.objectiveId === objective.id).length,
            krTodoCount: krTodos.filter((item) => item.objectiveId === objective.id).length,
            reviewCount: reviews.filter((item) => item.objectiveId === objective.id).length,
          })),
        };
      });
      for (const objective of objectives) {
        if (objective.yearPlanId && !yearByPlan.has(objective.yearPlanId)) {
          issues.push({
            code: 'ORPHAN_OBJECTIVE',
            objectiveId: objective.id,
            message: 'Objective 指向不存在的年度计划',
          });
        }
        if (!reviews.some((review) => review.objectiveId === objective.id)) {
          issues.push({
            code: 'REVIEW_MISSING',
            objectiveId: objective.id,
            message: 'Objective 尚无 OKR 复盘',
          });
        }
      }
      return toolResult({
        ok: true,
        plans,
        unlinkedObjectives: objectives.filter((objective) => !objective.yearPlanId),
        counts: {
          yearPlans: yearPlans.length,
          objectives: objectives.length,
          krTasks: krTasks.length,
          krTodos: krTodos.length,
          reviews: reviews.length,
        },
        issues,
        revision: crypto
          .createHash('sha256')
          .update(JSON.stringify([yearPlans, objectives, krTasks, krTodos, reviews]))
          .digest('hex'),
        readOnly: true,
      });
    }),
  );

  server.registerTool(
    'lantern_report_context',
    {
      title: '汇总工作汇报真实材料',
      description:
        '按日报/周报/月报或自定义 from/to 读取待办、任务、测试统计和用例执行统计。每个来源明确标记 ok、empty 或 missing，缺失读取不会伪装成零记录；返回 contextRevision 供预览。',
      inputSchema: {
        kind: z.enum(['day', 'week', 'month']).optional(),
        from: z.string().max(10).optional(),
        to: z.string().max(10).optional(),
        sources: z
          .array(z.enum(['todos', 'tasks', 'testStats', 'caseExec']))
          .min(1)
          .optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protectedTool(async (input) => {
      const period = reportDateRange(input);
      const selected = input.sources?.length
        ? [...new Set(input.sources)]
        : ['todos', 'tasks', 'testStats', 'caseExec'];
      const statuses = {};
      await Promise.all(
        selected.map(async (source) => {
          try {
            const data = await apiRequest(apiBase, REPORT_SOURCE_ROUTES[source]);
            const all = Array.isArray(data.items) ? data.items : [];
            const items = all
              .filter((item) => reportItemInRange(source, item, period.from, period.to))
              .slice(0, 500);
            statuses[source] = {
              selected: true,
              label: REPORT_SOURCE_LABELS[source],
              status: items.length ? 'ok' : 'empty',
              count: items.length,
              totalBeforeRange: all.length,
              items,
              error: '',
            };
          } catch (error) {
            statuses[source] = {
              selected: true,
              label: REPORT_SOURCE_LABELS[source],
              status: 'missing',
              count: 0,
              items: [],
              error: error instanceof Error ? error.message : String(error),
            };
          }
        }),
      );
      const contextRevision = crypto
        .createHash('sha256')
        .update(JSON.stringify([period, selected, statuses]))
        .digest('hex');
      const context = {
        period,
        selectedSources: selected,
        sources: statuses,
        contextRevision,
        missingSources: selected.filter((source) => statuses[source].status === 'missing'),
        createdAt: new Date().toISOString(),
      };
      reportContexts.set(contextRevision, context);
      while (reportContexts.size > 50) reportContexts.delete(reportContexts.keys().next().value);
      return toolResult({
        ok: true,
        ...context,
        materialMarkdown: [
          `## 本期工作数据`,
          '',
          `区间：${period.from} ~ ${period.to}（${period.label}）`,
          '',
          ...selected.map((source) => reportSourceMarkdown(source, statuses[source])),
        ].join('\n'),
      });
    }),
  );

  server.registerTool(
    'lantern_report_preview',
    {
      title: '预览工作汇报选材与正文',
      description:
        '基于真实 contextRevision 选择来源，生成确定性材料预览；可传入模型整理后的 draft。明确列出缺失来源和本期零记录，不写文件。',
      inputSchema: {
        contextRevision: z.string().min(1).max(80),
        selectedSources: z
          .array(z.enum(['todos', 'tasks', 'testStats', 'caseExec']))
          .min(1)
          .optional(),
        draft: z.string().max(800_000).optional(),
        fileName: z.string().max(200).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    protectedTool(async ({ contextRevision, selectedSources, draft, fileName }) => {
      const context = reportContexts.get(contextRevision);
      if (!context) throw new BridgeError('汇报上下文不存在或已失效，请重新读取材料', 404);
      const selected = selectedSources?.length
        ? [...new Set(selectedSources)]
        : context.selectedSources;
      const invalid = selected.find((source) => !context.sources[source]);
      if (invalid) throw new BridgeError(`来源 ${invalid} 不在本次上下文中`);
      const material = selected
        .map((source) => reportSourceMarkdown(source, context.sources[source]))
        .join('\n');
      const content =
        String(draft || '').trim() ||
        [
          `# 工作汇报`,
          '',
          `区间：${context.period.from} ~ ${context.period.to}`,
          '',
          '## 本期材料',
          '',
          material,
        ].join('\n');
      const gaps = selected
        .map((source) => ({
          source,
          label: REPORT_SOURCE_LABELS[source],
          status: context.sources[source].status,
          error: context.sources[source].error || '',
        }))
        .filter((item) => item.status !== 'ok');
      const previewRevision = crypto
        .createHash('sha256')
        .update(JSON.stringify([contextRevision, selected, content, fileName || '']))
        .digest('hex');
      reportPreviews.set(previewRevision, {
        previewRevision,
        contextRevision,
        period: context.period,
        selectedSources: selected,
        content,
        materialMarkdown: material,
        gaps,
        fileName: fileName || '',
        createdAt: new Date().toISOString(),
      });
      while (reportPreviews.size > 50) reportPreviews.delete(reportPreviews.keys().next().value);
      return toolResult({
        ok: true,
        previewRevision,
        period: context.period,
        selectedSources: selected,
        content,
        materialMarkdown: material,
        gaps,
        fileName: fileName || `${context.period.label.replace(/[（）()]/g, '-')}.md`,
        persisted: false,
      });
    }),
  );

  server.registerTool(
    'lantern_report_archive',
    {
      title: '确认归档工作汇报',
      description:
        '把已预览正文写入当前空间工作汇报目录。必须提供 previewRevision、expectedRevision（新文件 new）和 confirm=true；幂等键避免重复归档。',
      inputSchema: {
        previewRevision: z.string().min(1).max(80),
        kind: z.enum(['day', 'week', 'month']),
        fileName: z.string().min(1).max(200),
        expectedRevision: z.string().min(1).max(80),
        confirm: z.literal(true),
        idempotencyKey: z.string().min(1).max(120),
      },
      annotations: { destructiveHint: true },
    },
    protectedTool(
      async ({ previewRevision, kind, fileName, expectedRevision, confirm, idempotencyKey }) => {
        const preview = reportPreviews.get(previewRevision);
        if (!preview) throw new BridgeError('汇报预览不存在或已失效，请重新预览', 404);
        return toolResult(
          await apiRequest(apiBase, '/__tb_reports/archive', {
            method: 'POST',
            body: {
              kind,
              name: fileName,
              content: preview.content,
              expectedRevision,
              confirm,
              idempotencyKey,
            },
          }),
        );
      },
    ),
  );

  server.registerTool(
    'lantern_defect_templates',
    {
      title: '列出缺陷规则',
      description: '列出当前空间保存的缺陷规则及当前选中模板。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => toolResult(await apiRequest(apiBase, DEFECT_API + '/templates'))),
  );
  server.registerTool(
    'lantern_defect_adapters',
    {
      title: '查看外部缺陷适配器',
      description:
        '返回 JIRA、禅道与通用 MCP 缺陷适配器的凭据引用、只读字段识别和显式提交边界；不返回任何凭据。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => toolResult(await apiRequest(apiBase, DEFECT_API + '/adapters'))),
  );
  server.registerTool(
    'lantern_defect_rule_inspect',
    {
      title: '识别缺陷目标字段',
      description:
        '只读识别腾讯文档、JIRA、禅道或通用 MCP 缺陷目标字段。JIRA / 禅道凭据只能传 tokenRef、emailRef、passwordRef 等 env:/secret: 引用；通用 MCP 复用已连接工具并通过 inspectTool 读取字段，不执行提交。',
      inputSchema: {
        url: z.string(),
        sheetId: z.string().optional(),
        adapterOptions: z.record(z.string(), z.unknown()).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, DEFECT_API + '/inspect', {
          method: 'POST',
          body: args,
          timeoutMs: 90_000,
        }),
      ),
    ),
  );
  server.registerTool(
    'lantern_defect_rule_save',
    {
      title: '新建或修改缺陷规则',
      description:
        '保存缺陷规则的入口、字段映射、填写口径、默认值、必填状态和迭代配置。字段 ID 必须来自 inspect 或已有规则。',
      inputSchema: {
        id: z.string().optional().describe('为空时新建规则'),
        name: z.string().min(1),
        url: z.string().optional(),
        sheetId: z.string().optional(),
        template: z.string().optional(),
        mapping: z
          .array(
            z.object({
              id: z.string(),
              label: z.string(),
              required: z.boolean().optional(),
              source: z.enum(['remote', 'manual']).optional(),
              rule: z.string().optional(),
              kind: z
                .enum(['text', 'number', 'option', 'bool', 'reference', 'image', 'attachment'])
                .optional(),
              multiple: z.boolean().optional(),
              options: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
              optionLabels: z.record(z.string(), z.string()).optional(),
              hiddenOptions: z.array(z.string()).optional(),
              defaultValue: z.unknown().optional(),
            }),
          )
          .min(1),
        iterations: z.array(z.string()).optional(),
        iteration: z.string().optional(),
        adapterOptions: z.record(z.string(), z.unknown()).optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, DEFECT_API + '/rules/save', {
          method: 'POST',
          body: args,
          timeoutMs: 90_000,
        }),
      ),
    ),
  );
  server.registerTool(
    'lantern_defect_rule_delete',
    {
      title: '删除缺陷规则',
      description: '删除指定缺陷规则；若删除当前选中规则，Lantern 会自动切换到剩余第一条。',
      inputSchema: { id: z.string() },
      annotations: { destructiveHint: true },
    },
    protectedTool(async ({ id }) =>
      toolResult(
        await apiRequest(apiBase, DEFECT_API + '/rules/delete', {
          method: 'POST',
          body: { id },
        }),
      ),
    ),
  );
  server.registerTool(
    'lantern_defect_drafts',
    {
      title: '列出缺陷草稿',
      description: '列出当前空间保存的缺陷草稿及提交状态，避免重复生成或遗漏待核验回执。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () => toolResult(await apiRequest(apiBase, DEFECT_API + '/drafts'))),
  );
  server.registerTool(
    'lantern_defect_template_select',
    {
      title: '选择缺陷规则',
      description: '按模板 ID 选择缺陷目标和规则。返回该模板最新上下文，切换后重新生成草稿。',
      inputSchema: { id: z.string() },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, DEFECT_API + '/select-template', {
          method: 'POST',
          body: args,
          timeoutMs: 90_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_defect_context',
    {
      title: '读取缺陷提交上下文',
      description:
        '读取当前空间已配置的缺陷目标、模板、所属迭代、字段、可用选项和字段默认值。发现未配置时请在 Lantern 的缺陷提交页面设置。',
      annotations: { readOnlyHint: true },
    },
    protectedTool(async () =>
      toolResult(await apiRequest(apiBase, DEFECT_API + '/context', { timeoutMs: 90_000 })),
    ),
  );

  server.registerTool(
    'lantern_defect_draft_save',
    {
      title: '保存缺陷草稿',
      description:
        '按上下文字段 ID 保存草稿，返回缺失项、预览和版本。未传入的字段会使用规则默认值；选项和关联值使用实际 ID，图片值使用 image ID 数组。',
      inputSchema: {
        contextRevision: z.string(),
        id: z.string().optional(),
        revision: z.string().optional(),
        values: z.record(
          z.string(),
          z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
        ),
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, DEFECT_API + '/draft', {
          method: 'POST',
          body: args,
          timeoutMs: 90_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_defect_submit',
    {
      title: '提交已确认的缺陷',
      description:
        '用户明确要求最终提交（如「提个缺陷」「提交缺陷」）或确认草稿后调用。纯生成、预览草稿请求不得调用。使用保存草稿返回的 ID 和版本。',
      inputSchema: { id: z.string(), revision: z.string() },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    protectedTool(async (args) =>
      toolResult(
        await apiRequest(apiBase, DEFECT_API + '/submit', {
          method: 'POST',
          body: args,
          timeoutMs: 110_000,
        }),
      ),
    ),
  );

  server.registerTool(
    'lantern_defect_receipt',
    {
      title: '核验缺陷提交回执',
      description: '按草稿 ID 查询状态。有远端记录 ID 时回读并更新本地回执。',
      inputSchema: { id: z.string() },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    protectedTool(async ({ id }) =>
      toolResult(await apiRequest(apiBase, DEFECT_API + '/receipt?id=' + encodeURIComponent(id))),
    ),
  );

  return server;
}

/**
 * @param {{ dataRoot: string, url?: string, port?: number }} opts
 */
export async function runLanternMcpServer(opts) {
  const lifecycle = await ensureLanternApi(opts);
  const packageJson = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  const server = createLanternMcpServer({
    apiBase: lifecycle.apiBase,
    version: String(packageJson.version || '0.0.0'),
  });
  const transport = new StdioServerTransport();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await server.close().catch(() => undefined);
    if (lifecycle.localServer) {
      await new Promise((resolve) => lifecycle.localServer.close(() => resolve(undefined)));
    }
  };
  process.once('SIGINT', () => void close().finally(() => process.exit(0)));
  process.once('SIGTERM', () => void close().finally(() => process.exit(0)));
  process.stdin.once('end', () => void close());
  await server.connect(transport);
  process.stderr.write(
    `Lantern MCP ready (api=${lifecycle.apiBase}, embeddedService=${Boolean(
      lifecycle.localServer,
    )})\n`,
  );
}

export { ensureLanternApi, parseBridgeArgs };

const modulePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(modulePath)) {
  const options = parseBridgeArgs(process.argv.slice(2));
  runLanternMcpServer(options).catch((error) => {
    process.stderr.write(`Lantern MCP error: ${error instanceof Error ? error.message : error}\n`);
    process.exit(1);
  });
}
