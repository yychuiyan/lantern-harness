import { LOCATOR_KINDS } from './contracts.mjs';

export const LOCATOR_ALTERNATIVE_LIMIT = 6;
export const LOCATOR_STABILITY_LEVELS = Object.freeze([
  'strong',
  'medium',
  'order-dependent',
  'fragile',
]);

function clean(value, max = 200) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function normalizeLocatorSpec(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = String(raw.kind ?? '').trim();
  if (!LOCATOR_KINDS.includes(kind)) return null;
  const spec = { kind };
  if (kind === 'role') {
    const role = String(raw.role ?? '').trim();
    if (!role) return null;
    spec.role = role;
    if (raw.name != null && String(raw.name).trim()) {
      spec.name = String(raw.name).trim();
      spec.exact = raw.exact !== false;
    }
  } else if (kind === 'attr') {
    const attr = String(raw.attr ?? '').trim();
    const value = String(raw.value ?? '').trim();
    if (!attr || !value) return null;
    spec.attr = attr;
    spec.value = value;
  } else {
    const value = String(raw.value ?? '').trim();
    if (!value) return null;
    spec.value = value;
    if (kind === 'label' || kind === 'placeholder' || kind === 'text') {
      spec.exact = raw.exact !== false;
    }
  }
  if (Number.isInteger(raw.nth) && raw.nth >= 0) spec.nth = Number(raw.nth);
  return spec;
}

export function normalizeLocatorSemantic(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const semantic = {
    tag: clean(raw.tag, 40).toLowerCase(),
    role: clean(raw.role, 40).toLowerCase(),
    name: clean(raw.name, 200),
    testId: clean(raw.testId, 200),
  };
  semantic.strong = Boolean(semantic.testId || semantic.name);
  return semantic;
}

export function buildLocatorSemantic(info) {
  return normalizeLocatorSemantic({
    tag: info?.tag,
    role: info?.role,
    name: info?.name,
    testId: info?.testId,
  });
}

export function locatorStability(candidate) {
  const locator = candidate?.locator || candidate || {};
  if (Number.isInteger(locator.nth)) return 'order-dependent';
  if (locator.kind === 'testid') return 'strong';
  if (locator.kind === 'role' && locator.role && locator.name && locator.exact === true) {
    return 'strong';
  }
  if (locator.kind === 'css') {
    const value = String(locator.value || '');
    const nth = (value.match(/nth-of-type/g) || []).length;
    if (nth >= 2 || value.split('>').length >= 4) return 'fragile';
    return 'medium';
  }
  if (['label', 'placeholder', 'attr'].includes(locator.kind)) return 'medium';
  if (locator.kind === 'role' && locator.name) return 'medium';
  return 'medium';
}

export function isSelfHealEligible(candidate) {
  const locator = candidate?.locator || candidate;
  const stability = locatorStability(locator);
  return Boolean(
    locator && !Number.isInteger(locator.nth) && (stability === 'strong' || stability === 'medium'),
  );
}

export function normalizeLocatorAlternatives(raw) {
  if (!Array.isArray(raw)) return [];
  const result = [];
  const seen = new Set();
  for (const item of raw) {
    const locator = normalizeLocatorSpec(item?.locator || item);
    if (!locator) continue;
    const key = JSON.stringify(locator);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      locator,
      source: clean(item?.source, 120),
      stability: LOCATOR_STABILITY_LEVELS.includes(item?.stability)
        ? item.stability
        : locatorStability(locator),
      score: Math.max(0, Math.min(100, Number(item?.score) || 0)),
    });
    if (result.length >= LOCATOR_ALTERNATIVE_LIMIT) break;
  }
  return result;
}

export function semanticMatches(expectedInput, actualInput) {
  const expected = normalizeLocatorSemantic(expectedInput);
  const actual = normalizeLocatorSemantic(actualInput);
  if (!expected?.strong || !actual) return false;
  if (expected.testId && actual.testId === expected.testId) return true;
  if (expected.testId && actual.testId) return false;
  if (expected.role && actual.role !== expected.role) return false;
  if (expected.tag && actual.tag !== expected.tag) return false;
  if (expected.name) return actual.name === expected.name;
  // 只有 testid 属于强指纹时，不能用 role / tag 单独兜底，否则会误命中同类元素。
  return false;
}

export function locatorAlternativePlan(step, fallbackId = '') {
  if (!step?.locator || !step.locatorAlternatives?.length) return null;
  if (step.selfHeal?.enabled === false) return null;
  const semantic = normalizeLocatorSemantic(step.locatorSemantic);
  if (!semantic?.strong) return null;
  const primary = normalizeLocatorSpec(step.locator);
  if (!primary || !isSelfHealEligible(primary)) return null;
  const primaryKey = JSON.stringify(primary);
  const alternatives = normalizeLocatorAlternatives(
    step.locatorAlternatives.filter((item) => {
      const locator = normalizeLocatorSpec(item?.locator || item);
      return locator && JSON.stringify(locator) !== primaryKey && isSelfHealEligible(locator);
    }),
  );
  if (!alternatives.length) return null;
  return {
    stepId: clean(step.planStepId || step.id || fallbackId, 80),
    action: clean(step.action, 40),
    primary,
    alternatives,
    semantic,
  };
}
