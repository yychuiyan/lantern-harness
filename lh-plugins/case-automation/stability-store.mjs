import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const STABILITY_VERSION = 1;
export const STABILITY_CATEGORIES = Object.freeze([
  'flaky',
  'locator',
  'data',
  'environment',
  'unknown',
]);

function stabilityFile(root) {
  return path.join(path.resolve(root), '.lantern', 'local', 'case-automation', 'stability.json');
}

function emptyState() {
  return {
    version: STABILITY_VERSION,
    revision: 0,
    cases: {},
    reviews: [],
    repairs: [],
    reexplores: [],
    updatedAt: '',
  };
}

function normalizeState(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const cases =
    source.cases && typeof source.cases === 'object' && !Array.isArray(source.cases)
      ? source.cases
      : {};
  return {
    version: STABILITY_VERSION,
    revision: Math.max(0, Math.trunc(Number(source.revision) || 0)),
    cases,
    reviews: Array.isArray(source.reviews) ? source.reviews : [],
    repairs: Array.isArray(source.repairs) ? source.repairs : [],
    reexplores: Array.isArray(source.reexplores) ? source.reexplores : [],
    updatedAt: String(source.updatedAt || ''),
  };
}

function writeState(root, state) {
  const file = stabilityFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readStabilityState(root) {
  try {
    return normalizeState(JSON.parse(fs.readFileSync(stabilityFile(root), 'utf8')));
  } catch {
    return emptyState();
  }
}

export function mutateStabilityState(root, expectedRevision, updater) {
  const current = readStabilityState(root);
  const expected = Number(expectedRevision);
  if (!Number.isInteger(expected) || expected !== current.revision) {
    throw Object.assign(new Error('稳定性治理数据已变化，请读取最新 revision 后重试'), {
      code: 'STABILITY_REVISION_CONFLICT',
      statusCode: 409,
      currentRevision: current.revision,
    });
  }
  const draft = JSON.parse(JSON.stringify(current));
  const changed = updater(draft) || draft;
  const next = {
    ...changed,
    version: STABILITY_VERSION,
    revision: current.revision + 1,
    updatedAt: new Date().toISOString(),
  };
  writeState(root, next);
  return next;
}

export function isolatedAutomationCases(root) {
  const state = readStabilityState(root);
  return Object.values(state.cases).filter((item) => item?.isolated === true);
}
