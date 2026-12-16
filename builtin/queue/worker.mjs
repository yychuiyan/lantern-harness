export const QUEUE_WORKER_VERSION = 1;

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_WORKER_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_CONCURRENCY = 1;
const MIN_LEASE_MS = 1000;
const OUTPUT_STATES = new Set(['succeeded', 'failed', 'blocked']);

function workerError(code, message, statusCode = 409) {
  return Object.assign(new Error(message), { code, statusCode });
}

function positiveNumber(value, fallback, min) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min) return fallback;
  return number;
}

function normalizeOutcome(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { state: 'succeeded', result: value ?? null, error: '' };
  }
  const state = OUTPUT_STATES.has(value.state) ? value.state : 'succeeded';
  return {
    state,
    result: Object.prototype.hasOwnProperty.call(value, 'result') ? value.result : value,
    error: String(value.error || ''),
  };
}

function isCancellation(error, signal) {
  return error?.code === 'QUEUE_CANCELLED' || signal?.reason?.code === 'QUEUE_CANCELLED';
}

function ignoredCompletionError(error) {
  return ['LEASE_LOST', 'TASK_NOT_FOUND', 'CANCEL_NOT_REQUESTED'].includes(
    String(error?.code || ''),
  );
}

export function createQueueWorker(options = {}) {
  const transport = options.transport;
  const workerId = String(options.workerId || '').trim();
  if (!transport) throw new Error('队列 Worker 缺少 transport');
  if (!workerId) throw new Error('队列 Worker 缺少 workerId');

  const handlers = options.handlers || {};
  const supportedKinds =
    typeof handlers['*'] === 'function'
      ? null
      : Object.entries(handlers)
          .filter(([, handler]) => typeof handler === 'function')
          .map(([kind]) => kind);
  const maxConcurrency = Math.max(
    1,
    Math.min(64, Number(options.maxConcurrency) || DEFAULT_MAX_CONCURRENCY),
  );
  const pollIntervalMs = positiveNumber(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, 25);
  const leaseMs = positiveNumber(options.leaseMs, DEFAULT_LEASE_MS, MIN_LEASE_MS);
  const workerTimeoutMs = positiveNumber(
    options.workerTimeoutMs,
    DEFAULT_WORKER_TIMEOUT_MS,
    MIN_LEASE_MS,
  );
  const heartbeatIntervalMs = positiveNumber(
    options.heartbeatIntervalMs,
    Math.max(25, Math.floor(leaseMs / 3)),
    10,
  );
  const onError = typeof options.onError === 'function' ? options.onError : () => {};

  let started = false;
  let running = false;
  let pollTimer = null;
  let tickPromise = null;
  const inFlight = new Map();

  function reportError(error, task) {
    try {
      onError(error, task);
    } catch {
      // 错误观测回调不能再次中断 Worker。
    }
  }

  function schedule(delay = pollIntervalMs) {
    if (!running || pollTimer) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void tick()
        .catch((error) => reportError(error))
        .finally(() => schedule());
    }, delay);
    pollTimer.unref?.();
  }

  async function acknowledgeCancellation(task) {
    try {
      await transport.acknowledgeCancel(task.id, workerId, task.leaseId);
    } catch (error) {
      if (!ignoredCompletionError(error)) reportError(error, task);
    }
  }

  async function complete(task, outcome) {
    try {
      await transport.completeTask(task.id, workerId, task.leaseId, {
        state: outcome.state,
        result: outcome.result,
        error: outcome.error,
      });
    } catch (error) {
      if (!ignoredCompletionError(error)) reportError(error, task);
    }
  }

  async function execute(task, controller) {
    let cancelSeen = false;
    let leaseLost = false;
    let heartbeatPromise = null;

    const heartbeat = () => {
      if (heartbeatPromise) return heartbeatPromise;
      heartbeatPromise = transport
        .heartbeatLease(task.id, workerId, task.leaseId, { leaseMs })
        .then((result) => {
          if (result?.cancelRequested && !controller.signal.aborted) {
            cancelSeen = true;
            controller.abort(workerError('QUEUE_CANCELLED', '任务已收到取消请求'));
          }
          return result;
        })
        .catch((error) => {
          if (error?.code === 'LEASE_LOST' || error?.code === 'TASK_NOT_FOUND') {
            leaseLost = true;
            if (!controller.signal.aborted) {
              controller.abort(workerError('LEASE_LOST', '任务租约已失效'));
            }
          }
          throw error;
        })
        .finally(() => {
          heartbeatPromise = null;
        });
      return heartbeatPromise;
    };

    const heartbeatTimer = setInterval(() => {
      void heartbeat().catch((error) => reportError(error, task));
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();

    try {
      const handler = handlers[task.kind] || handlers['*'];
      if (typeof handler !== 'function') {
        throw workerError('NO_HANDLER', `本地 Worker 没有 ${task.kind} 执行器`, 422);
      }
      const value = await handler(task, {
        signal: controller.signal,
        workerId,
        leaseId: task.leaseId,
        heartbeat,
        reportProgress: (input) => transport.reportProgress(task.id, workerId, task.leaseId, input),
      });
      if (cancelSeen || controller.signal.reason?.code === 'QUEUE_CANCELLED') {
        await acknowledgeCancellation(task);
      } else if (!leaseLost) {
        await complete(task, normalizeOutcome(value));
      }
    } catch (error) {
      if (
        cancelSeen ||
        controller.signal.reason?.code === 'QUEUE_CANCELLED' ||
        isCancellation(error, controller.signal)
      ) {
        await acknowledgeCancellation(task);
      } else if (!leaseLost) {
        await complete(task, {
          state: 'failed',
          result: null,
          error: String(error?.message || error || '任务执行失败'),
        });
      }
    } finally {
      clearInterval(heartbeatTimer);
      if (heartbeatPromise) {
        await heartbeatPromise.catch(() => {});
      }
    }
  }

  function launch(task) {
    const controller = new AbortController();
    const entry = { taskId: task.id, controller, promise: null };
    inFlight.set(task.id, entry);
    entry.promise = execute(task, controller)
      .catch((error) => reportError(error, task))
      .finally(() => {
        inFlight.delete(task.id);
        if (running) {
          if (pollTimer) {
            clearTimeout(pollTimer);
            pollTimer = null;
          }
          schedule(0);
        }
      });
  }

  async function tick() {
    if (!running) return 0;
    if (tickPromise) return tickPromise;
    tickPromise = (async () => {
      await transport.heartbeatWorker(workerId);
      let claimed = 0;
      while (running && inFlight.size < maxConcurrency) {
        const task = await transport.claimNext(workerId, {
          leaseMs,
          workerTimeoutMs,
          ...(supportedKinds ? { kinds: supportedKinds } : {}),
        });
        if (!task) break;
        launch(task);
        claimed += 1;
      }
      return claimed;
    })().finally(() => {
      tickPromise = null;
    });
    return tickPromise;
  }

  async function start() {
    if (started) return;
    await transport.registerWorker({
      workerId,
      capabilities: options.capabilities || {},
      maxConcurrency,
      status: 'active',
    });
    await transport.reclaimExpiredLeases();
    started = true;
    running = true;
    await tick();
    schedule();
  }

  async function waitForIdle(waitOptions = {}) {
    const timeoutMs = positiveNumber(waitOptions.timeoutMs, 10_000, 1);
    const deadline = Date.now() + timeoutMs;
    while (inFlight.size) {
      if (Date.now() >= deadline) throw new Error('等待队列 Worker 空闲超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async function stop(stopOptions = {}) {
    running = false;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    if (tickPromise) await tickPromise.catch((error) => reportError(error));

    const active = [...inFlight.values()];
    if (stopOptions.abortInFlight === true) {
      for (const entry of active) {
        try {
          await transport.requestCancel(entry.taskId, { reason: 'worker_stopping' });
        } catch (error) {
          if (!ignoredCompletionError(error)) reportError(error);
        }
        if (!entry.controller.signal.aborted) {
          entry.controller.abort(workerError('QUEUE_CANCELLED', 'Worker 正在停止'));
        }
      }
    }
    await Promise.allSettled(active.map((entry) => entry.promise));
    started = false;
  }

  return {
    version: QUEUE_WORKER_VERSION,
    workerId,
    start,
    stop,
    tick,
    waitForIdle,
    status: () => ({
      version: QUEUE_WORKER_VERSION,
      workerId,
      started,
      running,
      maxConcurrency,
      inFlight: [...inFlight.keys()],
    }),
  };
}
