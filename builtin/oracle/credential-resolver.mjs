import fs from 'node:fs';
import path from 'node:path';

import { readModelSecret } from '../model/secret-store.mjs';

export function readOracleSpaceEnv(root) {
  const result = {};
  const file = path.join(path.resolve(root), '.env');
  if (!fs.existsSync(file)) return result;
  try {
    for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const separator = line.indexOf('=');
      if (separator <= 0) continue;
      const key = line.slice(0, separator).trim();
      let value = line.slice(separator + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      result[key] = value;
    }
  } catch {
    // 读取失败保持空结果，由调用方返回不含秘密的不可用错误。
  }
  return result;
}

export function resolveOracleCredential(root, reference, env = process.env) {
  const ref = String(reference || '');
  if (ref.startsWith('env:')) {
    const name = ref.slice(4);
    const value = readOracleSpaceEnv(root)[name] || env[name];
    if (typeof value === 'string' && value) return value;
    throw new Error(`环境凭证 ${name} 没有可用值`);
  }
  if (ref.startsWith('secret:')) {
    const value = readModelSecret(ref, env);
    if (value) return value;
    throw new Error('本机秘密库中没有对应的 secret: 引用');
  }
  throw new Error('不支持的凭证引用');
}
