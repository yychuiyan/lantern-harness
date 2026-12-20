import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { spaceLocalFile } from '../session/space-layout.mjs';
import {
  CREDENTIAL_GOVERNANCE_CONTRACT_VERSION,
  CREDENTIAL_GOVERNANCE_LIMITS,
} from './contracts.mjs';

function registryFile(root) {
  return spaceLocalFile(root, 'credential-governance', 'registry.json');
}

function auditFile(root) {
  return spaceLocalFile(root, 'credential-governance', 'audit-events.json');
}

function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(temp, file);
}

function emptyRegistry() {
  return {
    version: CREDENTIAL_GOVERNANCE_CONTRACT_VERSION,
    credentials: [],
    policies: [],
    confirmations: [],
    updatedAt: '',
  };
}

export function readCredentialRegistry(root) {
  try {
    const value = JSON.parse(fs.readFileSync(registryFile(root), 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return emptyRegistry();
    return {
      version: CREDENTIAL_GOVERNANCE_CONTRACT_VERSION,
      credentials: Array.isArray(value.credentials) ? value.credentials : [],
      policies: Array.isArray(value.policies) ? value.policies : [],
      confirmations: Array.isArray(value.confirmations) ? value.confirmations : [],
      updatedAt: String(value.updatedAt || ''),
    };
  } catch {
    return emptyRegistry();
  }
}

export function saveCredentialRegistry(root, registry) {
  registry.updatedAt = new Date().toISOString();
  writeAtomic(registryFile(root), {
    version: CREDENTIAL_GOVERNANCE_CONTRACT_VERSION,
    credentials: registry.credentials || [],
    policies: registry.policies || [],
    confirmations: registry.confirmations || [],
    updatedAt: registry.updatedAt,
  });
  return registry;
}

export function appendCredentialAudit(root, event) {
  const current = readCredentialAudit(root, {
    limit: CREDENTIAL_GOVERNANCE_LIMITS.maxAuditEvents,
  });
  const next = [
    ...current,
    {
      id: crypto.randomUUID(),
      at: new Date().toISOString(),
      ...event,
    },
  ].slice(-CREDENTIAL_GOVERNANCE_LIMITS.maxAuditEvents);
  writeAtomic(auditFile(root), {
    version: CREDENTIAL_GOVERNANCE_CONTRACT_VERSION,
    events: next,
  });
  return next.at(-1);
}

export function readCredentialAudit(root, options = {}) {
  const limit = Math.max(
    1,
    Math.min(
      CREDENTIAL_GOVERNANCE_LIMITS.maxAuditEvents,
      Number(options.limit) || CREDENTIAL_GOVERNANCE_LIMITS.maxAuditEvents,
    ),
  );
  try {
    const value = JSON.parse(fs.readFileSync(auditFile(root), 'utf8'));
    const events = Array.isArray(value?.events) ? value.events : [];
    return events.slice(-limit);
  } catch {
    return [];
  }
}
