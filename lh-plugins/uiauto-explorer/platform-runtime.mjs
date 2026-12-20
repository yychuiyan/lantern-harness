import crypto from 'node:crypto';

import { createAppiumAdapter, emitAppiumScript } from './appium-adapter.mjs';
import { emitMiniProgramScript, openMiniProgramAdapter } from './miniprogram-adapter.mjs';

const SESSIONS = new Map();
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 16;

function fail(message, code = 'PLATFORM_SESSION_INVALID', statusCode = 400) {
  throw Object.assign(new Error(message), { code, statusCode });
}

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function publicSession(session) {
  return {
    id: session.id,
    platform: session.adapter.platform,
    implementation: session.adapter.implementation,
    available: session.adapter.available,
    allowedActions: session.adapter.allowedActions,
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    expiresAt: new Date(Date.parse(session.lastUsedAt) + SESSION_TTL_MS).toISOString(),
    secretsReturned: false,
  };
}

function getEntry(id) {
  const session = SESSIONS.get(clean(id, 120));
  if (!session) fail('平台运行时会话不存在或已经关闭', 'PLATFORM_SESSION_NOT_FOUND', 404);
  if (Date.now() - Date.parse(session.lastUsedAt) > SESSION_TTL_MS) {
    SESSIONS.delete(session.id);
    void session.adapter.close?.().catch(() => {});
    fail('平台运行时会话已过期并关闭', 'PLATFORM_SESSION_EXPIRED', 410);
  }
  session.lastUsedAt = new Date().toISOString();
  return session;
}

export async function openPlatformSession(input = {}) {
  if (SESSIONS.size >= MAX_SESSIONS) {
    fail('同时打开的平台运行时会话已达上限 16 个', 'PLATFORM_SESSION_LIMIT', 409);
  }
  const implementation = clean(input.implementation, 80);
  let adapter;
  if (implementation === 'appium') {
    adapter = await createAppiumAdapter({
      serverUrl: input.serverUrl,
      capabilities: input.capabilities,
      allowedActions: input.allowedActions,
      fetchImpl: input.fetchImpl,
      timeoutMs: input.timeoutMs,
    });
  } else if (implementation === 'miniprogram-automator') {
    adapter = await openMiniProgramAdapter({
      wsEndpoint: input.wsEndpoint,
      projectPath: input.projectPath,
      cliPath: input.cliPath,
      port: input.port,
      trustProject: input.trustProject,
      allowedActions: input.allowedActions,
      miniProgram: input.miniProgram,
      connection: input.connection,
      automator: input.automator,
      importImpl: input.importImpl,
    });
  } else {
    fail(
      '受控平台会话只支持 appium 或 miniprogram-automator',
      'PLATFORM_IMPLEMENTATION_UNSUPPORTED',
    );
  }
  const now = new Date().toISOString();
  const session = {
    id: `ps_${crypto.randomBytes(8).toString('hex')}`,
    adapter,
    createdAt: now,
    lastUsedAt: now,
  };
  SESSIONS.set(session.id, session);
  return { session: publicSession(session) };
}

export function getPlatformSession(id) {
  return { session: publicSession(getEntry(id)), secretsReturned: false };
}

export async function platformSessionSnapshot(id) {
  return getEntry(id).adapter.snapshot();
}

export async function platformSessionScreenshot(id) {
  return getEntry(id).adapter.screenshot();
}

export async function platformSessionAction(id, input = {}) {
  const result = await getEntry(id).adapter.action(input);
  return { ...result, secretsReturned: false };
}

export async function closePlatformSession(id) {
  const session = getEntry(id);
  SESSIONS.delete(session.id);
  const result = await session.adapter.close();
  return { sessionId: session.id, ...result, secretsReturned: false };
}

export async function closeAllPlatformSessions() {
  const entries = [...SESSIONS.values()];
  SESSIONS.clear();
  const results = await Promise.all(entries.map((entry) => entry.adapter.close()));
  return {
    closed: results.filter((item) => item.closed).length,
    failed: results.filter((item) => !item.closed).length,
  };
}

export function emitPlatformScript(input = {}) {
  const implementation = clean(input.implementation, 80);
  if (implementation === 'appium') {
    return emitAppiumScript(input.actions, input.language || 'javascript');
  }
  if (implementation === 'miniprogram-automator') {
    return emitMiniProgramScript(input.actions);
  }
  fail('脚本生成只支持 appium 或 miniprogram-automator', 'PLATFORM_IMPLEMENTATION_UNSUPPORTED');
}
