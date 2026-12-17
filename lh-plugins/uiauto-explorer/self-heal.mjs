import fs from 'node:fs';
import path from 'node:path';

import { buildLocator } from './locators.mjs';
import {
  isSelfHealEligible,
  normalizeLocatorAlternatives,
  normalizeLocatorSemantic,
  normalizeLocatorSpec,
  semanticMatches,
} from './locator-metadata.mjs';

export const SELF_HEAL_CONTRACT_VERSION = 2;
export const SELF_HEAL_HELPER_BASENAME = 'lantern-locator-v2';

function clean(value, max = 200) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function selfHealLogPath(options = {}) {
  return (
    options.logPath ||
    process.env.LANTERN_SELF_HEAL_LOG ||
    path.resolve(process.cwd(), 'reports', 'lantern-self-heal.jsonl')
  );
}

/** 与探索期 describeElementInPage 保持同一套语义口径。 */
export async function readLocatorSemantic(locator) {
  return locator.evaluate((element) => {
    const cleanValue = (value) =>
      String(value ?? '')
        .replace(/\s+/g, ' ')
        .trim();
    const escapeAttr = (value) => String(value).replace(/"/g, '\\"');
    const tag = element.tagName.toLowerCase();
    const explicit = element.getAttribute('role');
    let role = explicit ? explicit.split(/\s+/)[0] : '';
    if (!role) {
      if (tag === 'input') {
        const type = (element.getAttribute('type') || 'text').toLowerCase();
        if (type === 'checkbox') role = 'checkbox';
        else if (type === 'radio') role = 'radio';
        else if (type === 'range') role = 'slider';
        else if (type === 'number') role = 'spinbutton';
        else if (type === 'search') role = 'searchbox';
        else if (type === 'submit' || type === 'button' || type === 'reset') role = 'button';
        else if (type === 'file') role = 'button';
        else role = 'textbox';
      } else if (tag === 'select') {
        role = element.multiple ? 'listbox' : 'combobox';
      } else if (tag === 'textarea') role = 'textbox';
      else if (tag === 'a') role = element.hasAttribute('href') ? 'link' : '';
      else if (tag === 'button' || tag === 'summary') role = 'button';
      else if (/^h[1-6]$/.test(tag)) role = 'heading';
      else if (tag === 'img') role = 'img';
    }

    const labelledBy = element.getAttribute('aria-labelledby');
    let name = '';
    if (labelledBy) {
      name = cleanValue(
        labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id))
          .filter(Boolean)
          .map((node) => cleanValue(node.textContent))
          .join(' '),
      );
    }
    if (!name) name = cleanValue(element.getAttribute('aria-label'));
    if (!name && element.id) {
      const label = document.querySelector(`label[for="${escapeAttr(element.id)}"]`);
      if (label) name = cleanValue(label.textContent);
    }
    if (!name) {
      const wrapper = element.closest('label');
      if (wrapper && wrapper !== element) name = cleanValue(wrapper.textContent);
    }
    if (!name) name = cleanValue(element.getAttribute('placeholder'));
    if (!name) name = cleanValue(element.getAttribute('alt'));
    if (!name && tag === 'input') {
      const type = (element.getAttribute('type') || 'text').toLowerCase();
      if (type === 'submit' || type === 'button' || type === 'reset') {
        name = cleanValue(element.value);
      }
    }
    if (!name && tag !== 'select' && tag !== 'textarea') {
      const content = cleanValue(element.textContent);
      if (content && content.length <= 60) name = content;
    }
    if (!name) {
      const icon = element.querySelector('[aria-label]');
      if (icon) name = cleanValue(icon.getAttribute('aria-label'));
    }
    if (!name) {
      const use = element.querySelector('use');
      const href = use?.getAttribute('href') || use?.getAttribute('xlink:href') || '';
      if (href) name = cleanValue(href.replace(/^#/, '').replace(/^icon-/, ''));
    }
    if (!name) {
      const svgTitle = element.querySelector('svg title');
      if (svgTitle) name = cleanValue(svgTitle.textContent);
    }
    if (!name) name = cleanValue(element.getAttribute('title'));
    return {
      tag,
      role,
      name,
      testId: cleanValue(
        element.getAttribute('data-testid') ||
          element.getAttribute('data-test-id') ||
          element.getAttribute('data-test'),
      ),
    };
  });
}

export function writeLocatorEvent(plan, resolution, options = {}) {
  const file = selfHealLogPath(options);
  const type = ['locator.resolved', 'locator.self_healed', 'locator.unresolved'].includes(
    options.type,
  )
    ? options.type
    : resolution?.healed
      ? 'locator.self_healed'
      : resolution
        ? 'locator.resolved'
        : 'locator.unresolved';
  const record = {
    contractVersion: SELF_HEAL_CONTRACT_VERSION,
    type,
    at: new Date(options.now || Date.now()).toISOString(),
    runId: clean(options.runId || process.env.LANTERN_RUN_ID, 120),
    stepId: clean(plan?.stepId, 80),
    action: clean(plan?.action, 40),
    primary: plan?.primary || null,
    selected: resolution?.locatorSpec || null,
    source: clean(resolution?.source, 120),
    stability: clean(resolution?.stability, 40),
    candidateIndex: resolution?.candidateIndex ?? -1,
    attempts: resolution?.attempts || options.attempts || [],
    ...(options.error ? { error: clean(options.error, 300) } : {}),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  return record;
}

export function writeSelfHealEvent(plan, resolution, options = {}) {
  return writeLocatorEvent(plan, resolution, {
    ...options,
    type: 'locator.self_healed',
  });
}

export async function resolveLocatorPlan(page, plan, options = {}) {
  const factory = options.buildLocator || buildLocator;
  const semanticReader = options.readSemantic || readLocatorSemantic;
  const primary = normalizeLocatorSpec(plan?.primary);
  const semantic = normalizeLocatorSemantic(plan?.semantic);
  if (!primary || !isSelfHealEligible(primary) || !semantic?.strong) {
    throw Object.assign(new Error('自愈计划缺少稳定的首选定位器或强语义指纹'), {
      code: 'SELF_HEAL_PLAN_INVALID',
    });
  }
  const alternatives = normalizeLocatorAlternatives(plan?.alternatives).filter(
    (item) => JSON.stringify(item.locator) !== JSON.stringify(primary) && isSelfHealEligible(item),
  );
  if (!alternatives.length) {
    throw Object.assign(new Error('自愈计划没有可安全回退的备选定位器'), {
      code: 'SELF_HEAL_PLAN_INVALID',
    });
  }
  const candidates = [
    { locator: primary, source: 'primary', stability: 'primary' },
    ...alternatives,
  ];
  const attempts = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    let count = 0;
    try {
      const locator = factory(page, candidate.locator);
      count = await locator.count();
      if (count !== 1) {
        attempts.push({ index, count, sameSemantic: false, reason: 'not_unique' });
        continue;
      }
      const actual = await semanticReader(locator);
      const sameSemantic = semanticMatches(semantic, actual);
      attempts.push({
        index,
        count,
        sameSemantic,
        reason: sameSemantic ? '' : 'semantic_mismatch',
      });
      if (!sameSemantic) continue;
      return {
        locator,
        locatorSpec: candidate.locator,
        candidateIndex: index,
        healed: index > 0,
        source: index === 0 ? 'primary' : candidate.source || '',
        stability: index === 0 ? 'primary' : candidate.stability || '',
        attempts,
      };
    } catch (error) {
      attempts.push({
        index,
        count,
        sameSemantic: false,
        reason: clean(error?.message || error, 300),
      });
    }
  }
  throw Object.assign(
    new Error(
      `定位器不可用：首选与 ${Math.max(0, candidates.length - 1)} 个备选均未找到唯一且语义一致的同一元素`,
    ),
    { code: 'LOCATOR_UNRESOLVED', attempts },
  );
}

export async function lanternAct(page, plan, operation, options = {}) {
  let resolution;
  try {
    resolution = await resolveLocatorPlan(page, plan, options);
  } catch (error) {
    writeLocatorEvent(plan, null, {
      ...options,
      type: 'locator.unresolved',
      attempts: error?.attempts || [],
      error: error instanceof Error ? error.message : String(error || ''),
    });
    throw error;
  }
  writeLocatorEvent(plan, resolution, {
    ...options,
    type: resolution.healed ? 'locator.self_healed' : 'locator.resolved',
  });
  await operation(resolution.locator);
  return {
    healed: resolution.healed,
    source: resolution.source,
    candidateIndex: resolution.candidateIndex,
  };
}

function runtimeLines({ resolveName, actName, exported }) {
  return [
    'export type LocatorSpec = Record<string, unknown> & { kind: string };',
    'export type LocatorSemantic = {',
    '  tag: string;',
    '  role: string;',
    '  name: string;',
    '  testId: string;',
    '  strong: boolean;',
    '};',
    'export type LocatorAlternative = {',
    '  locator: LocatorSpec;',
    '  source: string;',
    '  stability: string;',
    '};',
    'export type LocatorPlan = {',
    '  stepId?: string;',
    '  action?: string;',
    '  primary: LocatorSpec;',
    '  alternatives: LocatorAlternative[];',
    '  semantic: LocatorSemantic;',
    '};',
    '',
    'type LocatorAttempt = {',
    '  index: number;',
    '  count: number;',
    '  sameSemantic: boolean;',
    '  reason: string;',
    '};',
    '',
    'type Resolution = {',
    '  locator: Locator;',
    '  locatorSpec: LocatorSpec;',
    '  source: string;',
    '  stability: string;',
    '  candidateIndex: number;',
    '  healed: boolean;',
    '  attempts: LocatorAttempt[];',
    '};',
    '',
    'const lanternText = (value: unknown, max = 200) =>',
    '  String(value ?? "").replace(/\\s+/g, " ").trim().slice(0, max);',
    '',
    'function buildLanternLocator(page: Page, spec: LocatorSpec): Locator {',
    '  if (spec.kind === "testid") return page.getByTestId(String(spec.value ?? ""));',
    '  if (spec.kind === "role") {',
    '    const options: { name?: string; exact?: boolean } = {};',
    '    if (spec.name != null && String(spec.name).trim()) {',
    '      options.name = String(spec.name);',
    '      options.exact = spec.exact === true;',
    '    }',
    '    return page.getByRole(spec.role as any, options);',
    '  }',
    '  if (spec.kind === "label") {',
    '    return page.getByLabel(String(spec.value ?? ""), { exact: spec.exact === true });',
    '  }',
    '  if (spec.kind === "placeholder") {',
    '    return page.getByPlaceholder(String(spec.value ?? ""), { exact: spec.exact === true });',
    '  }',
    '  if (spec.kind === "text") {',
    '    return page.getByText(String(spec.value ?? ""), { exact: spec.exact === true });',
    '  }',
    '  if (spec.kind === "attr") {',
    '    const value = String(spec.value ?? "").replace(/\\\\/g, "\\\\\\\\").replace(/"/g, "\\\\\\"");',
    '    return page.locator(`[${String(spec.attr ?? "")}="${value}"]`);',
    '  }',
    '  if (spec.kind === "css") return page.locator(String(spec.value ?? ""));',
    '  throw new Error(`不支持的定位器类型：${String(spec.kind)}`);',
    '}',
    '',
    'async function readLanternSemantic(locator: Locator) {',
    '  return locator.evaluate((element) => {',
    '    const node = element as HTMLElement;',
    '    const input = element as HTMLInputElement;',
    '    const cleanValue = (value: unknown) =>',
    '      String(value ?? "").replace(/\\s+/g, " ").trim();',
    '    const escapeAttr = (value: unknown) => String(value).replace(/"/g, "\\\\\\"");',
    '    const tag = node.tagName.toLowerCase();',
    '    const explicit = node.getAttribute("role");',
    '    let role = explicit ? explicit.split(/\\s+/)[0] : "";',
    '    if (!role) {',
    '      if (tag === "input") {',
    '        const type = (node.getAttribute("type") || "text").toLowerCase();',
    '        if (type === "checkbox") role = "checkbox";',
    '        else if (type === "radio") role = "radio";',
    '        else if (type === "range") role = "slider";',
    '        else if (type === "number") role = "spinbutton";',
    '        else if (type === "search") role = "searchbox";',
    '        else if (type === "submit" || type === "button" || type === "reset") role = "button";',
    '        else if (type === "file") role = "button";',
    '        else role = "textbox";',
    '      } else if (tag === "select") {',
    '        role = input.multiple ? "listbox" : "combobox";',
    '      } else if (tag === "textarea") role = "textbox";',
    '      else if (tag === "a") role = node.hasAttribute("href") ? "link" : "";',
    '      else if (tag === "button" || tag === "summary") role = "button";',
    '      else if (/^h[1-6]$/.test(tag)) role = "heading";',
    '      else if (tag === "img") role = "img";',
    '    }',
    '    const labelledBy = node.getAttribute("aria-labelledby");',
    '    let name = "";',
    '    if (labelledBy) {',
    '      name = cleanValue(',
    '        labelledBy',
    '          .split(/\\s+/)',
    '          .map((id) => document.getElementById(id))',
    '          .filter(Boolean)',
    '          .map((item) => cleanValue(item?.textContent))',
    '          .join(" "),',
    '      );',
    '    }',
    '    if (!name) name = cleanValue(node.getAttribute("aria-label"));',
    '    if (!name && node.id) {',
    '      const label = document.querySelector(`label[for="${escapeAttr(node.id)}"]`);',
    '      if (label) name = cleanValue(label.textContent);',
    '    }',
    '    if (!name) {',
    '      const wrapper = node.closest("label");',
    '      if (wrapper && wrapper !== node) name = cleanValue(wrapper.textContent);',
    '    }',
    '    if (!name) name = cleanValue(node.getAttribute("placeholder"));',
    '    if (!name) name = cleanValue(node.getAttribute("alt"));',
    '    if (!name && tag === "input") {',
    '      const type = (node.getAttribute("type") || "text").toLowerCase();',
    '      if (type === "submit" || type === "button" || type === "reset") {',
    '        name = cleanValue(input.value);',
    '      }',
    '    }',
    '    if (!name && tag !== "select" && tag !== "textarea") {',
    '      const content = cleanValue(node.textContent);',
    '      if (content && content.length <= 60) name = content;',
    '    }',
    '    if (!name) {',
    '      const icon = node.querySelector("[aria-label]");',
    '      if (icon) name = cleanValue(icon.getAttribute("aria-label"));',
    '    }',
    '    if (!name) {',
    '      const use = node.querySelector("use");',
    '      const href = use?.getAttribute("href") || use?.getAttribute("xlink:href") || "";',
    '      if (href) name = cleanValue(href.replace(/^#/, "").replace(/^icon-/, ""));',
    '    }',
    '    if (!name) {',
    '      const svgTitle = node.querySelector("svg title");',
    '      if (svgTitle) name = cleanValue(svgTitle.textContent);',
    '    }',
    '    if (!name) name = cleanValue(node.getAttribute("title"));',
    '    return {',
    '      tag,',
    '      role,',
    '      name,',
    '      testId: cleanValue(',
    '        node.getAttribute("data-testid") ||',
    '          node.getAttribute("data-test-id") ||',
    '          node.getAttribute("data-test"),',
    '      ),',
    '    };',
    '  });',
    '}',
    '',
    'function lanternSemanticMatches(',
    '  expected: LocatorSemantic,',
    '  actual: { tag: string; role: string; name: string; testId: string },',
    ') {',
    '  if (!expected.strong || !actual) return false;',
    '  if (expected.testId && actual.testId === expected.testId) return true;',
    '  if (expected.testId && actual.testId) return false;',
    '  if (expected.role && actual.role !== expected.role) return false;',
    '  if (expected.tag && actual.tag !== expected.tag) return false;',
    '  if (expected.name) return actual.name === expected.name;',
    '  return false;',
    '}',
    '',
    'function lanternSpecStability(spec: LocatorSpec) {',
    '  if (Number.isInteger((spec as { nth?: number }).nth)) return "order-dependent";',
    '  if (spec.kind === "testid") return "strong";',
    '  if (spec.kind === "role" && spec.role && spec.name && spec.exact === true) return "strong";',
    '  if (spec.kind === "css") {',
    '    const value = String(spec.value || "");',
    '    const nth = (value.match(/nth-of-type/g) || []).length;',
    '    if (nth >= 2 || value.split(">").length >= 4) return "fragile";',
    '  }',
    '  return "medium";',
    '}',
    '',
    'function lanternSpecEligible(spec: LocatorSpec) {',
    '  return Boolean(',
    '    spec &&',
    '      !Number.isInteger((spec as { nth?: number }).nth) &&',
    '      ["strong", "medium"].includes(lanternSpecStability(spec)),',
    '  );',
    '}',
    '',
    'function lanternCandidateEligible(candidate: LocatorAlternative) {',
    '  return lanternSpecEligible(candidate?.locator);',
    '}',
    '',
    `${exported ? 'export ' : ''}async function ${resolveName}(page: Page, plan: LocatorPlan): Promise<Resolution> {`,
    '  if (!plan?.primary || !plan.semantic?.strong) {',
    '    throw Object.assign(new Error("自愈计划缺少稳定的首选定位器或强语义指纹"), {',
    '      code: "SELF_HEAL_PLAN_INVALID",',
    '    });',
    '  }',
    '  if (Number.isInteger((plan.primary as { nth?: number }).nth)) {',
    '    throw Object.assign(new Error("顺序依赖定位器不能启用受控自愈"), {',
    '      code: "SELF_HEAL_PLAN_INVALID",',
    '    });',
    '  }',
    '  if (!lanternSpecEligible(plan.primary)) {',
    '    throw Object.assign(new Error("脆弱首选定位器不能启用受控自愈"), {',
    '      code: "SELF_HEAL_PLAN_INVALID",',
    '    });',
    '  }',
    '  const alternatives = (plan.alternatives || []).filter(lanternCandidateEligible);',
    '  if (!alternatives.length) {',
    '    throw Object.assign(new Error("自愈计划没有可安全回退的备选定位器"), {',
    '      code: "SELF_HEAL_PLAN_INVALID",',
    '    });',
    '  }',
    '  const candidates = [',
    '    { locator: plan.primary, source: "primary", stability: "primary" },',
    '    ...alternatives,',
    '  ];',
    '  const attempts: LocatorAttempt[] = [];',
    '  for (let index = 0; index < candidates.length; index += 1) {',
    '    const candidate = candidates[index];',
    '    let count = 0;',
    '    try {',
    '      const locator = buildLanternLocator(page, candidate.locator);',
    '      count = await locator.count();',
    '      if (count !== 1) {',
    '        attempts.push({ index, count, sameSemantic: false, reason: "not_unique" });',
    '        continue;',
    '      }',
    '      const semantic = await readLanternSemantic(locator);',
    '      const sameSemantic = lanternSemanticMatches(plan.semantic, semantic);',
    '      attempts.push({',
    '        index,',
    '        count,',
    '        sameSemantic,',
    '        reason: sameSemantic ? "" : "semantic_mismatch",',
    '      });',
    '      if (!sameSemantic) continue;',
    '      return {',
    '        ...candidate,',
    '        locator,',
    '        locatorSpec: candidate.locator,',
    '        candidateIndex: index,',
    '        healed: index > 0,',
    '        attempts,',
    '      };',
    '    } catch (error) {',
    '      attempts.push({',
    '        index,',
    '        count,',
    '        sameSemantic: false,',
    '        reason: lanternText(error instanceof Error ? error.message : error, 300),',
    '      });',
    '    }',
    '  }',
    '  throw Object.assign(',
    '    new Error("定位器不可用：首选与备选均未找到唯一且语义一致的同一元素"),',
    '    { code: "LOCATOR_UNRESOLVED", attempts },',
    '  );',
    '}',
    '',
    'function recordLanternLocatorEvent(',
    '  plan: LocatorPlan,',
    '  type: "locator.resolved" | "locator.self_healed" | "locator.unresolved",',
    '  resolution: Resolution | null,',
    '  attempts: LocatorAttempt[] = [],',
    '  errorText = "",',
    ') {',
    '  const file =',
    '    process.env.LANTERN_SELF_HEAL_LOG ||',
    '    path.resolve(process.cwd(), "reports", "lantern-self-heal.jsonl");',
    '  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });',
    '  fs.appendFileSync(',
    '    file,',
    '    JSON.stringify({',
    '      contractVersion: 2,',
    '      type,',
    '      at: new Date().toISOString(),',
    '      runId: lanternText(process.env.LANTERN_RUN_ID, 120),',
    '      stepId: lanternText(plan.stepId, 80),',
    '      action: lanternText(plan.action, 40),',
    '      primary: plan.primary,',
    '      selected: resolution?.locatorSpec ?? null,',
    '      source: lanternText(resolution?.source, 120),',
    '      stability: lanternText(resolution?.stability, 40),',
    '      candidateIndex: resolution?.candidateIndex ?? -1,',
    '      attempts,',
    '      ...(errorText ? { error: errorText } : {}),',
    '    }) + "\\n",',
    '    { encoding: "utf8", mode: 0o600 },',
    '  );',
    '}',
    '',
    `${exported ? 'export ' : ''}async function ${actName}(`,
    '  page: Page,',
    '  plan: LocatorPlan,',
    '  operation: (target: Locator) => Promise<void>,',
    ') {',
    '  let resolution: Resolution;',
    '  try {',
    `    resolution = await ${resolveName}(page, plan);`,
    '  } catch (error) {',
    '    const failure = error as Error & { attempts?: LocatorAttempt[] };',
    '    recordLanternLocatorEvent(',
    '      plan,',
    '      "locator.unresolved",',
    '      null,',
    '      failure.attempts || [],',
    '      lanternText(failure.message, 300),',
    '    );',
    '    throw error;',
    '  }',
    '  recordLanternLocatorEvent(',
    '    plan,',
    '    resolution.healed ? "locator.self_healed" : "locator.resolved",',
    '    resolution,',
    '    resolution.attempts,',
    '  );',
    '  await operation(resolution.locator);',
    '  return {',
    '    healed: resolution.healed,',
    '    source: resolution.source,',
    '    candidateIndex: resolution.candidateIndex,',
    '  };',
    '}',
  ].map((line) => {
    if (exported) return line;
    return line.replace(/^export type /, 'type ').replace(/^export /, '');
  });
}

export function renderSelfHealModule() {
  return [
    '/** 由 Lantern 生成；仅改变元素定位，不改变动作参数或断言。 */',
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import type { Locator, Page } from '@playwright/test';",
    '',
    ...runtimeLines({
      resolveName: 'resolveLanternLocator',
      actName: 'lanternAct',
      exported: true,
    }),
    '',
  ].join('\n');
}

export function renderSelfHealInline() {
  return runtimeLines({
    resolveName: '__lanternResolveLocator',
    actName: '__lanternAct',
    exported: false,
  }).join('\n');
}

export function renderSelfHealPythonModule() {
  return [
    '"""由 Lantern 生成；仅改变元素定位，不改变动作参数或断言。"""',
    '',
    'from __future__ import annotations',
    '',
    'import json',
    'import os',
    'import pathlib',
    'from datetime import datetime, timezone',
    'from typing import Any, Callable',
    '',
    'from playwright.sync_api import Locator, Page',
    '',
    '',
    'def _text(value: Any, max_length: int = 200) -> str:',
    '    return " ".join(str(value or "").split()).strip()[:max_length]',
    '',
    '',
    'def _build_locator(page: Page, spec: dict[str, Any]) -> Locator:',
    '    kind = spec.get("kind")',
    '    if kind == "testid":',
    '        return page.get_by_test_id(str(spec.get("value") or ""))',
    '    if kind == "role":',
    '        options: dict[str, Any] = {}',
    '        if _text(spec.get("name")):',
    '            options["name"] = str(spec.get("name"))',
    '            options["exact"] = spec.get("exact") is True',
    '        return page.get_by_role(str(spec.get("role") or ""), **options)',
    '    if kind == "label":',
    '        return page.get_by_label(',
    '            str(spec.get("value") or ""), exact=spec.get("exact") is True',
    '        )',
    '    if kind == "placeholder":',
    '        return page.get_by_placeholder(',
    '            str(spec.get("value") or ""), exact=spec.get("exact") is True',
    '        )',
    '    if kind == "text":',
    '        return page.get_by_text(',
    '            str(spec.get("value") or ""), exact=spec.get("exact") is True',
    '        )',
    '    if kind == "attr":',
    '        value = str(spec.get("value") or "").replace("\\\\", "\\\\\\\\").replace(\'"\', \'\\\\"\')',
    '        return page.locator(f\'[{spec.get("attr")}="{value}"]\')',
    '    if kind == "css":',
    '        return page.locator(str(spec.get("value") or ""))',
    '    raise ValueError(f"不支持的定位器类型：{kind}")',
    '',
    '',
    'def _read_semantic(locator: Locator) -> dict[str, str]:',
    '    return locator.evaluate(',
    '        r"""(element) => {',
    '          const cleanValue = (value) =>',
    '            String(value == null ? "" : value).replace(/\\s+/g, " ").trim();',
    '          const escapeAttr = (value) => String(value).replace(/"/g, \'\\\\"\');',
    '          const tag = element.tagName.toLowerCase();',
    '          const explicit = element.getAttribute("role");',
    '          let role = explicit ? explicit.split(/\\s+/)[0] : "";',
    '          if (!role) {',
    '            if (tag === "input") {',
    '              const type = (element.getAttribute("type") || "text").toLowerCase();',
    '              if (type === "checkbox") role = "checkbox";',
    '              else if (type === "radio") role = "radio";',
    '              else if (type === "range") role = "slider";',
    '              else if (type === "number") role = "spinbutton";',
    '              else if (type === "search") role = "searchbox";',
    '              else if (type === "submit" || type === "button" || type === "reset") role = "button";',
    '              else if (type === "file") role = "button";',
    '              else role = "textbox";',
    '            } else if (tag === "select") {',
    '              role = element.multiple ? "listbox" : "combobox";',
    '            } else if (tag === "textarea") role = "textbox";',
    '            else if (tag === "a") role = element.hasAttribute("href") ? "link" : "";',
    '            else if (tag === "button" || tag === "summary") role = "button";',
    '            else if (/^h[1-6]$/.test(tag)) role = "heading";',
    '            else if (tag === "img") role = "img";',
    '          }',
    '          const labelledBy = element.getAttribute("aria-labelledby");',
    '          let name = "";',
    '          if (labelledBy) {',
    '            name = cleanValue(labelledBy.split(/\\s+/).map((id) =>',
    '              document.getElementById(id)).filter(Boolean).map((node) =>',
    '              cleanValue(node.textContent)).join(" "));',
    '          }',
    '          if (!name) name = cleanValue(element.getAttribute("aria-label"));',
    '          if (!name && element.id) {',
    '            const label = document.querySelector(`label[for="${escapeAttr(element.id)}"]`);',
    '            if (label) name = cleanValue(label.textContent);',
    '          }',
    '          if (!name) {',
    '            const wrapper = element.closest("label");',
    '            if (wrapper && wrapper !== element) name = cleanValue(wrapper.textContent);',
    '          }',
    '          if (!name) name = cleanValue(element.getAttribute("placeholder"));',
    '          if (!name) name = cleanValue(element.getAttribute("alt"));',
    '          if (!name && tag === "input") {',
    '            const type = (element.getAttribute("type") || "text").toLowerCase();',
    '            if (type === "submit" || type === "button" || type === "reset") {',
    '              name = cleanValue(element.value);',
    '            }',
    '          }',
    '          if (!name && tag !== "select" && tag !== "textarea") {',
    '            const content = cleanValue(element.textContent);',
    '            if (content && content.length <= 60) name = content;',
    '          }',
    '          if (!name) {',
    '            const icon = element.querySelector("[aria-label]");',
    '            if (icon) name = cleanValue(icon.getAttribute("aria-label"));',
    '          }',
    '          if (!name) {',
    '            const use = element.querySelector("use");',
    '            const href = (use && (use.getAttribute("href") || use.getAttribute("xlink:href"))) || "";',
    '            if (href) name = cleanValue(href.replace(/^#/, "").replace(/^icon-/, ""));',
    '          }',
    '          if (!name) {',
    '            const svgTitle = element.querySelector("svg title");',
    '            if (svgTitle) name = cleanValue(svgTitle.textContent);',
    '          }',
    '          if (!name) name = cleanValue(element.getAttribute("title"));',
    '          return {',
    '            tag, role, name,',
    '            testId: cleanValue(element.getAttribute("data-testid") ||',
    '              element.getAttribute("data-test-id") || element.getAttribute("data-test")),',
    '          };',
    '        }"""',
    '    )',
    '',
    '',
    'def _same_semantic(expected: dict[str, Any], actual: dict[str, Any]) -> bool:',
    '    if not expected.get("strong") or not actual:',
    '        return False',
    '    if expected.get("testId") and actual.get("testId") == expected.get("testId"):',
    '        return True',
    '    if expected.get("testId") and actual.get("testId"):',
    '        return False',
    '    if expected.get("role") and actual.get("role") != expected.get("role"):',
    '        return False',
    '    if expected.get("tag") and actual.get("tag") != expected.get("tag"):',
    '        return False',
    '    if expected.get("name"):',
    '        return actual.get("name") == expected.get("name")',
    '    return False',
    '',
    '',
    'def _spec_stability(spec: dict[str, Any]) -> str:',
    '    if spec.get("nth") is not None:',
    '        return "order-dependent"',
    '    if spec.get("kind") == "testid":',
    '        return "strong"',
    '    if (',
    '        spec.get("kind") == "role"',
    '        and spec.get("role")',
    '        and spec.get("name")',
    '        and spec.get("exact") is True',
    '    ):',
    '        return "strong"',
    '    if spec.get("kind") == "css":',
    '        value = str(spec.get("value") or "")',
    '        if value.count("nth-of-type") >= 2 or len(value.split(">")) >= 4:',
    '            return "fragile"',
    '    return "medium"',
    '',
    '',
    'def _spec_eligible(spec: dict[str, Any]) -> bool:',
    '    return isinstance(spec, dict) and spec.get("nth") is None and _spec_stability(spec) in {"strong", "medium"}',
    '',
    '',
    'def resolve_lantern_locator(page: Page, plan: dict[str, Any]) -> tuple[Locator, dict[str, Any]]:',
    '    primary = plan.get("primary") if isinstance(plan, dict) else None',
    '    semantic = plan.get("semantic") if isinstance(plan, dict) else None',
    '    if not isinstance(primary, dict) or not isinstance(semantic, dict) or not semantic.get("strong"):',
    '        raise RuntimeError("SELF_HEAL_PLAN_INVALID: 自愈计划缺少稳定的首选定位器或强语义指纹")',
    '    if primary.get("nth") is not None:',
    '        raise RuntimeError("SELF_HEAL_PLAN_INVALID: 顺序依赖定位器不能启用受控自愈")',
    '    if not _spec_eligible(primary):',
    '        raise RuntimeError("SELF_HEAL_PLAN_INVALID: 脆弱首选定位器不能启用受控自愈")',
    '    alternatives = [',
    '        item for item in (plan.get("alternatives") or [])',
    '        if isinstance(item, dict)',
    '        and _spec_eligible(item.get("locator"))',
    '    ]',
    '    if not alternatives:',
    '        raise RuntimeError("SELF_HEAL_PLAN_INVALID: 自愈计划没有可安全回退的备选定位器")',
    '    candidates = [{"locator": primary, "source": "primary", "stability": "primary"}] + alternatives',
    '    for index, candidate in enumerate(candidates):',
    '        try:',
    '            locator = _build_locator(page, candidate["locator"])',
    '            if locator.count() != 1:',
    '                continue',
    '            if not _same_semantic(semantic, _read_semantic(locator)):',
    '                continue',
    '            return locator, {',
    '                "locatorSpec": candidate["locator"],',
    '                "candidateIndex": index,',
    '                "source": candidate.get("source") or "",',
    '                "stability": candidate.get("stability") or "",',
    '                "healed": index > 0,',
    '            }',
    '        except Exception:',
    '            continue',
    '    raise RuntimeError("LOCATOR_UNRESOLVED: 未找到唯一且语义一致的同一元素")',
    '',
    '',
    'def _record_locator_event(',
    '    plan: dict[str, Any],',
    '    event_type: str,',
    '    resolution: dict[str, Any] | None = None,',
    '    error_text: str = "",',
    ') -> None:',
    '    file = pathlib.Path(',
    '        os.environ.get("LANTERN_SELF_HEAL_LOG")',
    '        or pathlib.Path.cwd() / "reports" / "lantern-self-heal.jsonl"',
    '    )',
    '    file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)',
    '    record = {',
    '        "contractVersion": 2,',
    '        "type": event_type,',
    '        "at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),',
    '        "runId": _text(os.environ.get("LANTERN_RUN_ID"), 120),',
    '        "stepId": _text(plan.get("stepId"), 80),',
    '        "action": _text(plan.get("action"), 40),',
    '        "primary": plan.get("primary"),',
    '        "selected": (resolution or {}).get("locatorSpec"),',
    '        "source": _text((resolution or {}).get("source"), 120),',
    '        "stability": _text((resolution or {}).get("stability"), 40),',
    '        "candidateIndex": (resolution or {}).get("candidateIndex", -1),',
    '        "attempts": [],',
    '        **({"error": _text(error_text, 300)} if error_text else {}),',
    '    }',
    '    with file.open("a", encoding="utf-8") as stream:',
    '        stream.write(json.dumps(record, ensure_ascii=False) + "\\n")',
    '',
    '',
    'def lantern_act(',
    '    page: Page,',
    '    plan: dict[str, Any],',
    '    operation: Callable[[Locator], Any],',
    ') -> dict[str, Any]:',
    '    try:',
    '        locator, resolution = resolve_lantern_locator(page, plan)',
    '    except Exception as error:',
    '        _record_locator_event(plan, "locator.unresolved", error_text=str(error))',
    '        raise',
    '    _record_locator_event(',
    '        plan,',
    '        "locator.self_healed" if resolution["healed"] else "locator.resolved",',
    '        resolution,',
    '    )',
    '    operation(locator)',
    '    return {',
    '        "healed": resolution["healed"],',
    '        "source": resolution["source"],',
    '        "candidateIndex": resolution["candidateIndex"],',
    '    }',
    '',
  ].join('\n');
}
