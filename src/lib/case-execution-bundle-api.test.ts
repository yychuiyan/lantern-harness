import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import connect from 'connect';
import JSZip from 'jszip';
import { after, before, describe, it } from 'node:test';

import { __resetSpaceContext, setActiveRoot } from '../../builtin/session/space-context.mjs';
import { spaceConfigFile, spaceLocalFile } from '../../builtin/session/space-layout.mjs';
import { lhCaseExecutionPlugin } from '../../lh-plugins/lh-case-execution.mjs';

let root = '';
let base = '';
let server: http.Server;
const runId = 'run-bundle-api';

function writeConfig() {
  const defaults = spaceConfigFile(root, 'app.defaults.json');
  fs.mkdirSync(path.dirname(defaults), { recursive: true });
  fs.writeFileSync(
    defaults,
    JSON.stringify({
      version: 1,
      plugins: { caseExecution: true },
      model: { activeId: '', providers: [] },
    }),
  );
  const local = spaceLocalFile(root, 'app.config.json');
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, JSON.stringify({ version: 1, plugins: { caseExecution: true } }));
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-bundle-api-'));
  __resetSpaceContext();
  setActiveRoot(root);
  writeConfig();
  const runDirectory = path.join(root, '.lantern', 'local', 'case-execution', 'runs');
  const shots = path.join(root, '.lantern', 'local', 'case-execution', 'shots', runId);
  fs.mkdirSync(runDirectory, { recursive: true });
  fs.mkdirSync(shots, { recursive: true });
  fs.writeFileSync(path.join(shots, '01-demo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(
    path.join(runDirectory, `${runId}.json`),
    JSON.stringify({
      version: 1,
      id: runId,
      kind: 'goal',
      goal: { title: 'Bundle API', text: '导出证据包', acceptanceCriteria: [] },
      target: {
        url: 'https://shop.example.test/orders?token=abc123',
        authPath: '/private/auth.json',
      },
      status: 'awaiting_confirmation',
      seq: 3,
      events: [
        {
          seq: 1,
          at: '2026-12-16T10:00:00.000Z',
          type: 'model',
          title: '模型第 1 轮',
          latencyMs: 100,
          inputTokens: 80,
          outputTokens: 20,
          estimatedCost: 0.001,
        },
        {
          seq: 2,
          at: '2026-12-16T10:00:01.000Z',
          type: 'tool',
          title: 'case_browser_open',
          status: 'done',
          stepId: 'step_0001',
          durationMs: 120,
        },
        {
          seq: 3,
          at: '2026-12-16T10:00:01.500Z',
          type: 'screenshot',
          title: '失败截图',
          stepId: 'step_0001',
          url: `/__tb_case_run/runs/${runId}/shots/01-demo.png`,
        },
        {
          seq: 4,
          at: '2026-12-16T10:00:02.000Z',
          type: 'assertion',
          title: 'case_browser_expect',
          status: 'passed',
          stepId: 'step_0001',
        },
        { seq: 5, at: '2026-12-16T10:00:03.000Z', type: 'result', title: '执行完成' },
      ],
      result: { status: '不通过' },
      evidenceAssessment: { sufficient: true },
      fixtureIds: ['fxl_1'],
      createdAt: '2026-12-16T10:00:00.000Z',
      updatedAt: '2026-12-16T10:00:02.000Z',
    }),
  );
  const app = connect();
  const configure = lhCaseExecutionPlugin().configureServer as unknown as (server: {
    config: { root: string };
    middlewares: connect.Server;
  }) => void;
  configure({ config: { root }, middlewares: app });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  base = `http://127.0.0.1:${address.port}/__tb_case_run`;
});

after(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  __resetSpaceContext();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Case Execution Run Bundle API', () => {
  it('创建、列出、读取并下载脱敏 ZIP，默认排除截图', async () => {
    const exportedResponse = await fetch(`${base}/runs/${runId}/bundles`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ includeScreenshots: false }),
    });
    const exported = await exportedResponse.json();
    assert.equal(exportedResponse.status, 200, JSON.stringify(exported));
    assert.equal(exported.bundle.bundleVersion, 2);
    assert.equal(exported.bundle.diagnostics.failure.category, 'product_defect');
    assert.equal(exported.bundle.diagnostics.usage.inputTokens, 80);
    assert.equal(exported.bundle.diagnostics.usage.outputTokens, 20);
    assert.equal(JSON.stringify(exported.bundle).includes('abc123'), false);
    assert.equal(JSON.stringify(exported.bundle).includes('auth.json'), false);

    const listed = await (await fetch(`${base}/runs/${runId}/bundles`)).json();
    assert.equal(listed.bundles[0].bundleId, exported.bundleId);
    const loaded = await (await fetch(`${base}/runs/${runId}/bundles/${exported.bundleId}`)).json();
    assert.equal(loaded.bundle.checksum.algorithm, 'sha256');
    assert.equal(loaded.bundle.steps[0].stepId, 'step_0001');

    const runFile = path.join(root, '.lantern', 'local', 'case-execution', 'runs', `${runId}.json`);
    const changed = JSON.parse(fs.readFileSync(runFile, 'utf8'));
    changed.events[1] = { ...changed.events[1], status: 'error', detail: '定位失败' };
    changed.events[3] = { ...changed.events[3], status: 'failed' };
    fs.writeFileSync(runFile, JSON.stringify(changed));
    const current = await (
      await fetch(`${base}/runs/${runId}/bundles`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ includeScreenshots: false }),
      })
    ).json();
    const diff = await (
      await fetch(`${base}/bundles/diff`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseRunId: runId,
          baseBundleId: exported.bundleId,
          currentRunId: runId,
          currentBundleId: current.bundleId,
        }),
      })
    ).json();
    assert.equal(diff.ok, true, JSON.stringify(diff));
    assert.equal(diff.diff.summary.changed, 1);
    assert.equal(diff.diff.firstDivergence.stepId, 'step_0001');
    const trend = await (await fetch(`${base}/bundles/trend?limit=20`)).json();
    assert.equal(trend.trend.totals.runs, 2);
    const replay = await (
      await fetch(
        `${base}/runs/${runId}/bundles/${current.bundleId}/replay-preview?stepId=step_0001`,
      )
    ).json();
    assert.equal(replay.preview.executable, false);
    assert.equal(replay.preview.target.status, 'error');
    const replayDenied = await fetch(`${base}/runs/${runId}/bundles/${current.bundleId}/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        stepId: 'step_0001',
        idempotencyKey: 'replay-api-1',
      }),
    });
    assert.equal(replayDenied.status, 428);
    assert.match((await replayDenied.json()).error, /重新准备夹具/);

    const resources = await (
      await fetch(
        `${base}/runs/${runId}/bundles/${current.bundleId}/resources?kind=run-record&offset=0&limit=1`,
      )
    ).json();
    assert.equal(resources.total, 1);
    const chunk = await (
      await fetch(
        `${base}/runs/${runId}/bundles/${current.bundleId}/resources/run-record?offset=0&maxBytes=80`,
      )
    ).json();
    assert.equal(chunk.truncated, true);
    assert.equal(chunk.content.includes('auth.json'), false);

    const download = await fetch(`${base}${exported.downloadUrl.replace('/__tb_case_run', '')}`);
    assert.equal(download.headers.get('content-type'), 'application/zip');
    const zip = await JSZip.loadAsync(Buffer.from(await download.arrayBuffer()));
    assert.ok(zip.file('bundle.json'));
    assert.ok(zip.file('manifest.json'));
    assert.equal(
      Object.keys(zip.files).some((name) => name.includes('resources/screenshot/')),
      false,
    );
  });
});
