import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { openQueueStore } from './store.mjs';
import { createStoreQueueTransport } from './transports.mjs';
import { createQueueWorker } from './worker.mjs';

export const QUEUE_LOCAL_RUNTIME_VERSION = 1;

function safePart(value, fallback, max = 32) {
  const text = String(value || '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max);
  return text || fallback;
}

export function defaultLocalWorkerId(root) {
  const host = safePart(os.hostname(), 'host');
  const space = crypto
    .createHash('sha256')
    .update(path.resolve(String(root || '.')))
    .digest('hex')
    .slice(0, 8);
  return `local-${host}-${process.pid}-${space}`.slice(0, 120);
}

export function createLocalQueueRuntime(options = {}) {
  const root = String(options.root || '').trim();
  if (!root) throw new Error('本地队列 Worker 缺少数据空间');
  const handlers = options.handlers || {};
  const workerId = String(options.workerId || defaultLocalWorkerId(root)).trim();
  const maxConcurrency = Math.max(1, Math.min(64, Number(options.maxConcurrency) || 1));
  const capabilities = options.capabilities || {};

  let store = null;
  let worker = null;
  let startedAt = '';
  let lastError = '';
  let pendingStart = null;

  function status() {
    const workerStatus = worker?.status?.() || {
      workerId,
      started: false,
      running: false,
      maxConcurrency,
      inFlight: [],
    };
    return {
      version: QUEUE_LOCAL_RUNTIME_VERSION,
      root,
      workerId,
      capabilities,
      maxConcurrency,
      startedAt,
      lastError,
      ...workerStatus,
    };
  }

  function start() {
    if (worker?.status?.().started) return status();
    if (pendingStart) return pendingStart;
    pendingStart = (async () => {
      lastError = '';
      const nextStore = openQueueStore(root);
      const nextWorker = createQueueWorker({
        transport: createStoreQueueTransport(nextStore),
        workerId,
        capabilities,
        maxConcurrency,
        pollIntervalMs: options.pollIntervalMs,
        leaseMs: options.leaseMs,
        workerTimeoutMs: options.workerTimeoutMs,
        heartbeatIntervalMs: options.heartbeatIntervalMs,
        onError: (error, task) => {
          lastError = String(error?.message || error || '本地 Worker 执行失败').slice(0, 1000);
          options.onError?.(error, task);
        },
        handlers,
      });
      store = nextStore;
      worker = nextWorker;
      try {
        await nextWorker.start();
        startedAt = new Date().toISOString();
        return status();
      } catch (error) {
        lastError = String(error?.message || error || '本地 Worker 启动失败').slice(0, 1000);
        await nextWorker.stop().catch(() => {});
        try {
          nextStore.close();
        } catch {
          // Store 可能已关闭。
        }
        store = null;
        worker = null;
        throw error;
      }
    })().finally(() => {
      pendingStart = null;
    });
    return pendingStart;
  }

  async function stop(stopOptions = {}) {
    if (pendingStart) await pendingStart.catch(() => {});
    if (!worker) return status();
    const current = worker;
    try {
      await current.stop({
        abortInFlight: stopOptions.abortInFlight === true,
      });
    } finally {
      try {
        store?.close();
      } catch {
        // Store 可能由另一条关闭路径释放。
      }
      store = null;
      worker = null;
    }
    return status();
  }

  return { start, stop, status };
}
