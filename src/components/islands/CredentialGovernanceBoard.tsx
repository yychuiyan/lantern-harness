import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';

import { hydrateAppConfig } from '../../lib/app-config';
import {
  CREDENTIAL_ENVIRONMENT_LABEL,
  CREDENTIAL_ENFORCEMENT_LABEL,
  CREDENTIAL_KIND_LABEL,
  CREDENTIAL_RISK_LABEL,
  CREDENTIAL_STATUS_LABEL,
  CREDENTIAL_USE_CASE_LABEL,
  EXECUTOR_LABEL,
  PREFLIGHT_DECISION_LABEL,
  deleteCredential,
  deleteExecutorPolicy,
  fetchCredentialGovernanceContract,
  listCredentialAudit,
  listCredentials,
  listExecutorPolicies,
  preflightCredentialUse,
  registerCredential,
  rotateCredential,
  saveExecutorPolicy,
  updateCredential,
  type CredentialAuditEvent,
  type CredentialEnvironment,
  type CredentialEnforcementMode,
  type CredentialGovernanceContract,
  type CredentialInput,
  type CredentialKind,
  type CredentialPreflight,
  type CredentialRecord,
  type CredentialRisk,
  type CredentialUseCase,
  type ExecutorName,
  type ExecutorPolicy,
  type ExecutorPolicyInput,
} from '../../lib/credential-governance';
import { isPluginEnabled, onPluginEnabledChanged, pluginDisabledMessage } from '../../lib/plugins';
import { readViewJson, readViewPref, writeViewJson, writeViewPref } from '../../lib/view-prefs';
import ConfirmDialog from './ConfirmDialog';
import OverflowHint from './OverflowHint';
import SelectDropdown from './SelectDropdown';
import { showToast } from './Toast';

const CARD = 'tw-cred-card rounded-2xl';
const INPUT = 'tw-cred-input';

type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info' | 'purple';

const EMPTY_CREDENTIAL: CredentialInput = {
  name: '',
  kind: 'env',
  reference: '',
  useCases: ['api'],
  environments: ['local'],
  risk: 'medium',
  rotationIntervalDays: 90,
  expiresAt: '',
  note: '',
};

const EMPTY_POLICY: ExecutorPolicyInput = {
  executor: 'api_run',
  allowedEnvironments: ['local', 'test'],
  credentialIds: [],
  requireConfirmation: false,
  enforcementMode: 'off',
  enabled: true,
  note: '',
};

const KINDS = Object.keys(CREDENTIAL_KIND_LABEL) as CredentialKind[];
const USE_CASES = Object.keys(CREDENTIAL_USE_CASE_LABEL) as CredentialUseCase[];
const ENVIRONMENTS = Object.keys(CREDENTIAL_ENVIRONMENT_LABEL) as CredentialEnvironment[];
const RISKS = Object.keys(CREDENTIAL_RISK_LABEL) as CredentialRisk[];
const EXECUTORS = Object.keys(EXECUTOR_LABEL) as ExecutorName[];
const ENFORCEMENT_MODES = Object.keys(CREDENTIAL_ENFORCEMENT_LABEL) as CredentialEnforcementMode[];

const CREDENTIAL_DRAFT_PREF = 'credential-governance.credentialDraft';
const POLICY_EDITOR_PREF = 'credential-governance.policyExecutor';
const PREFLIGHT_EXECUTOR_PREF = 'credential-governance.preflightExecutor';
const PREFLIGHT_ENVIRONMENT_PREF = 'credential-governance.preflightEnvironment';

function readCredentialDraft(): CredentialInput | null {
  const raw = readViewJson<Record<string, unknown> | null>(CREDENTIAL_DRAFT_PREF, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = KINDS.includes(raw.kind as CredentialKind) ? (raw.kind as CredentialKind) : 'env';
  const useCases = Array.isArray(raw.useCases)
    ? raw.useCases.filter((value): value is CredentialUseCase =>
        USE_CASES.includes(value as CredentialUseCase),
      )
    : EMPTY_CREDENTIAL.useCases;
  const environments = Array.isArray(raw.environments)
    ? raw.environments.filter((value): value is CredentialEnvironment =>
        ENVIRONMENTS.includes(value as CredentialEnvironment),
      )
    : EMPTY_CREDENTIAL.environments;
  const rotation = Number(raw.rotationIntervalDays);
  return {
    name: typeof raw.name === 'string' ? raw.name.slice(0, 200) : '',
    kind,
    reference:
      (kind === 'env' || kind === 'provider_ref') && typeof raw.reference === 'string'
        ? raw.reference.slice(0, 2000)
        : '',
    useCases: useCases.length ? useCases : EMPTY_CREDENTIAL.useCases,
    environments: environments.length ? environments : EMPTY_CREDENTIAL.environments,
    risk: RISKS.includes(raw.risk as CredentialRisk)
      ? (raw.risk as CredentialRisk)
      : EMPTY_CREDENTIAL.risk,
    rotationIntervalDays:
      Number.isInteger(rotation) && rotation >= 0 && rotation <= 3650
        ? rotation
        : EMPTY_CREDENTIAL.rotationIntervalDays,
    expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt.slice(0, 10) : '',
    note: typeof raw.note === 'string' ? raw.note.slice(0, 2000) : '',
  };
}

function writeCredentialDraft(input: CredentialInput) {
  writeViewJson(CREDENTIAL_DRAFT_PREF, {
    ...input,
    reference: input.kind === 'env' || input.kind === 'provider_ref' ? input.reference : '',
  });
}

const STATUS_TONE: Record<string, Tone> = {
  ready: 'success',
  expiring: 'warning',
  rotation_due: 'warning',
  expired: 'danger',
  missing: 'danger',
  unverified: 'info',
};

const DECISION_TONE: Record<string, Tone> = {
  allow: 'success',
  warn: 'warning',
  confirm: 'info',
  block: 'danger',
};

function executorPolicyInput(policy: ExecutorPolicy): ExecutorPolicyInput {
  return {
    executor: policy.executor,
    allowedEnvironments: policy.allowedEnvironments,
    credentialIds: policy.credentialIds,
    requireConfirmation: policy.requireConfirmation,
    enforcementMode: policy.enforcementMode || 'off',
    enabled: policy.enabled,
    note: policy.note,
  };
}

function newKey(): string {
  return (
    globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
}

function formatTime(value?: string): string {
  if (!value) return '—';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function Badge({
  label,
  tone = 'neutral',
  className = '',
}: {
  label: string;
  tone?: Tone;
  className?: string;
}) {
  return (
    <span
      data-tone={tone}
      className={`tw-cred-badge inline-flex min-h-6 shrink-0 items-center rounded-full px-2.5 text-[11px] font-semibold ${className}`}
    >
      {label}
    </span>
  );
}

function Metric({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: number | string;
  hint: string;
  tone: Exclude<Tone, 'neutral' | 'accent' | 'purple'>;
}) {
  return (
    <div data-tone={tone} className="tw-cred-metric min-w-0 rounded-xl px-3 py-3">
      <div className="text-[10px] font-medium uppercase tracking-wide opacity-70">{label}</div>
      <div className="mt-0.5 text-2xl font-semibold tabular-nums">{value}</div>
      <div className="mt-0.5 text-[11px] leading-5 opacity-75">{hint}</div>
    </div>
  );
}

function OptionChecks<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T[];
  onChange: (next: T[]) => void;
}) {
  return (
    <fieldset>
      <legend className="text-xs font-medium text-stone-600">{label}</legend>
      <div className="mt-2 flex flex-wrap gap-2">
        {options.map((option) => {
          const checked = value.includes(option.value);
          return (
            <label
              key={option.value}
              data-checked={checked ? 'true' : 'false'}
              className="tw-cred-option inline-flex min-h-8 cursor-pointer items-center gap-2 rounded-lg border px-2.5 text-xs transition"
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? [...value, option.value]
                      : value.filter((item) => item !== option.value),
                  )
                }
                className="h-3.5 w-3.5 accent-[#4176e6]"
              />
              {option.label}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function CredentialCard({
  credential,
  busy,
  onEdit,
  onRotate,
  onDelete,
}: {
  credential: CredentialRecord;
  busy: boolean;
  onEdit: () => void;
  onRotate: () => void;
  onDelete: () => void;
}) {
  const health = credential.health;
  return (
    <article className="tw-cred-subcard rounded-xl p-3.5">
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <OverflowHint
              text={credential.name}
              className="min-w-0 flex-1 truncate text-sm font-semibold text-stone-800"
            />
            <Badge
              label={CREDENTIAL_STATUS_LABEL[health.status]}
              tone={STATUS_TONE[health.status] || 'info'}
            />
          </div>
          <div className="mt-1 flex min-w-0 items-center gap-2 text-[11px] text-stone-500">
            <span className="shrink-0">{CREDENTIAL_KIND_LABEL[credential.kind]}</span>
            <span aria-hidden="true">·</span>
            <OverflowHint
              text={credential.referenceHint}
              className="min-w-0 truncate font-mono text-[10px] text-stone-400"
            />
          </div>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap gap-1.5">
        {credential.useCases.map((item) => (
          <Badge key={item} label={CREDENTIAL_USE_CASE_LABEL[item]} />
        ))}
        {credential.environments.map((item) => (
          <Badge
            key={item}
            label={CREDENTIAL_ENVIRONMENT_LABEL[item]}
            tone={item === 'production' ? 'danger' : 'info'}
          />
        ))}
        <Badge
          label={`风险 ${CREDENTIAL_RISK_LABEL[credential.risk]}`}
          tone={
            credential.risk === 'high'
              ? 'danger'
              : credential.risk === 'medium'
                ? 'warning'
                : 'success'
          }
        />
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-stone-500">
        <div className="min-w-0">
          <dt className="truncate text-stone-400">最近轮换</dt>
          <dd className="truncate">{formatTime(credential.lastRotatedAt)}</dd>
        </div>
        <div className="min-w-0">
          <dt className="truncate text-stone-400">
            {credential.expiresAt ? '到期时间' : '下次轮换'}
          </dt>
          <dd className="truncate">{formatTime(credential.expiresAt || health.rotationDueAt)}</dd>
        </div>
        {credential.referenceIsLocalPath ? (
          <div className="min-w-0">
            <dt className="truncate text-stone-400">文件大小</dt>
            <dd className="truncate">{formatBytes(health.bytes)}</dd>
          </div>
        ) : null}
        <div className="min-w-0">
          <dt className="truncate text-stone-400">登记版本</dt>
          <dd className="truncate">revision {credential.revision}</dd>
        </div>
      </dl>

      {health.blockers.length ? (
        <div
          data-tone="danger"
          className="tw-cred-alert mt-3 rounded-lg px-2.5 py-2 text-[11px] leading-5"
        >
          {health.blockers.join('；')}
        </div>
      ) : health.warnings.length ? (
        <div
          data-tone="warning"
          className="tw-cred-alert mt-3 rounded-lg px-2.5 py-2 text-[11px] leading-5"
        >
          {health.warnings.join('；')}
        </div>
      ) : null}

      {credential.note ? (
        <p className="mt-2 line-clamp-2 text-[11px] leading-5 text-stone-500">{credential.note}</p>
      ) : null}

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={onEdit}
          data-tone="neutral"
          className="tw-cred-action h-8 rounded-lg px-3 text-xs font-medium transition disabled:opacity-50"
        >
          编辑
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onRotate}
          data-tone="info"
          className="tw-cred-action h-8 rounded-lg px-3 text-xs font-medium transition disabled:opacity-50"
        >
          记录轮换
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onDelete}
          data-tone="danger"
          className="tw-cred-action h-8 rounded-lg px-3 text-xs font-medium transition disabled:opacity-50"
        >
          删除
        </button>
      </div>
    </article>
  );
}

export default function CredentialGovernanceBoard() {
  const [enabled, setEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [contract, setContract] = useState<CredentialGovernanceContract | null>(null);
  const [credentials, setCredentials] = useState<CredentialRecord[]>([]);
  const [summary, setSummary] = useState({ healthy: 0, warnings: 0, blocking: 0 });
  const [policies, setPolicies] = useState<ExecutorPolicy[]>([]);
  const [audit, setAudit] = useState<CredentialAuditEvent[]>([]);
  const [credentialForm, setCredentialForm] = useState<CredentialInput>(EMPTY_CREDENTIAL);
  const [editingCredential, setEditingCredential] = useState<CredentialRecord | null>(null);
  const [policyForm, setPolicyForm] = useState<ExecutorPolicyInput>(EMPTY_POLICY);
  const [preflightExecutor, setPreflightExecutor] = useState<ExecutorName>('api_run');
  const [preflightEnvironment, setPreflightEnvironment] = useState<CredentialEnvironment>('local');
  const [confirmHighRisk, setConfirmHighRisk] = useState(false);
  const [preflight, setPreflight] = useState<CredentialPreflight | null>(null);
  const [deleteCredentialTarget, setDeleteCredentialTarget] = useState<CredentialRecord | null>(
    null,
  );
  const [deletePolicyTarget, setDeletePolicyTarget] = useState<ExecutorPolicy | null>(null);
  const policyEditorInitialized = useRef(false);
  const rememberedPolicyExecutorRef = useRef<ExecutorName>('api_run');
  const credentialDraftReady = useRef(false);
  const credentialDraftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const existingPolicy = useMemo(
    () => policies.find((item) => item.executor === policyForm.executor),
    [policies, policyForm.executor],
  );

  const refreshAll = useCallback(async () => {
    const [credentialData, policyData, auditEvents, nextContract] = await Promise.all([
      listCredentials({ limit: 200 }),
      listExecutorPolicies(),
      listCredentialAudit(80),
      fetchCredentialGovernanceContract(),
    ]);
    setCredentials(credentialData.credentials);
    setSummary(credentialData.summary);
    setPolicies(policyData);
    setPolicyForm((current) => {
      if (policyEditorInitialized.current) return current;
      const remembered = rememberedPolicyExecutorRef.current;
      const initial =
        policyData.find((item) => item.executor === remembered) ||
        policyData.find((item) => item.executor === current.executor) ||
        policyData[0];
      if (!initial) return { ...current, executor: remembered };
      policyEditorInitialized.current = true;
      return executorPolicyInput(initial);
    });
    setAudit(auditEvents);
    setContract(nextContract);
  }, []);

  useEffect(() => {
    const off = onPluginEnabledChanged((next) => setEnabled(next.credentialGovernance === true));
    const rememberedPolicy = readViewPref(POLICY_EDITOR_PREF, EXECUTORS, 'api_run');
    rememberedPolicyExecutorRef.current = rememberedPolicy;
    setPolicyForm((current) => ({ ...current, executor: rememberedPolicy }));
    setPreflightExecutor(readViewPref(PREFLIGHT_EXECUTOR_PREF, EXECUTORS, 'api_run'));
    setPreflightEnvironment(readViewPref(PREFLIGHT_ENVIRONMENT_PREF, ENVIRONMENTS, 'local'));
    const draft = readCredentialDraft();
    if (draft) setCredentialForm(draft);
    const readyTimer = setTimeout(() => {
      credentialDraftReady.current = true;
    }, 0);
    void hydrateAppConfig().then(() => {
      const next = isPluginEnabled('credentialGovernance');
      setEnabled(next);
      if (next) {
        void refreshAll()
          .catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)))
          .finally(() => setLoading(false));
      } else {
        setLoading(false);
      }
    });
    return () => {
      clearTimeout(readyTimer);
      off();
    };
  }, [refreshAll]);

  useEffect(() => {
    if (!credentialDraftReady.current || editingCredential) return;
    if (credentialDraftTimer.current) clearTimeout(credentialDraftTimer.current);
    credentialDraftTimer.current = setTimeout(() => {
      writeCredentialDraft(credentialForm);
    }, 250);
    return () => {
      if (credentialDraftTimer.current) clearTimeout(credentialDraftTimer.current);
    };
  }, [credentialForm, editingCredential]);

  function resetCredentialForm() {
    setCredentialForm(EMPTY_CREDENTIAL);
    setEditingCredential(null);
  }

  function beginEdit(credential: CredentialRecord) {
    setEditingCredential(credential);
    setCredentialForm({
      name: credential.name,
      kind: credential.kind,
      reference: credential.referenceIsLocalPath ? '' : credential.referenceHint,
      useCases: credential.useCases,
      environments: credential.environments,
      risk: credential.risk,
      rotationIntervalDays: credential.rotationIntervalDays,
      expiresAt: credential.expiresAt ? credential.expiresAt.slice(0, 10) : '',
      note: credential.note,
    });
    setError('');
  }

  async function handleCredentialSubmit(event: FormEvent) {
    event.preventDefault();
    setBusy('credential-save');
    setError('');
    try {
      if (editingCredential) {
        await updateCredential(editingCredential.id, credentialForm, editingCredential.revision);
        showToast('凭据引用已更新');
      } else {
        await registerCredential(credentialForm, newKey());
        showToast('凭据引用已登记');
      }
      resetCredentialForm();
      await refreshAll();
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function handleRotate(credential: CredentialRecord) {
    setBusy(`rotate:${credential.id}`);
    setError('');
    try {
      await rotateCredential(credential.id, credential.revision);
      showToast('轮换日期已记录，未读取或修改秘密内容');
      await refreshAll();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy('');
    }
  }

  async function confirmDeleteCredential() {
    const target = deleteCredentialTarget;
    if (!target) return;
    setBusy(`delete:${target.id}`);
    try {
      const result = await deleteCredential(target.id, target.revision);
      showToast(
        result.policiesUpdated
          ? `已删除凭据引用，并从 ${result.policiesUpdated} 条策略中解绑`
          : '已删除凭据引用',
      );
      setDeleteCredentialTarget(null);
      if (editingCredential?.id === target.id) resetCredentialForm();
      await refreshAll();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy('');
    }
  }

  function beginPolicy(policy?: ExecutorPolicy) {
    policyEditorInitialized.current = true;
    if (!policy) {
      const nextExecutor = EXECUTORS.find(
        (executor) => !policies.some((item) => item.executor === executor),
      );
      if (!nextExecutor) {
        showToast('六类执行器均已有策略，请从列表选择一条编辑');
        return;
      }
      rememberedPolicyExecutorRef.current = nextExecutor;
      writeViewPref(POLICY_EDITOR_PREF, nextExecutor);
      setPolicyForm({ ...EMPTY_POLICY, executor: nextExecutor });
      return;
    }
    rememberedPolicyExecutorRef.current = policy.executor;
    writeViewPref(POLICY_EDITOR_PREF, policy.executor);
    setPolicyForm(executorPolicyInput(policy));
  }

  async function handlePolicySubmit(event: FormEvent) {
    event.preventDefault();
    setBusy('policy-save');
    setError('');
    try {
      await saveExecutorPolicy(policyForm, existingPolicy?.revision);
      showToast('Executor Policy 已保存');
      await refreshAll();
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function confirmDeletePolicy() {
    const target = deletePolicyTarget;
    if (!target) return;
    setBusy(`delete-policy:${target.executor}`);
    try {
      await deleteExecutorPolicy(target.executor, target.revision);
      setDeletePolicyTarget(null);
      showToast('Executor Policy 已删除');
      await refreshAll();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy('');
    }
  }

  async function handlePreflight() {
    setBusy('preflight');
    setError('');
    try {
      const result = await preflightCredentialUse({
        executor: preflightExecutor,
        environment: preflightEnvironment,
        confirmHighRisk,
      });
      setPreflight(result);
      await refreshAll();
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  if (!enabled) {
    return (
      <main className={`tw-credential-page ${CARD} tw-lib-notice p-6`}>
        <h1 className="text-lg font-semibold text-stone-800">凭据治理未启用</h1>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-stone-500">
          {pluginDisabledMessage('credentialGovernance')}
        </p>
      </main>
    );
  }

  return (
    <main
      className="tw-credential-page mx-auto w-full max-w-[1480px] space-y-4 pb-10"
      aria-busy={loading ? 'true' : undefined}
      aria-label={loading ? '正在读取凭据治理' : undefined}
    >
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="tw-page-title text-xl font-semibold text-stone-900">凭据治理</h1>
            <Badge label="个人模式" tone="info" />
            <Badge label="只登记引用" tone="success" />
          </div>
          <p className="tw-page-desc mt-1 max-w-4xl text-sm leading-6 text-stone-500">
            记录 API、性能、UI 自动化、用例执行和 Oracle
            使用的凭据位置，在执行前检查引用、权限、环境和轮换状态。Lantern 不保存或返回
            Token、密码、Cookie、文件正文，也不包含团队成员、角色或多人审批。
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refreshAll().catch((reason) => setError(String(reason)))}
          className="tw-btn h-9 px-3 text-xs"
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
        <Metric
          label="可用引用"
          value={loading ? '—' : summary.healthy}
          hint="存在且未触发到期告警"
          tone="success"
        />
        <Metric
          label="需要关注"
          value={loading ? '—' : summary.warnings}
          hint="即将到期、轮换到期或待人工确认"
          tone="warning"
        />
        <Metric
          label="阻断项"
          value={loading ? '—' : summary.blocking}
          hint="引用缺失或已经过期"
          tone="danger"
        />
      </section>

      <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1.3fr)_minmax(340px,0.7fr)]">
        <div className="min-w-0 space-y-4">
          <section className={`${CARD} min-w-0 p-4`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-stone-800">凭据引用</h2>
                <p className="mt-0.5 text-xs text-stone-500">
                  列表只显示引用提示；本机文件路径不会返回浏览器。
                </p>
              </div>
              <span className="text-xs text-stone-400">{credentials.length} 条</span>
            </div>
            {loading ? (
              <div
                role="status"
                className="tw-cred-subcard mt-3 flex min-h-40 items-center justify-center gap-2 rounded-xl text-xs text-stone-500"
              >
                <span className="tw-lib-spin" aria-hidden="true" />
                正在读取凭据引用…
              </div>
            ) : credentials.length ? (
              <div className="mt-3 grid min-w-0 gap-3 lg:grid-cols-2">
                {credentials.map((credential) => (
                  <CredentialCard
                    key={credential.id}
                    credential={credential}
                    busy={Boolean(busy)}
                    onEdit={() => beginEdit(credential)}
                    onRotate={() => void handleRotate(credential)}
                    onDelete={() => setDeleteCredentialTarget(credential)}
                  />
                ))}
              </div>
            ) : (
              <div className="mt-3 rounded-xl border border-dashed border-stone-200 px-4 py-10 text-center">
                <div className="text-sm font-medium text-stone-700">还没有凭据引用</div>
                <p className="mt-1 text-xs leading-5 text-stone-400">
                  从右侧登记环境变量名或本地登录态文件，不要填写 Token、密码或 Cookie 内容。
                </p>
              </div>
            )}
          </section>

          <section className={`${CARD} min-w-0 p-4`}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-stone-800">Executor Policy</h2>
                <p className="mt-0.5 text-xs text-stone-500">
                  说明每类执行器允许用于哪些环境、可绑定哪些凭据引用。门禁默认关闭，启用后才在真实执行入口阻断或要求确认。
                </p>
              </div>
              <button
                type="button"
                onClick={() => beginPolicy()}
                className="tw-btn h-8 px-3 text-xs"
              >
                新建策略
              </button>
            </div>

            <div className="mt-3 grid min-w-0 gap-2 lg:grid-cols-2">
              {loading && !policies.length ? (
                <div className="tw-cred-subcard rounded-xl px-3 py-6 text-center text-xs text-stone-500 lg:col-span-2">
                  正在读取 Executor Policy…
                </div>
              ) : null}
              {policies.map((policy) => (
                <article
                  key={policy.executor}
                  data-active={policyForm.executor === policy.executor ? 'true' : 'false'}
                  className="tw-cred-policy rounded-xl p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => beginPolicy(policy)}
                      className="tw-cred-link min-w-0 flex-1 truncate text-left text-sm font-semibold outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-[#4176e6]/30"
                    >
                      {EXECUTOR_LABEL[policy.executor]}
                    </button>
                    <Badge
                      label={policy.enabled ? '启用' : '停用'}
                      tone={policy.enabled ? 'success' : 'neutral'}
                    />
                    <button
                      type="button"
                      disabled={Boolean(busy)}
                      onClick={() => setDeletePolicyTarget(policy)}
                      className="tw-cred-link-danger text-[11px] font-medium hover:underline disabled:opacity-50"
                    >
                      删除
                    </button>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {policy.allowedEnvironments.map((item) => (
                      <Badge key={item} label={CREDENTIAL_ENVIRONMENT_LABEL[item]} tone="neutral" />
                    ))}
                    <Badge label={`${policy.credentialIds.length} 个凭据`} tone="info" />
                    {policy.requireConfirmation ? <Badge label="始终确认" tone="warning" /> : null}
                    <Badge
                      label={CREDENTIAL_ENFORCEMENT_LABEL[policy.enforcementMode || 'off']}
                      tone={policy.enforcementMode === 'enforce' ? 'warning' : 'neutral'}
                    />
                  </div>
                  {policy.note ? (
                    <p className="mt-2 line-clamp-2 text-[11px] leading-5 text-stone-500">
                      {policy.note}
                    </p>
                  ) : null}
                </article>
              ))}
            </div>
          </section>
        </div>

        <div className="min-w-0 space-y-4">
          <section className={`${CARD} min-w-0 p-4`}>
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-stone-800">
                  {editingCredential ? '编辑凭据引用' : '登记凭据引用'}
                </h2>
                <p className="mt-0.5 text-xs leading-5 text-stone-500">
                  只填引用。环境变量填名称；文件引用填本机绝对路径；Provider 填 env:NAME 或
                  secret:名称。
                </p>
              </div>
              {editingCredential ? (
                <button
                  type="button"
                  onClick={resetCredentialForm}
                  className="shrink-0 text-xs font-medium text-stone-500 hover:underline"
                >
                  取消编辑
                </button>
              ) : null}
            </div>

            <form
              className="mt-4 space-y-3"
              onSubmit={(event) => void handleCredentialSubmit(event)}
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="text-xs font-medium text-stone-600">
                  名称
                  <input
                    required
                    value={credentialForm.name}
                    onChange={(event) =>
                      setCredentialForm((current) => ({ ...current, name: event.target.value }))
                    }
                    maxLength={200}
                    className={`${INPUT} mt-1.5 h-9 px-3 text-sm`}
                    placeholder="例如：测试环境 API Token"
                  />
                </label>
                <div className="text-xs font-medium text-stone-600">
                  引用类型
                  <SelectDropdown
                    className="mt-1.5"
                    options={KINDS.map((value) => ({
                      value,
                      label: CREDENTIAL_KIND_LABEL[value],
                    }))}
                    value={credentialForm.kind}
                    onChange={(kind) =>
                      setCredentialForm((current) => ({ ...current, kind, reference: '' }))
                    }
                    ariaLabel="凭据引用类型"
                  />
                </div>
              </div>

              <label className="block text-xs font-medium text-stone-600">
                引用
                <input
                  required
                  value={credentialForm.reference}
                  onChange={(event) =>
                    setCredentialForm((current) => ({
                      ...current,
                      reference: event.target.value,
                    }))
                  }
                  className={`${INPUT} mt-1.5 h-9 px-3 font-mono text-xs`}
                  placeholder={
                    credentialForm.kind === 'env'
                      ? 'API_TOKEN'
                      : credentialForm.kind === 'provider_ref'
                        ? 'env:API_TOKEN'
                        : credentialForm.kind === 'storage_state'
                          ? '/绝对路径/auth.json'
                          : '/绝对路径/secret.txt'
                  }
                  autoComplete="off"
                  spellCheck={false}
                />
                {editingCredential?.referenceIsLocalPath ? (
                  <span
                    data-tone="warning"
                    className="tw-cred-tone-text mt-1 block font-normal leading-5"
                  >
                    当前引用为 {editingCredential.referenceHint}
                    。为保护本机路径，编辑时需重新填写完整路径。
                  </span>
                ) : null}
              </label>

              <OptionChecks
                label="用途"
                options={USE_CASES.map((value) => ({
                  value,
                  label: CREDENTIAL_USE_CASE_LABEL[value],
                }))}
                value={credentialForm.useCases}
                onChange={(useCases) => setCredentialForm((current) => ({ ...current, useCases }))}
              />
              <OptionChecks
                label="允许环境"
                options={ENVIRONMENTS.map((value) => ({
                  value,
                  label: CREDENTIAL_ENVIRONMENT_LABEL[value],
                }))}
                value={credentialForm.environments}
                onChange={(environments) =>
                  setCredentialForm((current) => ({ ...current, environments }))
                }
              />
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="text-xs font-medium text-stone-600">
                  风险
                  <SelectDropdown
                    className="mt-1.5"
                    options={RISKS.map((value) => ({
                      value,
                      label: CREDENTIAL_RISK_LABEL[value],
                    }))}
                    value={credentialForm.risk}
                    onChange={(risk) => setCredentialForm((current) => ({ ...current, risk }))}
                    ariaLabel="凭据风险"
                  />
                </div>
                <label className="text-xs font-medium text-stone-600">
                  轮换周期（天）
                  <input
                    type="number"
                    min={0}
                    max={3650}
                    value={credentialForm.rotationIntervalDays}
                    onChange={(event) =>
                      setCredentialForm((current) => ({
                        ...current,
                        rotationIntervalDays: Number(event.target.value),
                      }))
                    }
                    className={`${INPUT} mt-1.5 h-9 px-3 text-sm`}
                  />
                </label>
                <label className="text-xs font-medium text-stone-600">
                  到期日期
                  <input
                    type="date"
                    value={credentialForm.expiresAt}
                    onChange={(event) =>
                      setCredentialForm((current) => ({
                        ...current,
                        expiresAt: event.target.value,
                      }))
                    }
                    className={`${INPUT} mt-1.5 h-9 px-3 text-sm`}
                  />
                </label>
              </div>

              <label className="block text-xs font-medium text-stone-600">
                备注
                <textarea
                  value={credentialForm.note}
                  onChange={(event) =>
                    setCredentialForm((current) => ({ ...current, note: event.target.value }))
                  }
                  maxLength={2000}
                  className={`${INPUT} mt-1.5 min-h-20 resize-y p-3 text-xs leading-5`}
                  placeholder="记录负责人、用途或轮换方式；不要填写秘密值"
                />
              </label>

              <div
                data-tone="warning"
                className="tw-cred-alert rounded-lg px-3 py-2 text-[11px] leading-5"
              >
                这里只登记“去哪里找凭据”。保存、轮换和编辑都不会读取或显示 Token、密码、Cookie
                或文件正文。
              </div>

              <div className="flex justify-end gap-2">
                {editingCredential ? (
                  <button
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={resetCredentialForm}
                    className="tw-btn h-9 px-3 text-sm"
                  >
                    取消
                  </button>
                ) : null}
                <button
                  type="submit"
                  disabled={
                    Boolean(busy) ||
                    !credentialForm.useCases.length ||
                    !credentialForm.environments.length
                  }
                  className="tw-btn tw-btn-primary h-9 px-4 text-sm"
                >
                  {busy === 'credential-save'
                    ? '保存中…'
                    : editingCredential
                      ? '更新引用'
                      : '登记引用'}
                </button>
              </div>
            </form>
          </section>

          <section className={`${CARD} min-w-0 p-4`}>
            <h2 className="text-sm font-semibold text-stone-800">执行前预检</h2>
            <p className="mt-0.5 text-xs leading-5 text-stone-500">
              选择执行器与环境后做确定性检查。生产环境、高风险凭据或策略要求时先返回“需要确认”；勾选确认后会生成
              10 分钟内、仅匹配当前执行器与环境的一次性本机授权，真实执行成功时会自动消费。
            </p>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <div className="text-xs font-medium text-stone-600">
                执行器
                <SelectDropdown
                  className="mt-1.5"
                  options={EXECUTORS.map((value) => ({
                    value,
                    label: EXECUTOR_LABEL[value],
                  }))}
                  value={preflightExecutor}
                  onChange={(value) => {
                    setPreflightExecutor(value);
                    writeViewPref(PREFLIGHT_EXECUTOR_PREF, value);
                    setPreflight(null);
                  }}
                  ariaLabel="预检执行器"
                />
              </div>
              <div className="text-xs font-medium text-stone-600">
                环境
                <SelectDropdown
                  className="mt-1.5"
                  options={ENVIRONMENTS.map((value) => ({
                    value,
                    label: CREDENTIAL_ENVIRONMENT_LABEL[value],
                  }))}
                  value={preflightEnvironment}
                  onChange={(value) => {
                    setPreflightEnvironment(value);
                    writeViewPref(PREFLIGHT_ENVIRONMENT_PREF, value);
                    setConfirmHighRisk(false);
                    setPreflight(null);
                  }}
                  ariaLabel="预检环境"
                />
              </div>
            </div>
            <label className="tw-cred-subcard mt-3 flex items-start gap-2 rounded-lg px-3 py-2 text-xs text-stone-600">
              <input
                type="checkbox"
                checked={confirmHighRisk}
                onChange={(event) => setConfirmHighRisk(event.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 accent-[#4176e6]"
              />
              <span>我已核对本次执行范围，确认使用生产环境或高风险凭据</span>
            </label>
            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={() => void handlePreflight()}
              className="tw-btn tw-btn-primary mt-3 h-9 w-full px-4 text-sm"
            >
              {busy === 'preflight' ? '检查中…' : '执行前检查'}
            </button>

            {preflight ? (
              <div className="tw-cred-subcard mt-3 rounded-xl p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    label={PREFLIGHT_DECISION_LABEL[preflight.decision]}
                    tone={DECISION_TONE[preflight.decision] || 'neutral'}
                  />
                  <span className="text-[11px] text-stone-500">
                    {EXECUTOR_LABEL[preflight.executor]} ·{' '}
                    {CREDENTIAL_ENVIRONMENT_LABEL[preflight.environment]}
                  </span>
                </div>
                {preflight.confirmationGrant ? (
                  <p className="mt-2 text-[11px] leading-5 text-emerald-700">
                    已生成一次性本机确认，有效期至{' '}
                    {new Date(preflight.confirmationGrant.expiresAt).toLocaleTimeString('zh-CN', {
                      hour12: false,
                    })}
                    。下一步可回到原执行页面继续。
                  </p>
                ) : null}
                {preflight.decision === 'confirm' ? (
                  <p data-tone="info" className="tw-cred-tone-text mt-2 text-[11px] leading-5">
                    当前仅为“需要确认”。勾选上方确认项后再次检查，才会得到允许结果。
                  </p>
                ) : null}
                <div className="mt-2 space-y-1.5">
                  {preflight.checks.map((item) => (
                    <div
                      key={`${item.id}:${item.message}`}
                      data-tone={
                        item.status === 'passed'
                          ? 'success'
                          : item.status === 'warning'
                            ? 'warning'
                            : 'danger'
                      }
                      className="tw-cred-alert rounded-lg px-2.5 py-2 text-[11px] leading-5"
                    >
                      {item.message}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </section>

          <section className={`${CARD} min-w-0 p-4`}>
            <h2 className="text-sm font-semibold text-stone-800">
              {existingPolicy ? '编辑 Executor Policy' : '新建 Executor Policy'}
            </h2>
            <form className="mt-3 space-y-3" onSubmit={(event) => void handlePolicySubmit(event)}>
              <div className="text-xs font-medium text-stone-600">
                执行器
                <SelectDropdown
                  className="mt-1.5"
                  options={EXECUTORS.map((value) => ({
                    value,
                    label: EXECUTOR_LABEL[value],
                  }))}
                  value={policyForm.executor}
                  onChange={(executor) => {
                    const current = policies.find((item) => item.executor === executor);
                    setPolicyForm(
                      current ? executorPolicyInput(current) : { ...EMPTY_POLICY, executor },
                    );
                    rememberedPolicyExecutorRef.current = executor;
                    writeViewPref(POLICY_EDITOR_PREF, executor);
                    policyEditorInitialized.current = true;
                  }}
                  ariaLabel="策略执行器"
                />
              </div>
              <OptionChecks
                label="允许环境"
                options={ENVIRONMENTS.map((value) => ({
                  value,
                  label: CREDENTIAL_ENVIRONMENT_LABEL[value],
                }))}
                value={policyForm.allowedEnvironments}
                onChange={(allowedEnvironments) =>
                  setPolicyForm((current) => ({ ...current, allowedEnvironments }))
                }
              />
              <div className="text-xs font-medium text-stone-600">
                执行门禁
                <SelectDropdown
                  className="mt-1.5"
                  options={ENFORCEMENT_MODES.map((value) => ({
                    value,
                    label: CREDENTIAL_ENFORCEMENT_LABEL[value],
                  }))}
                  value={policyForm.enforcementMode}
                  onChange={(enforcementMode) =>
                    setPolicyForm((current) => ({ ...current, enforcementMode }))
                  }
                  ariaLabel="执行门禁模式"
                />
                <p className="mt-1 text-[11px] font-normal leading-5 text-stone-500">
                  默认仅手动预检。观察模式记录真实执行检查但不阻断；真实门禁会在服务层阻断不符合策略的执行。
                </p>
              </div>
              <fieldset>
                <legend className="text-xs font-medium text-stone-600">绑定凭据</legend>
                {credentials.length ? (
                  <div className="mt-2 max-h-36 space-y-1 overflow-auto rounded-lg border border-stone-200 p-2">
                    {credentials.map((credential) => (
                      <label
                        key={credential.id}
                        className="flex cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 text-xs text-stone-600 hover:bg-stone-50"
                      >
                        <input
                          type="checkbox"
                          checked={policyForm.credentialIds.includes(credential.id)}
                          onChange={(event) =>
                            setPolicyForm((current) => ({
                              ...current,
                              credentialIds: event.target.checked
                                ? [...current.credentialIds, credential.id]
                                : current.credentialIds.filter((id) => id !== credential.id),
                            }))
                          }
                          className="mt-0.5 h-3.5 w-3.5 accent-[#4176e6]"
                        />
                        <span className="min-w-0">
                          <span className="block truncate font-medium text-stone-700">
                            {credential.name}
                          </span>
                          <span className="block truncate text-[10px] text-stone-400">
                            {CREDENTIAL_STATUS_LABEL[credential.health.status]} ·{' '}
                            {credential.useCases
                              .map((item) => CREDENTIAL_USE_CASE_LABEL[item])
                              .join(' / ')}
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                ) : (
                  <p className="mt-2 rounded-lg border border-dashed border-stone-200 px-3 py-3 text-[11px] text-stone-400">
                    暂无可绑定凭据；仍可保存策略，预检时会提示确认是否真的不需要凭据。
                  </p>
                )}
              </fieldset>
              <div className="flex flex-wrap gap-3">
                <label className="inline-flex items-center gap-2 text-xs text-stone-600">
                  <input
                    type="checkbox"
                    checked={policyForm.enabled}
                    onChange={(event) =>
                      setPolicyForm((current) => ({
                        ...current,
                        enabled: event.target.checked,
                      }))
                    }
                    className="h-3.5 w-3.5 accent-[#4176e6]"
                  />
                  启用策略
                </label>
                <label className="inline-flex items-center gap-2 text-xs text-stone-600">
                  <input
                    type="checkbox"
                    checked={policyForm.requireConfirmation}
                    onChange={(event) =>
                      setPolicyForm((current) => ({
                        ...current,
                        requireConfirmation: event.target.checked,
                      }))
                    }
                    className="h-3.5 w-3.5 accent-[#4176e6]"
                  />
                  每次执行前确认
                </label>
              </div>
              <label className="block text-xs font-medium text-stone-600">
                策略说明
                <textarea
                  value={policyForm.note}
                  onChange={(event) =>
                    setPolicyForm((current) => ({ ...current, note: event.target.value }))
                  }
                  maxLength={2000}
                  className={`${INPUT} mt-1.5 min-h-16 resize-y p-3 text-xs leading-5`}
                  placeholder="说明允许范围或个人使用约束"
                />
              </label>
              <button
                type="submit"
                disabled={
                  Boolean(busy) || !policyForm.allowedEnvironments.length || !policyForm.executor
                }
                className="tw-btn tw-btn-primary h-9 w-full px-4 text-sm"
              >
                {busy === 'policy-save' ? '保存中…' : '保存策略'}
              </button>
            </form>
          </section>
        </div>
      </div>

      <section className={`${CARD} min-w-0 p-4`}>
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-stone-800">本机审计事件</h2>
            <p className="mt-0.5 text-xs text-stone-500">
              记录登记、编辑、轮换、策略保存、预检与真实执行门禁；不包含秘密值或本机绝对路径。
            </p>
          </div>
          <span className="text-xs text-stone-400">最近 {audit.length} 条</span>
        </div>
        {loading ? (
          <div className="tw-cred-subcard mt-3 flex min-h-24 items-center justify-center gap-2 rounded-xl text-xs text-stone-500">
            <span className="tw-lib-spin" aria-hidden="true" />
            正在读取本机审计…
          </div>
        ) : audit.length ? (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[680px] border-separate border-spacing-0 text-left text-xs">
              <thead>
                <tr className="text-[10px] uppercase tracking-wide text-stone-400">
                  <th className="border-b border-stone-200 px-2 py-2 font-medium">时间</th>
                  <th className="border-b border-stone-200 px-2 py-2 font-medium">事件</th>
                  <th className="border-b border-stone-200 px-2 py-2 font-medium">对象</th>
                  <th className="border-b border-stone-200 px-2 py-2 font-medium">结果</th>
                  <th className="border-b border-stone-200 px-2 py-2 font-medium">说明</th>
                </tr>
              </thead>
              <tbody>
                {audit.map((event) => (
                  <tr key={event.id} className="text-stone-600">
                    <td className="whitespace-nowrap border-b border-stone-100 px-2 py-2">
                      {formatTime(event.at)}
                    </td>
                    <td className="whitespace-nowrap border-b border-stone-100 px-2 py-2 font-mono text-[10px]">
                      {event.type}
                    </td>
                    <td className="max-w-56 truncate border-b border-stone-100 px-2 py-2">
                      {event.name ||
                        (event.executor ? EXECUTOR_LABEL[event.executor] : event.credentialId) ||
                        '—'}
                    </td>
                    <td className="whitespace-nowrap border-b border-stone-100 px-2 py-2">
                      {event.decision
                        ? PREFLIGHT_DECISION_LABEL[event.decision]
                        : event.environment
                          ? CREDENTIAL_ENVIRONMENT_LABEL[event.environment]
                          : '已记录'}
                    </td>
                    <td className="border-b border-stone-100 px-2 py-2">{event.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="mt-3 rounded-xl border border-dashed border-stone-200 px-4 py-8 text-center text-xs text-stone-400">
            暂无审计事件
          </div>
        )}
      </section>

      {contract ? (
        <p className="px-1 text-[11px] leading-5 text-stone-400">
          契约 v{contract.version} · {contract.mode} · teamMode={String(contract.teamMode)} ·
          明文接受=
          {String(contract.security.plaintextSecretsAccepted)} · 路径脱敏=
          {String(contract.security.localPathsMasked)}
        </p>
      ) : null}

      <ConfirmDialog
        open={Boolean(deleteCredentialTarget)}
        title="删除凭据引用"
        message={
          deleteCredentialTarget
            ? `确定删除「${deleteCredentialTarget.name}」吗？该凭据会同时从相关 Executor Policy 中解绑。此操作不会删除环境变量或本机文件。`
            : ''
        }
        confirmLabel="删除引用"
        danger
        onClose={() => setDeleteCredentialTarget(null)}
        onConfirm={() => void confirmDeleteCredential()}
      />
      <ConfirmDialog
        open={Boolean(deletePolicyTarget)}
        title="删除 Executor Policy"
        message={
          deletePolicyTarget
            ? `确定删除「${EXECUTOR_LABEL[deletePolicyTarget.executor]}」策略吗？之后该项执行前预检会因策略缺失而阻断。`
            : ''
        }
        confirmLabel="删除策略"
        danger
        onClose={() => setDeletePolicyTarget(null)}
        onConfirm={() => void confirmDeletePolicy()}
      />
    </main>
  );
}
