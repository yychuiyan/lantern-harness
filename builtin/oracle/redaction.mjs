const SENSITIVE_KEY =
  /(?:password|passwd|pwd|token|api[-_]?key|secret|authorization|cookie|credential|private[-_]?key|session[-_]?id)/i;
const SECRET_TEXT =
  /(?:\bBearer\s+[A-Za-z0-9._~+/=-]{8,}|\bBasic\s+[A-Za-z0-9+/=]{8,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|\bsk-[A-Za-z0-9_-]{12,}|\bgh[pousr]_[A-Za-z0-9]{16,})/g;

export function redactOracleText(value, knownSecrets = []) {
  let text = String(value ?? '').replace(SECRET_TEXT, '[REDACTED]');
  for (const secret of knownSecrets) {
    if (typeof secret === 'string' && secret.length >= 4)
      text = text.replaceAll(secret, '[REDACTED]');
  }
  return text;
}

export function redactOracleValue(value, keyHint = '') {
  if (keyHint && SENSITIVE_KEY.test(keyHint)) return '[REDACTED]';
  if (typeof value === 'string') return redactOracleText(value);
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value.map((item) => redactOracleValue(item));
  if (typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = redactOracleValue(item, key);
    }
    return result;
  }
  return String(value);
}

export function redactOracleUrl(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return redactOracleText(value);
  }
  url.username = '';
  url.password = '';
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (SENSITIVE_KEY.test(key)) url.searchParams.set(key, '[REDACTED]');
  }
  return url.toString();
}
