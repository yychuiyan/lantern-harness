import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { buildJobRunBundle, jobEvidenceResources } from '../../builtin/jobs/evidence-resources.mjs';
import { queueTaskToJob } from '../../builtin/jobs/queue-task-adapter.mjs';
import { getQueueTask } from '../../builtin/queue/client.mjs';
import { startLocalQueueWorker, stopLocalQueueWorker } from '../../lh-plugins/lh-queue.mjs';
import {
  createStabilityReview,
  getStabilityReview,
  isolateAutomationCase,
  listAutomationStability,
  triggerStabilityReviewRerun,
} from '../../lh-plugins/case-automation/stability.mjs';
import {
  getPlatformBatch,
  getPlatformRun,
  platformCaseId,
  previewPlatformRun,
  readPlatformRunEvidence,
  submitPlatformBatch,
  submitPlatformRun,
} from '../../lh-plugins/uiauto-explorer/platform-runs.mjs';

let root = '';
let appium: http.Server;
let appiumBase = '';
let sessionCounter = 0;
let activeSessions = 0;
let maxActiveSessions = 0;
let failLocator = false;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(read: () => T, ready: (value: T) => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let value = read();
  while (!ready(value) && Date.now() < deadline) {
    await sleep(25);
    value = read();
  }
  return value;
}

function appiumTarget() {
  return {
    implementation: 'appium',
    serverUrl: appiumBase,
    capabilities: {
      platformName: 'Android',
      'appium:automationName': 'UiAutomator2',
      'appium:deviceName': 'Lantern Fake Device',
    },
    allowedActions: ['snapshot', 'screenshot', 'tap'],
  };
}

function appiumPlan() {
  return [
    { id: 'snapshot', type: 'snapshot' },
    { id: 'screenshot', type: 'screenshot' },
    {
      id: 'tap-submit',
      type: 'action',
      action: 'tap',
      locator: { strategy: 'accessibility id', value: 'submit' },
    },
    { id: 'verify', type: 'assert_text', expected: '订单提交' },
  ];
}

async function listen(server: http.Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试 Appium 服务没有端口');
  return `http://127.0.0.1:${address.port}`;
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-platform-runs-'));
  appium = http.createServer(async (request, response) => {
    const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
    const reply = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.method === 'GET' && pathname === '/status') {
      reply(200, { value: { ready: true, build: { version: 'fake-appium-1' } } });
      return;
    }
    if (request.method === 'POST' && pathname === '/session') {
      sessionCounter += 1;
      activeSessions += 1;
      maxActiveSessions = Math.max(maxActiveSessions, activeSessions);
      reply(200, { value: { sessionId: `session-${sessionCounter}` } });
      return;
    }
    if (request.method === 'GET' && /^\/session\/[^/]+\/source$/.test(pathname)) {
      reply(200, { value: '<hierarchy><node text="订单提交"/></hierarchy>' });
      return;
    }
    if (request.method === 'GET' && /^\/session\/[^/]+\/screenshot$/.test(pathname)) {
      reply(200, { value: Buffer.from('fake-appium-png').toString('base64') });
      return;
    }
    if (request.method === 'POST' && /^\/session\/[^/]+\/element$/.test(pathname)) {
      if (failLocator) {
        reply(404, { value: { error: 'no such element', message: '元素不存在' } });
      } else {
        reply(200, {
          value: { 'element-6066-11e4-a52e-4f735466cecf': 'element-1' },
        });
      }
      return;
    }
    if (request.method === 'POST' && /^\/session\/[^/]+\/element\/[^/]+\/click$/.test(pathname)) {
      reply(200, { value: null });
      return;
    }
    if (request.method === 'DELETE' && /^\/session\/[^/]+$/.test(pathname)) {
      activeSessions = Math.max(0, activeSessions - 1);
      reply(200, { value: null });
      return;
    }
    reply(404, { value: { error: 'unknown route' } });
  });
  appiumBase = await listen(appium);
  await startLocalQueueWorker(root, { pollIntervalMs: 25, leaseMs: 5_000 });
});

after(async () => {
  await stopLocalQueueWorker(root, { abortInFlight: true });
  await new Promise<void>((resolve) => appium?.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
});

describe('原生平台持久运行、统一 Job 与稳定性治理', () => {
  it('提交为 platform_run 队列任务，保存平台证据并接入统一 Job 与 Run Bundle', async () => {
    const preview = previewPlatformRun({
      target: appiumTarget(),
      plan: appiumPlan(),
      caseKey: 'order-submit',
      projectId: 'orders',
      environment: 'test',
    });
    assert.equal(preview.target.platform, 'native-app');
    assert.equal(preview.requiresRuntimeProbeAtExecution, true);
    assert.throws(
      () =>
        previewPlatformRun({
          target: appiumTarget(),
          plan: [
            {
              type: 'action',
              action: 'input',
              locator: { strategy: 'accessibility id', value: 'phone' },
              text: 'plain-password',
            },
          ],
        }),
      /不能保存明文 input.text/,
    );

    failLocator = false;
    const queued = submitPlatformRun(root, {
      idempotencyKey: 'platform-run-success',
      target: appiumTarget(),
      plan: appiumPlan(),
      caseKey: 'order-submit',
      title: '订单提交原生运行',
      projectId: 'orders',
      environment: 'test',
    });
    assert.equal(queued.task.kind, 'platform_run');
    const finished = await waitFor(
      () => getPlatformRun(root, queued.run.id),
      (run) => ['passed', 'failed', 'blocked'].includes(run.status),
    );
    assert.equal(finished.status, 'passed');
    assert.equal(finished.cleanup.closed, true);
    assert.equal(
      finished.steps.every((step: { status: string }) => step.status === 'passed'),
      true,
    );
    assert.equal(finished.evidence.length, 3);
    assert.equal(finished.evidence[0].platformEvidenceKind, 'ui-hierarchy');
    assert.equal(finished.evidence[1].kind, 'screenshot');
    const snapshot = readPlatformRunEvidence(root, finished.id, finished.evidence[0].id);
    assert.match(snapshot.data.toString('utf8'), /订单提交/);
    assert.equal(finished.jobId.startsWith('job_task_'), true);

    const task = getQueueTask(root, queued.task.id);
    assert.equal(task?.state, 'succeeded');
    const job = queueTaskToJob(task, { spaceId: 'test-space' });
    assert.equal(job.kind, 'queue_task');
    assert.equal(job.resource.taskKind, 'platform_run');
    assert.equal(job.resource.runId, finished.id);
    const resources = jobEvidenceResources(job, 'queue_task', task);
    assert.equal(
      resources.some((item) => item.kind === 'screenshot'),
      true,
    );
    assert.equal(
      resources.some((item) => item.kind === 'snapshot'),
      true,
    );
    assert.equal(
      resources.some((item) => item.id === 'platform-run-record'),
      true,
    );
    const bundle = buildJobRunBundle({ job, resources, events: [] });
    assert.equal(bundle.counts.screenshots, 1);
    assert.match(bundle.sha256, /^[a-f0-9]{64}$/);
  });

  it('同目标批次串行执行，并在批次与稳定性视图中汇总 Flaky 和隔离状态', async () => {
    failLocator = false;
    const batch = submitPlatformBatch(root, {
      idempotencyKey: 'platform-batch-stability',
      target: appiumTarget(),
      cases: [
        {
          caseKey: 'stable-case',
          title: '稳定原生用例',
          plan: [{ id: 'verify', type: 'assert_text', expected: '订单提交' }],
        },
        {
          caseKey: 'flaky-case',
          title: '波动原生用例',
          plan: [
            { id: 'snapshot', type: 'snapshot' },
            {
              id: 'tap',
              type: 'action',
              action: 'tap',
              locator: { strategy: 'accessibility id', value: 'submit' },
            },
            { id: 'verify', type: 'assert_text', expected: '订单提交' },
          ],
        },
      ],
      projectId: 'orders',
      environment: 'test',
    });
    const completed = await waitFor(
      () => getPlatformBatch(root, batch.batch.id),
      (current) => current.status === 'completed',
    );
    assert.equal(completed.summary.passed, 2);
    assert.equal(
      completed.items.every((item: { jobId: string }) => item.jobId.startsWith('job_task_')),
      true,
    );
    assert.equal(maxActiveSessions, 1);

    failLocator = true;
    const failedQueue = submitPlatformRun(root, {
      idempotencyKey: 'platform-run-flaky-fail',
      target: appiumTarget(),
      plan: [
        {
          id: 'tap',
          type: 'action',
          action: 'tap',
          locator: { strategy: 'accessibility id', value: 'submit' },
        },
        { id: 'verify', type: 'assert_text', expected: '订单提交' },
      ],
      caseKey: 'flaky-case',
      title: '波动原生用例',
      projectId: 'orders',
      environment: 'test',
    });
    const failed = await waitFor(
      () => getPlatformRun(root, failedQueue.run.id),
      (run) => ['passed', 'failed', 'blocked'].includes(run.status),
    );
    assert.equal(failed.status, 'failed');
    assert.equal(failed.failureCategory, 'locator');
    assert.equal(failed.cleanup.closed, true);

    const stability = listAutomationStability(root, { query: 'platform:appium:flaky-case' });
    const flakyRow = stability.cases.find(
      (item: { automationCaseId: string }) =>
        item.automationCaseId === platformCaseId(appiumTarget(), 'flaky-case'),
    );
    assert.equal(flakyRow?.classification, 'flaky');
    assert.equal(flakyRow?.metrics?.locator?.measuredRuns, 0);
    const review = createStabilityReview(root, {
      automationCaseId: flakyRow.automationCaseId,
      reason: '原生定位器失败需要一次受控复核',
      expectedRevision: stability.revision,
      maxReruns: 1,
    });
    failLocator = false;
    const rerun = await triggerStabilityReviewRerun(root, review.review.id, {
      expectedRevision: review.revision,
      idempotencyKey: 'platform-review-rerun',
    });
    assert.equal(rerun.platformRun.target.implementation, 'appium');
    const reviewRun = await waitFor(
      () => getPlatformRun(root, rerun.platformRun.id),
      (run) => ['passed', 'failed', 'blocked'].includes(run.status),
    );
    assert.equal(reviewRun.status, 'passed', JSON.stringify(reviewRun));
    const closedReview = await waitFor(
      () => getStabilityReview(root, review.review.id),
      (current) => current.review.status === 'needs_manual_review',
    );
    assert.equal(closedReview.review.attempts[0].outcome, 'passed');
    assert.equal(closedReview.review.attempts[0].platformRunId, reviewRun.id);
    const latestStability = listAutomationStability(root, {
      query: 'platform:appium:flaky-case',
    });
    const isolated = isolateAutomationCase(root, flakyRow.automationCaseId, {
      expectedRevision: latestStability.revision,
      reason: '原生定位器需要通过真实运行时复核',
      category: 'locator',
    });
    assert.equal(isolated.case.isolated, true);

    failLocator = false;
    const gated = submitPlatformRun(root, {
      idempotencyKey: 'platform-run-isolated',
      target: appiumTarget(),
      plan: [{ id: 'snapshot', type: 'snapshot' }],
      caseKey: 'flaky-case',
      title: '隔离后的原生用例',
      projectId: 'orders',
      environment: 'test',
    });
    const blocked = await waitFor(
      () => getPlatformRun(root, gated.run.id),
      (run) => ['passed', 'failed', 'blocked'].includes(run.status),
    );
    assert.equal(blocked.status, 'blocked');
    assert.match(blocked.error, /已隔离/);
  });
});
