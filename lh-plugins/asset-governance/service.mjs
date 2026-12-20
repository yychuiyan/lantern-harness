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

function collectTree(base, relative) {
  const root = path.resolve(base);
  const start = safeAssetId(relative, true);
  const source = start === '.' ? root : inside(root, start);
  if (!fs.existsSync(source)) fail(`资产不存在：${start}`, 404, 'ASSET_NOT_FOUND');
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) fail('资产路径不允许符号链接');
  if (stat.isFile()) {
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
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) files.push({ path: rel, data: fs.readFileSync(abs) });
      else fail(`资产包含不支持的文件类型：${rel}`);
    }
  };
  walk(source);
  return { kind: 'directory', assetId: start, files, metadata: {} };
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
