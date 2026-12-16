/**
 * 探索证据资源：当前先保存截图元数据，图片本体仍留在 sessions/<id>/shots。
 *
 * 只有调用方明确声明模型可见时才记录 `modelVisible=true`；默认截图仍是人类查看，
 * 不会因为落盘就自动提供给模型。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ARTIFACT_VERSION = 1;
export const ARTIFACT_KIND_SCREENSHOT = 'screenshot';
export const ARTIFACTS_DIR_NAME = 'artifacts';

const SAFE_ID = /^[A-Za-z0-9_-]{1,96}$/;
const SAFE_ARTIFACT_ID = /^art_[A-Za-z0-9_-]{1,96}$/;
const SAFE_PNG = /^[\w.-]+\.png$/;

function safe(value, pattern, label) {
  const result = String(value ?? '').trim();
  if (!pattern.test(result)) throw new Error(`${label} 不合法`);
  return result;
}

function sessionRoot(baseDir, sessionId) {
  return path.join(path.resolve(baseDir), 'sessions', safe(sessionId, SAFE_ID, '会话 ID'));
}

export function artifactsDir(baseDir, sessionId) {
  return path.join(sessionRoot(baseDir, sessionId), ARTIFACTS_DIR_NAME);
}

export function artifactFilePath(baseDir, sessionId, artifactId) {
  return path.join(
    artifactsDir(baseDir, sessionId),
    `${safe(artifactId, SAFE_ARTIFACT_ID, '资源 ID')}.json`,
  );
}

function optionalId(value, label) {
  const id = String(value ?? '').trim();
  if (!id) return '';
  return safe(id, SAFE_ID, label);
}

function publicMeta(record) {
  return {
    version: record.version,
    id: record.id,
    kind: record.kind,
    capturedAt: record.capturedAt,
    runId: record.runId || '',
    stepId: record.stepId || '',
    url: record.url || '',
    title: record.title || '',
    file: record.file,
    mediaType: record.mediaType,
    bytes: record.bytes,
    sha256: record.sha256,
    modelVisible: record.modelVisible === true,
  };
}

export function saveScreenshotArtifact(baseDir, sessionId, screenshot, options = {}) {
  const file = safe(screenshot?.file, SAFE_PNG, '截图文件');
  const shots = path.join(sessionRoot(baseDir, sessionId), 'shots');
  const abs = path.join(shots, file);
  if (!fs.existsSync(abs)) throw new Error('截图文件不存在');
  const data = fs.readFileSync(abs);
  const captured = options.capturedAt ? new Date(options.capturedAt) : new Date();
  if (!Number.isFinite(captured.getTime())) throw new Error('截图时间不合法');
  const id = `art_${captured.getTime().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  const record = {
    version: ARTIFACT_VERSION,
    id,
    kind: ARTIFACT_KIND_SCREENSHOT,
    capturedAt: captured.toISOString(),
    runId: optionalId(options.runId, '探索运行 ID'),
    stepId: optionalId(options.stepId, '步骤 ID'),
    url: String(screenshot?.url ?? '').slice(0, 4000),
    title: String(screenshot?.title ?? '').slice(0, 1000),
    file,
    mediaType: 'image/png',
    bytes: data.length,
    sha256: crypto.createHash('sha256').update(data).digest('hex'),
    modelVisible: options.modelVisible === true,
  };
  const dir = artifactsDir(baseDir, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${id}.json`);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(tmp, target);
  return publicMeta(record);
}

export function readArtifact(baseDir, sessionId, artifactId) {
  const file = artifactFilePath(baseDir, sessionId, artifactId);
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (
    !record ||
    record.id !== artifactId ||
    record.version !== ARTIFACT_VERSION ||
    record.kind !== ARTIFACT_KIND_SCREENSHOT
  ) {
    return null;
  }
  return {
    ...publicMeta(record),
    dataFile: path.join(sessionRoot(baseDir, sessionId), 'shots', record.file),
  };
}
