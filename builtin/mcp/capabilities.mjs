import {
  ARTIFACT_KIND_SCREENSHOT,
  ARTIFACT_VERSION,
} from '../../lh-plugins/uiauto-explorer/artifacts.mjs';
import { accessibilityContractSummary } from '../../lh-plugins/uiauto-explorer/accessibility.mjs';
import { matrixContractSummary } from '../../lh-plugins/uiauto-explorer/matrix.mjs';
import { platformAdapterContractSummary } from '../../lh-plugins/uiauto-explorer/platform-adapters.mjs';
import { ollamaContractSummary } from '../model/ollama.mjs';
import { automationContractSummary } from '../../lh-plugins/uiauto-explorer/contracts.mjs';
import {
  OBSERVATION_KIND,
  OBSERVATION_VERSION,
} from '../../lh-plugins/uiauto-explorer/observations.mjs';
import { visualContractSummary } from '../../lh-plugins/uiauto-explorer/visual.mjs';
import {
  EVIDENCE_CONTRACT_VERSION,
  EVIDENCE_KINDS,
  PORTABLE_RUN_BUNDLE_VERSION,
  RUN_BUNDLE_CONTRACT_VERSION,
} from '../jobs/evidence-resources.mjs';
import { jobContractSummary } from '../jobs/job-contract.mjs';
import { apiRunnerContractSummary } from '../api-runner/contracts.mjs';
import { perfRunnerContractSummary } from '../perf-runner/contracts.mjs';
import { qualityGatesContractSummary } from '../quality-gates/contracts.mjs';
import { credentialGovernanceContractSummary } from '../credential-governance/contracts.mjs';
import { assetGovernanceContractSummary } from '../asset-governance/contracts.mjs';
import { createOracleContractSummary } from '../oracle/contracts.mjs';
import { queueContractSummary } from '../queue/contracts.mjs';
import { FAILURE_DIAGNOSTICS_VERSION } from '../trace/diagnostics.mjs';
import { RUN_MANIFEST_VERSION } from '../trace/run-manifest.mjs';
import { STEP_INDEX_VERSION } from '../trace/steps.mjs';
import { RUN_DIFF_VERSION } from '../trace/run-diff.mjs';
import { REPLAY_PREVIEW_VERSION } from '../trace/replay-preview.mjs';
import { RUN_TREND_VERSION } from '../trace/run-trend.mjs';
import { externalDefectAdapterSummary } from '../../lh-plugins/defect-adapters/external.mjs';

export const MCP_CAPABILITY_VERSION = 1;

const DOMAINS = Object.freeze([
  { id: 'spaces', status: 'stable', toolPrefixes: ['lantern_status', 'lantern_space_'] },
  {
    id: 'requirements',
    status: 'stable',
    toolPrefixes: ['lantern_requirement_', 'lantern_testpoints_'],
  },
  {
    id: 'cases',
    status: 'stable',
    toolPrefixes: ['lantern_case_generation_', 'lantern_case_review_'],
  },
  {
    id: 'ui-automation',
    status: 'stable',
    toolPrefixes: ['lantern_uiauto_', 'lantern_case_automation_'],
  },
  { id: 'case-execution', status: 'stable', toolPrefixes: ['lantern_case_execution_'] },
  { id: 'api-testing', status: 'stable', toolPrefixes: ['lantern_api_'] },
  { id: 'performance-testing', status: 'stable', toolPrefixes: ['lantern_perf_'] },
  { id: 'quality-gates', status: 'stable', toolPrefixes: ['lantern_quality_'] },
  {
    id: 'credential-governance',
    status: 'stable',
    toolPrefixes: ['lantern_credential_', 'lantern_executor_'],
  },
  {
    id: 'asset-governance',
    status: 'stable',
    toolPrefixes: ['lantern_asset_'],
  },
  { id: 'business-map', status: 'stable', toolPrefixes: ['lantern_business_'] },
  { id: 'defects', status: 'stable', toolPrefixes: ['lantern_defect_'] },
  { id: 'statistics', status: 'stable', toolPrefixes: ['lantern_test_stats_'] },
  { id: 'external-mcp', status: 'stable', toolPrefixes: ['lantern_mcp_'] },
  { id: 'knowledge', status: 'stable', toolPrefixes: ['lantern_knowledge_'] },
  {
    id: 'personal-work',
    status: 'stable',
    toolPrefixes: ['lantern_todos', 'lantern_tasks', 'lantern_report_'],
  },
  {
    id: 'project-life',
    status: 'stable',
    toolPrefixes: ['lantern_pm_', 'lantern_life_'],
  },
  { id: 'workflow-batch', status: 'stable', toolPrefixes: ['lantern_workflow_'] },
  { id: 'data-oracle', status: 'beta', toolPrefixes: ['lantern_oracle_'] },
]);

export function mcpCapabilityManifest(options = {}) {
  return {
    capabilityVersion: MCP_CAPABILITY_VERSION,
    server: {
      name: 'lantern-harness',
      version: String(options.version || '0.0.0'),
    },
    transport: {
      primary: 'stdio',
      remoteHttp: 'not_enabled',
    },
    compatibility: {
      client: 'MCP-compatible',
      newTools: 'new_session_recommended_after_upgrade',
      responseShape: 'text_and_structuredContent',
      contractPolicy: 'additive_with_versioned_contracts',
    },
    permissions: {
      source: 'Per-tool MCP annotations and caller approval',
      readOnlyToolsRespectCurrentSpace: true,
      secretsInResponses: false,
    },
    writeProtection: {
      revisionFields: ['expectedRevision', 'contextRevision', 'revision'],
      fileHashFields: ['expectedFileHash', 'expectedSourceFileHash', 'expectedHash'],
      idempotencyFields: ['idempotencyKey'],
      previewApply: 'Required for ambiguous or destructive multi-step changes',
      controllerLease: {
        mode: 'in_process_single_controller',
        enforcedBy: 'Lantern service active-run maps and persisted job state',
      },
    },
    modes: {
      interactiveTools: true,
      lanternManagedJobs: true,
      managedJobKinds: ['automation_batch', 'agent_run', 'queue_batch', 'queue_task'],
    },
    domains: DOMAINS.map((domain) => ({
      ...domain,
      toolPrefixes: [...domain.toolPrefixes],
    })),
    features: {
      observations: true,
      observationReferenceMode: true,
      observationDiff: true,
      strictRefsForNewSessions: true,
      screenshotEvidence: true,
      visualMcpImage: true,
      externalMcpProxy: true,
      durableAutomationBatches: true,
      durableAgentJobs: true,
      jobEvidenceResources: true,
      goalDrivenAgent: true,
      agentCheckpointResume: true,
      agentHumanTakeover: true,
      agentRecoveryHints: true,
      agentTrajectoryToScript: true,
      queueJobs: true,
      durableTaskQueue: true,
      queueExecutionPlans: true,
      queueAutomationBatches: true,
      localQueueWorker: true,
      configurableQueueConcurrency: true,
      batchSharding: true,
      failedSubsetRetry: true,
      batchSummaries: true,
      batchComparison: true,
      batchPagination: true,
      triggerManual: true,
      triggerApi: true,
      triggerCi: true,
      triggerSchedule: true,
      triggerTokens: true,
      triggerConcurrencyPolicies: true,
      dataOracle: true,
      oracleFixtures: true,
      runFixtureCleanup: true,
      humanWriteApproval: true,
      writeAudit: true,
      networkSimulation: true,
      runManifest: true,
      portableRunBundle: true,
      usageTracing: true,
      failureDiagnostics: true,
      stepAssociations: true,
      runDiff: true,
      replayPreview: true,
      controlledReplay: true,
      workspaceLinks: true,
      runTrend: true,
      bundlePagination: true,
      locatorSelfHealing: true,
      flakyMetrics: true,
      caseIsolation: true,
      reviewReruns: true,
      repairCandidates: true,
      reexploration: true,
      selfHealGovernance: true,
      visualDiff: true,
      visualAnchors: true,
      visualObjects: true,
      accessibilityAudit: true,
      browserMatrix: true,
      platformAdapters: true,
      platformRunJobs: true,
      platformRunEvidence: true,
      platformRunBatches: true,
      localModels: true,
      apiTesting: true,
      performanceTesting: true,
      qualityGates: true,
      credentialGovernance: true,
      assetVersionGovernance: true,
      knowledgeService: true,
      personalWorkCrud: true,
      projectRelationBatchPreview: true,
      okrPlanReview: true,
      reportMaterialSelection: true,
      skillTemplateBatchPreview: true,
      headlessLanternProfiles: true,
    },
    contracts: {
      automation: automationContractSummary(),
      observation: {
        version: OBSERVATION_VERSION,
        kinds: [OBSERVATION_KIND],
      },
      artifact: {
        version: ARTIFACT_VERSION,
        kinds: [ARTIFACT_KIND_SCREENSHOT],
      },
      visual: visualContractSummary(),
      accessibility: accessibilityContractSummary(),
      matrix: matrixContractSummary(),
      platform: platformAdapterContractSummary(),
      model: ollamaContractSummary(),
      api: apiRunnerContractSummary(),
      performance: perfRunnerContractSummary(),
      qualityGates: qualityGatesContractSummary(),
      credentialGovernance: credentialGovernanceContractSummary(),
      assetGovernance: assetGovernanceContractSummary(),
      externalDefectAdapters: externalDefectAdapterSummary(),
      job: jobContractSummary(),
      queue: queueContractSummary(),
      evidence: {
        version: EVIDENCE_CONTRACT_VERSION,
        kinds: [...EVIDENCE_KINDS],
        runBundleVersion: RUN_BUNDLE_CONTRACT_VERSION,
        portableRunBundleVersion: PORTABLE_RUN_BUNDLE_VERSION,
      },
      oracle: createOracleContractSummary(),
      trace: {
        manifestVersion: RUN_MANIFEST_VERSION,
        failureDiagnosticsVersion: FAILURE_DIAGNOSTICS_VERSION,
        stepIndexVersion: STEP_INDEX_VERSION,
        runDiffVersion: RUN_DIFF_VERSION,
        replayPreviewVersion: REPLAY_PREVIEW_VERSION,
        runTrendVersion: RUN_TREND_VERSION,
      },
    },
  };
}
