import { QUEUE_API } from './contracts.mjs';

function cleanBase(value) {
  return String(value || '')
    .replace(/\/+$/, '')
    .trim();
}

function transportError(message, code, statusCode, details = undefined) {
  return Object.assign(new Error(message), { code, statusCode, details });
}

export function createStoreQueueTransport(store) {
  if (!store || typeof store.claimNext !== 'function') {
    throw new Error('队列 Store 不可用');
  }
  return {
    kind: 'store',
    async registerWorker(input) {
      return store.registerWorker(input);
    },
    async heartbeatWorker(workerId) {
      return store.heartbeatWorker(workerId);
    },
    async reclaimExpiredLeases() {
      return store.reclaimExpiredLeases();
    },
    async claimNext(workerId, options) {
      return store.claimNext(workerId, options);
    },
    async heartbeatLease(taskId, workerId, leaseId, options) {
      return store.heartbeatLease(taskId, workerId, leaseId, options);
    },
    async reportProgress(taskId, workerId, leaseId, input) {
      return store.reportProgress(taskId, workerId, leaseId, input);
    },
    async completeTask(taskId, workerId, leaseId, input) {
      return store.completeTask(taskId, workerId, leaseId, input);
    },
    async requestCancel(taskId, input) {
      return store.requestCancel(taskId, input);
    },
    async acknowledgeCancel(taskId, workerId, leaseId) {
      return store.acknowledgeCancel(taskId, workerId, leaseId);
    },
    async releaseLease(taskId, workerId, leaseId, options) {
      return store.releaseLease(taskId, workerId, leaseId, options);
    },
  };
}

export function createHttpQueueTransport(options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const base = `${cleanBase(options.apiBase)}${QUEUE_API}`;
  if (!cleanBase(options.apiBase)) throw new Error('HTTP 队列传输缺少 apiBase');

  async function request(route, requestOptions = {}) {
    const method = requestOptions.method || 'GET';
    const hasBody = requestOptions.body !== undefined;
    let response;
    try {
      response = await fetchImpl(`${base}${route}`, {
        method,
        headers: hasBody ? { 'content-type': 'application/json' } : undefined,
        body: hasBody ? JSON.stringify(requestOptions.body) : undefined,
        signal: AbortSignal.timeout(Number(options.timeoutMs) || 30_000),
      });
    } catch (error) {
      throw transportError(
        error instanceof Error ? error.message : '无法连接队列服务',
        'QUEUE_TRANSPORT_ERROR',
        0,
      );
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok || (data && typeof data === 'object' && data.ok === false)) {
      throw transportError(
        String(data?.error || `队列服务返回 HTTP ${response.status}`),
        String(data?.code || data?.error?.code || `HTTP_${response.status}`),
        response.status,
        data,
      );
    }
    return data || {};
  }

  return {
    kind: 'http',
    apiBase: cleanBase(options.apiBase),
    async registerWorker(input) {
      const data = await request('/workers/register', {
        method: 'POST',
        body: input,
      });
      return data.worker;
    },
    async heartbeatWorker(workerId) {
      const data = await request('/workers/heartbeat', {
        method: 'POST',
        body: { workerId },
      });
      return data.worker;
    },
    async reclaimExpiredLeases() {
      const data = await request('/recover', {
        method: 'POST',
        body: {},
      });
      return Number(data.reclaimed) || 0;
    },
    async claimNext(workerId, claimOptions = {}) {
      const data = await request('/claims', {
        method: 'POST',
        body: {
          workerId,
          leaseMs: claimOptions.leaseMs,
          workerTimeoutMs: claimOptions.workerTimeoutMs,
          ...(claimOptions.kinds ? { kinds: claimOptions.kinds } : {}),
        },
      });
      return data.task || null;
    },
    async heartbeatLease(taskId, workerId, leaseId, heartbeatOptions = {}) {
      return await request(`/tasks/${encodeURIComponent(taskId)}/heartbeat`, {
        method: 'POST',
        body: {
          workerId,
          leaseId,
          leaseMs: heartbeatOptions.leaseMs,
        },
      });
    },
    async reportProgress(taskId, workerId, leaseId, input = {}) {
      const data = await request(`/tasks/${encodeURIComponent(taskId)}/progress`, {
        method: 'POST',
        body: { workerId, leaseId, ...input },
      });
      return data.task;
    },
    async completeTask(taskId, workerId, leaseId, input = {}) {
      const data = await request(`/tasks/${encodeURIComponent(taskId)}/complete`, {
        method: 'POST',
        body: { workerId, leaseId, ...input },
      });
      return data.task;
    },
    async requestCancel(taskId, input = {}) {
      const data = await request(`/tasks/${encodeURIComponent(taskId)}/cancel`, {
        method: 'POST',
        body: input,
      });
      return data.task;
    },
    async acknowledgeCancel(taskId, workerId, leaseId) {
      const data = await request(`/tasks/${encodeURIComponent(taskId)}/cancel-ack`, {
        method: 'POST',
        body: { workerId, leaseId },
      });
      return data.task;
    },
    async releaseLease(taskId, workerId, leaseId, releaseOptions = {}) {
      const data = await request(`/tasks/${encodeURIComponent(taskId)}/release`, {
        method: 'POST',
        body: { workerId, leaseId, reason: releaseOptions.reason },
      });
      return data.task;
    },
  };
}
