import { useEffect, useMemo, useState, type FormEvent } from 'react';

import { hydrateAppConfig } from '../../lib/app-config';
import {
  ASSET_DIFF_STATUS_LABEL,
  ASSET_VERSION_TYPE_HINT,
  ASSET_VERSION_TYPE_LABEL,
  applyAssetInstall,
  diffAssetVersions,
  fetchAssetVersionsHealth,
  getAssetVersion,
  listAssetInstallations,
  listAssetSpaces,
  listAssetVersions,
  previewAssetInstall,
  publishAssetVersion,
  type AssetDiffItem,
  type AssetInstallOperation,
  type AssetInstallPreview,
  type AssetInstallation,
  type AssetSpace,
  type AssetVersion,
  type AssetVersionType,
} from '../../lib/asset-versions';
import {
  ASSET_VERSIONS_FILTER_PREF,
  ASSET_VERSIONS_FORM_PREF,
  ASSET_VERSIONS_TARGET_PREF,
  ASSET_VERSIONS_VIEW_PREF,
  EMPTY_PUBLISH_FORM,
  normalizePublishFormMemory,
  normalizeTargetAssetMemory,
  restorableInstallPreview,
  type PublishFormMemory,
} from '../../lib/asset-versions-memory';
import { isPluginEnabled, onPluginEnabledChanged, pluginDisabledMessage } from '../../lib/plugins';
import {
  readViewJson,
  readViewPref,
  readViewText,
  writeViewJson,
  writeViewPref,
  writeViewText,
} from '../../lib/view-prefs';
import ConfirmDialog from './ConfirmDialog';
import SelectDropdown from './SelectDropdown';
import { showToast } from './Toast';

const TYPES = Object.keys(ASSET_VERSION_TYPE_LABEL) as AssetVersionType[];

function key(prefix: string): string {
  return (
    globalThis.crypto?.randomUUID?.() ||
    `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
}

function formatTime(value: string): string {
  if (!value) return '—';
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toLocaleString('zh-CN', { hour12: false }) : value;
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function DiffList({ items }: { items: AssetDiffItem[] }) {
  if (!items.length) {
    return <p className="text-xs text-stone-500">当前和目标均没有可比较的文件。</p>;
  }
  return (
    <div className="mt-2 max-h-52 space-y-1 overflow-auto rounded-lg border border-stone-200 p-2">
      {items.map((item) => (
        <div
          key={`${item.status}:${item.path}`}
          className="flex items-center gap-2 rounded px-2 py-1 text-xs"
        >
          <span
            className="tw-cred-badge w-12 shrink-0 rounded px-1.5 py-0.5 text-center text-[10px] font-semibold"
            data-tone={
              item.status === 'added'
                ? 'success'
                : item.status === 'changed'
                  ? 'warning'
                  : item.status === 'removed'
                    ? 'danger'
                    : 'neutral'
            }
          >
            {ASSET_DIFF_STATUS_LABEL[item.status]}
          </span>
          <span className="min-w-0 flex-1 truncate font-mono text-[11px]" title={item.path}>
            {item.path}
          </span>
          <span className="shrink-0 text-[10px] text-stone-400">
            {item.after?.size ?? item.before?.size ?? 0} B
          </span>
        </div>
      ))}
    </div>
  );
}

export default function AssetVersionsBoard() {
  const [enabled, setEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [spaces, setSpaces] = useState<AssetSpace[]>([]);
  const [versions, setVersions] = useState<AssetVersion[]>([]);
  const [installations, setInstallations] = useState<AssetInstallation[]>([]);
  const [form, setForm] = useState<PublishFormMemory>(EMPTY_PUBLISH_FORM);
  const [typeFilter, setTypeFilter] = useState<AssetVersionType | ''>('');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<AssetVersion | null>(null);
  const [baseVersionId, setBaseVersionId] = useState('');
  const [versionDiff, setVersionDiff] = useState<AssetDiffItem[]>([]);
  const [targetSpaceId, setTargetSpaceId] = useState('');
  const [targetAssetId, setTargetAssetId] = useState('');
  const [targetAssetByVersion, setTargetAssetByVersion] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<AssetInstallPreview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<AssetInstallPreview | null>(null);
  const [prefsReady, setPrefsReady] = useState(false);

  const sourceSpace = useMemo(
    () => spaces.find((space) => space.id === form.sourceSpaceId) || spaces.at(0),
    [form.sourceSpaceId, spaces],
  );
  const targetSpace = useMemo(
    () =>
      spaces.find((space) => space.id === targetSpaceId) || spaces.find((space) => space.isCurrent),
    [spaces, targetSpaceId],
  );

  async function refresh(
    nextType = typeFilter,
    nextQuery = query,
    selectedId = selected?.id || '',
  ) {
    const [nextVersions, nextInstallations] = await Promise.all([
      listAssetVersions({ assetType: nextType, query: nextQuery, limit: 300 }),
      listAssetInstallations(targetSpaceId || undefined),
    ]);
    setVersions(nextVersions);
    setInstallations(nextInstallations);
    if (selectedId) setSelected(await getAssetVersion(selectedId).catch(() => null));
  }

  useEffect(() => {
    let active = true;
    const off = onPluginEnabledChanged((next) => setEnabled(next.assetVersions === true));
    async function restore() {
      try {
        await hydrateAppConfig();
        if (!active) return;
        const on = isPluginEnabled('assetVersions');
        setEnabled(on);
        if (!on) {
          setLoading(false);
          return;
        }
        const savedForm = normalizePublishFormMemory(readViewJson(ASSET_VERSIONS_FORM_PREF, null));
        const savedType = readViewPref(
          `${ASSET_VERSIONS_FILTER_PREF}.type`,
          ['', ...TYPES] as const,
          '',
        );
        const savedQuery = readViewText(`${ASSET_VERSIONS_FILTER_PREF}.query`);
        const savedTarget = readViewText(ASSET_VERSIONS_TARGET_PREF);
        const savedTargetAsset = readViewText(`${ASSET_VERSIONS_TARGET_PREF}.asset`);
        const savedTargetAssets = normalizeTargetAssetMemory(
          readViewJson(`${ASSET_VERSIONS_TARGET_PREF}.assetsByVersion`, {}),
        );
        const savedSelectedId = readViewText(`${ASSET_VERSIONS_VIEW_PREF}.selectedVersion`);
        const savedBaseId = readViewText(`${ASSET_VERSIONS_VIEW_PREF}.baseVersion`);
        const savedPreview = restorableInstallPreview(
          readViewJson(`${ASSET_VERSIONS_VIEW_PREF}.preview`, null),
        );
        const [health, nextSpaces, nextVersions] = await Promise.all([
          fetchAssetVersionsHealth(),
          listAssetSpaces(),
          listAssetVersions({ assetType: savedType, query: savedQuery, limit: 300 }),
        ]);
        if (!active) return;
        setEnabled(health.enabled);
        if (!health.enabled) {
          setLoading(false);
          return;
        }
        setSpaces(nextSpaces);
        const current = nextSpaces.find((space) => space.isCurrent) || nextSpaces[0];
        const nextTarget =
          nextSpaces.find((space) => space.id === savedTarget)?.id || current?.id || '';
        const canRestoreSelection = Boolean(savedSelectedId);
        const canRestoreBase =
          Boolean(savedBaseId) &&
          savedBaseId !== savedSelectedId &&
          nextVersions.some((version) => version.id === savedBaseId);
        const [selectedDetail, nextInstallations, restoredDiff] = await Promise.all([
          canRestoreSelection
            ? getAssetVersion(savedSelectedId).catch(() => null)
            : Promise.resolve(null),
          listAssetInstallations(nextTarget || undefined).catch(() => []),
          canRestoreBase && canRestoreSelection
            ? diffAssetVersions(savedSelectedId, savedBaseId)
                .then((result) => result.diff)
                .catch(() => [])
            : Promise.resolve([]),
        ]);
        if (!active) return;
        setForm({
          ...savedForm,
          sourceSpaceId:
            nextSpaces.find((space) => space.id === savedForm.sourceSpaceId)?.id ||
            current?.id ||
            '',
        });
        setTypeFilter(savedType);
        setQuery(savedQuery);
        setTargetSpaceId(nextTarget);
        setTargetAssetId(savedTargetAsset);
        setTargetAssetByVersion(savedTargetAssets);
        setVersions(nextVersions);
        setInstallations(nextInstallations);
        setSelected(selectedDetail);
        setBaseVersionId(selectedDetail && canRestoreBase ? savedBaseId : '');
        setVersionDiff(selectedDetail && canRestoreBase ? restoredDiff : []);
        setPreview(
          selectedDetail &&
            savedPreview?.versionId === selectedDetail.id &&
            nextSpaces.some((space) => space.id === savedPreview.targetSpace.id)
            ? savedPreview
            : null,
        );
        setConfirmed(false);
        setPrefsReady(true);
        setLoading(false);
      } catch (reason) {
        if (!active) return;
        setError(reason instanceof Error ? reason.message : String(reason));
        setLoading(false);
      }
    }
    void restore();
    return () => {
      active = false;
      off();
    };
    // 首次进入只恢复一次记忆，后续由用户操作主动刷新。
  }, []);

  useEffect(() => {
    if (prefsReady) writeViewJson(ASSET_VERSIONS_FORM_PREF, form);
  }, [form, prefsReady]);
  useEffect(() => {
    if (prefsReady) writeViewPref(`${ASSET_VERSIONS_FILTER_PREF}.type`, typeFilter);
  }, [prefsReady, typeFilter]);
  useEffect(() => {
    if (prefsReady) writeViewText(`${ASSET_VERSIONS_FILTER_PREF}.query`, query);
  }, [prefsReady, query]);
  useEffect(() => {
    if (!prefsReady) return;
    writeViewPref(ASSET_VERSIONS_TARGET_PREF, targetSpaceId);
    writeViewText(`${ASSET_VERSIONS_TARGET_PREF}.asset`, targetAssetId);
  }, [prefsReady, targetSpaceId, targetAssetId]);
  useEffect(() => {
    if (prefsReady) {
      writeViewJson(`${ASSET_VERSIONS_TARGET_PREF}.assetsByVersion`, targetAssetByVersion);
    }
  }, [prefsReady, targetAssetByVersion]);
  useEffect(() => {
    if (prefsReady) {
      writeViewText(`${ASSET_VERSIONS_VIEW_PREF}.selectedVersion`, selected?.id || '');
    }
  }, [prefsReady, selected?.id]);
  useEffect(() => {
    if (prefsReady) writeViewText(`${ASSET_VERSIONS_VIEW_PREF}.baseVersion`, baseVersionId);
  }, [baseVersionId, prefsReady]);
  useEffect(() => {
    if (prefsReady) writeViewJson(`${ASSET_VERSIONS_VIEW_PREF}.preview`, preview);
  }, [prefsReady, preview]);

  async function handlePublish(event: FormEvent) {
    event.preventDefault();
    setBusy('publish');
    setError('');
    try {
      const version = await publishAssetVersion({
        assetType: form.assetType,
        sourceSpaceId: sourceSpace?.id,
        assetId:
          form.assetType === 'evidence_bundle' || form.assetType === 'automation_script'
            ? undefined
            : form.assetId,
        projectId: form.assetType === 'automation_script' ? form.assetId.trim() : undefined,
        scriptPath: form.assetType === 'automation_script' ? form.scriptPath.trim() : undefined,
        runId: form.assetType === 'evidence_bundle' ? form.runId : undefined,
        bundleId: form.assetType === 'evidence_bundle' ? form.bundleId : undefined,
        name: form.name,
        note: form.note,
        idempotencyKey: key('publish-asset'),
      });
      setSelected(version);
      setBaseVersionId('');
      setVersionDiff([]);
      setTargetAssetId(targetAssetByVersion[version.id] || version.assetId);
      setPreview(null);
      setConfirmed(false);
      showToast(`已发布 ${version.name} ${version.label}`);
      await refresh(typeFilter, query, version.id);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function selectVersion(version: AssetVersion) {
    const changingVersion = selected?.id !== version.id;
    setBusy(`select:${version.id}`);
    setError('');
    if (changingVersion) {
      setVersionDiff([]);
      setBaseVersionId('');
      setPreview(null);
      setConfirmed(false);
    }
    try {
      setSelected(await getAssetVersion(version.id));
      if (changingVersion) {
        setTargetAssetId(targetAssetByVersion[version.id] || version.assetId);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy('');
    }
  }

  async function handlePreview(operation: AssetInstallOperation) {
    if (!selected || !targetSpace) return;
    setBusy(`preview:${operation}`);
    setError('');
    try {
      const next = await previewAssetInstall({
        versionId: selected.id,
        targetSpaceId: targetSpace.id,
        targetAssetId:
          selected.assetType === 'business_map' || selected.assetType === 'evidence_bundle'
            ? undefined
            : targetAssetId || selected.assetId,
        operation,
      });
      setPreview(next);
      setConfirmed(false);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function handleApply() {
    if (!preview || !confirmed || busy) return;
    setBusy(`apply:${preview.operation}`);
    setError('');
    try {
      await applyAssetInstall({
        operation: preview.operation,
        previewId: preview.id,
        expectedRevision: preview.revision,
        targetSpaceId: targetSpace?.id,
        confirm: true,
        idempotencyKey: key('apply-asset'),
      });
      showToast(preview.operation === 'rollback' ? '资产已回滚' : '资产已安装');
      setPreview(null);
      setDeleteTarget(null);
      setConfirmed(false);
      await refresh();
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function handleVersionDiff() {
    if (!selected || !baseVersionId) return;
    setBusy('diff');
    setError('');
    try {
      setVersionDiff((await diffAssetVersions(selected.id, baseVersionId)).diff);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy('');
    }
  }

  if (!enabled) {
    return (
      <main className="tw-cred-card rounded-2xl p-6">
        <h1 className="text-lg font-semibold text-stone-800">跨空间版本治理未启用</h1>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-stone-500">
          {pluginDisabledMessage('assetVersions')}
        </p>
      </main>
    );
  }

  return (
    <main
      className="tw-credential-page mx-auto w-full max-w-[1480px] space-y-4 pb-10"
      aria-busy={loading}
    >
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="tw-page-title text-xl font-semibold text-stone-900">跨空间版本治理</h1>
            <span
              className="tw-cred-badge rounded-full px-2 py-0.5 text-[11px] font-semibold"
              data-tone="info"
            >
              本机共享
            </span>
            <span
              className="tw-cred-badge rounded-full px-2 py-0.5 text-[11px] font-semibold"
              data-tone="success"
            >
              不可变版本
            </span>
          </div>
          <p className="tw-page-desc mt-1 max-w-4xl text-sm leading-6 text-stone-500">
            在个人本机的不同数据空间之间复用测试模板、技能、业务地图和脱敏证据包。发布只追加版本；安装与回滚必须先预览，覆盖前自动保留原资产快照。
          </p>
        </div>
        <button
          type="button"
          className="tw-btn h-9 px-3 text-xs"
          disabled={Boolean(busy)}
          onClick={() => void refresh().catch((reason) => setError(String(reason)))}
        >
          刷新
        </button>
      </header>

      {error ? (
        <div role="alert" data-tone="danger" className="tw-cred-alert rounded-xl px-4 py-3 text-sm">
          {error}
        </div>
      ) : null}

      <section className="grid gap-3 sm:grid-cols-3">
        {[
          ['不可变版本', versions.length, '本机共享仓库中的版本总数'],
          [
            '来源空间',
            new Set(versions.map((item) => item.sourceSpace.id)).size,
            '有版本发布记录的空间',
          ],
          ['安装与回滚', installations.length, targetSpace?.name || '当前空间'],
        ].map(([label, value, hint]) => (
          <div key={String(label)} className="tw-cred-card rounded-2xl p-4">
            <p className="text-xs font-medium text-stone-500">{label}</p>
            <p className="mt-1 text-2xl font-semibold tabular-nums text-stone-900">{value}</p>
            <p className="mt-1 text-[11px] text-stone-400">{hint}</p>
          </div>
        ))}
      </section>

      <section className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1.15fr)_minmax(360px,0.85fr)]">
        <div className="min-w-0 space-y-4">
          <section className="tw-cred-card rounded-2xl p-4">
            <h2 className="text-sm font-semibold text-stone-800">发布不可变版本</h2>
            <form className="mt-3 grid gap-3 sm:grid-cols-2" onSubmit={handlePublish}>
              <div className="text-xs font-medium text-stone-600">
                资产类型
                <SelectDropdown
                  className="mt-1.5"
                  ariaLabel="资产类型"
                  value={form.assetType}
                  options={TYPES.map((value) => ({
                    value,
                    label: ASSET_VERSION_TYPE_LABEL[value],
                  }))}
                  onChange={(assetType) =>
                    setForm((current) => ({
                      ...current,
                      assetType: assetType as AssetVersionType,
                    }))
                  }
                />
                <p className="mt-1 text-[11px] font-normal leading-5 text-stone-500">
                  {ASSET_VERSION_TYPE_HINT[form.assetType]}
                </p>
              </div>
              <div className="text-xs font-medium text-stone-600">
                来源空间
                <SelectDropdown
                  className="mt-1.5"
                  ariaLabel="来源空间"
                  value={sourceSpace?.id || ''}
                  options={spaces.map((space) => ({
                    value: space.id,
                    label: `${space.name}${space.isCurrent ? '（当前）' : ''}`,
                  }))}
                  onChange={(sourceSpaceId) =>
                    setForm((current) => ({ ...current, sourceSpaceId }))
                  }
                />
              </div>
              {form.assetType === 'evidence_bundle' ? (
                <>
                  <label className="text-xs font-medium text-stone-600">
                    用例运行 ID
                    <input
                      className="tw-cred-input mt-1.5 h-9 w-full px-3 text-xs"
                      value={form.runId}
                      onChange={(event) =>
                        setForm((current) => ({ ...current, runId: event.target.value }))
                      }
                      placeholder="caerun_…"
                    />
                  </label>
                  <label className="text-xs font-medium text-stone-600">
                    证据包 ID
                    <input
                      className="tw-cred-input mt-1.5 h-9 w-full px-3 text-xs"
                      value={form.bundleId}
                      onChange={(event) =>
                        setForm((current) => ({ ...current, bundleId: event.target.value }))
                      }
                      placeholder="bun_…"
                    />
                  </label>
                </>
              ) : form.assetType === 'business_map' ? (
                <div className="self-end rounded-lg border border-dashed border-stone-200 px-3 py-2 text-xs text-stone-500">
                  固定发布完整业务地图，资产 ID 为 business-map。
                </div>
              ) : form.assetType === 'automation_script' ? (
                <>
                  <label className="text-xs font-medium text-stone-600">
                    自动化项目 ID
                    <input
                      className="tw-cred-input mt-1.5 h-9 w-full px-3 font-mono text-xs"
                      value={form.assetId}
                      onChange={(event) =>
                        setForm((current) => ({ ...current, assetId: event.target.value }))
                      }
                      placeholder="pw-order-regression"
                    />
                  </label>
                  <label className="text-xs font-medium text-stone-600">
                    脚本相对路径
                    <input
                      className="tw-cred-input mt-1.5 h-9 w-full px-3 font-mono text-xs"
                      value={form.scriptPath}
                      onChange={(event) =>
                        setForm((current) => ({
                          ...current,
                          scriptPath: event.target.value.slice(0, 500),
                        }))
                      }
                      placeholder="tests/order.spec.ts"
                    />
                  </label>
                </>
              ) : (
                <label className="text-xs font-medium text-stone-600">
                  {form.assetType === 'skill'
                    ? '技能 ID'
                    : form.assetType === 'automation_project'
                      ? '自动化项目 ID'
                      : '相对路径'}
                  <input
                    className="tw-cred-input mt-1.5 h-9 w-full px-3 font-mono text-xs"
                    value={form.assetId}
                    onChange={(event) =>
                      setForm((current) => ({ ...current, assetId: event.target.value }))
                    }
                    placeholder={
                      form.assetType === 'skill'
                        ? 'functional-cases-…'
                        : form.assetType === 'automation_project'
                          ? 'pw-order-regression'
                          : form.assetType === 'requirement_document'
                            ? '订单系统/需求说明.md'
                            : form.assetType === 'test_case'
                              ? '功能测试/订单测试.xlsx'
                              : form.assetType === 'test_report'
                                ? '功能测试报告/订单报告.md'
                                : '功能测试/模板.xlsx'
                    }
                  />
                </label>
              )}
              <label className="text-xs font-medium text-stone-600">
                版本说明
                <input
                  className="tw-cred-input mt-1.5 h-9 w-full px-3 text-xs"
                  value={form.note}
                  onChange={(event) =>
                    setForm((current) => ({ ...current, note: event.target.value.slice(0, 2000) }))
                  }
                  placeholder="例如：修复接口断言列后的稳定模板"
                />
              </label>
              <div className="sm:col-span-2">
                <button
                  type="submit"
                  className="tw-btn tw-btn-primary h-9 px-4 text-sm"
                  disabled={
                    Boolean(busy) ||
                    !sourceSpace ||
                    (form.assetType === 'evidence_bundle'
                      ? !form.runId.trim() || !form.bundleId.trim()
                      : form.assetType !== 'business_map' && !form.assetId.trim()) ||
                    (form.assetType === 'automation_script' && !form.scriptPath.trim())
                  }
                >
                  {busy === 'publish' ? '正在生成版本…' : '发布不可变版本'}
                </button>
              </div>
            </form>
          </section>

          <section className="tw-cred-card rounded-2xl p-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-stone-800">本机版本仓库</h2>
                <p className="mt-0.5 text-xs text-stone-500">
                  选择版本查看文件清单、比较版本或准备跨空间安装。
                </p>
              </div>
              <div className="flex min-w-[260px] flex-1 flex-wrap gap-2 sm:max-w-xl">
                <div className="min-w-[130px] flex-1">
                  <SelectDropdown
                    ariaLabel="筛选资产类型"
                    value={typeFilter}
                    options={[
                      { value: '', label: '全部类型' },
                      ...TYPES.map((value) => ({
                        value,
                        label: ASSET_VERSION_TYPE_LABEL[value],
                      })),
                    ]}
                    onChange={(value) => {
                      const next = value as AssetVersionType | '';
                      setTypeFilter(next);
                      void refresh(next, query).catch((reason) => setError(String(reason)));
                    }}
                  />
                </div>
                <input
                  className="tw-cred-input h-9 min-w-[150px] flex-1 px-3 text-xs"
                  value={query}
                  onChange={(event) => setQuery(event.target.value.slice(0, 200))}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      void refresh(typeFilter, query).catch((reason) => setError(String(reason)));
                    }
                  }}
                  placeholder="名称 / 资产 ID / 版本 ID"
                />
              </div>
            </div>
            <div className="mt-3 space-y-2">
              {loading ? (
                <p className="rounded-xl border border-dashed border-stone-200 px-3 py-8 text-center text-xs text-stone-400">
                  正在读取本机版本仓库…
                </p>
              ) : versions.length ? (
                versions.map((version) => (
                  <button
                    key={version.id}
                    type="button"
                    onClick={() => void selectVersion(version)}
                    data-active={selected?.id === version.id ? 'true' : 'false'}
                    className="tw-cred-policy block w-full rounded-xl p-3 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className="tw-cred-badge rounded-md px-2 py-0.5 text-[10px] font-semibold"
                        data-tone="neutral"
                      >
                        {ASSET_VERSION_TYPE_LABEL[version.assetType]}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold text-stone-800">
                        {version.name}
                      </span>
                      <span className="text-xs font-semibold text-[var(--cred-accent-text)]">
                        {version.label}
                      </span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-stone-500">
                      <span>来源：{version.sourceSpace.name}</span>
                      <span>{version.fileCount} 个文件</span>
                      <span>{formatBytes(version.byteSize)}</span>
                      <span>{formatTime(version.createdAt)}</span>
                    </div>
                    {version.note ? (
                      <p className="mt-1.5 line-clamp-1 text-xs text-stone-500">{version.note}</p>
                    ) : null}
                  </button>
                ))
              ) : (
                <div className="rounded-xl border border-dashed border-stone-200 px-4 py-10 text-center">
                  <p className="text-sm font-medium text-stone-700">还没有匹配的版本</p>
                  <p className="mt-1 text-xs text-stone-500">
                    从上方选择来源空间和资产，发布第一个不可变版本。
                  </p>
                </div>
              )}
            </div>
          </section>
        </div>

        <div className="min-w-0 space-y-4">
          <section className="tw-cred-card rounded-2xl p-4">
            <h2 className="text-sm font-semibold text-stone-800">版本详情与安装</h2>
            {selected ? (
              <div className="mt-3 space-y-3">
                <div className="rounded-xl border border-stone-200 p-3">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-stone-800">{selected.name}</span>
                    <span className="text-xs font-semibold text-[var(--cred-accent-text)]">
                      {selected.label}
                    </span>
                  </div>
                  <p className="mt-1 break-all font-mono text-[10px] text-stone-400">
                    {selected.id} · sha256:{selected.contentHash.slice(0, 16)}…
                  </p>
                  <div className="mt-2 max-h-32 space-y-1 overflow-auto">
                    {(selected.files || []).map((file) => (
                      <div key={file.path} className="flex items-center gap-2 text-[11px]">
                        <span className="min-w-0 flex-1 truncate font-mono text-stone-600">
                          {file.path}
                        </span>
                        <span className="text-stone-400">{file.size} B</span>
                      </div>
                    ))}
                  </div>
                </div>

                {versions.filter((item) => item.assetType === selected.assetType).length > 1 ? (
                  <div className="rounded-xl border border-stone-200 p-3">
                    <p className="text-xs font-semibold text-stone-700">比较历史版本</p>
                    <div className="mt-2 flex gap-2">
                      <div className="min-w-0 flex-1">
                        <SelectDropdown
                          ariaLabel="对比基线版本"
                          value={baseVersionId}
                          options={[
                            { value: '', label: '选择基线版本' },
                            ...versions
                              .filter(
                                (item) =>
                                  item.assetType === selected.assetType && item.id !== selected.id,
                              )
                              .map((item) => ({
                                value: item.id,
                                label: `${item.name} ${item.label}`,
                              })),
                          ]}
                          onChange={(value) => {
                            setBaseVersionId(value);
                            setVersionDiff([]);
                          }}
                        />
                      </div>
                      <button
                        type="button"
                        className="tw-btn h-9 px-3 text-xs"
                        disabled={!baseVersionId || Boolean(busy)}
                        onClick={() => void handleVersionDiff()}
                      >
                        比较
                      </button>
                    </div>
                    {versionDiff.length ? <DiffList items={versionDiff} /> : null}
                  </div>
                ) : null}

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="text-xs font-medium text-stone-600">
                    目标空间
                    <SelectDropdown
                      className="mt-1.5"
                      ariaLabel="目标空间"
                      value={targetSpace?.id || ''}
                      options={spaces.map((space) => ({
                        value: space.id,
                        label: `${space.name}${space.isCurrent ? '（当前）' : ''}`,
                      }))}
                      onChange={(value) => {
                        setTargetSpaceId(value);
                        setPreview(null);
                        setConfirmed(false);
                        void listAssetInstallations(value)
                          .then(setInstallations)
                          .catch((reason) =>
                            setError(reason instanceof Error ? reason.message : String(reason)),
                          );
                      }}
                    />
                  </div>
                  <label className="text-xs font-medium text-stone-600">
                    目标资产 ID
                    <input
                      className="tw-cred-input mt-1.5 h-9 w-full px-3 font-mono text-xs disabled:opacity-60"
                      value={
                        selected.assetType === 'business_map'
                          ? 'business-map'
                          : selected.assetType === 'evidence_bundle'
                            ? selected.id
                            : targetAssetId || selected.assetId
                      }
                      disabled={
                        selected.assetType === 'business_map' ||
                        selected.assetType === 'evidence_bundle'
                      }
                      onChange={(event) => {
                        const nextAssetId = event.target.value;
                        setTargetAssetId(nextAssetId);
                        if (selected) {
                          setTargetAssetByVersion((current) => ({
                            ...current,
                            [selected.id]: nextAssetId,
                          }));
                        }
                        setPreview(null);
                      }}
                    />
                  </label>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="tw-btn tw-btn-primary h-9 px-4 text-sm"
                    disabled={!targetSpace || Boolean(busy)}
                    onClick={() => void handlePreview('install')}
                  >
                    {busy === 'preview:install' ? '正在生成预览…' : '预览安装'}
                  </button>
                  <button
                    type="button"
                    className="tw-btn h-9 px-4 text-sm"
                    disabled={!targetSpace || Boolean(busy)}
                    onClick={() => void handlePreview('rollback')}
                  >
                    {busy === 'preview:rollback' ? '正在生成预览…' : '预览回滚到此版本'}
                  </button>
                </div>

                {preview ? (
                  <div className="tw-cred-alert rounded-xl p-3" data-tone="info">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-[var(--cred-tone-text)]">
                        {preview.operation === 'rollback' ? '回滚预览' : '安装预览'}
                      </span>
                      <span className="text-[11px] text-stone-500">
                        目标：{preview.targetSpace.name} / {preview.targetAssetId}
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] text-stone-500">
                      新增 {preview.summary.added} · 修改 {preview.summary.changed} · 删除{' '}
                      {preview.summary.removed} · 未变化 {preview.summary.unchanged}
                    </p>
                    <DiffList items={preview.diff} />
                    <label className="mt-3 flex cursor-pointer items-start gap-2 text-xs leading-5 text-stone-700">
                      <input
                        type="checkbox"
                        checked={confirmed}
                        onChange={(event) => setConfirmed(event.target.checked)}
                        className="mt-1 h-3.5 w-3.5 accent-[var(--tw-accent)]"
                      />
                      <span>
                        我已核对目标空间与文件差异；覆盖已有资产前会自动保留备份，证据包只归档为脱敏快照。
                      </span>
                    </label>
                    <button
                      type="button"
                      disabled={!confirmed || Boolean(busy)}
                      onClick={() => setDeleteTarget(preview)}
                      className="tw-btn tw-btn-primary mt-3 h-9 px-4 text-sm"
                    >
                      {busy.startsWith('apply:') ? '正在写入…' : '确认写入目标空间'}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : (
              <p className="mt-3 rounded-xl border border-dashed border-stone-200 px-4 py-8 text-center text-xs text-stone-400">
                从左侧选择一个版本后，可查看文件并生成安装或回滚预览。
              </p>
            )}
          </section>

          <section className="tw-cred-card rounded-2xl p-4">
            <h2 className="text-sm font-semibold text-stone-800">安装与回滚记录</h2>
            <div className="mt-3 space-y-2">
              {installations.length ? (
                installations.slice(0, 12).map((item) => (
                  <div
                    key={item.id}
                    className="rounded-lg border border-stone-200 px-3 py-2 text-xs"
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className="tw-cred-badge rounded px-1.5 py-0.5 text-[10px] font-semibold"
                        data-tone={item.operation === 'rollback' ? 'warning' : 'success'}
                      >
                        {item.operation === 'rollback' ? '回滚' : '安装'}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-medium text-stone-700">
                        {item.assetName} → {item.targetAssetId}
                      </span>
                    </div>
                    <p className="mt-1 text-[10px] text-stone-400">
                      {formatTime(item.installedAt)}
                      {item.backupVersionId ? ` · 已备份 ${item.backupVersionId}` : ''}
                    </p>
                  </div>
                ))
              ) : (
                <p className="rounded-xl border border-dashed border-stone-200 px-3 py-5 text-center text-xs text-stone-400">
                  当前空间还没有安装或回滚记录。
                </p>
              )}
            </div>
          </section>
        </div>
      </section>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={deleteTarget?.operation === 'rollback' ? '确认回滚资产' : '确认安装资产'}
        message={
          deleteTarget
            ? `将 ${deleteTarget.assetName} 写入「${deleteTarget.targetSpace.name}」的 ${deleteTarget.targetAssetId}。覆盖前会自动保留备份。`
            : ''
        }
        confirmLabel={deleteTarget?.operation === 'rollback' ? '确认回滚' : '确认安装'}
        danger={deleteTarget?.operation === 'rollback'}
        onClose={() => {
          if (!busy) setDeleteTarget(null);
        }}
        onConfirm={() => void handleApply()}
      />
    </main>
  );
}
