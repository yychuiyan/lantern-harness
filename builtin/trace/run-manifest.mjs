import crypto from 'node:crypto';

import { redactOracleUrl } from '../oracle/redaction.mjs';

export const RUN_MANIFEST_VERSION = 1;
export const AGENT_RUNTIME_VERSION = 1;
export const AGENT_PROMPT_VERSION = 1;

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function sha256Json(value) {
  return crypto.createHash('sha256').update(canonical(value)).digest('hex');
}

export function sha256Text(value) {
  return crypto
    .createHash('sha256')
    .update(String(value ?? ''), 'utf8')
    .digest('hex');
}

function origin(value) {
  try {
    const url = new URL(String(value || ''));
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : '';
  } catch {
    return '';
  }
}

export function createRunManifest(input = {}, now = new Date()) {
  const time = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(time.getTime())) throw new Error('运行清单时间不合法');
  const networkRules = Array.isArray(input.inputs?.networkRules) ? input.inputs.networkRules : [];
  const model = input.model && typeof input.model === 'object' ? input.model : {};
  const base = {
    version: RUN_MANIFEST_VERSION,
    generatedAt: time.toISOString(),
    run: {
      id: String(input.runId || '').slice(0, 120),
      kind: input.kind === 'goal' ? 'goal_run' : 'case_execution',
    },
    code: {
      package: String(input.packageName || 'lantern-harness').slice(0, 120),
      packageVersion: String(input.packageVersion || '').slice(0, 80),
      runtimeVersion: Number(input.runtimeVersion) || AGENT_RUNTIME_VERSION,
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
    },
    prompt: {
      version: Number(input.promptVersion) || AGENT_PROMPT_VERSION,
      skillHash: sha256Text(input.skillText || ''),
    },
    model: {
      model: String(model.model || '').slice(0, 160),
      reasoningEffort: String(model.reasoningEffort || '').slice(0, 60),
      baseUrlOrigin: origin(model.baseURL),
    },
    environment: {
      name: String(input.environment?.name || '').slice(0, 120),
      role: String(input.environment?.role || '').slice(0, 120),
      build: String(input.environment?.build || '').slice(0, 200),
      dataNote: String(input.environment?.dataNote || '').slice(0, 2000),
    },
    target: {
      url: input.target?.url ? redactOracleUrl(input.target.url) : '',
      allowedOrigins: [
        ...new Set(
          (Array.isArray(input.target?.allowedOrigins) ? input.target.allowedOrigins : [])
            .map(origin)
            .filter(Boolean),
        ),
      ],
    },
    inputs: {
      projectId: String(input.inputs?.projectId || '').slice(0, 120),
      casePath: String(input.inputs?.casePath || '').slice(0, 1000),
      caseFileHash: String(input.inputs?.caseFileHash || '').slice(0, 128),
      networkRulesHash: sha256Json(networkRules),
      networkRuleCount: networkRules.length,
      fixtureIds: Array.isArray(input.inputs?.fixtureIds)
        ? [...new Set(input.inputs.fixtureIds.map(String))].slice(0, 20)
        : [],
      replay: input.inputs?.replay
        ? {
            sourceRunId: String(input.inputs.replay.sourceRunId || '').slice(0, 120),
            sourceBundleId: String(input.inputs.replay.sourceBundleId || '').slice(0, 120),
            stepId: String(input.inputs.replay.stepId || '').slice(0, 120),
            targetTool: String(input.inputs.replay.targetTool || '').slice(0, 120),
            targetStatus: String(input.inputs.replay.targetStatus || '').slice(0, 60),
            reusedOldRefs: false,
          }
        : null,
    },
    redaction: {
      policy: 'default-v1',
      secrets: 'excluded',
      credentials: 'excluded',
      loginState: 'excluded',
    },
  };
  return {
    ...base,
    manifestHash: sha256Json(base),
  };
}
