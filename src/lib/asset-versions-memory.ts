import {
  ASSET_VERSION_TYPE_LABEL,
  type AssetInstallPreview,
  type AssetVersionType,
} from './asset-versions';

export const ASSET_VERSIONS_FORM_PREF = 'asset-versions.publishForm';
export const ASSET_VERSIONS_FILTER_PREF = 'asset-versions.filter';
export const ASSET_VERSIONS_TARGET_PREF = 'asset-versions.target';
export const ASSET_VERSIONS_VIEW_PREF = 'asset-versions.view';

export type PublishFormMemory = {
  assetType: AssetVersionType;
  sourceSpaceId: string;
  assetId: string;
  runId: string;
  bundleId: string;
  scriptPath: string;
  name: string;
  note: string;
};

export const EMPTY_PUBLISH_FORM: PublishFormMemory = {
  assetType: 'template',
  sourceSpaceId: '',
  assetId: '',
  runId: '',
  bundleId: '',
  scriptPath: '',
  name: '',
  note: '',
};

const ASSET_TYPES = Object.keys(ASSET_VERSION_TYPE_LABEL) as AssetVersionType[];

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

export function normalizePublishFormMemory(raw: unknown): PublishFormMemory {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...EMPTY_PUBLISH_FORM };
  }
  const value = raw as Record<string, unknown>;
  return {
    assetType: ASSET_TYPES.includes(value.assetType as AssetVersionType)
      ? (value.assetType as AssetVersionType)
      : 'template',
    sourceSpaceId: text(value.sourceSpaceId, 160),
    assetId: text(value.assetId, 500),
    runId: text(value.runId, 160),
    bundleId: text(value.bundleId, 160),
    scriptPath: text(value.scriptPath, 500),
    name: text(value.name, 300),
    note: text(value.note, 2000),
  };
}

export function normalizeTargetAssetMemory(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw)
      .filter(
        ([versionId, assetId]) =>
          versionId.length > 0 &&
          versionId.length <= 120 &&
          typeof assetId === 'string' &&
          assetId.trim().length > 0,
      )
      .slice(-60)
      .map(([versionId, assetId]) => [versionId, text(assetId, 500)]),
  );
}

export function restorableInstallPreview(
  raw: unknown,
  now = Date.now(),
): AssetInstallPreview | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const preview = raw as Partial<AssetInstallPreview>;
  const expiresAt = Date.parse(String(preview.expiresAt || ''));
  if (
    !preview.id ||
    !preview.revision ||
    !preview.versionId ||
    !preview.targetSpace?.id ||
    !preview.targetAssetId ||
    !preview.summary ||
    !Array.isArray(preview.diff) ||
    !ASSET_TYPES.includes(preview.assetType as AssetVersionType) ||
    !['install', 'rollback'].includes(String(preview.operation)) ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= now
  ) {
    return null;
  }
  return preview as AssetInstallPreview;
}
