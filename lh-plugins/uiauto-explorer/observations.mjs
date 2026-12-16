/**
 * 浏览器观测存储：把页面快照从模型上下文中拆出来，保存为可回查的独立资源。
 *
 * 数据位于生成会话旁边：
 *   .lantern/local/uiauto/sessions/<sessionId>/observations/<observationId>.json
 *
 * 会话清理会连同整个 <sessionId>/ 目录一起移除。这里只负责写入、读取与列表，
 * 不负责启动或关闭浏览器。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { diffText } from './diff.mjs';

export const OBSERVATION_VERSION = 1;
export const OBSERVATION_KIND = 'snapshot';
export const OBSERVATIONS_DIR_NAME = 'observations';
export const MAX_OBSERVATION_CHARS = 2 * 1024 * 1024;

const SAFE_ID = /^[A-Za-z0-9_-]{1,96}$/;
const SAFE_OBSERVATION_ID = /^obs_[A-Za-z0-9_-]{1,96}$/;
const SAFE_GENERATION = /^[A-Za-z0-9_-]{1,64}$/;

function requireSafe(value, pattern, label) {
  const id = String(value ?? '').trim();
  if (!pattern.test(id)) throw new Error(`${label} 不合法`);
  return id;
}

export function observationsDir(baseDir, sessionId) {
  const safeSessionId = requireSafe(sessionId, SAFE_ID, '会话 ID');
  return path.join(path.resolve(baseDir), 'sessions', safeSessionId, OBSERVATIONS_DIR_NAME);
}

export function observationFilePath(baseDir, sessionId, observationId) {
  const safeObservationId = requireSafe(observationId, SAFE_OBSERVATION_ID, '观测 ID');
  return path.join(observationsDir(baseDir, sessionId), `${safeObservationId}.json`);
}

/**
 * 证据中可能带出接口令牌、查询参数或表单值。这里只处理明确的敏感形态，
 * 不按普通文本猜测账号和业务数据，避免把断言需要的页面内容全部抹掉。
 */
export function redactObservationText(value) {
  let text = String(value ?? '');
  const fingerprint = (raw) =>
    crypto.createHash('sha256').update(String(raw)).digest('hex').slice(0, 8);
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    '[REDACTED_JWT]',
  );
  text = text.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]');
  text = text.replace(
    /([?&](?:token|access_token|refresh_token|api_key|apikey|secret|password|passwd|pwd)=)[^&#\s]+/gi,
    '$1[REDACTED]',
  );
  text = text.replace(/\bvalue="([^"]*)"/g, (match, value) => {
    if (!value || String(value).startsWith('[REDACTED')) return match;
    return `value="[REDACTED:${fingerprint(value)}]"`;
  });
  text = text.replace(
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    (match) => `[REDACTED_EMAIL:${fingerprint(match.toLowerCase())}]`,
  );
  text = text.replace(
    /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    (match) => `[REDACTED_PHONE:${fingerprint(match)}]`,
  );
  text = text.replace(
    /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
    (match) => `[REDACTED_ID:${fingerprint(match.toUpperCase())}]`,
  );
  text = text.replace(
    /\b(password|passwd|pwd|token|access_token|refresh_token|api_key|apikey|secret|cookie)\s*([:=])\s*["']?([^"'\s,;}<]+)/gi,
    '$1$2[REDACTED]',
  );
  return text;
}

function normalizeGeneration(value) {
  const generation = String(value ?? '').trim();
  if (!generation) return '';
  if (!SAFE_GENERATION.test(generation)) throw new Error('观测代次不合法');
  return generation;
}

function normalizeOptionalId(value, label, max = 96) {
  const id = String(value ?? '').trim();
  if (!id) return '';
  if (id.length > max || !SAFE_ID.test(id)) throw new Error(`${label} 不合法`);
  return id;
}

function normalizeItems(items) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 1200).map((item) => {
    if (!item || typeof item !== 'object') return item;
    return {
      ...item,
      name: typeof item.name === 'string' ? redactObservationText(item.name) : item.name,
    };
  });
}

function publicMeta(record) {
  return {
    kind: record.kind || OBSERVATION_KIND,
    version: record.version,
    id: record.id,
    capturedAt: record.capturedAt,
    generation: record.generation,
    runId: record.runId || '',
    stepId: record.stepId || '',
    strictRefs: record.strictRefs === true,
    url: record.url || '',
    title: record.title || '',
    count: Number.isFinite(Number(record.count)) ? Number(record.count) : 0,
    truncated: record.truncated === true,
    bytes: Number(record.bytes) || 0,
    sha256: record.sha256 || '',
    redacted: record.redacted === true,
    textTruncated: record.textTruncated === true,
  };
}

function recordId(stamp = new Date()) {
  return `obs_${stamp.getTime().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * 保存一次页面观测，返回可放入工具结果的轻量元数据。
 * 返回值不包含快照正文，调用方必须通过 observationId 再读取。
 */
export function saveObservation(baseDir, sessionId, snapshot, options = {}) {
  const safeSessionId = requireSafe(sessionId, SAFE_ID, '会话 ID');
  const original = String(snapshot?.snapshot ?? '');
  let text = redactObservationText(original);
  const textTruncated = text.length > MAX_OBSERVATION_CHARS;
  if (textTruncated) text = text.slice(0, MAX_OBSERVATION_CHARS);
  const captured = options.capturedAt ? new Date(options.capturedAt) : new Date();
  if (!Number.isFinite(captured.getTime())) throw new Error('观测时间不合法');
  const id = recordId(captured);
  const record = {
    version: OBSERVATION_VERSION,
    kind: OBSERVATION_KIND,
    id,
    sessionId: safeSessionId,
    capturedAt: captured.toISOString(),
    generation: normalizeGeneration(snapshot?.generation ?? options.generation),
    runId: normalizeOptionalId(options.runId, '探索运行 ID'),
    stepId: normalizeOptionalId(options.stepId, '步骤 ID', 80),
    strictRefs: snapshot?.strictRefs === true || options.strictRefs === true,
    url: redactObservationText(snapshot?.url ?? '').slice(0, 4000),
    title: redactObservationText(snapshot?.title ?? '').slice(0, 1000),
    count: Number(snapshot?.count) || 0,
    truncated: snapshot?.truncated === true,
    snapshot: text,
    items: normalizeItems(snapshot?.items),
    originalChars: original.length,
    textTruncated,
    redacted: text !== original || textTruncated,
    bytes: Buffer.byteLength(text, 'utf8'),
    sha256: crypto.createHash('sha256').update(text).digest('hex'),
  };
  const dir = observationsDir(baseDir, safeSessionId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return publicMeta(record);
}

export function readObservation(baseDir, sessionId, observationId, options = {}) {
  const file = observationFilePath(baseDir, sessionId, observationId);
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (
    !record ||
    record.id !== observationId ||
    record.version !== OBSERVATION_VERSION ||
    (record.kind && record.kind !== OBSERVATION_KIND)
  ) {
    return null;
  }
  const meta = publicMeta(record);
  const originalText = typeof record.snapshot === 'string' ? record.snapshot : '';
  const selected = selectObservationSnapshot(originalText, {
    focusRef: options.focusRef,
    depth: options.depth,
    query: options.query,
    maxLines: options.maxLines,
  });
  return {
    ...meta,
    snapshot: options.includeSnapshot === false ? '' : selected.text,
    items:
      options.includeSnapshot === false || options.maxLines || options.focusRef || options.query
        ? []
        : Array.isArray(record.items)
          ? record.items
          : [],
    selection: selected.summary,
  };
}

export function listObservations(baseDir, sessionId, options = {}) {
  const dir = observationsDir(baseDir, sessionId);
  if (!fs.existsSync(dir)) return [];
  const limit = Math.max(1, Math.min(100, Number(options.limit) || 20));
  const items = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (
        record?.id &&
        record.version === OBSERVATION_VERSION &&
        (!record.kind || record.kind === OBSERVATION_KIND)
      ) {
        items.push(publicMeta(record));
      }
    } catch {
      // 单条损坏不影响其余证据列表
    }
  }
  const runId = normalizeOptionalId(options.runId, '探索运行 ID');
  const stepId = normalizeOptionalId(options.stepId, '步骤 ID', 80);
  return items
    .filter((item) => !runId || item.runId === runId)
    .filter((item) => !stepId || item.stepId === stepId)
    .sort((a, b) => (a.capturedAt < b.capturedAt ? 1 : a.capturedAt > b.capturedAt ? -1 : 0))
    .slice(0, limit);
}

/** 只删除调用方明确点名的观测 ID，不提供“清空全部”这种模糊批量操作。 */
export function deleteObservations(baseDir, sessionId, observationIds) {
  const ids = Array.isArray(observationIds)
    ? [...new Set(observationIds.map((id) => requireSafe(id, SAFE_OBSERVATION_ID, '观测 ID')))]
    : [];
  if (!ids.length) throw new Error('缺少要删除的观测 ID');
  const deleted = [];
  const missing = [];
  for (const id of ids) {
    const file = observationFilePath(baseDir, sessionId, id);
    if (!fs.existsSync(file)) {
      missing.push(id);
      continue;
    }
    fs.rmSync(file, { force: true });
    deleted.push(id);
  }
  return { requested: ids.length, deleted, missing };
}

/** 去掉临时引用后再比较页面语义；否则每次 strict snapshot 都会把所有行算作变化。 */
export function semanticObservationText(value) {
  return String(value ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s*ref=[^\s\]]+/g, '').replace(/\s*\[\s*\]/g, ''))
    .join('\n');
}

/**
 * 对比两次观测，只返回新增和删除的语义行，不把相同页面和 ref 变化塞回模型。
 */
export function diffObservations(baseDir, sessionId, beforeId, afterId, options = {}) {
  if (!beforeId || !afterId) throw new Error('缺少前后观测 ID');
  const before = readObservation(baseDir, sessionId, beforeId, {
    includeSnapshot: true,
  });
  const after = readObservation(baseDir, sessionId, afterId, {
    includeSnapshot: true,
  });
  if (!before) return null;
  if (!after) return null;
  const maxChanges = Math.max(1, Math.min(500, Number(options.maxChanges) || 200));
  const result = diffText(
    semanticObservationText(before.snapshot),
    semanticObservationText(after.snapshot),
    {
      context: 0,
      maxLines: 4000,
    },
  );
  const changes = [];
  for (const hunk of result.hunks) {
    for (const line of hunk.lines) {
      if (line.type !== 'add' && line.type !== 'del') continue;
      if (changes.length >= maxChanges) break;
      changes.push({
        type: line.type === 'add' ? 'added' : 'removed',
        text: line.text,
      });
    }
    if (changes.length >= maxChanges) break;
  }
  return {
    beforeId,
    afterId,
    beforeCapturedAt: before.capturedAt,
    afterCapturedAt: after.capturedAt,
    urlChanged: before.url !== after.url,
    titleChanged: before.title !== after.title,
    added: result.added,
    removed: result.removed,
    changes,
    truncated: result.truncated === true || result.added + result.removed > changes.length,
    maxChanges,
  };
}

function parsedSnapshotLines(snapshot) {
  return String(snapshot ?? '')
    .split(/\r?\n/)
    .map((raw) => {
      const match = /^- ( *)(.*)$/.exec(raw);
      if (!match) return { raw, content: raw, level: 0, structured: false };
      return {
        raw,
        content: match[2],
        level: Math.floor(match[1].length / 2),
        structured: true,
      };
    });
}

function hasExactRef(content, ref) {
  if (!ref) return false;
  return String(content)
    .split(/[\s\[\]]+/)
    .includes(`ref=${ref}`);
}

/**
 * 从落盘快照中按子树、语义深度或文本筛选。读取不会触碰活浏览器，也不会改变 ref。
 */
export function selectObservationSnapshot(snapshot, options = {}) {
  const lines = parsedSnapshotLines(snapshot);
  let start = 0;
  let end = lines.length;
  let rootLevel = -1;
  const focusRef = String(options.focusRef ?? '').trim();
  if (focusRef) {
    const index = lines.findIndex((line) => hasExactRef(line.content, focusRef));
    if (index === -1) {
      return {
        text: '',
        summary: {
          totalLines: lines.length,
          returnedLines: 0,
          truncated: false,
          filters: { focusRef, missing: true },
        },
      };
    }
    start = index;
    rootLevel = lines[index].level;
    end = start + 1;
    while (end < lines.length) {
      const line = lines[end];
      if (line.structured && line.level <= rootLevel) break;
      end += 1;
    }
  }

  const depth = Number(options.depth);
  const maxDepth = Number.isFinite(depth) && depth >= 0 ? Math.min(20, depth) : null;
  const query = String(options.query ?? '')
    .trim()
    .toLowerCase();
  let selected = lines.slice(start, end).filter((line) => {
    if (maxDepth != null) {
      const limit = rootLevel >= 0 ? rootLevel + maxDepth : maxDepth;
      if (line.structured && line.level > limit) return false;
    }
    if (query && !line.content.toLowerCase().includes(query)) return false;
    return true;
  });
  const requestedMax = Number(options.maxLines);
  const maxLines =
    Number.isFinite(requestedMax) && requestedMax > 0
      ? Math.min(500, Math.floor(requestedMax))
      : null;
  const truncated = maxLines != null && selected.length > maxLines;
  if (truncated && maxLines != null) selected = selected.slice(0, maxLines);
  return {
    text: selected.map((line) => line.raw).join('\n'),
    summary: {
      totalLines: lines.length,
      returnedLines: selected.length,
      truncated,
      filters: {
        ...(focusRef ? { focusRef } : {}),
        ...(maxDepth != null ? { depth: maxDepth } : {}),
        ...(query ? { query } : {}),
        ...(maxLines != null ? { maxLines } : {}),
      },
    },
  };
}
