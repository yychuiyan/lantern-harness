import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getUserConfigDir } from '../../cli/user-config.mjs';

const REF_PREFIX_SECRET = 'secret:';
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

function secretsDir() {
  return path.join(getUserConfigDir(), 'model-secrets');
}

function safeSecretName(value) {
  const name = String(value || '').trim();
  if (!SAFE_NAME.test(name)) {
    throw Object.assign(new Error('模型凭据引用名称不合法'), {
      code: 'MODEL_SECRET_NAME_INVALID',
    });
  }
  return name;
}

function secretFile(name) {
  return path.join(secretsDir(), `${safeSecretName(name)}.secret`);
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // 某些文件系统不支持 POSIX 权限；内容仍不会进入模型配置与返回值。
  }
}

export function parseModelApiKeyRef(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  if (/^env:[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value)) {
    return { kind: 'env', name: value.slice(4) };
  }
  if (value.startsWith(REF_PREFIX_SECRET)) {
    return { kind: 'secret', name: safeSecretName(value.slice(REF_PREFIX_SECRET.length)) };
  }
  return null;
}

export function writeModelSecret(name, value) {
  const secret = String(value ?? '').trim();
  if (!secret) {
    throw Object.assign(new Error('模型 API Key 不能为空'), {
      code: 'MODEL_SECRET_VALUE_EMPTY',
    });
  }
  const id = safeSecretName(name);
  writeAtomic(secretFile(id), `${secret}\n`);
  return `${REF_PREFIX_SECRET}${id}`;
}

export function readModelSecret(reference, environment = process.env) {
  const parsed = parseModelApiKeyRef(reference);
  if (!parsed) return '';
  if (parsed.kind === 'env') return String(environment?.[parsed.name] ?? '').trim();
  try {
    return fs.readFileSync(secretFile(parsed.name), 'utf8').trim();
  } catch {
    return '';
  }
}

export function resolveProviderApiKey(provider, environment = process.env) {
  if (!provider || typeof provider !== 'object') return '';
  const fromRef = readModelSecret(provider.apiKeyRef, environment);
  if (fromRef) return fromRef;
  return typeof provider.apiKey === 'string' ? provider.apiKey.trim() : '';
}

export function providerCredentialConfigured(provider, environment = process.env) {
  return Boolean(resolveProviderApiKey(provider, environment));
}

/**
 * 将模型配置中传入的明文 apiKey 转存入本机受限秘密文件，并把配置改为引用。
 * 旧版已落盘的 apiKey 仍兼容读取，下一次保存时自动迁移。
 */
export function materializeModelSecrets(model) {
  const next = {
    activeId: typeof model?.activeId === 'string' ? model.activeId : '',
    reasoningEffort: model?.reasoningEffort || 'high',
    providers: Array.isArray(model?.providers) ? model.providers : [],
  };
  next.providers = next.providers.map((provider, index) => {
    if (!provider || typeof provider !== 'object') return provider;
    const { apiKey, credentialConfigured: _configured, ...rest } = provider;
    if (typeof apiKey === 'string' && apiKey.trim()) {
      const fallbackName = `provider-${index + 1}`;
      const refName = safeSecretName(provider.secretName || provider.id || fallbackName);
      rest.apiKeyRef = writeModelSecret(refName, apiKey);
    }
    delete rest.secretName;
    return rest;
  });
  delete next.secretsReturned;
  return next;
}

export function modelSecretManagerSummary() {
  return {
    referencesOnly: true,
    acceptedRefs: ['env:NAME', 'secret:name'],
    secretDirectory: '<user-config>/model-secrets',
    secretsReturned: false,
    automaticSecretRotation: false,
  };
}
