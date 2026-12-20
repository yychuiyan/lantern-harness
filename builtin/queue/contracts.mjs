export const QUEUE_CONTRACT_VERSION = 1;
export const QUEUE_API = '/__tb_queue';

export const QUEUE_TASK_STATES = Object.freeze([
  'queued',
  'running',
  'cancelling',
  'succeeded',
  'failed',
  'blocked',
  'cancelled',
]);

export const QUEUE_TERMINAL_STATES = new Set(['succeeded', 'failed', 'blocked', 'cancelled']);

export const QUEUE_TASK_KINDS = Object.freeze([
  'agent_run',
  'automation_batch',
  'api_run',
  'perf_run',
  'platform_run',
  'case_item',
  'case_execution_plan',
  'custom',
]);

const CAPABILITY_KEYS = ['browsers', 'projects', 'credentials', 'tags'];

function uniqueStrings(value, label, maxItems = 50, maxLength = 120) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${label} 必须是数组`);
  const result = [...new Set(value.map((item) => String(item ?? '').trim()).filter(Boolean))];
  if (result.length > maxItems || result.some((item) => item.length > maxLength)) {
    throw new Error(`${label} 数量或长度超过限制`);
  }
  return result;
}

export function normalizeWorkerCapabilities(input = {}) {
  return {
    browsers: uniqueStrings(input.browsers, 'Worker browsers'),
    os: String(input.os || '')
      .trim()
      .slice(0, 60),
    projects: uniqueStrings(input.projects, 'Worker projects'),
    credentials: uniqueStrings(input.credentials, 'Worker credentials'),
    tags: uniqueStrings(input.tags, 'Worker tags'),
  };
}

export function normalizeTaskRequirements(input = {}) {
  return {
    browsers: uniqueStrings(input.browsers, 'required browsers'),
    os: uniqueStrings(input.os, 'required OS', 10, 60),
    projects: uniqueStrings(input.projects, 'required projects'),
    credentials: uniqueStrings(input.credentials, 'required credentials'),
    tags: uniqueStrings(input.tags, 'required tags'),
  };
}

function subset(required, available) {
  if (!required.length) return true;
  if (available.includes('*')) return true;
  return required.every((item) => available.includes(item));
}

export function workerMatchesTask(capabilitiesInput, requirementsInput) {
  const capabilities = normalizeWorkerCapabilities(capabilitiesInput);
  const requirements = normalizeTaskRequirements(requirementsInput);
  if (!subset(requirements.browsers, capabilities.browsers)) return false;
  if (requirements.os.length && !requirements.os.includes(capabilities.os)) return false;
  if (!subset(requirements.projects, capabilities.projects)) return false;
  if (!subset(requirements.credentials, capabilities.credentials)) return false;
  if (!subset(requirements.tags, capabilities.tags)) return false;
  return true;
}

export function queueContractSummary() {
  return {
    version: QUEUE_CONTRACT_VERSION,
    states: [...QUEUE_TASK_STATES],
    terminalStates: [...QUEUE_TERMINAL_STATES],
    kinds: [...QUEUE_TASK_KINDS],
    capabilityKeys: ['browsers', 'os', 'projects', 'credentials', 'tags'],
  };
}

export { CAPABILITY_KEYS };
