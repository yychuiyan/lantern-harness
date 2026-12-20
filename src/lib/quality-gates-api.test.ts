import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import connect from 'connect';

import { saveApiRun } from '../../builtin/api-runner/store.mjs';
import { __resetSpaceContext, ensureSpaceContext } from '../../builtin/session/space-context.mjs';
import { lhQualityGatesPlugin } from '../../lh-plugins/lh-quality-gates.mjs';

async function jsonRequest(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; data: any }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  return { status: response.status, data: await response.json() };
}

async function startBridge(
  root: string,
): Promise<{ url: string; close: () => Promise<void>; activeRoot: string }> {
  __resetSpaceContext();
  const activeRoot = ensureSpaceContext(root);
  const app = connect();
  lhQualityGatesPlugin().configureServer({ middlewares: app });
  app.use((_request, response) => {
    response.statusCode = 404;
    response.end('not found');
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('桥接服务没有端口');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    activeRoot,
  };
}

function enablePlugin(root: string): void {
  const file = path.join(root, '.lantern', 'local', 'app.config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ plugins: { qualityGates: true } }), 'utf8');
}

function passedApiRun(id: string) {
  const at = '2026-12-20T12:00:00.000Z';
  return {
    contractVersion: 1,
    version: 1,
    id,
    idempotencyKey: `api-${id}`,
    name: '核心接口',
    status: 'passed',
    scenario: {},
    queueTaskId: 'task-api-1',
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    finishedAt: at,
    durationMs: 10,
    summary: { total: 1, passed: 1, failed: 0, blocked: 0, skipped: 0 },
    steps: [{ id: 'request-1', status: 'passed' }],
    error: '',
    secretsReturned: false,
  };
}

function qualityPlanInput(apiRunId: string) {
  return {
    name: '发布质量门禁',
    target: { project: 'Lantern', environment: 'staging', build: 'build-1', version: '1.0.0' },
    items: [
      { title: '接口主流程', source: 'api_run', refId: apiRunId, required: true },
      { title: '发布说明已核对', source: 'manual_check', required: true },
    ],
    policy: {
      minimumPassRate: 1,
      maxFailed: 0,
      maxBlocked: 0,
      maxPending: 0,
      maxSkipped: 0,
      requireEvidence: true,
    },
  };
}

describe('质量门禁 HTTP', () => {
  it('提供预览、创建、更新、评估、发布签核、查询和趋势', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-quality-http-'));
    const bridge = await startBridge(root);
    enablePlugin(bridge.activeRoot);
    const apiRunId = '00000000-0000-4000-8000-000000000001';
    saveApiRun(bridge.activeRoot, passedApiRun(apiRunId));
    try {
      const contract = await jsonRequest(`${bridge.url}/__tb_quality_gates/contract`);
      assert.equal(contract.status, 200);
      assert.equal(contract.data.contract.mode, 'personal-single-user');
      assert.equal(contract.data.contract.teamMode, false);
      assert.ok(contract.data.contract.sourceTypes.includes('perf_run'));

      const preview = await jsonRequest(`${bridge.url}/__tb_quality_gates/preview`, {
        method: 'POST',
        body: JSON.stringify(qualityPlanInput(apiRunId)),
      });
      assert.equal(preview.status, 200, JSON.stringify(preview.data));
      assert.equal(preview.data.plan.items.length, 2);

      const created = await jsonRequest(`${bridge.url}/__tb_quality_gates/plans`, {
        method: 'POST',
        body: JSON.stringify({
          ...qualityPlanInput(apiRunId),
          idempotencyKey: 'quality-http-create',
        }),
      });
      assert.equal(created.status, 201, JSON.stringify(created.data));
      const plan = created.data.plan;
      assert.equal(plan.evaluation.status, 'pending');

      const duplicate = await jsonRequest(`${bridge.url}/__tb_quality_gates/plans`, {
        method: 'POST',
        body: JSON.stringify({
          ...qualityPlanInput(apiRunId),
          idempotencyKey: 'quality-http-create',
        }),
      });
      assert.equal(duplicate.status, 200);
      assert.equal(duplicate.data.duplicate, true);
      assert.equal(duplicate.data.plan.id, plan.id);

      const manual = plan.items.find((item: any) => item.source === 'manual_check');
      const checked = await jsonRequest(
        `${bridge.url}/__tb_quality_gates/plans/${plan.id}/manual-check`,
        {
          method: 'POST',
          body: JSON.stringify({
            itemId: manual.id,
            expectedRevision: plan.revision,
            manualState: 'passed',
            note: '发布说明与回滚步骤已核对',
          }),
        },
      );
      assert.equal(checked.status, 200, JSON.stringify(checked.data));
      assert.equal(checked.data.plan.evaluation.status, 'passed');
      assert.equal(checked.data.plan.evaluation.recommendation, 'hold');

      const evaluated = await jsonRequest(
        `${bridge.url}/__tb_quality_gates/plans/${plan.id}/evaluate`,
        { method: 'POST', body: '{}' },
      );
      assert.equal(evaluated.status, 200, JSON.stringify(evaluated.data));
      assert.equal(evaluated.data.plan.evaluation.status, 'passed');

      const signed = await jsonRequest(
        `${bridge.url}/__tb_quality_gates/plans/${plan.id}/signoff`,
        {
          method: 'POST',
          body: JSON.stringify({
            expectedRevision: checked.data.plan.revision,
            expectedEvaluationDigest: checked.data.plan.evaluation.digest,
            decision: 'approved',
            comment: '已确认可以发布',
            confirmRelease: true,
          }),
        },
      );
      assert.equal(signed.status, 200, JSON.stringify(signed.data));
      assert.equal(signed.data.plan.evaluation.recommendation, 'go');

      const detail = await jsonRequest(`${bridge.url}/__tb_quality_gates/plans/${plan.id}`);
      assert.equal(detail.data.plan.evaluation.signoff.state, 'approved');
      const listed = await jsonRequest(`${bridge.url}/__tb_quality_gates/plans?project=Lantern`);
      assert.equal(listed.data.plans.length, 1);
      assert.equal(listed.data.plans[0].evaluation.recommendation, 'go');
      const trend = await jsonRequest(`${bridge.url}/__tb_quality_gates/trends?project=Lantern`);
      assert.equal(trend.data.trend.total, 1);
      assert.equal(trend.data.trend.byRecommendation.go, 1);
    } finally {
      await bridge.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('插件关闭时健康检查可见，但计划操作被拒绝', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-quality-off-'));
    const bridge = await startBridge(root);
    try {
      const health = await jsonRequest(`${bridge.url}/__tb_quality_gates/health`);
      assert.equal(health.data.enabled, false);
      const blocked = await jsonRequest(`${bridge.url}/__tb_quality_gates/preview`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.data.code, 'QUALITY_GATES_DISABLED');
    } finally {
      await bridge.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
