import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { hydrateAppConfig } from '../../lib/app-config';
import {
  PERF_RUNNER_SAMPLE_TEXT,
  cancelPerfRun,
  fetchPerfRunnerHealth,
  getPerfRun,
  importPerfScenarioProject,
  isTerminalPerfRunStatus,
  listPerfRuns,
  parsePerfScenarioText,
  previewPerfRun,
  submitPerfRun,
  type PerfRun,
  type PerfStepMetrics,
  type PerfThresholdResult,
  type PerfTimeSeriesPoint,
} from '../../lib/perf-runner';
import { isPluginEnabled, onPluginEnabledChanged, pluginDisabledMessage } from '../../lib/plugins';
import { readViewJson, readViewText, writeViewJson, writeViewText } from '../../lib/view-prefs';
import OverflowHint from './OverflowHint';
import { showToast } from './Toast';

const BASE = import.meta.env.BASE_URL.endsWith('/')
  ? import.meta.env.BASE_URL
  : `${import.meta.env.BASE_URL}/`;
const SCENARIO_PREF = 'perf-testing.scenario';
const SELECTED_RUN_PREF = 'perf-testing.selectedRun';
const POLL_MS = 500;

function initialScenarioText(): string {
  const saved = readViewJson<Record<string, unknown> | null>(SCENARIO_PREF, null);
  return saved && typeof saved === 'object' && !Array.isArray(saved)
    ? JSON.stringify(saved, null, 2)
    : PERF_RUNNER_SAMPLE_TEXT;
}

const CARD = 'rounded-2xl border border-stone-200 bg-white shadow-sm';
const INPUT =
  'w-full rounded-xl border border-stone-200 bg-white text-stone-800 outline-none transition focus:border-[#4176e6] focus:ring-2 focus:ring-[#4176e6]/15';

const STATUS_META: Record<string, { label: string; className: string }> = {
  queued: { label: '排队中', className: 'border-stone-200 bg-stone-100 text-stone-600' },
  running: { label: '施压中', className: 'border-sky-200 bg-sky-50 text-sky-700' },
  cancelling: { label: '停止中', className: 'border-amber-200 bg-amber-50 text-amber-700' },
  passed: { label: '通过', className: 'border-emerald-200 bg-emerald-50 text-emerald-700' },
  failed: { label: '失败', className: 'border-red-200 bg-red-50 text-red-700' },
  blocked: { label: '阻断', className: 'border-amber-200 bg-amber-50 text-amber-800' },
  cancelled: { label: '已停止', className: 'border-stone-200 bg-stone-100 text-stone-600' },
  interrupted: { label: '已中断', className: 'border-amber-200 bg-amber-50 text-amber-800' },
};

const OPERATOR_LABEL: Record<string, string> = {
  less_than: '<',
  less_than_or_equal: '≤',
  greater_than: '>',
  greater_than_or_equal: '≥',
  equals: '=',
  not_equals: '≠',
};

function statusMeta(status: string) {
  return (
    STATUS_META[status] || {
      label: status || '未知',
      className: 'border-stone-200 bg-stone-100 text-stone-600',
    }
  );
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

function formatNumber(value?: number, digits = 0): string {
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  return number.toLocaleString('zh-CN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function formatRate(value?: number): string {
  const number = Number(value);
  return Number.isFinite(number) ? `${(number * 100).toFixed(2)}%` : '—';
}

function formatBytes(value?: number): string {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return '—';
  if (number < 1024) return `${Math.round(number)} B`;
  if (number < 1024 * 1024) return `${(number / 1024).toFixed(1)} KB`;
  return `${(number / 1024 / 1024).toFixed(1)} MB`;
}

function MetricTile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0 rounded-xl border border-stone-200 bg-stone-50 px-3 py-2.5">
      <div className="truncate text-[10px] font-medium uppercase tracking-wide text-stone-400">
        {label}
      </div>
      <div className="mt-0.5 truncate text-lg font-semibold tabular-nums text-stone-800">
        {value}
      </div>
      {hint ? <div className="mt-0.5 truncate text-[10px] text-stone-400">{hint}</div> : null}
    </div>
  );
}

function TimeSeriesChart({ points }: { points: PerfTimeSeriesPoint[] }) {
  if (points.length < 2) return null;
  const width = 640;
  const height = 140;
  const padding = 12;
  const maxElapsed = Math.max(1, points.at(-1)?.elapsedMs || 1);
  const maxValue = Math.max(
    1,
    ...points.map((point) =>
      Math.max(point.completedRequests, point.failedRequests, point.abortedRequests),
    ),
  );
  const path = (key: 'completedRequests' | 'failedRequests' | 'abortedRequests') =>
    points
      .map((point, index) => {
        const x = padding + (Math.max(0, point.elapsedMs) / maxElapsed) * (width - padding * 2);
        const y = height - padding - (Number(point[key]) / maxValue) * (height - padding * 2);
        return `${index === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`;
      })
      .join(' ');
  return (
    <div className="mt-4 rounded-xl border border-stone-200 bg-white p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-stone-800">实时累计时间序列</h3>
        <div className="flex gap-3 text-[10px] text-stone-500">
          <span className="text-emerald-700">完成</span>
          <span className="text-red-600">失败</span>
          <span className="text-amber-600">中止</span>
        </div>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="mt-2 h-36 w-full"
        role="img"
        aria-label="性能运行累计完成、失败和中止请求随时间变化"
      >
        <path d={path('completedRequests')} fill="none" stroke="#059669" strokeWidth="2" />
        <path d={path('failedRequests')} fill="none" stroke="#dc2626" strokeWidth="1.5" />
        <path d={path('abortedRequests')} fill="none" stroke="#d97706" strokeWidth="1.5" />
      </svg>
      <div className="flex justify-between text-[10px] text-stone-400">
        <span>0s</span>
        <span>峰值 {formatNumber(maxValue)} 请求</span>
        <span>{(maxElapsed / 1000).toFixed(1)}s</span>
      </div>
    </div>
  );
}

function StepMetricsTable({ rows }: { rows: PerfStepMetrics[] }) {
  if (!rows.length) return null;
  return (
    <div className="mt-4">
      <h3 className="text-sm font-semibold text-stone-800">步骤指标</h3>
      <div className="mt-2 overflow-x-auto rounded-xl border border-stone-200">
        <table className="w-full min-w-[680px] border-collapse text-left text-xs">
          <thead className="bg-stone-50 text-[11px] text-stone-500">
            <tr>
              <th className="px-3 py-2 font-medium">步骤</th>
              <th className="px-3 py-2 text-right font-medium">请求</th>
              <th className="px-3 py-2 text-right font-medium">成功</th>
              <th className="px-3 py-2 text-right font-medium">失败</th>
              <th className="px-3 py-2 text-right font-medium">跳过</th>
              <th className="px-3 py-2 text-right font-medium">P95</th>
              <th className="px-3 py-2 text-right font-medium">流量</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-t border-stone-100">
                <td className="max-w-[240px] truncate px-3 py-2 font-medium text-stone-700">
                  {row.name || row.id}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{row.requests}</td>
                <td className="px-3 py-2 text-right tabular-nums">{row.successfulRequests}</td>
                <td className="px-3 py-2 text-right tabular-nums">{row.failedRequests}</td>
                <td className="px-3 py-2 text-right tabular-nums">{row.skippedRequests}</td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {formatNumber(row.p95LatencyMs, 2)} ms
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{formatBytes(row.totalBytes)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ThresholdTable({ rows }: { rows: PerfThresholdResult[] }) {
  if (!rows.length) return null;
  return (
    <div className="mt-4">
      <h3 className="text-sm font-semibold text-stone-800">阈值判定</h3>
      <div className="mt-2 overflow-x-auto rounded-xl border border-stone-200">
        <table className="w-full min-w-[560px] border-collapse text-left text-xs">
          <thead className="bg-stone-50 text-[11px] text-stone-500">
            <tr>
              <th className="px-3 py-2 font-medium">指标</th>
              <th className="px-3 py-2 font-medium">条件</th>
              <th className="px-3 py-2 text-right font-medium">期望</th>
              <th className="px-3 py-2 text-right font-medium">实际</th>
              <th className="px-3 py-2 text-right font-medium">结果</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.index}-${row.type}`} className="border-t border-stone-100">
                <td className="px-3 py-2 font-mono text-[11px] text-stone-700">{row.type}</td>
                <td className="px-3 py-2 font-mono text-[11px] text-stone-500">
                  {OPERATOR_LABEL[row.operator] || row.operator}
                </td>
                <td className="px-3 py-2 text-right tabular-nums text-stone-600">
                  {formatNumber(row.expected, 4)}
                </td>
                <td className="px-3 py-2 text-right tabular-nums font-medium text-stone-800">
                  {formatNumber(row.actual, 4)}
                </td>
                <td className="px-3 py-2 text-right">
                  <span
                    className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                      row.passed ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'
                    }`}
                  >
                    {row.passed ? '通过' : '失败'}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Distribution({ title, values }: { title: string; values: Record<string, number> }) {
  const entries = Object.entries(values || {});
  return (
    <div className="min-w-0 rounded-xl border border-stone-200 bg-stone-50/60 p-3">
      <div className="text-xs font-medium text-stone-600">{title}</div>
      {entries.length ? (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {entries.map(([key, count]) => (
            <span
              key={key}
              className="inline-flex max-w-full items-center gap-1 rounded-lg border border-stone-200 bg-white px-2 py-1 font-mono text-[10px] text-stone-600"
            >
              <OverflowHint text={key} className="max-w-48 truncate" />
              <span className="font-sans font-semibold text-stone-800">{count}</span>
            </span>
          ))}
        </div>
      ) : (
        <div className="mt-2 text-[11px] text-stone-400">暂无记录</div>
      )}
    </div>
  );
}

function RunDetail({
  run,
  cancelling,
  onCancel,
  onLoadScenario,
}: {
  run: PerfRun | null;
  cancelling: boolean;
  onCancel: () => void;
  onLoadScenario: () => void;
}) {
  if (!run) {
    return (
      <section
        className={`${CARD} flex min-h-[420px] flex-col items-center justify-center p-8 text-center`}
      >
        <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[#edf3fe] text-lg font-bold text-[#3565c7]">
          ↯
        </div>
        <h2 className="mt-3 text-base font-semibold text-stone-800">等待性能负载或选择历史记录</h2>
        <p className="mt-1 max-w-md text-sm leading-6 text-stone-500">
          先在左侧校验场景，再勾选负载确认并开始。运行中会展示请求进度，结束后展示吞吐、延迟分位和阈值判定。
        </p>
      </section>
    );
  }
  const active = ['queued', 'running', 'cancelling'].includes(run.status);
  const metrics = run.metrics;
  const load =
    run.scenario?.load && typeof run.scenario.load === 'object'
      ? (run.scenario.load as Record<string, unknown>)
      : {};
  const durationMs = Math.max(0, Number(load.durationSeconds) || 0) * 1000;
  const progressPercent = durationMs
    ? Math.min(99, Math.round((run.progress.elapsedMs / durationMs) * 100))
    : 0;

  return (
    <section className={`${CARD} min-w-0 p-4`}>
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 flex-1 text-base font-semibold text-stone-800">
              <OverflowHint text={run.name} className="block max-w-full truncate" />
            </h2>
            <StatusBadge status={run.status} />
          </div>
          <div className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-stone-500">
            <span>创建 {formatTime(run.createdAt)}</span>
            {run.durationMs ? <span>· 耗时 {formatDuration(run.durationMs)}</span> : null}
            {run.scenario?.target && typeof run.scenario.target === 'object' ? (
              <span className="min-w-0">
                ·{' '}
                <OverflowHint
                  text={`${String((run.scenario.target as any).method || 'GET')} ${String((run.scenario.target as any).url || '')}`}
                  className="inline-block max-w-[280px] truncate align-bottom font-mono"
                />
              </span>
            ) : null}
          </div>
        </div>
        {active ? (
          <button
            type="button"
            disabled={cancelling || run.status === 'cancelling'}
            onClick={onCancel}
            className="h-8 rounded-lg border border-red-200 bg-white px-3 text-xs font-medium text-red-700 transition hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-300 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {cancelling || run.status === 'cancelling' ? '停止中…' : '停止负载'}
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

      {run.error ? (
        <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-800">
          {run.error}
        </div>
      ) : null}

      {run.monitoring?.failures ? (
        <div className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs leading-5 text-red-700">
          监控 webhook 投递失败 {run.monitoring.failures} 次，本次运行已标记失败。
        </div>
      ) : null}

      {active ? (
        <div className="mt-4 rounded-xl border border-sky-100 bg-sky-50/60 p-3">
          <div className="flex items-center justify-between gap-3 text-xs">
            <span className="font-medium text-sky-800">
              {run.status === 'queued' ? '等待本地 Worker 领取任务' : '正在采集实时进度'}
            </span>
            <span className="font-mono tabular-nums text-sky-700">{progressPercent}%</span>
          </div>
          <div
            className="mt-2 h-2 overflow-hidden rounded-full bg-sky-100"
            role="progressbar"
            aria-label="性能运行进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progressPercent}
          >
            <div
              className="h-full rounded-full bg-sky-500 transition-[width] duration-300"
              style={{ width: `${Math.max(3, progressPercent)}%` }}
            />
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <MetricTile label="并发" value={String(run.progress.concurrency || 0)} />
            <MetricTile label="已开始" value={formatNumber(run.progress.startedRequests)} />
            <MetricTile label="已完成" value={formatNumber(run.progress.completedRequests)} />
            <MetricTile label="失败" value={formatNumber(run.progress.failedRequests)} />
          </div>
        </div>
      ) : null}

      {metrics ? (
        <>
          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 2xl:grid-cols-6">
            <MetricTile
              label="吞吐"
              value={`${formatNumber(metrics.requestsPerSecond, 2)} req/s`}
              hint={`已完成 ${formatNumber(metrics.completedRequests)}`}
            />
            <MetricTile
              label="成功率"
              value={formatRate(metrics.successRate)}
              hint={`失败 ${formatNumber(metrics.failedRequests)} · 中止 ${formatNumber(metrics.abortedRequests)}`}
            />
            <MetricTile
              label="P95 延迟"
              value={`${formatNumber(metrics.p95LatencyMs, 2)} ms`}
              hint={`平均 ${formatNumber(metrics.meanLatencyMs, 2)} ms`}
            />
            <MetricTile
              label="P99 延迟"
              value={`${formatNumber(metrics.p99LatencyMs, 2)} ms`}
              hint={`最大 ${formatNumber(metrics.maxLatencyMs, 2)} ms`}
            />
            <MetricTile
              label="实际响应流量"
              value={formatBytes(metrics.totalBytes)}
              hint={`${formatBytes(metrics.bytesPerSecond)}/s`}
            />
            <MetricTile
              label="实际压测时长"
              value={formatDuration(metrics.durationMs)}
              hint={`开始 ${formatNumber(metrics.startedRequests)} 个请求`}
            />
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-5">
            <MetricTile label="Min" value={`${formatNumber(metrics.minLatencyMs, 2)} ms`} />
            <MetricTile label="Mean" value={`${formatNumber(metrics.meanLatencyMs, 2)} ms`} />
            <MetricTile label="P50" value={`${formatNumber(metrics.p50LatencyMs, 2)} ms`} />
            <MetricTile label="P90" value={`${formatNumber(metrics.p90LatencyMs, 2)} ms`} />
            <MetricTile label="Max" value={`${formatNumber(metrics.maxLatencyMs, 2)} ms`} />
          </div>
        </>
      ) : null}

      <ThresholdTable rows={run.thresholds || []} />
      <StepMetricsTable rows={run.stepMetrics || []} />
      <TimeSeriesChart points={run.timeSeries || []} />

      {metrics ? (
        <div className="mt-4 grid grid-cols-1 gap-2 lg:grid-cols-2">
          <Distribution title="HTTP 状态码分布" values={metrics.statusCodes} />
          <Distribution title="错误分类" values={metrics.errors} />
        </div>
      ) : null}

      <div className="mt-4 rounded-xl border border-stone-200 bg-stone-50/60 px-3 py-2 text-[11px] leading-5 text-stone-500">
        成功默认仅统计 2xx；可通过 <code>expectedStatuses</code>{' '}
        显式声明。流量按实际消费的响应字节计算， 单个响应最多读取 <code>64KB</code>
        。到达持续时长后，在途请求最多再等待 <code>2s</code> 收尾。
      </div>
    </section>
  );
}

export default function PerfTestingBoard() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [scenarioText, setScenarioText] = useState(initialScenarioText);
  const [runs, setRuns] = useState<PerfRun[]>([]);
  const [selectedRun, setSelectedRun] = useState<PerfRun | null>(null);
  const [confirmLoad, setConfirmLoad] = useState(false);
  const [busy, setBusy] = useState<'preview' | 'run' | 'cancel' | 'import' | ''>('');
  const [previewNote, setPreviewNote] = useState('');
  const [error, setError] = useState('');
  const [historyLoading, setHistoryLoading] = useState(true);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const rememberedRunIdRef = useRef(readViewText(SELECTED_RUN_PREF));

  const refreshRuns = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const next = await listPerfRuns({ limit: 80 });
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
      sync(isPluginEnabled('perfTesting'));
    });
    return () => {
      mounted = false;
    };
  }, [refreshRuns]);

  useEffect(() => {
    return onPluginEnabledChanged((next) => {
      const on = Boolean(next.perfTesting);
      setEnabled(on);
      if (on) void refreshRuns();
    });
  }, [refreshRuns]);

  useEffect(() => {
    if (!enabled) return;
    void fetchPerfRunnerHealth()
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
    if (!selectedRunId || !selectedRunStatus || isTerminalPerfRunStatus(selectedRunStatus)) return;
    const timer = setTimeout(() => {
      void getPerfRun(selectedRunId)
        .then((next) => {
          setSelectedRun(next);
          setRuns((current) => {
            const exists = current.some((item) => item.id === next.id);
            return exists
              ? current.map((item) => (item.id === next.id ? next : item))
              : [next, ...current];
          });
          if (isTerminalPerfRunStatus(next.status)) void refreshRuns();
        })
        .catch(() => {});
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [selectedRunId, selectedRunStatus, refreshRuns]);

  useEffect(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      try {
        writeViewJson(SCENARIO_PREF, parsePerfScenarioText(scenarioText));
      } catch {
        // JSON 尚在编辑中时只保留当前输入，不用损坏内容覆盖已保存场景。
      }
    }, 250);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [scenarioText]);

  const scenarioSummary = useMemo(() => {
    try {
      const value = parsePerfScenarioText(scenarioText);
      const load =
        value.load && typeof value.load === 'object' ? (value.load as Record<string, unknown>) : {};
      const thresholds = Array.isArray(value.thresholds) ? value.thresholds.length : 0;
      return {
        concurrency: Number(load.concurrency) || 0,
        duration: Number(load.durationSeconds) || 0,
        maxRequests: Number(load.maxRequests) || 0,
        thresholds,
      };
    } catch {
      return { concurrency: 0, duration: 0, maxRequests: 0, thresholds: 0 };
    }
  }, [scenarioText]);

  async function handlePreview() {
    if (busy) return;
    setBusy('preview');
    setError('');
    setPreviewNote('');
    try {
      const scenario = parsePerfScenarioText(scenarioText);
      const normalized = await previewPerfRun(scenario);
      const load = normalized.load as Record<string, unknown>;
      const thresholds = Array.isArray(normalized.thresholds) ? normalized.thresholds.length : 0;
      const origins = Array.isArray(normalized.allowedOrigins)
        ? normalized.allowedOrigins.length
        : 0;
      setPreviewNote(
        `场景校验通过：${load.concurrency} 并发，持续 ${load.durationSeconds}s，最多 ${load.maxRequests} 个请求，${thresholds} 条阈值，${origins} 个授权 origin`,
      );
      showToast('性能场景校验通过', 'success');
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
    if (!confirmLoad) {
      const message = '请先勾选确认，明确允许向授权目标发起性能负载';
      setError(message);
      showToast(message, 'error');
      return;
    }
    setBusy('run');
    setError('');
    setPreviewNote('');
    try {
      const scenario = parsePerfScenarioText(scenarioText);
      const idempotencyKey =
        typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `perf-ui-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const data = await submitPerfRun(scenario, idempotencyKey, confirmLoad);
      setSelectedRun(data.run);
      setConfirmLoad(false);
      setRuns((current) => [data.run, ...current.filter((item) => item.id !== data.run.id)]);
      writeViewJson(SCENARIO_PREF, scenario);
      showToast('性能负载已进入队列', 'success');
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
      const next = await cancelPerfRun(selectedRun.id);
      setSelectedRun(next);
      setRuns((current) => current.map((item) => (item.id === next.id ? next : item)));
      showToast('已请求停止性能负载', 'success');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function handleImport(file: File | null) {
    if (!file || busy) return;
    if (file.size > 1_500_000) {
      const message = '性能脚本超过 1.5MB 静态解析上限';
      setError(message);
      showToast(message, 'error');
      return;
    }
    setBusy('import');
    setError('');
    setPreviewNote('');
    setConfirmLoad(false);
    try {
      const imported = await importPerfScenarioProject(await file.text(), { name: file.name });
      setScenarioText(JSON.stringify(imported.scenario, null, 2));
      const warnings = imported.warnings.length
        ? ` · ${imported.warnings.length} 项动态能力未导入`
        : '';
      setPreviewNote(`已按 ${imported.format.toUpperCase()} 转换${warnings}；尚未制造负载`);
      showToast('性能脚本已转换为待审阅场景', 'success');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
      if (importInputRef.current) importInputRef.current.value = '';
    }
  }

  function loadSample() {
    setScenarioText(PERF_RUNNER_SAMPLE_TEXT);
    setConfirmLoad(false);
    setPreviewNote('');
    setError('');
  }

  if (enabled === null) {
    return <div className="p-6 text-sm text-stone-500">正在连接性能测试执行服务…</div>;
  }
  if (!enabled) {
    return (
      <div className="mx-auto max-w-2xl py-12">
        <section className={`${CARD} p-7 text-center`}>
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-[#edf3fe] text-lg font-bold text-[#3565c7]">
            ↯
          </div>
          <h1 className="mt-4 text-xl font-semibold text-stone-800">性能测试执行</h1>
          <p className="mx-auto mt-2 max-w-lg text-sm leading-6 text-stone-500">
            {pluginDisabledMessage('perfTesting')}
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
          <h1 className="text-2xl font-semibold tracking-tight text-stone-900">性能测试执行</h1>
          <p className="mt-1 max-w-3xl text-sm leading-6 text-stone-500">
            对单个 HTTP 请求执行固定并发负载，复用 API 测试的
            origin、凭据和重定向边界；指标与阈值由本地执行器确定性计算。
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
                <label
                  htmlFor="perf-scenario-json"
                  className="text-sm font-semibold text-stone-800"
                >
                  性能场景 JSON
                </label>
                <div className="mt-0.5 text-[11px] text-stone-500">
                  固定并发 · {scenarioSummary.concurrency} 并发 · {scenarioSummary.duration}s · 最多{' '}
                  {scenarioSummary.maxRequests} 请求 · {scenarioSummary.thresholds} 条阈值
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={importInputRef}
                  type="file"
                  accept=".js,.jmx,.xml,.py,text/javascript,application/xml,text/x-python"
                  className="sr-only"
                  onChange={(event) => void handleImport(event.target.files?.[0] || null)}
                />
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => importInputRef.current?.click()}
                  className="h-8 rounded-lg border border-stone-200 bg-white px-3 text-xs font-medium text-stone-600 transition hover:bg-stone-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busy === 'import' ? '解析中…' : '导入 k6 / JMeter / Locust'}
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
              id="perf-scenario-json"
              value={scenarioText}
              onChange={(event) => {
                setScenarioText(event.target.value);
                setConfirmLoad(false);
                setPreviewNote('');
                setError('');
              }}
              spellCheck={false}
              className={`${INPUT} mt-3 min-h-[430px] resize-y p-3 font-mono text-[12px] leading-5`}
              aria-describedby="perf-scenario-help"
            />
            <div
              id="perf-scenario-help"
              className="mt-3 grid gap-2 text-[11px] leading-5 text-stone-500"
            >
              <p>
                <strong className="font-medium text-stone-700">负载边界：</strong>
                concurrency 1–100、持续 1–3600s、ramp-up 小于持续时长、最多 200,000
                个请求；支持多步骤业务流、循环/条件与受控脚本钩子。k6 / JMeter / Locust
                只做静态转换，不执行来源脚本。
              </p>
              <p>
                <strong className="font-medium text-stone-700">安全边界：</strong>
                baseURL 自动授权，其他绝对 URL 与重定向目标必须列入 <code>allowedOrigins</code>
                。凭据使用 <code>{'{{env:NAME}}'}</code>
                ，Authorization、Cookie 与敏感字段不得写明文。
              </p>
              <p>
                <strong className="font-medium text-stone-700">阈值：</strong>
                errorRate / successRate / requestsPerSecond / mean / p50 / p90 / p95 / p99 / max
                延迟 / failedRequests / completedRequests；全部通过才判定通过。
              </p>
            </div>

            <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-5 text-amber-900">
              <div className="font-semibold">开始前确认负载影响</div>
              <p className="mt-0.5 text-amber-800">
                提交后本机会按场景持续发请求；同一 origin 的 API
                与性能任务互斥，失败不会自动重放，但负载仍可能影响被测环境。
              </p>
              <label className="mt-2 flex cursor-pointer items-start gap-2 font-medium">
                <input
                  type="checkbox"
                  checked={confirmLoad}
                  onChange={(event) => {
                    setConfirmLoad(event.target.checked);
                    if (event.target.checked) setError('');
                  }}
                  className="mt-0.5 h-4 w-4 rounded border-stone-300 text-[#3565c7] focus:ring-2 focus:ring-[#4176e6]/30"
                />
                <span>我确认允许向上述授权目标发起性能负载</span>
              </label>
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
                {busy === 'preview' ? '校验中…' : '校验场景（不发请求）'}
              </button>
              <button
                type="button"
                disabled={Boolean(busy) || !confirmLoad}
                onClick={() => void handleRun()}
                className="inline-flex h-9 items-center gap-2 rounded-lg bg-[#3565c7] px-4 text-sm font-medium text-white transition hover:bg-[#2d57aa] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/40 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busy === 'run' ? '提交中…' : '确认并开始负载'}
              </button>
            </div>
            {!confirmLoad ? (
              <div className="mt-2 text-right text-[11px] text-stone-400">
                开始负载前需要单独勾选确认
              </div>
            ) : null}
          </section>

          <section className={`${CARD} min-w-0 p-4`}>
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-stone-800">最近性能运行</h2>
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
                        <OverflowHint
                          text={run.name}
                          className="min-w-0 flex-1 truncate text-sm font-medium text-stone-800"
                        />
                        <StatusBadge status={run.status} />
                      </div>
                      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-stone-500">
                        <span>{formatTime(run.createdAt)}</span>
                        {run.metrics ? (
                          <span>{formatNumber(run.metrics.requestsPerSecond, 1)} req/s</span>
                        ) : (
                          <span>{formatNumber(run.progress.completedRequests)} 个已完成</span>
                        )}
                        {run.durationMs ? <span>{formatDuration(run.durationMs)}</span> : null}
                      </div>
                    </button>
                  );
                })
              ) : (
                <div className="rounded-xl border border-dashed border-stone-200 px-3 py-8 text-center text-xs text-stone-400">
                  还没有性能运行记录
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
            setConfirmLoad(false);
            setPreviewNote('');
            setError('');
            showToast('已载入历史场景', 'success');
          }}
        />
      </div>
    </div>
  );
}
