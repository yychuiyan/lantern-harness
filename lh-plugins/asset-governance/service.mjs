import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getUserConfigDir } from '../../cli/user-config.mjs';
import { readCaseRunBundle, caseRunBundleZip } from '../case-execution/bundle.mjs';
import { businessMapFilePath, normalizeBusinessMapStore } from '../lh-business-map.mjs';
import {
  ASSET_GOVERNANCE_CONTRACT_VERSION,
  ASSET_GOVERNANCE_LIMITS,
  ASSET_TYPES,
} from '../../builtin/asset-governance/contracts.mjs';
import {
  exportSpaceSkill,
  getSpaceSkill,
  installSpaceSkillBundle,
} from '../../builtin/session/space-skills.mjs';
import { resolveContentRoot, spaceLocalFile } from '../../builtin/session/space-layout.mjs';

const AUTOMATION_PROJECT_STORE = '自动化项目.json';
const GENERIC_VERSIONED_ASSET_TYPES = new Set([
  'requirement_document',
  'test_case',
  'test_report',
  'automation_project',
  'automation_script',
]);
const SENSITIVE_PROJECT_NAMES = new Set([
  '.git',
  '.lantern',
  '.auth',
  '.venv',
  'venv',
  '__pycache__',
  'node_modules',
  'playwright-report',
  'test-results',
  'allure-results',
  'reports',
]);

function fail(message, statusCode = 400, code = 'ASSET_VERSION_INVALID') {
  throw Object.assign(new Error(message), { statusCode, code });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function now() {
  return new Date().toISOString();
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function writeAtomic(file, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`;
  fs.writeFileSync(temp, value, { mode });
  fs.renameSync(temp, file);
}

function jsonBuffer(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function inside(base, relative) {
  const root = path.resolve(base);
  const target = path.resolve(root, String(relative || ''));
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) fail('资产路径越界');
  for (let cursor = target; cursor !== path.dirname(cursor); cursor = path.dirname(cursor)) {
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) {
      fail('资产路径不允许符号链接');
    }
    if (cursor === root) break;
  }
  return target;
}

function safeAssetId(value, allowRoot = false) {
  const id = clean(value, 500)
    .replaceAll('\\', '/')
    .replace(/^\/+|\/+$/g, '');
  if (!id) {
    if (allowRoot) return '.';
    fail('assetId 不能为空');
  }
  if (
    id === '.' ||
    id.split('/').some((part) => !part || part === '.' || part === '..' || part.includes('\0'))
  ) {
    fail('assetId 必须是安全的相对路径');
  }
  return id;
}

function fileHashTree(files) {
  const manifest = files
    .map((file) => ({ path: file.path, sha256: sha256(file.data), size: file.data.length }))
    .sort((left, right) => left.path.localeCompare(right.path));
  return sha256(JSON.stringify(manifest));
}

function normalizeFiles(files) {
  if (!Array.isArray(files) || !files.length) fail('资产不包含可版本化文件');
  if (files.length > ASSET_GOVERNANCE_LIMITS.maxFileCount) fail('资产文件数量超过上限');
  let total = 0;
  const seen = new Set();
  const normalized = files.map((file) => {
    const relative = safeAssetId(file.path);
    if (seen.has(relative)) fail(`资产文件路径重复：${relative}`);
    seen.add(relative);
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data || '');
    if (data.length > ASSET_GOVERNANCE_LIMITS.maxFileBytes) fail(`资产文件超过上限：${relative}`);
    total += data.length;
    if (total > ASSET_GOVERNANCE_LIMITS.maxAssetBytes) fail('资产总大小超过上限');
    return { path: relative, data, sha256: sha256(data), size: data.length };
  });
  return normalized.sort((left, right) => left.path.localeCompare(right.path));
}

function isSensitiveProjectPath(relative) {
  const parts = String(relative || '')
    .replaceAll('\\', '/')
    .split('/')
    .filter(Boolean);
  const name = parts.at(-1) || '';
  if (parts.some((part) => SENSITIVE_PROJECT_NAMES.has(part))) return true;
  if ((name === '.env' || name.startsWith('.env.')) && name !== '.env.example') {
    return true;
  }
  return /\.(?:pem|key|p12|pfx)$/i.test(name);
}

function collectTree(base, relative, options = {}) {
  const root = path.resolve(base);
  const start = safeAssetId(relative, true);
  const source = start === '.' ? root : inside(root, start);
  if (!fs.existsSync(source)) fail(`资产不存在：${start}`, 404, 'ASSET_NOT_FOUND');
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) fail('资产路径不允许符号链接');
  if (stat.isFile()) {
    if (options.filterSensitive && isSensitiveProjectPath(start)) {
      fail('自动化资产不包含密钥、登录态或本地运行缓存', 400, 'ASSET_SENSITIVE_FILE');
    }
    return {
      kind: 'file',
      assetId: start,
      files: [{ path: path.posix.basename(start), data: fs.readFileSync(source) }],
      metadata: {},
    };
  }
  if (!stat.isDirectory()) fail('资产必须是文件或目录');
  const files = [];
  const walk = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) fail('资产目录不允许符号链接');
      if (options.filterSensitive && isSensitiveProjectPath(rel)) continue;
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) files.push({ path: rel, data: fs.readFileSync(abs) });
      else fail(`资产包含不支持的文件类型：${rel}`);
    }
  };
  walk(source);
  if (!files.length && options.filterSensitive) {
    fail('自动化资产排除密钥和缓存后没有可版本化文件', 400, 'ASSET_EMPTY');
  }
  return { kind: 'directory', assetId: start, files, metadata: {} };
}

function automationProject(sourceRoot, assetId) {
  const id = clean(assetId, 300);
  const base = resolveContentRoot(sourceRoot, '自动化项目').abs;
  const storeFile = path.join(base, AUTOMATION_PROJECT_STORE);
  const store = readJson(storeFile, {});
  const projects = Array.isArray(store?.projects) ? store.projects : [];
  const project = projects.find(
    (item) =>
      clean(item?.id, 200) === id ||
      clean(item?.name, 200) === id ||
      clean(path.basename(String(item?.dir || '')), 200) === id,
  );
  if (project) {
    const dir = path.resolve(String(project.dir || ''));
    if (!dir || !fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory()) {
      fail('自动化项目目录不存在', 404, 'ASSET_AUTOMATION_PROJECT_NOT_FOUND');
    }
    return {
      base: dir,
      assetId: clean(project.id, 200) || clean(project.name, 200) || id,
      name: clean(project.name, 300) || clean(project.id, 200) || id,
      metadata: {
        projectId: clean(project.id, 200),
        framework: clean(project.framework, 80),
        fileName: clean(project.fileName, 200),
        language: clean(project.language, 80),
      },
    };
  }
  const local = safeAssetId(id, false);
  const target = inside(base, local);
  if (!fs.existsSync(target)) {
    fail('自动化项目不存在或尚未登记', 404, 'ASSET_AUTOMATION_PROJECT_NOT_FOUND');
  }
  return {
    base: path.dirname(target),
    assetId: path.posix.basename(local),
    name: path.posix.basename(local),
    metadata: { projectId: '', framework: '', fileName: '', language: '' },
  };
}

function exportAsset(sourceRoot, input) {
  const assetType = clean(input.assetType, 40);
  if (!ASSET_TYPES.includes(assetType)) fail(`assetType 不支持：${assetType}`);
  if (assetType === 'template') {
    const templateRoot = resolveContentRoot(sourceRoot, '测试模板库').abs;
    const exported = collectTree(templateRoot, input.assetId);
    return {
      ...exported,
      name: clean(input.name, 300) || path.posix.basename(exported.assetId),
    };
  }
  if (assetType === 'skill') {
    const id = clean(input.assetId, 120);
    const skill = getSpaceSkill(sourceRoot, id);
    const bundle = exportSpaceSkill(sourceRoot, skill.id);
    const files = Object.entries(bundle.files).map(([filePath, text]) => ({
      path: filePath,
      data: Buffer.from(text, 'utf8'),
    }));
    return {
      kind: 'directory',
      assetId: skill.id,
      name: skill.name,
      files,
      metadata: {
        skillId: skill.id,
        name: skill.name,
        description: skill.description || '',
        group: skill.group || '',
        kind: skill.kind || 'custom',
      },
    };
  }
  if (assetType === 'business_map') {
    const file = businessMapFilePath(sourceRoot);
    if (!fs.existsSync(file)) {
      return {
        kind: 'file',
        assetId: 'business-map',
        name: clean(input.name, 300) || '业务地图',
        files: [{ path: 'business-map.json', data: jsonBuffer(normalizeBusinessMapStore({})) }],
        metadata: { systemCount: 0 },
      };
    }
    const raw = fs.readFileSync(file);
    let parsed;
    try {
      parsed = normalizeBusinessMapStore(JSON.parse(raw.toString('utf8')));
    } catch {
      fail('业务地图文件不是有效 JSON，不能发布版本');
    }
    return {
      kind: 'file',
      assetId: 'business-map',
      name: clean(input.name, 300) || '业务地图',
      files: [{ path: 'business-map.json', data: jsonBuffer(parsed) }],
      metadata: {
        revision: parsed.revision,
        systemCount: parsed.systems.length,
      },
    };
  }
  if (
    assetType === 'requirement_document' ||
    assetType === 'test_case' ||
    assetType === 'test_report'
  ) {
    const directory =
      assetType === 'requirement_document'
        ? '需求文档库'
        : assetType === 'test_case'
          ? '用例管理'
          : '报告管理';
    const base = resolveContentRoot(sourceRoot, directory).abs;
    const exported = collectTree(base, input.assetId, { filterSensitive: true });
    return {
      ...exported,
      name: clean(input.name, 300) || path.posix.basename(exported.assetId),
      metadata: {
        ...exported.metadata,
        contentRoot: directory,
        sourceAssetId: exported.assetId,
      },
    };
  }
  if (assetType === 'automation_project' || assetType === 'automation_script') {
    const project = automationProject(
      sourceRoot,
      assetType === 'automation_script' ? input.projectId || input.assetId : input.assetId,
    );
    if (assetType === 'automation_script' && !clean(input.scriptPath || input.relativePath, 500)) {
      fail('自动化脚本版本必须提供 projectId 和 scriptPath');
    }
    const relative =
      assetType === 'automation_project'
        ? ''
        : safeAssetId(input.scriptPath || input.relativePath, false);
    const exported = collectTree(project.base, relative, { filterSensitive: true });
    return {
      kind: exported.kind,
      assetId:
        assetType === 'automation_project'
          ? project.assetId
          : `${project.assetId}/${exported.assetId}`,
      name:
        clean(input.name, 300) ||
        (assetType === 'automation_project' ? project.name : path.posix.basename(exported.assetId)),
      files: exported.files,
      metadata: {
        ...project.metadata,
        scriptPath: assetType === 'automation_script' ? exported.assetId : '',
        sourceAssetId: exported.assetId,
        excludedSensitiveFiles: true,
        runnableOnInstall: false,
      },
    };
  }
  const runId = clean(input.runId, 160);
  const bundleId = clean(input.bundleId, 160);
  if (!runId || !bundleId) fail('证据包版本必须提供 runId 和 bundleId');
  const bundle = readCaseRunBundle(sourceRoot, runId, bundleId);
  const zip = fs.readFileSync(caseRunBundleZip(sourceRoot, runId, bundleId));
  return {
    kind: 'directory',
    assetId: `${runId}/${bundleId}`,
    name: clean(input.name, 300) || `${bundleId}`,
    files: [
      { path: 'bundle.json', data: jsonBuffer(bundle) },
      { path: 'bundle.zip', data: zip },
    ],
    metadata: {
      runId,
      bundleId,
      runStatus: bundle.runStatus || '',
      resultStatus: bundle.resultStatus || '',
      generatedAt: bundle.generatedAt || '',
      resourceCount: Array.isArray(bundle.resources) ? bundle.resources.length : 0,
      stepCount: Array.isArray(bundle.steps) ? bundle.steps.length : 0,
    },
  };
}

export function getAssetVersionRepository(options = {}) {
  return path.resolve(options.repositoryRoot || path.join(getUserConfigDir(), 'asset-versions'));
}

function registryPath(repository) {
  return path.join(repository, 'registry.json');
}

function readRegistry(repository) {
  const value = readJson(registryPath(repository), null);
  return {
    version: ASSET_GOVERNANCE_CONTRACT_VERSION,
    versions: Array.isArray(value?.versions) ? value.versions : [],
    updatedAt: clean(value?.updatedAt, 80),
  };
}

function saveRegistry(repository, registry) {
  registry.updatedAt = now();
  writeAtomic(registryPath(repository), jsonBuffer(registry));
}

function publicVersion(version, includeFiles = false) {
  const view = {
    contractVersion: ASSET_GOVERNANCE_CONTRACT_VERSION,
    id: version.id,
    version: version.version,
    label: version.label,
    assetType: version.assetType,
    assetId: version.assetId,
    name: version.name,
    kind: version.kind,
    sourceSpace: version.sourceSpace,
    sourceRevision: version.sourceRevision || '',
    contentHash: version.contentHash,
    fileCount: version.fileCount,
    byteSize: version.byteSize,
    note: version.note || '',
    reason: version.reason || 'manual',
    idempotencyKey: version.idempotencyKey || '',
    createdAt: version.createdAt,
    immutable: true,
    metadata: version.metadata || {},
    secretsReturned: false,
  };
  if (includeFiles) {
    view.files = (version.files || []).map((file) => ({
      path: file.path,
      sha256: file.sha256,
      size: file.size,
    }));
  }
  return view;
}

function validateStoredFiles(repository, version) {
  const base = path.join(repository, 'versions', version.id, 'content');
  const files = [];
  for (const entry of version.files || []) {
    const file = inside(base, entry.path);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      fail(`版本内容缺失：${entry.path}`, 409, 'ASSET_VERSION_CORRUPT');
    }
    const data = fs.readFileSync(file);
    if (data.length !== entry.size || sha256(data) !== entry.sha256) {
      fail(`版本内容完整性校验失败：${entry.path}`, 409, 'ASSET_VERSION_CORRUPT');
    }
    files.push({ path: entry.path, data });
  }
  if (fileHashTree(files) !== version.contentHash) {
    fail('版本内容哈希不匹配', 409, 'ASSET_VERSION_CORRUPT');
  }
  return files;
}

export function publishAssetVersion(input = {}, options = {}) {
  const repository = getAssetVersionRepository(options);
  const registry = readRegistry(repository);
  const idempotencyKey = clean(input.idempotencyKey, 120);
  if (idempotencyKey) {
    const duplicate = registry.versions.find((item) => item.idempotencyKey === idempotencyKey);
    if (duplicate) return { version: publicVersion(duplicate, true), duplicate: true };
  }
  const exported = exportAsset(path.resolve(input.sourceRoot || ''), input);
  const files = normalizeFiles(exported.files);
  const assetType = clean(input.assetType, 40);
  const assetId = safeAssetId(exported.assetId);
  const sourceSpace = {
    id: clean(input.sourceSpace?.id, 120) || clean(input.sourceSpaceId, 120) || 'current',
    name:
      clean(input.sourceSpace?.name, 200) ||
      clean(input.sourceSpaceName, 200) ||
      path.basename(path.resolve(input.sourceRoot || '')),
  };
  const ordinal =
    registry.versions.filter(
      (item) =>
        item.assetType === assetType &&
        item.name === exported.name &&
        item.sourceSpace?.id === sourceSpace.id,
    ).length + 1;
  const contentHash = fileHashTree(files);
  const id = `av_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
  const version = {
    contractVersion: ASSET_GOVERNANCE_CONTRACT_VERSION,
    id,
    version: ordinal,
    label: `v${ordinal}`,
    assetType,
    assetId,
    name: clean(exported.name, 300) || assetId,
    kind: exported.kind,
    sourceSpace,
    sourceRevision: clean(input.sourceRevision, 120),
    contentHash,
    fileCount: files.length,
    byteSize: files.reduce((sum, file) => sum + file.size, 0),
    note: clean(input.note, ASSET_GOVERNANCE_LIMITS.maxNoteLength),
    reason: clean(input.reason, 80) || 'manual',
    idempotencyKey,
    createdAt: now(),
    metadata: exported.metadata || {},
    files: files.map((file) => ({
      path: file.path,
      sha256: file.sha256,
      size: file.size,
    })),
  };
  const staging = path.join(repository, 'versions', `.${id}.tmp`);
  const finalDir = path.join(repository, 'versions', id);
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  for (const file of files) {
    writeAtomic(inside(path.join(staging, 'content'), file.path), file.data);
  }
  writeAtomic(path.join(staging, 'manifest.json'), jsonBuffer(version));
  fs.renameSync(staging, finalDir);
  registry.versions.push(version);
  saveRegistry(repository, registry);
  return { version: publicVersion(version, true), duplicate: false };
}

function findVersion(repository, id) {
  const version = readRegistry(repository).versions.find((item) => item.id === clean(id, 120));
  if (!version) fail('资产版本不存在', 404, 'ASSET_VERSION_NOT_FOUND');
  return version;
}

export function listAssetVersions(options = {}) {
  const repository = getAssetVersionRepository(options);
  const query = clean(options.query, 200).toLowerCase();
  const assetType = clean(options.assetType, 40);
  const sourceSpaceId = clean(options.sourceSpaceId, 120);
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 200));
  const versions = readRegistry(repository)
    .versions.filter((item) => !assetType || item.assetType === assetType)
    .filter((item) => !sourceSpaceId || item.sourceSpace?.id === sourceSpaceId)
    .filter(
      (item) =>
        !query ||
        item.name.toLowerCase().includes(query) ||
        item.assetId.toLowerCase().includes(query) ||
        item.id.toLowerCase().includes(query),
    )
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  return {
    versions: versions.slice(0, limit).map((item) => publicVersion(item)),
    total: versions.length,
  };
}

export function getAssetVersion(id, options = {}) {
  const repository = getAssetVersionRepository(options);
  return { version: publicVersion(findVersion(repository, id), true) };
}

export function readAssetVersionFile(id, filePath, options = {}) {
  const repository = getAssetVersionRepository(options);
  const version = findVersion(repository, id);
  const relative = safeAssetId(filePath);
  if (!(version.files || []).some((item) => item.path === relative)) {
    fail('版本文件不存在', 404, 'ASSET_VERSION_FILE_NOT_FOUND');
  }
  const data = fs.readFileSync(
    inside(path.join(repository, 'versions', version.id, 'content'), relative),
  );
  return {
    path: relative,
    size: data.length,
    sha256: sha256(data),
    binary: relative === 'bundle.zip',
    text: relative === 'bundle.zip' ? '' : data.toString('utf8'),
    base64: relative === 'bundle.zip' ? data.toString('base64') : '',
  };
}

export function diffAssetVersions(currentId, baseId, options = {}) {
  const repository = getAssetVersionRepository(options);
  if (!clean(baseId, 120)) fail('缺少对比基线版本 baseVersionId');
  const current = findVersion(repository, currentId);
  const base = findVersion(repository, baseId);
  if (current.assetType !== base.assetType) fail('只能比较同一类型的资产版本');
  const before = validateStoredFiles(repository, base);
  const after = validateStoredFiles(repository, current);
  const diff = diffFiles(before, after);
  return {
    currentVersionId: current.id,
    baseVersionId: base.id,
    assetType: current.assetType,
    summary: {
      added: diff.filter((item) => item.status === 'added').length,
      changed: diff.filter((item) => item.status === 'changed').length,
      removed: diff.filter((item) => item.status === 'removed').length,
      unchanged: diff.filter((item) => item.status === 'unchanged').length,
    },
    diff,
    secretsReturned: false,
  };
}

function assetTargetBase(targetRoot, assetType) {
  if (assetType === 'template') return resolveContentRoot(targetRoot, '测试模板库').abs;
  if (assetType === 'requirement_document') {
    return resolveContentRoot(targetRoot, '需求文档库').abs;
  }
  if (assetType === 'test_case') return resolveContentRoot(targetRoot, '用例管理').abs;
  if (assetType === 'test_report') return resolveContentRoot(targetRoot, '报告管理').abs;
  if (assetType === 'automation_project' || assetType === 'automation_script') {
    return resolveContentRoot(targetRoot, '自动化项目').abs;
  }
  if (assetType === 'business_map') {
    return path.dirname(businessMapFilePath(targetRoot));
  }
  if (assetType === 'evidence_bundle') {
    return resolveContentRoot(targetRoot, '证据包归档').abs;
  }
  if (assetType === 'skill') {
    return resolveContentRoot(targetRoot, '技能管理').abs;
  }
  fail('资产类型不支持安装');
}

function readCurrentTreeHash(targetRoot, assetType, targetAssetId, version) {
  const base = assetTargetBase(targetRoot, assetType);
  if (assetType === 'business_map') {
    const file = businessMapFilePath(targetRoot);
    return fs.existsSync(file) ? sha256(fs.readFileSync(file)) : sha256('');
  }
  if (assetType === 'skill') {
    try {
      const skill = getSpaceSkill(targetRoot, targetAssetId);
      const bundle = exportSpaceSkill(targetRoot, skill.id);
      return fileHashTree(
        Object.entries(bundle.files).map(([filePath, text]) => ({
          path: filePath,
          data: Buffer.from(text, 'utf8'),
        })),
      );
    } catch {
      return sha256('');
    }
  }
  const target = inside(base, targetAssetId);
  if (!fs.existsSync(target)) return sha256('');
  if (version.kind === 'file') {
    return fs.statSync(target).isFile() ? sha256(fs.readFileSync(target)) : '';
  }
  return fileHashTree(collectTree(base, targetAssetId).files);
}

function currentFiles(targetRoot, assetType, targetAssetId, version) {
  const base = assetTargetBase(targetRoot, assetType);
  if (assetType === 'evidence_bundle') return [];
  if (assetType === 'business_map') {
    const file = businessMapFilePath(targetRoot);
    return fs.existsSync(file) ? [{ path: 'business-map.json', data: fs.readFileSync(file) }] : [];
  }
  if (assetType === 'skill') {
    try {
      const bundle = exportSpaceSkill(targetRoot, targetAssetId);
      return Object.entries(bundle.files).map(([filePath, text]) => ({
        path: filePath,
        data: Buffer.from(text, 'utf8'),
      }));
    } catch {
      return [];
    }
  }
  const target = inside(base, targetAssetId);
  if (!fs.existsSync(target)) return [];
  if (version.kind === 'file') {
    return [{ path: path.posix.basename(version.assetId), data: fs.readFileSync(target) }];
  }
  return collectTree(base, targetAssetId).files;
}

function diffFiles(before, after) {
  const left = new Map(before.map((file) => [file.path, file]));
  const right = new Map(after.map((file) => [file.path, file]));
  const paths = [...new Set([...left.keys(), ...right.keys()])].sort();
  return paths.map((filePath) => {
    const oldFile = left.get(filePath);
    const newFile = right.get(filePath);
    const oldHash = oldFile ? sha256(oldFile.data) : '';
    const newHash = newFile ? sha256(newFile.data) : '';
    return {
      path: filePath,
      status: !oldFile
        ? 'added'
        : !newFile
          ? 'removed'
          : oldHash === newHash
            ? 'unchanged'
            : 'changed',
      before: oldFile ? { size: oldFile.data.length, sha256: oldHash } : null,
      after: newFile ? { size: newFile.data.length, sha256: newHash } : null,
    };
  });
}

function previewStoreFile(targetRoot) {
  return spaceLocalFile(targetRoot, 'asset-versions', 'previews.json');
}

function readPreviewStore(targetRoot) {
  const value = readJson(previewStoreFile(targetRoot), null);
  return Array.isArray(value?.previews) ? value : { version: 1, previews: [] };
}

function savePreviewStore(targetRoot, store) {
  const cutoff = Date.now() - ASSET_GOVERNANCE_LIMITS.previewTtlMs;
  store.previews = store.previews
    .filter((item) => Date.parse(item.createdAt) >= cutoff)
    .slice(-100);
  writeAtomic(previewStoreFile(targetRoot), jsonBuffer(store));
}

function installationStoreFile(targetRoot) {
  return spaceLocalFile(targetRoot, 'asset-versions', 'installations.json');
}

function readInstallations(targetRoot) {
  const value = readJson(installationStoreFile(targetRoot), null);
  return Array.isArray(value?.installations) ? value : { version: 1, installations: [] };
}

function saveInstallations(targetRoot, store) {
  writeAtomic(installationStoreFile(targetRoot), jsonBuffer(store));
}

function findPreview(targetRoot, previewId) {
  const store = readPreviewStore(targetRoot);
  const preview = store.previews.find((item) => item.id === previewId);
  if (!preview) fail('安装预览不存在或已经使用', 404, 'ASSET_INSTALL_PREVIEW_NOT_FOUND');
  if (Date.now() - Date.parse(preview.createdAt) > ASSET_GOVERNANCE_LIMITS.previewTtlMs) {
    fail('安装预览已过期，请重新预览', 409, 'ASSET_INSTALL_PREVIEW_EXPIRED');
  }
  return { store, preview };
}

function normalizedTargetAssetId(version, requested) {
  if (version.assetType === 'business_map') return 'business-map';
  if (version.assetType === 'skill') {
    const id = clean(requested, 120) || version.assetId;
    if (!/^[a-z0-9-]+$/.test(id)) fail('目标技能 ID 无效');
    return id;
  }
  if (version.assetType === 'evidence_bundle') return version.id;
  if (version.assetType === 'automation_project' || version.assetType === 'automation_script') {
    const id = safeAssetId(requested || version.assetId);
    return id.startsWith('版本资产/') ? id : `版本资产/${id}`;
  }
  return safeAssetId(requested || version.assetId);
}

export function previewAssetInstall(input = {}, options = {}) {
  const repository = getAssetVersionRepository(options);
  const version = findVersion(repository, input.versionId);
  const targetRoot = path.resolve(input.targetRoot || '');
  if (!targetRoot || !fs.existsSync(targetRoot)) fail('目标空间目录不存在');
  const targetAssetId = normalizedTargetAssetId(version, input.targetAssetId);
  const versionFiles = validateStoredFiles(repository, version);
  const beforeFiles = currentFiles(targetRoot, version.assetType, targetAssetId, version);
  const diff = diffFiles(beforeFiles, versionFiles);
  const currentHash =
    version.assetType === 'business_map'
      ? readCurrentTreeHash(targetRoot, version.assetType, targetAssetId, version)
      : fileHashTree(beforeFiles);
  const id = `avp_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
  const preview = {
    id,
    revision: crypto.randomUUID(),
    operation: input.operation === 'rollback' ? 'rollback' : 'install',
    versionId: version.id,
    assetType: version.assetType,
    assetName: version.name,
    targetSpace: {
      id: clean(input.targetSpace?.id, 120) || clean(input.targetSpaceId, 120),
      name: clean(input.targetSpace?.name, 200) || clean(input.targetSpaceName, 200),
    },
    targetAssetId,
    currentHash,
    contentHash: version.contentHash,
    diff,
    summary: {
      added: diff.filter((item) => item.status === 'added').length,
      changed: diff.filter((item) => item.status === 'changed').length,
      removed: diff.filter((item) => item.status === 'removed').length,
      unchanged: diff.filter((item) => item.status === 'unchanged').length,
    },
    createdAt: now(),
    expiresAt: new Date(Date.now() + ASSET_GOVERNANCE_LIMITS.previewTtlMs).toISOString(),
    secretsReturned: false,
  };
  const store = readPreviewStore(targetRoot);
  store.previews.push(preview);
  savePreviewStore(targetRoot, store);
  return { preview };
}

function backupExistingTarget(targetRoot, assetType, targetAssetId, version, repository) {
  if (assetType === 'evidence_bundle') return '';
  const exists =
    assetType === 'business_map'
      ? fs.existsSync(businessMapFilePath(targetRoot))
      : fs.existsSync(inside(assetTargetBase(targetRoot, assetType), targetAssetId));
  if (!exists) return '';
  try {
    const backup = publishAssetVersion(
      {
        sourceRoot: targetRoot,
        sourceSpace: {
          id: clean(path.basename(targetRoot), 120),
          name: path.basename(targetRoot),
        },
        assetType,
        assetId: assetType === 'business_map' ? 'business-map' : targetAssetId,
        name: assetType === 'business_map' ? '业务地图' : targetAssetId,
        reason: 'pre-install-backup',
        note: `安装 ${version.id} 前自动备份`,
        idempotencyKey: `pre-install:${targetRoot}:${assetType}:${targetAssetId}:${version.id}:${Date.now()}`,
      },
      { repositoryRoot: repository },
    );
    return backup.version.id;
  } catch {
    return '';
  }
}

function replaceDirectoryAtomically(target, files) {
  const parent = path.dirname(target);
  const staging = path.join(
    parent,
    `.${path.basename(target)}.${crypto.randomBytes(5).toString('hex')}.tmp`,
  );
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  for (const file of files) writeAtomic(inside(staging, file.path), file.data);
  const backup = `${target}.lantern-backup-${Date.now().toString(36)}`;
  fs.mkdirSync(parent, { recursive: true });
  if (fs.existsSync(target)) fs.renameSync(target, backup);
  try {
    fs.renameSync(staging, target);
  } catch (error) {
    if (fs.existsSync(backup) && !fs.existsSync(target)) fs.renameSync(backup, target);
    throw error;
  }
  if (fs.existsSync(backup)) fs.rmSync(backup, { recursive: true, force: true });
}

function applyVersionFiles(targetRoot, version, files, targetAssetId) {
  const assetType = version.assetType;
  if (assetType === 'template') {
    const base = assetTargetBase(targetRoot, assetType);
    const target = inside(base, targetAssetId);
    if (version.kind === 'file') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      writeAtomic(target, files[0].data);
    } else {
      replaceDirectoryAtomically(target, files);
    }
    return;
  }
  if (GENERIC_VERSIONED_ASSET_TYPES.has(assetType)) {
    const base = assetTargetBase(targetRoot, assetType);
    const target = inside(base, targetAssetId);
    if (version.kind === 'file') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      writeAtomic(target, files[0].data);
    } else {
      replaceDirectoryAtomically(target, files);
    }
    return;
  }
  if (assetType === 'skill') {
    const bundle = {
      schemaVersion: 1,
      name: version.metadata?.name || version.name,
      files: Object.fromEntries(files.map((file) => [file.path, file.data.toString('utf8')])),
    };
    installSpaceSkillBundle(targetRoot, bundle, {
      targetId: targetAssetId,
      description: version.metadata?.description,
    });
    return;
  }
  if (assetType === 'business_map') {
    let parsed;
    try {
      parsed = normalizeBusinessMapStore(
        JSON.parse(files.find((file) => file.path === 'business-map.json')?.data.toString('utf8')),
      );
    } catch {
      fail('版本中的业务地图无效', 409, 'ASSET_VERSION_CORRUPT');
    }
    const file = businessMapFilePath(targetRoot);
    const current = fs.existsSync(file)
      ? normalizeBusinessMapStore(readJson(file, {}))
      : normalizeBusinessMapStore({});
    const next = {
      ...parsed,
      revision: Math.max(0, Number(current.revision) || 0) + 1,
      updatedAt: now(),
    };
    writeAtomic(file, jsonBuffer(next));
    return;
  }
  if (assetType === 'evidence_bundle') {
    const base = assetTargetBase(targetRoot, assetType);
    const target = inside(base, targetAssetId);
    if (fs.existsSync(target)) {
      fail('目标空间已有同版本证据归档，请重新预览', 409, 'ASSET_TARGET_CHANGED');
    }
    replaceDirectoryAtomically(target, files);
  }
}

export function applyAssetInstall(input = {}, options = {}) {
  const repository = getAssetVersionRepository(options);
  const targetRoot = path.resolve(input.targetRoot || '');
  if (!targetRoot) fail('目标空间目录不存在');
  const idempotencyKey = clean(input.idempotencyKey, 120);
  const installationStore = readInstallations(targetRoot);
  if (idempotencyKey) {
    const duplicate = installationStore.installations.find(
      (item) => item.idempotencyKey === idempotencyKey,
    );
    if (duplicate) return { installation: duplicate, duplicate: true };
  }
  if (input.confirm !== true) {
    fail('安装或回滚必须显式确认 confirm=true', 409, 'ASSET_INSTALL_CONFIRMATION_REQUIRED');
  }
  const { preview, store } = findPreview(targetRoot, clean(input.previewId, 120));
  if (String(input.expectedRevision || '') !== preview.revision) {
    fail('安装预览 revision 不匹配，请重新预览', 409, 'ASSET_INSTALL_REVISION_CONFLICT');
  }
  const version = findVersion(repository, preview.versionId);
  const files = validateStoredFiles(repository, version);
  const currentHash =
    version.assetType === 'business_map'
      ? readCurrentTreeHash(targetRoot, version.assetType, preview.targetAssetId, version)
      : fileHashTree(currentFiles(targetRoot, version.assetType, preview.targetAssetId, version));
  if (currentHash !== preview.currentHash) {
    fail('目标资产在预览后已经变化，请重新预览', 409, 'ASSET_TARGET_CHANGED');
  }
  const previous = installationStore.installations
    .filter(
      (item) =>
        item.assetType === version.assetType &&
        item.targetSpaceId === preview.targetSpace.id &&
        item.targetAssetId === preview.targetAssetId,
    )
    .at(-1);
  let backupVersionId = '';
  backupVersionId = backupExistingTarget(
    targetRoot,
    version.assetType,
    preview.targetAssetId,
    version,
    repository,
  );
  applyVersionFiles(targetRoot, version, files, preview.targetAssetId);
  const installation = {
    id: `avi_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`,
    operation: preview.operation,
    versionId: version.id,
    assetType: version.assetType,
    assetName: version.name,
    targetSpaceId: preview.targetSpace.id,
    targetSpaceName: preview.targetSpace.name,
    targetAssetId: preview.targetAssetId,
    contentHash: version.contentHash,
    previousVersionId: previous?.versionId || '',
    backupVersionId,
    idempotencyKey,
    installedAt: now(),
    secretsReturned: false,
  };
  installationStore.installations.push(installation);
  saveInstallations(targetRoot, installationStore);
  store.previews = store.previews.filter((item) => item.id !== preview.id);
  savePreviewStore(targetRoot, store);
  return { installation, duplicate: false };
}

export function listAssetInstallations(targetRoot, options = {}) {
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 100));
  return {
    installations: readInstallations(path.resolve(targetRoot))
      .installations.slice(-limit)
      .reverse(),
    secretsReturned: false,
  };
}

function syncPolicyStoreFile(targetRoot) {
  return spaceLocalFile(targetRoot, 'asset-versions', 'sync-policies.json');
}

function readSyncPolicies(targetRoot) {
  const value = readJson(syncPolicyStoreFile(targetRoot), null);
  return {
    version: 1,
    policies: Array.isArray(value?.policies) ? value.policies : [],
  };
}

function saveSyncPolicies(targetRoot, store) {
  writeAtomic(syncPolicyStoreFile(targetRoot), jsonBuffer(store));
}

function targetCurrentHash(targetRoot, version, targetAssetId) {
  return version.assetType === 'business_map'
    ? readCurrentTreeHash(targetRoot, version.assetType, targetAssetId, version)
    : fileHashTree(currentFiles(targetRoot, version.assetType, targetAssetId, version));
}

function latestPolicyVersion(repository, policy) {
  const candidates = readRegistry(repository)
    .versions.filter((item) => {
      if (policy.versionId) return item.id === policy.versionId;
      if (item.assetType !== policy.assetType) return false;
      if (policy.sourceSpaceId && item.sourceSpace?.id !== policy.sourceSpaceId) return false;
      return item.name === policy.assetName || item.assetId === policy.assetId;
    })
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  if (!candidates.length) fail('没有找到策略匹配的资产版本', 404, 'ASSET_VERSION_NOT_FOUND');
  return candidates[0];
}

export function inspectAssetDrift(input = {}, options = {}) {
  const repository = getAssetVersionRepository(options);
  const targetRoot = path.resolve(input.targetRoot || '');
  const installationStore = readInstallations(targetRoot);
  const installation = installationStore.installations
    .filter(
      (item) =>
        (!input.assetType || item.assetType === input.assetType) &&
        (!input.targetAssetId || item.targetAssetId === input.targetAssetId),
    )
    .at(-1);
  if (!installation) {
    return {
      drifted: false,
      tracked: false,
      installation: null,
      currentHash: '',
      installedHash: '',
      secretsReturned: false,
    };
  }
  const version = findVersion(repository, installation.versionId);
  const currentHash = targetCurrentHash(targetRoot, version, installation.targetAssetId);
  return {
    drifted: currentHash !== installation.contentHash,
    tracked: true,
    installation,
    currentHash,
    installedHash: installation.contentHash,
    versionId: installation.versionId,
    secretsReturned: false,
  };
}

function applyPolicySync(policy, input, options) {
  const repository = getAssetVersionRepository(options);
  const targetRoot = path.resolve(input.targetRoot || '');
  const version = latestPolicyVersion(repository, policy);
  const targetAssetId = normalizedTargetAssetId(version, policy.targetAssetId);
  const installation = readInstallations(targetRoot)
    .installations.filter(
      (item) => item.assetType === policy.assetType && item.targetAssetId === targetAssetId,
    )
    .at(-1);
  const currentHash = targetCurrentHash(targetRoot, version, targetAssetId);
  const installedHash = installation?.contentHash || '';
  const drifted = Boolean(installation) && currentHash !== installedHash;
  const upToDate = currentHash === version.contentHash;
  if (upToDate) {
    return {
      status: 'up_to_date',
      versionId: version.id,
      currentHash,
      installedHash,
      drifted,
      secretsReturned: false,
    };
  }
  const previewResult = previewAssetInstall(
    {
      versionId: version.id,
      targetRoot,
      targetSpace: {
        id: clean(input.targetSpace?.id, 120),
        name: clean(input.targetSpace?.name, 200),
      },
      targetAssetId,
      operation: 'install',
    },
    { repositoryRoot: repository },
  );
  const emptyHash = version.assetType === 'business_map' ? sha256('') : fileHashTree([]);
  if ((!installation && currentHash !== emptyHash) || drifted) {
    return {
      status: 'conflict',
      reason: installation ? 'target_drifted' : 'untracked_local_content',
      versionId: version.id,
      preview: previewResult.preview,
      currentHash,
      installedHash,
      drifted: true,
      secretsReturned: false,
    };
  }
  if (!policy.autoApply || input.dryRun === true) {
    return {
      status: 'preview_ready',
      versionId: version.id,
      preview: previewResult.preview,
      currentHash,
      installedHash,
      drifted: false,
      secretsReturned: false,
    };
  }
  const applied = applyAssetInstall(
    {
      targetRoot,
      previewId: previewResult.preview.id,
      expectedRevision: previewResult.preview.revision,
      confirm: true,
      idempotencyKey: `asset-policy:${policy.id}:${version.id}:${previewResult.preview.revision}`,
    },
    { repositoryRoot: repository },
  );
  return {
    status: 'updated',
    versionId: version.id,
    preview: previewResult.preview,
    installation: applied.installation,
    currentHash,
    installedHash,
    drifted: false,
    secretsReturned: false,
  };
}

export function listAssetSyncPolicies(targetRoot) {
  return {
    policies: readSyncPolicies(path.resolve(targetRoot)).policies,
    secretsReturned: false,
  };
}

export function saveAssetSyncPolicy(input = {}, options = {}) {
  const targetRoot = path.resolve(input.targetRoot || '');
  if (!targetRoot || !fs.existsSync(targetRoot)) fail('目标空间目录不存在');
  const assetType = clean(input.assetType, 40);
  if (!ASSET_TYPES.includes(assetType)) fail(`assetType 不支持：${assetType}`);
  const assetId = safeAssetId(input.assetId || input.assetName);
  const store = readSyncPolicies(targetRoot);
  const idempotencyKey = clean(input.idempotencyKey, 120);
  if (idempotencyKey) {
    const duplicate = store.policies.find((item) => item.idempotencyKey === idempotencyKey);
    if (duplicate) return { policy: duplicate, duplicate: true, secretsReturned: false };
  }
  const intervalMinutes = Math.max(
    5,
    Math.min(43_200, Math.trunc(Number(input.intervalMinutes) || 60)),
  );
  const policy = {
    id: `asp_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`,
    assetType,
    assetId,
    assetName: clean(input.assetName || input.name, 300) || path.posix.basename(assetId),
    targetAssetId: '',
    sourceSpaceId: clean(input.sourceSpaceId, 120),
    versionId: clean(input.versionId, 120),
    autoApply: input.autoApply === true,
    intervalMinutes,
    idempotencyKey,
    enabled: input.enabled !== false,
    createdAt: now(),
    lastRunAt: '',
    nextRunAt: now(),
    lastStatus: '',
  };
  const version = latestPolicyVersion(getAssetVersionRepository(options), policy);
  policy.targetAssetId = normalizedTargetAssetId(
    version,
    clean(input.targetAssetId, 500) || assetId,
  );
  store.policies.push(policy);
  saveSyncPolicies(targetRoot, store);
  return { policy, duplicate: false, secretsReturned: false };
}

export function runAssetSyncPolicy(input = {}, options = {}) {
  const targetRoot = path.resolve(input.targetRoot || '');
  const store = readSyncPolicies(targetRoot);
  const policy = store.policies.find((item) => item.id === clean(input.policyId, 120));
  if (!policy) fail('同步策略不存在', 404, 'ASSET_SYNC_POLICY_NOT_FOUND');
  const result = applyPolicySync(policy, input, options);
  policy.lastRunAt = now();
  policy.lastStatus = result.status;
  policy.nextRunAt = new Date(Date.now() + policy.intervalMinutes * 60 * 1000).toISOString();
  saveSyncPolicies(targetRoot, store);
  return { policy, result, secretsReturned: false };
}

export function runDueAssetSyncPolicies(input = {}, options = {}) {
  const targetRoot = path.resolve(input.targetRoot || '');
  const store = readSyncPolicies(targetRoot);
  const nowMs = input.now ? Date.parse(input.now) : Date.now();
  const results = [];
  for (const policy of store.policies) {
    if (!policy.enabled) continue;
    if (input.force !== true && Date.parse(policy.nextRunAt || 0) > nowMs) continue;
    const result = applyPolicySync(policy, input, options);
    policy.lastRunAt = new Date(nowMs).toISOString();
    policy.lastStatus = result.status;
    policy.nextRunAt = new Date(nowMs + policy.intervalMinutes * 60 * 1000).toISOString();
    results.push({ policyId: policy.id, ...result });
  }
  saveSyncPolicies(targetRoot, store);
  return { results, secretsReturned: false };
}

function retentionPlan(input = {}, options = {}) {
  const repository = getAssetVersionRepository(options);
  const registry = readRegistry(repository);
  const keepLatest = Math.max(1, Math.min(500, Math.trunc(Number(input.keepLatest) || 10)));
  const keepDays = Math.max(0, Math.min(3650, Number(input.keepDays) || 0));
  const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000;
  const pinned = new Set(
    (Array.isArray(input.pinnedVersionIds) ? input.pinnedVersionIds : []).map((item) =>
      clean(item, 120),
    ),
  );
  const installed = new Set();
  for (const targetRoot of Array.isArray(input.targetRoots) ? input.targetRoots : []) {
    for (const item of readInstallations(path.resolve(targetRoot)).installations) {
      if (item.versionId) installed.add(item.versionId);
      if (item.backupVersionId) installed.add(item.backupVersionId);
    }
  }
  const groups = new Map();
  for (const version of registry.versions) {
    const key = `${version.assetType}:${version.assetId}:${version.sourceSpace?.id || ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(version);
  }
  const remove = [];
  const kept = [];
  for (const versions of groups.values()) {
    versions.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
    versions.forEach((version, index) => {
      const recentEnough = keepDays > 0 && Date.parse(version.createdAt || 0) >= cutoff;
      const reason = pinned.has(version.id)
        ? 'pinned'
        : installed.has(version.id)
          ? 'installed_or_backup'
          : index < keepLatest
            ? 'keep_latest'
            : recentEnough
              ? 'keep_days'
              : '';
      if (reason) kept.push({ id: version.id, reason });
      else remove.push(version);
    });
  }
  return {
    repository,
    registry,
    remove: remove.map((item) => ({
      id: item.id,
      assetType: item.assetType,
      assetId: item.assetId,
      version: item.version,
      createdAt: item.createdAt,
      byteSize: item.byteSize || 0,
    })),
    kept,
    reclaimedBytes: remove.reduce((total, item) => total + (item.byteSize || 0), 0),
  };
}

export function previewAssetRetention(input = {}, options = {}) {
  const plan = retentionPlan(input, options);
  return {
    candidates: plan.remove,
    kept: plan.kept,
    reclaimedBytes: plan.reclaimedBytes,
    confirmRequired: true,
    secretsReturned: false,
  };
}

export function pruneAssetVersions(input = {}, options = {}) {
  if (input.confirm !== true) {
    fail('版本清理必须显式确认 confirm=true', 409, 'ASSET_RETENTION_CONFIRMATION_REQUIRED');
  }
  const plan = retentionPlan(input, options);
  const removeIds = new Set(plan.remove.map((item) => item.id));
  for (const id of removeIds) {
    const versionDir = path.join(plan.repository, 'versions', id);
    if (fs.existsSync(versionDir)) fs.rmSync(versionDir, { recursive: true, force: true });
  }
  plan.registry.versions = plan.registry.versions.filter((item) => !removeIds.has(item.id));
  saveRegistry(plan.repository, plan.registry);
  return {
    removed: plan.remove,
    reclaimedBytes: plan.reclaimedBytes,
    secretsReturned: false,
  };
}
