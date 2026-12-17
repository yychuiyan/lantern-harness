/**
 * 多文件出码：主用例 + 按页面拆出的 page object（+ 可选的登录态 fixture、config 补丁建议）。
 *
 * 为什么要拆：一条用例往往要同时改 spec、页面对象、fixture。
 * 只写一个文件的话，用户还得手工把重复的定位器抽出去。
 *
 * 约定：
 * - 导航（goto / wait / 截图 / URL 断言）留在 spec 里，元素操作进 page object。
 * - page object 按 goto 的 URL 分段：/login → LoginPage，/ → HomePage。
 * - 定位器文本是中文时方法名退化到角色名（clickButton），重名再加序号。
 */
import path from 'node:path';

import { emitCode } from './emit.mjs';
import { locatorCode as tsLocator, locatorPlanCode, valueCode as tsValue } from './emit-ts.mjs';
import { locatorCode as pyLocator, valueCode as pyValue } from './emit-python.mjs';
import { DEFAULT_TEST_TAG, normalizeIr, normalizeTag, pythonFunctionName, slugify } from './ir.mjs';
import { locatorAlternativePlan } from './locator-metadata.mjs';
import {
  renderSelfHealModule,
  renderSelfHealPythonModule,
  SELF_HEAL_HELPER_BASENAME,
} from './self-heal.mjs';

const q = (value) => JSON.stringify(String(value ?? ''));

function pyLiteral(value) {
  if (value == null) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'None';
  if (typeof value === 'string') return q(value);
  if (Array.isArray(value)) return `[${value.map(pyLiteral).join(', ')}]`;
  if (typeof value === 'object') {
    return `{${Object.entries(value)
      .map(([key, item]) => `${q(key)}: ${pyLiteral(item)}`)
      .join(', ')}}`;
  }
  return 'None';
}

/** 元素操作（进 page object）；导航类动作留在 spec */
const ELEMENT_ACTIONS = new Set(['click', 'fill', 'select', 'press', 'hover', 'expect']);

function pascal(text) {
  const ascii = String(text ?? '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim();
  if (!ascii) return '';
  return ascii
    .split(/\s+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function snake(text) {
  return String(text ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

/** `/cart/list?x=1` → `CartListPage`；`/` → `HomePage` */
export function pageNameFor(url) {
  const clean = String(url ?? '')
    .split('#')[0]
    .split('?')[0]
    .replace(/^https?:\/\/[^/]+/i, '');
  const base = pascal(clean);
  return `${base || 'Home'}Page`;
}

const KIND_HINT = {
  testid: 'TestId',
  role: 'Role',
  label: 'Label',
  placeholder: 'Placeholder',
  text: 'Text',
  attr: 'ByAttr',
  css: 'Locator',
};

/** 页面内方法名：优先用定位器文本，退化到角色 / 类型 */
function methodBase(step) {
  const locator = step.locator ?? {};
  const hint =
    pascal(locator.value) ||
    pascal(locator.name) ||
    pascal(locator.role) ||
    pascal(locator.attr) ||
    KIND_HINT[locator.kind] ||
    '';
  const action = step.action;
  const tail = hint || 'Element';
  return `${action}${tail.charAt(0).toUpperCase()}${tail.slice(1)}`;
}

function uniqueName(base, used) {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let index = 2;
  while (used.has(`${base}${index}`)) index += 1;
  const next = `${base}${index}`;
  used.add(next);
  return next;
}

/**
 * 把 IR 的步骤分组：每个 goto 开一段，段内元素操作归到该页面的 page object。
 * 第一段没有 goto 时算「首页」。
 */
export function splitPages(ir) {
  const segments = [];
  let current = { url: '', steps: [] };
  for (const step of ir.steps) {
    if (step.action === 'goto') {
      if (current.steps.length || current.url) segments.push(current);
      current = { url: String(step.url ?? '/'), steps: [] };
      continue;
    }
    current.steps.push(step);
  }
  if (current.steps.length || current.url) segments.push(current);
  if (!segments.length) segments.push({ url: '/', steps: [] });

  const pages = [];
  const usedPageNames = new Set();
  for (const segment of segments) {
    const methods = [];
    const used = new Set();
    for (const step of segment.steps) {
      if (!ELEMENT_ACTIONS.has(step.action) || !step.locator) continue;
      methods.push({
        step,
        name: uniqueName(methodBase(step), used),
        irIndex: ir.steps.indexOf(step),
      });
    }
    if (!methods.length) continue;
    const name = uniqueName(pageNameFor(segment.url), usedPageNames);
    pages.push({ name, url: segment.url, methods });
  }
  return pages;
}

/** 页面名 → spec 里的变量名：LoginPage → loginPage */
function varName(pageName) {
  return `${pageName.charAt(0).toLowerCase()}${pageName.slice(1)}`;
}

function tsMethod(method, index) {
  const { step, name } = method;
  const target = tsLocator(step.locator, 'this.page');
  const note = step.note ? `  /** ${step.note.replace(/\s+/g, ' ').slice(0, 120)} */\n` : '';
  const plan = locatorPlanCode(step, method.irIndex ?? index);
  if (plan) {
    const act = (action) =>
      `${note}  async ${name}(${
        step.action === 'fill' || step.action === 'select'
          ? 'value: string'
          : step.action === 'press'
            ? `key = ${q(step.key ?? 'Enter')}`
            : ''
      }) {\n    await lanternAct(this.page, ${plan}, async (target) => {\n      ${action}\n    });\n  }`;
    if (step.action === 'fill') return act('await target.fill(value);');
    if (step.action === 'select') return act('await target.selectOption(value);');
    if (step.action === 'press') return act('await target.press(key);');
    if (step.action === 'click') return act('await target.click();');
    if (step.action === 'hover') return act('await target.hover();');
    if (step.action === 'expect') {
      if (step.text) {
        return act(`await expect(target).toContainText(${q(step.text)});`);
      }
      if (step.state === 'hidden') return act('await expect(target).toBeHidden();');
      return act('await expect(target).toBeVisible();');
    }
  }
  if (step.action === 'fill') {
    return `${note}  async ${name}(value: string) {\n    await ${target}.fill(value);\n  }`;
  }
  if (step.action === 'select') {
    return `${note}  async ${name}(value: string) {\n    await ${target}.selectOption(value);\n  }`;
  }
  if (step.action === 'press') {
    return `${note}  async ${name}(key = ${q(step.key ?? 'Enter')}) {\n    await ${target}.press(key);\n  }`;
  }
  if (step.action === 'click') {
    return `${note}  async ${name}() {\n    await ${target}.click();\n  }`;
  }
  if (step.action === 'hover') {
    return `${note}  async ${name}() {\n    await ${target}.hover();\n  }`;
  }
  if (step.action === 'expect') {
    if (step.text) {
      return `${note}  async ${name}(text = ${q(step.text)}) {\n    await expect(${target}).toContainText(text);\n  }`;
    }
    if (step.state === 'hidden') {
      return `${note}  async ${name}() {\n    await expect(${target}).toBeHidden();\n  }`;
    }
    return `${note}  async ${name}() {\n    await expect(${target}).toBeVisible();\n  }`;
  }
  return `${note}  async ${name}() {\n    // 第 ${index + 1} 步：${step.action}\n  }`;
}

export function renderTsPage(page, options = {}) {
  const selfHeal = page.methods.some((method, index) =>
    Boolean(locatorPlanCode(method.step, method.irIndex ?? index)),
  );
  const lines = [];
  lines.push('/**');
  lines.push(` * ${page.name}：${page.url || '/'} 上的元素操作。`);
  lines.push(' */');
  lines.push("import { expect, type Page } from '@playwright/test';");
  if (selfHeal && options.helperImport) {
    lines.push(`import { lanternAct } from '${options.helperImport}';`);
  }
  lines.push('');
  lines.push(`export class ${page.name} {`);
  lines.push('  constructor(private readonly page: Page) {}');
  for (let index = 0; index < page.methods.length; index += 1) {
    lines.push('');
    lines.push(tsMethod(page.methods[index], index));
  }
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

/** spec 里与 page object 无关的步骤：导航 / 等待 / 截图 / URL 断言 */ function specStepLine(
  step,
  index,
) {
  switch (step.action) {
    case 'expectUrl':
      return `    await expect(page).toHaveURL(${tsValue(step.url ?? '/')});`;
    case 'wait':
      return `    await page.waitForTimeout(${Number(step.ms) || 500});`;
    case 'screenshot': {
      const name = String(step.value ?? `step-${index + 1}`)
        .replace(/[^\w.-]+/g, '-')
        .replace(/^-+|-+$/g, '');
      return `    await page.screenshot({ path: ${q(
        `reports/ai/${name || `step-${index + 1}`}.png`,
      )}, fullPage: true });`;
    }
    case 'press':
      return `    await page.keyboard.press(${q(step.key ?? 'Enter')});`;
    default:
      return '';
  }
}

function flowActionLine(step, roleExpr, dataExpr, index = 0) {
  const pageExpr = `${roleExpr}.page`;
  const valueExpr = step.valueFrom ? `flowValue(${q(step.valueFrom)})` : tsValue(step.value);
  const capture = (locatorExpr) => {
    if (!step.captureAs) return [];
    if (step.captureSource === 'url') {
      return [`${dataExpr}[${q(step.captureAs)}] = ${pageExpr}.url();`];
    }
    if (step.captureSource === 'value') {
      return [`${dataExpr}[${q(step.captureAs)}] = await ${locatorExpr}.inputValue();`];
    }
    return [`${dataExpr}[${q(step.captureAs)}] = (await ${locatorExpr}.innerText()).trim();`];
  };
  const plan = locatorPlanCode(step, index);
  if (plan && step.action !== 'goto' && step.action !== 'wait' && step.action !== 'expectUrl') {
    const body = [];
    if (step.action === 'click') body.push('await target.click();');
    else if (step.action === 'fill') body.push(`await target.fill(${valueExpr});`);
    else if (step.action === 'select') body.push(`await target.selectOption(${valueExpr});`);
    else if (step.action === 'hover') body.push('await target.hover();');
    else if (step.action === 'press') body.push(`await target.press(${q(step.key ?? 'Enter')});`);
    else if (step.action === 'expect') {
      if (step.text) body.push(`await expect(target).toContainText(${tsValue(step.text)});`);
      else if (step.state === 'hidden') body.push('await expect(target).toBeHidden();');
      else body.push('await expect(target).toBeVisible();');
    }
    if (body.length) {
      if (step.action === 'fill' || step.action === 'select') {
        if (step.captureAs) body.push(`${dataExpr}[${q(step.captureAs)}] = ${valueExpr};`);
      } else {
        if (step.captureAs) {
          if (step.captureSource === 'url') {
            body.push(`${dataExpr}[${q(step.captureAs)}] = ${pageExpr}.url();`);
          } else if (step.captureSource === 'value') {
            body.push(`${dataExpr}[${q(step.captureAs)}] = await target.inputValue();`);
          } else {
            body.push(`${dataExpr}[${q(step.captureAs)}] = (await target.innerText()).trim();`);
          }
        }
      }
      return [`await lanternAct(${pageExpr}, ${plan}, async (target) => { ${body.join(' ')} });`];
    }
  }

  if (step.action === 'goto') {
    return [
      `await ${pageExpr}.goto(${tsValue(step.url ?? '/')});`,
      ...(step.captureAs ? [`${dataExpr}[${q(step.captureAs)}] = ${pageExpr}.url();`] : []),
    ];
  }
  if (step.action === 'wait') {
    return [`await ${pageExpr}.waitForTimeout(${Number(step.ms) || 500});`];
  }
  const locatorExpr = step.locator ? tsLocator(step.locator, pageExpr) : '';
  switch (step.action) {
    case 'click':
      return [`await ${locatorExpr}.click();`, ...capture(locatorExpr)];
    case 'fill':
      return [
        `await ${locatorExpr}.fill(${valueExpr});`,
        ...(step.captureAs ? [`${dataExpr}[${q(step.captureAs)}] = ${valueExpr};`] : []),
      ];
    case 'select':
      return [
        `await ${locatorExpr}.selectOption(${valueExpr});`,
        ...(step.captureAs ? [`${dataExpr}[${q(step.captureAs)}] = ${valueExpr};`] : []),
      ];
    case 'hover':
      return [`await ${locatorExpr}.hover();`];
    case 'press':
      return [`await ${locatorExpr}.press(${q(step.key ?? 'Enter')});`];
    case 'expect':
      return [
        step.text
          ? `await expect(${locatorExpr}).toContainText(${tsValue(step.text)});`
          : step.state === 'hidden'
            ? `await expect(${locatorExpr}).toBeHidden();`
            : `await expect(${locatorExpr}).toBeVisible();`,
        ...capture(locatorExpr),
      ];
    case 'expectUrl':
      return [`await expect(${pageExpr}).toHaveURL(${tsValue(step.url ?? '/')});`];
    default:
      return [];
  }
}

/**
 * 多角色流程 spec：每条流程使用独立 Context，通过 flowData 传递业务 ID。
 * 没有角色的步骤归到 defaultRoleId；缺角色映射时在创建会话前就应阻断。
 */
export function renderTsFlowSpec(ir, options = {}) {
  const title = ir.title || '冒烟回归流程';
  const automationCaseId = String(ir.automationCaseId || '').replace(/[^A-Za-z0-9_-]/g, '');
  const automationTag = automationCaseId ? `@lantern-${automationCaseId.toLowerCase()}` : '';
  const roleStates = ir.roleStorageStates || {};
  const roleIds = [...new Set(Object.keys(roleStates))];
  const defaultRoleId =
    ir.steps.find((step) => step.actorRoleId && roleStates[step.actorRoleId])?.actorRoleId ||
    roleIds[0] ||
    'default';
  const tags = [
    normalizeTag(ir.tag) || normalizeTag(options.tag) || DEFAULT_TEST_TAG,
    ...(automationTag ? [automationTag] : []),
  ];
  const lines = [];
  lines.push('/**');
  lines.push(` * ${title}`);
  if (ir.source) {
    for (const line of String(ir.source).split(/\r?\n/).slice(0, 8)) {
      lines.push(` * ${line.trim()}`);
    }
  }
  lines.push(' */');
  lines.push(`import { test, expect } from '${options.testImport || '@playwright/test'}';`);
  if (
    options.helperImport &&
    ir.steps.some((step, index) => Boolean(locatorPlanCode(step, index)))
  ) {
    lines.push(`import { lanternAct } from '${options.helperImport}';`);
  }
  lines.push('');
  lines.push('');
  if (automationCaseId) lines.push(`/* lantern-automation:start ${automationCaseId} */`);
  lines.push(`test.describe(${q(title)}, () => {`);
  lines.push(
    `  test(${q(title)}, { tag: [${tags.map((tag) => q(tag)).join(', ')}] }, async ({ browser }, testInfo) => {`,
  );
  if (automationCaseId) {
    lines.push(
      `    testInfo.annotations.push({ type: 'com.lantern.automationCaseId', description: ${q(automationCaseId)} });`,
    );
  }
  lines.push(
    `    const ROLE_STATES: Record<string, string> = ${JSON.stringify(roleStates, null, 2)};`,
  );
  lines.push('    const flowData: Record<string, string> = {};');
  lines.push('    const flowValue = (key: string): string => {');
  lines.push('      const value = flowData[key];');
  lines.push(
    '      if (value === undefined) throw new Error(`流程缺少前序步骤捕获的数据：${key}`);',
  );
  lines.push('      return value;');
  lines.push('    };');
  lines.push('    const roleState: Record<string, { context: any; page: any }> = {};');
  lines.push('    try {');
  const contextBaseURL = ir.baseURL ? `, baseURL: ${q(ir.baseURL)}` : '';
  lines.push('      for (const [roleId, storageState] of Object.entries(ROLE_STATES)) {');
  lines.push(
    `        const context = await browser.newContext({ storageState${contextBaseURL} });`,
  );
  lines.push('        roleState[roleId] = { context, page: await context.newPage() };');
  lines.push('      }');
  lines.push(`      const defaultRoleId = ${q(defaultRoleId)};`);
  lines.push('      const roleFor = (roleId?: string) => {');
  lines.push(
    '        const role = roleState[roleId || defaultRoleId] ?? Object.values(roleState)[0];',
  );
  lines.push(
    '        if (!role) throw new Error(`流程缺少角色 Browser Context：${roleId || defaultRoleId}`);',
  );
  lines.push('        return role;');
  lines.push('      };');
  let currentCheckpoint = '';
  let indent = '      ';
  for (const [stepIndex, step] of ir.steps.entries()) {
    const checkpoint = step.checkpointId || '';
    if (checkpoint !== currentCheckpoint) {
      if (currentCheckpoint) {
        lines.push(`${indent}});`);
        indent = '      ';
      }
      currentCheckpoint = checkpoint;
      if (checkpoint) {
        lines.push(
          `${indent}await test.step(${q(step.checkpointTitle || checkpoint)}, async () => {`,
        );
        indent = '        ';
      }
    }
    if (step.note) lines.push(`${indent}// ${step.note.replace(/\s+/g, ' ').slice(0, 160)}`);
    const roleExpr = `roleFor(${q(step.actorRoleId || defaultRoleId)})`;
    for (const action of flowActionLine(step, roleExpr, 'flowData', stepIndex)) {
      lines.push(`${indent}${action}`);
    }
  }
  if (currentCheckpoint) lines.push(`${indent}});`);
  lines.push('    } finally {');
  lines.push(
    '      await Promise.all(Object.values(roleState).map(({ context }) => context.close().catch(() => undefined)));',
  );
  lines.push('    }');
  lines.push('  });');
  lines.push('});');
  if (automationCaseId) lines.push(`/* lantern-automation:end ${automationCaseId} */`);
  lines.push('');
  return lines.join('\n');
}

/** TS spec：导航留在用例里，元素操作调 page object */
export function renderTsSpec(ir, pages, options = {}) {
  if (Object.keys(ir.roleStorageStates || {}).length) return renderTsFlowSpec(ir, options);
  const title = ir.title || 'AI 生成用例';
  const automationCaseId = String(ir.automationCaseId || '').replace(/[^A-Za-z0-9_-]/g, '');
  const automationTag = automationCaseId ? `@lantern-${automationCaseId.toLowerCase()}` : '';
  const lines = [];
  lines.push('/**');
  lines.push(` * ${title}`);
  if (ir.source) {
    for (const line of String(ir.source).split(/\r?\n/).slice(0, 8)) {
      lines.push(` * ${line.trim()}`);
    }
  }
  lines.push(' */');
  lines.push(`import { test, expect } from '${options.testImport || '@playwright/test'}';`);
  // 页面对象可能在根级 pages/（企业级骨架）或 tests/pages/（老布局），import 按实际相对位置算
  const pagesImport = options.pagesImport || './pages';
  for (const page of pages) {
    lines.push(`import { ${page.name} } from '${pagesImport}/${page.name}';`);
  }
  if (ir.storageState && options.fixturePath) {
    lines.push(`import { STORAGE_STATE } from '${options.fixtureImport}';`);
  }
  lines.push('');

  const useOptions = [];
  if (ir.baseURL) useOptions.push(`baseURL: ${q(ir.baseURL)}`);
  if (ir.storageState) {
    useOptions.push(`storageState: ${options.fixturePath ? 'STORAGE_STATE' : q(ir.storageState)}`);
  }
  if (useOptions.length) {
    lines.push(`test.use({ ${useOptions.join(', ')} });`);
    lines.push('');
  }

  if (automationCaseId) lines.push(`/* lantern-automation:start ${automationCaseId} */`);
  lines.push(`test.describe(${q(title)}, () => {`);
  const tags = [
    normalizeTag(ir.tag) || normalizeTag(options.tag) || DEFAULT_TEST_TAG,
    ...(automationTag ? [automationTag] : []),
  ];
  lines.push(
    `  test(${q(title)}, { tag: [${tags.map((tag) => q(tag)).join(', ')}] }, async ({ page }, testInfo) => {`,
  );
  if (automationCaseId) {
    lines.push(
      `    testInfo.annotations.push({ type: 'com.lantern.automationCaseId', description: ${q(automationCaseId)} });`,
    );
  }
  if (ir.baseURL) lines.push(`    // baseURL: ${ir.baseURL}`);
  for (const page of pages) {
    lines.push(`    const ${varName(page.name)} = new ${page.name}(page);`);
  }

  let pageCursor = 0;
  let current = pages[0] ?? null;
  let methodCursor = 0;
  for (let index = 0; index < ir.steps.length; index += 1) {
    const step = ir.steps[index];
    if (step.note) lines.push(`    // ${step.note.replace(/\s+/g, ' ').slice(0, 160)}`);
    if (step.action === 'goto') {
      const target = pages.find(
        (item, i) => i >= pageCursor && item.url === String(step.url ?? '/'),
      );
      if (target) {
        pageCursor = pages.indexOf(target);
        current = target;
      }
      methodCursor = 0;
      lines.push(`    await page.goto(${q(step.url ?? '/')});`);
      continue;
    }
    if (ELEMENT_ACTIONS.has(step.action) && step.locator) {
      const method = current?.methods[methodCursor];
      methodCursor += 1;
      if (method && current) {
        const call = `${varName(current.name)}.${method.name}`;
        if (step.action === 'fill' || step.action === 'select') {
          lines.push(`    await ${call}(${tsValue(step.value)});`);
        } else if (step.action === 'expect' && step.text) {
          lines.push(`    await ${call}(${tsValue(step.text)});`);
        } else if (step.action === 'press' && step.key) {
          lines.push(`    await ${call}(${q(step.key)});`);
        } else {
          lines.push(`    await ${call}();`);
        }
        continue;
      }
    }
    const line = specStepLine(step, index);
    if (line) lines.push(line);
  }
  lines.push('  });');
  lines.push('});');
  if (automationCaseId) lines.push(`/* lantern-automation:end ${automationCaseId} */`);
  lines.push('');
  return lines.join('\n');
}

function pyMethod(method, index) {
  const { step } = method;
  const name = snake(method.name);
  const target = pyLocator(step.locator, 'self.page');
  const withValue = step.action === 'fill' || step.action === 'select';
  const signature = `def ${name}(self${withValue ? ', value: str' : ''}) -> None:`;
  const note = step.note ? `    # ${step.note.replace(/\s+/g, ' ').slice(0, 120)}\n` : '';
  const plan = locatorAlternativePlan(step, `step-${(method.irIndex ?? index) + 1}`);
  if (plan) {
    const planCode = pyLiteral(plan);
    const act = (action) =>
      `${note}    ${signature}\n        lantern_act(self.page, ${planCode}, lambda target: ${action})`;
    if (step.action === 'fill') return act('target.fill(value)');
    if (step.action === 'select') return act('target.select_option(value)');
    if (step.action === 'press') return act(`target.press(${q(step.key ?? 'Enter')})`);
    if (step.action === 'click') return act('target.click()');
    if (step.action === 'hover') return act('target.hover()');
    if (step.action === 'expect') {
      if (step.text) return act(`expect(target).to_contain_text(${q(step.text)})`);
      if (step.state === 'hidden') return act('expect(target).to_be_hidden()');
      return act('expect(target).to_be_visible()');
    }
  }
  if (step.action === 'fill') return `${note}    ${signature}\n        ${target}.fill(value)`;
  if (step.action === 'select') {
    return `${note}    ${signature}\n        ${target}.select_option(value)`;
  }
  if (step.action === 'press') {
    return `${note}    ${signature}\n        ${target}.press(${q(step.key ?? 'Enter')})`;
  }
  if (step.action === 'click') return `${note}    ${signature}\n        ${target}.click()`;
  if (step.action === 'hover') return `${note}    ${signature}\n        ${target}.hover()`;
  if (step.action === 'expect') {
    if (step.text) {
      return `${note}    ${signature}\n        expect(${target}).to_contain_text(${q(step.text)})`;
    }
    if (step.state === 'hidden') {
      return `${note}    ${signature}\n        expect(${target}).to_be_hidden()`;
    }
    return `${note}    ${signature}\n        expect(${target}).to_be_visible()`;
  }
  return `${note}    ${signature}\n        pass  # 第 ${index + 1} 步：${step.action}`;
}

export function renderPyPage(page) {
  const selfHeal = page.methods.some((method, index) =>
    Boolean(locatorAlternativePlan(method.step, `step-${(method.irIndex ?? index) + 1}`)),
  );
  const lines = [];
  lines.push('"""');
  lines.push(`${page.name}：${page.url || '/'} 上的元素操作。`);
  lines.push('"""');
  lines.push('from playwright.sync_api import Page, expect');
  if (selfHeal) lines.push('from pages.lantern_locator import lantern_act');
  lines.push('');
  lines.push('');
  lines.push(`class ${page.name}:`);
  lines.push('    def __init__(self, page: Page) -> None:');
  lines.push('        self.page = page');
  for (let index = 0; index < page.methods.length; index += 1) {
    lines.push('');
    lines.push(pyMethod(page.methods[index], index));
  }
  lines.push('');
  return lines.join('\n');
}

export function renderPySpec(ir, pages) {
  const title = ir.title || 'AI 生成用例';
  const funcName = pythonFunctionName(title);
  const lines = [];
  lines.push('"""');
  lines.push(title);
  if (ir.source) {
    for (const line of String(ir.source).split(/\r?\n/).slice(0, 8)) {
      lines.push(line.trim());
    }
  }
  lines.push('"""');
  lines.push('import os');
  lines.push('');
  lines.push('from playwright.sync_api import Page, expect');
  for (const page of pages) {
    lines.push(`from pages.${snake(page.name)} import ${page.name}`);
  }
  if (ir.baseURL) {
    lines.push('');
    lines.push(`BASE_URL = os.environ.get("BASE_URL", ${q(ir.baseURL)})`);
  }
  lines.push('');
  lines.push('');
  lines.push(`def ${funcName}(page: Page) -> None:`);
  const url = (value) =>
    ir.baseURL && String(value ?? '/').startsWith('/')
      ? `BASE_URL + ${q(value ?? '/')}`
      : q(value ?? '/');

  for (const page of pages) {
    lines.push(`    ${snake(page.name)} = ${page.name}(page)`);
  }
  let pageCursor = 0;
  let current = pages[0] ?? null;
  let methodCursor = 0;
  for (let index = 0; index < ir.steps.length; index += 1) {
    const step = ir.steps[index];
    if (step.note) lines.push(`    # ${step.note.replace(/\s+/g, ' ').slice(0, 160)}`);
    if (step.action === 'goto') {
      const target = pages.find(
        (item, i) => i >= pageCursor && item.url === String(step.url ?? '/'),
      );
      if (target) {
        pageCursor = pages.indexOf(target);
        current = target;
      }
      methodCursor = 0;
      lines.push(`    page.goto(${url(step.url)})`);
      continue;
    }
    if (ELEMENT_ACTIONS.has(step.action) && step.locator) {
      const method = current?.methods[methodCursor];
      methodCursor += 1;
      if (method && current) {
        const call = `${snake(current.name)}.${snake(method.name)}`;
        if (step.action === 'fill' || step.action === 'select') {
          lines.push(`    ${call}(${pyValue(step.value)})`);
        } else {
          lines.push(`    ${call}()`);
        }
        continue;
      }
    }
    if (step.action === 'expectUrl') {
      lines.push(`    expect(page).to_have_url(${url(step.url ?? '/')})`);
    } else if (step.action === 'wait') {
      lines.push(`    page.wait_for_timeout(${Number(step.ms) || 500})`);
    } else if (step.action === 'screenshot') {
      const name = String(step.value ?? `step-${index + 1}`)
        .replace(/[^\w.-]+/g, '-')
        .replace(/^-+|-+$/g, '');
      const file = `reports/ai/${name || `step-${index + 1}`}.png`;
      lines.push(`    page.screenshot(path=${q(file)}, full_page=True)`);
    } else if (step.action === 'press') {
      lines.push(`    page.keyboard.press(${q(step.key ?? 'Enter')})`);
    }
  }
  if (!ir.steps.length) lines.push('    pass');
  lines.push('');
  return lines.join('\n');
}

/** TS 登录态常量：让 spec 与项目里其它用例复用同一份 storageState */
function tsFixture(storageState) {
  return [
    '/**',
    ' * 登录态路径。',
    ' */',
    `export const STORAGE_STATE = ${q(storageState)};`,
    '',
  ].join('\n');
}

function normalizeDir(value, fallback) {
  const raw = String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/\/+$/, '')
    .trim();
  return raw || fallback;
}

/**
 * `from` 目录里 import `to` 目录时该写的前缀：
 * tests → tests/pages 得 './pages'；tests → pages 得 '../pages'；同一层得 '.'。
 */
function relativeImport(from, to) {
  const rel = path.posix.relative(normalizeDir(from, '.'), normalizeDir(to, '.'));
  if (!rel) return '.';
  return rel.startsWith('.') ? rel : `./${rel}`;
}

/**
 * 生成一组待写入文件。
 *
 * @returns {{ files: Array<{path:string,content:string,language:string,role:string}>, configPatch: object|null }}
 *   role: 'spec' 主用例 / 'page' 页面对象 / 'fixture' 登录态常量
 */
export function emitFiles(rawIr, target, options = {}) {
  const ir = normalizeIr(rawIr, { target });
  const language = target === 'python' || ir.target === 'python' ? 'python' : 'ts';
  const testDir = normalizeDir(options.testDir, 'tests');
  const specDir = normalizeDir(options.specDir, testDir);
  // 页面对象 / fixture 的落点：企业级骨架在根级，老项目在 testDir 下
  const pagesDir = normalizeDir(options.pagesDir, `${testDir}/pages`);
  const fixturesDir = normalizeDir(options.fixturesDir, `${testDir}/fixtures`);
  const rootLevelPages = pagesDir === 'pages' || !pagesDir.startsWith(`${testDir}/`);
  const helpersDir = normalizeDir(
    options.helpersDir,
    rootLevelPages ? 'helpers' : `${testDir}/helpers`,
  );
  const single = emitCode(ir, language);
  const multiRole = Object.keys(ir.roleStorageStates || {}).length > 0;
  const hasSelfHeal = ir.steps.some((step, index) =>
    Boolean(locatorAlternativePlan(step, `step-${index + 1}`)),
  );
  if (multiRole && language !== 'ts') {
    throw new Error('多角色流程脚本当前只支持 Playwright + TypeScript');
  }
  const pages = multiRole ? [] : splitPages(ir);
  const files = [];

  if (language === 'python') {
    files.push({
      path: `${specDir}/${single.filename}`,
      content: renderPySpec(ir, pages),
      language: 'python',
      role: 'spec',
    });
    if (hasSelfHeal) {
      files.push({
        path: `${pagesDir}/lantern_locator.py`,
        content: renderSelfHealPythonModule(),
        language: 'python',
        role: 'helper',
      });
    }
    for (const page of pages) {
      files.push({
        path: `${pagesDir}/${snake(page.name).replace(/_page$/, '')}_page.py`,
        content: renderPyPage(page),
        language: 'python',
        role: 'page',
      });
    }
  } else {
    const fixturePath = `${fixturesDir}/auth-state.ts`;
    const fixtureImport = `${relativeImport(specDir, fixturesDir)}/auth-state`;
    const helperImport = `${relativeImport(specDir, helpersDir)}/${SELF_HEAL_HELPER_BASENAME}`;
    const pageHelperImport = `${relativeImport(pagesDir, helpersDir)}/${SELF_HEAL_HELPER_BASENAME}`;
    const useFixture = !multiRole && Boolean(ir.storageState) && options.fixture !== false;
    files.push({
      path: `${specDir}/${single.filename}`,
      content: renderTsSpec(ir, pages, {
        fixturePath: useFixture ? fixturePath : '',
        fixtureImport,
        pagesImport: relativeImport(specDir, pagesDir),
        helperImport,
        tag: options.tag,
        testImport: options.testImport,
      }),
      language: 'ts',
      role: 'spec',
    });
    if (hasSelfHeal) {
      files.push({
        path: `${helpersDir}/${SELF_HEAL_HELPER_BASENAME}.ts`,
        content: renderSelfHealModule(),
        language: 'ts',
        role: 'helper',
      });
    }
    for (const page of pages) {
      files.push({
        path: `${pagesDir}/${page.name}.ts`,
        content: renderTsPage(page, { helperImport: pageHelperImport }),
        language: 'ts',
        role: 'page',
      });
    }
    if (useFixture) {
      files.push({
        path: fixturePath,
        content: tsFixture(ir.storageState),
        language: 'ts',
        role: 'fixture',
      });
    }
  }

  // 项目没配 baseURL 时只给建议，不替用户改 config
  let configPatch = null;
  if (ir.baseURL && !options.hasBaseURL) {
    configPatch = {
      path: language === 'python' ? 'pytest.ini' : 'playwright.config.ts',
      reason: '项目配置里没有 baseURL，想全局生效可以补上；用例本身不依赖它',
      snippet:
        language === 'python'
          ? `# pytest.ini\n# addopts = --base-url ${ir.baseURL}`
          : `// playwright.config.ts\nuse: { baseURL: ${q(ir.baseURL)} },`,
    };
  }

  return { files, configPatch };
}

export { slugify, snake };
