import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';

import { executePerfScenario } from '../../builtin/perf-runner/engine.mjs';
import { importPerfProject } from '../../builtin/perf-runner/importers.mjs';

async function listen(
  handler: http.RequestListener,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe('性能执行扩展', () => {
  it('按 VU 顺序执行多步骤业务流并统计步骤指标与时间序列', async () => {
    const service = await listen((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/login') {
        response.end(JSON.stringify({ token: 'flow-token' }));
        return;
      }
      if (request.url === '/items/flow-token') {
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ ok: false }));
    });
    try {
      const result = await executePerfScenario({
        name: '登录并读取',
        baseURL: service.url,
        steps: [
          {
            id: 'login',
            name: '登录',
            method: 'POST',
            url: '/login',
            body: { account: 'demo' },
            assertions: [{ type: 'status', operator: 'equals', expected: 200 }],
            extract: { token: '$.token' },
          },
          {
            id: 'read',
            name: '读取列表',
            method: 'GET',
            url: '/items/{{token}}',
            assertions: [
              { type: 'status', operator: 'equals', expected: 200 },
              { type: 'json', path: '$.ok', operator: 'equals', expected: true },
            ],
          },
        ],
        load: {
          concurrency: 1,
          durationSeconds: 1,
          rampUpSeconds: 0,
          maxRequests: 4,
        },
        thresholds: [
          { type: 'completedRequests', operator: 'equals', value: 4 },
          { type: 'errorRate', operator: 'equals', value: 0 },
        ],
      });
      assert.equal(result.status, 'passed', JSON.stringify(result, null, 2));
      assert.equal(result.metrics.startedRequests, 4);
      assert.equal(result.stepMetrics.length, 2);
      assert.equal(result.stepMetrics[0].id, 'login');
      assert.equal(result.stepMetrics[1].requests, 2);
      assert.ok(result.timeSeries.length >= 1);
      assert.equal(result.timeSeries.at(-1).completedRequests, 4);
      assert.equal(result.monitoring.enabled, false);
    } finally {
      await service.close();
    }
  });

  it('向显式监控 webhook 发送脱敏摘要并拒绝把投递失败当作通过', async () => {
    const service = await listen((_request, response) => {
      response.end('ok');
    });
    const deliveries: Array<{ token: string; body: string }> = [];
    const monitor = await listen(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      deliveries.push({
        token: String(request.headers['x-monitor-token'] || ''),
        body: Buffer.concat(chunks).toString('utf8'),
      });
      response.statusCode = 204;
      response.end();
    });
    try {
      const result = await executePerfScenario(
        {
          name: '监控联动',
          baseURL: service.url,
          target: { method: 'GET', url: '/health' },
          load: {
            concurrency: 1,
            durationSeconds: 1,
            rampUpSeconds: 0,
            maxRequests: 1,
          },
          thresholds: [{ type: 'completedRequests', operator: 'greater_than_or_equal', value: 1 }],
          monitoring: [
            {
              url: monitor.url,
              headers: { 'X-Monitor-Token': '{{env:MONITOR_TOKEN}}' },
              sampleIntervalMs: 500,
            },
          ],
        },
        { environment: { MONITOR_TOKEN: 'local-monitor-secret' } },
      );
      assert.equal(result.status, 'passed');
      assert.ok(result.monitoring.deliveries >= 1);
      assert.ok(deliveries.length >= 1);
      assert.equal(deliveries[0].token, 'local-monitor-secret');
      assert.equal(JSON.parse(deliveries[0].body).type, 'lantern.perf.sample');
      assert.equal(deliveries[0].body.includes('local-monitor-secret'), false);

      await monitor.close();
      const failed = await executePerfScenario({
        name: '监控失败',
        baseURL: service.url,
        target: { method: 'GET', url: '/health' },
        load: {
          concurrency: 1,
          durationSeconds: 1,
          rampUpSeconds: 0,
          maxRequests: 1,
        },
        thresholds: [{ type: 'completedRequests', operator: 'greater_than_or_equal', value: 1 }],
        monitoring: [{ url: monitor.url, sampleIntervalMs: 500 }],
      });
      assert.equal(failed.status, 'failed');
      assert.ok((failed.monitoringErrors || 0) >= 1);
    } finally {
      await service.close();
      await monitor.close().catch(() => {});
    }
  });
});

describe('k6 / JMeter / Locust 受控导入', () => {
  it('只解析 k6 静态请求、选项和阈值，不执行来源脚本', () => {
    const imported = importPerfProject({
      format: 'k6',
      source: `
        import http from 'k6/http';
        export const options = {
          vus: 3,
          duration: '5s',
          thresholds: {
            http_req_failed: ['rate<0.01'],
            http_req_duration: ['p(95)<500'],
          },
        };
        export default function () {
          http.get('https://api.example.test/health', {
            headers: { Authorization: 'Bearer literal-secret' },
          });
          http.post('https://api.example.test/items', { name: 'demo' });
        }
      `,
    });
    assert.equal(imported.format, 'k6');
    assert.equal(imported.executed, false);
    assert.equal(imported.scenario.load.concurrency, 3);
    assert.equal(imported.scenario.load.durationSeconds, 5);
    assert.equal(imported.scenario.steps.length, 2);
    assert.equal(imported.scenario.steps[0].headers.Authorization, 'Bearer {{env:IMPORTED_TOKEN}}');
    assert.ok(imported.scenario.thresholds.some((item: any) => item.type === 'p95LatencyMs'));
    assert.ok(imported.warnings.some((item: string) => item.includes('明文值')));
  });

  it('解析 JMeter HTTP 采样器、线程组和 HeaderManager', () => {
    const imported = importPerfProject({
      format: 'jmeter',
      baseURL: 'https://jmeter.example.test',
      source: `
        <jmeterTestPlan version="1.2">
          <TestPlan testname="订单冒烟" />
          <ThreadGroup>
            <stringProp name="ThreadGroup.num_threads">4</stringProp>
            <stringProp name="ThreadGroup.ramp_time">1000</stringProp>
            <stringProp name="ThreadGroup.duration">12</stringProp>
          </ThreadGroup>
          <HeaderManager>
            <stringProp name="Header.name">Authorization</stringProp>
            <stringProp name="Header.value">Bearer literal-secret</stringProp>
          </HeaderManager>
          <HTTPSamplerProxy testname="查询订单">
            <stringProp name="HTTPSampler.domain">jmeter.example.test</stringProp>
            <stringProp name="HTTPSampler.protocol">https</stringProp>
            <stringProp name="HTTPSampler.path">/orders</stringProp>
            <stringProp name="HTTPSampler.method">GET</stringProp>
          </HTTPSamplerProxy>
        </jmeterTestPlan>
      `,
    });
    assert.equal(imported.format, 'jmeter');
    assert.equal(imported.scenario.name, '订单冒烟');
    assert.equal(imported.scenario.load.concurrency, 4);
    assert.equal(imported.scenario.load.durationSeconds, 12);
    assert.equal(imported.scenario.steps[0].url, '/orders');
    assert.equal(imported.scenario.steps[0].headers.Authorization, 'Bearer {{env:IMPORTED_TOKEN}}');
  });

  it('解析 Locust 静态客户端调用并明确动态能力未导入', () => {
    const imported = importPerfProject({
      format: 'locust',
      baseURL: 'https://locust.example.test',
      concurrency: 2,
      durationSeconds: 8,
      source: `
        from locust import HttpUser, task
        class User(HttpUser):
            host = "https://locust.example.test"
            @task
            def browse(self):
                self.client.get("/home")
                self.client.post("/cart", json={"sku": "A1"})
      `,
    });
    assert.equal(imported.format, 'locust');
    assert.equal(imported.scenario.steps.length, 2);
    assert.equal(imported.scenario.load.concurrency, 2);
    assert.equal(imported.scenario.load.durationSeconds, 8);
    assert.ok(imported.warnings.some((item: string) => item.includes('动态请求体')));
    assert.ok(imported.warnings.some((item: string) => item.includes('不会导入')));
  });
});
