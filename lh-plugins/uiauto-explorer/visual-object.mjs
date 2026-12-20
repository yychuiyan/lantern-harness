/**
 * Canvas / 图表 / 地图 / 上传预览等视觉对象的证据能力。
 *
 * 这些对象通常没有稳定 DOM 子节点或强语义，因此这里只保存裁剪图、
 * 推断类型、空白 / 内容指标和两次捕获的外观差异；不产出坐标点击或语义定位器。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import sharp from 'sharp';

import { redactObservationText } from './observations.mjs';
import {
  compareVisualAnchorSignatures,
  createVisualAnchorSignature,
  VISUAL_ANCHOR_SIGNATURE_VERSION,
} from './visual-anchor.mjs';

export const VISUAL_OBJECT_CONTRACT_VERSION = 1;
export const VISUAL_OBJECT_VERSION = 1;
export const VISUAL_OBJECT_STORE_VERSION = 1;
export const VISUAL_OBJECT_KINDS = Object.freeze([
  'canvas',
  'chart',
  'map',
  'upload-preview',
  'generic',
]);
export const VISUAL_OBJECT_COMPARE_STATUSES = Object.freeze([
  'identical',
  'changed',
  'incomparable',
]);

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_MODEL_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 12_000_000;
const MAX_IMAGE_DIMENSION = 16_384;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SAFE_ID = /^[A-Za-z0-9_-]{1,96}$/;
const SAFE_OBJECT_ID = /^vobj_[A-Za-z0-9_-]{1,96}$/;

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function fail(message, statusCode = 400, code = 'VISUAL_OBJECT_INPUT_INVALID') {
  throw Object.assign(new Error(message), { statusCode, code });
}

function requireSafeId(value, pattern, label) {
  const id = clean(value, 120);
  if (!pattern.test(id)) fail(`${label}不合法`, 400, 'VISUAL_OBJECT_INPUT_INVALID');
  return id;
}

function optionalSafeId(value, label) {
  const id = clean(value, 120);
  return id ? requireSafeId(id, SAFE_ID, label) : '';
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function round(value, digits = 6) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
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

function hasPngSignature(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= PNG_SIGNATURE.length &&
    buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  );
}

async function inspectPng(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer || []);
  if (buffer.length > MAX_IMAGE_BYTES) {
    fail('视觉对象图片超过 16MB 上限', 413, 'VISUAL_OBJECT_IMAGE_TOO_LARGE');
  }
  if (!hasPngSignature(buffer)) {
    fail('视觉对象图片不是有效 PNG', 415, 'VISUAL_OBJECT_IMAGE_INVALID');
  }
  let metadata;
  try {
    metadata = await sharp(buffer, {
      limitInputPixels: MAX_IMAGE_PIXELS,
      sequentialRead: true,
    }).metadata();
  } catch {
    fail('视觉对象图片无法解码', 415, 'VISUAL_OBJECT_IMAGE_INVALID');
  }
  if (
    metadata.format !== 'png' ||
    !Number.isInteger(metadata.width) ||
    !Number.isInteger(metadata.height) ||
    metadata.width < 4 ||
    metadata.height < 4 ||
    metadata.width > MAX_IMAGE_DIMENSION ||
    metadata.height > MAX_IMAGE_DIMENSION ||
    metadata.width * metadata.height > MAX_IMAGE_PIXELS
  ) {
    fail('视觉对象图片尺寸不合法', 413, 'VISUAL_OBJECT_IMAGE_INVALID');
  }
  return { width: metadata.width, height: metadata.height };
}

export function normalizeVisualObjectKindHint(value) {
  const kind = clean(value, 40).toLowerCase();
  if (!kind) return '';
  if (!VISUAL_OBJECT_KINDS.includes(kind)) {
    fail(
      `视觉对象 kindHint 只能是 ${VISUAL_OBJECT_KINDS.join(' / ')}`,
      400,
      'VISUAL_OBJECT_KIND_INVALID',
    );
  }
  return kind;
}

/**
 * 类型推断是证据摘要，不决定是否可以点击。
 * 显式 kindHint 优先；推断只使用元素类型、子节点和有限业务关键词。
 */
export function classifyVisualObject(raw = {}) {
  const kindHint = normalizeVisualObjectKindHint(raw.kindHint || raw.kind);
  if (kindHint) {
    return { kind: kindHint, kindSource: 'explicit', kindReason: '使用显式 kindHint' };
  }
  const tag = clean(raw.tag, 40).toLowerCase();
  const hintText = clean(
    [
      raw.hintText,
      raw.id,
      raw.className,
      raw.role,
      raw.name,
      raw.testId,
      raw.title,
      raw.ancestorHint,
    ]
      .filter(Boolean)
      .join(' '),
    1200,
  ).toLowerCase();
  const containsCanvas = raw.containsCanvas === true || tag === 'canvas';
  const containsSvg = raw.containsSvg === true || tag === 'svg';
  const containsImg = raw.containsImg === true || tag === 'img';
  const containsVisual =
    containsCanvas || containsSvg || containsImg || tag === 'video' || tag === 'object';
  const patterns = {
    map: /(?:地图|高德|百度地图|腾讯地图|mapbox|leaflet|amap|baidu-map|tencent-map|google[-_ ]?map|map[-_ ]?(?:view|container|canvas))/i,
    upload: /(?:上传|预览|拖拽|头像|upload|preview|dropzone|thumbnail|attachment[-_ ]?image)/i,
    chart: /(?:图表|趋势|折线|柱状|饼图|仪表盘|chart|echarts|highcharts|plotly|sparkline|graph)/i,
  };
  if (containsVisual && patterns.map.test(hintText)) {
    return { kind: 'map', kindSource: 'inferred', kindReason: '视觉节点含地图关键词' };
  }
  if (containsImg && patterns.upload.test(hintText)) {
    return {
      kind: 'upload-preview',
      kindSource: 'inferred',
      kindReason: '图片节点位于上传 / 预览语义环境',
    };
  }
  if (containsVisual && patterns.chart.test(hintText)) {
    return { kind: 'chart', kindSource: 'inferred', kindReason: '视觉节点含图表关键词' };
  }
  if (tag === 'canvas' || containsCanvas) {
    return { kind: 'canvas', kindSource: 'inferred', kindReason: '包含 canvas 节点' };
  }
  return { kind: 'generic', kindSource: 'fallback', kindReason: '未识别更具体的视觉对象类型' };
}

function signatureGrid(signature) {
  if (!signature || signature.version !== VISUAL_ANCHOR_SIGNATURE_VERSION) {
    fail('视觉对象签名版本不合法', 400, 'VISUAL_OBJECT_SIGNATURE_INVALID');
  }
  let grid;
  try {
    grid = Buffer.from(String(signature.grid || ''), 'base64');
  } catch {
    grid = Buffer.alloc(0);
  }
  if (grid.length !== 16 * 16 * 3) {
    fail('视觉对象签名数据不完整', 400, 'VISUAL_OBJECT_SIGNATURE_INVALID');
  }
  return grid;
}

/** 从 16×16 签名计算不依赖模型或 OCR 的空白 / 内容指标。 */
export function analyzeVisualObjectSignature(signature) {
  const grid = signatureGrid(signature);
  const count = 16 * 16;
  const luma = new Float64Array(count);
  const histogram = new Uint32Array(16);
  const unique = new Set();
  let lumaSum = 0;
  for (let index = 0; index < count; index += 1) {
    const offset = index * 3;
    const r = grid[offset];
    const g = grid[offset + 1];
    const b = grid[offset + 2];
    const value = 0.299 * r + 0.587 * g + 0.114 * b;
    luma[index] = value;
    lumaSum += value;
    histogram[Math.min(15, Math.floor((value / 256) * 16))] += 1;
    unique.add(`${r >> 4},${g >> 4},${b >> 4}`);
  }
  const mean = lumaSum / count;
  let variance = 0;
  for (const value of luma) variance += (value - mean) ** 2;
  variance /= count;
  let entropy = 0;
  for (const bucket of histogram) {
    if (!bucket) continue;
    const probability = bucket / count;
    entropy -= probability * Math.log2(probability);
  }
  let edges = 0;
  let edgeSlots = 0;
  let activeCells = 0;
  const edgeThreshold = 18;
  const activeThreshold = 10;
  for (let y = 0; y < 16; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      const index = y * 16 + x;
      const current = luma[index];
      let cellActive = Math.abs(current - mean) >= activeThreshold;
      if (x + 1 < 16) {
        edgeSlots += 1;
        if (Math.abs(current - luma[index + 1]) >= edgeThreshold) {
          edges += 1;
          cellActive = true;
        }
      }
      if (y + 1 < 16) {
        edgeSlots += 1;
        if (Math.abs(current - luma[index + 16]) >= edgeThreshold) {
          edges += 1;
          cellActive = true;
        }
      }
      if (cellActive) activeCells += 1;
    }
  }
  const min = Math.min(...luma);
  const max = Math.max(...luma);
  const entropyScore = entropy / 4;
  const edgeDensity = edgeSlots ? edges / edgeSlots : 0;
  const contentCoverage = activeCells / count;
  const blank = max - min < 3 && unique.size <= 1;
  return {
    blank,
    entropy: round(entropyScore),
    uniqueColors: unique.size,
    edgeDensity: round(edgeDensity),
    contentCoverage: round(contentCoverage),
    meanLuma: round(mean / 255),
    contrast: round((max - min) / 255),
  };
}

function normalizeViewport(raw) {
  const width = Math.trunc(Number(raw?.width));
  const height = Math.trunc(Number(raw?.height));
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION
  ) {
    fail('视觉对象视口尺寸不合法', 400, 'VISUAL_OBJECT_VIEWPORT_INVALID');
  }
  return { width, height };
}

function normalizeRegion(raw, viewport) {
  const x = Math.round(Number(raw?.x));
  const y = Math.round(Number(raw?.y));
  const width = Math.round(Number(raw?.width));
  const height = Math.round(Number(raw?.height));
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
    fail('视觉对象必须完整位于当前捕获视口内，区域至少为 4×4', 400, 'VISUAL_OBJECT_REGION_INVALID');
  }
  return { x: Math.max(0, x), y: Math.max(0, y), width, height };
}

function objectsDir(baseDir) {
  return path.join(path.resolve(baseDir), 'visual', 'objects');
}

function storeFile(baseDir) {
  return path.join(objectsDir(baseDir), 'store.json');
}

export function visualObjectImagePath(baseDir, id) {
  return path.join(objectsDir(baseDir), `${requireSafeId(id, SAFE_OBJECT_ID, '视觉对象 ID')}.png`);
}

function defaultStore() {
  return {
    version: VISUAL_OBJECT_STORE_VERSION,
    revision: 0,
    objects: [],
  };
}

function readStore(baseDir) {
  let store;
  try {
    store = readJson(storeFile(baseDir));
  } catch {
    fail('视觉对象存储损坏', 500, 'VISUAL_OBJECT_STORE_CORRUPT');
  }
  if (!store) return defaultStore();
  if (
    store.version !== VISUAL_OBJECT_STORE_VERSION ||
    !Number.isInteger(store.revision) ||
    store.revision < 0 ||
    !Array.isArray(store.objects)
  ) {
    fail('视觉对象存储版本不合法', 500, 'VISUAL_OBJECT_STORE_CORRUPT');
  }
  return store;
}

function validRecord(record) {
  return Boolean(
    record &&
    record.version === VISUAL_OBJECT_VERSION &&
    record.kindRecord === 'visual-object' &&
    SAFE_OBJECT_ID.test(String(record.id || '')) &&
    VISUAL_OBJECT_KINDS.includes(record.kind) &&
    record.signature &&
    record.viewport &&
    record.region,
  );
}

function publicObject(record) {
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

function readRecord(baseDir, id) {
  requireSafeId(id, SAFE_OBJECT_ID, '视觉对象 ID');
  const store = readStore(baseDir);
  const record = store.objects.find((item) => item.id === id);
  if (!record || !validRecord(record)) return null;
  const imageFile = visualObjectImagePath(baseDir, id);
  if (!fs.existsSync(imageFile)) return null;
  return { ...record, imageFile };
}

export async function saveVisualObject(baseDir, sourceFile, metadata = {}) {
  const source = path.resolve(String(sourceFile || ''));
  let buffer;
  try {
    buffer = fs.readFileSync(source);
  } catch {
    fail('视觉对象源文件不存在', 404, 'VISUAL_OBJECT_SOURCE_MISSING');
  }
  const imageInfo = await inspectPng(buffer);
  const signature = await createVisualAnchorSignature(buffer);
  const analysis = analyzeVisualObjectSignature(signature);
  const classification = classifyVisualObject(metadata);
  const viewport = normalizeViewport(metadata.viewport);
  const region = normalizeRegion(metadata.region, viewport);
  const id = `vobj_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  const record = {
    version: VISUAL_OBJECT_VERSION,
    contractVersion: VISUAL_OBJECT_CONTRACT_VERSION,
    kindRecord: 'visual-object',
    id,
    createdAt: new Date().toISOString(),
    sessionId: optionalSafeId(metadata.sessionId, '会话 ID'),
    runId: optionalSafeId(metadata.runId, '运行 ID'),
    stepId: optionalSafeId(metadata.stepId, '步骤 ID'),
    key: clean(metadata.key, 160),
    kind: classification.kind,
    kindSource: classification.kindSource,
    kindReason: classification.kindReason,
    tag: clean(metadata.tag, 40).toLowerCase(),
    role: clean(metadata.role, 40).toLowerCase(),
    name: redactObservationText(metadata.name || '').slice(0, 200),
    testId: clean(metadata.testId, 200),
    url: redactObservationText(metadata.url || '').slice(0, 4000),
    title: redactObservationText(metadata.title || '').slice(0, 1000),
    viewport,
    region,
    frameId: clean(metadata.frameId, 80),
    pageId: clean(metadata.pageId, 80),
    image: {
      mediaType: 'image/png',
      width: imageInfo.width,
      height: imageInfo.height,
      bytes: buffer.length,
      sha256: sha256(buffer),
    },
    signature,
    analysis,
  };
  const imageFile = visualObjectImagePath(baseDir, id);
  try {
    writeFileAtomic(imageFile, buffer);
    const store = readStore(baseDir);
    store.objects.push(record);
    store.revision += 1;
    writeJsonAtomic(storeFile(baseDir), store);
    return {
      contractVersion: VISUAL_OBJECT_CONTRACT_VERSION,
      revision: store.revision,
      object: publicObject(record),
    };
  } catch (error) {
    fs.rmSync(imageFile, { force: true });
    throw error;
  }
}

export function getVisualObject(baseDir, id) {
  const record = readRecord(baseDir, id);
  if (!record) fail('视觉对象不存在', 404, 'VISUAL_OBJECT_NOT_FOUND');
  const { imageFile: _imageFile, ...view } = record;
  return publicObject(view);
}

export function listVisualObjects(baseDir, raw = {}) {
  const store = readStore(baseDir);
  const sessionId = optionalSafeId(raw.sessionId, '会话 ID');
  const key = clean(raw.key, 160);
  const kind = clean(raw.kind, 40);
  if (kind && !VISUAL_OBJECT_KINDS.includes(kind)) {
    fail('视觉对象类型不合法', 400, 'VISUAL_OBJECT_KIND_INVALID');
  }
  const items = store.objects
    .filter((item) => validRecord(item))
    .filter((item) => !sessionId || item.sessionId === sessionId)
    .filter((item) => !key || item.key === key)
    .filter((item) => !kind || item.kind === kind)
    .map(publicObject)
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  const limit = Math.max(1, Math.min(100, Math.trunc(Number(raw.limit)) || 20));
  const offset = Math.max(0, Math.trunc(Number(raw.offset)) || 0);
  const objects = items.slice(offset, offset + limit);
  return {
    contractVersion: VISUAL_OBJECT_CONTRACT_VERSION,
    revision: store.revision,
    objects,
    total: items.length,
    limit,
    offset,
    nextOffset: offset + objects.length < items.length ? offset + objects.length : null,
  };
}

export function readVisualObjectImageData(baseDir, raw = {}, options = {}) {
  const id = requireSafeId(raw.objectId || raw.id, SAFE_OBJECT_ID, '视觉对象 ID');
  const record = readRecord(baseDir, id);
  if (!record) fail('视觉对象不存在', 404, 'VISUAL_OBJECT_NOT_FOUND');
  const data = fs.readFileSync(record.imageFile);
  if (options.forModel === true && data.length > MAX_MODEL_IMAGE_BYTES) {
    fail('视觉对象图片超过 8MB，不能发送给模型', 413, 'VISUAL_OBJECT_IMAGE_TOO_LARGE');
  }
  return {
    kind: 'object',
    objectId: id,
    mediaType: 'image/png',
    bytes: data.length,
    sha256: record.image.sha256,
    width: record.image.width,
    height: record.image.height,
    data,
  };
}

export function resultView(record) {
  if (!record) return null;
  const { imageFile: _imageFile, signature: _signature, ...rest } = record;
  return rest;
}

export function compareVisualObjectEvidence(baseDir, raw = {}) {
  const baselineId = requireSafeId(raw.baselineId, SAFE_OBJECT_ID, '基线视觉对象 ID');
  const candidateId = requireSafeId(raw.candidateId, SAFE_OBJECT_ID, '候选视觉对象 ID');
  const threshold = Number(raw.threshold ?? 0.98);
  if (!Number.isFinite(threshold) || threshold < 0.7 || threshold > 1) {
    fail('视觉对象 threshold 必须在 0.7–1 之间', 400, 'VISUAL_OBJECT_COMPARE_INVALID');
  }
  const baseline = readRecord(baseDir, baselineId);
  if (!baseline) fail('基线视觉对象不存在', 404, 'VISUAL_OBJECT_NOT_FOUND');
  const candidate = readRecord(baseDir, candidateId);
  if (!candidate) fail('候选视觉对象不存在', 404, 'VISUAL_OBJECT_NOT_FOUND');
  const result = {
    contractVersion: VISUAL_OBJECT_CONTRACT_VERSION,
    comparedAt: new Date().toISOString(),
    threshold: round(threshold),
    baseline: resultView(baseline),
    candidate: resultView(candidate),
  };
  if (baseline.kind !== candidate.kind) {
    return {
      ...result,
      status: 'incomparable',
      comparable: false,
      reason: 'kind_mismatch',
      message: `视觉对象类型不同：${baseline.kind} / ${candidate.kind}`,
      exact: false,
      dimensionsChanged:
        baseline.image.width !== candidate.image.width ||
        baseline.image.height !== candidate.image.height,
      metrics: null,
    };
  }
  const metrics = compareVisualAnchorSignatures(baseline.signature, candidate.signature);
  const exact = baseline.image.sha256 === candidate.image.sha256;
  const dimensionsChanged =
    baseline.image.width !== candidate.image.width ||
    baseline.image.height !== candidate.image.height;
  const identical = exact || (metrics.score >= threshold && !dimensionsChanged);
  return {
    ...result,
    status: identical ? 'identical' : 'changed',
    comparable: true,
    reason: '',
    message: identical
      ? exact
        ? '两次对象图像完全一致。'
        : `两次对象外观达到一致门槛 ${threshold}。`
      : '两次对象外观未达到一致门槛或尺寸发生变化。',
    exact,
    dimensionsChanged,
    metrics,
  };
}

export function pruneVisualObjects(baseDir, raw = {}) {
  if (raw.confirm !== true) {
    fail('清理视觉对象必须显式确认 confirm=true', 400, 'VISUAL_OBJECT_CONFIRM_REQUIRED');
  }
  const retainDays = Number(raw.retainDays);
  if (!Number.isInteger(retainDays) || retainDays < 1 || retainDays > 3650) {
    fail('retainDays 必须是 1–3650 的整数', 400, 'VISUAL_OBJECT_RETENTION_INVALID');
  }
  const cutoffMs = Date.now() - retainDays * 24 * 60 * 60 * 1000;
  const cutoff = new Date(cutoffMs).toISOString();
  const store = readStore(baseDir);
  const keep = [];
  let removed = 0;
  for (const record of store.objects) {
    if (!validRecord(record)) {
      keep.push(record);
      continue;
    }
    const createdAt = Date.parse(record.createdAt);
    if (!Number.isFinite(createdAt) || createdAt >= cutoffMs) {
      keep.push(record);
      continue;
    }
    fs.rmSync(visualObjectImagePath(baseDir, record.id), { force: true });
    removed += 1;
  }
  if (removed > 0) {
    store.objects = keep;
    store.revision += 1;
    writeJsonAtomic(storeFile(baseDir), store);
  }
  return {
    contractVersion: VISUAL_OBJECT_CONTRACT_VERSION,
    retainDays,
    cutoff,
    removed,
    revision: store.revision,
  };
}

export function visualObjectContractSummary() {
  return {
    version: VISUAL_OBJECT_CONTRACT_VERSION,
    kinds: [...VISUAL_OBJECT_KINDS],
    compareStatuses: [...VISUAL_OBJECT_COMPARE_STATUSES],
    evidenceOnly: true,
    coordinateActionAllowed: false,
  };
}
