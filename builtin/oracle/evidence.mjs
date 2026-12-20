import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { spaceLocalFile } from '../session/space-layout.mjs';
import { EVIDENCE_SOURCES, EVIDENCE_STATUSES, requireOracleId } from './contracts.mjs';

export const ORACLE_EVIDENCE_VERSION = 1;
export const DEFAULT_EVIDENCE_MAX_BYTES = 5 * 1024 * 1024;

function jsonValue(value, depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('证据值不能包含非有限数值');
    return value;
  }
  if (value === undefined) return null;
  if (depth > 30) throw new Error('证据嵌套层级过深');
  if (Array.isArray(value)) return value.map((item) => jsonValue(item, depth + 1));
  if (!value || typeof value !== 'object') throw new Error('证据值只允许 JSON 数据');
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error('证据字段名不合法');
    }
    result[key] = jsonValue(item, depth + 1);
  }
  return result;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function oracleEvidenceDigest(record) {
  const material = {
    source: record.source,
    providerId: record.providerId,
    status: record.status,
    simulated: record.simulated === true,
    observed: jsonValue(record.observed ?? null),
  };
  return crypto.createHash('sha256').update(stableJson(material)).digest('hex');
}

function normalizeOperation(value) {
  const operation = String(value || 'read');
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,79}$/.test(operation)) throw new Error('证据操作名不合法');
  return operation;
}

function normalizeObserved(value, maxBytes) {
  const observed = jsonValue(value ?? null);
  const bytes = Buffer.byteLength(stableJson(observed));
  if (bytes > maxBytes) {
    throw new Error(`证据超过 ${maxBytes} 字节；请先裁剪并保存独立证据引用`);
  }
  return observed;
}

function persistentDirectory(root) {
  return spaceLocalFile(path.resolve(root), 'oracle', 'evidence');
}

function persistentFile(directory, evidenceRef) {
  const name = crypto.createHash('sha256').update(evidenceRef).digest('hex');
  return path.join(directory, `${name}.json`);
}

function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
  }
}

/**
 * 证据由可信连接器写入，模型和 MCP 只拿引用或公开摘要。非 available 记录也必须保存，
 * 这样“没有查到证据”不会被误认为“没有失败”。
 *
 * 提供 root 时，每条证据按引用哈希原子保存到当前空间
 * `.lantern/local/oracle/evidence/`，服务重启后仍可读取和校验。未提供 root 时
 * 保持内存模式，便于嵌入式调用和单元测试。
 */
export function createOracleEvidenceStore(options = {}) {
  const records = new Map();
  const root = options.root ? path.resolve(String(options.root)) : '';
  const directory = root ? persistentDirectory(root) : '';
  if (directory) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const maxBytes = Math.max(
    1024,
    Math.min(DEFAULT_EVIDENCE_MAX_BYTES, Number(options.maxBytes) || DEFAULT_EVIDENCE_MAX_BYTES),
  );

  function readStored(evidenceRef) {
    if (!directory) return null;
    const file = persistentFile(directory, evidenceRef);
    if (!fs.existsSync(file)) return null;
    try {
      const fact = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (fact?.evidenceRef !== evidenceRef) return null;
      return fact;
    } catch {
      return null;
    }
  }

  function load(evidenceRef) {
    if (directory) {
      const stored = readStored(evidenceRef);
      if (stored) {
        records.set(evidenceRef, stored);
        return stored;
      }
      records.delete(evidenceRef);
      return null;
    }
    return records.get(evidenceRef) || null;
  }

  function allRecords() {
    if (directory && fs.existsSync(directory)) {
      for (const name of fs.readdirSync(directory)) {
        if (!name.endsWith('.json')) continue;
        try {
          const fact = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
          if (
            fact?.evidenceRef &&
            persistentFile(directory, fact.evidenceRef) === path.join(directory, name)
          ) {
            records.set(fact.evidenceRef, fact);
          }
        } catch {
          // 损坏文件不进入可用证据；引用它时仍会得到缺失或完整性失败。
        }
      }
    }
    return [...records.values()];
  }

  function record(input, now = new Date()) {
    const source = String(input?.source || '');
    if (!EVIDENCE_SOURCES.includes(source)) throw new Error('证据来源不合法');
    const providerId = requireOracleId(input?.providerId, 'Provider ID');
    const status = String(input?.status || 'available');
    if (!EVIDENCE_STATUSES.includes(status)) throw new Error('证据状态不合法');
    const time = now instanceof Date ? now : new Date(now);
    if (!Number.isFinite(time.getTime())) throw new Error('证据采集时间不合法');
    const operation = normalizeOperation(input?.operation);
    const observed = normalizeObserved(input?.observed, maxBytes);
    const digest = oracleEvidenceDigest({
      source,
      providerId,
      status,
      simulated: input?.simulated,
      observed,
    });
    let evidenceRef = input?.evidenceRef
      ? requireOracleId(input.evidenceRef, '证据引用')
      : `ev_${source}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
    if (load(evidenceRef)) throw new Error('证据引用已存在');
    const fact = {
      version: ORACLE_EVIDENCE_VERSION,
      evidenceRef,
      source,
      providerId,
      operation,
      label: String(input?.label || '').slice(0, 200),
      status,
      simulated: input?.simulated === true,
      capturedAt: time.toISOString(),
      observed,
      digest,
    };
    if (directory) writeAtomic(persistentFile(directory, evidenceRef), fact);
    records.set(evidenceRef, fact);
    return structuredClone(fact);
  }

  function get(evidenceRef) {
    const fact = load(String(evidenceRef || ''));
    return fact ? structuredClone(fact) : null;
  }

  function listPublic(filters = {}) {
    const source = filters.source ? String(filters.source) : '';
    const providerId = filters.providerId ? String(filters.providerId) : '';
    return allRecords()
      .filter(
        (item) =>
          (!source || item.source === source) && (!providerId || item.providerId === providerId),
      )
      .sort((left, right) => String(right.capturedAt).localeCompare(String(left.capturedAt)))
      .map((item) => ({
        version: item.version,
        evidenceRef: item.evidenceRef,
        source: item.source,
        providerId: item.providerId,
        operation: item.operation,
        label: item.label,
        status: item.status,
        simulated: item.simulated,
        capturedAt: item.capturedAt,
        digest: item.digest,
      }));
  }

  function revision() {
    const index = allRecords()
      .map((item) => [item.evidenceRef, item.digest, item.capturedAt])
      .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
    return crypto.createHash('sha256').update(JSON.stringify(index)).digest('hex');
  }

  function listPage(filters = {}) {
    const items = listPublic(filters);
    const total = items.length;
    const offset = Math.max(0, Math.trunc(Number(filters.offset) || 0));
    const limit = Math.max(1, Math.min(200, Math.trunc(Number(filters.limit) || 50)));
    const page = items.slice(offset, offset + limit);
    return {
      items: page,
      total,
      limit,
      offset,
      nextOffset: offset + page.length < total ? offset + page.length : null,
      revision: revision(),
    };
  }

  return {
    record,
    get,
    listPublic,
    listPage,
    revision,
    size: () => allRecords().length,
  };
}

export function verifyOracleEvidenceIntegrity(record) {
  if (!record || record.version !== ORACLE_EVIDENCE_VERSION) {
    return { ok: false, code: 'invalid_evidence', message: '证据记录无法识别' };
  }
  let digest;
  try {
    digest = oracleEvidenceDigest(record);
  } catch (error) {
    return { ok: false, code: 'invalid_evidence', message: String(error?.message || error) };
  }
  if (digest !== record.digest) {
    return { ok: false, code: 'evidence_integrity_failed', message: '证据内容与摘要不一致' };
  }
  return { ok: true, code: '', message: '' };
}
