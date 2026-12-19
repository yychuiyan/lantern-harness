/**
 * 无障碍审计：axe-core 规则结果 + 键盘 Tab 导航审计。
 *
 * 结果独立保存在当前空间的 `.lantern/local/uiauto/accessibility/`，不依赖
 * 7 天会话 TTL。模型或客户端拿到的是结构化问题和脱敏 DOM 摘要；审计不会
 * 触发 Enter / Space、填写表单或改变页面业务数据。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { redactObservationText } from './observations.mjs';

export const ACCESSIBILITY_CONTRACT_VERSION = 1;
export const ACCESSIBILITY_AUDIT_VERSION = 1;
export const ACCESSIBILITY_STATUSES = Object.freeze(['passed', 'issues']);
export const ACCESSIBILITY_IMPACTS = Object.freeze(['minor', 'moderate', 'serious', 'critical']);
export const ACCESSIBILITY_TAGS = Object.freeze([
  'wcag2a',
  'wcag2aa',
  'wcag21a',
  'wcag21aa',
  'wcag22aa',
]);
export const ACCESSIBILITY_DEFAULT_TAGS = Object.freeze([...ACCESSIBILITY_TAGS]);
export const ACCESSIBILITY_KEYBOARD_CHECKS = Object.freeze([
  'positive-tabindex',
  'keyboard-focus-trap',
  'keyboard-focus-lost',
  'focus-indicator-missing',
  'keyboard-order-truncated',
]);

const DIR_NAME = 'accessibility';
const AUDITS_DIR_NAME = 'audits';
const SAFE_ID = /^[A-Za-z0-9_-]{1,96}$/;
const SAFE_AUDIT_ID = /^a11y_[A-Za-z0-9_-]{1,96}$/;
const MAX_HTML_LENGTH = 1800;
const MAX_SUMMARY_LENGTH = 1600;
const MAX_TARGETS = 12;

const IMPACT_RANK = Object.freeze({
  minor: 1,
  moderate: 2,
  serious: 3,
  critical: 4,
  unknown: 0,
});

function clean(value, max = 500) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function fail(message, statusCode = 400, code = '') {
  throw Object.assign(new Error(message), { statusCode, code });
}

function requireMatch(value, pattern, label) {
  const text = String(value ?? '').trim();
  if (!pattern.test(text)) fail(`${label}不合法`, 400, 'ACCESSIBILITY_INPUT_INVALID');
  return text;
}

function optionalId(value, label) {
  const id = clean(value, 96);
  if (!id) return '';
  return requireMatch(id, SAFE_ID, label);
}

function finiteInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(number)));
}

function auditDir(baseDir) {
  return path.join(path.resolve(baseDir), DIR_NAME, AUDITS_DIR_NAME);
}

function auditFile(baseDir, id) {
  return path.join(auditDir(baseDir), `${requireMatch(id, SAFE_AUDIT_ID, '无障碍审计 ID')}.json`);
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export function normalizeAccessibilityScanOptions(raw = {}) {
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.map((item) => clean(item, 40)).filter(Boolean))]
    : [...ACCESSIBILITY_DEFAULT_TAGS];
  const invalid = tags.find((tag) => !ACCESSIBILITY_TAGS.includes(tag));
  if (!tags.length || invalid) {
    fail(
      `无障碍标签只能从 ${ACCESSIBILITY_TAGS.join(' / ')} 中选择`,
      400,
      'ACCESSIBILITY_TAG_INVALID',
    );
  }
  const failOnImpact = ACCESSIBILITY_IMPACTS.includes(raw.failOnImpact)
    ? raw.failOnImpact
    : 'serious';
  return {
    tags: tags.sort(
      (left, right) => ACCESSIBILITY_TAGS.indexOf(left) - ACCESSIBILITY_TAGS.indexOf(right),
    ),
    includeBestPractices: raw.includeBestPractices === true,
    failOnImpact,
    keyboard: raw.keyboard !== false,
    maxTabs: finiteInt(raw.maxTabs, 80, 1, 200),
    maxViolations: finiteInt(raw.maxViolations, 100, 1, 500),
    maxNodesPerViolation: finiteInt(raw.maxNodesPerViolation, 20, 1, 100),
  };
}

function impactOf(value) {
  return ACCESSIBILITY_IMPACTS.includes(value) ? value : null;
}

function normalizeTargets(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, MAX_TARGETS)
    .flatMap((entry) => (Array.isArray(entry) ? entry : [entry]))
    .map((entry) => redactObservationText(entry).slice(0, 600))
    .filter(Boolean)
    .slice(0, MAX_TARGETS);
}

function normalizeAxeNode(node) {
  return {
    html: redactObservationText(node?.html || '').slice(0, MAX_HTML_LENGTH),
    target: normalizeTargets(node?.target),
    failureSummary: redactObservationText(node?.failureSummary || '').slice(0, MAX_SUMMARY_LENGTH),
    impact: impactOf(node?.impact),
  };
}

function normalizeAxeRule(rule, maxNodes) {
  const nodes = Array.isArray(rule?.nodes) ? rule.nodes : [];
  const impact = impactOf(rule?.impact);
  return {
    id: clean(rule?.id, 120),
    impact,
    help: redactObservationText(rule?.help || '').slice(0, 500),
    description: redactObservationText(rule?.description || '').slice(0, 1000),
    helpUrl: clean(rule?.helpUrl, 1000),
    tags: Array.isArray(rule?.tags)
      ? [...new Set(rule.tags.map((tag) => clean(tag, 80)).filter(Boolean))].slice(0, 40)
      : [],
    nodeCount: nodes.length,
    nodes: nodes.slice(0, maxNodes).map(normalizeAxeNode),
    truncatedNodes: Math.max(0, nodes.length - maxNodes),
  };
}

export function summarizeAccessibilityResults(raw = {}, rawOptions = {}) {
  const options = normalizeAccessibilityScanOptions(rawOptions);
  const violations = Array.isArray(raw.violations) ? raw.violations : [];
  const incomplete = Array.isArray(raw.incomplete) ? raw.incomplete : [];
  const byImpact = Object.fromEntries(
    [...ACCESSIBILITY_IMPACTS, 'unknown'].map((impact) => [impact, { rules: 0, nodes: 0 }]),
  );
  let violationNodes = 0;
  for (const rule of violations) {
    const key = impactOf(rule?.impact) || 'unknown';
    byImpact[key].rules += 1;
    const nodeCount = Array.isArray(rule?.nodes) ? rule.nodes.length : 0;
    byImpact[key].nodes += nodeCount;
    violationNodes += nodeCount;
  }
  const contrastViolations = violations.filter((rule) => rule?.id === 'color-contrast');
  const contrastIncomplete = incomplete.filter((rule) => rule?.id === 'color-contrast');
  const contrastNodes = contrastViolations.reduce(
    (sum, rule) => sum + (Array.isArray(rule?.nodes) ? rule.nodes.length : 0),
    0,
  );
  const contrastIncompleteNodes = contrastIncomplete.reduce(
    (sum, rule) => sum + (Array.isArray(rule?.nodes) ? rule.nodes.length : 0),
    0,
  );
  const incompleteNodes = incomplete.reduce(
    (sum, rule) => sum + (Array.isArray(rule?.nodes) ? rule.nodes.length : 0),
    0,
  );
  const threshold = IMPACT_RANK[options.failOnImpact];
  const blockingViolations = violations.filter(
    (rule) => (IMPACT_RANK[impactOf(rule?.impact) || 'unknown'] || 0) >= threshold,
  ).length;
  const sorted = violations
    .slice()
    .sort(
      (left, right) =>
        (IMPACT_RANK[impactOf(right?.impact) || 'unknown'] || 0) -
          (IMPACT_RANK[impactOf(left?.impact) || 'unknown'] || 0) ||
        String(left?.id || '').localeCompare(String(right?.id || '')),
    );
  const violationRules = sorted
    .slice(0, options.maxViolations)
    .map((rule) => normalizeAxeRule(rule, options.maxNodesPerViolation));
  const incompleteRules = incomplete
    .slice()
    .sort((left, right) => String(left?.id || '').localeCompare(String(right?.id || '')))
    .slice(0, options.maxViolations)
    .map((rule) => normalizeAxeRule(rule, options.maxNodesPerViolation));
  return {
    status: blockingViolations ? 'issues' : 'passed',
    engine: {
      name: 'axe-core',
      version: clean(raw.testEngine?.version, 40),
    },
    options,
    summary: {
      violations: violations.length,
      violationNodes,
      truncatedViolations: Math.max(0, violations.length - violationRules.length),
      incomplete: incomplete.length,
      incompleteNodes,
      truncatedIncomplete: Math.max(0, incomplete.length - incompleteRules.length),
      blockingViolations,
      byImpact,
      contrast: {
        violations: contrastViolations.length,
        violationNodes: contrastNodes,
        incomplete: contrastIncomplete.length,
        incompleteNodes: contrastIncompleteNodes,
      },
    },
    violations: violationRules,
    incomplete: incompleteRules,
  };
}

function normalizeKeyboardOrder(raw, maxTabs) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, maxTabs).map((item, index) => ({
    index: index + 1,
    key: clean(item?.key, 80),
    tag: clean(item?.tag, 40).toLowerCase(),
    role: clean(item?.role, 60),
    name: redactObservationText(item?.name || '').slice(0, 300),
    id: clean(item?.id, 120),
    testId: clean(item?.testId, 120),
    href: redactObservationText(item?.href || '').slice(0, 500),
    tabIndex: Number.isInteger(item?.tabIndex) ? item.tabIndex : 0,
    focusVisible: item?.focusVisible === true ? true : item?.focusVisible === false ? false : null,
    focusIndicator: item?.focusIndicator === true,
  }));
}

export function normalizeKeyboardAudit(raw = {}, options = {}) {
  const maxTabs = finiteInt(options.maxTabs, 80, 1, 200);
  return {
    enabled: raw.enabled !== false,
    focusableCount: finiteInt(raw.focusableCount, 0, 0, 100_000),
    tabbableCount: finiteInt(raw.tabbableCount, 0, 0, 100_000),
    positiveTabindexCount: finiteInt(raw.positiveTabindexCount, 0, 0, 100_000),
    truncatedCandidates: raw.truncatedCandidates === true,
    scannedTabs: finiteInt(raw.scannedTabs, 0, 0, maxTabs),
    cycleDetected: raw.cycleDetected === true,
    possibleTrap: raw.possibleTrap === true,
    truncatedTabs: raw.truncatedTabs === true,
    focusLostCount: finiteInt(raw.focusLostCount, 0, 0, maxTabs),
    missingFocusIndicators: finiteInt(raw.missingFocusIndicators, 0, 0, maxTabs),
    order: normalizeKeyboardOrder(raw.order, maxTabs),
    issues: Array.isArray(raw.issues)
      ? raw.issues.slice(0, 50).map((issue) => ({
          id: clean(issue?.id, 120),
          impact: impactOf(issue?.impact) || 'moderate',
          message: redactObservationText(issue?.message || '').slice(0, 600),
          count: finiteInt(issue?.count, 0, 0, 100_000),
          elements: Array.isArray(issue?.elements)
            ? issue.elements.slice(0, 20).map((item) => ({
                tag: clean(item?.tag, 40).toLowerCase(),
                role: clean(item?.role, 60),
                name: redactObservationText(item?.name || '').slice(0, 300),
                id: clean(item?.id, 120),
                testId: clean(item?.testId, 120),
              }))
            : [],
        }))
      : [],
  };
}

function publicAudit(record) {
  const { imageFile: _imageFile, ...view } = record;
  return view;
}

export function saveAccessibilityAudit(baseDir, raw = {}, context = {}) {
  const options = normalizeAccessibilityScanOptions(raw.options || {});
  const axe =
    raw.axeSummary &&
    raw.axeSummary.summary &&
    Array.isArray(raw.axeSummary.violations) &&
    Array.isArray(raw.axeSummary.incomplete)
      ? raw.axeSummary
      : summarizeAccessibilityResults(raw.axe || {}, options);
  const keyboard = normalizeKeyboardAudit(raw.keyboard || { enabled: false }, options);
  const frames = raw.frames || {};
  const threshold = IMPACT_RANK[options.failOnImpact] || IMPACT_RANK.serious;
  const keyboardBlocking = keyboard.issues.filter(
    (issue) => (IMPACT_RANK[issue.impact] || 0) >= threshold,
  ).length;
  const status = axe.summary.blockingViolations || keyboardBlocking ? 'issues' : 'passed';
  const id = `a11y_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  const createdAt = context.capturedAt ? new Date(context.capturedAt) : new Date();
  if (!Number.isFinite(createdAt.getTime())) {
    fail('无障碍审计时间不合法', 400, 'ACCESSIBILITY_INPUT_INVALID');
  }
  const record = {
    version: ACCESSIBILITY_AUDIT_VERSION,
    contractVersion: ACCESSIBILITY_CONTRACT_VERSION,
    kind: 'accessibility-audit',
    id,
    createdAt: createdAt.toISOString(),
    sessionId: optionalId(context.sessionId, '会话 ID'),
    runId: optionalId(context.runId, '运行 ID'),
    stepId: optionalId(context.stepId, '步骤 ID'),
    url: redactObservationText(context.url || '').slice(0, 4000),
    title: redactObservationText(context.title || '').slice(0, 1000),
    scope: {
      mainDocument: true,
      totalFrames: finiteInt(frames.totalFrames, 1, 1, 10_000),
      scannedFrames: 1,
      skippedFrames: finiteInt(frames.skippedFrames, 0, 0, 10_000),
    },
    status,
    failOnImpact: options.failOnImpact,
    tags: options.tags,
    includeBestPractices: options.includeBestPractices,
    engine: axe.engine,
    summary: {
      ...axe.summary,
      blockingFindings: axe.summary.blockingViolations + keyboardBlocking,
      keyboardIssues: keyboard.issues.length,
      keyboardSeriousOrCritical: keyboard.issues.filter(
        (issue) => issue.impact === 'serious' || issue.impact === 'critical',
      ).length,
    },
    violations: axe.violations,
    incomplete: axe.incomplete,
    keyboard,
  };
  writeJsonAtomic(auditFile(baseDir, id), record);
  return publicAudit(record);
}

export function readAccessibilityAudit(baseDir, id) {
  let record;
  try {
    record = readJson(auditFile(baseDir, id));
  } catch {
    fail('无障碍审计记录损坏', 500, 'ACCESSIBILITY_STORE_CORRUPT');
  }
  if (
    !record ||
    record.id !== id ||
    record.version !== ACCESSIBILITY_AUDIT_VERSION ||
    record.kind !== 'accessibility-audit'
  ) {
    return null;
  }
  return publicAudit(record);
}

export function getAccessibilityAudit(baseDir, id) {
  const record = readAccessibilityAudit(baseDir, id);
  if (!record) fail('无障碍审计不存在', 404, 'ACCESSIBILITY_AUDIT_NOT_FOUND');
  return record;
}

export function listAccessibilityAudits(baseDir, raw = {}) {
  const dir = auditDir(baseDir);
  const status = ACCESSIBILITY_STATUSES.includes(raw.status) ? raw.status : '';
  const sessionId = raw.sessionId ? optionalId(raw.sessionId, '会话 ID') : '';
  const items = [];
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json') || !name.startsWith('a11y_')) continue;
      const record = readAccessibilityAudit(baseDir, name.slice(0, -5));
      if (!record) continue;
      if (status && record.status !== status) continue;
      if (sessionId && record.sessionId !== sessionId) continue;
      items.push(record);
    }
  }
  items.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  const limit = Math.max(1, Math.min(100, Number(raw.limit) || 20));
  const offset = Math.max(0, Math.trunc(Number(raw.offset) || 0));
  const page = items.slice(offset, offset + limit);
  return {
    contractVersion: ACCESSIBILITY_CONTRACT_VERSION,
    audits: page,
    total: items.length,
    limit,
    offset,
    nextOffset: offset + page.length < items.length ? offset + page.length : null,
  };
}

export function pruneAccessibilityAudits(baseDir, raw = {}) {
  if (raw.confirm !== true) {
    fail('清理无障碍审计必须显式传入 confirm=true', 400, 'CONFIRM_REQUIRED');
  }
  const retainDays = finiteInt(raw.retainDays, 30, 1, 3650);
  const cutoff = Date.now() - retainDays * 24 * 60 * 60 * 1000;
  const dir = auditDir(baseDir);
  let removed = 0;
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json') || !name.startsWith('a11y_')) continue;
      const id = name.slice(0, -5);
      const record = readAccessibilityAudit(baseDir, id);
      const stamp = Date.parse(record?.createdAt || '');
      if (!record || !Number.isFinite(stamp) || stamp >= cutoff) continue;
      fs.rmSync(auditFile(baseDir, id), { force: true });
      removed += 1;
    }
  }
  return {
    contractVersion: ACCESSIBILITY_CONTRACT_VERSION,
    retainDays,
    cutoff: new Date(cutoff).toISOString(),
    removed,
  };
}

export function accessibilityContractSummary() {
  return {
    version: ACCESSIBILITY_CONTRACT_VERSION,
    statuses: [...ACCESSIBILITY_STATUSES],
    impacts: [...ACCESSIBILITY_IMPACTS],
    tags: [...ACCESSIBILITY_TAGS],
    keyboardChecks: [...ACCESSIBILITY_KEYBOARD_CHECKS],
  };
}
