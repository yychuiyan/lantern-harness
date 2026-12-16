import { emitCode } from '../uiauto-explorer/emit.mjs';
import { normalizeIr } from '../uiauto-explorer/ir.mjs';

function actionName(event) {
  const raw = String(event.tool || event.title || '');
  return raw.startsWith('case_browser_') ? raw.slice('case_browser_'.length) : raw;
}

function envPlaceholder(kind, index) {
  return `\${LANTERN_${kind}_${index}}`;
}

/**
 * 把人工确认通过的目标运行轨迹整理成脚本 IR。输入正文不进入轨迹；
 * 字面量输入统一转成环境变量占位，避免把账号或敏感数据写进脚本。
 */
export function buildRunTrajectory(run, options = {}) {
  const confirmedStatus = String(run?.confirmed?.status || '');
  if (run?.status !== 'confirmed' || confirmedStatus !== '通过') {
    throw Object.assign(new Error('只有人工确认通过的任务可以转换为脚本'), { statusCode: 409 });
  }
  const target = options.target === 'python' ? 'python' : 'ts';
  const locatorByRef = new Map();
  for (const event of Array.isArray(run.events) ? run.events : []) {
    if (event.type === 'locator' && event.ref && event.recommended) {
      locatorByRef.set(String(event.ref), event.recommended);
    }
  }
  const steps = [];
  const skipped = [];
  let inputSeq = 0;
  let valueSeq = 0;
  let gotoCount = 0;
  for (const event of Array.isArray(run.events) ? run.events : []) {
    if (event.type !== 'tool' || event.status !== 'done') continue;
    const action = actionName(event);
    if (!action || ['locator_probe', 'screenshot', 'console', 'network'].includes(action)) continue;
    if (action === 'open') {
      if (gotoCount === 0 || event.url) {
        steps.push({ action: 'goto', url: event.url || run.target?.url || '' });
        gotoCount += 1;
      }
      continue;
    }
    if (action === 'wait') {
      steps.push({
        action: 'wait',
        ...(event.textTemplate ? { text: event.textTemplate } : {}),
        ...(Number(event.ms) > 0 ? { ms: Number(event.ms) } : {}),
        note: String(event.detail || '等待页面'),
      });
      continue;
    }
    const locator = event.ref ? locatorByRef.get(String(event.ref)) : null;
    if (['click', 'fill', 'select', 'hover'].includes(action) && !locator) {
      skipped.push({ action, ref: event.ref || '', reason: '缺少唯一语义定位器' });
      continue;
    }
    if (action === 'click' || action === 'hover') {
      steps.push({ action, locator, note: String(event.detail || '') });
    } else if (action === 'fill') {
      inputSeq += 1;
      steps.push({
        action: 'fill',
        locator,
        value: event.textTemplate || envPlaceholder('INPUT', inputSeq),
        note: String(event.detail || ''),
      });
    } else if (action === 'select') {
      valueSeq += 1;
      steps.push({
        action: 'select',
        locator,
        value: event.valueTemplate || envPlaceholder('SELECT', valueSeq),
        note: String(event.detail || ''),
      });
    } else if (action === 'press') {
      steps.push({
        action: 'press',
        ...(locator ? { locator } : {}),
        key: event.key || 'Enter',
        note: String(event.detail || ''),
      });
    } else if (action === 'expect') {
      if (!locator) {
        skipped.push({ action, ref: event.ref || '', reason: '断言缺少唯一语义定位器' });
        continue;
      }
      steps.push({
        action: 'expect',
        locator,
        ...(event.textTemplate ? { text: event.textTemplate } : {}),
        state: event.state === 'hidden' ? 'hidden' : 'visible',
        note: String(event.detail || ''),
      });
    }
  }

  const warnings = [];
  if (!steps.some((step) => step.action === 'expect' || step.action === 'expectUrl')) {
    warnings.push('轨迹中没有可转换为脚本的显式断言，请补充业务断言');
  }
  if (skipped.length) {
    warnings.push(`有 ${skipped.length} 个动作因缺少唯一定位器未写入脚本`);
  }
  const ir = normalizeIr({
    title: run.goal?.title || run.case?.title || 'Agent 成功轨迹',
    target,
    baseURL: run.target?.url || '',
    source: run.goal?.text || '',
    steps,
  });
  const emitted = emitCode(ir, target);
  return {
    runId: run.id,
    title: ir.title,
    target,
    ir,
    code: emitted.code,
    filename: emitted.filename,
    warnings,
    skipped,
  };
}
