import { readOracleProviderConfig } from './config-store.mjs';
import { cleanupFixture, readFixtureLedger } from './fixture-service.mjs';

export const RUN_FIXTURE_CLEANUP_VERSION = 1;

function safeError(error, root = '') {
  let message = String(error?.message || error || '清理失败');
  if (root) message = message.replaceAll(root, '[space]');
  return message.slice(0, 1000);
}

export function normalizeRunFixtureIds(root, value, namespaceRunId) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20) {
    throw Object.assign(new Error('fixtureIds 必须是最多 20 项的数组'), { statusCode: 400 });
  }
  const ids = [...new Set(value.map((item) => String(item || '').trim()).filter(Boolean))];
  if (!ids.length) return [];
  const runId = String(namespaceRunId || '').trim();
  if (!runId) {
    throw Object.assign(new Error('使用 fixtureIds 时必须提供 idempotencyKey 作为夹具命名空间'), {
      statusCode: 400,
    });
  }
  for (const fixtureId of ids) {
    const ledger = readFixtureLedger(root, fixtureId);
    if (ledger.namespace?.runId !== runId) {
      throw Object.assign(new Error('fixture 账本不属于当前任务的命名空间'), { statusCode: 403 });
    }
    if (ledger.execution?.status !== 'applied') {
      throw Object.assign(new Error('fixture 账本不是可关联的活动数据'), { statusCode: 409 });
    }
  }
  return ids;
}

export async function cleanupRunFixtures(options = {}) {
  const root = String(options.root || '');
  const run = options.run || {};
  const ids = Array.isArray(run.fixtureIds)
    ? [...new Set(run.fixtureIds.map((item) => String(item || '').trim()).filter(Boolean))]
    : [];
  if (!ids.length) return null;
  const startedAt = new Date().toISOString();
  let providers;
  let configError = '';
  try {
    providers = options.providers || readOracleProviderConfig(root).providers;
  } catch (error) {
    configError = safeError(error, root);
    providers = [];
  }
  const items = [];
  for (const fixtureId of ids) {
    if (configError) {
      items.push({
        fixtureId,
        clean: false,
        unresolved: 1,
        executionStatus: '',
        warnings: [{ code: 'provider_config_invalid', message: configError }],
        error: configError,
      });
      continue;
    }
    try {
      const result = await cleanupFixture({
        root,
        providers,
        fixtureId,
        maxAttempts: options.maxAttempts || 3,
        timeoutMs: options.timeoutMs || 30_000,
      });
      items.push({
        fixtureId,
        clean: result.clean === true,
        unresolved: Number(result.cleanup?.unresolved) || 0,
        executionStatus: String(result.ledger?.execution?.status || ''),
        warnings: Array.isArray(result.cleanup?.warnings)
          ? result.cleanup.warnings.slice(0, 20)
          : [],
        error: '',
      });
    } catch (error) {
      items.push({
        fixtureId,
        clean: false,
        unresolved: 1,
        executionStatus: '',
        warnings: [{ code: 'fixture_cleanup_error', message: safeError(error, root) }],
        error: safeError(error, root),
      });
    }
  }
  const clean = items.every((item) => item.clean);
  const finishedAt = new Date().toISOString();
  return {
    version: RUN_FIXTURE_CLEANUP_VERSION,
    status: clean ? 'cleaned' : 'cleanup_failed',
    clean,
    reason: String(options.reason || 'completed').slice(0, 80),
    fixtureIds: ids,
    items,
    unresolved: items.reduce((sum, item) => sum + item.unresolved, 0),
    startedAt,
    finishedAt,
  };
}
