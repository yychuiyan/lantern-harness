import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { hydrateAppConfig } from '../../lib/app-config';
import {
  API_RUNNER_SAMPLE_TEXT,
  cancelApiRun,
  fetchApiRunnerHealth,
  getApiRun,
  importOpenApiScenario,
  isTerminalApiRunStatus,
  listApiRuns,
  parseApiScenarioText,
  previewApiRun,
  submitApiRun,
  type ApiRun,
  type ApiRunStep,
} from '../../lib/api-runner';
import { isPluginEnabled, onPluginEnabledChanged, pluginDisabledMessage } from '../../lib/plugins';
import { readViewJson, readViewText, writeViewJson, writeViewText } from '../../lib/view-prefs';
import OverflowHint from './OverflowHint';
import { showToast } from './Toast';

const BASE = import.meta.env.BASE_URL.endsWith('/')
  ? import.meta.env.BASE_URL
  : `${import.meta.env.BASE_URL}/`;
const SCENARIO_PREF = 'api-testing.scenario';
const SELECTED_RUN_PREF = 'api-testing.selectedRun';
const POLL_MS = 450;

function initialScenarioText(): string {
  const saved = readViewJson<Record<string, unknown> | null>(SCENARIO_PREF, null);
  return saved && typeof saved === 'object' && !Array.isArray(saved)
    ? JSON.stringify(saved, null, 2)
    : API_RUNNER_SAMPLE_TEXT;
}

const CARD = 'rounded-2xl border border-stone-200 bg-white shadow-sm';
const INPUT =
  'w-full rounded-xl border border-stone-200 bg-white text-stone-800 outline-none transition focus:border-[#4176e6] focus:ring-2 focus:ring-[#4176e6]/15';

const STATUS_META: Record<string, { label: string; className: string }> = {
  queued: {
    label: '排队中',
    className: 'border-stone-200 bg-stone-100 text-stone-600',
  },
  running: {
    label: '运行中',
    className: 'border-sky-200 bg-sky-50 text-sky-700',
  },
  cancelling: {
    label: '停止中',
    className: 'border-amber-200 bg-amber-50 text-amber-700',
  },
  passed: {
    label: '通过',
    className: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  },
  failed: {
    label: '失败',
    className: 'border-red-200 bg-red-50 text-red-700',
  },
  blocked: {
    label: '阻断',
    className: 'border-amber-200 bg-amber-50 text-amber-800',
  },
  cancelled: {
    label: '已停止',
    className: 'border-stone-200 bg-stone-100 text-stone-600',
  },
  interrupted: {
    label: '已中断',
    className: 'border-amber-200 bg-amber-50 text-amber-800',
  },
  pending: {
    label: '待执行',
    className: 'border-stone-200 bg-stone-50 text-stone-500',
  },
};

const METHOD_TONE: Record<string, string> = {
  GET: 'bg-sky-50 text-sky-700 border-sky-200',
  POST: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  PUT: 'bg-amber-50 text-amber-700 border-amber-200',
  PATCH: 'bg-violet-50 text-violet-700 border-violet-200',
  DELETE: 'bg-red-50 text-red-700 border-red-200',
  HEAD: 'bg-stone-100 text-stone-600 border-stone-200',
  OPTIONS: 'bg-stone-100 text-stone-600 border-stone-200',
};

function statusMeta(status: string) {
  return (
    STATUS_META[status] || {
      label: status || '未知',
      className: 'border-stone-200 bg-stone-100 text-stone-600',
    }
  );
}

function formatTime(value?: string): string {
  if (!value) return '—';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatDuration(ms?: number): string {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  return `${Math.floor(value / 60_000)}m ${Math.round((value % 60_000) / 1000)}s`;
}

function formatValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function StatusBadge({ status }: { status: string }) {
  const meta = statusMeta(status);
  return (
    <span
      className={`inline-flex min-h-6 items-center rounded-full border px-2.5 text-[11px] font-semibold ${meta.className}`}
    >
      {meta.label}
    </span>
  );
}

function MethodBadge({ method }: { method: string }) {
  return (
    <span
      className={`inline-flex min-w-14 items-center justify-center rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-bold tracking-wide ${METHOD_TONE[method] || METHOD_TONE.OPTIONS}`}
    >
      {method}
    </span>
  );
}

function AssertionList({ step }: { step: ApiRunStep }) {
  const assertions = step.assertions || [];
  if (!assertions.length) return null;
  return (
    <div className="mt-3 space-y-1.5">
      {assertions.map((item) => (
        <div
          key={`${step.id}-${item.index}`}
          className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs ${
            item.passed
              ? 'border-emerald-100 bg-emerald-50/60 text-emerald-800'
              : 'border-red-100 bg-red-50/60 text-red-800'
          }`}
        >
          <span
            aria-hidden="true"
            className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${
              item.passed ? 'bg-emerald-600 text-white' : 'bg-red-600 text-white'
            }`}
          >
            {item.passed ? '✓' : '×'}
          </span>
          <div className="min-w-0 flex-1">
            <div className="font-medium">{item.name}</div>
            <div className="mt-0.5 break-words font-mono text-[11px] opacity-80">
              {item.operator}
              {item.expected !== undefined
                ? ` · 期望 ${formatValue(item.expected).slice(0, 180)}`
                : ''}
              {item.actual !== undefined ? ` · 实际 ${formatValue(item.actual).slice(0, 180)}` : ''}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function StepCard({ step }: { step: ApiRunStep }) {
  const hasResponse = Boolean(step.response);
  return (
    <article className="rounded-xl border border-stone-200 bg-stone-50/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <MethodBadge method={step.method} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-stone-800">{step.name}</div>
          <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] text-stone-500">
            <OverflowHint text={step.url} className="min-w-0 flex-1 truncate font-mono" />
          </div>
        </div>
        <StatusBadge status={step.status} />
      </div>
      {step.httpStatus || step.latencyMs !== undefined ? (
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-stone-500">
          {step.httpStatus ? <span>HTTP {step.httpStatus}</span> : null}
          {step.latencyMs !== undefined ? <span>耗时 {formatDuration(step.latencyMs)}</span> : null}
          {step.response?.bytes !== undefined ? (
            <span>
              正文 {step.response.bytes.toLocaleString()} B
              {step.response.truncated ? '（已截断）' : ''}
            </span>
          ) : null}
          {step.redirects?.length ? <span>{step.redirects.length} 次重定向</span> : null}
        </div>
      ) : null}
      {step.error ? (
        <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs leading-5 text-red-700">
          {step.errorCode ? `${step.errorCode} · ` : ''}
          {step.error}
        </div>
      ) : null}
      <AssertionList step={step} />
      {hasResponse ? (
        <details className="mt-3 rounded-lg border border-stone-200 bg-white">
          <summary className="cursor-pointer select-none px-3 py-2 text-xs font-medium text-stone-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30">
            响应正文与脱敏摘要
          </summary>
          <div className="border-t border-stone-100 p-3">
            <div className="mb-2 text-[11px] font-medium text-stone-500">响应头</div>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-stone-50 p-2 font-mono text-[11px] leading-5 text-stone-700">
              {JSON.stringify(step.response?.headers || {}, null, 2)}
            </pre>
            <div className="mb-2 mt-3 text-[11px] font-medium text-stone-500">响应正文</div>
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-stone-50 p-2 font-mono text-[11px] leading-5 text-stone-700">
              {step.response?.bodyText || '（空响应）'}
            </pre>
          </div>
        </details>
      ) : null}
    </article>
  );
}

function RunDetail({
  run,
  cancelling,
  onCancel,
  onLoadScenario,
}: {
  run: ApiRun | null;
  cancelling: boolean;
  onCancel: () => void;
  onLoadScenario: () => void;
}) {
  if (!run) {
    return (
      <section
        className={`${CARD} flex min-h-64 flex-col items-center justify-center p-8 text-center`}
      >
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[#edf3fe] text-lg font-bold text-[#3565c7]">
          {'{ }'}
        </div>
        <h2 className="mt-3 text-base font-semibold text-stone-800">等待运行或选择历史记录</h2>
        <p className="mt-1 max-w-md text-sm leading-6 text-stone-500">
          左侧填写 API 场景 JSON 后提交。执行结果会逐个展示请求、断言、状态码、耗时和脱敏响应证据。
        </p>
      </section>
    );
  }
  const active = ['queued', 'running', 'cancelling'].includes(run.status);
  return (
    <section className={`${CARD} min-w-0 p-4`}>
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate text-base font-semibold text-stone-800">{run.name}</h2>
            <StatusBadge status={run.status} />
          </div>
          <div className="mt-1 text-[11px] text-stone-500">
            {run.createdAt ? `创建 ${formatTime(run.createdAt)}` : ''}
            {run.durationMs ? ` · 耗时 ${formatDuration(run.durationMs)}` : ''}
          </div>
        </div>
        {active ? (
          <button
            type="button"
            disabled={cancelling || run.status === 'cancelling'}
            onClick={onCancel}
            className="h-8 rounded-lg border border-red-200 bg-white px-3 text-xs font-medium text-red-700 transition hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-300 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {cancelling || run.status === 'cancelling' ? '停止中…' : '停止运行'}
          </button>
        ) : null}
        {run.scenario ? (
          <button
            type="button"
            onClick={onLoadScenario}
            className="h-8 rounded-lg border border-stone-200 bg-white px-3 text-xs font-medium text-stone-600 transition hover:bg-stone-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30"
          >
            载入场景
          </button>
        ) : null}
      </div>
      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-5">
        {[
          ['请求', run.summary?.total || 0],
          ['通过', run.summary?.passed || 0],
          ['失败', run.summary?.failed || 0],
          ['阻断', run.summary?.blocked || 0],
          ['未执行', run.summary?.skipped || 0],
        ].map(([label, value]) => (
          <div key={label} className="rounded-xl border border-stone-200 bg-stone-50 px-3 py-2">
            <div className="text-[10px] font-medium uppercase tracking-wide text-stone-400">
              {label}
            </div>
            <div className="mt-0.5 text-lg font-semibold tabular-nums text-stone-800">{value}</div>
          </div>
        ))}
      </div>
      {run.error ? (
        <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-800">
          {run.error}
        </div>
      ) : null}
      <div className="mt-4 space-y-2.5">
        {(run.steps || []).map((step) => (
          <StepCard key={step.id} step={step} />
        ))}
      </div>
    </section>
  );
}

export default function ApiTestingBoard() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [scenarioText, setScenarioText] = useState(initialScenarioText);
  const [runs, setRuns] = useState<ApiRun[]>([]);
  const [selectedRun, setSelectedRun] = useState<ApiRun | null>(null);
  const [busy, setBusy] = useState<'preview' | 'run' | 'cancel' | 'import' | ''>('');
  const [previewNote, setPreviewNote] = useState('');
  const [error, setError] = useState('');
  const [historyLoading, setHistoryLoading] = useState(true);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rememberedRunIdRef = useRef(readViewText(SELECTED_RUN_PREF));
  const openApiInputRef = useRef<HTMLInputElement | null>(null);

  const refreshRuns = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const next = await listApiRuns({ limit: 80 });
      setRuns(next);
      setSelectedRun((current) => {
        if (current) return next.find((item) => item.id === current.id) || current;
        const remembered = next.find((item) => item.id === rememberedRunIdRef.current);
        return remembered || next[0] || null;
      });
    } catch {
      setRuns([]);
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    hydrateAppConfig().then(() => {
      if (!mounted) return;
      const sync = (on: boolean) => {
        setEnabled(on);
        if (on) void refreshRuns();
      };
      sync(isPluginEnabled('apiTesting'));
    });
    return () => {
      mounted = false;
    };
  }, [refreshRuns]);

  useEffect(() => {
    const off = onPluginEnabledChanged((next) => {
      const on = Boolean(next.apiTesting);
      setEnabled(on);
      if (on) void refreshRuns();
    });
    return off;
  }, [refreshRuns]);

  useEffect(() => {
    if (!enabled) return;
    void fetchApiRunnerHealth()
      .then((health) => setEnabled(health.enabled))
      .catch(() => setEnabled(false));
  }, [enabled]);

  const selectedRunId = selectedRun?.id;
  const selectedRunStatus = selectedRun?.status;

  useEffect(() => {
    if (!selectedRunId) return;
    rememberedRunIdRef.current = selectedRunId;
    writeViewText(SELECTED_RUN_PREF, selectedRunId);
  }, [selectedRunId]);

  useEffect(() => {
    if (!selectedRunId || !selectedRunStatus || isTerminalApiRunStatus(selectedRunStatus)) return;
    const timer = setTimeout(() => {
      void getApiRun(selectedRunId)
        .then((next) => {
          setSelectedRun(next);
          setRuns((current) => {
            const exists = current.some((item) => item.id === next.id);
            return exists
              ? current.map((item) => (item.id === next.id ? next : item))
              : [next, ...current];
          });
          if (isTerminalApiRunStatus(next.status)) void refreshRuns();
        })
        .catch(() => {});
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [selectedRunId, selectedRunStatus, refreshRuns]);

  useEffect(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      try {
        writeViewJson(SCENARIO_PREF, parseApiScenarioText(scenarioText));
      } catch {
        // JSON 尚在编辑中时只保留当前输入，不用损坏内容覆盖已保存场景。
      }
    }, 250);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [scenarioText]);

  const assertionCount = useMemo(() => {
    try {
      const value = parseApiScenarioText(scenarioText);
      const requests = Array.isArray(value.requests) ? value.requests : [];
      return requests.reduce(
        (total, request) =>
          total +
          (request &&
          typeof request === 'object' &&
          Array.isArray((request as { assertions?: unknown[] }).assertions)
            ? ((request as { assertions?: unknown[] }).assertions?.length ?? 0)
            : 0),
        0,
      );
    } catch {
      return 0;
    }
  }, [scenarioText]);

  async function handlePreview() {
    if (busy) return;
    setBusy('preview');
    setError('');
    setPreviewNote('');
    try {
      const scenario = parseApiScenarioText(scenarioText);
      const normalized = await previewApiRun(scenario);
      const requests = Array.isArray(normalized.requests) ? normalized.requests : [];
      const assertions = requests.reduce(
        (total, request) =>
          total +
          (request && typeof request === 'object' && Array.isArray((request as any).assertions)
            ? (request as any).assertions.length
            : 0),
        0,
      );
      const origins = Array.isArray(normalized.allowedOrigins)
        ? normalized.allowedOrigins.length
        : 0;
      setPreviewNote(
        `场景校验通过：${requests.length} 个请求，${assertions} 条断言，${origins} 个授权 origin`,
      );
      showToast('API 场景校验通过', 'success');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function handleRun() {
    if (busy) return;
    setBusy('run');
    setError('');
    setPreviewNote('');
    try {
      const scenario = parseApiScenarioText(scenarioText);
      const idempotencyKey =
        typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `api-ui-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const data = await submitApiRun(scenario, idempotencyKey);
      setSelectedRun(data.run);
      setRuns((current) => [data.run, ...current.filter((item) => item.id !== data.run.id)]);
      writeViewJson(SCENARIO_PREF, scenario);
      showToast('API 场景已进入队列', 'success');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function handleCancel() {
    if (!selectedRun || busy) return;
    setBusy('cancel');
    try {
      const next = await cancelApiRun(selectedRun.id);
      setSelectedRun(next);
      setRuns((current) => current.map((item) => (item.id === next.id ? next : item)));
      showToast('已请求停止 API 场景', 'success');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function handleOpenApiFile(file: File | null) {
    if (!file || busy) return;
    if (file.size > 1_500_000) {
      const message = 'OpenAPI 文件超过 1.5MB 静态解析上限';
      setError(message);
      showToast(message, 'error');
      return;
    }
    setBusy('import');
    setError('');
    setPreviewNote('');
    try {
      const imported = await importOpenApiScenario(await file.text(), { name: file.name });
      setScenarioText(JSON.stringify(imported.scenario, null, 2));
      const warning = imported.warnings.length
        ? `；${imported.warnings.length} 项未静态映射，请审阅`
        : '';
      setPreviewNote(
        `已从 ${imported.format.toUpperCase()} 导入 ${imported.operationCount || 0} 个操作${warning}；尚未执行`,
      );
      showToast('OpenAPI 已转换为待审阅场景', 'success');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
      if (openApiInputRef.current) openApiInputRef.current.value = '';
    }
  }

  function loadSample() {
    setScenarioText(API_RUNNER_SAMPLE_TEXT);
    setPreviewNote('');
    setError('');
  }

  if (enabled === null) {
    return <div className="p-6 text-sm text-stone-500">正在连接接口测试执行服务…</div>;
  }
  if (!enabled) {
    return (
      <div className="mx-auto max-w-2xl py-12">
        <section className={`${CARD} p-7 text-center`}>
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-[#edf3fe] font-mono text-sm font-bold text-[#3565c7]">
            {'{ }'}
          </div>
          <h1 className="mt-4 text-xl font-semibold text-stone-800">接口测试执行</h1>
          <p className="mx-auto mt-2 max-w-lg text-sm leading-6 text-stone-500">
            {pluginDisabledMessage('apiTesting')}
          </p>
          <a
            href={`${BASE}plugins/`}
            className="mt-5 inline-flex h-9 items-center rounded-lg bg-[#3565c7] px-4 text-sm font-medium text-white transition hover:bg-[#2d57aa] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/40"
          >
            前往插件仓库开启
          </a>
        </section>
      </div>
    );
  }

  return (
    <div className="mx-auto min-w-0 max-w-[1500px] space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-stone-900">接口测试执行</h1>
          <p className="mt-1 max-w-3xl text-sm leading-6 text-stone-500">
            串行执行 HTTP 场景，变量只在运行内存中解析；每个请求至少一条确定性断言，运行记录与 MCP
            共用。
          </p>
        </div>
        <div className="flex items-center gap-2 rounded-full border border-stone-200 bg-white px-3 py-1.5 text-xs text-stone-600">
          <span className="h-2 w-2 rounded-full bg-emerald-500" />
          本地队列 Worker
        </div>
      </header>

      <div className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-[minmax(360px,0.82fr)_minmax(0,1.18fr)]">
        <div className="min-w-0 space-y-4">
          <section className={`${CARD} min-w-0 p-4`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <label htmlFor="api-scenario-json" className="text-sm font-semibold text-stone-800">
                  API 场景 JSON
                </label>
                <div className="mt-0.5 text-[11px] text-stone-500">
                  变量 <code>{'{{name}}'}</code> · 凭据引用 <code>{'{{env:NAME}}'}</code> · 预计{' '}
                  {assertionCount} 条断言
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={openApiInputRef}
                  type="file"
                  accept=".json,.yaml,.yml,application/json,application/yaml,text/yaml"
                  className="sr-only"
                  onChange={(event) => void handleOpenApiFile(event.target.files?.[0] || null)}
                />
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => openApiInputRef.current?.click()}
                  className="h-8 rounded-lg border border-stone-200 bg-white px-3 text-xs font-medium text-stone-600 transition hover:bg-stone-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busy === 'import' ? '导入中…' : '导入 OpenAPI'}
                </button>
                <button
                  type="button"
                  onClick={loadSample}
                  className="h-8 rounded-lg border border-stone-200 bg-white px-3 text-xs font-medium text-stone-600 transition hover:bg-stone-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30"
                >
                  载入示例
                </button>
              </div>
            </div>
            <textarea
              id="api-scenario-json"
              value={scenarioText}
              onChange={(event) => {
                setScenarioText(event.target.value);
                setPreviewNote('');
                setError('');
              }}
              spellCheck={false}
              className={`${INPUT} mt-3 min-h-[430px] resize-y p-3 font-mono text-[12px] leading-5`}
              aria-describedby="api-scenario-help"
            />
            <div
              id="api-scenario-help"
              className="mt-3 grid gap-2 text-[11px] leading-5 text-stone-500"
            >
              <p>
                <strong className="font-medium text-stone-700">安全边界：</strong>
                baseURL 的 origin 会自动授权；其他绝对 URL 与重定向目标必须写入{' '}
                <code>allowedOrigins</code>。
              </p>
              <p>
                <strong className="font-medium text-stone-700">断言类型：</strong>
                status / header / json / text / responseTime。支持
                equals、contains、matches、exists、 数值比较、in 和 length_equals。
              </p>
              <p>
                <strong className="font-medium text-stone-700">凭据：</strong>
                <code>{'{{env:API_TOKEN}}'}</code> 从当前进程环境或空间根目录 <code>.env</code>{' '}
                读取；解析后的值不会写入场景、队列、运行记录或证据。
              </p>
            </div>
            {error ? (
              <div
                role="alert"
                className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs leading-5 text-red-700"
              >
                {error}
              </div>
            ) : previewNote ? (
              <div
                role="status"
                className="mt-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs leading-5 text-emerald-700"
              >
                {previewNote}
              </div>
            ) : null}
            <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={() => void handlePreview()}
                className="h-9 rounded-lg border border-stone-200 bg-white px-3.5 text-sm font-medium text-stone-700 transition hover:bg-stone-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busy === 'preview' ? '校验中…' : '校验场景'}
              </button>
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={() => void handleRun()}
                className="inline-flex h-9 items-center gap-2 rounded-lg bg-[#3565c7] px-4 text-sm font-medium text-white transition hover:bg-[#2d57aa] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/40 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busy === 'run' ? '提交中…' : '运行 API 场景'}
              </button>
            </div>
          </section>

          <section className={`${CARD} min-w-0 p-4`}>
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-stone-800">最近运行</h2>
              <button
                type="button"
                onClick={() => void refreshRuns()}
                className="text-xs font-medium text-[#3565c7] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30"
              >
                刷新
              </button>
            </div>
            <div className="mt-3 max-h-[360px] space-y-2 overflow-auto pr-1">
              {historyLoading && !runs.length ? (
                <div className="py-8 text-center text-xs text-stone-400">正在读取运行记录…</div>
              ) : runs.length ? (
                runs.map((run) => {
                  const selected = selectedRun?.id === run.id;
                  return (
                    <button
                      key={run.id}
                      type="button"
                      onClick={() => setSelectedRun(run)}
                      aria-pressed={selected}
                      className={`w-full rounded-xl border px-3 py-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30 ${
                        selected
                          ? 'border-[#7da2ef] bg-[#edf3fe]'
                          : 'border-stone-200 bg-white hover:border-stone-300 hover:bg-stone-50'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-sm font-medium text-stone-800">
                          {run.name}
                        </span>
                        <StatusBadge status={run.status} />
                      </div>
                      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-stone-500">
                        <span>{formatTime(run.createdAt)}</span>
                        <span>
                          {run.summary?.passed || 0}/{run.summary?.total || 0} 通过
                        </span>
                        {run.durationMs ? <span>{formatDuration(run.durationMs)}</span> : null}
                      </div>
                    </button>
                  );
                })
              ) : (
                <div className="rounded-xl border border-dashed border-stone-200 px-3 py-8 text-center text-xs text-stone-400">
                  还没有 API 运行记录
                </div>
              )}
            </div>
          </section>
        </div>

        <RunDetail
          run={selectedRun}
          cancelling={busy === 'cancel'}
          onCancel={() => void handleCancel()}
          onLoadScenario={() => {
            if (!selectedRun?.scenario) return;
            setScenarioText(JSON.stringify(selectedRun.scenario, null, 2));
            setPreviewNote('');
            setError('');
            showToast('已载入历史场景', 'success');
          }}
        />
      </div>
    </div>
  );
}
