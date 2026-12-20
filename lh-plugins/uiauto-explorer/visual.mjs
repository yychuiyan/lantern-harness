/**
 * 受控视觉观察与截图差异。
 *
 * 两次截图与基线、差异图独立于生成会话保存，避免会话 TTL 清掉长期视觉基线。
 * 比较只消费系统生成的 PNG，不接收任意客户端图片路径；模型读取图片也必须走
 * 显式接口，不会因为完成比较就自动把大图塞进模型上下文。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import sharp from 'sharp';

import { redactObservationText } from './observations.mjs';
import { visualAnchorContractSummary } from './visual-anchor.mjs';
import { visualObjectContractSummary } from './visual-object.mjs';

export const VISUAL_CONTRACT_VERSION = 1;
export const VISUAL_OBSERVATION_VERSION = 1;
export const VISUAL_BASELINE_VERSION = 1;
export const VISUAL_COMPARISON_VERSION = 1;
export const VISUAL_STATUSES = Object.freeze(['passed', 'different']);
export const VISUAL_CLASSIFICATIONS = Object.freeze([
  'identical',
  'noise',
  'content',
  'layout',
  'mixed',
]);
export const VISUAL_REGION_KINDS = Object.freeze(['noise', 'content', 'layout']);
export const VISUAL_IMAGE_KINDS = Object.freeze(['baseline', 'actual', 'diff']);

const DIR_NAME = 'visual';
const OBSERVATIONS_DIR_NAME = 'observations';
const COMPARISONS_DIR_NAME = 'comparisons';
const BASELINES_FILE_NAME = 'baselines.json';
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_MODEL_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 12_000_000;
const MAX_IMAGE_DIMENSION = 16_384;
const MAX_IGNORE_REGIONS = 32;
const MAX_STORED_REGIONS = 200;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SAFE_ID = /^[A-Za-z0-9_-]{1,96}$/;
const SAFE_VISUAL_ID = /^vis_[A-Za-z0-9_-]{1,96}$/;
const SAFE_COMPARISON_ID = /^cmp_[A-Za-z0-9_-]{1,96}$/;

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function fail(message, statusCode = 400, code = '', extra = {}) {
  throw Object.assign(new Error(message), { statusCode, code, ...extra });
}

function requireMatch(value, pattern, label) {
  const text = String(value ?? '').trim();
  if (!pattern.test(text)) fail(`${label}不合法`, 400, 'VISUAL_INPUT_INVALID');
  return text;
}

function optionalId(value, label) {
  const id = clean(value, 96);
  if (!id) return '';
  return requireMatch(id, SAFE_ID, label);
}

export function normalizeVisualKey(value) {
  const key = clean(value, 160);
  if (!key || /[\\\u0000-\u001f\u007f]/.test(key)) {
    fail('视觉基线 key 不合法：不能包含反斜杠或控制字符', 400, 'VISUAL_KEY_INVALID');
  }
  return key;
}

export function visualRoot(baseDir) {
  return path.join(path.resolve(baseDir), DIR_NAME);
}

function observationsDir(baseDir) {
  return path.join(visualRoot(baseDir), OBSERVATIONS_DIR_NAME);
}

function comparisonsDir(baseDir) {
  return path.join(visualRoot(baseDir), COMPARISONS_DIR_NAME);
}

function comparisonDir(baseDir, id) {
  return path.join(comparisonsDir(baseDir), requireMatch(id, SAFE_COMPARISON_ID, '比较 ID'));
}

function comparisonFile(baseDir, id) {
  return path.join(
    comparisonsDir(baseDir),
    `${requireMatch(id, SAFE_COMPARISON_ID, '比较 ID')}.json`,
  );
}

function baselinesFile(baseDir) {
  return path.join(visualRoot(baseDir), BASELINES_FILE_NAME);
}

export function visualObservationImagePath(baseDir, observationId) {
  return path.join(
    observationsDir(baseDir),
    `${requireMatch(observationId, SAFE_VISUAL_ID, '视觉观察 ID')}.png`,
  );
}

function visualObservationMetaPath(baseDir, observationId) {
  return path.join(
    observationsDir(baseDir),
    `${requireMatch(observationId, SAFE_VISUAL_ID, '视觉观察 ID')}.json`,
  );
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

function writeFileAtomic(file, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, value, { mode });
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

async function decodePng(buffer, label = '图片') {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer || []);
  if (buffer.length > MAX_IMAGE_BYTES) {
    fail(`${label}超过 16MB 上限`, 413, 'VISUAL_IMAGE_TOO_LARGE');
  }
  if (!hasPngSignature(buffer)) {
    fail(`${label}不是有效 PNG`, 415, 'VISUAL_IMAGE_INVALID');
  }
  let metadata;
  try {
    metadata = await sharp(buffer, {
      limitInputPixels: MAX_IMAGE_PIXELS,
      sequentialRead: true,
    }).metadata();
  } catch {
    fail(`${label}无法解码`, 415, 'VISUAL_IMAGE_INVALID');
  }
  if (
    metadata.format !== 'png' ||
    !Number.isInteger(metadata.width) ||
    !Number.isInteger(metadata.height) ||
    metadata.width < 1 ||
    metadata.height < 1
  ) {
    fail(`${label}格式不合法`, 415, 'VISUAL_IMAGE_INVALID');
  }
  if (
    metadata.width > MAX_IMAGE_DIMENSION ||
    metadata.height > MAX_IMAGE_DIMENSION ||
    metadata.width * metadata.height > MAX_IMAGE_PIXELS
  ) {
    fail(`${label}尺寸超过视觉比较上限`, 413, 'VISUAL_IMAGE_TOO_LARGE');
  }
  let decoded;
  try {
    decoded = await sharp(buffer, {
      limitInputPixels: MAX_IMAGE_PIXELS,
      sequentialRead: true,
    })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch {
    fail(`${label}像素解码失败`, 415, 'VISUAL_IMAGE_INVALID');
  }
  return {
    buffer,
    width: metadata.width,
    height: metadata.height,
    bytes: buffer.length,
    sha256: sha256(buffer),
    raw: decoded.data,
    channels: decoded.info.channels,
  };
}

function normalizeViewport(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const width = Number(raw.width);
  const height = Number(raw.height);
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION
  ) {
    fail('视口尺寸不合法', 400, 'VISUAL_VIEWPORT_INVALID');
  }
  return { width: Math.round(width), height: Math.round(height) };
}

function normalizeClip(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'object') fail('截图区域 clip 不合法', 400, 'VISUAL_CLIP_INVALID');
  const x = Number(raw.x);
  const y = Number(raw.y);
  const width = Number(raw.width);
  const height = Number(raw.height);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    x < 0 ||
    y < 0 ||
    width < 1 ||
    height < 1 ||
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION
  ) {
    fail('截图区域 clip 不合法', 400, 'VISUAL_CLIP_INVALID');
  }
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

export function normalizeVisualCaptureOptions(raw = {}) {
  const clip = normalizeClip(raw.clip);
  if (raw.fullPage === true && clip) {
    fail('fullPage 截图不能同时指定 clip 区域', 400, 'VISUAL_CLIP_INVALID');
  }
  return {
    fullPage: raw.fullPage === true,
    clip,
    animations: 'disabled',
    caret: 'hide',
    scale: 'css',
  };
}

function publicObservation(record) {
  return {
    version: record.version,
    id: record.id,
    kind: record.kind,
    capturedAt: record.createdAt,
    sessionId: record.sessionId || '',
    runId: record.runId || '',
    stepId: record.stepId || '',
    key: record.key || '',
    url: record.url || '',
    title: record.title || '',
    width: record.width,
    height: record.height,
    bytes: record.bytes,
    sha256: record.sha256,
    mediaType: 'image/png',
    viewport: record.viewport || null,
    capture: record.capture,
  };
}

function readObservationRecord(baseDir, id) {
  const observationId = requireMatch(id, SAFE_VISUAL_ID, '视觉观察 ID');
  let record;
  try {
    record = readJson(visualObservationMetaPath(baseDir, observationId));
  } catch {
    fail('视觉观察元数据损坏', 500, 'VISUAL_STORE_CORRUPT');
  }
  if (
    !record ||
    record.id !== observationId ||
    record.version !== VISUAL_OBSERVATION_VERSION ||
    record.kind !== 'visual-observation'
  ) {
    return null;
  }
  const file = visualObservationImagePath(baseDir, observationId);
  if (!fs.existsSync(file)) return null;
  return { ...record, imageFile: file };
}

export async function saveVisualObservation(baseDir, sourceFile, metadata = {}) {
  const source = path.resolve(String(sourceFile || ''));
  let buffer;
  try {
    buffer = fs.readFileSync(source);
  } catch {
    fail('截图源文件不存在', 404, 'VISUAL_SOURCE_MISSING');
  }
  const image = await decodePng(buffer, '视觉截图');
  const captured = metadata.capturedAt ? new Date(metadata.capturedAt) : new Date();
  if (!Number.isFinite(captured.getTime())) {
    fail('视觉观察时间不合法', 400, 'VISUAL_INPUT_INVALID');
  }
  const id = `vis_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  const record = {
    version: VISUAL_OBSERVATION_VERSION,
    kind: 'visual-observation',
    id,
    createdAt: captured.toISOString(),
    sessionId: optionalId(metadata.sessionId, '会话 ID'),
    runId: optionalId(metadata.runId, '运行 ID'),
    stepId: optionalId(metadata.stepId, '步骤 ID'),
    key: metadata.key ? normalizeVisualKey(metadata.key) : '',
    url: redactObservationText(metadata.url || '').slice(0, 4000),
    title: redactObservationText(metadata.title || '').slice(0, 1000),
    width: image.width,
    height: image.height,
    bytes: image.bytes,
    sha256: image.sha256,
    mediaType: 'image/png',
    viewport: normalizeViewport(metadata.viewport),
    capture: normalizeVisualCaptureOptions(metadata.capture || metadata),
  };
  const imageFile = visualObservationImagePath(baseDir, id);
  const metaFile = visualObservationMetaPath(baseDir, id);
  try {
    writeFileAtomic(imageFile, buffer);
    writeJsonAtomic(metaFile, record);
  } catch (error) {
    fs.rmSync(imageFile, { force: true });
    fs.rmSync(metaFile, { force: true });
    throw error;
  }
  return publicObservation(record);
}

export function getVisualObservation(baseDir, id) {
  const record = readObservationRecord(baseDir, id);
  if (!record) fail('视觉观察不存在', 404, 'VISUAL_OBSERVATION_NOT_FOUND');
  const { imageFile: _imageFile, ...view } = record;
  return publicObservation(view);
}

export function listVisualObservations(baseDir, raw = {}) {
  const dir = observationsDir(baseDir);
  const key = clean(raw.key, 160);
  const sessionId = optionalId(raw.sessionId, '会话 ID');
  const items = [];
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json') || !name.startsWith('vis_')) continue;
      const record = readObservationRecord(baseDir, name.slice(0, -5));
      if (!record) continue;
      if (key && record.key !== key) continue;
      if (sessionId && record.sessionId !== sessionId) continue;
      const { imageFile: _imageFile, ...view } = record;
      items.push(publicObservation(view));
    }
  }
  items.sort((left, right) => String(right.capturedAt).localeCompare(String(left.capturedAt)));
  const limit = Math.max(1, Math.min(100, Number(raw.limit) || 20));
  const offset = Math.max(0, Math.trunc(Number(raw.offset) || 0));
  const page = items.slice(offset, offset + limit);
  return {
    observations: page,
    total: items.length,
    limit,
    offset,
    nextOffset: offset + page.length < items.length ? offset + page.length : null,
  };
}

function defaultBaselineStore() {
  return { version: VISUAL_BASELINE_VERSION, revision: 0, baselines: [] };
}

function readBaselineStore(baseDir) {
  let store;
  try {
    store = readJson(baselinesFile(baseDir));
  } catch {
    fail('视觉基线存储损坏', 500, 'VISUAL_STORE_CORRUPT');
  }
  if (!store) return defaultBaselineStore();
  if (
    store.version !== VISUAL_BASELINE_VERSION ||
    !Number.isInteger(store.revision) ||
    store.revision < 0 ||
    !Array.isArray(store.baselines)
  ) {
    fail('视觉基线存储版本不合法', 500, 'VISUAL_STORE_CORRUPT');
  }
  return store;
}

function baselineView(entry, observation) {
  return {
    version: VISUAL_BASELINE_VERSION,
    key: entry.key,
    observationId: entry.observationId,
    baselineVersion: entry.baselineVersion,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    updatedBy: entry.updatedBy || '',
    observation: observation || null,
  };
}

function baselineEntryView(baseDir, entry) {
  const record = readObservationRecord(baseDir, entry.observationId);
  return baselineView(entry, record ? publicObservation(record) : null);
}

export function listVisualBaselines(baseDir) {
  const store = readBaselineStore(baseDir);
  const baselines = store.baselines
    .map((entry) => baselineEntryView(baseDir, entry))
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  return {
    contractVersion: VISUAL_CONTRACT_VERSION,
    revision: store.revision,
    baselines,
    total: baselines.length,
  };
}

export function getVisualBaseline(baseDir, key) {
  const normalized = normalizeVisualKey(key);
  const store = readBaselineStore(baseDir);
  const entry = store.baselines.find((item) => item.key === normalized);
  if (!entry) fail('视觉基线不存在', 404, 'VISUAL_BASELINE_NOT_FOUND');
  return {
    contractVersion: VISUAL_CONTRACT_VERSION,
    revision: store.revision,
    baseline: baselineEntryView(baseDir, entry),
  };
}

export function setVisualBaseline(baseDir, raw = {}) {
  const key = normalizeVisualKey(raw.key);
  const observationId = requireMatch(raw.observationId, SAFE_VISUAL_ID, '视觉观察 ID');
  const expectedRevision = Number(raw.expectedRevision);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    fail('设置视觉基线必须携带最新 expectedRevision', 400, 'VISUAL_REVISION_REQUIRED');
  }
  const store = readBaselineStore(baseDir);
  if (expectedRevision !== store.revision) {
    fail('视觉基线已变化，请重新读取最新 revision', 409, 'VISUAL_REVISION_CONFLICT', {
      currentRevision: store.revision,
    });
  }
  const observation = getVisualObservation(baseDir, observationId);
  const index = store.baselines.findIndex((item) => item.key === key);
  const existing = index >= 0 ? store.baselines[index] : null;
  if (existing?.observationId === observationId) {
    return {
      contractVersion: VISUAL_CONTRACT_VERSION,
      revision: store.revision,
      duplicate: true,
      baseline: baselineEntryView(baseDir, existing),
    };
  }
  if (existing && raw.replaceExisting !== true) {
    fail('该 key 已有基线；更新必须显式传 replaceExisting=true', 409, 'VISUAL_BASELINE_EXISTS', {
      currentRevision: store.revision,
    });
  }
  const now = new Date().toISOString();
  const entry = {
    key,
    observationId,
    baselineVersion: (existing?.baselineVersion || 0) + 1,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    updatedBy: clean(raw.actor, 120) || 'user',
  };
  if (index >= 0) store.baselines[index] = entry;
  else store.baselines.push(entry);
  store.revision += 1;
  writeJsonAtomic(baselinesFile(baseDir), store);
  return {
    contractVersion: VISUAL_CONTRACT_VERSION,
    revision: store.revision,
    duplicate: false,
    baseline: baselineEntryView(baseDir, entry),
  };
}

export function deleteVisualBaseline(baseDir, key, raw = {}) {
  const normalized = normalizeVisualKey(key);
  const expectedRevision = Number(raw.expectedRevision);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    fail('删除视觉基线必须携带最新 expectedRevision', 400, 'VISUAL_REVISION_REQUIRED');
  }
  const store = readBaselineStore(baseDir);
  if (expectedRevision !== store.revision) {
    fail('视觉基线已变化，请重新读取最新 revision', 409, 'VISUAL_REVISION_CONFLICT', {
      currentRevision: store.revision,
    });
  }
  const before = store.baselines.length;
  store.baselines = store.baselines.filter((item) => item.key !== normalized);
  if (store.baselines.length === before) {
    fail('视觉基线不存在', 404, 'VISUAL_BASELINE_NOT_FOUND');
  }
  store.revision += 1;
  writeJsonAtomic(baselinesFile(baseDir), store);
  return {
    contractVersion: VISUAL_CONTRACT_VERSION,
    revision: store.revision,
    deleted: true,
    key: normalized,
  };
}

function finiteInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(number)));
}

function finiteNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

function normalizeIgnoreRegions(raw, width, height) {
  if (!Array.isArray(raw) || !raw.length) return [];
  if (raw.length > MAX_IGNORE_REGIONS) {
    fail(`忽略区域最多 ${MAX_IGNORE_REGIONS} 个`, 400, 'VISUAL_IGNORE_REGION_INVALID');
  }
  return raw.map((item, index) => {
    const x = Math.trunc(Number(item?.x));
    const y = Math.trunc(Number(item?.y));
    const regionWidth = Math.trunc(Number(item?.width));
    const regionHeight = Math.trunc(Number(item?.height));
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(regionWidth) ||
      !Number.isFinite(regionHeight) ||
      x < 0 ||
      y < 0 ||
      regionWidth < 1 ||
      regionHeight < 1 ||
      x + regionWidth > width ||
      y + regionHeight > height
    ) {
      fail(`第 ${index + 1} 个忽略区域超出图像范围`, 400, 'VISUAL_IGNORE_REGION_INVALID');
    }
    return {
      id: `ignore_${index + 1}`,
      x,
      y,
      width: regionWidth,
      height: regionHeight,
      label: redactObservationText(item?.label || '').slice(0, 120),
    };
  });
}

function normalizeDiffOptions(raw, width, height) {
  const pixelThreshold = finiteInt(raw.pixelThreshold, 24, 1, 255);
  return {
    pixelThreshold,
    minorThreshold: finiteInt(raw.minorThreshold, 8, 0, pixelThreshold - 1),
    edgeThreshold: finiteInt(raw.edgeThreshold, 28, 1, 255),
    layoutEdgeSimilarity: finiteNumber(raw.layoutEdgeSimilarity, 0.35, 0, 1),
    layoutMinArea: finiteInt(raw.layoutMinArea, 4096, 16, 100_000_000),
    minRegionPixels: finiteInt(raw.minRegionPixels, 16, 1, 10_000),
    maxNoisePixels: finiteInt(raw.maxNoisePixels, 16, 0, 10_000),
    maxRegions: finiteInt(raw.maxRegions, 50, 1, MAX_STORED_REGIONS),
    ignoreRegions: normalizeIgnoreRegions(raw.ignoreRegions, width, height),
  };
}

function padRgba(raw, sourceWidth, sourceHeight, width, height) {
  const out = Buffer.alloc(width * height * 4);
  const rowBytes = sourceWidth * 4;
  for (let y = 0; y < sourceHeight; y += 1) {
    raw.copy(out, y * width * 4, y * rowBytes, (y + 1) * rowBytes);
  }
  return out;
}

function buildIgnoreMask(regions, width, height) {
  const mask = new Uint8Array(width * height);
  for (const region of regions) {
    for (let y = region.y; y < region.y + region.height; y += 1) {
      const start = y * width + region.x;
      mask.fill(1, start, start + region.width);
    }
  }
  return mask;
}

function buildEdgeMap(valid, gray, width, height, threshold) {
  const edges = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const index = row + x;
      if (!valid[index]) continue;
      let gradient = 0;
      if (x + 1 < width && valid[index + 1]) {
        gradient += Math.abs(gray[index + 1] - gray[index]);
      }
      if (y + 1 < height && valid[index + width]) {
        gradient += Math.abs(gray[index + width] - gray[index]);
      }
      if (gradient >= threshold) edges[index] = 1;
    }
  }
  return edges;
}

function hasEdgeNear(edges, width, height, x, y) {
  for (let dy = -1; dy <= 1; dy += 1) {
    const ny = y + dy;
    if (ny < 0 || ny >= height) continue;
    for (let dx = -1; dx <= 1; dx += 1) {
      const nx = x + dx;
      if (nx < 0 || nx >= width) continue;
      if (edges[ny * width + nx]) return true;
    }
  }
  return false;
}

function classifyRegions(cells, cols, rows, cellSize, options, dimensionsChanged) {
  const activeIndexes = [];
  for (let index = 0; index < cells.length; index += 1) {
    const cell = cells[index];
    if (
      cell.significant > 0 ||
      cell.outside > 0 ||
      cell.minor >= Math.max(2, Math.ceil((cell.area || 1) * 0.01))
    ) {
      activeIndexes.push(index);
    }
  }
  const active = new Set(activeIndexes);
  const visited = new Set();
  const regions = [];
  for (const start of activeIndexes) {
    if (visited.has(start)) continue;
    const queue = [start];
    visited.add(start);
    let minCol = cols;
    let maxCol = -1;
    let minRow = rows;
    let maxRow = -1;
    let significant = 0;
    let minor = 0;
    let outside = 0;
    let edgeA = 0;
    let edgeB = 0;
    let edgeMatch = 0;
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const index = queue[cursor];
      const cell = cells[index];
      const col = index % cols;
      const row = Math.floor(index / cols);
      minCol = Math.min(minCol, col);
      maxCol = Math.max(maxCol, col);
      minRow = Math.min(minRow, row);
      maxRow = Math.max(maxRow, row);
      significant += cell.significant;
      minor += cell.minor;
      outside += cell.outside;
      edgeA += cell.edgeA;
      edgeB += cell.edgeB;
      edgeMatch += cell.edgeMatch;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (!dx && !dy) continue;
          const nextCol = col + dx;
          const nextRow = row + dy;
          if (nextCol < 0 || nextCol >= cols || nextRow < 0 || nextRow >= rows) continue;
          const next = nextRow * cols + nextCol;
          if (!active.has(next) || visited.has(next)) continue;
          visited.add(next);
          queue.push(next);
        }
      }
    }
    const edgeUnion = Math.max(0, edgeA + edgeB - edgeMatch);
    const structuralSimilarity = edgeUnion ? edgeMatch / edgeUnion : 1;
    const x = minCol * cellSize;
    const y = minRow * cellSize;
    const width = (maxCol - minCol + 1) * cellSize;
    const height = (maxRow - minRow + 1) * cellSize;
    const area = width * height;
    const changedRatio = (significant + minor) / Math.max(1, area);
    const minimumEdges = Math.max(8, options.minRegionPixels);
    const edgeDisappeared =
      (edgeA === 0 && edgeB >= minimumEdges) || (edgeB === 0 && edgeA >= minimumEdges);
    let kind = 'content';
    if (outside > 0) kind = 'layout';
    else if (significant < options.minRegionPixels) kind = 'noise';
    else if (
      !dimensionsChanged &&
      ((area >= options.layoutMinArea &&
        edgeUnion >= minimumEdges &&
        structuralSimilarity < options.layoutEdgeSimilarity &&
        changedRatio >= 0.05) ||
        (edgeDisappeared && area >= 256 && changedRatio >= 0.1))
    ) {
      kind = 'layout';
    }
    regions.push({
      kind,
      x,
      y,
      width,
      height,
      changedPixels: significant,
      minorPixels: minor,
      outsidePixels: outside,
      changedRatio: Math.round(changedRatio * 1_000_000) / 1_000_000,
      structuralSimilarity: Math.round(structuralSimilarity * 1_000_000) / 1_000_000,
      severity: kind === 'noise' ? 'low' : changedRatio >= 0.25 || outside > 0 ? 'high' : 'medium',
    });
  }
  return regions;
}

function diffColor(state, baselineR, baselineG, baselineB) {
  if (state === 4) return [31, 72, 126];
  if (state === 3) return [153, 77, 235];
  if (state === 2) return [238, 57, 57];
  if (state === 1) return [244, 196, 52];
  const gray = Math.round((0.299 * baselineR + 0.587 * baselineG + 0.114 * baselineB) * 0.34);
  return [gray, gray, gray];
}

function visualSummary(status, classification, regions) {
  if (classification === 'identical') return '截图与基线一致。';
  if (classification === 'noise') return '仅检测到低密度像素噪声，未形成显著内容或布局变化。';
  if (classification === 'layout') return '检测到页面尺寸或结构布局变化，请结合差异图复核。';
  if (classification === 'mixed') return '同时检测到内容与布局变化，请按区域逐项复核。';
  return `检测到 ${regions.filter((item) => item.kind === 'content').length} 个内容变化区域，请结合差异图复核。`;
}

export async function compareVisualPngs(baselineBuffer, actualBuffer, rawOptions = {}) {
  const before = await decodePng(Buffer.from(baselineBuffer || []), '基线截图');
  const after = await decodePng(Buffer.from(actualBuffer || []), '实际截图');
  const width = Math.max(before.width, after.width);
  const height = Math.max(before.height, after.height);
  const options = normalizeDiffOptions(rawOptions, width, height);
  const sameDimensions = width === before.width && height === before.height;
  const beforePadded = sameDimensions
    ? before.raw
    : padRgba(before.raw, before.width, before.height, width, height);
  const afterPadded = sameDimensions
    ? after.raw
    : padRgba(after.raw, after.width, after.height, width, height);
  const ignored = buildIgnoreMask(options.ignoreRegions, width, height);
  const totalPixels = width * height;
  const validBefore = new Uint8Array(totalPixels);
  const validAfter = new Uint8Array(totalPixels);
  const grayBefore = new Uint8Array(totalPixels);
  const grayAfter = new Uint8Array(totalPixels);
  const states = new Uint8Array(totalPixels);
  const cellSize = Math.max(4, Math.ceil(Math.max(width, height) / 256));
  const cols = Math.ceil(width / cellSize);
  const rows = Math.ceil(height / cellSize);
  const cells = Array.from({ length: cols * rows }, () => ({
    significant: 0,
    minor: 0,
    outside: 0,
    edgeA: 0,
    edgeB: 0,
    edgeMatch: 0,
    area: cellSize * cellSize,
  }));
  let significantPixels = 0;
  let minorPixels = 0;
  let outsidePixels = 0;
  let ignoredPixels = 0;
  let comparedPixels = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const offset = index * 4;
      const hasBefore = x < before.width && y < before.height;
      const hasAfter = x < after.width && y < after.height;
      const cell = cells[Math.floor(y / cellSize) * cols + Math.floor(x / cellSize)];
      if (ignored[index]) {
        states[index] = 4;
        ignoredPixels += 1;
        continue;
      }
      if (hasBefore) {
        validBefore[index] = 1;
        grayBefore[index] = Math.round(
          0.299 * beforePadded[offset] +
            0.587 * beforePadded[offset + 1] +
            0.114 * beforePadded[offset + 2],
        );
      }
      if (hasAfter) {
        validAfter[index] = 1;
        grayAfter[index] = Math.round(
          0.299 * afterPadded[offset] +
            0.587 * afterPadded[offset + 1] +
            0.114 * afterPadded[offset + 2],
        );
      }
      if (!hasBefore || !hasAfter) {
        states[index] = 3;
        outsidePixels += 1;
        cell.outside += 1;
        continue;
      }
      comparedPixels += 1;
      const diff = Math.max(
        Math.abs(beforePadded[offset] - afterPadded[offset]),
        Math.abs(beforePadded[offset + 1] - afterPadded[offset + 1]),
        Math.abs(beforePadded[offset + 2] - afterPadded[offset + 2]),
        Math.abs(beforePadded[offset + 3] - afterPadded[offset + 3]),
      );
      if (diff >= options.pixelThreshold) {
        states[index] = 2;
        significantPixels += 1;
        cell.significant += 1;
      } else if (diff >= options.minorThreshold) {
        states[index] = 1;
        minorPixels += 1;
        cell.minor += 1;
      }
    }
  }
  const edgeBefore = buildEdgeMap(validBefore, grayBefore, width, height, options.edgeThreshold);
  const edgeAfter = buildEdgeMap(validAfter, grayAfter, width, height, options.edgeThreshold);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      if (!edgeBefore[index] && !edgeAfter[index]) continue;
      const cell = cells[Math.floor(y / cellSize) * cols + Math.floor(x / cellSize)];
      if (edgeBefore[index]) cell.edgeA += 1;
      if (edgeAfter[index]) cell.edgeB += 1;
      if (edgeBefore[index] && hasEdgeNear(edgeAfter, width, height, x, y)) {
        cell.edgeMatch += 1;
      }
    }
  }
  const dimensionsChanged = before.width !== after.width || before.height !== after.height;
  const allRegions = classifyRegions(cells, cols, rows, cellSize, options, dimensionsChanged).sort(
    (left, right) =>
      right.changedPixels - left.changedPixels ||
      right.minorPixels - left.minorPixels ||
      left.y - right.y ||
      left.x - right.x,
  );
  const regions = allRegions.slice(0, options.maxRegions).map((region, index) => ({
    id: `region_${index + 1}`,
    ...region,
  }));
  const hasLayout = dimensionsChanged || regions.some((region) => region.kind === 'layout');
  const hasContent = regions.some((region) => region.kind === 'content');
  const hasNoise = regions.some((region) => region.kind === 'noise');
  let classification;
  if (dimensionsChanged) classification = 'layout';
  else if (significantPixels === 0 && minorPixels === 0) classification = 'identical';
  else if (significantPixels === 0) classification = 'noise';
  else if (
    significantPixels <= options.maxNoisePixels &&
    regions.every((region) => region.kind === 'noise')
  ) {
    classification = 'noise';
  } else if (hasLayout && hasContent) classification = 'mixed';
  else if (hasLayout) classification = 'layout';
  else classification = 'content';
  const status =
    classification === 'identical' || classification === 'noise' ? 'passed' : 'different';
  const diff = Buffer.alloc(totalPixels * 3);
  for (let index = 0; index < totalPixels; index += 1) {
    const offset = index * 4;
    const [red, green, blue] = diffColor(
      states[index],
      beforePadded[offset],
      beforePadded[offset + 1],
      beforePadded[offset + 2],
    );
    const out = index * 3;
    diff[out] = red;
    diff[out + 1] = green;
    diff[out + 2] = blue;
  }
  const diffPng = await sharp(diff, {
    raw: { width, height, channels: 3 },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();
  return {
    status,
    classification,
    summary: visualSummary(status, classification, regions),
    dimensionsChanged,
    dimensions: {
      baseline: { width: before.width, height: before.height },
      actual: { width: after.width, height: after.height },
      canvas: { width, height },
    },
    metrics: {
      totalPixels,
      comparedPixels,
      ignoredPixels,
      outsidePixels,
      changedPixels: significantPixels,
      minorPixels,
      changedRatio:
        Math.round((significantPixels / Math.max(1, comparedPixels)) * 1_000_000) / 1_000_000,
      minorRatio: Math.round((minorPixels / Math.max(1, comparedPixels)) * 1_000_000) / 1_000_000,
      regionCount: allRegions.length,
      noiseRegions: hasNoise ? regions.filter((region) => region.kind === 'noise').length : 0,
      contentRegions: hasContent ? regions.filter((region) => region.kind === 'content').length : 0,
      layoutRegions: hasLayout ? regions.filter((region) => region.kind === 'layout').length : 0,
    },
    regions,
    truncatedRegions: Math.max(0, allRegions.length - regions.length),
    options,
    diffPng,
  };
}

export async function createVisualComparison(baseDir, raw = {}) {
  const key = normalizeVisualKey(raw.key);
  const store = readBaselineStore(baseDir);
  const baselineEntry = store.baselines.find((item) => item.key === key);
  if (!baselineEntry) {
    fail('该 key 尚无视觉基线；请先捕获截图并显式设置基线', 409, 'VISUAL_BASELINE_NOT_FOUND', {
      nextAction: 'set_baseline',
    });
  }
  const actualId = requireMatch(raw.actualObservationId, SAFE_VISUAL_ID, '视觉观察 ID');
  const baselineRecord = readObservationRecord(baseDir, baselineEntry.observationId);
  const actualRecord = readObservationRecord(baseDir, actualId);
  if (!baselineRecord || !actualRecord) {
    fail('基线或实际视觉观察不存在', 404, 'VISUAL_OBSERVATION_NOT_FOUND');
  }
  const baselineBuffer = fs.readFileSync(baselineRecord.imageFile);
  const actualBuffer = fs.readFileSync(actualRecord.imageFile);
  const analysis = await compareVisualPngs(baselineBuffer, actualBuffer, raw);
  const id = `cmp_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  const createdAt = new Date().toISOString();
  const dir = comparisonDir(baseDir, id);
  const diffFile = path.join(dir, 'diff.png');
  const record = {
    version: VISUAL_COMPARISON_VERSION,
    kind: 'visual-comparison',
    contractVersion: VISUAL_CONTRACT_VERSION,
    id,
    createdAt,
    key,
    baselineVersion: baselineEntry.baselineVersion,
    baselineObservationId: baselineEntry.observationId,
    actualObservationId: actualId,
    status: analysis.status,
    classification: analysis.classification,
    summary: analysis.summary,
    dimensionsChanged: analysis.dimensionsChanged,
    dimensions: analysis.dimensions,
    metrics: analysis.metrics,
    regions: analysis.regions,
    truncatedRegions: analysis.truncatedRegions,
    options: analysis.options,
    images: {
      baseline: publicObservation(baselineRecord),
      actual: publicObservation(actualRecord),
      diff: {
        version: 1,
        kind: 'visual-diff',
        width: analysis.dimensions.canvas.width,
        height: analysis.dimensions.canvas.height,
        bytes: analysis.diffPng.length,
        sha256: sha256(analysis.diffPng),
        mediaType: 'image/png',
      },
    },
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(diffFile, analysis.diffPng);
    writeJsonAtomic(comparisonFile(baseDir, id), record);
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(comparisonFile(baseDir, id), { force: true });
    throw error;
  }
  return record;
}

function readComparisonRecord(baseDir, id) {
  const comparisonId = requireMatch(id, SAFE_COMPARISON_ID, '比较 ID');
  let record;
  try {
    record = readJson(comparisonFile(baseDir, comparisonId));
  } catch {
    fail('视觉比较元数据损坏', 500, 'VISUAL_STORE_CORRUPT');
  }
  if (
    !record ||
    record.id !== comparisonId ||
    record.version !== VISUAL_COMPARISON_VERSION ||
    record.kind !== 'visual-comparison'
  ) {
    return null;
  }
  return record;
}

export function getVisualComparison(baseDir, id) {
  const record = readComparisonRecord(baseDir, id);
  if (!record) fail('视觉比较不存在', 404, 'VISUAL_COMPARISON_NOT_FOUND');
  return record;
}

export function listVisualComparisons(baseDir, raw = {}) {
  const dir = comparisonsDir(baseDir);
  const key = raw.key ? normalizeVisualKey(raw.key) : '';
  const status = VISUAL_STATUSES.includes(raw.status) ? raw.status : '';
  const classification = VISUAL_CLASSIFICATIONS.includes(raw.classification)
    ? raw.classification
    : '';
  const items = [];
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json') || !name.startsWith('cmp_')) continue;
      const record = readComparisonRecord(baseDir, name.slice(0, -5));
      if (!record) continue;
      if (key && record.key !== key) continue;
      if (status && record.status !== status) continue;
      if (classification && record.classification !== classification) continue;
      items.push(record);
    }
  }
  items.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  const limit = Math.max(1, Math.min(100, Number(raw.limit) || 20));
  const offset = Math.max(0, Math.trunc(Number(raw.offset) || 0));
  const page = items.slice(offset, offset + limit);
  return {
    contractVersion: VISUAL_CONTRACT_VERSION,
    comparisons: page,
    total: items.length,
    limit,
    offset,
    nextOffset: offset + page.length < items.length ? offset + page.length : null,
  };
}

export function visualImageDescriptor(baseDir, raw = {}) {
  const kind = String(raw.kind || '').trim();
  if (raw.observationId) {
    const record = readObservationRecord(baseDir, raw.observationId);
    if (!record) fail('视觉观察不存在', 404, 'VISUAL_OBSERVATION_NOT_FOUND');
    return {
      kind: 'actual',
      file: record.imageFile,
      mediaType: 'image/png',
      bytes: record.bytes,
      sha256: record.sha256,
      width: record.width,
      height: record.height,
      observationId: record.id,
      comparisonId: '',
    };
  }
  if (!raw.comparisonId) fail('缺少 comparisonId 或 observationId');
  if (!VISUAL_IMAGE_KINDS.includes(kind)) fail('视觉图片类型只能是 baseline / actual / diff');
  const record = getVisualComparison(baseDir, raw.comparisonId);
  if (kind === 'diff') {
    const image = record.images.diff;
    return {
      kind,
      file: path.join(comparisonDir(baseDir, record.id), 'diff.png'),
      mediaType: 'image/png',
      bytes: image.bytes,
      sha256: image.sha256,
      width: image.width,
      height: image.height,
      observationId: '',
      comparisonId: record.id,
    };
  }
  const observationId =
    kind === 'baseline' ? record.baselineObservationId : record.actualObservationId;
  const observation = readObservationRecord(baseDir, observationId);
  if (!observation) fail('比较引用的视觉观察不存在', 404, 'VISUAL_OBSERVATION_NOT_FOUND');
  return {
    kind,
    file: observation.imageFile,
    mediaType: 'image/png',
    bytes: observation.bytes,
    sha256: observation.sha256,
    width: observation.width,
    height: observation.height,
    observationId: observation.id,
    comparisonId: record.id,
  };
}

export function readVisualImageData(baseDir, raw = {}, options = {}) {
  const descriptor = visualImageDescriptor(baseDir, raw);
  if (!fs.existsSync(descriptor.file)) fail('视觉图片文件不存在', 404, 'VISUAL_IMAGE_NOT_FOUND');
  const maxBytes = options.forModel === true ? MAX_MODEL_IMAGE_BYTES : MAX_IMAGE_BYTES;
  if (descriptor.bytes > maxBytes) {
    fail(
      `视觉图片超过 ${options.forModel === true ? '8MB 模型读取' : '16MB 文件'}上限`,
      413,
      'VISUAL_IMAGE_TOO_LARGE',
    );
  }
  const data = fs.readFileSync(descriptor.file);
  if (data.length > maxBytes) {
    fail(
      `视觉图片超过 ${options.forModel === true ? '8MB 模型读取' : '16MB 文件'}上限`,
      413,
      'VISUAL_IMAGE_TOO_LARGE',
    );
  }
  if (sha256(data) !== descriptor.sha256) {
    fail('视觉图片哈希与元数据不一致', 409, 'VISUAL_IMAGE_HASH_MISMATCH');
  }
  return { ...descriptor, data };
}

export function pruneVisualStore(baseDir, raw = {}) {
  if (raw.confirm !== true) {
    fail('清理视觉证据必须显式传入 confirm=true', 400, 'CONFIRM_REQUIRED');
  }
  const retainDays = finiteInt(raw.retainDays, 30, 1, 3650);
  const cutoff = Date.now() - retainDays * 24 * 60 * 60 * 1000;
  const keptComparisons = [];
  let removedComparisons = 0;
  const dir = comparisonsDir(baseDir);
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json') || !name.startsWith('cmp_')) continue;
      const id = name.slice(0, -5);
      const record = readComparisonRecord(baseDir, id);
      if (!record) continue;
      const stamp = Date.parse(record.createdAt);
      if (Number.isFinite(stamp) && stamp < cutoff) {
        fs.rmSync(comparisonDir(baseDir, id), { recursive: true, force: true });
        fs.rmSync(comparisonFile(baseDir, id), { force: true });
        removedComparisons += 1;
      } else {
        keptComparisons.push(record);
      }
    }
  }
  const referenced = new Set(
    readBaselineStore(baseDir).baselines.map((item) => item.observationId),
  );
  for (const record of keptComparisons) {
    referenced.add(record.baselineObservationId);
    referenced.add(record.actualObservationId);
  }
  const obsDir = observationsDir(baseDir);
  let removedObservations = 0;
  if (fs.existsSync(obsDir)) {
    for (const name of fs.readdirSync(obsDir)) {
      if (!name.endsWith('.json') || !name.startsWith('vis_')) continue;
      const id = name.slice(0, -5);
      if (referenced.has(id)) continue;
      const record = readObservationRecord(baseDir, id);
      const stamp = Date.parse(record?.createdAt || '');
      if (!record || !Number.isFinite(stamp) || stamp >= cutoff) continue;
      fs.rmSync(visualObservationImagePath(baseDir, id), { force: true });
      fs.rmSync(visualObservationMetaPath(baseDir, id), { force: true });
      removedObservations += 1;
    }
  }
  return {
    contractVersion: VISUAL_CONTRACT_VERSION,
    retainDays,
    cutoff: new Date(cutoff).toISOString(),
    removedComparisons,
    removedObservations,
    retainedBaselines: readBaselineStore(baseDir).baselines.length,
  };
}

export function visualContractSummary() {
  return {
    version: VISUAL_CONTRACT_VERSION,
    observationVersion: VISUAL_OBSERVATION_VERSION,
    baselineVersion: VISUAL_BASELINE_VERSION,
    comparisonVersion: VISUAL_COMPARISON_VERSION,
    statuses: [...VISUAL_STATUSES],
    classifications: [...VISUAL_CLASSIFICATIONS],
    regionKinds: [...VISUAL_REGION_KINDS],
    imageKinds: [...VISUAL_IMAGE_KINDS],
    anchor: visualAnchorContractSummary(),
    object: visualObjectContractSummary(),
  };
}
