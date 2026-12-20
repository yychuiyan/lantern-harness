import { getDataRoot } from '../builtin/session/space-context.mjs';
import {
  CASE_AUTOMATION_FLOW_PROMPT_FILE,
  CASE_AUTOMATION_FLOW_PROMPT_TEMPLATE,
  CASE_AUTOMATION_PROMPT_FILE,
  CASE_AUTOMATION_PROMPT_TEMPLATE,
} from './case-automation-prompt.mjs';
import {
  assessCases,
  applyAssessment,
  compareBatchRuns,
  getBatch,
  getBatchSummary,
  listIterations,
  listBatchRuns,
  projectSelection,
  refreshAutomationFile,
  retryFailedBatch,
  startBatch,
  sourceDocument,
  statuses,
  stopBatch,
} from './case-automation/service.mjs';
import {
  createAutomationFlow,
  listAutomationFlows,
  previewAutomationFlow,
} from './case-automation/flows.mjs';
import {
  createStabilityReview,
  decideStabilityReview,
  getAutomationStability,
  getStabilityReview,
  isolateAutomationCase,
  listAutomationStability,
  listSelfHealSuggestions,
  listStabilityReviews,
  releaseAutomationCase,
  triggerStabilityReviewRerun,
} from './case-automation/stability.mjs';
import {
  applyRepairCandidate,
  createReexploreRequest,
  createRepairCandidate,
  getReexploreRequest,
  getRepairCandidate,
  listReexploreRequests,
  listRepairCandidates,
  rejectRepairCandidate,
} from './case-automation/remediation.mjs';
import { ensurePluginPrompt, isPluginOnInSpace } from './plugin-prompts.mjs';
import { automationSummaryForFile } from './case-automation/store.mjs';
import {
  deleteTrigger,
  dispatchExternalTrigger,
  getTrigger,
  listTriggerRuns,
  listTriggers,
  rotateTriggerToken,
  runTriggerNow,
  saveTrigger,
  startTriggerScheduler,
  stopAllTriggerSchedulers,
} from './case-automation/triggers.mjs';

const PREFIX = '/__tb_case_automation';

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(Object.assign(new Error('请求内容过大'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sameOrigin(req) {
  if (!req.headers.origin) return true;
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export function lhCaseAutomationPlugin(options = {}) {
  const configuredAutoStart = String(process.env.LANTERN_TRIGGER_SCHEDULER_AUTOSTART || '').trim();
  const envAutoStart = configuredAutoStart
    ? !/^(0|false|no|off)$/i.test(configuredAutoStart)
    : true;
  const autoStartScheduler = options.autoStartScheduler ?? envAutoStart;
  return {
    name: 'lh-case-automation',
    configureServer(server) {
      if (autoStartScheduler) {
        startTriggerScheduler(getDataRoot(), {
          pollMs:
            Number(options.schedulerPollMs || process.env.LANTERN_TRIGGER_SCHEDULER_POLL_MS) ||
            undefined,
        });
      }
      server.httpServer?.once('close', () => stopAllTriggerSchedulers());
      server.middlewares.use(async (req, res, next) => {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        if (!parsed.pathname.startsWith(PREFIX)) return next();
        const tail = parsed.pathname.slice(PREFIX.length) || '/';
        const method = req.method || 'GET';
        try {
          const root = getDataRoot();
          const enabled = isPluginOnInSpace('cases', root) && isPluginOnInSpace('uiAuto', root);
          if (parsed.pathname === `${PREFIX}/health`)
            return sendJson(res, 200, {
              ok: true,
              enabled,
              cases: isPluginOnInSpace('cases', root),
              uiAuto: isPluginOnInSpace('uiAuto', root),
            });
          if (!enabled) {
            return sendJson(res, 403, {
              ok: false,
              error: '功能用例转 UI 自动化需要开启「用例管理」和「自动化测试」',
            });
          }
          if (method !== 'GET' && !sameOrigin(req)) {
            return sendJson(res, 403, {
              ok: false,
              error: '请求必须来自当前 Lantern 页面',
            });
          }
          ensurePluginPrompt(CASE_AUTOMATION_PROMPT_FILE, CASE_AUTOMATION_PROMPT_TEMPLATE, root);
          ensurePluginPrompt(
            CASE_AUTOMATION_FLOW_PROMPT_FILE,
            CASE_AUTOMATION_FLOW_PROMPT_TEMPLATE,
            root,
          );
          if (method === 'GET' && tail === '/iterations') {
            return sendJson(
              res,
              200,
              listIterations(
                root,
                parsed.searchParams.get('projectId') || '',
                parsed.searchParams.get('casePath') || '',
              ),
            );
          }
          if (method === 'GET' && tail === '/cases') {
            return sendJson(res, 200, {
              ok: true,
              document: await sourceDocument(root, parsed.searchParams.get('path') || ''),
            });
          }
          if (method === 'GET' && tail === '/selection') {
            return sendJson(res, 200, {
              ok: true,
              selection: projectSelection(root, parsed.searchParams.get('casePath') || ''),
            });
          }
          if (method === 'GET' && tail === '/status') {
            return sendJson(res, 200, {
              ok: true,
              statuses: await statuses(root, parsed.searchParams.get('casePath') || ''),
            });
          }
          if (method === 'GET' && tail === '/flows') {
            return sendJson(res, 200, {
              ok: true,
              flows: listAutomationFlows(root, parsed.searchParams.get('casePath') || ''),
            });
          }
          if (method === 'GET' && tail === '/triggers') {
            return sendJson(res, 200, {
              ok: true,
              ...listTriggers(root, {
                limit: parsed.searchParams.get('limit'),
                offset: parsed.searchParams.get('offset'),
                kind: parsed.searchParams.get('kind') || '',
                enabled: parsed.searchParams.get('enabled') ?? '',
              }),
            });
          }
          if (method === 'GET' && tail === '/trigger-runs') {
            return sendJson(res, 200, {
              ok: true,
              ...listTriggerRuns(root, {
                limit: parsed.searchParams.get('limit'),
                offset: parsed.searchParams.get('offset'),
                triggerId: parsed.searchParams.get('triggerId') || '',
                status: parsed.searchParams.get('status') || '',
              }),
            });
          }
          if (method === 'POST' && tail === '/triggers') {
            const result = saveTrigger(root, JSON.parse((await readBody(req)) || '{}'));
            if (parsed.searchParams.get('includeToken') === '0') delete result.token;
            res.setHeader('Cache-Control', 'no-store');
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (method === 'POST' && tail.startsWith('/triggers/') && tail.endsWith('/token')) {
            const body = JSON.parse((await readBody(req)) || '{}');
            res.setHeader('Cache-Control', 'no-store');
            return sendJson(res, 200, {
              ok: true,
              ...rotateTriggerToken(root, tail.split('/')[2] || '', body),
            });
          }
          if (method === 'POST' && tail.startsWith('/triggers/') && tail.endsWith('/run')) {
            const body = JSON.parse((await readBody(req)) || '{}');
            return sendJson(res, 200, {
              ok: true,
              ...runTriggerNow(root, tail.split('/')[2] || '', body),
            });
          }
          if (method === 'POST' && tail.startsWith('/triggers/') && tail.endsWith('/dispatch')) {
            const body = JSON.parse((await readBody(req)) || '{}');
            const authorization = String(req.headers.authorization || '');
            const token = authorization.toLowerCase().startsWith('bearer ')
              ? authorization.slice(7).trim()
              : String(req.headers['x-lantern-trigger-token'] || '').trim();
            return sendJson(res, 200, {
              ok: true,
              ...dispatchExternalTrigger(root, tail.split('/')[2] || '', {
                token,
                source: body.source,
                idempotencyKey: body.idempotencyKey || String(req.headers['idempotency-key'] || ''),
              }),
            });
          }
          if (method === 'POST' && tail.startsWith('/triggers/')) {
            return sendJson(res, 404, { ok: false, error: '接口不存在' });
          }
          if (method === 'GET' && tail.startsWith('/triggers/') && tail.endsWith('/runs')) {
            return sendJson(res, 200, {
              ok: true,
              ...listTriggerRuns(root, {
                triggerId: tail.split('/')[2] || '',
                limit: parsed.searchParams.get('limit'),
                offset: parsed.searchParams.get('offset'),
                status: parsed.searchParams.get('status') || '',
              }),
            });
          }
          if (method === 'GET' && tail.startsWith('/triggers/')) {
            return sendJson(res, 200, {
              ok: true,
              ...getTrigger(root, tail.split('/')[2] || ''),
            });
          }
          if (method === 'DELETE' && tail.startsWith('/triggers/')) {
            const body = JSON.parse((await readBody(req)) || '{}');
            return sendJson(res, 200, {
              ok: true,
              ...deleteTrigger(root, tail.split('/')[2] || '', body),
            });
          }
          if (method === 'GET' && tail === '/stability/cases') {
            return sendJson(res, 200, {
              ok: true,
              ...listAutomationStability(root, {
                query: parsed.searchParams.get('query') || '',
                classification: parsed.searchParams.get('classification') || '',
                isolated: parsed.searchParams.get('isolated') ?? '',
                projectId: parsed.searchParams.get('projectId') || '',
                environment: parsed.searchParams.get('environment') || '',
                version: parsed.searchParams.get('version') || '',
                since: parsed.searchParams.get('since') || '',
                until: parsed.searchParams.get('until') || '',
                windowSize: parsed.searchParams.get('windowSize') || '',
                limit: parsed.searchParams.get('limit') || '',
                offset: parsed.searchParams.get('offset') || '',
              }),
            });
          }
          if (method === 'GET' && tail.startsWith('/stability/cases/')) {
            const id = decodeURIComponent(tail.split('/')[3] || '');
            return sendJson(res, 200, {
              ok: true,
              ...getAutomationStability(root, id),
            });
          }
          if (
            method === 'POST' &&
            tail.startsWith('/stability/cases/') &&
            tail.endsWith('/isolate')
          ) {
            const id = decodeURIComponent(tail.split('/')[3] || '');
            return sendJson(res, 200, {
              ok: true,
              ...isolateAutomationCase(root, id, JSON.parse((await readBody(req)) || '{}')),
            });
          }
          if (
            method === 'POST' &&
            tail.startsWith('/stability/cases/') &&
            tail.endsWith('/release')
          ) {
            const id = decodeURIComponent(tail.split('/')[3] || '');
            return sendJson(res, 200, {
              ok: true,
              ...releaseAutomationCase(root, id, JSON.parse((await readBody(req)) || '{}')),
            });
          }
          if (method === 'GET' && tail === '/stability/reviews') {
            return sendJson(res, 200, {
              ok: true,
              ...listStabilityReviews(root, {
                automationCaseId: parsed.searchParams.get('automationCaseId') || '',
                status: parsed.searchParams.get('status') || '',
                limit: parsed.searchParams.get('limit') || '',
                offset: parsed.searchParams.get('offset') || '',
              }),
            });
          }
          if (method === 'POST' && tail === '/stability/reviews') {
            return sendJson(res, 200, {
              ok: true,
              ...createStabilityReview(root, JSON.parse((await readBody(req)) || '{}')),
            });
          }
          if (method === 'GET' && tail.startsWith('/stability/reviews/')) {
            const id = decodeURIComponent(tail.split('/')[3] || '');
            return sendJson(res, 200, {
              ok: true,
              ...getStabilityReview(root, id),
            });
          }
          if (
            method === 'POST' &&
            tail.startsWith('/stability/reviews/') &&
            tail.endsWith('/rerun')
          ) {
            const id = decodeURIComponent(tail.split('/')[3] || '');
            return sendJson(res, 200, {
              ok: true,
              ...(await triggerStabilityReviewRerun(
                root,
                id,
                JSON.parse((await readBody(req)) || '{}'),
              )),
            });
          }
          if (
            method === 'POST' &&
            tail.startsWith('/stability/reviews/') &&
            tail.endsWith('/decision')
          ) {
            const id = decodeURIComponent(tail.split('/')[3] || '');
            return sendJson(res, 200, {
              ok: true,
              ...decideStabilityReview(root, id, JSON.parse((await readBody(req)) || '{}')),
            });
          }
          if (method === 'GET' && tail === '/stability/suggestions') {
            return sendJson(res, 200, {
              ok: true,
              ...listSelfHealSuggestions(root, {
                automationCaseId: parsed.searchParams.get('automationCaseId') || '',
                query: parsed.searchParams.get('query') || '',
                threshold: parsed.searchParams.get('threshold') || '',
                limit: parsed.searchParams.get('limit') || '',
                offset: parsed.searchParams.get('offset') || '',
              }),
            });
          }
          if (method === 'GET' && tail === '/stability/reexplores') {
            return sendJson(res, 200, {
              ok: true,
              ...listReexploreRequests(root, {
                automationCaseId: parsed.searchParams.get('automationCaseId') || '',
                status: parsed.searchParams.get('status') || '',
                limit: parsed.searchParams.get('limit') || '',
                offset: parsed.searchParams.get('offset') || '',
              }),
            });
          }
          if (method === 'POST' && tail === '/stability/reexplores') {
            return sendJson(res, 200, {
              ok: true,
              ...createReexploreRequest(root, JSON.parse((await readBody(req)) || '{}')),
            });
          }
          if (method === 'GET' && tail.startsWith('/stability/reexplores/')) {
            return sendJson(res, 200, {
              ok: true,
              ...getReexploreRequest(root, decodeURIComponent(tail.split('/')[3] || '')),
            });
          }
          if (method === 'GET' && tail === '/stability/repairs') {
            return sendJson(res, 200, {
              ok: true,
              ...listRepairCandidates(root, {
                automationCaseId: parsed.searchParams.get('automationCaseId') || '',
                status: parsed.searchParams.get('status') || '',
                limit: parsed.searchParams.get('limit') || '',
                offset: parsed.searchParams.get('offset') || '',
              }),
            });
          }
          if (method === 'POST' && tail === '/stability/repairs/preview') {
            return sendJson(res, 200, {
              ok: true,
              ...createRepairCandidate(root, JSON.parse((await readBody(req)) || '{}')),
            });
          }
          if (method === 'GET' && tail.startsWith('/stability/repairs/')) {
            return sendJson(res, 200, {
              ok: true,
              ...getRepairCandidate(root, decodeURIComponent(tail.split('/')[3] || '')),
            });
          }
          if (
            method === 'POST' &&
            tail.startsWith('/stability/repairs/') &&
            tail.endsWith('/apply')
          ) {
            return sendJson(res, 200, {
              ok: true,
              ...applyRepairCandidate(
                root,
                decodeURIComponent(tail.split('/')[3] || ''),
                JSON.parse((await readBody(req)) || '{}'),
              ),
            });
          }
          if (
            method === 'POST' &&
            tail.startsWith('/stability/repairs/') &&
            tail.endsWith('/reject')
          ) {
            return sendJson(res, 200, {
              ok: true,
              ...rejectRepairCandidate(
                root,
                decodeURIComponent(tail.split('/')[3] || ''),
                JSON.parse((await readBody(req)) || '{}'),
              ),
            });
          }
          if (method === 'GET' && tail === '/runs') {
            return sendJson(res, 200, {
              ok: true,
              ...listBatchRuns(root, {
                limit: parsed.searchParams.get('limit'),
                offset: parsed.searchParams.get('offset'),
                status: parsed.searchParams.get('status') || '',
                rootBatchId: parsed.searchParams.get('rootBatchId') || '',
                parentBatchId: parsed.searchParams.get('parentBatchId') || '',
                triggerId: parsed.searchParams.get('triggerId') || '',
                triggerKind: parsed.searchParams.get('triggerKind') || '',
              }),
            });
          }
          if (method === 'GET' && tail === '/runs/compare') {
            return sendJson(res, 200, {
              ok: true,
              comparison: compareBatchRuns(
                root,
                parsed.searchParams.get('baseline') || '',
                parsed.searchParams.get('candidate') || '',
              ),
            });
          }
          if (method === 'GET' && tail.startsWith('/runs/') && tail.endsWith('/summary')) {
            return sendJson(res, 200, {
              ok: true,
              ...getBatchSummary(root, tail.split('/')[2] || ''),
            });
          }
          if (method === 'GET' && tail.startsWith('/runs/')) {
            const id = tail.split('/')[2] || '';
            return sendJson(res, 200, { ok: true, batch: getBatch(root, id) });
          }
          if (method === 'POST' && tail === '/assess') {
            return sendJson(
              res,
              200,
              await assessCases(root, JSON.parse((await readBody(req)) || '{}')),
            );
          }
          if (method === 'POST' && tail === '/summaries') {
            const body = JSON.parse((await readBody(req)) || '{}');
            const paths = Array.isArray(body.paths) ? body.paths.map(String) : [];
            await Promise.all(paths.map((casePath) => refreshAutomationFile(root, casePath)));
            return sendJson(res, 200, {
              ok: true,
              summaries: Object.fromEntries(
                paths.map((casePath) => [casePath, automationSummaryForFile(root, casePath)]),
              ),
            });
          }
          if (method === 'POST' && tail === '/apply') {
            return sendJson(
              res,
              200,
              await applyAssessment(root, JSON.parse((await readBody(req)) || '{}')),
            );
          }
          if (method === 'POST' && tail === '/flows') {
            return sendJson(
              res,
              200,
              await createAutomationFlow(root, JSON.parse((await readBody(req)) || '{}')),
            );
          }
          if (method === 'POST' && tail === '/flows/preview') {
            return sendJson(res, 200, {
              ok: true,
              ...(await previewAutomationFlow(root, JSON.parse((await readBody(req)) || '{}'))),
            });
          }
          if (method === 'POST' && tail === '/runs') {
            return sendJson(res, 200, {
              ok: true,
              batch: startBatch(root, JSON.parse((await readBody(req)) || '{}')),
            });
          }
          if (method === 'POST' && tail.endsWith('/stop') && tail.startsWith('/runs/')) {
            return sendJson(res, 200, {
              ok: true,
              batch: stopBatch(root, tail.split('/')[2] || ''),
            });
          }
          if (method === 'POST' && tail.endsWith('/retry') && tail.startsWith('/runs/')) {
            return sendJson(res, 200, {
              ok: true,
              batch: retryFailedBatch(
                root,
                tail.split('/')[2] || '',
                JSON.parse((await readBody(req)) || '{}'),
              ),
            });
          }
          return sendJson(res, 404, { ok: false, error: '接口不存在' });
        } catch (error) {
          return sendJson(res, error.statusCode || 500, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            ...(error?.code ? { code: error.code } : {}),
            ...(error?.credentialGate ? { credentialGate: error.credentialGate } : {}),
            ...(error?.currentRevision !== undefined
              ? { currentRevision: error.currentRevision }
              : {}),
          });
        }
      });
    },
  };
}
