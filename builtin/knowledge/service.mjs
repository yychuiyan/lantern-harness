import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { resolveContentRoot, spaceLocalFile } from '../session/space-layout.mjs';

export const KNOWLEDGE_SERVICE_VERSION = 1;
export const DEFAULT_KNOWLEDGE_CATEGORIES = Object.freeze(['测试规范', '方法论', '环境约定']);

const MAX_CONTENT_CHARS = 200_000;
const MAX_TITLE_CHARS = 80;
const MIN_BODY_CHARS = 60;

function fail(message, code = 'KNOWLEDGE_INVALID', statusCode = 400) {
  throw Object.assign(new Error(message), { code, statusCode });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, value);
  fs.renameSync(temp, file);
  fs.rmSync(temp, { force: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function configFile(root) {
  return spaceLocalFile(root, 'app.config.json');
}

export function normalizeKnowledgeCategories(raw) {
  const list = Array.isArray(raw) ? raw : DEFAULT_KNOWLEDGE_CATEGORIES;
  const result = [];
  const seen = new Set();
  for (const value of list) {
    const name = clean(value, 40);
    if (!name || /[\\/]/.test(name) || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result.length ? result : [...DEFAULT_KNOWLEDGE_CATEGORIES];
}

export function getKnowledgeCategories(root) {
  const config = readJson(configFile(root), {});
  const categories = normalizeKnowledgeCategories(config.knowledgeCategories);
  return {
    categories,
    revision: sha256(JSON.stringify(categories)),
  };
}

export function updateKnowledgeCategories(root, input = {}) {
  const current = getKnowledgeCategories(root);
  if (clean(input.expectedRevision, 80) !== current.revision) {
    fail('知识库分类已变化，请重新读取', 'KNOWLEDGE_CATEGORY_REVISION_CONFLICT', 409);
  }
  const action = clean(input.action, 40);
  const name = clean(input.name, 40);
  if (!name || /[\\/]/.test(name)) fail('分类名称不合法');
  let categories = [...current.categories];
  if (action === 'add') {
    if (categories.includes(name)) fail('分类已存在');
    categories.push(name);
  } else if (action === 'rename') {
    const nextName = clean(input.newName, 40);
    if (!nextName || /[\\/]/.test(nextName)) fail('新分类名称不合法');
    const index = categories.indexOf(name);
    if (index < 0) fail('分类不存在', 'KNOWLEDGE_CATEGORY_NOT_FOUND', 404);
    if (categories.some((item, itemIndex) => itemIndex !== index && item === nextName)) {
      fail('新分类名称已存在');
    }
    categories[index] = nextName;
  } else if (action === 'remove') {
    if (categories.length <= 1) fail('至少保留一个知识库分类');
    if (!categories.includes(name)) fail('分类不存在', 'KNOWLEDGE_CATEGORY_NOT_FOUND', 404);
    categories = categories.filter((item) => item !== name);
  } else {
    fail('action 只支持 add / rename / remove');
  }
  categories = normalizeKnowledgeCategories(categories);
  const config = readJson(configFile(root), {});
  atomicWrite(
    configFile(root),
    `${JSON.stringify({ ...config, knowledgeCategories: categories }, null, 2)}\n`,
  );
  return {
    categories,
    revision: sha256(JSON.stringify(categories)),
    persisted: true,
  };
}

function knowledgeRoot(root) {
  return resolveContentRoot(path.resolve(root), '知识库管理').abs;
}

function safeFileName(input, suffix = '') {
  const raw = clean(input, 200);
  const withSuffix = suffix && !raw.endsWith(suffix) ? `${raw}${suffix}` : raw;
  if (
    !withSuffix ||
    withSuffix === '.' ||
    withSuffix === '..' ||
    withSuffix.includes('/') ||
    withSuffix.includes('\\') ||
    withSuffix.includes('\0')
  ) {
    fail('知识库文件路径必须是根目录内的安全文件名');
  }
  if (!withSuffix.endsWith('.md')) fail('知识库文档必须使用 .md 扩展名');
  return withSuffix;
}

function parseFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { title: '', category: '', description: '', body: raw };
  const value = (name) =>
    match[1]
      .match(new RegExp(`^${name}:\\s*(.+)$`, 'm'))?.[1]
      ?.replace(/^['"]|['"]$/g, '')
      .trim() || '';
  return {
    title: value('title'),
    category: value('category'),
    description: value('description'),
    body: match[2] || '',
  };
}

function documentView(root, fileName) {
  const abs = path.join(knowledgeRoot(root), fileName);
  const raw = fs.readFileSync(abs, 'utf8');
  const meta = parseFrontmatter(raw);
  return {
    path: fileName,
    title: meta.title || path.basename(fileName, '.md'),
    category: meta.category || '',
    description: meta.description || '',
    body: meta.body,
    raw,
    size: Buffer.byteLength(raw, 'utf8'),
    revision: sha256(raw),
    updatedAt: fs.statSync(abs).mtime.toISOString(),
  };
}

export function listKnowledgeDocuments(root) {
  const dir = knowledgeRoot(root);
  if (!fs.existsSync(dir)) {
    return { documents: [], revision: sha256('[]'), total: 0 };
  }
  const documents = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.'))
    .map((entry) => {
      try {
        return documentView(root, entry.name);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((left, right) => left.title.localeCompare(right.title, 'zh'));
  return {
    documents,
    total: documents.length,
    revision: sha256(
      JSON.stringify(documents.map((item) => ({ path: item.path, revision: item.revision }))),
    ),
  };
}

export function readKnowledgeDocument(root, name) {
  const fileName = safeFileName(name);
  const file = path.join(knowledgeRoot(root), fileName);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    fail('知识库文档不存在', 'KNOWLEDGE_DOCUMENT_NOT_FOUND', 404);
  }
  return { document: documentView(root, fileName) };
}

export function searchKnowledgeDocuments(root, input = {}) {
  const query = clean(input.query, 200).toLowerCase();
  const limit = Math.max(1, Math.min(50, Math.trunc(Number(input.limit) || 12)));
  const results = [];
  for (const document of listKnowledgeDocuments(root).documents) {
    const haystack = [document.title, document.category, document.description, document.body]
      .join('\n')
      .toLowerCase();
    if (query && !haystack.includes(query)) continue;
    const bodyIndex = document.body.toLowerCase().indexOf(query);
    const start = Math.max(0, bodyIndex < 0 ? 0 : bodyIndex - 40);
    results.push({
      path: document.path,
      title: document.title,
      category: document.category,
      description: document.description,
      revision: document.revision,
      snippet: document.body
        .slice(start, start + 180)
        .replace(/\s+/g, ' ')
        .trim(),
    });
  }
  return { results: results.slice(0, limit), query, total: results.length };
}

export function writeKnowledgeDocument(root, input = {}) {
  const fileName = safeFileName(input.path || input.name);
  const content = String(input.content ?? '');
  if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_CHARS * 4) {
    fail('知识库文档超过 800KB 上限', 'KNOWLEDGE_DOCUMENT_TOO_LARGE', 413);
  }
  const categories = getKnowledgeCategories(root).categories;
  const meta = parseFrontmatter(content);
  if (meta.category && !categories.includes(meta.category)) {
    fail(`知识库分类不存在：${meta.category}`, 'KNOWLEDGE_CATEGORY_UNKNOWN');
  }
  const file = path.join(knowledgeRoot(root), fileName);
  const exists = fs.existsSync(file);
  const currentRevision = exists ? sha256(fs.readFileSync(file)) : 'new';
  const expected = clean(input.expectedRevision, 80);
  if (!expected) {
    fail('写入知识库必须提供 expectedRevision；新文件使用 new', 'KNOWLEDGE_REVISION_REQUIRED', 409);
  }
  if (expected !== currentRevision) {
    fail('知识库文档已变化，请重新读取', 'KNOWLEDGE_REVISION_CONFLICT', 409);
  }
  const normalized = content.endsWith('\n') ? content : `${content}\n`;
  atomicWrite(file, normalized);
  return {
    document: documentView(root, fileName),
    created: !exists,
    persisted: true,
  };
}

export function renameKnowledgeDocument(root, input = {}) {
  const from = safeFileName(input.path || input.from);
  const to = safeFileName(input.name || input.to);
  if (from === to) {
    return { document: readKnowledgeDocument(root, from).document, renamed: false };
  }
  const source = path.join(knowledgeRoot(root), from);
  const target = path.join(knowledgeRoot(root), to);
  if (!fs.existsSync(source)) fail('知识库文档不存在', 'KNOWLEDGE_DOCUMENT_NOT_FOUND', 404);
  const revision = sha256(fs.readFileSync(source));
  if (clean(input.expectedRevision, 80) !== revision) {
    fail('知识库文档已变化，请重新读取', 'KNOWLEDGE_REVISION_CONFLICT', 409);
  }
  if (fs.existsSync(target)) fail('目标文件已存在', 'KNOWLEDGE_TARGET_EXISTS', 409);
  fs.renameSync(source, target);
  return { document: documentView(root, to), renamed: true, from };
}

export function deleteKnowledgeDocument(root, input = {}) {
  const fileName = safeFileName(input.path || input.name);
  const source = path.join(knowledgeRoot(root), fileName);
  if (!fs.existsSync(source)) fail('知识库文档不存在', 'KNOWLEDGE_DOCUMENT_NOT_FOUND', 404);
  const revision = sha256(fs.readFileSync(source));
  if (clean(input.expectedRevision, 80) !== revision) {
    fail('知识库文档已变化，请重新读取', 'KNOWLEDGE_REVISION_CONFLICT', 409);
  }
  const trashId = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}-${fileName}`;
  const trash = spaceLocalFile(root, 'knowledge-trash', trashId);
  fs.mkdirSync(path.dirname(trash), { recursive: true });
  fs.renameSync(source, trash);
  return { path: fileName, trashId, recoverable: true, deleted: true };
}

function yamlScalar(value) {
  const text = String(value ?? '').trim();
  if (!text || /[:#{}[\],&*?|>!<>=%@`"'\\\n]/.test(text)) return JSON.stringify(text);
  return text;
}

function stripFrontmatter(raw) {
  return (
    String(raw ?? '').match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/)?.[1] ||
    raw ||
    ''
  ).trim();
}

export function knowledgeGenerationContext(root, input = {}) {
  const categories = getKnowledgeCategories(root);
  const documents = listKnowledgeDocuments(root);
  const targetCategory = clean(input.category, 40) || categories.categories[0];
  return {
    version: KNOWLEDGE_SERVICE_VERSION,
    categories: categories.categories,
    categoryRevision: categories.revision,
    targetCategory,
    titleHint: clean(input.titleHint, 200),
    documents: documents.documents.map((item) => ({
      path: item.path,
      title: item.title,
      category: item.category,
      description: item.description,
      revision: item.revision,
    })),
    documentsRevision: documents.revision,
    contextRevision: sha256(JSON.stringify([categories.revision, documents.revision])),
    outputContract: {
      title: '2–80 字、不能包含路径分隔符',
      category: categories.categories,
      description: '一句话摘要，最多 120 字',
      qcPass: '模型自检是否通过',
      qcIssues: ['具体问题'],
      qcNote: '质检说明',
      body: '完整 Markdown，正文至少 60 字，不要重复 frontmatter',
    },
    rules: [
      '只依据提供素材编写，不编造事实',
      '分类必须使用当前知识库分类',
      '校验通过后仍需显式确认才写入文件',
      '不覆盖同名知识库文档',
    ],
  };
}

function normalizeGenerationPayload(payload = {}) {
  return {
    title: clean(payload.title ?? payload['标题'], MAX_TITLE_CHARS + 20),
    category: clean(payload.category ?? payload['分类'], 40),
    description: clean(payload.description ?? payload['描述'], 120),
    body: String(payload.body ?? payload['正文'] ?? '').trim(),
    qcPass:
      typeof (payload.qcPass ?? payload['质检通过']) === 'boolean'
        ? (payload.qcPass ?? payload['质检通过'])
        : !/^(false|0|no|否|未通过|fail)/i.test(clean(payload.qcPass ?? payload['质检通过'], 40)),
    qcIssues: Array.isArray(payload.qcIssues ?? payload['质检问题'])
      ? (payload.qcIssues ?? payload['质检问题']).map((item) => clean(item, 500)).filter(Boolean)
      : clean(payload.qcIssues ?? payload['质检问题'], 500)
        ? [clean(payload.qcIssues ?? payload['质检问题'], 500)]
        : [],
    qcNote: clean(payload.qcNote ?? payload['质检说明'], 1000),
  };
}

function validatePayload(root, payload) {
  const categories = getKnowledgeCategories(root).categories;
  const normalized = normalizeGenerationPayload(payload);
  const issues = [...normalized.qcIssues];
  if (!normalized.qcPass) issues.push('模型自检未通过');
  if (normalized.title.length < 2) issues.push('标题过短（至少 2 字）');
  if (normalized.title.length > MAX_TITLE_CHARS) issues.push('标题过长（最多 80 字）');
  if (/[\\/]/.test(normalized.title)) issues.push('标题不可包含路径分隔符');
  if (!categories.includes(normalized.category)) {
    issues.push(`分类必须是：${categories.join(' / ')}`);
  }
  if (!normalized.body) issues.push('正文为空');
  else if (normalized.body.length < MIN_BODY_CHARS) {
    issues.push(`正文过短（至少 ${MIN_BODY_CHARS} 字）`);
  }
  if (normalized.body.length > MAX_CONTENT_CHARS) issues.push('正文超过 200,000 字上限');
  const fileBase =
    normalized.title
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, '')
      .replace(/\.md$/i, '')
      .slice(0, 64) || '未命名知识';
  const uniqueIssues = [...new Set(issues.filter(Boolean))];
  const markdown = [
    '---',
    `title: ${yamlScalar(normalized.title)}`,
    `category: ${yamlScalar(normalized.category)}`,
    ...(normalized.description ? [`description: ${yamlScalar(normalized.description)}`] : []),
    '---',
    '',
    stripFrontmatter(normalized.body).startsWith('#')
      ? stripFrontmatter(normalized.body)
      : `# ${normalized.title}\n\n${stripFrontmatter(normalized.body)}`,
    '',
  ].join('\n');
  return {
    ok: uniqueIssues.length === 0,
    issues: uniqueIssues,
    payload: normalized,
    fileBase,
    markdown,
  };
}

export function validateKnowledgeGeneration(root, input = {}) {
  const contextRevision = clean(input.contextRevision, 80);
  const context = knowledgeGenerationContext(root, {
    category: input.category,
    titleHint: input.titleHint,
  });
  if (!contextRevision || context.contextRevision !== contextRevision) {
    fail('知识库上下文已变化，请重新读取生成上下文', 'KNOWLEDGE_CONTEXT_CONFLICT', 409);
  }
  const checked = validatePayload(root, input.payload || input);
  const validationRevision = sha256(
    JSON.stringify([
      context.contextRevision,
      checked.ok,
      checked.payload,
      checked.fileBase,
      checked.markdown,
    ]),
  );
  return {
    ok: checked.ok,
    issues: checked.issues,
    payload: checked.payload,
    fileBase: checked.fileBase,
    preview: checked.markdown.slice(0, 4000),
    markdownChars: checked.markdown.length,
    metadataHash: sha256(checked.markdown),
    contextRevision,
    validationRevision,
    persisted: false,
    secretsReturned: false,
  };
}

function generationReceiptsFile(root) {
  return spaceLocalFile(root, 'knowledge-generation', 'receipts.json');
}

export function saveValidatedKnowledgeGeneration(root, input = {}) {
  if (input.confirm !== true) {
    fail('知识库入库必须显式确认 confirm=true', 'KNOWLEDGE_SAVE_CONFIRM_REQUIRED', 409);
  }
  const idempotencyKey = clean(input.idempotencyKey, 120);
  const receipts = readJson(generationReceiptsFile(root), { receipts: {} });
  if (idempotencyKey && receipts.receipts?.[idempotencyKey]) {
    return { ...receipts.receipts[idempotencyKey], duplicate: true };
  }
  const contextRevision = clean(input.contextRevision, 80);
  const validationRevision = clean(input.validationRevision, 80);
  const context = knowledgeGenerationContext(root, {
    category: input.payload?.category ?? input.category,
    titleHint: input.titleHint,
  });
  if (context.contextRevision !== contextRevision) {
    fail('知识库上下文已变化，请重新校验', 'KNOWLEDGE_CONTEXT_CONFLICT', 409);
  }
  const checked = validatePayload(root, input.payload || {});
  const computedRevision = sha256(
    JSON.stringify([
      context.contextRevision,
      checked.ok,
      checked.payload,
      checked.fileBase,
      checked.markdown,
    ]),
  );
  if (computedRevision !== validationRevision) {
    fail('知识库校验稿已变化，请重新校验', 'KNOWLEDGE_VALIDATION_CONFLICT', 409);
  }
  if (!checked.ok)
    fail(`知识库质检未通过：${checked.issues.join('；')}`, 'KNOWLEDGE_QC_FAILED', 409);
  const rootDir = knowledgeRoot(root);
  const names = new Set(
    fs.existsSync(rootDir) ? fs.readdirSync(rootDir).filter((name) => name.endsWith('.md')) : [],
  );
  let fileName = `${checked.fileBase}.md`;
  for (let index = 2; names.has(fileName) && index < 100; index += 1) {
    fileName = `${checked.fileBase}-${index}.md`;
  }
  if (names.has(fileName)) fileName = `${checked.fileBase}-${Date.now().toString(36)}.md`;
  const written = writeKnowledgeDocument(root, {
    path: fileName,
    content: checked.markdown,
    expectedRevision: 'new',
  });
  const receipt = {
    idempotencyKey,
    path: written.document.path,
    title: written.document.title,
    category: written.document.category,
    revision: written.document.revision,
    validationRevision,
    contextRevision,
    persisted: true,
    confirmed: true,
    secretsReturned: false,
    duplicate: false,
  };
  if (idempotencyKey) {
    receipts.receipts = { ...(receipts.receipts || {}), [idempotencyKey]: receipt };
    atomicWrite(generationReceiptsFile(root), `${JSON.stringify(receipts, null, 2)}\n`);
  }
  return receipt;
}
