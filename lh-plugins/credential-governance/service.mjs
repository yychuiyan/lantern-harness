import crypto from 'node:crypto';

import {
  CREDENTIAL_ENVIRONMENTS,
  CREDENTIAL_ENFORCEMENT_MODES,
  CREDENTIAL_GOVERNANCE_LIMITS,
  CREDENTIAL_USE_CASES,
  EXECUTOR_PROFILES,
  EXECUTOR_NAMES,
  normalizeCredentialEnvironment,
  normalizeCredentialInput,
  normalizeExecutorPolicyInput,
  referenceHint,
} from '../../builtin/credential-governance/contracts.mjs';
import {
  appendCredentialAudit,
  readCredentialAudit,
  readCredentialRegistry,
  saveCredentialRegistry,
} from '../../builtin/credential-governance/store.mjs';
import { credentialHealth, publicCredential, publicExecutorPolicy } from './checks.mjs';

function fail(message, statusCode = 400, code = 'CREDENTIAL_GOVERNANCE_INVALID') {
  throw Object.assign(new Error(message), { statusCode, code });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .trim()
    .slice(0, max);
}

function now() {
  return new Date().toISOString();
}

function requireRevision(value, current, label = '凭据') {
  const expected = Number(value);
  if (!Number.isInteger(expected) || expected !== Number(current)) {
    fail(`${label}版本已变化：当前 revision=${current}`, 409, 'CREDENTIAL_REVISION_CONFLICT');
  }
}

function findCredential(registry, id) {
  const credential = registry.credentials.find((item) => item.id === id);
  if (!credential) fail('凭据登记不存在', 404, 'CREDENTIAL_NOT_FOUND');
  return credential;
}

function audit(root, event) {
  appendCredentialAudit(root, event);
}

function credentialPreview(root, raw) {
  const normalized = normalizeCredentialInput(raw, { root });
  const localPath = ['secret_file', 'storage_state'].includes(normalized.kind);
  return {
    ...normalized,
    reference: undefined,
    referenceHint: referenceHint(normalized.kind, normalized.reference),
    referenceIsLocalPath: localPath,
    secretsReturned: false,
  };
}

export function previewCredential(root, raw) {
  return credentialPreview(root, raw);
}

export function registerCredential(root, input = {}) {
  const registry = readCredentialRegistry(root);
  const idempotencyKey = clean(input.idempotencyKey, 120);
  if (idempotencyKey) {
    const existing = registry.credentials.find((item) => item.idempotencyKey === idempotencyKey);
    if (existing) {
      return { credential: publicCredential(root, existing), duplicate: true };
    }
  }
  if (registry.credentials.length >= CREDENTIAL_GOVERNANCE_LIMITS.maxCredentials) {
    fail('凭据登记数量超过上限', 409, 'CREDENTIAL_LIMIT_REACHED');
  }
  const normalized = normalizeCredentialInput(input, { root });
  const at = now();
  const credential = {
    ...normalized,
    id: crypto.randomUUID(),
    idempotencyKey,
    revision: 1,
    lastRotatedAt: at,
    createdAt: at,
    updatedAt: at,
  };
  registry.credentials.push(credential);
  saveCredentialRegistry(root, registry);
  audit(root, {
    type: 'credential_registered',
    credentialId: credential.id,
    name: credential.name,
    detail: `${credential.kind} · ${credential.useCases.join(',')} · ${credential.environments.join(',')}`,
  });
  return { credential: publicCredential(root, credential), duplicate: false };
}

export function updateCredential(root, id, input = {}) {
  const registry = readCredentialRegistry(root);
  const credential = findCredential(registry, id);
  requireRevision(input.expectedRevision, credential.revision);
  const merged = {
    name: input.name ?? credential.name,
    kind: input.kind ?? credential.kind,
    reference: input.reference ?? credential.reference,
    useCases: input.useCases ?? credential.useCases,
    environments: input.environments ?? credential.environments,
    risk: input.risk ?? credential.risk,
    rotationIntervalDays: input.rotationIntervalDays ?? credential.rotationIntervalDays,
    expiresAt: input.expiresAt ?? credential.expiresAt,
    note: input.note ?? credential.note,
  };
  const normalized = normalizeCredentialInput(merged, { root });
  Object.assign(credential, normalized, {
    revision: credential.revision + 1,
    updatedAt: now(),
  });
  saveCredentialRegistry(root, registry);
  audit(root, {
    type: 'credential_updated',
    credentialId: credential.id,
    name: credential.name,
    detail: `revision ${credential.revision}`,
  });
  return { credential: publicCredential(root, credential) };
}

export function rotateCredential(root, id, input = {}) {
  const registry = readCredentialRegistry(root);
  const credential = findCredential(registry, id);
  requireRevision(input.expectedRevision, credential.revision);
  if (input.rotatedAt) {
    const rotatedAt = Date.parse(String(input.rotatedAt));
    if (!Number.isFinite(rotatedAt)) fail('rotatedAt 必须是有效日期');
    credential.lastRotatedAt = new Date(rotatedAt).toISOString();
  } else {
    credential.lastRotatedAt = now();
  }
  credential.note =
    input.note === undefined
      ? credential.note
      : clean(input.note, CREDENTIAL_GOVERNANCE_LIMITS.maxNoteLength);
  credential.revision += 1;
  credential.updatedAt = now();
  saveCredentialRegistry(root, registry);
  audit(root, {
    type: 'credential_rotated',
    credentialId: credential.id,
    name: credential.name,
    detail: `rotation recorded at ${credential.lastRotatedAt}`,
  });
  return { credential: publicCredential(root, credential) };
}

export function deleteCredential(root, id, input = {}) {
  const registry = readCredentialRegistry(root);
  const credential = findCredential(registry, id);
  requireRevision(input.expectedRevision, credential.revision);
  registry.credentials = registry.credentials.filter((item) => item.id !== id);
  let policiesUpdated = 0;
  for (const policy of registry.policies) {
    if (!policy.credentialIds.includes(id)) continue;
    policy.credentialIds = policy.credentialIds.filter((credentialId) => credentialId !== id);
    policy.revision += 1;
    policy.updatedAt = now();
    policiesUpdated += 1;
  }
  saveCredentialRegistry(root, registry);
  audit(root, {
    type: 'credential_deleted',
    credentialId: id,
    name: credential.name,
    detail: `removed from ${policiesUpdated} executor policies`,
  });
  return { deleted: true, id, policiesUpdated };
}

export function getCredential(root, id) {
  const registry = readCredentialRegistry(root);
  return { credential: publicCredential(root, findCredential(registry, id)) };
}

export function listCredentials(root, options = {}) {
  const registry = readCredentialRegistry(root);
  const query = clean(options.query, 160).toLowerCase();
  const useCase = clean(options.useCase, 80);
  const environment = clean(options.environment, 80);
  const status = clean(options.status, 80);
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 100));
  const items = registry.credentials
    .map((credential) => publicCredential(root, credential))
    .filter((credential) => !query || credential.name.toLowerCase().includes(query))
    .filter((credential) => !useCase || credential.useCases.includes(useCase))
    .filter((credential) => !environment || credential.environments.includes(environment))
    .filter((credential) => !status || credential.health.status === status)
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  return {
    credentials: items.slice(0, limit),
    total: items.length,
    summary: {
      healthy: items.filter((item) => item.health.status === 'ready').length,
      warnings: items.filter((item) =>
        ['expiring', 'rotation_due', 'unverified'].includes(item.health.status),
      ).length,
      blocking: items.filter((item) => ['missing', 'expired'].includes(item.health.status)).length,
    },
    secretsReturned: false,
  };
}

export function listExecutorPolicies(root) {
  const registry = readCredentialRegistry(root);
  return {
    policies: registry.policies
      .map(publicExecutorPolicy)
      .sort(
        (left, right) =>
          EXECUTOR_NAMES.indexOf(left.executor) - EXECUTOR_NAMES.indexOf(right.executor),
      ),
  };
}

export function upsertExecutorPolicy(root, input = {}) {
  const registry = readCredentialRegistry(root);
  const normalized = normalizeExecutorPolicyInput(input);
  const existing = registry.policies.find((item) => item.executor === normalized.executor);
  const at = now();
  if (existing) {
    requireRevision(input.expectedRevision, existing.revision, 'Executor Policy ');
    Object.assign(existing, normalized, {
      revision: existing.revision + 1,
      updatedAt: at,
    });
  } else {
    if (registry.policies.length >= CREDENTIAL_GOVERNANCE_LIMITS.maxPolicies) {
      fail('Executor Policy 数量超过上限', 409, 'EXECUTOR_POLICY_LIMIT_REACHED');
    }
    registry.policies.push({
      ...normalized,
      revision: 1,
      createdAt: at,
      updatedAt: at,
    });
  }
  saveCredentialRegistry(root, registry);
  const policy = registry.policies.find((item) => item.executor === normalized.executor);
  audit(root, {
    type: 'executor_policy_saved',
    executor: policy.executor,
    detail: `${policy.allowedEnvironments.join(',')} · credentials ${policy.credentialIds.length}`,
  });
  return { policy: publicExecutorPolicy(policy) };
}

export function deleteExecutorPolicy(root, executor, input = {}) {
  const registry = readCredentialRegistry(root);
  const policy = registry.policies.find((item) => item.executor === executor);
  if (!policy) fail('Executor Policy 不存在', 404, 'EXECUTOR_POLICY_NOT_FOUND');
  requireRevision(input.expectedRevision, policy.revision, 'Executor Policy ');
  registry.policies = registry.policies.filter((item) => item.executor !== executor);
  saveCredentialRegistry(root, registry);
  audit(root, {
    type: 'executor_policy_deleted',
    executor,
    detail: `revision ${policy.revision}`,
  });
  return { deleted: true, executor };
}

function check(id, status, message, extra = {}) {
  return { id, status, message, ...extra };
}

export function preflightCredentialUse(root, input = {}) {
  const executor = clean(input.executor, 80);
  const environment = normalizeCredentialEnvironment(input.environment);
  if (!EXECUTOR_NAMES.includes(executor)) fail('executor 不支持');
  if (!CREDENTIAL_ENVIRONMENTS.includes(environment)) fail('environment 不支持');
  const registry = readCredentialRegistry(root);
  const policy = registry.policies.find((item) => item.executor === executor);
  const checks = [];
  const warnings = [];
  const blockers = [];
  if (!policy) {
    blockers.push('Executor Policy 尚未配置');
    checks.push(check('policy_exists', 'blocked', blockers.at(-1)));
  } else {
    checks.push(check('policy_exists', 'passed', 'Executor Policy 已配置'));
    if (!policy.enabled) {
      blockers.push('Executor Policy 已停用');
      checks.push(check('policy_enabled', 'blocked', blockers.at(-1)));
    } else {
      checks.push(check('policy_enabled', 'passed', 'Executor Policy 已启用'));
    }
    if (!policy.allowedEnvironments.includes(environment)) {
      blockers.push(`当前 Policy 不允许在 ${environment} 环境执行`);
      checks.push(check('environment_allowed', 'blocked', blockers.at(-1)));
    } else {
      checks.push(check('environment_allowed', 'passed', `允许 ${environment} 环境`));
    }
  }

  const requiredUse = EXECUTOR_PROFILES[executor];
  let highRisk = false;
  if (policy?.credentialIds?.length) {
    for (const credentialId of policy.credentialIds) {
      const credential = registry.credentials.find((item) => item.id === credentialId);
      if (!credential) {
        blockers.push(`绑定的凭据 ${credentialId} 已不存在`);
        checks.push(check(`credential:${credentialId}`, 'blocked', '凭据登记不存在'));
        continue;
      }
      highRisk ||= credential.risk === 'high';
      if (!credential.useCases.includes(requiredUse)) {
        blockers.push(`凭据「${credential.name}」未授权用于 ${requiredUse}`);
        checks.push(
          check(`credential:${credential.id}`, 'blocked', `未授权用于 ${requiredUse}`, {
            credentialId: credential.id,
            credentialName: credential.name,
          }),
        );
      }
      if (!credential.environments.includes(environment)) {
        blockers.push(`凭据「${credential.name}」不允许在 ${environment} 使用`);
        checks.push(
          check(`credential:${credential.id}`, 'blocked', `不允许在 ${environment} 使用`, {
            credentialId: credential.id,
            credentialName: credential.name,
          }),
        );
      }
      const health = credentialHealth(root, credential);
      if (['missing', 'expired'].includes(health.status)) {
        blockers.push(...health.blockers.map((message) => `${credential.name}：${message}`));
        checks.push(
          check(`credential:${credential.id}`, 'blocked', health.blockers.join('；'), {
            credentialId: credential.id,
            credentialName: credential.name,
            health: health.status,
          }),
        );
      } else if (
        health.status === 'rotation_due' &&
        (environment === 'production' || credential.risk === 'high')
      ) {
        blockers.push(`凭据「${credential.name}」轮换已到期，不能用于该执行`);
        checks.push(
          check(`credential:${credential.id}`, 'blocked', '轮换已到期', {
            credentialId: credential.id,
            credentialName: credential.name,
            health: health.status,
          }),
        );
      } else if (health.warnings.length) {
        warnings.push(...health.warnings.map((message) => `${credential.name}：${message}`));
        checks.push(
          check(`credential:${credential.id}`, 'warning', health.warnings.join('；'), {
            credentialId: credential.id,
            credentialName: credential.name,
            health: health.status,
          }),
        );
      } else {
        checks.push(
          check(`credential:${credential.id}`, 'passed', '引用存在，用途与环境匹配', {
            credentialId: credential.id,
            credentialName: credential.name,
            health: health.status,
          }),
        );
      }
    }
  } else if (policy) {
    warnings.push('Executor Policy 未绑定凭据，请确认该执行确实不需要登录态或密钥');
    checks.push(check('credentials_bound', 'warning', warnings.at(-1)));
  }

  const requiresConfirmation =
    Boolean(policy?.requireConfirmation) || environment === 'production' || highRisk;
  const confirmed = input.confirmHighRisk === true;
  const decision = blockers.length
    ? 'block'
    : requiresConfirmation && !confirmed
      ? 'confirm'
      : warnings.length
        ? 'warn'
        : 'allow';
  const result = {
    contractVersion: 1,
    executor,
    useCase: requiredUse,
    environment,
    decision,
    allowed: ['allow', 'warn'].includes(decision),
    requiresConfirmation,
    confirmationProvided: confirmed,
    checks,
    warnings: [...new Set(warnings)],
    blockers: [...new Set(blockers)],
    checkedAt: now(),
    secretsReturned: false,
  };
  if (
    confirmed &&
    requiresConfirmation &&
    !blockers.length &&
    input.issueConfirmationGrant !== false
  ) {
    const current = now();
    const expiresAt = new Date(
      Date.now() + CREDENTIAL_GOVERNANCE_LIMITS.confirmationGrantTtlMs,
    ).toISOString();
    registry.confirmations = (registry.confirmations || [])
      .filter((grant) => Date.parse(grant.expiresAt) > Date.now())
      .sort((left, right) => String(left.expiresAt).localeCompare(String(right.expiresAt)))
      .slice(-49);
    const grant = {
      id: crypto.randomUUID(),
      executor,
      environment,
      policyRevision: policy?.revision || 0,
      createdAt: current,
      expiresAt,
      consumedAt: '',
    };
    registry.confirmations.push(grant);
    saveCredentialRegistry(root, registry);
    result.confirmationGrant = {
      id: grant.id,
      executor,
      environment,
      policyRevision: grant.policyRevision,
      createdAt: grant.createdAt,
      expiresAt: grant.expiresAt,
      oneTime: true,
    };
  }
  if (input.audit !== false) {
    audit(root, {
      type: 'executor_preflight',
      executor,
      environment,
      decision,
      detail: blockers[0] || warnings[0] || '执行前检查通过',
    });
  }
  return result;
}

function gateError(code, message, result, mode) {
  const error = Object.assign(new Error(message), {
    statusCode: 409,
    code,
    credentialGate: {
      enforcementMode: mode,
      executor: result.executor,
      environment: result.environment,
      decision: result.decision,
      requiresConfirmation: result.requiresConfirmation,
      blockers: result.blockers,
      warnings: result.warnings,
      checkedAt: result.checkedAt,
      retryWith: result.decision === 'confirm' ? { confirmCredentialUse: true } : null,
    },
  });
  return error;
}

/**
 * 真实执行入口使用的统一门禁。
 *
 * off：不做任何检查，保证升级后旧流程零回归；
 * warn：保留检查并写入审计，但只提示、不阻断；
 * enforce：不再允许时抛稳定错误，确认类结果可用 confirmCredentialUse=true 重试。
 */
export function guardCredentialExecution(root, input = {}) {
  const executor = clean(input.executor, 80);
  if (!EXECUTOR_NAMES.includes(executor)) fail('executor 不支持');
  const registry = readCredentialRegistry(root);
  const policy = registry.policies.find((item) => item.executor === executor);
  const mode = CREDENTIAL_ENFORCEMENT_MODES.includes(policy?.enforcementMode)
    ? policy.enforcementMode
    : 'off';
  if (!policy || mode === 'off') {
    return {
      contractVersion: 1,
      executor,
      enforcementMode: 'off',
      enforced: false,
      allowed: true,
      decision: 'allow',
      checkedAt: now(),
      secretsReturned: false,
    };
  }

  const resolvedEnvironment = normalizeCredentialEnvironment(input.environment, {
    fallback: input.fallbackEnvironment ?? 'local',
  });
  if (!resolvedEnvironment) {
    const gate = {
      contractVersion: 1,
      executor,
      environment: '',
      enforcementMode: mode,
      enforced: mode === 'enforce',
      allowed: mode !== 'enforce',
      decision: 'block',
      requiresConfirmation: false,
      confirmationProvided: false,
      checks: [],
      warnings: [],
      blockers: ['执行环境无法识别，请传入 local / test / staging / production'],
      checkedAt: now(),
      secretsReturned: false,
    };
    audit(root, {
      type: 'executor_execution_gate',
      executor,
      environment: clean(input.environment, 80),
      mode,
      decision: 'block',
      allowed: gate.allowed,
      detail: gate.blockers[0],
    });
    if (mode === 'enforce') {
      throw gateError(
        'CREDENTIAL_ENVIRONMENT_UNRESOLVED',
        '凭据执行门禁已阻断：执行环境无法识别',
        gate,
        mode,
      );
    }
    return gate;
  }

  const explicitConfirmation = input.confirmCredentialUse === true;
  const activeGrant =
    explicitConfirmation || mode !== 'enforce'
      ? null
      : (readCredentialRegistry(root).confirmations || []).find(
          (grant) =>
            grant.executor === executor &&
            grant.environment === resolvedEnvironment &&
            grant.policyRevision === policy.revision &&
            !grant.consumedAt &&
            Date.parse(grant.expiresAt) > Date.now(),
        );
  const confirmed = explicitConfirmation || Boolean(activeGrant);
  const preflight = preflightCredentialUse(root, {
    executor,
    environment: resolvedEnvironment,
    confirmHighRisk: confirmed,
    issueConfirmationGrant: false,
    audit: false,
  });
  const allowed = mode === 'warn' ? true : preflight.allowed;
  const gate = {
    ...preflight,
    enforcementMode: mode,
    enforced: mode === 'enforce',
    observedDecision: preflight.decision,
    decision: mode === 'warn' ? 'warn' : preflight.decision,
    allowed,
    confirmationSource: explicitConfirmation
      ? 'explicit-request'
      : activeGrant
        ? 'one-time-grant'
        : '',
  };
  audit(root, {
    type: 'executor_execution_gate',
    executor,
    environment: resolvedEnvironment,
    mode,
    decision: preflight.decision,
    allowed,
    confirmed,
    confirmationSource: gate.confirmationSource,
    detail:
      preflight.blockers[0] ||
      (preflight.decision === 'confirm' ? '需要显式确认凭据使用' : '') ||
      preflight.warnings[0] ||
      '凭据执行门禁通过',
  });
  if (allowed) {
    if (activeGrant && input.consumeConfirmationGrant !== false) {
      const latest = readCredentialRegistry(root);
      const grant = (latest.confirmations || []).find((item) => item.id === activeGrant.id);
      if (grant) {
        grant.consumedAt = now();
        saveCredentialRegistry(root, latest);
      }
    }
    return gate;
  }
  if (preflight.decision === 'confirm') {
    throw gateError(
      'CREDENTIAL_CONFIRMATION_REQUIRED',
      '凭据执行门禁需要显式确认；确认后请携带 confirmCredentialUse=true 重试',
      preflight,
      mode,
    );
  }
  throw gateError(
    'CREDENTIAL_EXECUTION_BLOCKED',
    `凭据执行门禁已阻断：${preflight.blockers[0] || 'Executor Policy 不允许本次执行'}`,
    preflight,
    mode,
  );
}

export function listCredentialAudit(root, options = {}) {
  return {
    events: readCredentialAudit(root, options),
    secretsReturned: false,
  };
}
