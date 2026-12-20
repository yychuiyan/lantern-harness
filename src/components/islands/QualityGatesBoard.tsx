import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { hydrateAppConfig } from '../../lib/app-config';
import { isPluginEnabled, onPluginEnabledChanged, pluginDisabledMessage } from '../../lib/plugins';
import {
  QUALITY_GATES_SAMPLE_TEXT,
  createQualityPlan,
  evaluateQualityPlan,
  fetchQualityGatesHealth,
  fetchQualityTrend,
  getQualityPlan,
  listQualityPlans,
  parseQualityPlanText,
  previewQualityPlan,
  qualityPlanEditorText,
  signOffQualityPlan,
  updateManualQualityItem,
  updateQualityPlan,
  type QualityEvaluationItem,
  type QualityGateResult,
  type QualityPlan,
  type QualityPlanSummary,
  type QualityTrend,
} from '../../lib/quality-gates';
import { readViewJson, readViewText, writeViewJson, writeViewText } from '../../lib/view-prefs';
import OverflowHint from './OverflowHint';
import { showToast } from './Toast';

const BASE = import.meta.env.BASE_URL.endsWith('/')
  ? import.meta.env.BASE_URL
  : `${import.meta.env.BASE_URL}/`;
const PLAN_PREF = 'quality-gates.plan';
const SELECTED_PLAN_PREF = 'quality-gates.selectedPlan';
const planDraftPref = (planId: string) => `quality-gates.editorDraft.${planId}`;

interface QualityEditorDraft {
  manualNotes: Record<string, string>;
  signComment: string;
}

const CARD = 'rounded-2xl border border-stone-200 bg-white shadow-sm';
const INPUT =
  'w-full rounded-xl border border-stone-200 bg-white text-stone-800 outline-none transition focus:border-[#4176e6] focus:ring-2 focus:ring-[#4176e6]/15';

const STATUS_META: Record<string, { label: string; className: string }> = {
  passed: { label: '通过', className: 'border-emerald-200 bg-emerald-50 text-emerald-700' },
  failed: { label: '失败', className: 'border-red-200 bg-red-50 text-red-700' },
  blocked: { label: '阻塞', className: 'border-amber-200 bg-amber-50 text-amber-800' },
  pending: { label: '待确认', className: 'border-sky-200 bg-sky-50 text-sky-700' },
  skipped: { label: '跳过', className: 'border-stone-200 bg-stone-100 text-stone-600' },
  missing: { label: '缺失', className: 'border-rose-200 bg-rose-50 text-rose-700' },
};

const SOURCE_META: Record<string, { label: string; className: string }> = {
  api_run: { label: '接口运行', className: 'border-sky-200 bg-sky-50 text-sky-700' },
  perf_run: { label: '性能运行', className: 'border-violet-200 bg-violet-50 text-violet-700' },
  case_execution_plan: {
    label: '用例计划',
    className: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  },
  automation_batch: {
    label: '自动化批次',
    className: 'border-amber-200 bg-amber-50 text-amber-800',
  },
  case_execution_run: {
    label: '单条执行',
    className: 'border-cyan-200 bg-cyan-50 text-cyan-700',
  },
  platform_run: { label: '原生平台运行', className: 'border-sky-200 bg-sky-50 text-sky-700' },
  platform_batch: {
    label: '原生平台批次',
    className: 'border-violet-200 bg-violet-50 text-violet-700',
  },
  manual_check: { label: '手工核对', className: 'border-stone-200 bg-stone-100 text-stone-600' },
};

const RECOMMENDATION_META: Record<string, { label: string; className: string }> = {
  go: { label: '可发布', className: 'border-emerald-200 bg-emerald-50 text-emerald-700' },
  no_go: { label: '不发布', className: 'border-red-200 bg-red-50 text-red-700' },
  hold: { label: '待确认', className: 'border-amber-200 bg-amber-50 text-amber-800' },
};

const GATE_LABEL: Record<string, string> = {
  required_items: '至少一个必选项',
  pass_rate: '必选项通过率',
  failed_items: '失败数量上限',
  blocked_items: '阻塞 / 缺失上限',
  pending_items: '待确认数量上限',
  skipped_items: '跳过数量上限',
};

function initialPlanText(): string {
  const saved = readViewJson<Record<string, unknown> | null>(PLAN_PREF, null);
  return saved && typeof saved === 'object' && !Array.isArray(saved)
    ? JSON.stringify(saved, null, 2)
    : QUALITY_GATES_SAMPLE_TEXT;
}

function readPlanEditorDraft(planId: string): QualityEditorDraft | null {
  const raw = readViewJson<Record<string, unknown> | null>(planDraftPref(planId), null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const manualNotes: Record<string, string> = {};
  const notes =
    raw.manualNotes && typeof raw.manualNotes === 'object' && !Array.isArray(raw.manualNotes)
      ? (raw.manualNotes as Record<string, unknown>)
      : {};
  for (const [id, value] of Object.entries(notes)) {
    if (typeof value === 'string') manualNotes[id] = value.slice(0, 2000);
  }
  return {
    manualNotes,
    signComment: typeof raw.signComment === 'string' ? raw.signComment.slice(0, 2000) : '',
  };
}

function statusMeta(status: string) {
  return (
    STATUS_META[status] || {
      label: status || '未知',
      className: 'border-stone-200 bg-stone-100 text-stone-600',
    }
  );
}

function recommendationMeta(value: string) {
  return (
    RECOMMENDATION_META[value] || {
      label: value || '未知',
      className: 'border-stone-200 bg-stone-100 text-stone-600',
    }
  );
}

function Badge({ label, className }: { label: string; className: string }) {
  return (
    <span
      className={`inline-flex min-h-6 items-center rounded-full border px-2.5 text-[11px] font-semibold ${className}`}
    >
      {label}
    </span>
  );
}

function StatusBadge({ status }: { status: string }) {
  const meta = statusMeta(status);
  return <Badge label={meta.label} className={meta.className} />;
}

function RecommendationBadge({ value }: { value: string }) {
  const meta = recommendationMeta(value);
  return <Badge label={meta.label} className={meta.className} />;
}

function SourceBadge({ source }: { source: string }) {
  const meta = SOURCE_META[source] || {
    label: source || '未知结果源',
    className: 'border-stone-200 bg-stone-100 text-stone-600',
  };
  return <Badge label={meta.label} className={meta.className} />;
}

function formatTime(value?: string): string {
  if (!value) return '—';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatRate(value?: number): string {
  const number = Number(value);
  return Number.isFinite(number) ? `${(number * 100).toFixed(1)}%` : '—';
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

function GateList({ gates }: { gates: QualityGateResult[] }) {
  return (
    <div className="mt-4">
      <h3 className="text-sm font-semibold text-stone-800">确定性门禁</h3>
      <div className="mt-2 grid gap-2">
        {gates.map((item) => (
          <div
            key={item.id}
            className={`flex flex-wrap items-start gap-3 rounded-xl border px-3 py-2.5 ${
              item.passed ? 'border-emerald-100 bg-emerald-50/60' : 'border-red-100 bg-red-50/60'
            }`}
          >
            <span
              aria-hidden="true"
              className={`mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white ${
                item.passed ? 'bg-emerald-600' : 'bg-red-600'
              }`}
            >
              {item.passed ? '✓' : '×'}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold text-stone-800">
                {GATE_LABEL[item.id] || item.id}
              </div>
              <div className="mt-0.5 text-[11px] text-stone-500">
                {item.type === 'minimum_pass_rate'
                  ? `${formatRate(item.actual)} / 要求 ${formatRate(item.expected)}`
                  : `实际 ${item.actual} / 允许 ${item.expected}`}
              </div>
              {item.message ? (
                <div className="mt-1 text-[11px] leading-5 text-stone-600">{item.message}</div>
              ) : null}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ItemCard({
  item,
  note,
  busy,
  onNote,
  onManual,
}: {
  item: QualityEvaluationItem;
  note: string;
  busy: boolean;
  onNote: (value: string) => void;
  onManual: (state: 'pending' | 'passed' | 'failed' | 'blocked') => void;
}) {
  return (
    <article className="rounded-xl border border-stone-200 bg-stone-50/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <SourceBadge source={item.source} />
            <OverflowHint
              text={item.title}
              className="min-w-0 flex-1 truncate text-sm font-semibold text-stone-800"
            />
          </div>
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-stone-500">
            <span>{item.required ? '必选项' : '可选项'}</span>
            <span>来源状态 {item.sourceStatus || '—'}</span>
            <span>观察 {formatTime(item.observedAt)}</span>
            {item.evidenceCount ? <span>证据 {item.evidenceCount}</span> : null}
          </div>
        </div>
        <StatusBadge status={item.state} />
      </div>
      {item.source !== 'manual_check' ? (
        <div className="mt-2 truncate font-mono text-[10px] text-stone-400" title={item.refId}>
          {item.refId}
        </div>
      ) : null}
      <div className="mt-2 text-xs leading-5 text-stone-600">
        {item.evidenceSummary || '暂无证据摘要'}
      </div>
      {item.reason ? (
        <div
          className={`mt-2 rounded-lg border px-2.5 py-2 text-[11px] leading-5 ${
            item.state === 'failed' || item.state === 'blocked' || item.state === 'missing'
              ? 'border-red-200 bg-red-50 text-red-700'
              : 'border-amber-200 bg-amber-50 text-amber-800'
          }`}
        >
          {item.reason}
        </div>
      ) : null}
      {item.source === 'manual_check' ? (
        <div className="mt-3 rounded-xl border border-stone-200 bg-white p-3">
          <label className="text-[11px] font-medium text-stone-600">
            核对说明
            <textarea
              value={note}
              onChange={(event) => onNote(event.target.value)}
              maxLength={2000}
              className={`${INPUT} mt-1.5 min-h-20 resize-y p-2.5 text-xs leading-5`}
              placeholder="记录核对内容；失败或阻塞时必须填写原因"
            />
          </label>
          <div className="mt-2 flex flex-wrap gap-2">
            {(
              [
                ['passed', '标记通过'],
                ['failed', '标记失败'],
                ['blocked', '标记阻塞'],
                ['pending', '重置待确认'],
              ] as const
            ).map(([state, label]) => (
              <button
                key={state}
                type="button"
                disabled={busy}
                onClick={() => onManual(state)}
                className={`h-8 rounded-lg border px-3 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30 disabled:cursor-not-allowed disabled:opacity-50 ${
                  state === 'passed'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                    : state === 'failed'
                      ? 'border-red-200 bg-red-50 text-red-700 hover:bg-red-100'
                      : state === 'blocked'
                        ? 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
                        : 'border-stone-200 bg-stone-50 text-stone-600 hover:bg-stone-100'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </article>
  );
}

function PlanDetail({
  plan,
  busy,
  notes,
  signComment,
  signConfirmed,
  onNote,
  onManual,
  onEvaluate,
  onSignComment,
  onSignConfirmed,
  onSign,
}: {
  plan: QualityPlan | null;
  busy: boolean;
  notes: Record<string, string>;
  signComment: string;
  signConfirmed: boolean;
  onNote: (itemId: string, value: string) => void;
  onManual: (
    item: QualityEvaluationItem,
    state: 'pending' | 'passed' | 'failed' | 'blocked',
  ) => void;
  onEvaluate: () => void;
  onSignComment: (value: string) => void;
  onSignConfirmed: (value: boolean) => void;
  onSign: (decision: 'approved' | 'rejected') => void;
}) {
  if (!plan) {
    return (
      <section
        className={`${CARD} flex min-h-[520px] flex-col items-center justify-center p-8 text-center`}
      >
        <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[#edf3fe] text-lg font-bold text-[#3565c7]">
          ✓
        </div>
        <h2 className="mt-3 text-base font-semibold text-stone-800">等待质量门禁计划</h2>
        <p className="mt-1 max-w-md text-sm leading-6 text-stone-500">
          在左侧编辑计划并创建，或选择一个历史计划。门禁只消费真实运行结果和你的手工核对，不会用模型解释替代通过依据。
        </p>
      </section>
    );
  }
  const evaluation = plan.evaluation;
  const active = evaluation.signoff;
  return (
    <section className={`${CARD} min-w-0 p-4`}>
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 flex-1 text-base font-semibold text-stone-800">
              <OverflowHint text={plan.name} className="block max-w-full truncate" />
            </h2>
            <StatusBadge status={evaluation.status} />
            <RecommendationBadge value={evaluation.recommendation} />
          </div>
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-stone-500">
            <span>revision {plan.revision}</span>
            <span>评估 {formatTime(evaluation.evaluatedAt)}</span>
            {plan.target.project ? <span>项目 {plan.target.project}</span> : null}
            {plan.target.build ? <span>构建 {plan.target.build}</span> : null}
          </div>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={onEvaluate}
          className="h-8 rounded-lg border border-stone-200 bg-white px-3 text-xs font-medium text-stone-700 transition hover:bg-stone-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30 disabled:opacity-50"
        >
          {busy ? '处理中…' : '重新评估并归档'}
        </button>
      </div>

      <div className="mt-3 inline-flex items-center gap-2 rounded-full border border-[#c8d8fb] bg-[#edf3fe] px-3 py-1.5 text-[11px] font-medium text-[#2d57aa]">
        <span className="h-1.5 w-1.5 rounded-full bg-[#3565c7]" />
        适用于个人使用 · 单人签核 · 无团队角色和多人审批
      </div>

      {active.state === 'stale' ? (
        <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-800">
          原发布签核绑定的是旧评估摘要。计划、源记录或手工核对已变化，必须重新评估并签核。
        </div>
      ) : active.state === 'approved' || active.state === 'rejected' ? (
        <div
          className={`mt-3 rounded-xl border px-3 py-2 text-xs leading-5 ${
            active.state === 'approved'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-red-200 bg-red-50 text-red-700'
          }`}
        >
          发布签核：{active.state === 'approved' ? '通过' : '不通过'} ·{' '}
          {formatTime(active.signedAt)}
          {active.comment ? ` · ${active.comment}` : ''}
        </div>
      ) : null}

      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 2xl:grid-cols-6">
        <MetricTile label="必选项通过率" value={formatRate(evaluation.passRate)} />
        <MetricTile label="必选项" value={String(evaluation.counts.required || 0)} />
        <MetricTile label="通过" value={String(evaluation.counts.passed || 0)} />
        <MetricTile label="失败" value={String(evaluation.counts.failed || 0)} />
        <MetricTile
          label="阻塞 / 缺失"
          value={String((evaluation.counts.blocked || 0) + (evaluation.counts.missing || 0))}
        />
        <MetricTile label="待确认" value={String(evaluation.counts.pending || 0)} />
      </div>

      <GateList gates={evaluation.gates} />

      <div className="mt-4">
        <h3 className="text-sm font-semibold text-stone-800">结果源与手工核对</h3>
        <div className="mt-2 space-y-2.5">
          {evaluation.items.map((item) => (
            <ItemCard
              key={item.id}
              item={item}
              note={notes[item.id] || ''}
              busy={busy}
              onNote={(value) => onNote(item.id, value)}
              onManual={(state) => onManual(item, state)}
            />
          ))}
        </div>
      </div>

      <div className="mt-4 rounded-2xl border border-stone-200 bg-stone-50/70 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-stone-800">发布签核</h3>
            <p className="mt-0.5 text-[11px] leading-5 text-stone-500">
              签核绑定当前 revision
              与评估摘要。只有确定性门禁全部通过才能签署“通过”；源记录变化后自动失效。
            </p>
          </div>
          <span className="font-mono text-[10px] text-stone-400">
            {evaluation.digest.slice(0, 16)}…
          </span>
        </div>
        <label className="mt-3 block text-[11px] font-medium text-stone-600">
          结论说明
          <textarea
            value={signComment}
            onChange={(event) => onSignComment(event.target.value)}
            maxLength={2000}
            className={`${INPUT} mt-1.5 min-h-20 resize-y p-2.5 text-xs leading-5`}
            placeholder="例如：接口、性能与自动化结果已核对，确认可以发布"
          />
        </label>
        <label className="mt-2 flex cursor-pointer items-start gap-2 text-xs font-medium text-stone-700">
          <input
            type="checkbox"
            checked={signConfirmed}
            onChange={(event) => onSignConfirmed(event.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-stone-300 text-[#3565c7] focus:ring-2 focus:ring-[#4176e6]/30"
          />
          <span>我确认已核对当前门禁评估与证据，并提交本机单人发布判断</span>
        </label>
        {evaluation.status !== 'passed' ? (
          <div className="mt-2 text-[11px] leading-5 text-amber-700">
            当前门禁状态为 {statusMeta(evaluation.status).label}，只能签署“不发布”，不能签署“通过”。
          </div>
        ) : null}
        <div className="mt-3 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            disabled={busy || !signConfirmed}
            onClick={() => onSign('rejected')}
            className="h-9 rounded-lg border border-red-200 bg-white px-3.5 text-sm font-medium text-red-700 transition hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-300 disabled:cursor-not-allowed disabled:opacity-50"
          >
            签署不发布
          </button>
          <button
            type="button"
            disabled={busy || !signConfirmed || evaluation.status !== 'passed'}
            onClick={() => onSign('approved')}
            className="h-9 rounded-lg bg-[#3565c7] px-4 text-sm font-medium text-white transition hover:bg-[#2d57aa] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/40 disabled:cursor-not-allowed disabled:opacity-50"
          >
            签署通过
          </button>
        </div>
      </div>

      {plan.archivedEvaluations.length ? (
        <div className="mt-4">
          <h3 className="text-sm font-semibold text-stone-800">归档评估</h3>
          <div className="mt-2 space-y-1.5">
            {[...plan.archivedEvaluations]
              .reverse()
              .slice(0, 10)
              .map((item) => (
                <div
                  key={`${item.id}-${item.evaluatedAt}`}
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-stone-200 bg-white px-3 py-2 text-[11px] text-stone-500"
                >
                  <StatusBadge status={item.status} />
                  <RecommendationBadge value={item.recommendation} />
                  <span>{formatTime(item.evaluatedAt)}</span>
                  <span>revision {item.planRevision}</span>
                  <span>通过率 {formatRate(item.passRate)}</span>
                </div>
              ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function TrendPanel({ trend }: { trend: QualityTrend | null }) {
  if (!trend) return null;
  return (
    <section className={`${CARD} min-w-0 p-4`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-stone-800">质量趋势</h2>
          <p className="mt-0.5 text-[11px] text-stone-500">
            只统计显式“评估并归档”或签核时保存的快照，不在读取计划时暗中写入历史。
          </p>
        </div>
        <span className="text-[11px] text-stone-400">{trend.total} 次评估</span>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
        <MetricTile label="归档评估" value={String(trend.total)} />
        <MetricTile label="门禁通过率" value={formatRate(trend.passedRate)} />
        <MetricTile label="平均必选通过率" value={formatRate(trend.averageRequiredPassRate)} />
        <MetricTile label="可发布" value={String(trend.byRecommendation.go || 0)} />
        <MetricTile label="不发布" value={String(trend.byRecommendation.no_go || 0)} />
        <MetricTile label="待确认" value={String(trend.byRecommendation.hold || 0)} />
      </div>
      {trend.points.length ? (
        <div className="mt-3 space-y-2">
          {[...trend.points]
            .reverse()
            .slice(0, 12)
            .map((point) => (
              <div
                key={`${point.id}-${point.evaluatedAt}`}
                className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-2 rounded-xl border border-stone-200 bg-stone-50/60 px-3 py-2.5"
              >
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <OverflowHint
                      text={point.name}
                      className="min-w-0 flex-1 truncate text-xs font-semibold text-stone-800"
                    />
                    <StatusBadge status={point.status} />
                    <RecommendationBadge value={point.recommendation} />
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-stone-500">
                    <span>{formatTime(point.evaluatedAt)}</span>
                    {point.project ? <span>{point.project}</span> : null}
                    {point.build ? <span>{point.build}</span> : null}
                    <span>通过率 {formatRate(point.passRate)}</span>
                  </div>
                </div>
                <div className="self-center font-mono text-[10px] text-stone-400">
                  {point.failed}F · {point.blocked}B · {point.pending}P
                </div>
              </div>
            ))}
        </div>
      ) : (
        <div className="mt-3 rounded-xl border border-dashed border-stone-200 px-3 py-8 text-center text-xs text-stone-400">
          还没有归档评估。评估并归档一次后，这里会形成质量趋势。
        </div>
      )}
    </section>
  );
}

export default function QualityGatesBoard() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [planText, setPlanText] = useState(initialPlanText);
  const [plans, setPlans] = useState<QualityPlanSummary[]>([]);
  const [selectedPlan, setSelectedPlan] = useState<QualityPlan | null>(null);
  const [trend, setTrend] = useState<QualityTrend | null>(null);
  const [busy, setBusy] = useState('');
  const [historyLoading, setHistoryLoading] = useState(true);
  const [previewNote, setPreviewNote] = useState('');
  const [error, setError] = useState('');
  const [manualNotes, setManualNotes] = useState<Record<string, string>>({});
  const [signComment, setSignComment] = useState('');
  const [signConfirmed, setSignConfirmed] = useState(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoSelectedRef = useRef(false);
  const rememberedPlanIdRef = useRef(readViewText(SELECTED_PLAN_PREF));
  const restoredPlanDraftRef = useRef(false);
  const savedPlanDraft = readViewJson<unknown>(PLAN_PREF, null);
  if (savedPlanDraft && typeof savedPlanDraft === 'object' && !Array.isArray(savedPlanDraft)) {
    restoredPlanDraftRef.current = true;
  }

  const refreshAll = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const [nextPlans, nextTrend] = await Promise.all([
        listQualityPlans({ limit: 80 }),
        fetchQualityTrend({ limit: 100 }),
      ]);
      setPlans(nextPlans);
      setTrend(nextTrend.trend);
      setSelectedPlan((current) => {
        if (!current) return current;
        const exists = nextPlans.some((item) => item.id === current.id);
        return exists ? current : nextPlans[0] ? null : current;
      });
    } catch {
      setPlans([]);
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
        if (on) void refreshAll();
      };
      sync(isPluginEnabled('qualityGates'));
    });
    return () => {
      mounted = false;
    };
  }, [refreshAll]);

  useEffect(() => {
    return onPluginEnabledChanged((next) => {
      const on = Boolean(next.qualityGates);
      setEnabled(on);
      if (on) void refreshAll();
    });
  }, [refreshAll]);

  useEffect(() => {
    if (!enabled) return;
    void fetchQualityGatesHealth()
      .then((health) => setEnabled(health.enabled))
      .catch(() => setEnabled(false));
  }, [enabled]);

  useEffect(() => {
    if (!enabled || autoSelectedRef.current || !plans.length) return;
    autoSelectedRef.current = true;
    if (selectedPlan) return;
    const target = plans.find((plan) => plan.id === rememberedPlanIdRef.current) || plans[0];
    let cancelled = false;
    void getQualityPlan(target.id).then((plan) => {
      if (cancelled) return;
      applyPlan(plan, { preservePlanText: restoredPlanDraftRef.current });
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, plans, selectedPlan]);

  useEffect(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      try {
        writeViewJson(PLAN_PREF, parseQualityPlanText(planText));
      } catch {
        // JSON 尚在编辑时，不用半成品覆盖已保存计划草稿。
      }
    }, 250);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [planText]);

  const selectedPlanId = selectedPlan?.id;

  useEffect(() => {
    if (!selectedPlanId) return;
    rememberedPlanIdRef.current = selectedPlanId;
    writeViewText(SELECTED_PLAN_PREF, selectedPlanId);
  }, [selectedPlanId]);

  useEffect(() => {
    if (!selectedPlanId) return;
    if (draftTimer.current) clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(() => {
      writeViewJson(planDraftPref(selectedPlanId), {
        manualNotes,
        signComment,
      } satisfies QualityEditorDraft);
    }, 250);
    return () => {
      if (draftTimer.current) clearTimeout(draftTimer.current);
    };
  }, [manualNotes, selectedPlanId, signComment]);

  const editorSummary = useMemo(() => {
    try {
      const value = parseQualityPlanText(planText);
      const items = Array.isArray(value.items) ? value.items : [];
      const required = items.filter(
        (item) =>
          item && typeof item === 'object' && (item as { required?: unknown }).required !== false,
      ).length;
      const policy =
        value.policy && typeof value.policy === 'object'
          ? (value.policy as Record<string, unknown>)
          : {};
      return {
        items: items.length,
        required,
        minimumPassRate: Number(policy.minimumPassRate ?? 1),
      };
    } catch {
      return { items: 0, required: 0, minimumPassRate: 1 };
    }
  }, [planText]);

  function applyPlan(next: QualityPlan, options: { preservePlanText?: boolean } = {}) {
    setSelectedPlan(next);
    if (!options.preservePlanText) setPlanText(qualityPlanEditorText(next));
    const savedNotes = Object.fromEntries(
      next.items
        .filter((item) => item.source === 'manual_check')
        .map((item) => [item.id, item.note || '']),
    );
    const draft = readPlanEditorDraft(next.id);
    const restoredNotes = draft
      ? Object.fromEntries(
          Object.entries(savedNotes).map(([id, note]) => [id, draft.manualNotes[id] ?? note]),
        )
      : savedNotes;
    setManualNotes(restoredNotes);
    setSignComment(draft?.signComment ?? next.signoff?.comment ?? '');
    setSignConfirmed(false);
    setPreviewNote('');
    setError('');
  }

  async function selectPlan(planId: string) {
    if (busy) return;
    setBusy('load');
    setError('');
    try {
      const plan = await getQualityPlan(planId);
      applyPlan(plan);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function handlePreview() {
    if (busy) return;
    setBusy('preview');
    setError('');
    setPreviewNote('');
    try {
      const normalized = await previewQualityPlan(parseQualityPlanText(planText));
      const items = Array.isArray(normalized.items) ? normalized.items.length : 0;
      const policy = normalized.policy as Record<string, unknown>;
      setPreviewNote(
        `计划校验通过：${items} 个质量项，最低通过率 ${formatRate(Number(policy.minimumPassRate))}，单人使用模式`,
      );
      showToast('质量门禁计划校验通过', 'success');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function handleCreate() {
    if (busy) return;
    setBusy('create');
    setError('');
    try {
      const input = parseQualityPlanText(planText);
      const idempotencyKey =
        typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `quality-ui-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const result = await createQualityPlan(input, idempotencyKey);
      applyPlan(result.plan);
      await refreshAll();
      showToast(result.duplicate ? '已返回幂等计划' : '质量门禁计划已创建', 'success');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function handleUpdate() {
    if (busy || !selectedPlan) return;
    setBusy('update');
    setError('');
    try {
      const next = await updateQualityPlan(
        selectedPlan.id,
        parseQualityPlanText(planText),
        selectedPlan.revision,
      );
      applyPlan(next);
      await refreshAll();
      showToast('质量门禁计划已更新，旧签核将按新摘要校验', 'success');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function handleManual(
    item: QualityEvaluationItem,
    state: 'pending' | 'passed' | 'failed' | 'blocked',
  ) {
    if (busy || !selectedPlan) return;
    const note = manualNotes[item.id] || '';
    if (['failed', 'blocked'].includes(state) && !note.trim()) {
      const message = '标记失败或阻塞前，请先填写核对说明';
      setError(message);
      showToast(message, 'error');
      return;
    }
    setBusy('manual');
    setError('');
    try {
      const next = await updateManualQualityItem(selectedPlan.id, {
        itemId: item.id,
        expectedRevision: selectedPlan.revision,
        manualState: state,
        note,
      });
      applyPlan(next);
      await refreshAll();
      showToast(`手工核对项已更新为「${statusMeta(state).label}」`, 'success');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function handleEvaluate() {
    if (busy || !selectedPlan) return;
    setBusy('evaluate');
    setError('');
    try {
      const next = await evaluateQualityPlan(selectedPlan.id);
      applyPlan(next);
      await refreshAll();
      showToast('评估已归档到质量趋势', 'success');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function handleSign(decision: 'approved' | 'rejected') {
    if (busy || !selectedPlan) return;
    if (!signConfirmed) {
      const message = '请先勾选确认发布判断';
      setError(message);
      showToast(message, 'error');
      return;
    }
    setBusy('signoff');
    setError('');
    try {
      const next = await signOffQualityPlan(selectedPlan.id, {
        expectedRevision: selectedPlan.revision,
        expectedEvaluationDigest: selectedPlan.evaluation.digest,
        decision,
        comment: signComment,
        confirmRelease: signConfirmed,
      });
      applyPlan(next);
      await refreshAll();
      showToast(decision === 'approved' ? '已签署通过结论' : '已签署不发布结论', 'success');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  function loadSample() {
    setPlanText(QUALITY_GATES_SAMPLE_TEXT);
    setSelectedPlan(null);
    setManualNotes({});
    setSignComment('');
    setSignConfirmed(false);
    setPreviewNote('');
    setError('');
  }

  if (enabled === null) {
    return <div className="p-6 text-sm text-stone-500">正在连接质量门禁服务…</div>;
  }
  if (!enabled) {
    return (
      <div className="mx-auto max-w-2xl py-12">
        <section className={`${CARD} p-7 text-center`}>
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-[#edf3fe] text-lg font-bold text-[#3565c7]">
            ✓
          </div>
          <h1 className="mt-4 text-xl font-semibold text-stone-800">质量门禁</h1>
          <p className="mx-auto mt-2 max-w-lg text-sm leading-6 text-stone-500">
            {pluginDisabledMessage('qualityGates')}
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
          <h1 className="text-2xl font-semibold tracking-tight text-stone-900">质量门禁</h1>
          <p className="mt-1 max-w-3xl text-sm leading-6 text-stone-500">
            把接口、性能、用例计划、自动化批次和单条执行结果汇总成发布前检查；规则确定性计算，单人签核绑定当前评估摘要。
          </p>
        </div>
        <div className="inline-flex items-center gap-2 rounded-full border border-[#c8d8fb] bg-[#edf3fe] px-3 py-1.5 text-xs font-medium text-[#2d57aa]">
          <span className="h-2 w-2 rounded-full bg-[#3565c7]" />
          个人使用 · 非团队协作
        </div>
      </header>

      <div className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-[minmax(370px,0.82fr)_minmax(0,1.18fr)]">
        <div className="min-w-0 space-y-4">
          <section className={`${CARD} min-w-0 p-4`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <label htmlFor="quality-plan-json" className="text-sm font-semibold text-stone-800">
                  质量门禁计划 JSON
                </label>
                <div className="mt-0.5 text-[11px] text-stone-500">
                  {editorSummary.items} 个质量项 · {editorSummary.required} 个必选 · 最低通过率{' '}
                  {formatRate(editorSummary.minimumPassRate)}
                </div>
              </div>
              <button
                type="button"
                onClick={loadSample}
                className="h-8 rounded-lg border border-stone-200 bg-white px-3 text-xs font-medium text-stone-600 transition hover:bg-stone-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30"
              >
                新建示例
              </button>
            </div>
            <textarea
              id="quality-plan-json"
              value={planText}
              onChange={(event) => {
                setPlanText(event.target.value);
                setPreviewNote('');
                setError('');
              }}
              spellCheck={false}
              className={`${INPUT} mt-3 min-h-[430px] resize-y p-3 font-mono text-[12px] leading-5`}
              aria-describedby="quality-plan-help"
            />
            <div
              id="quality-plan-help"
              className="mt-3 grid gap-2 text-[11px] leading-5 text-stone-500"
            >
              <p>
                <strong className="font-medium text-stone-700">真实结果源：</strong>
                <code>api_run</code> / <code>perf_run</code> / <code>case_execution_plan</code> /{' '}
                <code>automation_batch</code> / <code>case_execution_run</code> /{' '}
                <code>platform_run</code> / <code>platform_batch</code> 使用本机真实记录 ID；
                <code>manual_check</code> 用于发布说明、风险确认等手工核对。
              </p>
              <p>
                <strong className="font-medium text-stone-700">确定性口径：</strong>
                必选项通过率达到阈值，同时失败、阻塞 /
                缺失、待确认和跳过数量都不超过策略上限。模型自评但尚未确认的单条结果只算待确认。
              </p>
              <p>
                <strong className="font-medium text-stone-700">发布签核：</strong>
                签核绑定计划 revision
                和评估摘要；源记录、计划或手工核对变化后旧签核自动失效，需要重新评估。不会创建团队成员、角色或多人审批。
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
                className="h-9 rounded-lg border border-stone-200 bg-white px-3.5 text-sm font-medium text-stone-700 transition hover:bg-stone-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30 disabled:opacity-50"
              >
                {busy === 'preview' ? '校验中…' : '校验计划'}
              </button>
              {selectedPlan ? (
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => void handleUpdate()}
                  className="h-9 rounded-lg border border-[#91afea] bg-[#edf3fe] px-3.5 text-sm font-medium text-[#2d57aa] transition hover:bg-[#dfeafe] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30 disabled:opacity-50"
                >
                  {busy === 'update' ? '更新中…' : '更新当前计划'}
                </button>
              ) : null}
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={() => void handleCreate()}
                className="h-9 rounded-lg bg-[#3565c7] px-4 text-sm font-medium text-white transition hover:bg-[#2d57aa] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/40 disabled:opacity-50"
              >
                {busy === 'create' ? '保存中…' : '保存为新计划'}
              </button>
            </div>
          </section>

          <section className={`${CARD} min-w-0 p-4`}>
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-stone-800">质量门禁计划</h2>
              <button
                type="button"
                onClick={() => void refreshAll()}
                className="text-xs font-medium text-[#3565c7] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30"
              >
                刷新
              </button>
            </div>
            <div className="mt-3 max-h-[360px] space-y-2 overflow-auto pr-1">
              {historyLoading && !plans.length ? (
                <div className="py-8 text-center text-xs text-stone-400">正在读取计划…</div>
              ) : plans.length ? (
                plans.map((plan) => {
                  const selected = selectedPlan?.id === plan.id;
                  return (
                    <button
                      key={plan.id}
                      type="button"
                      onClick={() => void selectPlan(plan.id)}
                      aria-pressed={selected}
                      className={`w-full rounded-xl border px-3 py-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4176e6]/30 ${
                        selected
                          ? 'border-[#7da2ef] bg-[#edf3fe]'
                          : 'border-stone-200 bg-white hover:border-stone-300 hover:bg-stone-50'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <OverflowHint
                          text={plan.name}
                          className="min-w-0 flex-1 truncate text-sm font-medium text-stone-800"
                        />
                        <StatusBadge status={plan.evaluation.status} />
                        <RecommendationBadge value={plan.evaluation.recommendation} />
                      </div>
                      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-stone-500">
                        <span>{formatTime(plan.updatedAt)}</span>
                        <span>revision {plan.revision}</span>
                        <span>通过率 {formatRate(plan.evaluation.passRate)}</span>
                        {plan.target.project ? <span>{plan.target.project}</span> : null}
                      </div>
                    </button>
                  );
                })
              ) : (
                <div className="rounded-xl border border-dashed border-stone-200 px-3 py-8 text-center text-xs text-stone-400">
                  还没有质量门禁计划
                </div>
              )}
            </div>
          </section>
        </div>

        <PlanDetail
          plan={selectedPlan}
          busy={Boolean(busy)}
          notes={manualNotes}
          signComment={signComment}
          signConfirmed={signConfirmed}
          onNote={(itemId, value) => setManualNotes((current) => ({ ...current, [itemId]: value }))}
          onManual={(item, state) => void handleManual(item, state)}
          onEvaluate={() => void handleEvaluate()}
          onSignComment={setSignComment}
          onSignConfirmed={setSignConfirmed}
          onSign={(decision) => void handleSign(decision)}
        />
      </div>

      <TrendPanel trend={trend} />
    </div>
  );
}
