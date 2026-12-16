import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';

import { redactOracleUrl, redactOracleValue } from '../../builtin/oracle/redaction.mjs';
import { classifyRunFailure } from '../../builtin/trace/diagnostics.mjs';
import {
  AGENT_PROMPT_VERSION,
  AGENT_RUNTIME_VERSION,
  createRunManifest,
} from '../../builtin/trace/run-manifest.mjs';
import { PORTABLE_RUN_BUNDLE_VERSION } from '../../builtin/jobs/evidence-resources.mjs';
import { buildRunSteps } from '../../builtin/trace/steps.mjs';

export const CASE_RUN_BUNDLE_VERSION = PORTABLE_RUN_BUNDLE_VERSION;
const PACKAGE = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function safeId(value) {
  const id = String(value || '').trim();
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) throw new Error('Bundle 路径 ID 不合法');
  return id;
}

export function caseExecutionRoot(root) {
  return path.join(root, '.lantern', 'local', 'case-execution');
}

export function bundleRoot(root, runId) {
  return path.join(caseExecutionRoot(root), 'bundles', safeId(runId));
}

export function bundleDirectory(root, runId, bundleId) {
  return path.join(bundleRoot(root, runId), safeId(bundleId));
}

function shotsDirectory(root, runId) {
  return path.join(caseExecutionRoot(root), 'shots', safeId(runId));
}

function sanitizeRun(run) {
  const copy = structuredClone(run);
  if (copy.target?.authPath) copy.target.authPath = '[redacted]';
  if (copy.manifest?.model?.apiKey) delete copy.manifest.model.apiKey;
  return sanitizeValue(copy);
}

function sanitizeValue(value, key = '') {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string' && /^(?:url|uri)$/i.test(key) && value.includes('?')) {
    const absolute = /^https?:\/\//i.test(value);
    try {
      const fake = absolute ? new URL(value) : new URL(value, 'http://lantern.local');
      const redacted = new URL(redactOracleUrl(fake.href));
      return absolute ? redacted.href : `${redacted.pathname}${redacted.search}`;
    } catch {
      return redactOracleValue(value, key);
    }
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([itemKey, item]) => [itemKey, sanitizeValue(item, itemKey)]),
    );
  }
  return redactOracleValue(value, key);
}

function summarizeUsage(events) {
  const modelEvents = events.filter((event) => event.type === 'model');
  const latestModel = modelEvents[modelEvents.length - 1] || {};
  const toolEvents = events.filter(
    (event) => event.type === 'tool' && ['done', 'error'].includes(event.status),
  );
  const byTool = {};
  for (const event of toolEvents) {
    const name = String(event.title || 'unknown');
    const item = byTool[name] || {
      name,
      calls: 0,
      errors: 0,
      totalDurationMs: 0,
      maxDurationMs: 0,
    };
    item.calls += 1;
    if (event.status === 'error') item.errors += 1;
    const duration = Math.max(0, Number(event.durationMs) || 0);
    item.totalDurationMs += duration;
    item.maxDurationMs = Math.max(item.maxDurationMs, duration);
    byTool[name] = item;
  }
  return {
    rounds: modelEvents.length,
    inputTokens: Number(latestModel.inputTokens) || 0,
    outputTokens: Number(latestModel.outputTokens) || 0,
    estimatedCost: Number(latestModel.estimatedCost) || 0,
    totalModelLatencyMs: modelEvents.reduce(
      (sum, event) => sum + Math.max(0, Number(event.latencyMs) || 0),
      0,
    ),
    toolCalls: toolEvents.length,
    retries: toolEvents.filter((event) => event.retry === true).length,
    totalToolDurationMs: toolEvents.reduce(
      (sum, event) => sum + Math.max(0, Number(event.durationMs) || 0),
      0,
    ),
    byTool: Object.values(byTool),
  };
}

function fallbackManifest(run) {
  return createRunManifest({
    runId: run.id,
    kind: run.kind === 'goal' ? 'goal' : 'case',
    packageName: PACKAGE.name,
    packageVersion: PACKAGE.version,
    runtimeVersion: AGENT_RUNTIME_VERSION,
    promptVersion: AGENT_PROMPT_VERSION,
    skillText: '',
    model: { model: 'unknown' },
    environment: run.environment || {},
    target: run.target || {},
    inputs: {
      casePath: run.casePath || '',
      caseFileHash: run.fileHash || '',
      networkRules: run.networkRules || [],
      fixtureIds: run.fixtureIds || [],
    },
  });
}

function resourceFile(root, runId, event) {
  const url = String(event.url || event.uri || '');
  if (!url) return null;
  if (event.type === 'screenshot') {
    const name = path.basename(decodeURIComponent(url.split('?')[0]));
    if (!/^[\w.-]+\.png$/i.test(name)) return null;
    return path.join(shotsDirectory(root, runId), name);
  }
  if (event.type === 'trace') {
    const prefix = `/__tb_case_run/runs/${encodeURIComponent(runId)}/`;
    if (!url.startsWith(prefix)) return null;
    const relative = decodeURIComponent(url.slice(prefix.length));
    const candidate = path.resolve(caseExecutionRoot(root), relative);
    const rootPath = path.resolve(caseExecutionRoot(root)) + path.sep;
    return candidate.startsWith(rootPath) ? candidate : null;
  }
  return null;
}

function collectResources(root, run, options, zip) {
  const resources = [];
  const runJson = Buffer.from(JSON.stringify(sanitizeRun(run), null, 2));
  zip.file('resources/run.json', runJson);
  resources.push({
    id: 'run-record',
    kind: 'run-record',
    path: 'resources/run.json',
    mediaType: 'application/json',
    bytes: runJson.length,
    sha256: sha256(runJson),
    included: true,
    redacted: true,
  });

  const observationIds = [
    ...new Set(
      (run.events || []).map((event) => String(event.observationId || '')).filter(Boolean),
    ),
  ].slice(0, 500);
  for (const observationId of observationIds) {
    if (!/^obs_[A-Za-z0-9_-]{1,96}$/.test(observationId)) continue;
    const file = path.join(
      caseExecutionRoot(root),
      'sessions',
      safeId(run.id),
      'observations',
      `${observationId}.json`,
    );
    if (!fs.existsSync(file)) {
      resources.push({
        id: `observation-${observationId}`,
        kind: 'observation',
        mediaType: 'application/json',
        included: false,
        redacted: true,
        reason: 'file_missing',
      });
      continue;
    }
    let observation;
    try {
      observation = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      resources.push({
        id: `observation-${observationId}`,
        kind: 'observation',
        mediaType: 'application/json',
        included: false,
        redacted: true,
        reason: 'file_invalid',
      });
      continue;
    }
    const buffer = Buffer.from(JSON.stringify(sanitizeValue(observation), null, 2));
    const relative = `resources/observations/${observationId}.json`;
    zip.file(relative, buffer);
    resources.push({
      id: `observation-${observationId}`,
      kind: 'observation',
      path: relative,
      mediaType: 'application/json',
      bytes: buffer.length,
      sha256: sha256(buffer),
      included: true,
      redacted: true,
    });
  }

  for (const event of run.events || []) {
    if (!['screenshot', 'trace'].includes(event.type)) continue;
    const resource = {
      id: `${event.type}-${Number(event.seq) || 0}`,
      kind: event.type,
      title: String(event.title || '').slice(0, 200),
      eventSeq: Number(event.seq) || 0,
      mediaType: event.type === 'screenshot' ? 'image/png' : 'application/zip',
      included: false,
      redacted: false,
    };
    if (event.type === 'screenshot' && options.includeScreenshots !== true) {
      resource.reason = 'visual_redaction_policy';
      resources.push(resource);
      continue;
    }
    const file = resourceFile(root, run.id, event);
    if (!file || !fs.existsSync(file)) {
      resource.reason = 'file_missing';
      resources.push(resource);
      continue;
    }
    const buffer = fs.readFileSync(file);
    const relative = `resources/${event.type}/${String(Number(event.seq) || 0).padStart(4, '0')}-${path.basename(file)}`;
    zip.file(relative, buffer);
    resources.push({
      ...resource,
      path: relative,
      bytes: buffer.length,
      sha256: sha256(buffer),
      included: true,
    });
  }
  return resources;
}

export async function buildCaseRunBundle(root, run, options = {}) {
  const runId = safeId(run.id);
  const generatedAt = new Date();
  const bundleId = `bun_${generatedAt.getTime().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
  const events = sanitizeValue(Array.isArray(run.events) ? run.events : []);
  const steps = buildRunSteps(events);
  const manifest = run.manifest || fallbackManifest(run);
  const diagnostics = {
    version: 1,
    failure: classifyRunFailure(run),
    usage: summarizeUsage(events),
    redaction: {
      policy: 'default-v1',
      credentialsExcluded: true,
      loginStateExcluded: true,
      screenshotsIncluded: options.includeScreenshots === true,
      screenshotsPolicy:
        options.includeScreenshots === true ? 'explicit_include' : 'excluded_by_default',
    },
  };
  const zip = new JSZip();
  const resources = collectResources(root, run, options, zip);
  const bundle = {
    bundleVersion: CASE_RUN_BUNDLE_VERSION,
    id: bundleId,
    runId,
    generatedAt: generatedAt.toISOString(),
    runStatus: String(run.status || ''),
    resultStatus: String(run.result?.status || ''),
    manifest,
    resources,
    diagnostics,
    timeline: events,
    steps,
    downloadUrl: `/__tb_case_run/runs/${encodeURIComponent(runId)}/bundles/${encodeURIComponent(bundleId)}/download`,
  };
  bundle.checksum = {
    algorithm: 'sha256',
    bundleSha256: sha256(Buffer.from(JSON.stringify(bundle))),
  };
  const bundleJson = Buffer.from(`${JSON.stringify(bundle, null, 2)}\n`);
  const manifestJson = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const indexJson = Buffer.from(`${JSON.stringify(resources, null, 2)}\n`);
  const timelineJson = Buffer.from(`${JSON.stringify(events, null, 2)}\n`);
  const stepsJson = Buffer.from(`${JSON.stringify(steps, null, 2)}\n`);
  zip.file('bundle.json', bundleJson);
  zip.file('manifest.json', manifestJson);
  zip.file('index.json', indexJson);
  zip.file('timeline.json', timelineJson);
  zip.file('steps.json', stepsJson);
  const zipBuffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  const directory = bundleDirectory(root, runId, bundleId);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(directory, 'bundle.json'), bundleJson, { mode: 0o600 });
  fs.writeFileSync(path.join(directory, 'manifest.json'), manifestJson, { mode: 0o600 });
  fs.writeFileSync(path.join(directory, 'index.json'), indexJson, { mode: 0o600 });
  fs.writeFileSync(path.join(directory, 'timeline.json'), timelineJson, { mode: 0o600 });
  fs.writeFileSync(path.join(directory, 'steps.json'), stepsJson, { mode: 0o600 });
  const zipPath = path.join(directory, 'bundle.zip');
  fs.writeFileSync(zipPath, zipBuffer, { mode: 0o600 });
  return {
    bundleId,
    runId,
    directory,
    zipPath,
    zipBytes: zipBuffer.length,
    zipSha256: sha256(zipBuffer),
    downloadUrl: bundle.downloadUrl,
    bundle,
  };
}

export function listCaseRunBundles(root, runId) {
  const directory = bundleRoot(root, runId);
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => /^bun_[A-Za-z0-9_-]+$/.test(name))
    .map((name) => {
      try {
        const bundle = JSON.parse(
          fs.readFileSync(path.join(directory, name, 'bundle.json'), 'utf8'),
        );
        return {
          bundleId: bundle.id,
          runId: bundle.runId,
          generatedAt: bundle.generatedAt,
          runStatus: bundle.runStatus,
          resultStatus: bundle.resultStatus,
          resourceCount: bundle.resources?.length || 0,
          stepCount: bundle.steps?.length || 0,
          usage: bundle.diagnostics?.usage || null,
          failure: bundle.diagnostics?.failure || null,
          downloadUrl: bundle.downloadUrl,
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((left, right) => String(right.generatedAt).localeCompare(String(left.generatedAt)))
    .slice(0, 100);
}

export function listAllCaseRunBundles(root, options = {}) {
  const base = path.join(caseExecutionRoot(root), 'bundles');
  if (!fs.existsSync(base)) return [];
  const bundles = [];
  for (const runEntry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!runEntry.isDirectory()) continue;
    const runDir = path.join(base, runEntry.name);
    for (const bundleEntry of fs.readdirSync(runDir, { withFileTypes: true })) {
      if (!bundleEntry.isDirectory()) continue;
      const file = path.join(runDir, bundleEntry.name, 'bundle.json');
      try {
        const bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (bundle?.bundleVersion === CASE_RUN_BUNDLE_VERSION) bundles.push(bundle);
      } catch {
        // 损坏或未完成的单个 Bundle 不阻塞趋势查询。
      }
    }
  }
  const limit = Math.max(1, Math.min(2000, Number(options.limit) || 500));
  return bundles
    .sort((left, right) => String(right.generatedAt).localeCompare(String(left.generatedAt)))
    .slice(0, limit);
}

export function readCaseRunBundle(root, runId, bundleId) {
  const file = path.join(bundleDirectory(root, runId, bundleId), 'bundle.json');
  if (!fs.existsSync(file)) {
    throw Object.assign(new Error('Run Bundle 不存在'), { statusCode: 404 });
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function listCaseRunBundleResources(root, runId, bundleId, options = {}) {
  const bundle = readCaseRunBundle(root, runId, bundleId);
  const kind = String(options.kind || '');
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const limit = Math.max(1, Math.min(200, Math.floor(Number(options.limit) || 50)));
  const all = (Array.isArray(bundle.resources) ? bundle.resources : []).filter(
    (resource) => !kind || resource.kind === kind,
  );
  const items = all.slice(offset, offset + limit);
  const nextOffset = offset + items.length < all.length ? offset + items.length : null;
  return {
    bundleId,
    runId,
    kind: kind || null,
    total: all.length,
    offset,
    limit,
    nextOffset,
    resources: items,
  };
}

export async function readCaseRunBundleResource(root, runId, bundleId, resourceId, options = {}) {
  const bundle = readCaseRunBundle(root, runId, bundleId);
  const resource = (bundle.resources || []).find((item) => item.id === resourceId);
  if (!resource) {
    throw Object.assign(new Error('Bundle 资源不存在'), { statusCode: 404 });
  }
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const maxBytes = Math.max(256, Math.min(262_144, Math.floor(Number(options.maxBytes) || 32_768)));
  if (!resource.included || !resource.path) {
    return {
      resource,
      binary: false,
      offset,
      nextOffset: null,
      truncated: false,
      content: '',
      note: resource.reason ? `资源未纳入 Bundle：${resource.reason}` : '资源未纳入 Bundle',
    };
  }
  if (resource.kind === 'screenshot' || resource.kind === 'trace') {
    return {
      resource,
      binary: true,
      offset: 0,
      nextOffset: null,
      truncated: false,
      content: '',
      note: '二进制资源请在 bundle.zip 中按 path 读取',
    };
  }
  const zipPath = caseRunBundleZip(root, runId, bundleId);
  const zip = await JSZip.loadAsync(fs.readFileSync(zipPath));
  const file = zip.file(resource.path);
  if (!file) {
    throw Object.assign(new Error('ZIP 中缺少索引声明的资源'), { statusCode: 404 });
  }
  const buffer = await file.async('nodebuffer');
  const chunk = buffer.subarray(offset, offset + maxBytes);
  const nextOffset = offset + chunk.length < buffer.length ? offset + chunk.length : null;
  return {
    resource,
    binary: false,
    offset,
    nextOffset,
    truncated: nextOffset !== null,
    bytes: buffer.length,
    content: chunk.toString('utf8'),
  };
}

export function caseRunBundleZip(root, runId, bundleId) {
  const file = path.join(bundleDirectory(root, runId, bundleId), 'bundle.zip');
  if (!fs.existsSync(file)) {
    throw Object.assign(new Error('Run Bundle 压缩包不存在'), { statusCode: 404 });
  }
  return file;
}
