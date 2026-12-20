export type AssetVersionType =
  | 'template'
  | 'skill'
  | 'business_map'
  | 'evidence_bundle'
  | 'requirement_document'
  | 'test_case'
  | 'test_report'
  | 'automation_project'
  | 'automation_script';
export type AssetInstallOperation = 'install' | 'rollback';

export interface AssetSpace {
  id: string;
  name: string;
  isCurrent?: boolean;
  isPublic?: boolean;
}

export interface AssetVersion {
  id: string;
  version: number;
  label: string;
  assetType: AssetVersionType;
  assetId: string;
  name: string;
  kind: 'file' | 'directory';
  sourceSpace: { id: string; name: string };
  sourceRevision: string;
  contentHash: string;
  fileCount: number;
  byteSize: number;
  note: string;
  reason: string;
  createdAt: string;
  immutable: true;
  metadata: Record<string, unknown>;
  files?: Array<{ path: string; sha256: string; size: number }>;
  secretsReturned: false;
}

export interface AssetDiffItem {
  path: string;
  status: 'added' | 'removed' | 'changed' | 'unchanged';
  before: { size: number; sha256: string } | null;
  after: { size: number; sha256: string } | null;
}

export interface AssetInstallPreview {
  id: string;
  revision: string;
  operation: AssetInstallOperation;
  versionId: string;
  assetType: AssetVersionType;
  assetName: string;
  targetSpace: { id: string; name: string };
  targetAssetId: string;
  currentHash: string;
  contentHash: string;
  diff: AssetDiffItem[];
  summary: { added: number; changed: number; removed: number; unchanged: number };
  createdAt: string;
  expiresAt: string;
  secretsReturned: false;
}

export interface AssetInstallation {
  id: string;
  operation: AssetInstallOperation;
  versionId: string;
  assetType: AssetVersionType;
  assetName: string;
  targetSpaceId: string;
  targetSpaceName: string;
  targetAssetId: string;
  previousVersionId: string;
  backupVersionId: string;
  installedAt: string;
}

export const ASSET_VERSION_TYPE_LABEL: Record<AssetVersionType, string> = {
  template: '测试模板',
  skill: '技能',
  business_map: '业务地图',
  evidence_bundle: '证据包',
  requirement_document: '需求文档',
  test_case: '功能用例',
  test_report: '测试报告',
  automation_project: '自动化项目',
  automation_script: '自动化脚本',
};

export const ASSET_VERSION_TYPE_HINT: Record<AssetVersionType, string> = {
  template: '选择测试模板库内文件或目录的相对路径',
  skill: '填写当前来源空间内的技能 ID',
  business_map: '固定发布来源空间完整业务地图，不包含登录凭据',
  evidence_bundle: '填写已有用例运行 ID 和证据包 ID，仅归档脱敏快照',
  requirement_document: '填写需求文档库内文件或目录的相对路径',
  test_case: '填写用例管理内文件或目录的相对路径',
  test_report: '填写报告管理内文件或目录的相对路径',
  automation_project: '填写已登记自动化项目的 ID；发布会排除密钥、登录态和运行缓存',
  automation_script: '填写项目 ID 和项目内脚本相对路径，不执行脚本',
};

export const ASSET_DIFF_STATUS_LABEL: Record<AssetDiffItem['status'], string> = {
  added: '新增',
  changed: '修改',
  removed: '删除',
  unchanged: '未变化',
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/__tb_asset_versions${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });
  const data = (await response.json().catch(() => null)) as
    (T & { ok?: boolean; error?: string; code?: string }) | null;
  if (!response.ok || !data?.ok) {
    const error = new Error(data?.error || `跨空间版本请求失败（${response.status}）`);
    (error as Error & { code?: string }).code = data?.code;
    throw error;
  }
  return data;
}

export async function fetchAssetVersionsHealth(): Promise<{ ok: true; enabled: boolean }> {
  return request('/health');
}

export async function fetchAssetVersionsAvailable(): Promise<boolean> {
  try {
    await fetchAssetVersionsHealth();
    return true;
  } catch {
    return false;
  }
}

export async function listAssetSpaces(): Promise<AssetSpace[]> {
  const data = await request<{ spaces: AssetSpace[] }>('/spaces');
  return data.spaces || [];
}

export async function listAssetVersions(
  input: {
    assetType?: AssetVersionType | '';
    sourceSpaceId?: string;
    query?: string;
    limit?: number;
  } = {},
): Promise<AssetVersion[]> {
  const search = new URLSearchParams();
  if (input.assetType) search.set('assetType', input.assetType);
  if (input.sourceSpaceId) search.set('sourceSpaceId', input.sourceSpaceId);
  if (input.query) search.set('query', input.query);
  if (input.limit) search.set('limit', String(input.limit));
  const suffix = search.toString() ? `?${search}` : '';
  const data = await request<{ versions: AssetVersion[] }>(`/versions${suffix}`);
  return data.versions || [];
}

export async function getAssetVersion(id: string): Promise<AssetVersion> {
  const data = await request<{ version: AssetVersion }>(`/versions/${encodeURIComponent(id)}`);
  return data.version;
}

export async function publishAssetVersion(input: {
  assetType: AssetVersionType;
  sourceSpaceId?: string;
  assetId?: string;
  runId?: string;
  bundleId?: string;
  projectId?: string;
  scriptPath?: string;
  name?: string;
  note?: string;
  idempotencyKey: string;
}): Promise<AssetVersion> {
  const data = await request<{ version: AssetVersion }>('/publish', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.version;
}

export async function diffAssetVersions(
  versionId: string,
  baseVersionId: string,
): Promise<{ summary: Record<string, number>; diff: AssetDiffItem[] }> {
  return request(`/versions/${encodeURIComponent(versionId)}/diff`, {
    method: 'POST',
    body: JSON.stringify({ baseVersionId }),
  });
}

export async function previewAssetInstall(input: {
  versionId: string;
  targetSpaceId?: string;
  targetAssetId?: string;
  operation: AssetInstallOperation;
}): Promise<AssetInstallPreview> {
  const endpoint = input.operation === 'rollback' ? '/rollback/preview' : '/preview';
  const data = await request<{ preview: AssetInstallPreview }>(endpoint, {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.preview;
}

export async function applyAssetInstall(input: {
  operation: AssetInstallOperation;
  previewId: string;
  expectedRevision: string;
  targetSpaceId?: string;
  confirm: true;
  idempotencyKey: string;
}): Promise<{ installation: AssetInstallation; duplicate: boolean }> {
  const endpoint = input.operation === 'rollback' ? '/rollback' : '/install';
  return request(endpoint, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function listAssetInstallations(spaceId?: string): Promise<AssetInstallation[]> {
  const search = new URLSearchParams();
  if (spaceId) search.set('spaceId', spaceId);
  const suffix = search.toString() ? `?${search}` : '';
  const data = await request<{ installations: AssetInstallation[] }>(`/installations${suffix}`);
  return data.installations || [];
}
