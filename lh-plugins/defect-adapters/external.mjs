import { readModelSecret } from '../../builtin/model/secret-store.mjs';
import { mcpToolName } from '../../builtin/session/mcp-client.mjs';

export const DEFECT_ADAPTER_CONTRACT_VERSION = 1;

export const EXTERNAL_DEFECT_ADAPTERS = Object.freeze(['jira', 'zentao', 'generic-mcp']);

const CREDENTIAL_REF =
  /^(?:env:[A-Za-z_][A-Za-z0-9_]{0,127}|secret:[A-Za-z0-9][A-Za-z0-9._-]{0,119})$/;
const FIELD_ID = /^[A-Za-z0-9_.:-]{1,160}$/;
const SAFE_TOOL = /^[A-Za-z0-9_.-]{1,160}$/;

function fail(message, code = 'DEFECT_ADAPTER_INVALID', statusCode = 400) {
  throw Object.assign(new Error(message), { code, statusCode });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function httpsBase(raw, label = 'baseUrl') {
  let url;
  try {
    url = new URL(clean(raw, 2000));
  } catch {
    fail(`${label} 不合法`, 'DEFECT_ADAPTER_URL_INVALID');
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    fail(`${label} 必须是不含账号密码的 HTTPS 地址`, 'DEFECT_ADAPTER_URL_INVALID');
  }
  return url.toString().replace(/\/+$/, '');
}

function normalizeCredentialRefs(raw = {}) {
  const result = {};
  for (const key of ['tokenRef', 'emailRef', 'passwordRef']) {
    const value = clean(raw[key], 160);
    if (!value) continue;
    if (!CREDENTIAL_REF.test(value)) {
      fail(
        `${key} 必须使用 env:NAME 或 secret:name 引用，不能保存明文凭据`,
        'DEFECT_CREDENTIAL_REF_REQUIRED',
      );
    }
    result[key] = value;
  }
  return result;
}

function resolveRef(ref, options = {}) {
  if (!ref) return '';
  const reader = options.secretReader || readModelSecret;
  return clean(reader(ref, options.environment || process.env), 20_000);
}

function authHeaders(options, scheme = 'token', deps = {}) {
  const refs = normalizeCredentialRefs(options);
  const token = resolveRef(refs.tokenRef, deps);
  if (!token) fail('缺陷目标凭据未配置或引用无法解析', 'DEFECT_CREDENTIAL_MISSING', 409);
  if (scheme === 'basic') {
    const email = resolveRef(refs.emailRef, deps);
    if (!email) fail('Basic 认证需要配置 emailRef', 'DEFECT_EMAIL_REF_REQUIRED', 409);
    return {
      Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`,
    };
  }
  return {
    Authorization: scheme === 'zentao-token' ? `Token ${token}` : `Bearer ${token}`,
  };
}

async function jsonRequest(fetchImpl, url, init = {}) {
  const response = await fetchImpl(url, {
    ...init,
    headers: {
      accept: 'application/json',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    fail(
      `缺陷平台请求失败（HTTP ${response.status}）：${clean(body?.errorMessages?.join?.('; ') || body?.message || body?.error || '', 400)}`,
      'DEFECT_PLATFORM_REQUEST_FAILED',
      502,
    );
  }
  return body ?? {};
}

function normalizeRemoteField(field, index = 0) {
  const id = clean(field?.id || field?.fieldId || field?.key, 160);
  const title = clean(field?.title || field?.name || field?.label || id, 300);
  if (!FIELD_ID.test(id) || !title) return null;
  const rawKind = clean(field?.kind, 40);
  const kind = ['text', 'number', 'bool', 'option', 'reference', 'image', 'attachment'].includes(
    rawKind,
  )
    ? rawKind
    : 'text';
  const options = (Array.isArray(field?.options) ? field.options : [])
    .map((item, optionIndex) => {
      const optionId = clean(item?.id ?? item?.value ?? optionIndex, 160);
      const label = clean(item?.label ?? item?.name ?? item?.value ?? optionId, 300);
      return optionId && label ? { id: optionId, label } : null;
    })
    .filter(Boolean)
    .slice(0, 500);
  return {
    id,
    title,
    kind,
    multiple: field?.multiple === true,
    required: field?.required === true,
    options,
    description: clean(field?.description, 1000),
    index,
  };
}

export function normalizeDefectAdapterOptions(platform, raw = {}) {
  if (!EXTERNAL_DEFECT_ADAPTERS.includes(platform)) {
    fail(`外部缺陷适配器不支持：${platform}`, 'DEFECT_ADAPTER_UNSUPPORTED');
  }
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (
    Object.keys(value).some(
      (key) => /(?:password|token|secret|cookie|authorization)/i.test(key) && !/Ref$/.test(key),
    )
  ) {
    fail(
      '缺陷适配器不接受明文凭据字段；请使用 tokenRef / emailRef / passwordRef',
      'DEFECT_CREDENTIAL_REF_REQUIRED',
    );
  }
  if (platform === 'jira') {
    return {
      baseUrl: httpsBase(value.baseUrl),
      projectKey: clean(value.projectKey, 40).toUpperCase(),
      issueTypeId: clean(value.issueTypeId, 100),
      issueTypeName: clean(value.issueTypeName, 100),
      authMode: value.authMode === 'basic' ? 'basic' : 'bearer',
      ...normalizeCredentialRefs(value),
    };
  }
  if (platform === 'zentao') {
    return {
      baseUrl: httpsBase(value.baseUrl),
      productId: Math.max(1, Math.trunc(Number(value.productId) || 1)),
      moduleId: Math.max(0, Math.trunc(Number(value.moduleId) || 0)),
      ...normalizeCredentialRefs(value),
    };
  }
  const server = clean(value.server, 120);
  const inspectTool = clean(value.inspectTool, 160);
  const submitTool = clean(value.submitTool, 160);
  const receiptTool = clean(value.receiptTool, 160);
  if (!server || !SAFE_TOOL.test(server)) fail('通用 MCP 目标需要合法 server');
  if (!inspectTool || !SAFE_TOOL.test(inspectTool)) fail('通用 MCP 目标需要合法 inspectTool');
  if (!submitTool || !SAFE_TOOL.test(submitTool)) fail('通用 MCP 目标需要合法 submitTool');
  if (receiptTool && !SAFE_TOOL.test(receiptTool)) fail('receiptTool 不合法');
  if (
    Object.keys(value).some((key) => /(?:password|token|secret|cookie|authorization)/i.test(key))
  ) {
    fail(
      '通用 MCP 适配器不接受明文凭据字段；请使用 Lantern 已连接的 MCP 凭据',
      'DEFECT_CREDENTIAL_REF_REQUIRED',
    );
  }
  return {
    server,
    inspectTool,
    submitTool,
    receiptTool,
    targetRef: clean(value.targetRef, 500),
    projectRef: clean(value.projectRef, 300),
  };
}

function jiraFieldsFromMetadata(metadata, projectKey) {
  const output = [];
  const project = metadata?.projects?.find?.(
    (item) => !projectKey || String(item.key).toUpperCase() === projectKey,
  );
  const issueTypes = project?.issuetypes || [];
  for (const issueType of issueTypes) {
    for (const [id, field] of Object.entries(issueType.fields || {})) {
      output.push(
        normalizeRemoteField({
          id,
          title: field.name || id,
          required: field.required === true,
          kind:
            field.schema?.type === 'number'
              ? 'number'
              : field.allowedValues?.length
                ? 'option'
                : 'text',
          multiple: field.schema?.type === 'array',
          options: (field.allowedValues || []).map((option) => ({
            id: option.id ?? option.value ?? option.key,
            label: option.name ?? option.value ?? option.key,
          })),
        }),
      );
    }
  }
  return output.filter(Boolean);
}

function jiraFieldValue(field, value) {
  if (field.kind === 'number') {
    const number = Number(value);
    if (!Number.isFinite(number)) fail(`JIRA 字段 ${field.label} 必须是数字`);
    return number;
  }
  if (field.kind === 'bool') return value === true;
  if (field.kind === 'option' || field.kind === 'reference') {
    const values = Array.isArray(value) ? value : [value];
    const converted = values.map((item) => {
      const id = clean(item, 160);
      const option = (field.options || []).find(
        (candidate) => candidate.id === id || candidate.label === id,
      );
      return { id: option?.id || id };
    });
    return Array.isArray(value) ? converted : converted[0];
  }
  return String(value ?? '').slice(0, 32_767);
}

function createJiraAdapter(target, inputOptions = {}, deps = {}) {
  const options = normalizeDefectAdapterOptions('jira', {
    ...target,
    ...inputOptions,
  });
  if (!options.projectKey) fail('JIRA 目标需要 projectKey', 'JIRA_PROJECT_REQUIRED');
  if (!options.issueTypeId && !options.issueTypeName) {
    fail('JIRA 目标需要 issueTypeId 或 issueTypeName', 'JIRA_ISSUE_TYPE_REQUIRED');
  }
  const fetchImpl = deps.fetchImpl || fetch;
  const headers = () => authHeaders(options, options.authMode, deps);
  return {
    contractVersion: DEFECT_ADAPTER_CONTRACT_VERSION,
    platform: 'jira',
    target: {
      platform: 'jira',
      url: target.url || options.baseUrl,
      baseUrl: options.baseUrl,
      projectKey: options.projectKey,
    },
    credentialRefs: Object.fromEntries(
      ['tokenRef', 'emailRef'].filter((key) => options[key]).map((key) => [key, options[key]]),
    ),
    async inspectFields() {
      let fields = [];
      let metadata = null;
      try {
        const query = new URLSearchParams({
          projectKeys: options.projectKey,
          expand: 'projects.issuetypes.fields',
        });
        metadata = await jsonRequest(
          fetchImpl,
          `${options.baseUrl}/rest/api/2/issue/createmeta?${query}`,
          { headers: headers() },
        );
        fields = jiraFieldsFromMetadata(metadata, options.projectKey);
      } catch {
        fields = [];
      }
      if (!fields.length) {
        const raw = await jsonRequest(fetchImpl, `${options.baseUrl}/rest/api/2/field`, {
          headers: headers(),
        });
        fields = (Array.isArray(raw) ? raw : [])
          .filter((item) => item?.id && item?.name)
          .map((item, index) =>
            normalizeRemoteField(
              {
                id: item.id,
                title: item.name,
                kind:
                  item.schema?.type === 'number'
                    ? 'number'
                    : item.schema?.type === 'option'
                      ? 'option'
                      : 'text',
                multiple: item.schema?.type === 'array',
                options: [],
              },
              index,
            ),
          )
          .filter(Boolean);
      }
      return fields.slice(0, 500);
    },
    async submit(mapping, values) {
      const fields = {
        project: { key: options.projectKey },
        issuetype: options.issueTypeId
          ? { id: options.issueTypeId }
          : { name: options.issueTypeName },
      };
      for (const field of mapping) {
        if (!(field.id in values)) continue;
        fields[field.id] = jiraFieldValue(field, values[field.id]);
      }
      const created = await jsonRequest(fetchImpl, `${options.baseUrl}/rest/api/2/issue`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ fields }),
      });
      if (!created?.key) fail('JIRA 没有返回缺陷编号', 'JIRA_RECEIPT_INVALID', 502);
      return {
        recordId: clean(created.key, 160),
        number: clean(created.key, 160),
        status: 'submitted',
        submittedAt: new Date().toISOString(),
      };
    },
    async verify(recordId) {
      const key = clean(recordId, 160);
      if (!key) return { verified: false };
      const issue = await jsonRequest(
        fetchImpl,
        `${options.baseUrl}/rest/api/2/issue/${encodeURIComponent(key)}?fields=key,id`,
        { headers: headers() },
      );
      if (!issue?.key) return { verified: false };
      return {
        verified: true,
        recordId: clean(issue.key, 160),
        number: clean(issue.key, 160),
        status: 'submitted',
        verifiedAt: new Date().toISOString(),
      };
    },
  };
}

const ZENTAO_FIELDS = [
  { id: 'title', title: 'Bug 标题', kind: 'text', required: true, multiple: false, options: [] },
  { id: 'steps', title: '重现步骤', kind: 'text', required: true, multiple: false, options: [] },
  {
    id: 'type',
    title: 'Bug 类型',
    kind: 'option',
    required: false,
    multiple: false,
    options: [
      { id: 'codeerror', label: '代码错误' },
      { id: 'configerror', label: '配置相关' },
      { id: 'installerror', label: '安装部署' },
      { id: 'security', label: '安全相关' },
      { id: 'performance', label: '性能问题' },
      { id: 'standard', label: '标准规范' },
      { id: 'automation', label: '其他' },
      { id: 'designdefect', label: '设计缺陷' },
    ],
  },
  {
    id: 'severity',
    title: '严重程度',
    kind: 'option',
    required: false,
    multiple: false,
    options: [
      { id: '1', label: '1 - 致命' },
      { id: '2', label: '2 - 严重' },
      { id: '3', label: '3 - 一般' },
      { id: '4', label: '4 - 建议' },
    ],
  },
  {
    id: 'pri',
    title: '优先级',
    kind: 'option',
    required: false,
    multiple: false,
    options: [
      { id: '1', label: '1 - 最高' },
      { id: '2', label: '2 - 高' },
      { id: '3', label: '3 - 中' },
      { id: '4', label: '4 - 低' },
    ],
  },
  {
    id: 'module',
    title: '所属模块',
    kind: 'number',
    required: false,
    multiple: false,
    options: [],
  },
  {
    id: 'project',
    title: '所属项目',
    kind: 'number',
    required: false,
    multiple: false,
    options: [],
  },
  {
    id: 'execution',
    title: '所属执行',
    kind: 'number',
    required: false,
    multiple: false,
    options: [],
  },
];

function createZentaoAdapter(target, inputOptions = {}, deps = {}) {
  const options = normalizeDefectAdapterOptions('zentao', {
    ...target,
    ...inputOptions,
  });
  const fetchImpl = deps.fetchImpl || fetch;
  const headers = () => ({
    ...authHeaders(options, 'zentao-token', deps),
  });
  return {
    contractVersion: DEFECT_ADAPTER_CONTRACT_VERSION,
    platform: 'zentao',
    target: {
      platform: 'zentao',
      url: target.url || options.baseUrl,
      baseUrl: options.baseUrl,
      productId: options.productId,
    },
    credentialRefs: options.tokenRef ? { tokenRef: options.tokenRef } : {},
    async inspectFields() {
      return ZENTAO_FIELDS.map((field) => ({
        ...field,
        options: field.options.map((option) => ({ ...option })),
      }));
    },
    async submit(mapping, values) {
      const body = { module: options.moduleId || 0 };
      const allowed = new Set(ZENTAO_FIELDS.map((field) => field.id));
      for (const field of mapping) {
        if (!allowed.has(field.id) || !(field.id in values)) continue;
        const value = values[field.id];
        if (field.kind === 'number' || ['module', 'project', 'execution'].includes(field.id)) {
          body[field.id] = Math.max(0, Math.trunc(Number(value) || 0));
        } else {
          body[field.id] = Array.isArray(value) ? value.join(',') : String(value ?? '');
        }
      }
      const created = await jsonRequest(
        fetchImpl,
        `${options.baseUrl}/api.php/v1/products/${options.productId}/bugs`,
        {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify(body),
        },
      );
      const id = clean(created?.id || created?.bug?.id, 160);
      if (!id) fail('禅道没有返回缺陷编号', 'ZENTAO_RECEIPT_INVALID', 502);
      return {
        recordId: id,
        number: clean(created?.title || id, 160),
        status: 'submitted',
        submittedAt: new Date().toISOString(),
      };
    },
    async verify(recordId) {
      const id = clean(recordId, 160);
      if (!id) return { verified: false };
      try {
        const bug = await jsonRequest(
          fetchImpl,
          `${options.baseUrl}/api.php/v1/bugs/${encodeURIComponent(id)}`,
          { headers: headers() },
        );
        if (!bug?.id && !bug?.bug?.id) return { verified: false };
        return {
          verified: true,
          recordId: id,
          number: clean(bug?.title || bug?.bug?.title || id, 160),
          status: 'submitted',
          verifiedAt: new Date().toISOString(),
        };
      } catch {
        return { verified: false };
      }
    },
  };
}

function parseMcpText(result) {
  if (!result?.ok)
    fail('外接 MCP 调用失败：' + (result?.error || 'unknown'), 'DEFECT_MCP_CALL_FAILED', 502);
  try {
    const parsed = JSON.parse(result.text);
    return parsed?.data ?? parsed;
  } catch {
    fail('外接 MCP 返回了无法解析的字段识别结果', 'DEFECT_MCP_RESPONSE_INVALID', 502);
  }
}

function createGenericMcpAdapter(target, inputOptions = {}, deps = {}) {
  const options = normalizeDefectAdapterOptions('generic-mcp', {
    ...target,
    ...inputOptions,
  });
  if (typeof deps.call !== 'function') fail('通用 MCP 适配器缺少调用桥');
  const invoke = async (tool, args) => {
    const result = await deps.call(mcpToolName(options.server, tool), args, deps.root);
    return parseMcpText(result);
  };
  return {
    contractVersion: DEFECT_ADAPTER_CONTRACT_VERSION,
    platform: 'generic-mcp',
    target: {
      platform: 'mcp',
      url: target.url || `mcp://${options.server}/${options.submitTool}`,
      server: options.server,
      inspectTool: options.inspectTool,
      submitTool: options.submitTool,
      receiptTool: options.receiptTool,
    },
    credentialRefs: {},
    async inspectFields() {
      const data = await invoke(options.inspectTool, {
        target: options.targetRef,
        project: options.projectRef,
      });
      const rows = Array.isArray(data) ? data : data?.fields || data?.schema || [];
      if (!Array.isArray(rows))
        fail('外接 MCP inspectTool 没有返回 fields 数组', 'DEFECT_MCP_FIELDS_MISSING', 502);
      return rows.map(normalizeRemoteField).filter(Boolean).slice(0, 500);
    },
    async submit(mapping, values) {
      const fields = {};
      for (const field of mapping) {
        if (field.id in values) fields[field.id] = values[field.id];
      }
      const data = await invoke(options.submitTool, {
        target: options.targetRef,
        project: options.projectRef,
        fields,
      });
      const id = clean(data?.id || data?.key || data?.recordId || data?.number, 160);
      if (!id) fail('外接 MCP submitTool 没有返回缺陷编号', 'DEFECT_MCP_RECEIPT_INVALID', 502);
      return {
        recordId: id,
        number: clean(data?.number || data?.key || id, 160),
        status: 'submitted',
        submittedAt: new Date().toISOString(),
      };
    },
    async verify(recordId) {
      if (!options.receiptTool) {
        return {
          verified: false,
          recordId: clean(recordId, 160),
          reason: 'receiptTool_not_configured',
        };
      }
      const data = await invoke(options.receiptTool, {
        target: options.targetRef,
        project: options.projectRef,
        id: recordId,
      });
      const id = clean(data?.id || data?.key || data?.recordId || data?.number, 160);
      return id === clean(recordId, 160)
        ? {
            verified: true,
            recordId: id,
            number: clean(data?.number || data?.key || id, 160),
            status: 'submitted',
            verifiedAt: new Date().toISOString(),
          }
        : { verified: false, recordId: clean(recordId, 160) };
    },
  };
}

export function createExternalDefectAdapter(target, options = {}, deps = {}) {
  const platform = clean(target?.platform, 40);
  if (platform === 'jira') return createJiraAdapter(target || {}, options, deps);
  if (platform === 'zentao') return createZentaoAdapter(target || {}, options, deps);
  if (platform === 'mcp') return createGenericMcpAdapter(target || {}, options, deps);
  fail(`外部缺陷适配器不支持：${platform}`, 'DEFECT_ADAPTER_UNSUPPORTED');
}

export function externalDefectAdapterSummary() {
  return {
    version: DEFECT_ADAPTER_CONTRACT_VERSION,
    adapters: [...EXTERNAL_DEFECT_ADAPTERS],
    credentials: {
      referencesOnly: true,
      acceptedRefs: ['env:NAME', 'secret:name'],
      secretsReturned: false,
    },
    fields: {
      recognize: true,
      remoteWriteDuringInspect: false,
    },
    submit: {
      explicitDraftConfirmationRequired: true,
      idempotency: 'draft-claim',
    },
  };
}
