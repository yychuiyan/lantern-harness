import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createNetworkRuleSet,
  evaluateNetworkRequest,
  networkRuleManifest,
  serializeNetworkRuleSet,
} from '../../builtin/oracle/network-mocks.mjs';

describe('网络拦截与模拟规则', () => {
  it('按顺序首个命中，模拟响应始终带 simulated 与规则 ID', () => {
    const rules = createNetworkRuleSet([
      {
        id: 'mock-paid-order',
        label: '模拟已支付订单',
        match: {
          method: 'GET',
          resourceType: 'fetch',
          urlPattern: 'https://api.example.test/orders/*',
        },
        action: 'mock',
        response: {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: { status: 'paid' },
        },
      },
      {
        id: 'block-write',
        match: { method: 'POST', urlPattern: 'https://api.example.test/*' },
        action: 'block',
      },
    ]);
    const matched = evaluateNetworkRequest(rules, {
      method: 'GET',
      resourceType: 'fetch',
      url: 'https://api.example.test/orders/ORD-1',
    });
    assert.equal(matched.action, 'mock');
    assert.equal(matched.simulated, true);
    assert.equal(matched.matchedRuleId, 'mock-paid-order');
    assert.deepEqual(matched.response.body, { status: 'paid' });

    const blocked = evaluateNetworkRequest(rules, {
      method: 'POST',
      resourceType: 'fetch',
      url: 'https://api.example.test/orders/ORD-1',
    });
    assert.equal(blocked.action, 'block');
    assert.equal(blocked.simulated, true);
    assert.equal(blocked.response.status, 403);

    const untouched = evaluateNetworkRequest(rules, {
      method: 'GET',
      resourceType: 'image',
      url: 'https://static.example.test/logo.png',
    });
    assert.equal(untouched.action, 'passthrough');
    assert.equal(untouched.simulated, false);
  });

  it('审计记录脱敏 Cookie、Authorization 和敏感查询参数', () => {
    const rules = createNetworkRuleSet([]);
    const result = evaluateNetworkRequest(rules, {
      method: 'GET',
      url: 'https://user:pass@api.example.test/orders?token=abc123&page=2#detail',
      headers: {
        Authorization: 'Bearer secret-value',
        Cookie: 'sid=secret-cookie',
        'X-Trace-Id': 'trace-1',
      },
    });
    assert.equal(result.request.url.includes('abc123'), false);
    assert.equal(result.request.url.includes('user:pass'), false);
    assert.equal(result.request.url.includes('page=2'), true);
    assert.equal(result.request.url.includes('#detail'), false);
    assert.equal(result.audit.headers.authorization, '[REDACTED]');
    assert.equal(result.audit.headers.cookie, '[REDACTED]');
    assert.equal(result.audit.headers['x-trace-id'], 'trace-1');
  });

  it('规则清单显式标记存在模拟场景，并拒绝重复 ID', () => {
    const rules = createNetworkRuleSet([
      {
        id: 'mock-delay',
        match: { urlPattern: 'https://api.example.test/slow*' },
        action: 'mock',
        response: { body: [] },
      },
    ]);
    const manifest = networkRuleManifest(rules);
    assert.equal(manifest.simulated, true);
    assert.equal(manifest.counts.mock, 1);
    assert.equal(manifest.rules[0].urlPattern, 'https://api.example.test/slow*');
    assert.throws(
      () =>
        createNetworkRuleSet([
          { id: 'same', match: { urlPattern: 'https://a.test/*' }, action: 'block' },
          { id: 'same', match: { urlPattern: 'https://b.test/*' }, action: 'block' },
        ]),
      /规则 ID 重复/,
    );
  });

  it('规则集可序列化后重新编译，恢复时不依赖内存正则对象', () => {
    const first = createNetworkRuleSet([
      {
        id: 'mock-order',
        match: {
          method: 'GET',
          resourceType: 'fetch',
          urlPattern: 'https://api.example.test/orders/*',
        },
        action: 'mock',
        response: { status: 200, body: { status: 'paid' } },
      },
    ]);
    const serialized = serializeNetworkRuleSet(first);
    const roundTrip = createNetworkRuleSet(JSON.parse(JSON.stringify(serialized)));
    const request = {
      method: 'GET',
      resourceType: 'fetch',
      url: 'https://api.example.test/orders/ORD-1',
    };
    assert.deepEqual(
      evaluateNetworkRequest(roundTrip, request),
      evaluateNetworkRequest(first, request),
    );
    assert.equal(roundTrip.rules[0].response.headers['content-type'].includes('json'), true);
  });
});
