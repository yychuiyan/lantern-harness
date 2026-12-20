import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MCP_CAPABILITY_VERSION, mcpCapabilityManifest } from '../../builtin/mcp/capabilities.mjs';

describe('MCP 能力清单', () => {
  it('报告四类已启用的 Job 执行器、Oracle、运行追踪与当前功能开关', () => {
    const manifest = mcpCapabilityManifest({ version: '0.2.24' });
    assert.equal(manifest.capabilityVersion, MCP_CAPABILITY_VERSION);
    assert.equal(manifest.server.version, '0.2.24');
    assert.equal(manifest.transport.primary, 'stdio');
    assert.equal(manifest.transport.remoteHttp, 'not_enabled');
    assert.equal(manifest.compatibility.newTools, 'new_session_recommended_after_upgrade');
    assert.equal(manifest.permissions.secretsInResponses, false);
    assert.equal(manifest.writeProtection.controllerLease.mode, 'in_process_single_controller');
    assert.ok(manifest.writeProtection.idempotencyFields.includes('idempotencyKey'));
    assert.equal(manifest.modes.interactiveTools, true);
    assert.equal(manifest.modes.lanternManagedJobs, true);
    assert.deepEqual(manifest.modes.managedJobKinds, [
      'automation_batch',
      'agent_run',
      'queue_batch',
      'queue_task',
    ]);
    assert.equal(manifest.features.observationDiff, true);
    assert.equal(manifest.features.strictRefsForNewSessions, true);
    assert.equal(manifest.features.visualMcpImage, true);
    assert.equal(manifest.features.durableAutomationBatches, true);
    assert.equal(manifest.features.durableAgentJobs, true);
    assert.equal(manifest.features.jobEvidenceResources, true);
    assert.equal(manifest.features.queueJobs, true);
    assert.equal(manifest.features.durableTaskQueue, true);
    assert.equal(manifest.features.queueExecutionPlans, true);
    assert.equal(manifest.features.queueAutomationBatches, true);
    assert.equal(manifest.features.localQueueWorker, true);
    assert.equal(manifest.features.batchSharding, true);
    assert.equal(manifest.features.failedSubsetRetry, true);
    assert.equal(manifest.features.batchSummaries, true);
    assert.equal(manifest.features.batchComparison, true);
    assert.equal(manifest.features.batchPagination, true);
    assert.equal(manifest.features.triggerManual, true);
    assert.equal(manifest.features.triggerApi, true);
    assert.equal(manifest.features.triggerCi, true);
    assert.equal(manifest.features.triggerSchedule, true);
    assert.equal(manifest.features.triggerTokens, true);
    assert.equal(manifest.features.triggerConcurrencyPolicies, true);
    assert.equal(manifest.features.dataOracle, true);
    assert.equal(manifest.features.oracleFixtures, true);
    assert.equal(manifest.features.runFixtureCleanup, true);
    assert.equal(manifest.features.humanWriteApproval, true);
    assert.equal(manifest.features.writeAudit, true);
    assert.equal(manifest.features.networkSimulation, true);
    assert.equal(manifest.features.runManifest, true);
    assert.equal(manifest.features.portableRunBundle, true);
    assert.equal(manifest.features.usageTracing, true);
    assert.equal(manifest.features.failureDiagnostics, true);
    assert.equal(manifest.features.stepAssociations, true);
    assert.equal(manifest.features.runDiff, true);
    assert.equal(manifest.features.replayPreview, true);
    assert.equal(manifest.features.controlledReplay, true);
    assert.equal(manifest.features.workspaceLinks, true);
    assert.equal(manifest.features.runTrend, true);
    assert.equal(manifest.features.bundlePagination, true);
    assert.equal(manifest.features.locatorSelfHealing, true);
    assert.equal(manifest.features.flakyMetrics, true);
    assert.equal(manifest.features.caseIsolation, true);
    assert.equal(manifest.features.reviewReruns, true);
    assert.equal(manifest.features.repairCandidates, true);
    assert.equal(manifest.features.reexploration, true);
    assert.equal(manifest.features.selfHealGovernance, true);
    assert.equal(manifest.features.visualDiff, true);
    assert.equal(manifest.features.visualAnchors, true);
    assert.equal(manifest.features.visualObjects, true);
    assert.equal(manifest.features.accessibilityAudit, true);
    assert.equal(manifest.features.browserMatrix, true);
    assert.equal(manifest.features.platformAdapters, true);
    assert.equal(manifest.features.localModels, true);
    assert.equal(manifest.features.apiTesting, true);
    assert.equal(manifest.contracts.automation.version, 1);
    assert.equal(manifest.contracts.observation.version, 1);
    assert.equal(manifest.contracts.artifact.version, 1);
    assert.equal(manifest.contracts.visual.version, 1);
    assert.ok(manifest.contracts.visual.classifications.includes('layout'));
    assert.ok(manifest.contracts.visual.imageKinds.includes('diff'));
    assert.equal(manifest.contracts.visual.anchor.version, 1);
    assert.equal(manifest.contracts.visual.anchor.signatureVersion, 1);
    assert.ok(manifest.contracts.visual.anchor.scopes.includes('region'));
    assert.equal(manifest.contracts.visual.object.version, 1);
    assert.ok(manifest.contracts.visual.object.kinds.includes('chart'));
    assert.equal(manifest.contracts.visual.object.evidenceOnly, true);
    assert.equal(manifest.contracts.accessibility.version, 1);
    assert.ok(manifest.contracts.accessibility.tags.includes('wcag22aa'));
    assert.ok(manifest.contracts.accessibility.keyboardChecks.includes('focus-indicator-missing'));
    assert.equal(manifest.contracts.matrix.version, 1);
    assert.ok(manifest.contracts.matrix.browsers.includes('webkit'));
    assert.ok(
      manifest.contracts.matrix.profiles.some((profile: any) => profile.id === 'device-matrix'),
    );
    assert.equal(manifest.contracts.platform.version, 1);
    assert.ok(manifest.contracts.platform.families.includes('native-app'));
    assert.equal(manifest.contracts.platform.executionWriteEnabled, false);
    assert.equal(manifest.contracts.model.version, 1);
    assert.ok(manifest.contracts.model.providerTypes.includes('ollama'));
    assert.equal(manifest.contracts.model.loopbackOnly, true);
    assert.equal(manifest.contracts.api.version, 1);
    assert.ok(manifest.contracts.api.assertionTypes.includes('json'));
    assert.equal(manifest.contracts.api.security.secretsPersisted, false);
    assert.equal(manifest.contracts.job.version, 1);
    assert.equal(manifest.contracts.queue.version, 1);
    assert.ok(manifest.contracts.queue.states.includes('cancelling'));
    assert.ok(manifest.contracts.queue.kinds.includes('custom'));
    assert.ok(manifest.contracts.queue.kinds.includes('api_run'));
    assert.equal(manifest.contracts.evidence.version, 1);
    assert.equal(manifest.contracts.evidence.runBundleVersion, 1);
    assert.equal(manifest.contracts.evidence.portableRunBundleVersion, 2);
    assert.equal(manifest.contracts.evidence.kinds.includes('trace'), true);
    assert.equal(manifest.contracts.oracle.version, 1);
    assert.ok(manifest.contracts.oracle.providerKinds.includes('database'));
    assert.ok(manifest.contracts.oracle.evidenceSources.includes('ui'));
    assert.equal(manifest.contracts.trace.manifestVersion, 1);
    assert.equal(manifest.contracts.trace.stepIndexVersion, 1);
    assert.equal(manifest.contracts.trace.runDiffVersion, 1);
    assert.equal(manifest.contracts.trace.replayPreviewVersion, 1);
    assert.equal(manifest.contracts.trace.runTrendVersion, 1);
    assert.ok(manifest.contracts.job.states.includes('waiting_user'));
    assert.ok(manifest.contracts.job.kinds.includes('queue_batch'));
    assert.ok(manifest.contracts.job.kinds.includes('queue_task'));
    assert.equal(manifest.domains.length, 11);
    assert.ok(manifest.domains.some((domain) => domain.id === 'ui-automation'));
    assert.ok(manifest.domains.some((domain) => domain.id === 'api-testing'));
    assert.ok(
      manifest.domains.some((domain) => domain.id === 'data-oracle' && domain.status === 'beta'),
    );
  });
});
