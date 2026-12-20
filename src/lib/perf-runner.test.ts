import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';

import {
  normalizePerfScenario,
  perfRunnerContractSummary,
  PERF_RUNNER_LIMITS,
} from '../../builtin/perf-runner/contracts.mjs';
import { executePerfScenario } from '../../builtin/perf-runner/engine.mjs';
import { finalizePerfResult } from '../../builtin/perf-runner/metrics.mjs';

async function listen(handler: http.RequestListener): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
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

function scenario(baseURL: string, overrides: Record<string, unknown> = {}) {
  return {
    name: '固定并发测试',
    baseURL,
    target: { method: 'GET', url: '/health' },
    load: {
      concurrency: 1,
      durationSeconds: 1,
      rampUpSeconds: 0,
      maxRequests: 1,
    },
    thresholds: [{ type: 'completedRequests', operator: 'greater_than_or_equal', value: 1 }],
    ...overrides,
  };
}

describe('性能测试契约与指标', () => {
  it('规范化固定并发场景并拒绝危险或无效参数', () => {
    const normalized = normalizePerfScenario({
      name: '健康接口',
      baseURL: 'http://127.0.0.1:3000/api',
      target: {
        method: 'get',
        url: 'health',
        headers: { Authorization: 'Bearer {{env:API_TOKEN}}' },
        expectedStatuses: [200, 204],
      },
      load: { concurrency: 5, durationSeconds: 10, rampUpSeconds: 2, maxRequests: 1000 },
      thresholds: [{ type: 'p95LatencyMs', operator: 'less_than', value: 500 }],
    });
    assert.equal(normalized.contractVersion, 1);
    assert.equal(normalized.target.method, 'GET');
    assert.deepEqual(normalized.allowedOrigins, ['http://127.0.0.1:3000']);
    assert.deepEqual(normalized.expectedStatuses, [200, 204]);
    assert.equal(normalized.load.concurrency, 5);
    assert.ok(perfRunnerContractSummary().metricNames.includes('totalBytes'));
    assert.ok(perfRunnerContractSummary().metricNames.includes('statusCodes'));

    assert.throws(
      () =>
        normalizePerfScenario({
          ...scenario('http://127.0.0.1:3000'),
          thresholds: [],
        }),
      /thresholds/,
    );
    assert.throws(
      () =>
        normalizePerfScenario({
          ...scenario('http://127.0.0.1:3000'),
          load: {
            concurrency: 101,
            durationSeconds: 1,
            rampUpSeconds: 0,
            maxRequests: 1,
          },
        }),
      /concurrency/,
    );
    assert.throws(
      () =>
        normalizePerfScenario({
          ...scenario('http://127.0.0.1:3000'),
          thresholds: [{ type: 'errorRate', value: 2 }],
        }),
      /0–1 比例/,
    );
    assert.throws(
      () =>
        normalizePerfScenario({
          ...scenario('http://127.0.0.1:3000'),
          target: {
            url: '/health',
            headers: { Authorization: 'Bearer literal-secret' },
          },
        }),
      /敏感请求头 Authorization/,
    );
  });

  it('计算吞吐、延迟分位与确定性阈值', () => {
    const result = finalizePerfResult({
      latencies: [1, 2, 3, 4, 100],
      startedRequests: 5,
      successfulRequests: 4,
      failedRequests: 1,
      abortedRequests: 0,
      statusCodes: new Map([
        ['200', 4],
        ['500', 1],
      ]),
      errors: new Map([['unexpected_status_500', 1]]),
      totalBytes: 1000,
      durationMs: 1000,
      thresholds: [
        { type: 'errorRate', operator: 'less_than_or_equal', value: 0.2 },
        { type: 'p95LatencyMs', operator: 'less_than', value: 50 },
        { type: 'requestsPerSecond', operator: 'greater_than_or_equal', value: 5 },
      ],
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.metrics.completedRequests, 5);
    assert.equal(result.metrics.requestsPerSecond, 5);
    assert.equal(result.metrics.bytesPerSecond, 1000);
    assert.equal(result.metrics.successRate, 0.8);
    assert.equal(result.metrics.errorRate, 0.2);
    assert.equal(result.metrics.p50LatencyMs, 3);
    assert.equal(result.metrics.p95LatencyMs, 100);
    assert.deepEqual(
      result.thresholds.map((item: any) => item.passed),
      [true, false, true],
    );
    assert.equal(result.metrics.statusCodes['500'], 1);
    assert.equal(result.metrics.errors.unexpected_status_500, 1);
  });
});

describe('原生 HTTP 性能执行器', () => {
  it('按固定并发、ramp-up 和请求上限执行并汇总结果', async () => {
    let active = 0;
    let maxActive = 0;
    const service = await listen((_request, response) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      setTimeout(() => {
        active -= 1;
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ ok: true }));
      }, 40);
    });
    try {
      const result = await executePerfScenario(
        scenario(service.url, {
          load: { concurrency: 3, durationSeconds: 1, rampUpSeconds: 0.15, maxRequests: 9 },
          thresholds: [
            { type: 'completedRequests', operator: 'equals', value: 9 },
            { type: 'errorRate', operator: 'equals', value: 0 },
          ],
        }),
      );
      assert.equal(result.status, 'passed', JSON.stringify(result, null, 2));
      assert.equal(result.metrics.startedRequests, 9);
      assert.equal(result.metrics.completedRequests, 9);
      assert.equal(result.metrics.successfulRequests, 9);
      assert.ok(maxActive > 1 && maxActive <= 3, `实际并发 ${maxActive}`);
      assert.ok(result.metrics.totalBytes > 0);
      assert.ok(result.metrics.p95LatencyMs >= 1);
      assert.deepEqual(
        result.thresholds.map((item: any) => item.passed),
        [true, true],
      );
    } finally {
      await service.close();
    }
  });

  it('按预期状态码判定成功，并把响应读取限制在 64KB', async () => {
    const service = await listen((request, response) => {
      if (request.url === '/unavailable') {
        response.statusCode = 503;
        response.end('unavailable');
        return;
      }
      response.end(Buffer.alloc(90 * 1024, 'x'));
    });
    try {
      const failed = await executePerfScenario(
        scenario(service.url, { target: { url: '/unavailable' } }),
      );
      assert.equal(failed.status, 'failed');
      assert.equal(failed.metrics.failedRequests, 1);
      assert.equal(failed.metrics.statusCodes['503'], 1);
      assert.equal(failed.metrics.errors.unexpected_status_503, 1);

      const allowed = await executePerfScenario(
        scenario(service.url, {
          target: { url: '/unavailable' },
          expectedStatuses: [503],
        }),
      );
      assert.equal(allowed.status, 'passed');
      assert.equal(allowed.metrics.successfulRequests, 1);

      const capped = await executePerfScenario(
        scenario(service.url, { target: { url: '/large' } }),
      );
      assert.equal(capped.status, 'passed');
      assert.equal(capped.metrics.totalBytes, PERF_RUNNER_LIMITS.maxResponseBytes);
    } finally {
      await service.close();
    }
  });

  it('跟随重定向时仍校验目标 origin，未授权跳转记为失败', async () => {
    const other = await listen((_request, response) => {
      response.end('should not be requested');
    });
    const redirector = await listen((_request, response) => {
      response.statusCode = 302;
      response.setHeader('Location', `${other.url}/escaped`);
      response.end();
    });
    try {
      const result = await executePerfScenario(
        scenario(redirector.url, {
          target: { url: '/redirect', followRedirects: true, maxRedirects: 3 },
        }),
      );
      assert.equal(result.status, 'failed');
      assert.equal(result.metrics.failedRequests, 1);
      assert.equal(result.metrics.errors.API_ORIGIN_NOT_ALLOWED, 1);
    } finally {
      await redirector.close();
      await other.close();
    }
  });

  it('收尾期限会中止仍未完成的请求，不能把被截断的运行判为通过', async () => {
    const service = await listen((_request, _response) => {
      // 故意不响应，验证持续时长加 2 秒收尾上限。
    });
    try {
      const result = await executePerfScenario(
        scenario(service.url, {
          target: { url: '/slow', timeoutMs: 30_000 },
          load: { concurrency: 1, durationSeconds: 1, rampUpSeconds: 0, maxRequests: 10 },
        }),
      );
      assert.equal(result.status, 'failed');
      assert.equal(result.metrics.abortedRequests, 1);
      assert.equal(result.metrics.failedRequests, 0);
      assert.ok(result.metrics.durationMs >= 2900 && result.metrics.durationMs < 5000);
    } finally {
      await service.close();
    }
  });

  it('取消会中止在途请求并保留已开始与已中止计数', async () => {
    const service = await listen((_request, _response) => {
      // 故意不响应，等待取消信号中止 fetch。
    });
    try {
      const controller = new AbortController();
      const running = executePerfScenario(
        scenario(service.url, {
          target: { url: '/slow', timeoutMs: 30_000 },
          load: { concurrency: 2, durationSeconds: 10, rampUpSeconds: 0, maxRequests: 100 },
        }),
        { signal: controller.signal },
      );
      setTimeout(() => {
        controller.abort(Object.assign(new Error('停止压测'), { code: 'PERF_RUN_CANCELLED' }));
      }, 80);
      await assert.rejects(running, (error: any) => {
        assert.equal(error.code, 'PERF_RUN_CANCELLED');
        assert.equal(error.partialResult?.status, 'cancelled');
        assert.ok(error.partialResult.metrics.startedRequests >= 1);
        assert.ok(error.partialResult.metrics.abortedRequests >= 1);
        return true;
      });
    } finally {
      await service.close();
    }
  });
});
