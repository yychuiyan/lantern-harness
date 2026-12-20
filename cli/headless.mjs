/**
 * headless-runner：无浏览器补全；可选本机工具循环（fs 只读子集）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { publicSpacePath } from '../builtin/session/space-context.mjs';
import {
  spaceConfigFile,
  spaceLocalFile,
  META_DIR,
  META_DIR_LEGACY,
} from '../builtin/session/space-layout.mjs';
import { prepareSpacesRoot } from './server.mjs';
import { getGlobalModelsPath } from './user-config.mjs';
import { readSpaceAccess, resolveAgentPolicy } from './agent-policy.mjs';
import { resolveProviderApiKey } from '../builtin/model/secret-store.mjs';
import { guardCredentialExecution } from '../lh-plugins/credential-governance/service.mjs';
import {
  normalizeModelProviderType,
  ollamaOpenAIBaseURL,
  OPENAI_COMPATIBLE_PROVIDER_TYPE,
} from '../builtin/model/ollama.mjs';

function readJson(fp, fallback) {
  try {
    if (!fs.existsSync(fp)) return fallback;
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch {
    return fallback;
  }
}

function loadDotEnv(root) {
  const out = {};
  try {
    const fp = path.join(root, '.env');
    if (!fs.existsSync(fp)) return out;
    for (const line of fs.readFileSync(fp, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const i = t.indexOf('=');
      if (i <= 0) continue;
      const key = t.slice(0, i).trim();
      let val = t.slice(i + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      out[key] = val;
    }
  } catch {
    // ignore
  }
  return out;
}

/**
 * @param {string} dataRoot 池根（公共空间位于其下）
 * @returns {{ baseURL: string, apiKey: string, model: string, providerType: string, dataRoot: string, access: string }}
 */
export function loadHeadlessSettings(dataRoot) {
  const root = publicSpacePath(prepareSpacesRoot(dataRoot));
  const defaults = readJson(spaceConfigFile(root, 'app.defaults.json'), {});
  const local = readJson(spaceLocalFile(root, 'app.config.json'), {});
  const global = readJson(getGlobalModelsPath(), {});
  const model = { ...(defaults.model || {}), ...(local.model || {}), ...(global || {}) };
  const providers = Array.isArray(global?.providers)
    ? global.providers
    : Array.isArray(local.model?.providers)
      ? local.model.providers
      : Array.isArray(defaults.model?.providers)
        ? defaults.model.providers
        : [];
  const activeId = global?.activeId || local.model?.activeId || defaults.model?.activeId || '';
  const active = providers.find((p) => p && p.id === activeId) || providers[0] || null;
  const providerType = normalizeModelProviderType(active?.providerType);
  const env = loadDotEnv(root);
  const runtimeEnv = { ...process.env, ...env };
  const apiKey =
    providerType === OPENAI_COMPATIBLE_PROVIDER_TYPE
      ? String(
          runtimeEnv.TW_API_KEY || resolveProviderApiKey(active, runtimeEnv) || model.apiKey || '',
        ).trim()
      : '';
  const rawBaseURL = String(active?.baseURL || model.baseURL || '').trim();
  const baseURL =
    providerType === 'ollama' ? ollamaOpenAIBaseURL(rawBaseURL || undefined) : rawBaseURL;
  const modelId = String(active?.model || model.model || '').trim();
  if (!baseURL || !modelId) {
    throw new Error(
      '未配置模型：请在设置页填写提供商，或写入 ~/.config/lantern-harness/models.json',
    );
  }
  if (providerType !== 'ollama' && !apiKey) {
    throw new Error('未配置 API Key：请设置 TW_API_KEY 或写入提供商 apiKey');
  }
  const access = resolveAgentPolicy({
    configAccess: readSpaceAccess(local, defaults),
    defaultAccess: 'readonly',
    defaultToolProfile: 'none',
  }).access;
  return { baseURL, apiKey, model: modelId, providerType, dataRoot: root, access };
}

const HEADLESS_FS_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'fs_list',
      description: 'List files in a directory under the workspace (relative path).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative directory (default ".")' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fs_read',
      description: 'Read a UTF-8 text file under the workspace (max 200KB).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fs_glob',
      description: 'Find files by glob-like suffix filter under workspace (e.g. **/*.ts).',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
        },
        required: ['pattern'],
      },
    },
  },
];

const HEADLESS_LANTERN_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'lantern_domain_read',
      description:
        'Read current-space Lantern domain data through the local service: todos, tasks, pm, life, knowledge, or reports.',
      parameters: {
        type: 'object',
        properties: {
          resource: {
            type: 'string',
            enum: ['todos', 'tasks', 'pm', 'life', 'knowledge', 'reports'],
          },
          query: { type: 'string' },
          kind: { type: 'string', enum: ['day', 'week', 'month'] },
        },
        required: ['resource'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'lantern_domain_write',
      description:
        'Create, incrementally update, or delete a Lantern todo, task, project entity, or life record through validated local APIs. Requires an approved non-readonly tool profile.',
      parameters: {
        type: 'object',
        properties: {
          resource: { type: 'string', enum: ['todos', 'tasks', 'pm', 'life'] },
          operation: { type: 'string', enum: ['create', 'update', 'delete'] },
          entity: { type: 'string' },
          id: { type: 'string' },
          ids: { type: 'array', items: { type: 'string' } },
          item: { type: 'object' },
          items: { type: 'array', items: { type: 'object' } },
        },
        required: ['resource', 'operation'],
      },
    },
  },
];

function resolveUnderRoot(root, rel) {
  const base = path.resolve(root);
  const abs = path.resolve(base, String(rel || '.').replace(/^\//, ''));
  if (abs !== base && !abs.startsWith(base + path.sep)) {
    throw new Error(`path escapes workspace: ${rel}`);
  }
  return abs;
}

function walkFiles(dir, acc, limit) {
  if (acc.length >= limit) return;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (acc.length >= limit) return;
    if (
      ent.name === 'node_modules' ||
      ent.name === '.git' ||
      ent.name === META_DIR ||
      ent.name === META_DIR_LEGACY ||
      ent.name === '.local'
    ) {
      continue;
    }
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(abs, acc, limit);
    else if (ent.isFile()) acc.push(abs);
  }
}

/**
 * @param {string} workspaceRoot
 * @param {string} name
 * @param {string} argsJson
 * @param {{ access?: string, toolProfile?: string, lanternApiBase?: string }} [options]
 */
export async function runHeadlessTool(workspaceRoot, name, argsJson, options = {}) {
  let args = {};
  try {
    args = JSON.parse(argsJson || '{}');
  } catch {
    return JSON.stringify({ ok: false, error: 'invalid JSON arguments' });
  }
  try {
    const profile = String(options.toolProfile || 'fs-readonly');
    const allowsFs = profile !== 'none' && profile.startsWith('fs');
    const allowsLanternRead = profile === 'lantern-readonly' || profile === 'lantern';
    const allowsLanternWrite =
      profile === 'lantern' && String(options.access || 'readonly') !== 'readonly';
    const fsTool = name === 'fs_list' || name === 'fs_read' || name === 'fs_glob';
    if (fsTool && !allowsFs) {
      return JSON.stringify({ ok: false, error: `tool ${name} is disabled by tool profile` });
    }
    if (name === 'lantern_domain_read' && !allowsLanternRead) {
      return JSON.stringify({ ok: false, error: `tool ${name} is disabled by tool profile` });
    }
    if (name === 'lantern_domain_write' && !allowsLanternWrite) {
      return JSON.stringify({
        ok: false,
        error: 'lantern_domain_write requires toolProfile=lantern and non-readonly access',
      });
    }
    if (name === 'fs_list') {
      const abs = resolveUnderRoot(workspaceRoot, args.path || '.');
      const names = fs.readdirSync(abs).slice(0, 200);
      return JSON.stringify({ ok: true, path: args.path || '.', entries: names });
    }
    if (name === 'fs_read') {
      const rel = String(args.path ?? '').trim();
      if (!rel) return JSON.stringify({ ok: false, error: 'path is required' });
      const abs = resolveUnderRoot(workspaceRoot, rel);
      const st = fs.statSync(abs);
      if (!st.isFile()) return JSON.stringify({ ok: false, error: 'not a file' });
      if (st.size > 200 * 1024)
        return JSON.stringify({ ok: false, error: 'file too large (>200KB)' });
      const text = fs.readFileSync(abs, 'utf8');
      return JSON.stringify({ ok: true, path: rel, content: text });
    }
    if (name === 'fs_glob') {
      const pattern = String(args.pattern ?? '').trim();
      if (!pattern) return JSON.stringify({ ok: false, error: 'pattern is required' });
      const suffix = pattern.includes('*')
        ? pattern.replace(/^\*\*\//, '').replace(/^\*/, '')
        : pattern;
      const files = [];
      walkFiles(workspaceRoot, files, 400);
      const hits = files
        .filter((f) =>
          suffix.startsWith('.') ? f.endsWith(suffix) : f.includes(suffix.replace(/^\*\./, '.')),
        )
        .slice(0, 80)
        .map((f) => path.relative(workspaceRoot, f));
      return JSON.stringify({ ok: true, pattern, count: hits.length, files: hits });
    }
    if (name === 'lantern_domain_read' || name === 'lantern_domain_write') {
      const apiBase = String(
        options.lanternApiBase || process.env.LANTERN_API_BASE || 'http://127.0.0.1:4321',
      ).replace(/\/+$/, '');
      const request = async (route, method = 'GET', body) => {
        const response = await fetch(`${apiBase}${route}`, {
          method,
          headers: body === undefined ? undefined : { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        });
        const data = await response.json().catch(() => null);
        if (!response.ok || data?.ok === false) {
          return {
            ok: false,
            error: data?.error || `Lantern 本地服务返回 HTTP ${response.status}`,
            code: data?.code,
          };
        }
        return data ?? { ok: true };
      };
      if (name === 'lantern_domain_read') {
        const resource = String(args.resource || '');
        if (resource === 'todos') return JSON.stringify(await request('/__tb_todos'));
        if (resource === 'tasks') return JSON.stringify(await request('/__tb_tasks'));
        if (resource === 'pm') return JSON.stringify(await request('/__tb_pm'));
        if (resource === 'life') return JSON.stringify(await request('/__tb_life'));
        if (resource === 'knowledge') {
          return JSON.stringify(
            await request('/__tb_kb/mcp/search', 'POST', {
              query: String(args.query || ''),
              limit: 20,
            }),
          );
        }
        if (resource === 'reports') {
          const kind = ['day', 'week', 'month'].includes(args.kind) ? args.kind : 'day';
          return JSON.stringify(
            await request(`/__tb_reports/list?kind=${encodeURIComponent(kind)}`),
          );
        }
        return JSON.stringify({ ok: false, error: `unknown Lantern resource: ${resource}` });
      }
      const resource = String(args.resource || '');
      const operation = String(args.operation || '');
      if (!['todos', 'tasks', 'pm', 'life'].includes(resource)) {
        return JSON.stringify({ ok: false, error: `resource 不支持写入：${resource}` });
      }
      if (!['create', 'update', 'delete'].includes(operation)) {
        return JSON.stringify({ ok: false, error: `operation 不支持：${operation}` });
      }
      const route =
        resource === 'todos'
          ? '/__tb_todos'
          : resource === 'tasks'
            ? '/__tb_tasks'
            : resource === 'pm'
              ? '/__tb_pm'
              : '/__tb_life';
      if (resource === 'todos' || resource === 'tasks') {
        if (operation === 'create') {
          const items = Array.isArray(args.items) ? args.items : args.item ? [args.item] : [];
          return JSON.stringify(await request(route, 'POST', { items, mode: 'ai' }));
        }
        if (operation === 'update') {
          return JSON.stringify(
            await request(route, 'PUT', {
              ...(args.item || {}),
              id: args.id || args.item?.id,
            }),
          );
        }
        return JSON.stringify(
          await request(route, 'DELETE', {
            ids: Array.isArray(args.ids) ? args.ids : args.id ? [args.id] : [],
          }),
        );
      }
      const entity = String(args.entity || '');
      if (operation === 'create') {
        const items = Array.isArray(args.items) ? args.items : args.item ? [args.item] : [];
        return JSON.stringify(await request(route, 'POST', { entity, items }));
      }
      if (operation === 'update') {
        return JSON.stringify(
          await request(route, 'PUT', {
            ...(args.item || {}),
            entity,
            id: args.id || args.item?.id,
          }),
        );
      }
      return JSON.stringify(
        await request(route, 'DELETE', {
          entity,
          ids: Array.isArray(args.ids) ? args.ids : args.id ? [args.id] : [],
        }),
      );
    }
    return JSON.stringify({ ok: false, error: `unknown tool: ${name}` });
  } catch (e) {
    return JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
}

async function completeOnce(settings, messages, tools) {
  const url = `${settings.baseURL.replace(/\/+$/, '')}/chat/completions`;
  const body = {
    model: settings.model,
    messages,
    stream: false,
    temperature: 0.3,
    thinking: { type: 'disabled' },
  };
  if (tools?.length) body.tools = tools;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err =
      typeof data === 'object' && data && 'error' in data
        ? JSON.stringify(data.error)
        : `HTTP ${res.status}`;
    throw new Error(err);
  }
  return data?.choices?.[0]?.message ?? {};
}

/**
 * @param {{ baseURL: string, apiKey: string, model: string, dataRoot?: string, access?: string }} settings
 * @param {string} prompt
 * @param {{
 *   system?: string,
 *   tools?: boolean,
 *   toolProfile?: string,
 *   access?: string,
 *   workspace?: string,
 *   maxToolRounds?: number,
 *   lanternApiBase?: string,
 *   onTool?: (ev: { name: string, args: string, result?: string, status: string }) => void,
 *   messages?: Array<{ role: string, content?: string, tool_calls?: unknown, tool_call_id?: string }>,
 * }} [opts]
 */
export async function headlessAsk(settings, prompt, opts = {}) {
  const text = String(prompt ?? '').trim();
  if (!text && !opts.messages?.length) throw new Error('prompt 不能为空');

  const policy = resolveAgentPolicy({
    configAccess: settings.access,
    cliAccess: opts.access,
    cliToolProfile:
      opts.toolProfile !== undefined
        ? opts.toolProfile
        : opts.tools === true
          ? 'fs-readonly'
          : opts.tools === false
            ? 'none'
            : undefined,
    workspace: opts.workspace || settings.dataRoot || process.cwd(),
    defaultAccess: 'readonly',
    defaultToolProfile: 'none',
  });
  if (settings.dataRoot) {
    guardCredentialExecution(settings.dataRoot, {
      executor: 'model',
      environment: opts.credentialEnvironment || 'local',
      confirmCredentialUse: opts.confirmCredentialUse === true,
    });
  }

  const useTools = policy.toolProfile !== 'none';
  if (!useTools) {
    const messages = [];
    if (opts.system) messages.push({ role: 'system', content: String(opts.system) });
    if (opts.messages?.length) {
      messages.push(...opts.messages);
    } else {
      messages.push({ role: 'user', content: text });
    }
    const msg = await completeOnce(settings, messages, null);
    const content = msg?.content;
    return typeof content === 'string' ? content : content == null ? '' : String(content);
  }

  const workspace = path.resolve(policy.workspace || settings.dataRoot || process.cwd());
  const tools =
    policy.toolProfile === 'lantern-readonly'
      ? [...HEADLESS_FS_TOOLS, HEADLESS_LANTERN_TOOLS[0]]
      : policy.toolProfile === 'lantern'
        ? [...HEADLESS_FS_TOOLS, ...HEADLESS_LANTERN_TOOLS]
        : HEADLESS_FS_TOOLS;
  const toolNames = tools.map((item) => item.function.name).join(' / ');
  const system =
    (opts.system ? `${opts.system}\n\n` : '') +
    `你在 headless 模式，工作区：${workspace}（access=${policy.access}，toolProfile=${policy.toolProfile}）。可用工具：${toolNames}。所有写操作都必须遵守当前 access 与领域校验，完成后直接给结论。`;
  /** @type {Array<Record<string, unknown>>} */
  const messages = [{ role: 'system', content: system }];
  if (opts.messages?.length) {
    messages.push(...opts.messages.filter((m) => m.role !== 'system'));
  }
  if (text) messages.push({ role: 'user', content: text });

  const maxRounds = Math.min(Math.max(Number(opts.maxToolRounds) || 5, 1), 12);
  for (let round = 0; round < maxRounds; round++) {
    const msg = await completeOnce(settings, messages, tools);
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (calls.length) {
      messages.push({
        role: 'assistant',
        content: typeof msg.content === 'string' ? msg.content : '',
        tool_calls: calls,
      });
      for (const call of calls) {
        const name = String(call?.function?.name || '');
        const args = String(call?.function?.arguments ?? '{}');
        opts.onTool?.({ name, args, status: 'running' });
        const out = await runHeadlessTool(workspace, name, args, {
          access: policy.access,
          toolProfile: policy.toolProfile,
          lanternApiBase: opts.lanternApiBase,
        });
        opts.onTool?.({ name, args, result: out, status: 'done' });
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: out.length > 12_000 ? `${out.slice(0, 12_000)}…` : out,
        });
      }
      continue;
    }
    const content = msg?.content;
    return typeof content === 'string' ? content : content == null ? '' : String(content);
  }
  return '（工具轮次耗尽，未得到最终回答）';
}

export { HEADLESS_FS_TOOLS };
