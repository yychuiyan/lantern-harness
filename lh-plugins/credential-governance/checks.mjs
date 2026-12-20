import fs from 'node:fs';
import path from 'node:path';

import { apiRuntimeEnvironment } from '../../builtin/api-runner/engine.mjs';
import {
  CREDENTIAL_GOVERNANCE_LIMITS,
  referenceHint,
} from '../../builtin/credential-governance/contracts.mjs';

const DAY = 24 * 60 * 60 * 1000;

function iso(value) {
  const time = value ? Date.parse(String(value)) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : '';
}

function insideRoot(root, reference) {
  const relative = path.relative(path.resolve(root), path.resolve(reference));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function credentialHealth(root, credential, nowValue = Date.now()) {
  const now = Number(nowValue);
  const warnings = [];
  const blockers = [];
  let present = true;
  let unverified = false;
  let modifiedAt = '';
  let bytes = 0;

  if (credential.kind === 'env') {
    const environment = apiRuntimeEnvironment(root);
    present = Boolean(String(environment[credential.reference] || '').trim());
    if (!present) blockers.push(`缺少环境变量 ${credential.reference}`);
  } else if (credential.kind === 'provider_ref') {
    if (credential.reference.startsWith('env:')) {
      const name = credential.reference.slice(4);
      const environment = apiRuntimeEnvironment(root);
      present = Boolean(String(environment[name] || '').trim());
      if (!present) blockers.push(`Provider 需要的环境变量 ${name} 不存在`);
    } else {
      unverified = true;
      warnings.push('secret: 引用由调用端解析，Lantern 仅登记引用，无法验证秘密内容');
    }
  } else {
    try {
      const stat = fs.statSync(credential.reference);
      present = stat.isFile();
      bytes = present ? stat.size : 0;
      modifiedAt = present ? stat.mtime.toISOString() : '';
      if (!present) blockers.push('引用路径不是文件');
    } catch {
      present = false;
      blockers.push('引用的本地文件不存在');
    }
  }

  const expiresAt = iso(credential.expiresAt);
  const lastRotatedAt = iso(credential.lastRotatedAt);
  const intervalDays = Number(credential.rotationIntervalDays) || 0;
  const rotationDueAt =
    lastRotatedAt && intervalDays > 0
      ? new Date(Date.parse(lastRotatedAt) + intervalDays * DAY).toISOString()
      : '';
  const expiryTime = expiresAt ? Date.parse(expiresAt) : Infinity;
  const rotationTime = rotationDueAt ? Date.parse(rotationDueAt) : Infinity;
  const expired = expiryTime <= now;
  const rotationDue = rotationTime <= now;
  const warningUntil = now + CREDENTIAL_GOVERNANCE_LIMITS.expirationWarningDays * DAY;
  const expiring = !expired && (expiryTime <= warningUntil || rotationTime <= warningUntil);
  if (expired) blockers.push(`凭据已于 ${expiresAt} 过期`);
  else if (expiring) warnings.push('凭据或轮换期限将在 14 天内到期');
  if (rotationDue) warnings.push(`轮换已到期（${rotationDueAt}）`);

  let status = 'ready';
  if (!present) status = 'missing';
  else if (expired) status = 'expired';
  else if (rotationDue) status = 'rotation_due';
  else if (expiring) status = 'expiring';
  else if (unverified) status = 'unverified';

  return {
    status,
    present,
    unverified,
    expired,
    expiring,
    rotationDue,
    rotationDueAt,
    expiresAt,
    lastRotatedAt,
    modifiedAt,
    bytes,
    risk: credential.risk,
    warnings,
    blockers,
  };
}

export function publicCredential(root, credential, now = Date.now()) {
  const fileReference = ['secret_file', 'storage_state'].includes(credential.kind);
  return {
    contractVersion: credential.contractVersion,
    id: credential.id,
    idempotencyKey: credential.idempotencyKey || '',
    name: credential.name,
    kind: credential.kind,
    referenceHint: referenceHint(credential.kind, credential.reference),
    referenceIsLocalPath: fileReference,
    insideSpace: fileReference ? insideRoot(root, credential.reference) : null,
    useCases: [...credential.useCases],
    environments: [...credential.environments],
    risk: credential.risk,
    rotationIntervalDays: credential.rotationIntervalDays,
    expiresAt: credential.expiresAt || '',
    lastRotatedAt: credential.lastRotatedAt || '',
    note: credential.note || '',
    revision: credential.revision,
    createdAt: credential.createdAt,
    updatedAt: credential.updatedAt,
    health: credentialHealth(root, credential, now),
    secretsReturned: false,
  };
}

export function publicExecutorPolicy(policy) {
  return {
    contractVersion: policy.contractVersion,
    executor: policy.executor,
    allowedEnvironments: [...policy.allowedEnvironments],
    credentialIds: [...policy.credentialIds],
    requireConfirmation: policy.requireConfirmation,
    enforcementMode: policy.enforcementMode || 'off',
    enabled: policy.enabled,
    note: policy.note || '',
    revision: policy.revision,
    createdAt: policy.createdAt,
    updatedAt: policy.updatedAt,
    secretsReturned: false,
  };
}
