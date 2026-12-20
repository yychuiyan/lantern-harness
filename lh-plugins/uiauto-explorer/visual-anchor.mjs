/**
 * 受控视觉锚点：用元素截图缩小候选，再返回可写进脚本的语义定位器。
 *
 * 坐标只用于限制同一视口内的检索区域，不保存为点击动作；视觉分数只参与
 * 候选筛选，最终推荐仍须通过唯一性与语义兼容校验。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import sharp from 'sharp';

import {
  normalizeLocatorAlternatives,
  normalizeLocatorSemantic,
  normalizeLocatorSpec,
} from './locator-metadata.mjs';
import { redactObservationText } from './observations.mjs';

export const VISUAL_ANCHOR_CONTRACT_VERSION = 1;
export const VISUAL_ANCHOR_VERSION = 1;
export const VISUAL_ANCHOR_SIGNATURE_VERSION = 1;
export const VISUAL_ANCHOR_STORE_VERSION = 1;
export const VISUAL_ANCHOR_SCOPES = Object.freeze(['region', 'viewport']);

export const VISUAL_ANCHOR_DEFAULT_THRESHOLD = 0.86;
export const VISUAL_ANCHOR_DEFAULT_MARGIN = 0.04;
export const VISUAL_ANCHOR_DEFAULT_REGION_PADDING = 64;
export const VISUAL_ANCHOR_MAX_CANDIDATES = 80;

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_MODEL_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 12_000_000;
const MAX_IMAGE_DIMENSION = 16_384;
const SIGNATURE_SIZE = 16;
const SIGNATURE_CHANNELS = 3;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SAFE_ID = /^[A-Za-z0-9_-]{1,96}$/;
const SAFE_ANCHOR_ID = /^anc_[A-Za-z0-9_-]{1,96}$/;

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function fail(message, statusCode = 400, code = 'VISUAL_ANCHOR_INPUT_INVALID') {
  throw Object.assign(new Error(message), { statusCode, code });
}

function requireSafeId(value, pattern, label) {
  const id = clean(value, 120);
  if (!pattern.test(id)) fail(`${label}不合法`, 400, 'VISUAL_ANCHOR_INPUT_INVALID');
  return id;
}

function optionalSafeId(value, label) {
  const id = clean(value, 120);
  return id ? requireSafeId(id, SAFE_ID, label) : '';
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function writeFileAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, value, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function round(value, digits = 6) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function hasPngSignature(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= PNG_SIGNATURE.length &&
    buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  );
}

async function inspectPng(buffer, label = '视觉锚点图片') {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer || []);
  if (buffer.length > MAX_IMAGE_BYTES) {
    fail(`${label}超过 16MB 上限`, 413, 'VISUAL_ANCHOR_IMAGE_TOO_LARGE');
  }
  if (!hasPngSignature(buffer)) {
    fail(`${label}不是有效 PNG`, 415, 'VISUAL_ANCHOR_IMAGE_INVALID');
  }
  let metadata;
  try {
    metadata = await sharp(buffer, {
      limitInputPixels: MAX_IMAGE_PIXELS,
      sequentialRead: true,
    }).metadata();
  } catch {
    fail(`${label}无法解码`, 415, 'VISUAL_ANCHOR_IMAGE_INVALID');
  }
  if (
    metadata.format !== 'png' ||
    !Number.isInteger(metadata.width) ||
    !Number.isInteger(metadata.height) ||
    metadata.width < 1 ||
    metadata.height < 1 ||
    metadata.width > MAX_IMAGE_DIMENSION ||
    metadata.height > MAX_IMAGE_DIMENSION ||
    metadata.width * metadata.height > MAX_IMAGE_PIXELS
  ) {
    fail(`${label}尺寸超过视觉锚点上限`, 413, 'VISUAL_ANCHOR_IMAGE_INVALID');
  }
  return { width: metadata.width, height: metadata.height };
}

function decodeSignatureGrid(signature) {
  if (!signature || signature.version !== VISUAL_ANCHOR_SIGNATURE_VERSION) {
    fail('视觉锚点签名版本不合法', 400, 'VISUAL_ANCHOR_SIGNATURE_INVALID');
  }
  let grid;
  try {
    grid = Buffer.from(String(signature.grid || ''), 'base64');
  } catch {
    grid = Buffer.alloc(0);
  }
  const expected = SIGNATURE_SIZE * SIGNATURE_SIZE * SIGNATURE_CHANNELS;
  if (grid.length !== expected) {
    fail('视觉锚点签名数据不完整', 400, 'VISUAL_ANCHOR_SIGNATURE_INVALID');
  }
  return grid;
}

/** 把 PNG 归一成 16×16 RGB 网格，返回可持久化的确定性视觉签名。 */
export async function createVisualAnchorSignature(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer || []);
  const image = await inspectPng(buffer);
  let grid;
  try {
    grid = await sharp(buffer, {
      limitInputPixels: MAX_IMAGE_PIXELS,
      sequentialRead: true,
    })
      .resize(SIGNATURE_SIZE, SIGNATURE_SIZE, { fit: 'fill' })
      .removeAlpha()
      .raw()
      .toBuffer();
  } catch {
    fail('视觉锚点签名生成失败', 415, 'VISUAL_ANCHOR_IMAGE_INVALID');
  }
  return {
    version: VISUAL_ANCHOR_SIGNATURE_VERSION,
    width: image.width,
    height: image.height,
    aspectRatio: round(image.width / image.height),
    grid: grid.toString('base64'),
  };
}

function grayscale(grid) {
  const pixels = grid.length / SIGNATURE_CHANNELS;
  const result = new Float64Array(pixels);
  for (let index = 0; index < pixels; index += 1) {
    const offset = index * SIGNATURE_CHANNELS;
    result[index] = 0.299 * grid[offset] + 0.587 * grid[offset + 1] + 0.114 * grid[offset + 2];
  }
  return result;
}

function centeredVector(values) {
  let mean = 0;
  for (const value of values) mean += value;
  mean /= values.length || 1;
  let squared = 0;
  const centered = new Float64Array(values.length);
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index] - mean;
    centered[index] = value;
    squared += value * value;
  }
  return { centered, norm: Math.sqrt(squared) };
}

/** 比较两个锚点签名：配色、归一化结构和宽高比分别计分。 */
export function compareVisualAnchorSignatures(expected, actual) {
  const left = decodeSignatureGrid(expected);
  const right = decodeSignatureGrid(actual);
  let colorDifference = 0;
  for (let index = 0; index < left.length; index += 1) {
    colorDifference += Math.abs(left[index] - right[index]);
  }
  const colorScore = 1 - colorDifference / (left.length * 255);
  const leftLuma = centeredVector(grayscale(left));
  const rightLuma = centeredVector(grayscale(right));
  let structureScore = 0;
  if (leftLuma.norm < 1e-6 || rightLuma.norm < 1e-6) {
    structureScore = leftLuma.norm < 1e-6 && rightLuma.norm < 1e-6 ? 1 : 0;
  } else {
    let covariance = 0;
    for (let index = 0; index < leftLuma.centered.length; index += 1) {
      covariance += leftLuma.centered[index] * rightLuma.centered[index];
    }
    structureScore = covariance / (leftLuma.norm * rightLuma.norm);
    structureScore = Math.max(0, Math.min(1, structureScore));
  }
  const expectedAspect = Number(expected.aspectRatio);
  const actualAspect = Number(actual.aspectRatio);
  if (!Number.isFinite(expectedAspect) || !Number.isFinite(actualAspect)) {
    fail('视觉锚点宽高比不合法', 400, 'VISUAL_ANCHOR_SIGNATURE_INVALID');
  }
  const aspectDifference = Math.abs(Math.log(expectedAspect / actualAspect));
  const aspectScore = 1 - Math.min(1, aspectDifference / Math.log(4));
  const score = colorScore * 0.45 + structureScore * 0.4 + aspectScore * 0.15;
  return {
    score: round(Math.max(0, Math.min(1, score))),
    colorScore: round(Math.max(0, Math.min(1, colorScore))),
    structureScore: round(structureScore),
    aspectScore: round(Math.max(0, Math.min(1, aspectScore))),
  };
}

function normalizeViewport(raw) {
  if (!raw || typeof raw !== 'object') {
    fail('视觉锚点缺少视口尺寸', 400, 'VISUAL_ANCHOR_VIEWPORT_INVALID');
  }
  const width = Math.trunc(Number(raw.width));
  const height = Math.trunc(Number(raw.height));
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION
  ) {
    fail('视觉锚点视口尺寸不合法', 400, 'VISUAL_ANCHOR_VIEWPORT_INVALID');
  }
  return { width, height };
}

function normalizeRegion(raw, viewport) {
  if (!raw || typeof raw !== 'object') {
    fail('视觉锚点缺少元素区域', 400, 'VISUAL_ANCHOR_REGION_INVALID');
  }
  const x = Math.round(Number(raw.x));
  const y = Math.round(Number(raw.y));
  const width = Math.round(Number(raw.width));
  const height = Math.round(Number(raw.height));
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 4 ||
    height < 4 ||
    x < -1 ||
    y < -1 ||
    x + width > viewport.width + 1 ||
    y + height > viewport.height + 1
  ) {
    fail('视觉锚点元素必须完整位于捕获视口内，区域至少为 4×4', 400, 'VISUAL_ANCHOR_REGION_INVALID');
  }
  return {
    x: Math.max(0, x),
    y: Math.max(0, y),
    width,
    height,
  };
}

export function normalizeVisualAnchorMatchOptions(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('视觉锚点解析参数必须是对象', 400, 'VISUAL_ANCHOR_OPTIONS_INVALID');
  }
  if (raw.scope !== undefined && !VISUAL_ANCHOR_SCOPES.includes(raw.scope)) {
    fail(
      `视觉锚点 scope 只能是 ${VISUAL_ANCHOR_SCOPES.join(' / ')}`,
      400,
      'VISUAL_ANCHOR_OPTIONS_INVALID',
    );
  }
  const scope = VISUAL_ANCHOR_SCOPES.includes(raw.scope) ? raw.scope : 'region';
  const threshold = Number(raw.threshold ?? VISUAL_ANCHOR_DEFAULT_THRESHOLD);
  const margin = Number(raw.margin ?? VISUAL_ANCHOR_DEFAULT_MARGIN);
  const regionPadding = Number(raw.regionPadding ?? VISUAL_ANCHOR_DEFAULT_REGION_PADDING);
  const maxCandidates = Number(raw.maxCandidates ?? 40);
  if (!Number.isFinite(threshold) || threshold < 0.7 || threshold > 1) {
    fail('视觉锚点 threshold 必须在 0.7–1 之间', 400, 'VISUAL_ANCHOR_OPTIONS_INVALID');
  }
  if (!Number.isFinite(margin) || margin < 0 || margin > 0.5) {
    fail('视觉锚点 margin 必须在 0–0.5 之间', 400, 'VISUAL_ANCHOR_OPTIONS_INVALID');
  }
  if (!Number.isFinite(regionPadding) || regionPadding < 0 || regionPadding > 512) {
    fail('视觉锚点 regionPadding 必须在 0–512 之间', 400, 'VISUAL_ANCHOR_OPTIONS_INVALID');
  }
  if (
    !Number.isFinite(maxCandidates) ||
    maxCandidates < 1 ||
    maxCandidates > VISUAL_ANCHOR_MAX_CANDIDATES
  ) {
    fail(
      `视觉锚点 maxCandidates 必须在 1–${VISUAL_ANCHOR_MAX_CANDIDATES} 之间`,
      400,
      'VISUAL_ANCHOR_OPTIONS_INVALID',
    );
  }
  return {
    scope,
    threshold: round(threshold),
    margin: round(margin),
    regionPadding: Math.trunc(regionPadding),
    maxCandidates: Math.trunc(maxCandidates),
  };
}

function nameDigest(semantic) {
  return semantic.name ? sha256(semantic.name).slice(0, 24) : '';
}

export function buildVisualAnchorIdentity(semanticInput) {
  const semantic = normalizeLocatorSemantic(semanticInput);
  if (!semantic?.strong) {
    fail('视觉锚点需要强语义指纹（testid 或可访问名称）', 400, 'VISUAL_ANCHOR_SEMANTIC_WEAK');
  }
  return {
    tag: semantic.tag,
    role: semantic.role,
    testId: semantic.testId,
    nameDigest: nameDigest(semantic),
    strong: true,
  };
}

export function visualAnchorSemanticMatches(anchor, actualInput) {
  const actual = normalizeLocatorSemantic(actualInput);
  const identity =
    anchor?.identity || (anchor?.semantic ? buildVisualAnchorIdentity(anchor.semantic) : null);
  if (!actual || !identity) {
    return {
      compatible: false,
      reason: 'semantic_invalid',
      nameChanged: false,
    };
  }
  if (identity.tag && actual.tag !== identity.tag) {
    return {
      compatible: false,
      reason: 'tag_mismatch',
      nameChanged: false,
    };
  }
  if (identity.role && actual.role !== identity.role) {
    return {
      compatible: false,
      reason: 'role_mismatch',
      nameChanged: false,
    };
  }
  if (identity.testId && actual.testId !== identity.testId) {
    return {
      compatible: false,
      reason: 'testid_mismatch',
      nameChanged: false,
    };
  }
  const actualDigest = nameDigest(actual);
  return {
    compatible: true,
    reason: '',
    nameChanged: Boolean(
      identity.nameDigest && actualDigest && identity.nameDigest !== actualDigest,
    ),
  };
}

function anchorsDir(baseDir) {
  return path.join(path.resolve(baseDir), 'visual', 'anchors');
}

function anchorStoreFile(baseDir) {
  return path.join(anchorsDir(baseDir), 'store.json');
}

export function visualAnchorImagePath(baseDir, id) {
  return path.join(anchorsDir(baseDir), `${requireSafeId(id, SAFE_ANCHOR_ID, '视觉锚点 ID')}.png`);
}

function defaultStore() {
  return {
    version: VISUAL_ANCHOR_STORE_VERSION,
    revision: 0,
    anchors: [],
  };
}

function readStore(baseDir) {
  let store;
  try {
    store = readJson(anchorStoreFile(baseDir));
  } catch {
    fail('视觉锚点存储损坏', 500, 'VISUAL_ANCHOR_STORE_CORRUPT');
  }
  if (!store) return defaultStore();
  if (
    store.version !== VISUAL_ANCHOR_STORE_VERSION ||
    !Number.isInteger(store.revision) ||
    store.revision < 0 ||
    !Array.isArray(store.anchors)
  ) {
    fail('视觉锚点存储版本不合法', 500, 'VISUAL_ANCHOR_STORE_CORRUPT');
  }
  return store;
}

function writeStore(baseDir, store) {
  writeJsonAtomic(anchorStoreFile(baseDir), store);
}

function publicAnchor(record) {
  const { signature, ...rest } = record;
  return {
    ...rest,
    signature: signature
      ? {
          version: signature.version,
          width: signature.width,
          height: signature.height,
          aspectRatio: signature.aspectRatio,
        }
      : null,
  };
}

function validRecord(record) {
  return Boolean(
    record &&
    record.version === VISUAL_ANCHOR_VERSION &&
    record.kind === 'visual-anchor' &&
    SAFE_ANCHOR_ID.test(String(record.id || '')) &&
    record.signature &&
    record.viewport &&
    record.region,
  );
}

function readRecord(baseDir, id) {
  requireSafeId(id, SAFE_ANCHOR_ID, '视觉锚点 ID');
  const store = readStore(baseDir);
  const record = store.anchors.find((item) => item.id === id);
  if (!record || !validRecord(record)) return null;
  const imageFile = visualAnchorImagePath(baseDir, id);
  if (!fs.existsSync(imageFile)) return null;
  return { ...record, imageFile };
}

export async function saveVisualAnchor(baseDir, sourceFile, metadata = {}) {
  const source = path.resolve(String(sourceFile || ''));
  let buffer;
  try {
    buffer = fs.readFileSync(source);
  } catch {
    fail('视觉锚点源文件不存在', 404, 'VISUAL_ANCHOR_SOURCE_MISSING');
  }
  const imageInfo = await inspectPng(buffer);
  const signature = await createVisualAnchorSignature(buffer);
  const viewport = normalizeViewport(metadata.viewport);
  const region = normalizeRegion(metadata.region, viewport);
  const semantic = normalizeLocatorSemantic(metadata.semantic);
  const identity = buildVisualAnchorIdentity(semantic);
  const locator = normalizeLocatorSpec(metadata.locator);
  if (!locator) {
    fail('视觉锚点缺少可写进脚本的语义定位器', 400, 'VISUAL_ANCHOR_LOCATOR_REQUIRED');
  }
  const alternatives = normalizeLocatorAlternatives(metadata.alternatives);
  const id = `anc_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date().toISOString();
  const record = {
    version: VISUAL_ANCHOR_VERSION,
    contractVersion: VISUAL_ANCHOR_CONTRACT_VERSION,
    kind: 'visual-anchor',
    id,
    createdAt: now,
    sessionId: optionalSafeId(metadata.sessionId, '会话 ID'),
    runId: optionalSafeId(metadata.runId, '运行 ID'),
    stepId: optionalSafeId(metadata.stepId, '步骤 ID'),
    key: clean(metadata.key, 160),
    url: redactObservationText(metadata.url || '').slice(0, 4000),
    title: redactObservationText(metadata.title || '').slice(0, 1000),
    viewport,
    region,
    frameId: clean(metadata.frameId, 80),
    pageId: clean(metadata.pageId, 80),
    locator,
    alternatives,
    semantic: {
      ...semantic,
      name: redactObservationText(semantic.name || '').slice(0, 200),
    },
    identity,
    image: {
      mediaType: 'image/png',
      width: imageInfo.width,
      height: imageInfo.height,
      bytes: buffer.length,
      sha256: sha256(buffer),
    },
    signature,
  };
  const imageFile = visualAnchorImagePath(baseDir, id);
  try {
    writeFileAtomic(imageFile, buffer);
    const store = readStore(baseDir);
    store.anchors.push(record);
    store.revision += 1;
    writeStore(baseDir, store);
    return {
      contractVersion: VISUAL_ANCHOR_CONTRACT_VERSION,
      revision: store.revision,
      anchor: publicAnchor(record),
    };
  } catch (error) {
    fs.rmSync(imageFile, { force: true });
    throw error;
  }
}

export function getVisualAnchor(baseDir, id) {
  const record = readRecord(baseDir, id);
  if (!record) fail('视觉锚点不存在', 404, 'VISUAL_ANCHOR_NOT_FOUND');
  const { imageFile: _imageFile, ...view } = record;
  return publicAnchor(view);
}

export function getVisualAnchorRecord(baseDir, id) {
  const record = readRecord(baseDir, id);
  if (!record) fail('视觉锚点不存在', 404, 'VISUAL_ANCHOR_NOT_FOUND');
  return record;
}

export function listVisualAnchors(baseDir, raw = {}) {
  const store = readStore(baseDir);
  const sessionId = optionalSafeId(raw.sessionId, '会话 ID');
  const key = clean(raw.key, 160);
  const items = store.anchors
    .filter((item) => validRecord(item))
    .filter((item) => !sessionId || item.sessionId === sessionId)
    .filter((item) => !key || item.key === key)
    .map(publicAnchor)
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  const limit = Math.max(1, Math.min(100, Math.trunc(Number(raw.limit)) || 20));
  const offset = Math.max(0, Math.trunc(Number(raw.offset)) || 0);
  const anchors = items.slice(offset, offset + limit);
  return {
    contractVersion: VISUAL_ANCHOR_CONTRACT_VERSION,
    revision: store.revision,
    anchors,
    total: items.length,
    limit,
    offset,
    nextOffset: offset + anchors.length < items.length ? offset + anchors.length : null,
  };
}

export function readVisualAnchorImageData(baseDir, raw = {}, options = {}) {
  const id = requireSafeId(raw.anchorId || raw.id, SAFE_ANCHOR_ID, '视觉锚点 ID');
  const record = getVisualAnchorRecord(baseDir, id);
  const data = fs.readFileSync(record.imageFile);
  if (options.forModel === true && data.length > MAX_MODEL_IMAGE_BYTES) {
    fail('视觉锚点图片超过 8MB，不能发送给模型', 413, 'VISUAL_ANCHOR_IMAGE_TOO_LARGE');
  }
  return {
    kind: 'anchor',
    anchorId: id,
    mediaType: 'image/png',
    bytes: data.length,
    sha256: record.image.sha256,
    width: record.image.width,
    height: record.image.height,
    data,
  };
}

export function pruneVisualAnchors(baseDir, raw = {}) {
  if (raw.confirm !== true) {
    fail('清理视觉锚点必须显式确认 confirm=true', 400, 'VISUAL_ANCHOR_CONFIRM_REQUIRED');
  }
  const retainDays = Number(raw.retainDays);
  if (!Number.isInteger(retainDays) || retainDays < 1 || retainDays > 3650) {
    fail('retainDays 必须是 1–3650 的整数', 400, 'VISUAL_ANCHOR_RETENTION_INVALID');
  }
  const cutoffMs = Date.now() - retainDays * 24 * 60 * 60 * 1000;
  const cutoff = new Date(cutoffMs).toISOString();
  const store = readStore(baseDir);
  const keep = [];
  let removed = 0;
  for (const record of store.anchors) {
    if (!validRecord(record)) {
      keep.push(record);
      continue;
    }
    const createdAt = Date.parse(record.createdAt);
    if (!Number.isFinite(createdAt) || createdAt >= cutoffMs) {
      keep.push(record);
      continue;
    }
    fs.rmSync(visualAnchorImagePath(baseDir, record.id), { force: true });
    removed += 1;
  }
  if (removed > 0) {
    store.anchors = keep;
    store.revision += 1;
    writeStore(baseDir, store);
  }
  return {
    contractVersion: VISUAL_ANCHOR_CONTRACT_VERSION,
    retainDays,
    cutoff,
    removed,
    revision: store.revision,
  };
}

export function visualAnchorContractSummary() {
  return {
    version: VISUAL_ANCHOR_CONTRACT_VERSION,
    signatureVersion: VISUAL_ANCHOR_SIGNATURE_VERSION,
    scopes: [...VISUAL_ANCHOR_SCOPES],
    defaults: {
      threshold: VISUAL_ANCHOR_DEFAULT_THRESHOLD,
      margin: VISUAL_ANCHOR_DEFAULT_MARGIN,
      regionPadding: VISUAL_ANCHOR_DEFAULT_REGION_PADDING,
      maxCandidates: VISUAL_ANCHOR_MAX_CANDIDATES,
    },
  };
}
