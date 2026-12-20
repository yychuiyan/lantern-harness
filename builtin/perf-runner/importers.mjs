import ts from 'typescript';

import { normalizePerfScenario } from './contracts.mjs';

function fail(message, code = 'PERF_IMPORT_INVALID') {
  throw Object.assign(new Error(message), { statusCode: 400, code });
}

function text(value, max = 4000) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function durationSeconds(value, fallback = 10) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const raw = text(value, 80).toLowerCase();
  if (!raw) return fallback;
  const match = raw.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/);
  if (!match) return fallback;
  const amount = Number(match[1]);
  if (match[2] === 'ms') return Math.max(0.001, amount / 1000);
  if (match[2] === 'h') return amount * 3600;
  if (match[2] === 'm') return amount * 60;
  return amount;
}

function escapeXmlPattern(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function decodeXml(value) {
  return text(value, 8000)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function safeHeaderValue(name, value) {
  const raw = text(value, 4000);
  if (!/(?:authorization|token|secret|password|api[-_]?key|cookie)/i.test(name)) {
    return { value: raw, changed: false };
  }
  const envMatch = raw.match(/\$\{\s*(?:__ENV|env)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}/);
  if (envMatch) return { value: `{{env:${envMatch[1]}}}`, changed: false };
  if (/^\{\{\s*env:[A-Za-z_][A-Za-z0-9_]*\s*\}\}$/.test(raw)) {
    return { value: raw, changed: false };
  }
  if (raw.toLowerCase().startsWith('bearer ')) {
    return { value: 'Bearer {{env:IMPORTED_TOKEN}}', changed: true };
  }
  return { value: '{{env:IMPORTED_TOKEN}}', changed: true };
}

function parseK6Thresholds(raw, warnings) {
  const thresholds = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return thresholds;
  const operator = (value) => {
    if (value === '<') return 'less_than';
    if (value === '<=') return 'less_than_or_equal';
    if (value === '>') return 'greater_than';
    if (value === '>=') return 'greater_than_or_equal';
    if (value === '==') return 'equals';
    if (value === '!=') return 'not_equals';
    return '';
  };
  for (const [metric, config] of Object.entries(raw)) {
    const values = Array.isArray(config)
      ? config
      : config && typeof config === 'object'
        ? Object.values(config).flat()
        : [];
    for (const expression of values) {
      if (typeof expression !== 'string') continue;
      const match = expression
        .trim()
        .match(/^(rate|p\(\d+(?:\.\d+)?\)|avg|min|max)\s*(<=|>=|==|!=|<|>)\s*(\d+(?:\.\d+)?)$/);
      if (!match) {
        warnings.push(`k6 阈值 ${metric}: ${expression} 无法静态映射，已跳过`);
        continue;
      }
      let type = '';
      if (metric === 'http_req_failed' && match[1] === 'rate') type = 'errorRate';
      else if (metric === 'http_reqs' && match[1] === 'rate') type = 'requestsPerSecond';
      else if (metric === 'http_req_duration') {
        if (match[1] === 'avg') type = 'meanLatencyMs';
        else if (match[1] === 'min') type = 'minLatencyMs';
        else if (match[1] === 'max') type = 'maxLatencyMs';
        else {
          const percentile = Number(match[1].slice(2, -1));
          if (percentile === 50) type = 'p50LatencyMs';
          else if (percentile === 90) type = 'p90LatencyMs';
          else if (percentile === 95) type = 'p95LatencyMs';
          else if (percentile === 99) type = 'p99LatencyMs';
        }
      }
      if (!type) {
        warnings.push(`k6 阈值 ${metric} ${expression} 没有对应的 Lantern 指标，已跳过`);
        continue;
      }
      thresholds.push({
        type,
        operator: operator(match[2]),
        value: Number(match[3]),
      });
    }
  }
  return thresholds;
}

function defaultThresholds(warnings, source) {
  warnings.push(`${source} 未提供可映射阈值，已添加 errorRate <= 0.01 与 completedRequests >= 1`);
  return [
    { type: 'errorRate', operator: 'less_than_or_equal', value: 0.01 },
    { type: 'completedRequests', operator: 'greater_than_or_equal', value: 1 },
  ];
}

function astString(node, constants, warnings) {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return String(node.text);
  if (ts.isIdentifier(node)) {
    if (constants.has(node.text)) return constants.get(node.text);
    warnings.push(`k6 动态标识符 ${node.text} 无法静态解析，保留为变量引用`);
    return `{{${node.text}}}`;
  }
  if (ts.isPropertyAccessExpression(node) && node.expression.getText().includes('__ENV')) {
    return `{{env:${node.name.text}}}`;
  }
  if (ts.isTemplateExpression(node)) {
    let value = node.head.text;
    for (const span of node.templateSpans) {
      if (
        ts.isPropertyAccessExpression(span.expression) &&
        span.expression.expression.getText().includes('__ENV')
      ) {
        value += `{{env:${span.expression.name.text}}}`;
      } else if (ts.isIdentifier(span.expression) && constants.has(span.expression.text)) {
        value += constants.get(span.expression.text);
      } else {
        const name = span.expression
          .getText()
          .replace(/[^A-Za-z0-9_]/g, '_')
          .slice(0, 60);
        value += `{{${name || 'importedVariable'}}}`;
        warnings.push(`k6 模板表达式 ${span.expression.getText()} 已保留为变量引用`);
      }
      value += span.literal.text;
    }
    return value;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = astString(node.left, constants, warnings);
    const right = astString(node.right, constants, warnings);
    if (left !== undefined && right !== undefined) return left + right;
  }
  return undefined;
}

function astLiteral(node, constants, warnings, depth = 0) {
  if (!node || depth > 12) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isIdentifier(node) && constants.has(node.text)) return constants.get(node.text);
  if (ts.isTemplateExpression(node)) return astString(node, constants, warnings);
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map((item) => astLiteral(item, constants, warnings, depth + 1));
  }
  if (ts.isObjectLiteralExpression(node)) {
    const result = {};
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const key =
        ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
          ? property.name.text
          : property.name.getText();
      result[key] = astLiteral(property.initializer, constants, warnings, depth + 1);
    }
    return result;
  }
  return undefined;
}

function objectProperty(node, name) {
  if (!node || !ts.isObjectLiteralExpression(node)) return undefined;
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const key =
      ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text : '';
    if (key === name) return property.initializer;
  }
  return undefined;
}

function importK6(source, options, warnings) {
  const file = ts.createSourceFile(
    'imported-k6.js',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const constants = new Map();
  let optionsNode;
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
      if (
        declaration.name.text === 'options' &&
        ts.isObjectLiteralExpression(declaration.initializer)
      ) {
        optionsNode = declaration.initializer;
      }
      const staticValue = astLiteral(declaration.initializer, constants, warnings);
      if (
        typeof staticValue === 'string' ||
        typeof staticValue === 'number' ||
        typeof staticValue === 'boolean'
      ) {
        constants.set(declaration.name.text, staticValue);
      }
    }
  }
  const calls = [];
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.expression.getText(file) === 'http'
    ) {
      calls.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (!calls.length) fail('k6 脚本中没有发现可静态导入的 http.* 请求', 'PERF_IMPORT_EMPTY');

  const requests = [];
  const origins = new Set();
  let firstOrigin = '';
  for (const call of calls) {
    const methodName = call.expression.name.text.toLowerCase();
    let method = methodName === 'del' ? 'DELETE' : methodName.toUpperCase();
    let urlNode;
    let configNode;
    if (methodName === 'request') {
      method = String(astLiteral(call.arguments[0], constants, warnings) || 'GET').toUpperCase();
      urlNode = call.arguments[1];
      configNode = call.arguments[2];
    } else {
      urlNode = call.arguments[0];
      configNode = call.arguments[1];
    }
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(method)) {
      warnings.push(`k6 请求方法 ${methodName} 不支持，已跳过`);
      continue;
    }
    const rawUrl = astString(urlNode, constants, warnings);
    if (!rawUrl) {
      warnings.push(`k6 ${method} 请求 URL 不是静态值，已跳过`);
      continue;
    }
    let url = rawUrl;
    try {
      const parsed = new URL(rawUrl);
      origins.add(parsed.origin);
      firstOrigin ||= parsed.origin;
      if (options.baseURL && parsed.origin === new URL(options.baseURL).origin) {
        url = `${parsed.pathname}${parsed.search}${parsed.hash}`;
      }
    } catch {
      if (!options.baseURL) {
        fail(`k6 相对请求 ${rawUrl} 需要显式提供 baseURL`, 'PERF_IMPORT_BASE_URL_REQUIRED');
      }
    }
    const request = {
      id: `k6-step-${requests.length + 1}`,
      name: `k6 ${method} ${rawUrl}`,
      method,
      url,
    };
    const headersNode = objectProperty(configNode, 'headers');
    if (headersNode && ts.isObjectLiteralExpression(headersNode)) {
      const headers = {};
      for (const property of headersNode.properties) {
        if (!ts.isPropertyAssignment(property)) continue;
        const name =
          ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
            ? property.name.text
            : '';
        if (!name) continue;
        const rawValue = astString(property.initializer, constants, warnings);
        if (rawValue === undefined) continue;
        const safe = safeHeaderValue(name, rawValue);
        headers[name] = safe.value;
        if (safe.changed)
          warnings.push(`k6 请求头 ${name} 的明文值已替换为 {{env:IMPORTED_TOKEN}}`);
      }
      if (Object.keys(headers).length) request.headers = headers;
    }
    const bodyNode = objectProperty(configNode, 'body');
    if (bodyNode) {
      const body = astLiteral(bodyNode, constants, warnings);
      if (body !== undefined) request.body = body;
      else warnings.push(`k6 ${method} 请求体包含动态表达式，未导入请求体`);
    }
    requests.push(request);
  }
  if (!requests.length) fail('k6 脚本中没有可导入的静态 HTTP 请求', 'PERF_IMPORT_EMPTY');

  const vus = Number(astLiteral(objectProperty(optionsNode, 'vus'), constants, warnings));
  const stagesNode = objectProperty(optionsNode, 'stages');
  const stages = Array.isArray(astLiteral(stagesNode, constants, warnings))
    ? astLiteral(stagesNode, constants, warnings)
    : [];
  const stageDuration = stages.reduce(
    (total, stage) => total + durationSeconds(stage?.duration, 0),
    0,
  );
  const stageVus = stages.reduce((max, stage) => Math.max(max, Number(stage?.target) || 0), 0);
  const concurrency = Math.max(1, Math.trunc(options.concurrency || vus || stageVus || 1));
  const duration = Math.max(
    1,
    Number(options.durationSeconds) ||
      durationSeconds(astString(objectProperty(optionsNode, 'duration'), constants, warnings), 0) ||
      stageDuration ||
      10,
  );
  const maxRequests = Math.max(
    1,
    Math.trunc(options.maxRequests || Math.min(100_000, concurrency * duration * 5)),
  );
  const thresholds = parseK6Thresholds(
    astLiteral(objectProperty(optionsNode, 'thresholds'), constants, warnings),
    warnings,
  );
  if (stages.length)
    warnings.push('k6 stages 已合并为最大目标并发和总持续时长，未保留分段升压曲线');
  return {
    name: options.name || text(source.match(/\/\*\*?[\s\S]*?\*\//)?.[0], 80) || 'k6 导入场景',
    baseURL: options.baseURL || firstOrigin,
    allowedOrigins: [...origins],
    requests,
    load: {
      concurrency,
      durationSeconds: duration,
      rampUpSeconds: Math.min(duration - 0.001, Number(options.rampUpSeconds) || 0),
      maxRequests,
    },
    thresholds: thresholds.length ? thresholds : defaultThresholds(warnings, 'k6'),
  };
}

function xmlProp(block, name) {
  const pattern = new RegExp(
    `<stringProp\\b[^>]*name=["']${escapeXmlPattern(name)}["'][^>]*>([\\s\\S]*?)</stringProp>`,
    'i',
  );
  return decodeXml(block.match(pattern)?.[1] || '');
}

function xmlAttr(attributes, name) {
  const match = attributes.match(new RegExp(`\\b${escapeXmlPattern(name)}=["']([^"']*)["']`, 'i'));
  return decodeXml(match?.[1] || '');
}

function collectJmeterHeaders(xml, warnings) {
  const headers = {};
  const manager = xml.match(/<HeaderManager\b[^>]*>([\s\S]*?)<\/HeaderManager>/i)?.[1] || '';
  const pattern = /<stringProp\b[^>]*name=["']Header\.name["'][^>]*>([\s\S]*?)<\/stringProp>/gi;
  let match;
  while ((match = pattern.exec(manager))) {
    const tail = manager.slice(match.index + match[0].length, pattern.lastIndex + 1800);
    const value = tail.match(
      /<stringProp\b[^>]*name=["']Header\.value["'][^>]*>([\s\S]*?)<\/stringProp>/i,
    )?.[1];
    const name = decodeXml(match[1]);
    if (!name || value === undefined) continue;
    const safe = safeHeaderValue(name, decodeXml(value));
    headers[name] = safe.value;
    if (safe.changed)
      warnings.push(`JMeter 请求头 ${name} 的明文值已替换为 {{env:IMPORTED_TOKEN}}`);
  }
  return headers;
}

function importJmeter(source, options, warnings) {
  const xml = source.trim();
  if (!/<jmeterTestPlan\b/i.test(xml)) fail('不是受支持的 JMeter JMX 文件');
  const samplers = [];
  const pattern = /<HTTPSamplerProxy\b([^>]*)>([\s\S]*?)<\/HTTPSamplerProxy>/gi;
  let match;
  while ((match = pattern.exec(xml))) {
    samplers.push({ attributes: match[1], body: match[2] });
  }
  if (!samplers.length) fail('JMeter 文件中没有 HTTP 采样器', 'PERF_IMPORT_EMPTY');
  const headers = collectJmeterHeaders(xml, warnings);
  const requests = [];
  const origins = new Set();
  let firstOrigin = '';
  for (let index = 0; index < samplers.length; index += 1) {
    const sampler = samplers[index];
    const method = (xmlProp(sampler.body, 'HTTPSampler.method') || 'GET').toUpperCase();
    let url = xmlProp(sampler.body, 'HTTPSampler.path') || '/';
    const domain = xmlProp(sampler.body, 'HTTPSampler.domain');
    const protocol = xmlProp(sampler.body, 'HTTPSampler.protocol') || 'http';
    const port = xmlProp(sampler.body, 'HTTPSampler.port');
    if (domain) {
      const host = `${domain}${port ? `:${port}` : ''}`;
      const absolute = new URL(url.startsWith('http') ? url : `${protocol}://${host}${url}`);
      origins.add(absolute.origin);
      firstOrigin ||= absolute.origin;
      if (options.baseURL && new URL(options.baseURL).origin === absolute.origin) {
        url = `${absolute.pathname}${absolute.search}`;
      } else {
        url = absolute.toString();
      }
    }
    if (!options.baseURL && !domain && !/^https?:/i.test(url)) {
      fail('JMeter 相对 HTTP 采样器需要显式提供 baseURL', 'PERF_IMPORT_BASE_URL_REQUIRED');
    }
    const request = {
      id: `jmeter-step-${index + 1}`,
      name: xmlAttr(sampler.attributes, 'testname') || `JMeter ${method} ${url}`,
      method,
      url,
    };
    if (Object.keys(headers).length) request.headers = { ...headers };
    const raw = xmlProp(sampler.body, 'HTTPSampler.postBodyRaw') === 'true';
    const argumentBlocks = [
      ...sampler.body.matchAll(/<elementProp\b([^>]*)>([\s\S]*?)<\/elementProp>/gi),
    ];
    if (argumentBlocks.length) {
      const args = {};
      for (const item of argumentBlocks) {
        const name = xmlProp(item[2], 'Argument.name');
        const value = xmlProp(item[2], 'Argument.value');
        if (!name && value && raw) {
          request.body = value;
          request.bodyType = 'text';
        } else if (name) {
          args[name] = value;
        }
      }
      if (Object.keys(args).length) {
        request.body = args;
        request.bodyType = raw ? 'text' : 'form';
      }
    }
    requests.push(request);
  }
  const threadGroup = xml.match(/<ThreadGroup\b[^>]*>([\s\S]*?)<\/ThreadGroup>/i)?.[1] || '';
  const concurrency = Math.max(
    1,
    Math.trunc(options.concurrency || Number(xmlProp(threadGroup, 'ThreadGroup.num_threads')) || 1),
  );
  const duration = Math.max(
    1,
    Number(options.durationSeconds) || Number(xmlProp(threadGroup, 'ThreadGroup.duration')) || 10,
  );
  const rampUp = Math.min(
    duration - 0.001,
    Number(options.rampUpSeconds) ||
      Number(xmlProp(threadGroup, 'ThreadGroup.ramp_time')) / 1000 ||
      0,
  );
  warnings.push(
    'JMeter 逻辑控制器、前置/后置处理器、断言和 CSV 参数化不会导入；请审阅后补充静态断言',
  );
  return {
    name:
      options.name ||
      xmlAttr(xml.match(/<TestPlan\b([^>]*)>/i)?.[1] || '', 'testname') ||
      'JMeter 导入场景',
    baseURL: options.baseURL || firstOrigin,
    allowedOrigins: [...origins],
    requests,
    load: {
      concurrency,
      durationSeconds: duration,
      rampUpSeconds: rampUp,
      maxRequests: Math.max(
        1,
        Math.trunc(options.maxRequests || Math.min(100_000, concurrency * duration * 5)),
      ),
    },
    thresholds: defaultThresholds(warnings, 'JMeter'),
  };
}

function balancedPythonArguments(source, openIndex) {
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex + 1, index);
    }
  }
  return '';
}

function pythonUrl(args) {
  const match = args.match(/^\s*(?:f)?(['"])(.*?)\1/s);
  if (!match) return '';
  let url = match[2];
  if (match[1] === '"' || match[1] === "'") {
    url = url.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_all, name) => `{{${name}}}`);
  }
  return url;
}

function importLocust(source, options, warnings) {
  const calls = [];
  const pattern = /self\.client\.(get|post|put|patch|delete|head|options)\s*\(/gi;
  let match;
  while ((match = pattern.exec(source))) {
    const args = balancedPythonArguments(source, pattern.lastIndex - 1);
    const url = pythonUrl(args);
    if (!url) {
      warnings.push(`Locust ${match[1].toUpperCase()} 请求 URL 是动态值，已跳过`);
      continue;
    }
    calls.push({ method: match[1].toUpperCase(), url, args });
  }
  if (!calls.length)
    fail('Locust 脚本中没有发现可静态导入的 self.client.* 请求', 'PERF_IMPORT_EMPTY');
  const host = source.match(/^\s*host\s*=\s*['"]([^'"]+)['"]/m)?.[1] || '';
  let baseURL = options.baseURL || host;
  if (baseURL && /\{|\$\{/.test(baseURL)) baseURL = '';
  const origins = new Set();
  const requests = calls.map((call, index) => {
    let url = call.url;
    try {
      const parsed = new URL(url);
      origins.add(parsed.origin);
      if (baseURL && parsed.origin === new URL(baseURL).origin) {
        url = `${parsed.pathname}${parsed.search}`;
      }
    } catch {
      if (!baseURL) {
        fail('Locust 相对请求需要显式提供 baseURL', 'PERF_IMPORT_BASE_URL_REQUIRED');
      }
    }
    if (/\b(json|data|files)\s*=/.test(call.args)) {
      warnings.push(`Locust 第 ${index + 1} 个请求包含动态请求体，未导入请求体`);
    }
    return {
      id: `locust-step-${index + 1}`,
      name: `Locust ${call.method} ${call.url}`,
      method: call.method,
      url,
    };
  });
  if (!baseURL) baseURL = [...origins][0] || '';
  const concurrency = Math.max(1, Math.trunc(options.concurrency || 1));
  const duration = Math.max(1, Number(options.durationSeconds) || 10);
  warnings.push('Locust 的权重、等待时间、动态任务编排和 Python 逻辑不会导入');
  return {
    name: options.name || 'Locust 导入场景',
    baseURL,
    allowedOrigins: [...origins],
    requests,
    load: {
      concurrency,
      durationSeconds: duration,
      rampUpSeconds: Math.min(duration - 0.001, Number(options.rampUpSeconds) || 0),
      maxRequests: Math.max(
        1,
        Math.trunc(options.maxRequests || Math.min(100_000, concurrency * duration * 5)),
      ),
    },
    thresholds: defaultThresholds(warnings, 'Locust'),
  };
}

export function detectPerfImportFormat(source, requested = '') {
  const kind = text(requested, 30).toLowerCase();
  if (['k6', 'jmeter', 'locust'].includes(kind)) return kind;
  const value = String(source || '');
  if (/<jmTestPlan|<ThreadGroup|<HTTPSamplerProxy/i.test(value)) return 'jmeter';
  if (/\b(HttpUser|self\.client)\b/.test(value)) return 'locust';
  if (/\bfrom\s+['"]k6\//.test(value) || /\bexport\s+const\s+options\b/.test(value)) return 'k6';
  fail('无法识别导入格式，请明确指定 k6、jmeter 或 locust');
}

export function importPerfProject(input = {}) {
  const source = String(input.source ?? input.text ?? '').trim();
  if (!source) fail('导入内容为空');
  if (source.length > 1_500_000) fail('导入内容超过 1.5MB 静态解析上限', 'PERF_IMPORT_TOO_LARGE');
  const format = detectPerfImportFormat(source, input.format || input.kind || '');
  const warnings = [];
  const options = {
    name: text(input.name, 200),
    baseURL: text(input.baseURL, 2000),
    concurrency: input.concurrency,
    durationSeconds: input.durationSeconds,
    rampUpSeconds: input.rampUpSeconds,
    maxRequests: input.maxRequests,
  };
  const imported =
    format === 'k6'
      ? importK6(source, options, warnings)
      : format === 'jmeter'
        ? importJmeter(source, options, warnings)
        : importLocust(source, options, warnings);
  const rawScenario = {
    name: options.name || imported.name,
    baseURL: imported.baseURL,
    allowedOrigins: imported.allowedOrigins,
    steps: imported.requests,
    load: imported.load,
    thresholds: imported.thresholds,
  };
  const scenario = normalizePerfScenario(rawScenario);
  return {
    format,
    scenario,
    warnings: [...new Set(warnings)],
    executed: false,
    sourceStored: false,
  };
}
