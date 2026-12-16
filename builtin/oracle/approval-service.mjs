import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { spaceLocalFile } from '../session/space-layout.mjs';
import { requireOracleId } from './contracts.mjs';

export const ORACLE_APPROVAL_VERSION = 1;
export const APPROVAL_REQUEST_TTL_MS = 10 * 60 * 1000;
export const APPROVAL_USE_TTL_MS = 15 * 60 * 1000;
export const WRITE_RISKS = Object.freeze([
  'production_write',
  'cross_system_write',
  'irreversible',
]);

function errorWithStatus(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function approvalScopeHash(scope) {
  return crypto.createHash('sha256').update(canonical(scope)).digest('hex');
}

function tokenHash(value) {
  return crypto
    .createHash('sha256')
    .update(String(value || ''))
    .digest('hex');
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function approvalsDir(root) {
  return spaceLocalFile(path.resolve(root), 'oracle', 'approvals');
}

function approvalFile(root, id) {
  return path.join(approvalsDir(root), `${requireOracleId(id, '审批 ID')}.json`);
}

function auditFile(root) {
  return spaceLocalFile(path.resolve(root), 'oracle', 'audit', 'events.jsonl');
}

function writeRecord(root, record) {
  const file = approvalFile(root, record.id);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
  }
}

function appendAudit(root, type, record, extra = {}, now = new Date()) {
  const file = auditFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const event = {
    version: ORACLE_APPROVAL_VERSION,
    type,
    at: now.toISOString(),
    approvalId: record?.id || '',
    planId: record?.planId || '',
    planRevision: record?.planRevision || '',
    risks: Array.isArray(record?.risks) ? [...record.risks] : [],
    ...extra,
  };
  fs.appendFileSync(file, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function publicApproval(record) {
  if (!record) return null;
  return {
    version: record.version,
    id: record.id,
    status: record.status,
    planId: record.planId,
    planRevision: record.planRevision,
    scopeHash: record.scopeHash,
    risks: [...(record.risks || [])],
    summary: structuredClone(record.summary || {}),
    approvalUrl: record.approvalUrl,
    requestedAt: record.requestedAt,
    decisionExpiresAt: record.decisionExpiresAt,
    decidedAt: record.decidedAt,
    useExpiresAt: record.useExpiresAt,
    usedAt: record.usedAt,
  };
}

export function readApprovalRecord(root, id) {
  const file = approvalFile(root, id);
  if (!fs.existsSync(file)) throw errorWithStatus('审批记录不存在', 404);
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw errorWithStatus('审批记录损坏', 500);
  }
  if (record?.version !== ORACLE_APPROVAL_VERSION || record.id !== id) {
    throw errorWithStatus('审批记录不合法', 500);
  }
  return record;
}

export function evaluateWritePolicy(input = {}) {
  const environment = String(input.environment || 'local');
  const approval = String(input.approval || 'none');
  const risks = [];
  if (environment === 'production') risks.push('production_write');
  if (input.crossSystem === true) risks.push('cross_system_write');
  if (input.irreversible === true) risks.push('irreversible');
  if (risks.includes('production_write') && approval !== 'before_risky_write') {
    return {
      decision: 'denied',
      allowed: false,
      requiresHumanApproval: false,
      risks,
      reason: 'production_write_requires_before_risky_write',
    };
  }
  if (risks.length) {
    if (approval === 'none') {
      return {
        decision: 'denied',
        allowed: false,
        requiresHumanApproval: false,
        risks,
        reason: 'high_risk_requires_explicit_policy',
      };
    }
    return {
      decision: 'human_approval_required',
      allowed: false,
      requiresHumanApproval: true,
      risks,
      reason: risks.join(','),
    };
  }
  if (environment === 'staging') {
    return {
      decision: 'explicit_note_required',
      allowed: false,
      requiresHumanApproval: false,
      risks: [],
      reason: 'staging_write',
    };
  }
  return {
    decision: 'allowed',
    allowed: true,
    requiresHumanApproval: false,
    risks: [],
    reason: '',
  };
}

export function createApprovalRequest(options = {}) {
  const root = path.resolve(options.root || '');
  if (!root) throw errorWithStatus('缺少数据空间根目录');
  const risks = [...new Set((Array.isArray(options.risks) ? options.risks : []).map(String))];
  if (!risks.length || risks.some((risk) => !WRITE_RISKS.includes(risk))) {
    throw errorWithStatus('审批风险类型不合法');
  }
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  if (!Number.isFinite(now.getTime())) throw errorWithStatus('审批时间不合法');
  const ttl = Math.max(
    1000,
    Math.min(APPROVAL_REQUEST_TTL_MS, Number(options.ttlMs) || APPROVAL_REQUEST_TTL_MS),
  );
  const id = `apr_${crypto.randomUUID().replaceAll('-', '')}`;
  const pageToken = crypto.randomBytes(24).toString('base64url');
  const record = {
    version: ORACLE_APPROVAL_VERSION,
    id,
    status: 'pending',
    planId: requireOracleId(options.planId, '计划 ID'),
    planRevision: String(options.planRevision || '').slice(0, 128),
    scopeHash: approvalScopeHash(options.scope || {}),
    risks,
    summary: structuredClone(options.summary || {}),
    approvalUrl: `/__tb_oracle/approvals/${id}`,
    pageToken,
    nonceHash: tokenHash(pageToken),
    requestedAt: now.toISOString(),
    decisionExpiresAt: new Date(now.getTime() + ttl).toISOString(),
    decidedAt: '',
    useExpiresAt: '',
    usedAt: '',
  };
  writeRecord(root, record);
  appendAudit(root, 'approval.requested', record, {}, now);
  return publicApproval(record);
}

export function decideApproval(root, id, input = {}, now = new Date()) {
  const time = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(time.getTime())) throw errorWithStatus('审批时间不合法');
  const record = readApprovalRecord(root, id);
  if (record.status !== 'pending') {
    throw errorWithStatus(`审批已处于 ${record.status} 状态`, 409);
  }
  if (time.getTime() > new Date(record.decisionExpiresAt).getTime()) {
    record.status = 'expired';
    writeRecord(root, record);
    appendAudit(root, 'approval.expired', record, {}, time);
    throw errorWithStatus('审批请求已过期，请重新预览', 410);
  }
  if (!safeEqual(tokenHash(input.nonce), record.nonceHash)) {
    appendAudit(root, 'approval.nonce_rejected', record, {}, time);
    throw errorWithStatus('审批页面凭证不匹配', 403);
  }
  const decision = String(input.decision || '');
  if (!['approve', 'reject'].includes(decision)) {
    throw errorWithStatus('审批决定不合法');
  }
  record.decidedAt = time.toISOString();
  if (decision === 'approve') {
    record.status = 'approved';
    record.useExpiresAt = new Date(time.getTime() + APPROVAL_USE_TTL_MS).toISOString();
    appendAudit(
      root,
      'approval.approved',
      record,
      { actor: String(input.actor || 'local-approval-page') },
      time,
    );
  } else {
    record.status = 'rejected';
    record.useExpiresAt = '';
    appendAudit(
      root,
      'approval.rejected',
      record,
      { actor: String(input.actor || 'local-approval-page') },
      time,
    );
  }
  writeRecord(root, record);
  return publicApproval(record);
}

export function getApproval(root, id, now = new Date()) {
  const time = now instanceof Date ? now : new Date(now);
  const record = readApprovalRecord(root, id);
  const expiresAt =
    record.status === 'pending'
      ? record.decisionExpiresAt
      : record.status === 'approved'
        ? record.useExpiresAt
        : '';
  if (expiresAt && time.getTime() > new Date(expiresAt).getTime()) {
    record.status = 'expired';
    writeRecord(root, record);
    appendAudit(root, 'approval.expired', record, {}, time);
  }
  return publicApproval(record);
}

export function consumeApproval(options = {}) {
  const root = path.resolve(options.root || '');
  const time = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const record = readApprovalRecord(root, options.approvalId);
  if (record.status !== 'approved') {
    throw errorWithStatus(`审批状态为 ${record.status}，不能用于写操作`, 403);
  }
  if (time.getTime() > new Date(record.useExpiresAt).getTime()) {
    record.status = 'expired';
    writeRecord(root, record);
    appendAudit(root, 'approval.expired', record, {}, time);
    throw errorWithStatus('审批已超过使用期限，请重新请求', 410);
  }
  if (
    record.planId !== options.planId ||
    record.planRevision !== options.planRevision ||
    record.scopeHash !== approvalScopeHash(options.scope || {})
  ) {
    throw errorWithStatus('审批作用域与当前写操作不匹配', 403);
  }
  record.status = 'used';
  record.usedAt = time.toISOString();
  writeRecord(root, record);
  appendAudit(root, 'approval.consumed', record, { fixtureId: options.fixtureId || '' }, time);
  return publicApproval(record);
}

export function appendOracleAudit(root, type, details = {}, now = new Date()) {
  const time = now instanceof Date ? now : new Date(now);
  const file = auditFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const event = {
    version: ORACLE_APPROVAL_VERSION,
    type: String(type || '').slice(0, 120),
    at: time.toISOString(),
    ...details,
  };
  fs.appendFileSync(file, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
  return event;
}

export function listOracleAudit(root, options = {}) {
  const file = auditFile(root);
  if (!fs.existsSync(file)) return [];
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 100));
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-limit);
  return lines
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
