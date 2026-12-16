import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { spaceLocalFile } from '../session/space-layout.mjs';
import { createProviderDescriptor, publicProviderDescriptor } from './contracts.mjs';
import { validateOracleProviderConnection } from './service.mjs';

export const ORACLE_PROVIDER_CONFIG_VERSION = 1;

function configPath(root) {
  return spaceLocalFile(root, 'oracle', 'providers.json');
}

function revisionFor(providers) {
  return crypto.createHash('sha256').update(JSON.stringify(providers)).digest('hex');
}

function normalizeProviders(list) {
  if (!Array.isArray(list)) throw new Error('providers 必须是数组');
  if (list.length > 50) throw new Error('Provider 数量超过上限');
  const providers = list.map((item) => {
    const provider = createProviderDescriptor(item);
    validateOracleProviderConnection(provider);
    return provider;
  });
  const ids = new Set();
  for (const provider of providers) {
    if (ids.has(provider.id)) throw new Error(`Provider ID 重复：${provider.id}`);
    ids.add(provider.id);
  }
  return providers;
}

export function previewOracleProviderConfig(input = {}) {
  const providers = normalizeProviders(input.providers || []);
  return {
    version: ORACLE_PROVIDER_CONFIG_VERSION,
    revision: revisionFor(providers),
    providers,
    publicProviders: providers.map(publicProviderDescriptor),
  };
}

export function readOracleProviderConfig(root) {
  const file = configPath(path.resolve(root));
  if (!fs.existsSync(file)) {
    const preview = previewOracleProviderConfig({ providers: [] });
    return {
      version: preview.version,
      revision: preview.revision,
      providers: preview.providers,
      publicProviders: preview.publicProviders,
    };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error('Oracle Provider 配置不是合法 JSON');
  }
  if (!raw || raw.version !== ORACLE_PROVIDER_CONFIG_VERSION) {
    throw new Error('Oracle Provider 配置版本不合法');
  }
  const preview = previewOracleProviderConfig({ providers: raw.providers || [] });
  return {
    version: preview.version,
    revision: preview.revision,
    providers: preview.providers,
    publicProviders: preview.publicProviders,
  };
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

export function writeOracleProviderConfig(root, input = {}) {
  const current = readOracleProviderConfig(root);
  const expectedRevision = String(input.expectedRevision || '');
  if (!expectedRevision) {
    throw Object.assign(new Error('修改 Oracle Provider 配置必须提供 expectedRevision'), {
      statusCode: 428,
    });
  }
  if (expectedRevision !== current.revision) {
    throw Object.assign(new Error('Oracle Provider 配置已被更新，请重新读取后再修改'), {
      statusCode: 409,
    });
  }
  const next = previewOracleProviderConfig({ providers: input.providers || [] });
  writeAtomic(configPath(path.resolve(root)), {
    version: ORACLE_PROVIDER_CONFIG_VERSION,
    providers: next.providers,
  });
  return {
    version: next.version,
    revision: next.revision,
    providers: next.publicProviders,
  };
}
