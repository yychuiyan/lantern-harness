import {
  createNetworkRuleSet,
  evaluateNetworkRequest,
  networkRuleManifest,
  serializeNetworkRuleSet,
} from '../../builtin/oracle/network-mocks.mjs';
import { isAllowedNavigationUrl, normalizeAllowedOrigins } from './navigation-guard.mjs';

const MAX_DECISIONS = 120;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function responseBody(request, response) {
  if (!response || response.body === null || response.body === undefined) return undefined;
  if (request.method() === 'HEAD' || response.status === 204 || response.status === 304) {
    return undefined;
  }
  return typeof response.body === 'string' ? response.body : JSON.stringify(response.body);
}

/**
 * 将网络模拟规则安装到 Playwright context。模拟 handler 在导航守卫之后注册，
 * 因此匹配到的 mock/block 先执行，未命中时 fallback 给导航守卫确认是否允许真实请求。
 */
export function createNetworkSimulationController(context, initialRules = [], options = {}) {
  const allowedOrigins = normalizeAllowedOrigins(options.allowedOrigins || []);
  const onDecision =
    typeof options.onDecision === 'function' ? options.onDecision : () => undefined;
  const onError = typeof options.onError === 'function' ? options.onError : () => undefined;
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  let ruleSet = createNetworkRuleSet(initialRules);
  let handler = null;
  let disposed = false;
  let sequence = 0;
  let operation = Promise.resolve();
  const decisions = [];

  const remember = (entry) => {
    decisions.push(entry);
    if (decisions.length > MAX_DECISIONS) decisions.shift();
    try {
      onDecision({ ...entry });
    } catch {
      // 审计回调失败不能把真实页面请求卡死。
    }
  };

  const handleRoute = async (route) => {
    const request = route.request();
    const headers = await request
      .allHeaders()
      .catch(() => request.headers())
      .catch(() => ({}));
    const decision = evaluateNetworkRequest(ruleSet, {
      method: request.method(),
      url: request.url(),
      resourceType: request.resourceType(),
      headers,
    });
    if (!decision.matchedRuleId) {
      await route.fallback();
      return;
    }
    if (
      request.isNavigationRequest() &&
      allowedOrigins.length &&
      !isAllowedNavigationUrl(request.url(), allowedOrigins)
    ) {
      // 即使规则写了 mock，页面导航也不能绕过允许来源；交给导航守卫统一拦截。
      await route.fallback();
      return;
    }

    const logged = {
      seq: ++sequence,
      at: now().toISOString(),
      action: decision.action,
      simulated: decision.simulated,
      matchedRuleId: decision.matchedRuleId,
      method: decision.request.method,
      url: decision.request.url,
      resourceType: decision.request.resourceType,
      status: decision.response?.status || 0,
    };
    remember(logged);

    if (decision.action === 'mock') {
      const response = decision.response;
      await route.fulfill({
        status: response.status,
        headers: response.headers,
        body: responseBody(request, response),
      });
      return;
    }
    if (decision.action === 'block') {
      await route.abort('blockedbyclient');
      return;
    }
    await route.fallback();
  };

  const routeHandler = (route) => {
    void handleRoute(route).catch((error) => {
      const message = String(error?.message || error).slice(0, 500);
      remember({
        seq: ++sequence,
        at: now().toISOString(),
        action: 'error',
        simulated: true,
        matchedRuleId: '',
        method: route.request().method(),
        url: route.request().url().slice(0, 400),
        resourceType: route.request().resourceType(),
        status: 0,
        error: message,
      });
      try {
        onError(error instanceof Error ? error : new Error(message));
      } catch {
        // 忽略审计 sink 错误。
      }
      void route.abort('failed').catch(() => undefined);
    });
  };

  const install = async () => {
    if (disposed || handler || ruleSet.rules.length === 0) return;
    await context.route('**/*', routeHandler);
    handler = routeHandler;
  };

  const uninstall = async () => {
    if (!handler) return;
    const current = handler;
    handler = null;
    await context.unroute('**/*', current).catch(() => undefined);
  };

  const enqueue = (task) => {
    const next = operation.then(task, task);
    operation = next.catch(() => undefined);
    return next;
  };

  return {
    start: () => enqueue(install),
    update: (rules = []) =>
      enqueue(async () => {
        if (disposed) throw new Error('网络模拟已关闭');
        const next = createNetworkRuleSet(rules);
        ruleSet = next;
        if (ruleSet.rules.length > 0) await install();
        else await uninstall();
        return networkRuleManifest(ruleSet);
      }),
    manifest: () => networkRuleManifest(ruleSet),
    rules: () => serializeNetworkRuleSet(ruleSet),
    decisions: () => decisions.map((entry) => ({ ...entry })),
    dispose: () =>
      enqueue(async () => {
        if (disposed) return;
        disposed = true;
        await uninstall();
      }),
  };
}
