import { parse } from 'yaml';

import { API_HTTP_METHODS, API_RUNNER_LIMITS, normalizeApiScenario } from './contracts.mjs';

function fail(message, code = 'OPENAPI_IMPORT_INVALID') {
  throw Object.assign(new Error(message), { statusCode: 400, code });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function safeVariable(name, used) {
  let base = clean(name, 64).replace(/[^A-Za-z0-9_.-]/g, '_') || 'value';
  if (!/^[A-Za-z_]/.test(base)) base = `v_${base}`;
  let result = base;
  let index = 2;
  while (used.has(result)) result = `${base}_${index++}`;
  used.add(result);
  return result;
}

function deref(document, value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 20) return value;
  const reference = value.$ref;
  if (typeof reference !== 'string' || !reference.startsWith('#/')) return value;
  const parts = reference
    .slice(2)
    .split('/')
    .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
  let current = document;
  for (const part of parts) {
    if (!current || typeof current !== 'object' || !(part in current)) return value;
    current = current[part];
  }
  return deref(document, current, depth + 1);
}

export function parseOpenApiText(input) {
  if (input && typeof input === 'object' && !Array.isArray(input)) return input;
  const text = String(input ?? '').trim();
  if (!text) fail('OpenAPI 文档为空');
  try {
    if (text.startsWith('{') || text.startsWith('[')) return JSON.parse(text);
  } catch {
    // 继续按 YAML 解析，保留最终语法错误。
  }
  try {
    return parse(text);
  } catch (error) {
    fail(`OpenAPI 文档解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

function sampleValue(schema, document, depth = 0) {
  const resolved = deref(document, schema);
  if (!resolved || typeof resolved !== 'object' || depth > 10) return null;
  if (resolved.example !== undefined) return resolved.example;
  if (resolved.default !== undefined) return resolved.default;
  if (Array.isArray(resolved.enum) && resolved.enum.length) return resolved.enum[0];
  if (resolved.nullable === true && resolved.type === 'null') return null;
  const type = resolved.type || (resolved.properties ? 'object' : resolved.items ? 'array' : '');
  if (type === 'object') {
    return Object.fromEntries(
      Object.entries(resolved.properties || {}).map(([key, value]) => [
        key,
        sampleValue(value, document, depth + 1),
      ]),
    );
  }
  if (type === 'array') return [sampleValue(resolved.items, document, depth + 1)];
  if (type === 'integer' || type === 'number') return resolved.minimum ?? 0;
  if (type === 'boolean') return false;
  if (type === 'string') {
    if (/date-time/.test(resolved.format || '')) return '2026-01-01T00:00:00.000Z';
    if (/date/.test(resolved.format || '')) return '2026-01-01';
    return resolved.minLength ? 'x'.repeat(Math.min(Number(resolved.minLength), 64)) : 'string';
  }
  if (resolved.oneOf?.length) return sampleValue(resolved.oneOf[0], document, depth + 1);
  if (resolved.anyOf?.length) return sampleValue(resolved.anyOf[0], document, depth + 1);
  return {};
}

function serverBase(document, explicitBaseURL = '') {
  if (clean(explicitBaseURL)) return clean(explicitBaseURL, 2000).replace(/\/+$/, '');
  const server = Array.isArray(document.servers) ? document.servers[0] : null;
  if (server?.url) {
    let value = String(server.url);
    for (const [name, variable] of Object.entries(server.variables || {})) {
      value = value.replaceAll(`{${name}}`, String(variable?.default ?? ''));
    }
    return value.replace(/\/+$/, '');
  }
  if (document.swagger === '2.0' && document.host) {
    const schemes = Array.isArray(document.schemes) ? document.schemes : ['https'];
    return `${schemes[0]}://${document.host}${document.basePath || ''}`.replace(/\/+$/, '');
  }
  return '';
}

function successStatus(operation) {
  const keys = Object.keys(operation?.responses || {});
  const numeric = keys
    .map((key) => Number(key))
    .filter((code) => Number.isInteger(code) && code >= 200 && code < 300)
    .sort((left, right) => left - right);
  if (numeric.length) return numeric[0];
  const wildcard = keys.find((key) => /^2(?:\dX|XX)$/i.test(key));
  return wildcard ? 200 : 200;
}

function securityHeaders(document, operation) {
  const requirements = Array.isArray(operation.security)
    ? operation.security
    : Array.isArray(document.security)
      ? document.security
      : [];
  if (!requirements.length) return {};
  const chosen = requirements[0] || {};
  const schemes = document.components?.securitySchemes || document.securityDefinitions || {};
  const headers = {};
  for (const name of Object.keys(chosen)) {
    const scheme = deref(document, schemes[name]);
    if (!scheme || typeof scheme !== 'object') continue;
    if (scheme.type === 'http' && /^bearer$/i.test(scheme.scheme || '')) {
      headers.Authorization = 'Bearer {{env:API_TOKEN}}';
    } else if (scheme.type === 'apiKey' && scheme.in === 'header') {
      headers[scheme.name || 'X-API-Key'] = '{{env:API_KEY}}';
    }
  }
  return headers;
}

function operationRequestBody(document, operation, warnings, operationId) {
  const body =
    operation.requestBody ||
    (Array.isArray(operation.parameters)
      ? operation.parameters
          .map((item) => deref(document, item))
          .find((item) => item?.in === 'body')
      : null);
  const resolved = deref(document, body);
  if (!resolved) return {};
  if (resolved.schema) {
    return {
      bodyType: 'json',
      body: sampleValue(resolved.schema, document),
    };
  }
  const content = resolved.content && typeof resolved.content === 'object' ? resolved.content : {};
  const mediaType =
    ['application/json', 'application/x-www-form-urlencoded', 'multipart/form-data'].find(
      (type) => content[type],
    ) ||
    Object.keys(content)[0] ||
    '';
  if (!mediaType) return {};
  const media = content[mediaType] || {};
  if (!media.schema) {
    warnings.push(`${operationId} 的请求体 ${mediaType} 缺少 schema，已使用空对象`);
  }
  const sample = sampleValue(media.schema || { type: 'object' }, document);
  if (/multipart\/form-data/i.test(mediaType)) {
    const fields = {};
    for (const [name, value] of Object.entries(sample || {})) {
      const schema = media.schema?.properties?.[name];
      if (schema?.format === 'binary' || schema?.type === 'file') {
        fields[name] = {
          base64: '',
          filename: `${name}.bin`,
          contentType: 'application/octet-stream',
        };
        warnings.push(`${operationId} 的 multipart 文件字段 ${name} 需要显式填写 base64`);
      } else {
        fields[name] = { value };
      }
    }
    return { bodyType: 'multipart', body: fields };
  }
  if (/x-www-form-urlencoded/i.test(mediaType)) {
    return { bodyType: 'form', body: sample || {} };
  }
  if (/graphql/i.test(mediaType)) {
    return {
      bodyType: 'graphql',
      body: typeof sample === 'string' ? { query: sample } : { query: 'query { __typename }' },
    };
  }
  if (/json/i.test(mediaType)) return { bodyType: 'json', body: sample ?? {} };
  return {
    bodyType: 'text',
    body: typeof sample === 'string' ? sample : JSON.stringify(sample),
  };
}

export function importOpenApiScenario(input, options = {}) {
  const document = parseOpenApiText(input);
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    fail('OpenAPI 文档必须是对象');
  }
  if (!document.openapi && document.swagger !== '2.0') {
    fail('只支持 OpenAPI 3.x 或 Swagger 2.0 文档');
  }
  const paths = document.paths && typeof document.paths === 'object' ? document.paths : {};
  const resolvedBaseURL = serverBase(document, options.baseURL);
  const baseURL = resolvedBaseURL || 'http://127.0.0.1:3000';
  const warnings = [];
  if (!resolvedBaseURL) {
    warnings.push(
      '文档未提供 servers/host 且未指定 baseURL，已暂用 http://127.0.0.1:3000，请执行前修改',
    );
  }
  const requests = [];
  const usedVariables = new Set();
  const collectedVariables = {};
  let operations = 0;

  for (const [pathname, rawPath] of Object.entries(paths)) {
    const pathItem = deref(document, rawPath);
    if (!pathItem || typeof pathItem !== 'object') continue;
    const commonParameters = Array.isArray(pathItem.parameters)
      ? pathItem.parameters.map((item) => deref(document, item))
      : [];
    for (const method of API_HTTP_METHODS.map((item) => item.toLowerCase())) {
      const operation = pathItem[method];
      if (!operation || typeof operation !== 'object') continue;
      if (requests.length >= API_RUNNER_LIMITS.maxRequests) {
        warnings.push(`操作数超过 ${API_RUNNER_LIMITS.maxRequests}，后续操作未导入`);
        break;
      }
      operations += 1;
      const operationId = safeVariable(
        operation.operationId || `${method}-${pathname.replace(/[{}]/g, '').replaceAll('/', '-')}`,
        new Set(),
      );
      const parameters = [
        ...commonParameters,
        ...(Array.isArray(operation.parameters)
          ? operation.parameters.map((item) => deref(document, item))
          : []),
      ];
      let url = pathname;
      const query = {};
      const headers = securityHeaders(document, operation);
      for (const parameter of parameters) {
        if (!parameter || typeof parameter !== 'object' || !parameter.name) continue;
        const name = String(parameter.name);
        const variable = safeVariable(name, usedVariables);
        const sample =
          parameter.example ??
          parameter.examples?.default?.value ??
          sampleValue(parameter.schema || { type: 'string' }, document);
        collectedVariables[variable] = sample;
        if (parameter.in === 'path') {
          url = url.replaceAll(`{${name}}`, `{{${variable}}}`);
        } else if (parameter.in === 'query') {
          if (
            parameter.schema?.type === 'array' ||
            (parameter.schema?.type === 'string' && parameter.schema?.style === 'form')
          ) {
            query[variable] = [`{{${variable}}}`];
          } else {
            query[variable] = `{{${variable}}}`;
          }
        } else if (parameter.in === 'header' && parameter.name) {
          headers[name] = `{{${variable}}}`;
        } else if (parameter.in === 'cookie') {
          warnings.push(`${operationId} 的 Cookie 参数 ${name} 未自动导入`);
        }
      }
      const body = operationRequestBody(document, operation, warnings, operationId);
      const status = successStatus(operation);
      const assertions = [
        { type: 'status', operator: 'equals', expected: status, name: 'HTTP 状态码' },
      ];
      const content = operation.responses?.[String(status)]?.content;
      const jsonSchema = content?.['application/json']?.schema;
      if (jsonSchema) {
        assertions.push({ type: 'json', path: '$', operator: 'exists', name: '返回 JSON' });
      }
      if (operation.deprecated) warnings.push(`${operationId} 已标记 deprecated`);
      requests.push({
        id: operationId,
        name: clean(operation.summary || operation.description || operationId, 200),
        method: method.toUpperCase(),
        url,
        headers,
        query,
        ...body,
        assertions,
      });
    }
  }
  if (!requests.length) fail('OpenAPI 文档中没有可导入的 HTTP 操作');
  const scenario = normalizeApiScenario({
    name: clean(options.name || document.info?.title || 'OpenAPI 导入场景', 200),
    ...(baseURL ? { baseURL } : {}),
    ...(baseURL ? { allowedOrigins: [new URL(baseURL).origin] } : {}),
    variables: collectedVariables,
    requests,
    stopOnFailure: false,
  });
  return {
    contractVersion: 1,
    title: clean(document.info?.title || scenario.name, 200),
    version: clean(document.info?.version, 80),
    operationCount: operations,
    warnings: [...new Set(warnings)].slice(0, 100),
    scenario,
    secretsReturned: false,
  };
}
