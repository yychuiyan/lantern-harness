export const ASSET_GOVERNANCE_CONTRACT_VERSION = 1;

export const ASSET_TYPES = Object.freeze(['template', 'skill', 'business_map', 'evidence_bundle']);

export const ASSET_TYPE_LABELS = Object.freeze({
  template: '测试模板',
  skill: '技能',
  business_map: '业务地图',
  evidence_bundle: '证据包',
});

export const ASSET_GOVERNANCE_LIMITS = Object.freeze({
  maxFileCount: 500,
  maxFileBytes: 20 * 1024 * 1024,
  maxAssetBytes: 50 * 1024 * 1024,
  maxNoteLength: 2000,
  previewTtlMs: 30 * 60 * 1000,
});

export function assetGovernanceContractSummary() {
  return {
    version: ASSET_GOVERNANCE_CONTRACT_VERSION,
    mode: 'personal-local-shared-repository',
    teamMode: false,
    remoteSync: false,
    assetTypes: [...ASSET_TYPES],
    labels: { ...ASSET_TYPE_LABELS },
    operations: ['publish', 'list', 'get', 'diff', 'preview', 'install', 'rollback'],
    guarantees: {
      immutableVersions: true,
      contentHashing: 'sha256',
      previewBeforeWrite: true,
      explicitInstallConfirmation: true,
      preInstallBackup: true,
      secretsReturned: false,
      symlinksRejected: true,
    },
    limits: { ...ASSET_GOVERNANCE_LIMITS },
  };
}
