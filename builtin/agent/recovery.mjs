export const RECOVERY_VERSION = 1;

function joined(value) {
  if (!value) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** 把常见运行异常归为有限恢复类别。恢复建议只约束下一步，不代替业务结论。 */
export function classifyRecoverySignal({ name, output, error, previousUrl } = {}) {
  const errorText = joined(error);
  const outputText = joined(output);
  const text = `${errorText}\n${outputText}`;
  const dialogs = Array.isArray(output?.dialogs) ? output.dialogs : [];

  if (dialogs.length) {
    return {
      version: RECOVERY_VERSION,
      code: 'dialog_handled',
      title: '页面对话框已处理',
      instruction: '对话框已按策略处理；先重新获取快照确认页面是否变化，再继续。',
      requiresReobserve: true,
      blocking: false,
    };
  }
  if (
    /login|登录.{0,3}(?:失效|过期)|未登录|请先登录|session\s*expired|unauthorized|\b401\b/i.test(
      text,
    )
  ) {
    return {
      version: RECOVERY_VERSION,
      code: 'login_required',
      title: '需要重新登录',
      instruction: '登录态可能失效。不要重复点击登录；先确认页面并请求人工接管或标记阻塞。',
      requiresReobserve: true,
      blocking: true,
    };
  }
  if (/timeout|timed out|超时|networkidle|waiting for/i.test(errorText)) {
    return {
      version: RECOVERY_VERSION,
      code: 'slow_loading',
      title: '页面加载较慢',
      instruction: '先等待或重新获取快照确认页面状态，不要立即重复原动作；达到预算仍失败则阻塞。',
      requiresReobserve: true,
      blocking: false,
    };
  }
  if (
    previousUrl &&
    output?.url &&
    String(previousUrl).replace(/#.*$/, '') !== String(output.url).replace(/#.*$/, '')
  ) {
    return {
      version: RECOVERY_VERSION,
      code: 'flow_changed',
      title: '页面流程已变化',
      instruction:
        '当前 URL 与上一页面不同。先重新 snapshot 确认是否进入预期分支，再按新页面更新计划。',
      requiresReobserve: true,
      blocking: false,
    };
  }
  if (/ref.*失效|元素不在页面|stale|detached|页面已关闭/i.test(errorText)) {
    return {
      version: RECOVERY_VERSION,
      code: 'stale_observation',
      title: '页面引用已失效',
      instruction: '旧 ref 或页面状态已失效。必须先重新 snapshot，再决定下一步。',
      requiresReobserve: true,
      blocking: false,
    };
  }
  if (output?.count === 0 || /页面上没有可交互元素|empty state|暂无数据/i.test(outputText)) {
    return {
      version: RECOVERY_VERSION,
      code: 'empty_page',
      title: '页面为空或仍在加载',
      instruction: '先等待并重新观察；确认空态属于预期后再判定，否则继续检查或阻塞。',
      requiresReobserve: true,
      blocking: false,
    };
  }
  if (errorText) {
    return {
      version: RECOVERY_VERSION,
      code: 'tool_error',
      title: `${name || '工具'}执行失败`,
      instruction: '记录失败原因后重新观察当前页面；不要原样重复同一动作。',
      requiresReobserve: true,
      blocking: false,
    };
  }
  return null;
}
