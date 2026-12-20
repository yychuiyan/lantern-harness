import { getDataRoot } from '../builtin/session/space-context.mjs';
import { QUEUE_API, queueContractSummary } from '../builtin/queue/contracts.mjs';
import { createLocalQueueRuntime } from '../builtin/queue/local-runtime.mjs';
import { openQueueStore } from '../builtin/queue/store.mjs';
import { runQueuedExecutionPlan } from './case-execution/plans.mjs';
import { runQueuedAutomationBatch } from './case-automation/service.mjs';
import { runQueuedApiRun } from './api-testing/service.mjs';
import { runQueuedPerfRun } from './performance-testing/service.mjs';
import { runQueuedPlatformRun, platformCaseId } from './uiauto-explorer/platform-runs.mjs';
import { isolatedCaseGate } from './case-automation/stability.mjs';

export { QUEUE_API };

const MAX_BODY_BYTES = 512 * 1024;
const LOCAL_RUNTIMES = new Map();
const DEFAULT_LOCAL_CONCURRENCY = 2;

function workerCapabilities(input = {}) {
  return {
    browsers: input.browsers || ['*'],
    os: input.os || process.platform,
    projects: input.projects || ['*'],
    credentials: input.credentials || ['*'],
    tags: input.tags || ['local-worker'],
  };
}
function localWorkerOptions(input = {}) {
  const maxConcurrency = Math.max(
    1,
    Math.min(
      64,
      Number(input.maxConcurrency || process.env.LANTERN_QUEUE_WORKER_CONCURRENCY) ||
        DEFAULT_LOCAL_CONCURRENCY,
    ),
  );
  return {
    workerId: String(input.workerId || '').trim(),
    maxConcurrency,
    capabilities: workerCapabilities(input.capabilities),
    pollIntervalMs: Number(input.pollIntervalMs) || 100,
    leaseMs: Number(input.leaseMs) || 30_000,
    heartbeatIntervalMs: Number(input.heartbeatIntervalMs) || 500,
  };
}
function localWorkerHandlers(root) {
  return {
    case_execution_plan: (task, context) => runQueuedExecutionPlan(root, task, context),
    automation_batch: (task, context) => runQueuedAutomationBatch(root, task, context),
    api_run: (task, context) => runQueuedApiRun(root, task, context),
    perf_run: (task, context) => runQueuedPerfRun(root, task, context),
    platform_run: (task, context) =>
      runQueuedPlatformRun(root, task, context, {
        isolationGate: (run) => isolatedCaseGate(root, [platformCaseId(run)]),
      }),
  };
}
function stoppedWorkerStatus(root) {
  return {
    version: 1,
    root,
    workerId: '',
    started: false,
    running: false,
    maxConcurrency: 0,
    inFlight: [],
  };
}

export function getLocalQueueWorkerStatus(root = getDataRoot()) {
  return LOCAL_RUNTIMES.get(root)?.status() || stoppedWorkerStatus(root);
}

export async function startLocalQueueWorker(root = getDataRoot(), input = {}) {
  const existing = LOCAL_RUNTIMES.get(root);
  if (existing) return existing.start();
  const options = localWorkerOptions(input);
  const runtime = createLocalQueueRuntime({
    root,
    workerId: options.workerId || undefined,
    maxConcurrency: options.maxConcurrency,
    capabilities: options.capabilities,
    pollIntervalMs: options.pollIntervalMs,
    leaseMs: options.leaseMs,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    handlers: localWorkerHandlers(root),
  });
  LOCAL_RUNTIMES.set(root, runtime);
  try {
    return await runtime.start();
  } catch (error) {
    LOCAL_RUNTIMES.delete(root);
    throw error;
  }
}

export async function stopLocalQueueWorker(root = getDataRoot(), options = {}) {
  const runtime = LOCAL_RUNTIMES.get(root);
  if (!runtime) return stoppedWorkerStatus(root);
  try {
    return await runtime.stop(options);
  } finally {
    LOCAL_RUNTIMES.delete(root);
  }
}

export async function stopAllLocalQueueWorkers(options = { abortInFlight: true }) {
  const runtimes = [...LOCAL_RUNTIMES.values()];
  LOCAL_RUNTIMES.clear();
  await Promise.allSettled(runtimes.map((runtime) => runtime.stop(options)));
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求内容过大'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = (await readBody(req)).trim();
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('JSON 请求体必须是对象');
    }
    return value;
  } catch (error) {
    throw Object.assign(new Error(error instanceof Error ? error.message : 'JSON 请求体不合法'), {
      statusCode: 400,
    });
  }
}

function sameOrigin(req) {
  if (!req.headers.origin) return true;
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function numberParam(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

function decodePathPart(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw Object.assign(new Error('路径参数编码不合法'), { statusCode: 400 });
  }
}

function requireTask(store, taskId) {
  const task = store.getTask(taskId);
  if (!task) {
    throw Object.assign(new Error('队列任务不存在'), { statusCode: 404 });
  }
  return task;
}

export function lhQueuePlugin(options = {}) {
  const configuredAutoStart = String(process.env.LANTERN_QUEUE_WORKER_AUTOSTART || '').trim();
  const envAutoStart = configuredAutoStart
    ? !/^(0|false|no|off)$/i.test(configuredAutoStart)
    : true;
  const autoStart = options.autoStart ?? envAutoStart;
  const autoStartOptions = localWorkerOptions(options);
  return {
    name: 'lh-queue',
    configureServer(server) {
      if (autoStart) {
        void startLocalQueueWorker(getDataRoot(), autoStartOptions).catch(() => {});
      }
      server.httpServer?.once('close', () => {
        void stopAllLocalQueueWorkers({ abortInFlight: true });
      });
      server.middlewares.use(async (req, res, next) => {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        if (parsed.pathname !== QUEUE_API && !parsed.pathname.startsWith(`${QUEUE_API}/`)) {
          return next();
        }

        const tail = parsed.pathname.slice(QUEUE_API.length) || '/';
        const method = req.method || 'GET';
        let store = null;
        try {
          if (method === 'GET' && tail === '/health') {
            return sendJson(res, 200, { ok: true, enabled: true });
          }
          if (!sameOrigin(req) && method !== 'GET') {
            return sendJson(res, 403, {
              ok: false,
              error: '队列请求必须来自当前 Lantern 页面或本地 Worker',
            });
          }

          store = openQueueStore(getDataRoot());

          if (method === 'GET' && tail === '/overview') {
            return sendJson(res, 200, {
              ok: true,
              overview: store.overview(),
              contract: queueContractSummary(),
            });
          }

          if (method === 'GET' && tail === '/workers') {
            return sendJson(res, 200, { ok: true, workers: store.listWorkers() });
          }
          if (method === 'GET' && tail === '/worker/local') {
            return sendJson(res, 200, {
              ok: true,
              worker: getLocalQueueWorkerStatus(getDataRoot()),
            });
          }
          if (method === 'POST' && tail === '/worker/local/start') {
            const body = await readJsonBody(req);
            return sendJson(res, 200, {
              ok: true,
              worker: await startLocalQueueWorker(getDataRoot(), body),
            });
          }
          if (method === 'POST' && tail === '/worker/local/stop') {
            const body = await readJsonBody(req);
            return sendJson(res, 200, {
              ok: true,
              worker: await stopLocalQueueWorker(getDataRoot(), {
                abortInFlight: body.abortInFlight !== false,
              }),
            });
          }
          if (method === 'GET' && /^\/workers\/[^/]+$/.test(tail)) {
            const workerId = decodePathPart(tail.slice('/workers/'.length));
            const worker = store.getWorker(workerId);
            if (!worker) {
              throw Object.assign(new Error('Worker 不存在'), { statusCode: 404 });
            }
            return sendJson(res, 200, { ok: true, worker });
          }
          if (method === 'POST' && tail === '/workers/register') {
            return sendJson(res, 200, {
              ok: true,
              worker: store.registerWorker(await readJsonBody(req)),
            });
          }
          if (method === 'POST' && tail === '/workers/heartbeat') {
            const body = await readJsonBody(req);
            return sendJson(res, 200, {
              ok: true,
              worker: store.heartbeatWorker(body.workerId),
            });
          }

          if (method === 'POST' && tail === '/tasks') {
            const result = store.enqueueTask(await readJsonBody(req));
            return sendJson(res, result.created ? 201 : 200, { ok: true, ...result });
          }
          if (method === 'GET' && tail === '/tasks') {
            const tasks = store.listTasks({
              state: parsed.searchParams.get('state') || '',
              kind: parsed.searchParams.get('kind') || '',
              projectId: parsed.searchParams.get('projectId') || '',
              environment: parsed.searchParams.get('environment') || '',
              workerId: parsed.searchParams.get('workerId') || '',
              limit: numberParam(parsed.searchParams.get('limit'), 100, 1, 500),
            });
            return sendJson(res, 200, { ok: true, tasks });
          }
          if (method === 'GET' && /^\/tasks\/[^/]+\/events$/.test(tail)) {
            const taskId = decodePathPart(tail.split('/')[2] || '');
            requireTask(store, taskId);
            const events = store.listEvents(taskId, {
              afterSeq: numberParam(
                parsed.searchParams.get('afterSeq'),
                0,
                0,
                Number.MAX_SAFE_INTEGER,
              ),
              limit: numberParam(parsed.searchParams.get('limit'), 100, 1, 500),
            });
            return sendJson(res, 200, { ok: true, taskId, events });
          }
          if (method === 'GET' && /^\/tasks\/[^/]+$/.test(tail)) {
            const taskId = decodePathPart(tail.slice('/tasks/'.length));
            return sendJson(res, 200, { ok: true, task: requireTask(store, taskId) });
          }

          if (method === 'POST' && /^\/tasks\/[^/]+\/cancel$/.test(tail)) {
            const taskId = decodePathPart(tail.split('/')[2] || '');
            const task = store.requestCancel(taskId, await readJsonBody(req));
            return sendJson(res, 200, { ok: true, task });
          }
          if (method === 'POST' && /^\/tasks\/[^/]+\/heartbeat$/.test(tail)) {
            const taskId = decodePathPart(tail.split('/')[2] || '');
            const body = await readJsonBody(req);
            const result = store.heartbeatLease(taskId, body.workerId, body.leaseId, {
              leaseMs: numberParam(body.leaseMs, undefined, 1000, 10 * 60_000),
            });
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (method === 'POST' && /^\/tasks\/[^/]+\/progress$/.test(tail)) {
            const taskId = decodePathPart(tail.split('/')[2] || '');
            const body = await readJsonBody(req);
            return sendJson(res, 200, {
              ok: true,
              task: store.reportProgress(taskId, body.workerId, body.leaseId, body),
            });
          }
          if (method === 'POST' && /^\/tasks\/[^/]+\/complete$/.test(tail)) {
            const taskId = decodePathPart(tail.split('/')[2] || '');
            const body = await readJsonBody(req);
            return sendJson(res, 200, {
              ok: true,
              task: store.completeTask(taskId, body.workerId, body.leaseId, body),
            });
          }
          if (method === 'POST' && /^\/tasks\/[^/]+\/cancel-ack$/.test(tail)) {
            const taskId = decodePathPart(tail.split('/')[2] || '');
            const body = await readJsonBody(req);
            return sendJson(res, 200, {
              ok: true,
              task: store.acknowledgeCancel(taskId, body.workerId, body.leaseId),
            });
          }
          if (method === 'POST' && /^\/tasks\/[^/]+\/release$/.test(tail)) {
            const taskId = decodePathPart(tail.split('/')[2] || '');
            const body = await readJsonBody(req);
            return sendJson(res, 200, {
              ok: true,
              task: store.releaseLease(taskId, body.workerId, body.leaseId, {
                reason: body.reason,
              }),
            });
          }

          if (method === 'POST' && tail === '/claims') {
            const body = await readJsonBody(req);
            return sendJson(res, 200, {
              ok: true,
              task: store.claimNext(body.workerId, {
                leaseMs: numberParam(body.leaseMs, undefined, 1000, 10 * 60_000),
                workerTimeoutMs: numberParam(body.workerTimeoutMs, undefined, 1000, 5 * 60_000),
                ...(Array.isArray(body.kinds) ? { kinds: body.kinds } : {}),
              }),
            });
          }
          if (method === 'POST' && tail === '/recover') {
            return sendJson(res, 200, {
              ok: true,
              reclaimed: store.reclaimExpiredLeases(),
            });
          }

          return sendJson(res, 404, { ok: false, error: '队列 API 路由不存在' });
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 400, {
            ok: false,
            code: String(error?.code || 'QUEUE_REQUEST_FAILED'),
            error: String(error?.message || error).slice(0, 1000),
          });
        } finally {
          store?.close();
        }
      });
    },
  };
}
