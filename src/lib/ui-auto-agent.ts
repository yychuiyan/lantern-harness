/**
 * AI 生成 UI 自动化脚本：前端接口 + 给模型用的工具定义。
 *
 * 探索在服务端子进程里做（见 lh-plugins/uiauto-explorer），前端只负责：
 * - 把工具调用转成 HTTP 请求
 * - 把活动轨迹与代码预览呈现给用户
 * - 生成后自动试跑、失败时让模型只改步骤 IR
 */
import type { ToolDef } from './llm';
import { frameworkKindLabel, UI_AUTO_API, type UiAutoProject } from './ui-auto';
import {
  getActionDefinition,
  runtimeActionSchema,
} from '../../lh-plugins/uiauto-explorer/actions.mjs';

export const UI_AUTO_AGENT_API = `${UI_AUTO_API}/agent`;

export type UiTestTarget = 'ts' | 'python';

export type UiLocatorKind = 'testid' | 'role' | 'label' | 'placeholder' | 'text' | 'attr' | 'css';

export interface UiTestLocator {
  kind: UiLocatorKind;
  role?: string;
  name?: string;
  value?: string;
  attr?: string;
  exact?: boolean;
  /** 同名元素有多个时取第几个（0 = 第一个） */
  nth?: number;
}

export interface UiTestStep {
  action:
    | 'goto'
    | 'click'
    | 'fill'
    | 'select'
    | 'press'
    | 'hover'
    | 'expect'
    | 'expectUrl'
    | 'wait'
    | 'screenshot';
  locator?: UiTestLocator;
  url?: string;
  value?: string;
  key?: string;
  text?: string;
  state?: 'visible' | 'hidden';
  ms?: number;
  note?: string;
  /** 对应左侧计划里的步骤 id，仅用于对齐展示，出码时忽略 */
  planStepId?: string;
  /** 该步骤由哪个角色执行；空表示会话默认角色 */
  actorRoleId?: string;
  /** 流程检查点；同一检查点的步骤共享结果 */
  checkpointId?: string;
  checkpointTitle?: string;
  /** 把当前定位器内容写入 flowData，供后续角色使用 */
  captureAs?: string;
  captureSource?: 'text' | 'value' | 'url';
  /** 从本流程运行期数据读取值，作为 fill / select 的实际值 */
  valueFrom?: string;
  locatorAlternatives?: UiLocatorAlternative[];
  locatorSemantic?: UiLocatorSemantic;
  selfHeal?: { enabled: boolean };
}

function modelVisibleStep(step: UiTestStep): UiTestStep {
  const {
    locatorAlternatives: _alternatives,
    locatorSemantic: _semantic,
    selfHeal: _selfHeal,
    ...visible
  } = step;
  return visible;
}

export interface UiLocatorAlternative {
  locator: UiTestLocator;
  source: string;
  stability: 'strong' | 'medium' | 'order-dependent' | 'fragile';
  score?: number;
}

export interface UiLocatorSemantic {
  tag: string;
  role: string;
  name: string;
  testId: string;
  strong: boolean;
}

/* ------------------------------ 计划 ------------------------------ */

export type UiPlanStatus = 'pending' | 'bound' | 'done' | 'failed';

/**
 * 步骤计划：先写「做什么」，定位器由探索时 probe 回填。
 * 这样用户能改顺序 / 描述，模型也不用凭想象编定位器。
 */
export interface UiPlanStep {
  id: string;
  action: UiTestStep['action'];
  target: string;
  value?: string;
  url?: string;
  note?: string;
  status: UiPlanStatus;
  locator?: UiTestLocator;
  locatorAlternatives?: UiLocatorAlternative[];
  locatorSemantic?: UiLocatorSemantic;
  selfHeal?: { enabled: boolean };
  warning?: string;
  actorRoleId?: string;
  checkpointId?: string;
  checkpointTitle?: string;
  captureAs?: string;
  captureSource?: 'text' | 'value' | 'url';
  valueFrom?: string;
}

/* ------------------------------ 变更 ------------------------------ */

export interface UiChangeHunkLine {
  type: 'equal' | 'add' | 'del';
  text: string;
}

export interface UiChangeHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: UiChangeHunkLine[];
}

export interface UiChangeEntry {
  path: string;
  /** create 新建 / merge 在已有文件里追加 / update 整文件改动 */
  kind: 'create' | 'merge' | 'update';
  at: string;
  added: number;
  removed: number;
  before?: string;
  after?: string;
  hunks?: UiChangeHunk[];
  truncated?: boolean;
  message?: string;
}

export interface UiDraftSummary {
  draftRoot: string;
  draftDir: string;
  artifactDir: string;
  configPath: string;
  exists: boolean;
  hasSteps: boolean;
  tracePath: string;
}

export interface UiGitSummary {
  ok: boolean;
  entries: Array<{ code: string; path: string }>;
  truncated: boolean;
  filtered?: number;
}

export interface UiTestIr {
  title: string;
  target: UiTestTarget;
  baseURL?: string;
  storageState?: string;
  /** 流程角色到 storageState 的映射；存在时生成多 Context 脚本 */
  roleStorageStates?: Record<string, string>;
  /** 分级标签：@smoke / @regression / @edge；空 = 出码时用 @regression */
  tag?: string;
  source?: string;
  /** 功能用例自动化关联的稳定 ID，用于 iteration 文件合并和结果回写 */
  automationCaseId?: string;
  steps: UiTestStep[];
}

export interface UiGenVerify {
  at: string;
  passed: boolean;
  exitCode: number | null;
  durationMs: number;
  log: string;
}

export interface UiVisualObservation {
  version: number;
  id: string;
  capturedAt: string;
  sessionId: string;
  runId: string;
  stepId: string;
  key: string;
  url: string;
  title: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  mediaType: 'image/png';
  viewport: { width: number; height: number } | null;
  imageUrl: string;
}

export interface UiVisualBaseline {
  version: number;
  key: string;
  observationId: string;
  baselineVersion: number;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
  observation: UiVisualObservation | null;
}

export interface UiVisualComparison {
  version: number;
  id: string;
  createdAt: string;
  key: string;
  baselineVersion: number;
  baselineObservationId: string;
  actualObservationId: string;
  status: 'passed' | 'different';
  classification: 'identical' | 'noise' | 'content' | 'layout' | 'mixed';
  summary: string;
  dimensionsChanged: boolean;
  dimensions: {
    baseline: { width: number; height: number };
    actual: { width: number; height: number };
    canvas: { width: number; height: number };
  };
  metrics: {
    totalPixels: number;
    comparedPixels: number;
    ignoredPixels: number;
    outsidePixels: number;
    changedPixels: number;
    minorPixels: number;
    changedRatio: number;
    minorRatio: number;
    regionCount: number;
    noiseRegions: number;
    contentRegions: number;
    layoutRegions: number;
  };
  regions: Array<{
    id: string;
    kind: 'noise' | 'content' | 'layout';
    x: number;
    y: number;
    width: number;
    height: number;
    changedPixels: number;
    minorPixels: number;
    outsidePixels: number;
    changedRatio: number;
    structuralSimilarity: number;
    severity: 'low' | 'medium' | 'high';
  }>;
  images: {
    baseline: UiVisualObservation & { imageUrl: string };
    actual: UiVisualObservation & { imageUrl: string };
    diff: {
      version: number;
      kind: 'visual-diff';
      width: number;
      height: number;
      bytes: number;
      sha256: string;
      mediaType: 'image/png';
      imageUrl: string;
    };
  };
}

export interface UiVisualAnchor {
  version: number;
  contractVersion: number;
  kind: 'visual-anchor';
  id: string;
  createdAt: string;
  sessionId: string;
  runId: string;
  stepId: string;
  key: string;
  url: string;
  title: string;
  viewport: { width: number; height: number };
  region: { x: number; y: number; width: number; height: number };
  frameId: string;
  pageId: string;
  locator: UiTestLocator;
  alternatives: Array<{
    locator: UiTestLocator;
    source: string;
    stability: 'strong' | 'medium' | 'order-dependent' | 'fragile';
    score: number;
  }>;
  semantic: {
    tag: string;
    role: string;
    name: string;
    testId: string;
    strong: boolean;
  };
  identity: {
    tag: string;
    role: string;
    testId: string;
    nameDigest: string;
    strong: boolean;
  };
  image: {
    mediaType: 'image/png';
    width: number;
    height: number;
    bytes: number;
    sha256: string;
  };
  signature: {
    version: number;
    width: number;
    height: number;
    aspectRatio: number;
  };
  imageUrl: string;
}

export interface UiVisualAnchorResolution {
  matched: boolean;
  reason: string;
  message: string;
  scope: 'region' | 'viewport';
  searchRegion: { x: number; y: number; width: number; height: number };
  viewport: { width: number; height: number };
  scannedCandidates: number;
  evaluatedCandidates: number;
  truncated: boolean;
  margin: number;
  visual?: {
    score: number;
    colorScore: number;
    structureScore: number;
    aspectScore: number;
  };
  semantic?: UiVisualAnchor['semantic'];
  nameChanged?: boolean;
  recommended?: UiTestLocator;
  alternatives?: UiVisualAnchor['alternatives'];
  confidence?: 'high' | 'medium' | 'low';
  warning?: string;
  candidates: Array<{
    tag: string;
    role: string;
    name: string;
    testId: string;
    visual: {
      score: number;
      colorScore: number;
      structureScore: number;
      aspectScore: number;
    };
    nameChanged: boolean;
  }>;
  coordinateActionAllowed: false;
}

export type UiVisualObjectKind = 'canvas' | 'chart' | 'map' | 'upload-preview' | 'generic';

export interface UiVisualObject {
  version: number;
  contractVersion: number;
  kindRecord: 'visual-object';
  id: string;
  createdAt: string;
  sessionId: string;
  runId: string;
  stepId: string;
  key: string;
  kind: UiVisualObjectKind;
  kindSource: 'explicit' | 'inferred' | 'fallback';
  kindReason: string;
  tag: string;
  role: string;
  name: string;
  testId: string;
  url: string;
  title: string;
  viewport: { width: number; height: number };
  region: { x: number; y: number; width: number; height: number };
  frameId: string;
  pageId: string;
  image: {
    mediaType: 'image/png';
    width: number;
    height: number;
    bytes: number;
    sha256: string;
  };
  signature: {
    version: number;
    width: number;
    height: number;
    aspectRatio: number;
  };
  analysis: {
    blank: boolean;
    entropy: number;
    uniqueColors: number;
    edgeDensity: number;
    contentCoverage: number;
    meanLuma: number;
    contrast: number;
  };
  imageUrl: string;
}

export interface UiVisualObjectComparison {
  contractVersion: number;
  comparedAt: string;
  threshold: number;
  baseline: UiVisualObject;
  candidate: UiVisualObject;
  status: 'identical' | 'changed' | 'incomparable';
  comparable: boolean;
  reason: string;
  message: string;
  exact: boolean;
  dimensionsChanged: boolean;
  metrics: {
    score: number;
    colorScore: number;
    structureScore: number;
    aspectScore: number;
  } | null;
}

export interface UiAccessibilityRule {
  id: string;
  impact: 'minor' | 'moderate' | 'serious' | 'critical' | null;
  help: string;
  description: string;
  helpUrl: string;
  tags: string[];
  nodeCount: number;
  nodes: Array<{
    html: string;
    target: string[];
    failureSummary: string;
    impact: 'minor' | 'moderate' | 'serious' | 'critical' | null;
  }>;
  truncatedNodes: number;
}

export interface UiAccessibilityAudit {
  version: number;
  contractVersion: number;
  id: string;
  createdAt: string;
  sessionId: string;
  runId: string;
  stepId: string;
  url: string;
  title: string;
  scope: {
    mainDocument: boolean;
    totalFrames: number;
    scannedFrames: number;
    skippedFrames: number;
  };
  status: 'passed' | 'issues';
  failOnImpact: 'minor' | 'moderate' | 'serious' | 'critical';
  tags: string[];
  includeBestPractices: boolean;
  engine: { name: string; version: string };
  summary: {
    violations: number;
    violationNodes: number;
    truncatedViolations: number;
    incomplete: number;
    incompleteNodes: number;
    truncatedIncomplete: number;
    blockingViolations: number;
    blockingFindings: number;
    keyboardIssues: number;
    keyboardSeriousOrCritical: number;
    byImpact: Record<string, { rules: number; nodes: number }>;
    contrast: {
      violations: number;
      violationNodes: number;
      incomplete: number;
      incompleteNodes: number;
    };
  };
  violations: UiAccessibilityRule[];
  incomplete: UiAccessibilityRule[];
  keyboard: {
    enabled: boolean;
    focusableCount: number;
    tabbableCount: number;
    positiveTabindexCount: number;
    truncatedCandidates: boolean;
    scannedTabs: number;
    cycleDetected: boolean;
    possibleTrap: boolean;
    truncatedTabs: boolean;
    focusLostCount: number;
    missingFocusIndicators: number;
    order: Array<{
      index: number;
      key: string;
      tag: string;
      role: string;
      name: string;
      id: string;
      testId: string;
      href: string;
      tabIndex: number;
      focusVisible: boolean | null;
      focusIndicator: boolean;
    }>;
    issues: Array<{
      id: string;
      impact: 'minor' | 'moderate' | 'serious' | 'critical';
      message: string;
      count: number;
      elements: Array<Record<string, string>>;
    }>;
  };
}

export interface UiMatrixTarget {
  id?: string;
  name?: string;
  browser?: 'chromium' | 'firefox' | 'webkit';
  device?: string;
  viewport?: { width: number; height: number };
  locale?: string;
  timezoneId?: string;
  colorScheme?: 'light' | 'dark' | 'no-preference';
  reducedMotion?: 'reduce' | 'no-preference';
  isMobile?: boolean;
  hasTouch?: boolean;
  deviceScaleFactor?: number;
}

export interface UiMatrixTargetResult {
  targetId: string;
  name: string;
  browser: 'chromium' | 'firefox' | 'webkit';
  device: string;
  viewport: { width: number; height: number };
  fingerprint: string;
  status:
    'pending' | 'running' | 'passed' | 'failed' | 'blocked' | 'timed_out' | 'stopped' | 'skipped';
  exitCode: number | null;
  durationMs: number;
  startedAt: string;
  finishedAt: string;
  summary: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    flaky: number;
    durationMs: number;
  };
  diagnostics: Array<{ code: string; message: string }>;
  tests?: Array<{
    key: string;
    title: string;
    file: string;
    status: 'passed' | 'failed' | 'skipped' | 'flaky';
    durationMs: number;
    error: string;
  }>;
  artifacts?: { report?: string; log?: string; config?: string };
  logTail?: string;
}

export interface UiMatrixRun {
  version: number;
  contractVersion: number;
  id: string;
  projectId: string;
  projectName: string;
  framework: string;
  createdAt: string;
  startedAt: string;
  finishedAt: string;
  status: 'running' | 'passed' | 'failed' | 'partial' | 'blocked' | 'stopped' | 'interrupted';
  stopRequested: boolean;
  file: string;
  grep: string;
  timeoutMs: number;
  profileIds: string[];
  targets: Array<
    Required<Pick<UiMatrixTarget, 'id' | 'name' | 'browser' | 'device' | 'viewport'>> & {
      fingerprint: string;
      locale: string;
      timezoneId: string;
      colorScheme: string;
      reducedMotion: string;
      isMobile: boolean;
      hasTouch: boolean;
      deviceScaleFactor: number;
      userAgent: string;
    }
  >;
  results: UiMatrixTargetResult[];
  summary: {
    targets: number;
    passedTargets: number;
    failedTargets: number;
    timedOutTargets: number;
    blockedTargets: number;
    stoppedTargets: number;
    skippedTargets: number;
    tests: number;
    passedTests: number;
    failedTests: number;
    skippedTests: number;
    flakyTests: number;
    durationMs: number;
  } | null;
  analysis: {
    summary: {
      executedTargets: number;
      passedEverywhere: number;
      consistentFailures: number;
      targetSpecificFailures: number;
      incompleteFailures: number;
    };
  } | null;
}

export interface UiMatrixRunSummary extends UiMatrixRun {
  results: UiMatrixTargetResult[];
}

export interface UiMatrixComparison {
  contractVersion: number;
  baseline: {
    id: string;
    status: UiMatrixRun['status'];
    createdAt: string;
    file: string;
    grep: string;
  };
  candidate: {
    id: string;
    status: UiMatrixRun['status'];
    createdAt: string;
    file: string;
    grep: string;
  };
  summary: {
    addedTargets: number;
    removedTargets: number;
    changedTargets: number;
    regressedTests: number;
    newFailureTests: number;
    recoveredTests: number;
    removedFailureTests: number;
    stillFailingTests: number;
  };
  targetChanges: Array<{
    targetId: string;
    name: string;
    browser: string;
    classification:
      'added_target' | 'removed_target' | 'configuration_changed' | 'status_changed' | 'unchanged';
    baselineStatus: string;
    candidateStatus: string;
    configurationChanged: boolean;
  }>;
  testTransitions: Array<{
    targetId: string;
    key: string;
    title: string;
    file: string;
    classification: 'regressed' | 'new_failure' | 'recovered' | 'removed_failure' | 'still_failing';
    baselineStatus: string;
    candidateStatus: string;
  }>;
}

export type UiPlatformFamily = 'browser' | 'mobile-web' | 'native-app' | 'mini-program';

export interface UiPlatformAdapter {
  contractVersion: number;
  id: string;
  label: string;
  family: UiPlatformFamily;
  status: 'available' | 'planned' | 'unavailable';
  available: boolean;
  implementation: string;
  realDevice: boolean;
  emulation: boolean;
  runtime: {
    kind: 'node-package' | 'external-command' | 'hosted-service';
    name: string;
    package: string;
    command: string;
    protocol: string;
  };
  dependencies: Array<{
    name: string;
    kind: 'package' | 'driver' | 'sdk' | 'device' | 'service' | 'credential';
    required: boolean;
    purpose: string;
    installed: boolean;
  }>;
  capabilities: string[];
  evidenceKinds: string[];
  scriptTargets: string[];
  unavailableReason: string;
  limitations: string[];
}

export interface UiPlatformCapabilityMatrix {
  contractVersion: number;
  families: Array<{
    id: UiPlatformFamily;
    label: string;
    available: boolean;
    adapterIds: string[];
    availableAdapterIds: string[];
    plannedAdapterIds: string[];
    limitations: string[];
  }>;
  adapters: UiPlatformAdapter[];
  summary: {
    totalFamilies: number;
    availableFamilies: number;
    unavailableFamilies: number;
    availableAdapters: number;
    plannedAdapters: number;
    executionWriteEnabled: false;
  };
}

export interface UiGenSession {
  id: string;
  projectId: string;
  title: string;
  target: UiTestTarget;
  baseURL: string;
  storageState: string;
  roleStorageStates?: Record<string, string>;
  /** 严格引用模式：每次快照开启新一代，旧 ref 必须重新观察 */
  strictRefs?: boolean;
  /** 当前探索回合 ID；快照和后续证据关联到同一次运行 */
  runId?: string;
  source: string;
  /** 功能测试用例自动化关联 */
  automationCaseId?: string;
  automationTag?: string;
  iteration?: string;
  iterationFile?: string;
  /** 有关联时必须避免自动 TTL 清理 */
  keepAlive?: boolean;
  headed: boolean;
  status: string;
  ir: UiTestIr | null;
  plan?: UiPlanStep[];
  changes?: UiChangeEntry[];
  savedPath?: string;
  /** 批量写入后落盘的全部文件；savedPath 是其中主用例 */
  savedPaths?: string[];
  lastVerify?: UiGenVerify;
  /** 上次探索的活动日志（服务端只留最近 200 条） */
  activity?: Array<{
    kind: string;
    name: string;
    detail: string;
    status: string;
    at?: string;
  }>;
  /** 规划 / 探索阶段模型输出的说明（测试思路等），跟活动日志一起回看 */
  narrative?: string;
  /** 本轮浏览器控制台快照（关窗后仍可回看；新一轮清空） */
  consoleLog?: Array<{ type: string; text: string }>;
  /** 本轮网络请求快照（关窗后仍可回看；新一轮清空） */
  networkLog?: Array<{ status: number; url: string; method: string; failure?: string }>;
  /** 关联的工作台编排 ChatSession id */
  chatSessionId?: string;
  /** 代码页手改后的出码清单（相对出码有改动时落盘，重新出码会清空） */
  editedFiles?: Array<{ path: string; content: string; role?: string; language?: string }> | null;
  /** 列表摘要：ir.steps 优先，否则 plan 长度 */
  stepCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface UiSnapshotResult {
  url: string;
  title: string;
  count: number;
  truncated: boolean;
  snapshot: string;
  generation?: string;
  runId?: string;
  stepId?: string;
  strictRefs?: boolean;
  observationId?: string;
  pageId?: string;
  frameId?: string;
  frames?: Array<{
    id: string;
    pageId: string;
    name: string;
    url: string;
    main: boolean;
    active: boolean;
  }>;
  pages?: Array<{ id: string; active: boolean; url: string; title: string; frames?: number }>;
  dialogs?: Array<{
    seq: number;
    at: string;
    pageId: string;
    type: string;
    message: string;
    policy: string;
  }>;
  artifacts?: Array<{ kind: string; file: string; bytes: number }>;
  observation?: {
    kind: string;
    id: string;
    capturedAt: string;
    generation: string;
    runId: string;
    stepId: string;
    strictRefs: boolean;
    url: string;
    title: string;
    count: number;
    truncated: boolean;
    bytes: number;
    sha256: string;
    redacted: boolean;
    textTruncated: boolean;
  };
  referenceOnly?: boolean;
  hint?: string;
  selection?: {
    totalLines: number;
    returnedLines: number;
    truncated: boolean;
    filters: Record<string, unknown>;
  };
}

export interface UiObservationSummary {
  version: number;
  kind: string;
  id: string;
  capturedAt: string;
  generation: string;
  runId: string;
  stepId: string;
  strictRefs: boolean;
  url: string;
  title: string;
  count: number;
  truncated: boolean;
  bytes: number;
  sha256: string;
  redacted: boolean;
  textTruncated: boolean;
}

export interface UiObservationDiff {
  beforeId: string;
  afterId: string;
  beforeCapturedAt: string;
  afterCapturedAt: string;
  urlChanged: boolean;
  titleChanged: boolean;
  added: number;
  removed: number;
  changes: Array<{ type: 'added' | 'removed'; text: string }>;
  truncated: boolean;
  maxChanges: number;
}

export interface UiProbeCandidate {
  locator: UiTestLocator;
  source: string;
  count: number;
  unique: boolean;
  same: boolean;
}

export interface UiProbeResult {
  ref: string;
  element: Record<string, unknown>;
  recommended: UiTestLocator | null;
  alternatives?: UiLocatorAlternative[];
  semantic?: UiLocatorSemantic | null;
  confidence: 'high' | 'medium' | 'low';
  fragile?: boolean;
  warning?: string;
  candidates: UiProbeCandidate[];
  /** 带 stepId 探测时，后端回写的整份计划与这一步 */
  plan?: UiPlanStep[] | null;
  planStep?: UiPlanStep | null;
}

export interface UiVerifyResult {
  ok?: boolean;
  error?: string;
  passed?: boolean;
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  command?: string;
  draftPath?: string;
  configPath?: string;
  artifactDir?: string;
  draftRoot?: string;
  /** 完整 stdout 相对项目路径（results/last-run.log） */
  logPath?: string;
  tracePath?: string;
  code?: string;
  log?: string;
  suggestedPath?: string;
}

export interface UiWriteResult {
  ok: boolean;
  error?: string;
  exists?: boolean;
  path?: string;
  code?: string;
  filename?: string;
  changes?: UiChangeEntry[];
  suggestedPath?: string;
  /** 本次写入的文件（含 role），批量写入时有多条 */
  files?: Array<{ path: string; kind: 'create' | 'merge' | 'update' | 'unchanged'; role?: string }>;
  paths?: string[];
  savedPaths?: string[];
  /** 写入结果分类：新建 / 合并进已有文件 / 覆盖 / 内容没变 */
  summary?: { created: number; merged: number; updated: number; unchanged: number };
  /** 冲突清单：已存在且没勾覆盖 */
  conflicts?: Array<{ path: string; exists: boolean }>;
}

export interface UiDebugResult {
  ok: boolean;
  error?: string;
  mode?: 'headed' | 'ui';
  passed?: boolean;
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  command?: string;
  log?: string;
  url?: string;
  ready?: boolean;
  note?: string;
  draftPath?: string;
  configPath?: string;
  artifactDir?: string;
  draftRoot?: string;
  tracePath?: string;
}

export interface UiRunFileResult {
  ok: boolean;
  error?: string;
  checked?: boolean;
  passed?: boolean;
  excluded?: boolean;
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  command?: string;
  path?: string;
  log?: string;
  note?: string;
}

export interface UiChangesResult {
  ok: boolean;
  changes: UiChangeEntry[];
  git: UiGitSummary;
  draft: UiDraftSummary;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${UI_AUTO_AGENT_API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const message =
      (json && typeof json === 'object' && 'error' in json
        ? String((json as { error: unknown }).error)
        : '') ||
      text.slice(0, 300) ||
      `请求失败（${res.status}）`;
    throw new Error(message);
  }
  return (json ?? {}) as T;
}

export interface UiPrepareParams {
  projectId: string;
  title: string;
  target: UiTestTarget;
  baseURL: string;
  storageState: string;
  roleStorageStates?: Record<string, string>;
  strictRefs?: boolean;
  source: string;
  headed: boolean;
  /** 传了就复用这个会话（改计划 / 重新规划都不用新开会话） */
  sessionId?: string;
  plan?: UiPlanStep[];
  /** 重新规划 / 重新探索：清掉上一轮的步骤、试跑结果与活动日志，避免旧内容当新产出 */
  reset?: boolean;
}

/**
 * 建 / 复用生成会话，但不启动浏览器。
 * 规划步骤、手改计划都先落在这上面；真正开始探索时浏览器才拉起。
 */
export async function prepareGeneration(
  params: UiPrepareParams,
): Promise<{ session: UiGenSession; suggestedPath: string; draft: UiDraftSummary }> {
  return request('/prepare', { method: 'POST', body: JSON.stringify(params) });
}

export async function startGeneration(params: {
  projectId: string;
  title: string;
  target: UiTestTarget;
  baseURL: string;
  storageState: string;
  roleStorageStates?: Record<string, string>;
  strictRefs?: boolean;
  source: string;
  headed: boolean;
}): Promise<{ session: UiGenSession; suggestedPath: string }> {
  return request('/start', { method: 'POST', body: JSON.stringify(params) });
}

export async function openBrowser(
  sessionId: string,
  url: string,
  options: { view?: 'full' | 'reference'; stepId?: string } = {},
): Promise<UiSnapshotResult> {
  return request('/open', { method: 'POST', body: JSON.stringify({ sessionId, url, ...options }) });
}

export async function snapshotPage(
  sessionId: string,
  options: {
    depth?: number;
    targetRef?: string;
    frameRef?: string;
    view?: 'full' | 'reference';
    stepId?: string;
  } = {},
): Promise<UiSnapshotResult> {
  return request('/snapshot', { method: 'POST', body: JSON.stringify({ sessionId, ...options }) });
}

export async function browserAction(
  sessionId: string,
  params: {
    action: string;
    ref?: string;
    targetRef?: string;
    frameRef?: string;
    pageId?: string;
    text?: string;
    value?: string;
    values?: string[];
    files?: string[];
    key?: string;
    timeout?: number;
    dialogPolicy?: 'accept' | 'dismiss';
    dialogText?: string;
    note?: string;
    snapshot?: boolean;
    view?: 'full' | 'reference';
    stepId?: string;
  },
): Promise<
  UiSnapshotResult & {
    action: string;
    artifacts?: Array<{ kind: string; file: string; bytes: number }>;
    dialogs?: UiSnapshotResult['dialogs'];
  }
> {
  return request('/action', { method: 'POST', body: JSON.stringify({ sessionId, ...params }) });
}

export async function waitForPage(
  sessionId: string,
  options: {
    text?: string;
    ms?: number;
    timeout?: number;
    frameRef?: string;
    view?: 'full' | 'reference';
    stepId?: string;
  } = {},
): Promise<UiSnapshotResult & { action: string }> {
  return request('/wait', { method: 'POST', body: JSON.stringify({ sessionId, ...options }) });
}

export async function readObservation(
  sessionId: string,
  observationId: string,
  options: { focusRef?: string; depth?: number; query?: string; limit?: number } = {},
): Promise<UiSnapshotResult & { id: string; capturedAt: string; items?: unknown[] }> {
  return request('/observation', {
    method: 'POST',
    body: JSON.stringify({ sessionId, observationId, ...options }),
  });
}

export async function listSessionObservations(
  sessionId: string,
  options: { limit?: number; runId?: string; stepId?: string } = {},
): Promise<{ items: UiObservationSummary[] }> {
  return request('/observations', {
    method: 'POST',
    body: JSON.stringify({ sessionId, ...options }),
  });
}

export async function diffSessionObservations(
  sessionId: string,
  beforeObservationId: string,
  afterObservationId: string,
  maxChanges = 200,
): Promise<UiObservationDiff> {
  return request('/observation-diff', {
    method: 'POST',
    body: JSON.stringify({ sessionId, beforeObservationId, afterObservationId, maxChanges }),
  });
}

export async function fetchConsole(
  sessionId: string,
): Promise<{ messages: Array<{ type: string; text: string }> }> {
  return request('/console', { method: 'POST', body: JSON.stringify({ sessionId }) });
}

export async function fetchNetwork(sessionId: string): Promise<{
  requests: Array<{ status: number; url: string; method: string; failure?: string }>;
  simulations?: Array<{
    action: string;
    simulated: boolean;
    matchedRuleId: string;
    method: string;
    url: string;
    status: number;
  }>;
  simulationManifest?: { simulated: boolean; counts: Record<string, number> } | null;
}> {
  return request('/network', { method: 'POST', body: JSON.stringify({ sessionId }) });
}

export async function probeRef(
  sessionId: string,
  ref: string,
  stepId?: string,
  frameRef?: string,
): Promise<UiProbeResult> {
  return request('/probe', {
    method: 'POST',
    body: JSON.stringify({ sessionId, ref, stepId, frameRef }),
  });
}

export async function takeScreenshot(
  sessionId: string,
  label: string,
): Promise<{ url: string; file: string; bytes: number }> {
  return request('/screenshot', { method: 'POST', body: JSON.stringify({ sessionId, label }) });
}

export async function captureVisualObservation(params: {
  sessionId: string;
  key?: string;
  label?: string;
  fullPage?: boolean;
  clip?: { x: number; y: number; width: number; height: number };
  stepId?: string;
}): Promise<{
  observation: UiVisualObservation;
  source: { file: string; bytes: number; url: string };
}> {
  return request('/agent/visual/capture', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function captureVisualAnchor(params: {
  sessionId: string;
  ref: string;
  key?: string;
  stepId?: string;
  frameRef?: string;
}): Promise<{
  revision: number;
  anchor: UiVisualAnchor;
  source: { file: string; url: string };
  coordinateActionAllowed: false;
}> {
  return request('/agent/visual/anchor/capture', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function resolveVisualAnchor(params: {
  sessionId: string;
  anchorId: string;
  frameRef?: string;
  scope?: 'region' | 'viewport';
  threshold?: number;
  margin?: number;
  regionPadding?: number;
  maxCandidates?: number;
}): Promise<{ anchor: UiVisualAnchor; resolution: UiVisualAnchorResolution }> {
  return request('/agent/visual/anchor/resolve', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function listVisualAnchors(
  params: {
    sessionId?: string;
    key?: string;
    limit?: number;
    offset?: number;
  } = {},
): Promise<{
  revision: number;
  anchors: UiVisualAnchor[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}> {
  const query = new URLSearchParams();
  if (params.sessionId) query.set('sessionId', params.sessionId);
  if (params.key) query.set('key', params.key);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  return request(`/visual/anchors${query.size ? `?${query.toString()}` : ''}`);
}

export async function getVisualAnchor(anchorId: string): Promise<{ anchor: UiVisualAnchor }> {
  return request(`/visual/anchors/${encodeURIComponent(anchorId)}`);
}

export async function pruneVisualAnchors(params: { retainDays: number; confirm: true }): Promise<{
  retainDays: number;
  cutoff: string;
  removed: number;
  revision: number;
}> {
  return request('/visual/anchors/prune', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function captureVisualObject(params: {
  sessionId: string;
  ref: string;
  kindHint?: UiVisualObjectKind;
  key?: string;
  stepId?: string;
  frameRef?: string;
}): Promise<{
  revision: number;
  object: UiVisualObject;
  source: { file: string; url: string };
  coordinateActionAllowed: false;
}> {
  return request('/agent/visual/object/capture', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function listVisualObjects(
  params: {
    sessionId?: string;
    key?: string;
    kind?: UiVisualObjectKind;
    limit?: number;
    offset?: number;
  } = {},
): Promise<{
  revision: number;
  objects: UiVisualObject[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}> {
  const query = new URLSearchParams();
  if (params.sessionId) query.set('sessionId', params.sessionId);
  if (params.key) query.set('key', params.key);
  if (params.kind) query.set('kind', params.kind);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  return request(`/visual/objects${query.size ? `?${query.toString()}` : ''}`);
}

export async function getVisualObject(objectId: string): Promise<{ object: UiVisualObject }> {
  return request(`/visual/objects/${encodeURIComponent(objectId)}`);
}

export async function compareVisualObjects(params: {
  baselineId: string;
  candidateId: string;
  threshold?: number;
}): Promise<{ comparison: UiVisualObjectComparison }> {
  return request('/visual/objects/compare', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function pruneVisualObjects(params: { retainDays: number; confirm: true }): Promise<{
  retainDays: number;
  cutoff: string;
  removed: number;
  revision: number;
}> {
  return request('/visual/objects/prune', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function listVisualBaselines(): Promise<{
  revision: number;
  baselines: UiVisualBaseline[];
  total: number;
}> {
  return request('/visual/baselines');
}

export async function getVisualBaseline(
  key: string,
): Promise<{ revision: number; baseline: UiVisualBaseline }> {
  return request(`/visual/baselines/${encodeURIComponent(key)}`);
}

export async function setVisualBaseline(params: {
  key: string;
  observationId: string;
  expectedRevision: number;
  replaceExisting?: boolean;
  actor?: string;
}): Promise<{ revision: number; duplicate: boolean; baseline: UiVisualBaseline }> {
  return request('/visual/baselines', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function deleteVisualBaseline(params: {
  key: string;
  expectedRevision: number;
  actor?: string;
}): Promise<{ revision: number; deleted: boolean; key: string }> {
  const { key, ...body } = params;
  return request(`/visual/baselines/${encodeURIComponent(key)}`, {
    method: 'DELETE',
    body: JSON.stringify(body),
  });
}

export async function compareVisual(params: {
  key: string;
  sessionId?: string;
  actualVisualId?: string;
  label?: string;
  fullPage?: boolean;
  clip?: { x: number; y: number; width: number; height: number };
  stepId?: string;
  ignoreRegions?: Array<{
    x: number;
    y: number;
    width: number;
    height: number;
    label?: string;
  }>;
  pixelThreshold?: number;
  minorThreshold?: number;
  edgeThreshold?: number;
  layoutEdgeSimilarity?: number;
  layoutMinArea?: number;
  minRegionPixels?: number;
  maxNoisePixels?: number;
  maxRegions?: number;
}): Promise<{ comparison: UiVisualComparison; observation?: UiVisualObservation }> {
  return request('/agent/visual/compare', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function listVisualComparisons(
  params: {
    key?: string;
    status?: UiVisualComparison['status'];
    classification?: UiVisualComparison['classification'];
    limit?: number;
    offset?: number;
  } = {},
): Promise<{
  comparisons: UiVisualComparison[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}> {
  const query = new URLSearchParams();
  if (params.key) query.set('key', params.key);
  if (params.status) query.set('status', params.status);
  if (params.classification) query.set('classification', params.classification);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  return request(`/visual/comparisons${query.size ? `?${query.toString()}` : ''}`);
}

export async function getVisualComparison(
  comparisonId: string,
): Promise<{ comparison: UiVisualComparison }> {
  return request(`/visual/comparisons/${encodeURIComponent(comparisonId)}`);
}

export async function readVisualImage(params: {
  comparisonId?: string;
  observationId?: string;
  anchorId?: string;
  objectId?: string;
  kind?: 'baseline' | 'actual' | 'diff' | 'anchor' | 'object';
  forModel?: boolean;
}): Promise<{
  kind: string;
  comparisonId?: string;
  observationId?: string;
  anchorId?: string;
  objectId?: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  width: number;
  height: number;
  data: string;
}> {
  return request('/visual/image', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function pruneVisualEvidence(params: { retainDays: number; confirm: true }): Promise<{
  retainDays: number;
  cutoff: string;
  removedComparisons: number;
  removedObservations: number;
  retainedBaselines: number;
}> {
  return request('/visual/prune', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function scanAccessibility(params: {
  sessionId: string;
  stepId?: string;
  tags?: Array<'wcag2a' | 'wcag2aa' | 'wcag21a' | 'wcag21aa' | 'wcag22aa'>;
  includeBestPractices?: boolean;
  keyboard?: boolean;
  failOnImpact?: 'minor' | 'moderate' | 'serious' | 'critical';
  maxTabs?: number;
  maxViolations?: number;
  maxNodesPerViolation?: number;
}): Promise<{ audit: UiAccessibilityAudit }> {
  return request('/agent/accessibility/scan', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function listAccessibilityAudits(
  params: {
    status?: UiAccessibilityAudit['status'];
    sessionId?: string;
    limit?: number;
    offset?: number;
  } = {},
): Promise<{
  audits: UiAccessibilityAudit[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}> {
  const query = new URLSearchParams();
  if (params.status) query.set('status', params.status);
  if (params.sessionId) query.set('sessionId', params.sessionId);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  return request(`/accessibility/audits${query.size ? `?${query.toString()}` : ''}`);
}

export async function getAccessibilityAudit(
  auditId: string,
): Promise<{ audit: UiAccessibilityAudit }> {
  return request(`/accessibility/audits/${encodeURIComponent(auditId)}`);
}

export async function pruneAccessibilityAudits(params: {
  retainDays: number;
  confirm: true;
}): Promise<{
  retainDays: number;
  cutoff: string;
  removed: number;
}> {
  return request('/accessibility/prune', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function listMatrixProfiles(): Promise<{
  contractVersion: number;
  browsers: Array<'chromium' | 'firefox' | 'webkit'>;
  limits: { maxTargets: number; timeoutMs: { min: number; max: number } };
  profiles: Array<{
    id: string;
    name: string;
    description: string;
    targets: UiMatrixRun['targets'];
  }>;
}> {
  return request('/matrix/profiles');
}

export async function getPlatformCapabilities(
  family?: UiPlatformFamily,
): Promise<UiPlatformCapabilityMatrix> {
  const query = new URLSearchParams();
  if (family) query.set('family', family);
  return request(`/platforms${query.size ? `?${query.toString()}` : ''}`);
}

export async function getPlatformAdapter(
  adapterId: string,
): Promise<{ adapter: UiPlatformAdapter }> {
  const query = new URLSearchParams({ adapterId });
  return request(`/platforms?${query.toString()}`);
}

export async function startMatrixRun(params: {
  projectId: string;
  file?: string;
  grep?: string;
  profileIds?: string[];
  targets?: UiMatrixTarget[];
  timeoutMs?: number;
}): Promise<{ run: UiMatrixRunSummary }> {
  return request('/matrix/runs', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function listMatrixRuns(
  params: {
    projectId?: string;
    status?: UiMatrixRun['status'];
    limit?: number;
    offset?: number;
  } = {},
): Promise<{
  runs: UiMatrixRunSummary[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}> {
  const query = new URLSearchParams();
  if (params.projectId) query.set('projectId', params.projectId);
  if (params.status) query.set('status', params.status);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  return request(`/matrix/runs${query.size ? `?${query.toString()}` : ''}`);
}

export async function getMatrixRun(runId: string): Promise<{ run: UiMatrixRun }> {
  return request(`/matrix/runs/${encodeURIComponent(runId)}`);
}

export async function stopMatrixRun(
  runId: string,
): Promise<{ stopped: boolean; run: UiMatrixRunSummary }> {
  return request(`/matrix/runs/${encodeURIComponent(runId)}/stop`, {
    method: 'POST',
    body: '{}',
  });
}

export async function compareMatrixRuns(
  baseline: string,
  candidate: string,
): Promise<{ comparison: UiMatrixComparison }> {
  const query = new URLSearchParams({ baseline, candidate });
  return request(`/matrix/compare?${query.toString()}`);
}

export async function pruneMatrixRuns(params: { retainDays: number; confirm: true }): Promise<{
  retainDays: number;
  cutoff: string;
  removed: number;
  skippedActive: number;
  skippedInvalid: number;
}> {
  return request('/matrix/prune', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

/** 删掉会话 shots 目录里的一张截图（生成页「最近一步」上手动清缓存） */
export async function deleteShot(sessionId: string, file: string): Promise<void> {
  await request(`/shot/${sessionId}/${encodeURIComponent(file)}`, { method: 'DELETE' });
}

/** 从截图 URL 拆出 sessionId / 文件名；对不上返回 null */
export function parseShotUrl(url: string): { sessionId: string; file: string } | null {
  const match = url.match(/\/agent\/shot\/([A-Za-z0-9_-]+)\/([^/?#]+)/);
  if (!match) return null;
  try {
    return { sessionId: match[1], file: decodeURIComponent(match[2]) };
  } catch {
    return null;
  }
}

export async function closeBrowser(sessionId: string): Promise<void> {
  await request('/close', { method: 'POST', body: JSON.stringify({ sessionId }) });
}

export async function saveGeneration(params: {
  sessionId: string;
  title?: string;
  target?: UiTestTarget;
  baseURL?: string;
  source?: string;
  ir?: UiTestIr;
  plan?: UiPlanStep[];
  status?: string;
  /** 探索活动日志：刷新 / 切走再回来还能看到过程 */
  activity?: Array<{ kind: string; name: string; detail: string; status: string; at?: string }>;
  /** 计划按「模型只补定位器、用户内容优先」合并，不整份覆盖 */
  mergePlan?: boolean;
  /** 允许把计划存成空数组（用户把步骤全删了才带）；默认空计划不落盘 */
  allowEmptyPlan?: boolean;
  /** 活动日志整份替换（只有「清除活动日志」用），默认按时间合并追加 */
  replaceActivity?: boolean;
  /** 规划 / 探索说明正文；传空串可清空 */
  narrative?: string;
  /** 关联工作台编排会话 */
  chatSessionId?: string;
  /** 代码页手改；传 null 清空 */
  editedFiles?: UiEmitFile[] | null;
}): Promise<{ session: UiGenSession; code: string; filename: string; suggestedPath: string }> {
  return request('/save', { method: 'POST', body: JSON.stringify(params) });
}

/** 把手改出码写入项目内 `.lantern-ai/<会话>/` 草稿（不跑用例） */
export async function writeDraftFiles(
  sessionId: string,
  files: Array<{ path: string; content: string; role?: string }>,
): Promise<{
  ok: boolean;
  error?: string;
  draftPath?: string;
  draftRoot?: string;
  draftDir?: string;
}> {
  return request('/draft/write', {
    method: 'POST',
    body: JSON.stringify({ sessionId, files }),
  });
}

export async function emitGeneration(
  ir: UiTestIr,
  target: UiTestTarget,
  options: {
    testDir?: string;
    hasBaseURL?: boolean;
    projectId?: string;
    sessionId?: string;
    tag?: string;
  } = {},
): Promise<{
  code: string;
  filename: string;
  language: string;
  files: UiEmitFile[];
  configPatch: { path: string; reason: string; snippet: string } | null;
}> {
  return request('/emit', { method: 'POST', body: JSON.stringify({ ir, target, ...options }) });
}

export async function verifyGeneration(
  sessionId: string,
  ir?: UiTestIr,
  target?: UiTestTarget,
  options: {
    /** 覆盖写入草稿的文件（手改后的出码结果）；有则运行用这份，不再只靠 IR 重出 */
    files?: Array<{ path: string; content: string; role?: string }>;
  } = {},
): Promise<UiVerifyResult> {
  return request('/verify', {
    method: 'POST',
    body: JSON.stringify({
      sessionId,
      ir,
      target,
      files: options.files,
      timeoutMs: 180000,
    }),
  });
}

export async function writeGeneration(params: {
  sessionId: string;
  /** 不传时后端按会话实时出码（含 page object），写入整组文件 */
  files?: Array<{ path: string; content: string; force?: boolean; role?: string }>;
  /** 兼容旧的单文件写入：等价于 files 只有一条 */
  path?: string;
  force?: boolean;
}): Promise<UiWriteResult> {
  return request('/write', { method: 'POST', body: JSON.stringify(params) });
}

export interface UiRevertResult {
  ok: boolean;
  error?: string;
  reverted?: Array<{ path: string; kind: 'deleted' | 'restored'; role?: string }>;
  skipped?: Array<{ path: string; reason: string }>;
  paths?: string[];
  savedPaths?: string[];
  savedPath?: string;
  status?: string;
  changes?: UiChangeEntry[];
  session?: UiGenSession;
  suggestedPath?: string;
}

/** 按会话变更账本撤销已写入项目的文件（多选） */
export async function revertGeneration(params: {
  sessionId: string;
  paths: string[];
}): Promise<UiRevertResult> {
  return request('/write/revert', { method: 'POST', body: JSON.stringify(params) });
}

export async function fetchGenerationSessions(
  projectId: string,
): Promise<{ sessions: Array<Partial<UiGenSession> & { id: string }> }> {
  return request(`/sessions?projectId=${encodeURIComponent(projectId)}`);
}

export async function fetchGenerationSession(id: string): Promise<{
  session: UiGenSession;
  code: string;
  filename: string;
  suggestedPath: string;
  exploring: boolean;
  debugging?: boolean;
  changes?: UiChangeEntry[];
  draft?: UiDraftSummary | null;
}> {
  return request(`/session?id=${encodeURIComponent(id)}`);
}

export async function deleteGeneration(id: string): Promise<void> {
  await request(`/session?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** 调试运行：headed 跑一遍留 trace；ui 拉起 Playwright UI（长驻，需 stopDebug） */
export async function debugGeneration(
  sessionId: string,
  mode: 'headed' | 'ui',
): Promise<UiDebugResult> {
  return request('/debug', { method: 'POST', body: JSON.stringify({ sessionId, mode }) });
}

export async function stopDebug(sessionId: string): Promise<{ ok: boolean; stopped: boolean }> {
  return request('/debug/stop', { method: 'POST', body: JSON.stringify({ sessionId }) });
}

export async function fetchChanges(sessionId: string): Promise<UiChangesResult> {
  return request(`/changes?sessionId=${encodeURIComponent(sessionId)}`);
}

/** 项目工作区 git 摘要（/agent/changes 会一起返回，前端不再单独拉） */

/** 一条用例拆出的待写入文件 */
export interface UiEmitFile {
  path: string;
  content: string;
  language: string;
  /** spec 主用例 / page 页面对象 / fixture 登录态常量 / helper 定位器自愈运行时 */
  role: 'spec' | 'page' | 'fixture' | string;
}

/** 在系统文件管理器 / 编辑器里打开项目内路径（空 = 项目根目录） */
export async function revealPath(params: {
  projectId?: string;
  sessionId?: string;
  path?: string;
  /** 打开方式 id（来自 fetchOpenApps 的 apps[].id），缺省用后端默认应用 */
  app?: string;
  line?: number;
}): Promise<{ ok: boolean; path: string; app?: string }> {
  return request('/reveal', { method: 'POST', body: JSON.stringify(params) });
}

/* --------------------------- 打开方式 --------------------------- */

export interface UiOpenApp {
  id: string;
  label: string;
  kind: 'editor' | 'finder' | 'terminal';
  appPath?: string;
  cli?: string;
  /** 后端抽好的应用图标；没有时前端用兜底图标 */
  iconUrl?: string;
}

/** 本机真实装了的应用；同一个进程内只拉一次 */
let openAppsCache: Promise<{ apps: UiOpenApp[]; defaultId: string }> | null = null;

export async function fetchOpenApps(force = false): Promise<{
  apps: UiOpenApp[];
  defaultId: string;
}> {
  if (!openAppsCache || force) {
    openAppsCache = request<{ ok: boolean; apps: UiOpenApp[]; defaultId: string }>('/apps')
      .then((result) => ({ apps: result.apps ?? [], defaultId: result.defaultId ?? '' }))
      .catch((err) => {
        openAppsCache = null;
        throw err;
      });
  }
  return openAppsCache;
}

/** 写入后按项目真实配置再跑一次（验收） */
export async function runProjectFile(sessionId: string, path?: string): Promise<UiRunFileResult> {
  return request('/run-file', {
    method: 'POST',
    body: JSON.stringify({ sessionId, path, timeoutMs: 180000 }),
  });
}

export async function cleanDraft(
  sessionId: string,
): Promise<{ ok: boolean; draft: UiDraftSummary }> {
  return request('/draft/clean', { method: 'POST', body: JSON.stringify({ sessionId }) });
}

/* ------------------------------ 模型工具 ------------------------------ */

const refParam = {
  type: 'string',
  description: '最新快照里的 ref；严格模式下每次新快照后旧 ref 都会失效。',
};
const viewParam = {
  type: 'string',
  enum: ['full', 'reference'],
  description: '默认 full 返回正文；reference 只保存并返回 observationId，适合长流程',
};
const stepIdParam = {
  type: 'string',
  description: '可选：这次观察或动作对应的计划步骤 id（如 p2），用于把证据关联到步骤。',
};
const dialogPolicyParam = {
  type: 'string',
  enum: ['accept', 'dismiss'],
  description: '下一个浏览器对话框的处理；默认 dismiss，只有明确 accept 才确认',
};
const dialogTextParam = {
  type: 'string',
  description: 'accept 浏览器 prompt 时输入的文本',
};

function extendedActionTool(name: string, description: string): ToolDef {
  const definition = getActionDefinition(name) as { risk?: string } | null;
  const schema = runtimeActionSchema(name) as {
    properties: Record<string, unknown>;
    required?: string[];
  };
  return {
    type: 'function',
    function: {
      name: `ui_browser_${name}`,
      description: `${description}（风险：${definition?.risk || 'unknown'}）`,
      parameters: {
        type: 'object',
        properties: {
          ...schema.properties,
          view: viewParam,
          stepId: stepIdParam,
        },
        required: schema.required || [],
      },
    },
  };
}

/**
 * 只做测试设计、不碰浏览器的工具。
 * 计划里只写「动作 + 目标描述」，定位器留给探索时 probe 现场校验。
 */
const PLAN_STEPS_TOOL: ToolDef = {
  type: 'function',
  function: {
    name: 'ui_plan_steps',
    description:
      '提交整份步骤计划到右侧步骤栏（人可读的动作 + 目标描述，不含定位器）。只做测试设计，不会打开浏览器。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '用例标题，中文即可' },
        steps: {
          type: 'array',
          description: '按执行顺序排列的计划步骤',
          items: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                enum: [
                  'goto',
                  'click',
                  'fill',
                  'select',
                  'press',
                  'hover',
                  'expect',
                  'expectUrl',
                  'wait',
                ],
                description: '测试动作；不要写「截图」——截图是探索时给人看的，不是测试步骤',
              },
              target: {
                type: 'string',
                description: '给人看的目标描述，例如「右上角的登录按钮」「用户名输入框」',
              },
              value: {
                type: 'string',
                description: '输入内容 / 选项；账号密码等占位数据写成 ${ENV_NAME}',
              },
              url: { type: 'string', description: 'goto / expectUrl 的地址，相对路径即可' },
              note: { type: 'string', description: '补充说明，例如断言什么结果' },
              actorRoleId: {
                type: 'string',
                description: '该步骤由哪个角色执行；跨角色流程必须填写',
              },
              checkpointId: { type: 'string', description: '流程检查点 ID' },
              checkpointTitle: { type: 'string', description: '流程检查点名称' },
              captureAs: {
                type: 'string',
                description: '把当前步骤结果保存到流程数据的键，例如 ticketNo',
              },
              captureSource: {
                type: 'string',
                enum: ['text', 'value', 'url'],
                description: 'captureAs 读取文本、输入值还是 URL',
              },
              valueFrom: {
                type: 'string',
                description: 'fill / select 从流程数据键取值，例如 ticketNo',
              },
            },
            required: ['action', 'target'],
          },
        },
      },
      required: ['steps'],
    },
  },
};

/** 规划步骤时只挂这一个工具，避免模型顺手去开浏览器 */
export const UI_AUTO_PLAN_TOOLS: ToolDef[] = [PLAN_STEPS_TOOL];

export const UI_AUTO_AGENT_TOOLS: ToolDef[] = [
  PLAN_STEPS_TOOL,
  {
    type: 'function',
    function: {
      name: 'ui_browser_open',
      description: '在浏览器里打开一个地址（相对地址会用 baseURL 拼接），返回页面快照。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '绝对地址或 / 开头的相对地址' },
          view: viewParam,
          stepId: stepIdParam,
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_browser_snapshot',
      description: '重新获取当前页面快照。页面变化较大、或 ref 不确定时用。',
      parameters: {
        type: 'object',
        properties: {
          depth: { type: 'number', description: '快照深度，默认 6，越大越啰嗦' },
          targetRef: { type: 'string', description: '只看某个元素的子树' },
          frameRef: { type: 'string', description: '可选：查看指定 iframe/frame 句柄' },
          view: viewParam,
          stepId: stepIdParam,
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_browser_observation',
      description: '按 observationId 读取已经落盘的页面快照，不会改变当前页面或 ref。',
      parameters: {
        type: 'object',
        properties: {
          observationId: { type: 'string', description: '快照结果里的 observationId' },
          focusRef: { type: 'string', description: '只读取指定 ref 的子树' },
          depth: { type: 'number', description: '相对 focusRef 的语义深度' },
          query: { type: 'string', description: '只保留包含该文本的行' },
          limit: { type: 'number', description: '最多返回行数，默认 120' },
        },
        required: ['observationId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_browser_observations',
      description: '列出已保存的页面快照摘要，可按 runId 或 stepId 筛选。',
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          stepId: { type: 'string' },
          limit: { type: 'number' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_browser_observation_diff',
      description: '比较两次已保存快照的语义变化，忽略临时 ref 变化。',
      parameters: {
        type: 'object',
        properties: {
          beforeObservationId: { type: 'string' },
          afterObservationId: { type: 'string' },
          maxChanges: { type: 'number' },
        },
        required: ['beforeObservationId', 'afterObservationId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_browser_click',
      description: '点击一个元素。成功后会自动返回新快照。',
      parameters: {
        type: 'object',
        properties: {
          ref: refParam,
          note: { type: 'string', description: '这一步在做什么' },
          view: viewParam,
          stepId: stepIdParam,
          dialogPolicy: dialogPolicyParam,
          dialogText: dialogTextParam,
        },
        required: ['ref'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_browser_fill',
      description: '填写输入框（会先清空已有内容）。',
      parameters: {
        type: 'object',
        properties: {
          ref: refParam,
          text: {
            type: 'string',
            description: '要填入的内容；占位数据用 ${ENV_NAME} 表示环境变量',
          },
          note: { type: 'string' },
          view: viewParam,
          stepId: stepIdParam,
        },
        required: ['ref', 'text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_browser_select',
      description: '选择下拉框选项（单选用 value，多选用 values）。',
      parameters: {
        type: 'object',
        properties: {
          ref: refParam,
          value: { type: 'string' },
          values: { type: 'array', items: { type: 'string' } },
          note: { type: 'string' },
          view: viewParam,
          stepId: stepIdParam,
        },
        required: ['ref'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_browser_press',
      description: '按一个键，例如 Enter / Tab / Escape。',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          ref: { type: 'string' },
          dialogPolicy: dialogPolicyParam,
          dialogText: dialogTextParam,
          view: viewParam,
          stepId: stepIdParam,
        },
        required: ['key'],
      },
    },
  },
  extendedActionTool('dblclick', '双击当前 ref 指向的元素'),
  extendedActionTool('rightclick', '在元素上打开右键菜单'),
  extendedActionTool('drag', '把源 ref 拖到 targetRef'),
  extendedActionTool('upload', '向文件输入框上传项目批准目录内的文件'),
  extendedActionTool('download', '点击元素并把下载文件保存到当前会话受控目录'),
  extendedActionTool('reload', '刷新当前页面'),
  extendedActionTool('switchPage', '切换到一个已登记的页面句柄'),
  extendedActionTool('closePage', '关闭指定页面句柄，不能关闭最后一个页面'),
  {
    type: 'function',
    function: {
      name: 'ui_browser_hover',
      description: '悬停到元素上（用于展开菜单）。',
      parameters: {
        type: 'object',
        properties: {
          ref: refParam,
          note: { type: 'string' },
          view: viewParam,
          stepId: stepIdParam,
        },
        required: ['ref'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_browser_back',
      description: '浏览器后退一步。',
      parameters: {
        type: 'object',
        properties: {
          view: viewParam,
          stepId: stepIdParam,
          dialogPolicy: dialogPolicyParam,
          dialogText: dialogTextParam,
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_browser_wait',
      description:
        '等待：给 text 时等到页面出现该文案（比死等毫秒可靠），否则等待指定毫秒。返回等待后的快照。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要等待出现的可见文案' },
          ms: { type: 'number', description: '没有 text 时等待的毫秒数' },
          timeout: { type: 'number', description: '等待 text 的超时毫秒数，默认 15000' },
          frameRef: { type: 'string', description: '可选：等待指定 iframe/frame 句柄' },
          view: viewParam,
          stepId: stepIdParam,
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_browser_screenshot',
      description: '截一张当前页面图，给用户看（模型看不到图片内容）。',
      parameters: {
        type: 'object',
        properties: { label: { type: 'string', description: '截图标签，例如 after-login' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_browser_console',
      description: '读取浏览器控制台里的 error / warning / pageerror（排查偶发失败用）。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_browser_network',
      description: '读取最近的失败请求（状态码 ≥ 400 或请求失败），用来判断是不是接口挂了。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_locator_probe',
      description:
        '把一个 ref 转成可写进脚本的定位器，校验唯一性，并在步骤可绑定时保存同一元素的稳定备选与语义指纹。写步骤之前，对每个要操作的元素都调用一次。',
      parameters: {
        type: 'object',
        properties: {
          ref: refParam,
          stepId: {
            type: 'string',
            description: '可选：左侧计划里的步骤 id（如 p2）。传了会把定位器回填到该步骤。',
          },
          frameRef: { type: 'string', description: '可选：在指定 iframe/frame 句柄中探测' },
        },
        required: ['ref'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_test_set_steps',
      description:
        '提交 / 替换整份测试步骤（IR）。每次提交都会刷新右侧代码预览。先探索、再提交，不要凭想象写定位器。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '用例标题，中文即可' },
          steps: {
            type: 'array',
            description: '按执行顺序排列的步骤',
            items: {
              type: 'object',
              properties: {
                action: {
                  type: 'string',
                  enum: [
                    'goto',
                    'click',
                    'fill',
                    'select',
                    'press',
                    'hover',
                    'expect',
                    'expectUrl',
                    'wait',
                    'screenshot',
                  ],
                },
                locator: {
                  type: 'object',
                  description:
                    '定位器。只复制 ui_locator_probe 给出的 recommended，不要自己拼长 CSS；备选与语义指纹由 Lantern 从已绑定计划自动回填',
                  properties: {
                    kind: {
                      type: 'string',
                      enum: ['testid', 'role', 'label', 'placeholder', 'text', 'attr', 'css'],
                    },
                    role: { type: 'string' },
                    name: { type: 'string' },
                    value: { type: 'string' },
                    attr: { type: 'string' },
                    exact: { type: 'boolean' },
                    nth: {
                      type: 'number',
                      description:
                        '同名元素有多个时取第几个（0 = 第一个）。用 ui_locator_probe 返回的 nth，不要自己猜',
                    },
                  },
                  required: ['kind'],
                },
                url: { type: 'string' },
                value: { type: 'string', description: '输入内容 / 选项值 / 截图名' },
                key: { type: 'string' },
                text: { type: 'string', description: 'expect 时要断言的文本' },
                state: { type: 'string', enum: ['visible', 'hidden'] },
                ms: { type: 'number' },
                note: { type: 'string' },
                planStepId: {
                  type: 'string',
                  description: '可选：对应左侧计划步骤 id，便于逐条勾掉计划',
                },
                actorRoleId: {
                  type: 'string',
                  description: '执行角色 ID；跨角色流程必须填写',
                },
                checkpointId: { type: 'string', description: '流程检查点 ID' },
                checkpointTitle: { type: 'string', description: '流程检查点名称' },
                captureAs: {
                  type: 'string',
                  description: '把结果写入流程运行数据的键，例如 ticketNo',
                },
                captureSource: {
                  type: 'string',
                  enum: ['text', 'value', 'url'],
                },
                valueFrom: {
                  type: 'string',
                  description: 'fill / select 从这个流程数据键取值',
                },
              },
              required: ['action'],
            },
          },
        },
        required: ['steps'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_test_get_steps',
      description: '读取当前已提交的步骤，改之前先看一眼。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_test_verify',
      description: '在临时目录试跑当前步骤对应的脚本，返回是否通过和日志尾部。',
      parameters: { type: 'object', properties: {} },
    },
  },
];

export interface UiAgentToolContext {
  sessionId: string;
  target: UiTestTarget;
  onIr?: (ir: UiTestIr) => void;
  onPlan?: (plan: UiPlanStep[]) => void;
  onShot?: (url: string) => void;
  onCode?: (code: string, suggestedPath: string) => void;
  /** false 时硬跳过截图（关「过程截图」）：不落盘、不刷面板 */
  allowScreenshot?: boolean;
}

/**
 * 浏览器被关掉后的统一口径。
 * 主进程会在用户关窗时把会话收回草稿并扔出这句；Playwright 自己抛的
 * 「Target page, context or browser has been closed」也按同一类处理。
 * 前端看到它必须直接结束这一轮，别再把错误喂回模型让它反复重试。
 */
export const BROWSER_CLOSED_MESSAGE = '浏览器已被关闭，这一轮探索已结束';

/** 工具结果里是否表示「浏览器没了」（只看 error 字段，别被页面快照里的文案误判） */
export function isBrowserClosedOutput(text: string): boolean {
  if (!text || !text.includes('error')) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const error = String((parsed as { error?: unknown }).error ?? '');
  return (
    error.includes('浏览器已被关闭') ||
    error.includes('浏览器进程已退出') ||
    error.includes('Target page, context or browser has been closed')
  );
}

const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max)}…（已截断）` : value;

function snapshotToolPayload(result: UiSnapshotResult, maxChars = 12000) {
  const payload: Record<string, unknown> = {
    url: result.url,
    title: result.title,
    elements: result.count,
    truncated: result.truncated,
    generation: result.generation,
    runId: result.runId || result.observation?.runId,
    stepId: result.stepId || result.observation?.stepId,
    strictRefs: result.strictRefs,
    observationId: result.observationId,
    pageId: result.pageId,
    frameId: result.frameId,
    frames: result.frames,
    pages: result.pages,
    dialogs: result.dialogs,
    artifacts: result.artifacts,
  };
  if (result.referenceOnly) {
    payload.referenceOnly = true;
    payload.hint = result.hint;
  } else {
    payload.snapshot = clip(result.snapshot, maxChars);
  }
  return payload;
}

/** 执行一条模型工具；返回值必须是字符串（写进 role=tool） */
export async function runUiAutoAgentTool(
  name: string,
  argsJson: string,
  ctx: UiAgentToolContext,
): Promise<string> {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(argsJson || '{}') as Record<string, unknown>;
  } catch {
    return JSON.stringify({ error: '工具参数不是合法 JSON' });
  }
  const sessionId = ctx.sessionId;
  const str = (key: string) => (typeof args[key] === 'string' ? String(args[key]) : '');
  const actionExtras = () => ({
    targetRef: str('targetRef') || undefined,
    frameRef: str('frameRef') || undefined,
    pageId: str('pageId') || undefined,
    values: Array.isArray(args.values) ? args.values.map(String) : undefined,
    files: Array.isArray(args.files) ? args.files.map(String) : undefined,
    timeout: Number.isFinite(Number(args.timeout)) ? Number(args.timeout) : undefined,
    note: str('note') || undefined,
    dialogPolicy: str('dialogPolicy') === 'accept' ? ('accept' as const) : ('dismiss' as const),
    dialogText: str('dialogText') || undefined,
    view: str('view') === 'reference' ? ('reference' as const) : ('full' as const),
    stepId: str('stepId') || undefined,
  });

  try {
    if (name === 'ui_plan_steps') {
      const rawSteps = Array.isArray(args.steps) ? args.steps : [];
      if (!rawSteps.length) {
        // 模型偶尔会传空数组：不能把用户已经写好的计划清空
        const current = await fetchGenerationSession(sessionId)
          .then((detail) => detail.session.plan ?? [])
          .catch(() => []);
        return JSON.stringify({
          ok: true,
          stepCount: current.length,
          plan: current.map((step) => ({ id: step.id, action: step.action, target: step.target })),
          note: '没有提交新步骤，计划保持不变。',
        });
      }
      // mergePlan：只补 status / locator，用户手改的动作与目标不被模型覆盖
      const saved = await saveGeneration({
        sessionId,
        title: str('title') || undefined,
        plan: rawSteps as UiPlanStep[],
        mergePlan: true,
      });
      const plan = saved.session.plan ?? [];
      ctx.onPlan?.(plan);
      return JSON.stringify({
        ok: true,
        stepCount: plan.length,
        plan: plan.map((step) => ({ id: step.id, action: step.action, target: step.target })),
        note: '计划已写入步骤栏，用户可在右侧调整。确认后点「确认并探索」再绑定位器。',
      });
    }

    if (name === 'ui_browser_open') {
      const result = await openBrowser(sessionId, str('url'), {
        view: str('view') === 'reference' ? 'reference' : 'full',
        stepId: str('stepId') || undefined,
      });
      return JSON.stringify(snapshotToolPayload(result));
    }

    if (name === 'ui_browser_snapshot') {
      const result = await snapshotPage(sessionId, {
        depth: Number(args.depth) || undefined,
        targetRef: str('targetRef') || undefined,
        frameRef: str('frameRef') || undefined,
        view: str('view') === 'reference' ? 'reference' : 'full',
        stepId: str('stepId') || undefined,
      });
      return JSON.stringify(snapshotToolPayload(result));
    }

    if (name === 'ui_browser_observation') {
      const observationId = str('observationId');
      if (!observationId) return JSON.stringify({ error: '缺少 observationId' });
      const result = await readObservation(sessionId, observationId, {
        focusRef: str('focusRef') || undefined,
        depth: Number.isFinite(Number(args.depth)) ? Number(args.depth) : undefined,
        query: str('query') || undefined,
        limit: Number.isFinite(Number(args.limit)) ? Number(args.limit) : 120,
      });
      return JSON.stringify({
        ...snapshotToolPayload({ ...result, referenceOnly: false }),
        capturedAt: result.capturedAt,
        selection: result.selection,
      });
    }

    if (name === 'ui_browser_observations') {
      const result = await listSessionObservations(sessionId, {
        limit: Math.max(1, Math.min(100, Number(args.limit) || 10)),
        runId: str('runId') || undefined,
        stepId: str('stepId') || undefined,
      });
      return JSON.stringify({ ok: true, count: result.items.length, items: result.items });
    }

    if (name === 'ui_browser_observation_diff') {
      const result = await diffSessionObservations(
        sessionId,
        str('beforeObservationId'),
        str('afterObservationId'),
        Math.max(1, Math.min(500, Number(args.maxChanges) || 200)),
      );
      return JSON.stringify({ ok: true, ...result });
    }

    if (
      name === 'ui_browser_click' ||
      name === 'ui_browser_fill' ||
      name === 'ui_browser_select' ||
      name === 'ui_browser_hover'
    ) {
      const action = name.replace('ui_browser_', '');
      const result = await browserAction(sessionId, {
        action,
        ref: str('ref'),
        text: str('text'),
        value: str('value'),
        ...actionExtras(),
      });
      return JSON.stringify({
        ok: true,
        action: result.action,
        ...snapshotToolPayload(result, 9000),
      });
    }

    if (name === 'ui_browser_press') {
      const result = await browserAction(sessionId, {
        action: 'press',
        ref: str('ref'),
        key: str('key'),
        ...actionExtras(),
      });
      return JSON.stringify({ ok: true, ...snapshotToolPayload(result, 9000) });
    }

    if (name === 'ui_browser_back') {
      const result = await browserAction(sessionId, { action: 'back', ...actionExtras() });
      return JSON.stringify({ ok: true, ...snapshotToolPayload(result, 9000) });
    }

    if (
      name === 'ui_browser_dblclick' ||
      name === 'ui_browser_rightclick' ||
      name === 'ui_browser_drag' ||
      name === 'ui_browser_upload' ||
      name === 'ui_browser_download' ||
      name === 'ui_browser_reload' ||
      name === 'ui_browser_switchPage' ||
      name === 'ui_browser_closePage'
    ) {
      const result = await browserAction(sessionId, {
        action: name.replace('ui_browser_', ''),
        ref: str('ref'),
        ...actionExtras(),
      });
      return JSON.stringify({
        ok: true,
        action: result.action,
        artifacts: result.artifacts || [],
        ...snapshotToolPayload(result, 9000),
      });
    }

    if (name === 'ui_browser_wait') {
      const result = await waitForPage(sessionId, {
        text: str('text') || undefined,
        ms: Number(args.ms) || undefined,
        timeout: Number(args.timeout) || undefined,
        frameRef: str('frameRef') || undefined,
        view: str('view') === 'reference' ? 'reference' : 'full',
        stepId: str('stepId') || undefined,
      });
      return JSON.stringify({
        ok: true,
        action: result.action,
        ...snapshotToolPayload(result, 9000),
      });
    }

    if (name === 'ui_browser_screenshot') {
      if (ctx.allowScreenshot === false) {
        return JSON.stringify({
          ok: false,
          skipped: true,
          note: '本轮已关闭过程截图，未执行截图；请用 ui_browser_snapshot 判断页面结构。',
        });
      }
      const shot = await takeScreenshot(sessionId, str('label') || 'snapshot');
      ctx.onShot?.(shot.url);
      return JSON.stringify({
        ok: true,
        url: shot.url,
        note: '截图已显示在面板里；你看不到图片内容，需要判断结构请用快照。',
      });
    }

    if (name === 'ui_browser_console') {
      const result = await fetchConsole(sessionId);
      const messages = result.messages ?? [];
      return JSON.stringify(
        messages.length ? { count: messages.length, messages: messages.slice(-20) } : { count: 0 },
      );
    }

    if (name === 'ui_browser_network') {
      const result = await fetchNetwork(sessionId);
      const requests = result.requests ?? [];
      const simulations = result.simulations ?? [];
      const simulated =
        result.simulationManifest?.simulated === true ||
        simulations.some((item) => item.simulated === true);
      return JSON.stringify({
        count: requests.length,
        requests: requests.slice(-20),
        ...(simulations.length ? { simulations: simulations.slice(-20) } : {}),
        ...(simulated ? { simulated: true } : {}),
        ...(result.simulationManifest ? { simulationManifest: result.simulationManifest } : {}),
      });
    }

    if (name === 'ui_locator_probe') {
      const ref = str('ref');
      if (!ref) return JSON.stringify({ error: '缺少 ref' });
      const stepId = str('stepId');
      const result = await probeRef(
        sessionId,
        ref,
        stepId || undefined,
        str('frameRef') || undefined,
      );
      if (stepId && result.plan) ctx.onPlan?.(result.plan);
      return JSON.stringify({
        ref: result.ref,
        element: result.element,
        confidence: result.confidence,
        recommended: result.recommended,
        alternativeCount: Array.isArray(result.alternatives) ? result.alternatives.length : 0,
        selfHeal: result.planStep?.selfHeal ?? null,
        fragile: Boolean(result.fragile),
        warning: result.warning ?? '',
        candidates: result.candidates.slice(0, 3),
        boundStep: result.planStep
          ? { id: result.planStep.id, status: result.planStep.status }
          : undefined,
        note:
          result.confidence === 'high'
            ? '定位器唯一且指向同一元素，可以写进步骤'
            : result.recommended
              ? `能用但不稳：${result.warning || '同名元素较多'}。照抄 recommended（含 nth），并补一条结果断言`
              : '没有唯一候选：换一个更具体的元素，或改成对结果文案的 expect',
      });
    }

    if (name === 'ui_test_set_steps') {
      const rawSteps = Array.isArray(args.steps) ? args.steps : [];
      const ir: UiTestIr = {
        title: str('title') || '未命名流程',
        target: ctx.target,
        steps: rawSteps as UiTestStep[],
      };
      const saved = await saveGeneration({
        sessionId,
        title: ir.title,
        ir,
      });
      // 服务端会丢掉不合法的动作与缺定位器的步骤（不报错），这里一律报「实际保留」的份数：
      // 报提交条数会让模型以为都在，试跑前发现不了脚本少了步骤。
      const kept = saved.session.ir ?? ir;
      const dropped = ir.steps.length - kept.steps.length;
      ctx.onIr?.(kept);
      ctx.onCode?.(saved.code, saved.suggestedPath);
      return JSON.stringify({
        ok: true,
        title: kept.title,
        stepCount: kept.steps.length,
        previewPath: saved.suggestedPath,
        note: dropped
          ? `步骤已保存，但有 ${dropped} 步被丢掉（动作不支持或没带 locator）。用 ui_test_get_steps 核对后重新提交；不要自己试跑，试跑由用户确认代码后手动发起。`
          : '步骤已保存，右侧代码预览已刷新。不要自己试跑：试跑由用户确认代码后手动发起。',
      });
    }

    if (name === 'ui_test_get_steps') {
      const data = await fetchGenerationSession(sessionId);
      return JSON.stringify({
        title: data.session.ir?.title ?? '',
        steps: (data.session.ir?.steps ?? []).map(modelVisibleStep),
        suggestedPath: data.suggestedPath,
      });
    }

    if (name === 'ui_test_verify') {
      const result = await verifyGeneration(sessionId);
      const log = String(result.log ?? '');
      if (typeof result.code === 'string') {
        ctx.onCode?.(result.code, result.suggestedPath ?? '');
      }
      return JSON.stringify({
        passed: Boolean(result.passed),
        exitCode: result.exitCode ?? null,
        timedOut: Boolean(result.timedOut),
        durationMs: result.durationMs ?? 0,
        draftPath: result.draftPath ?? '',
        tracePath: result.tracePath ?? '',
        log: clip(log.slice(-4000), 4000),
        note: result.passed
          ? '试跑通过。草稿留在 .lantern-ai 里，用户可以直接看 trace / 用 Playwright UI 调试，确认后再写入项目。'
          : '试跑失败：只改步骤 IR（定位器 / 等待 / 断言）。草稿和 trace 会保留，用户能打开看现场；如果是功能本身不符合预期，不要为了跑绿改断言。',
      });
    }

    return JSON.stringify({ error: `未知工具：${name}` });
  } catch (err) {
    return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
  }
}

/** 计划清单的纯文本版，探索提示词与前端展示共用一套措辞 */
export function formatPlan(plan?: UiPlanStep[]): string {
  if (!plan?.length) return '';
  return plan
    .map((step, index) => {
      const parts = [`${index + 1}. [${step.id}] ${step.action}`];
      if (step.target) parts.push(`目标：${step.target}`);
      if (step.url) parts.push(`url=${step.url}`);
      if (step.value) parts.push(`值=${step.value}`);
      if (step.locator) parts.push(`已绑定 ${formatLocator(step.locator)}`);
      return parts.join(' · ');
    })
    .join('\n');
}

/** 定位器的可读摘要，例如 role=button name="登录" */
export function formatLocator(locator?: UiTestLocator | null): string {
  if (!locator) return '';
  const nth = Number.isInteger(locator.nth) ? ` nth=${locator.nth}` : '';
  if (locator.kind === 'role') {
    return `role=${locator.role ?? ''}${locator.name ? ` name="${locator.name}"` : ''}${nth}`;
  }
  if (locator.kind === 'attr') return `[${locator.attr}="${locator.value ?? ''}"]${nth}`;
  if (locator.kind === 'testid') return `testid=${locator.value ?? ''}${nth}`;
  return `${locator.kind}="${locator.value ?? locator.name ?? ''}"${nth}`;
}

/** 目标语言在提示词里的写法 */
function languageLabel(target: UiTestTarget): string {
  return target === 'python'
    ? 'Python + pytest + playwright.sync_api'
    : 'TypeScript + @playwright/test';
}

/**
 * 用提示词管理里的模板替换占位符。
 * 未替换的占位符原样保留，方便用户看出自己写错了名字。
 * `{{kind}}` 是项目类型（「UI」/「接口」/「测试」），让同一份提示词能区分自动化范围。
 */
export function applyPromptVars(
  template: string,
  vars: { project: string; dir: string; language: string; plan: string; kind?: string },
): string {
  return template
    .replaceAll('{{project}}', vars.project)
    .replaceAll('{{dir}}', vars.dir)
    .replaceAll('{{language}}', vars.language)
    .replaceAll('{{plan}}', vars.plan)
    .replaceAll('{{kind}}', vars.kind || '未识别');
}

/** 探索纪律：有计划时不许乱开页面 / 硬闯验证码（自定义提示词也会拼上） */
const EXPLORE_DISCIPLINE = [
  '【探索纪律】',
  '- 有步骤计划时严格按顺序执行；只允许打开计划里 goto 写明的 url，禁止为绕过登录去猜别的路由。',
  '- 登录页出现验证码 / SSO / 2FA：停止反复填写与乱点，在回复里说明需要用户处理登录（手动登录或平台登录墙），不要自己硬闯。',
  '- 不要把 `${ENV_NAME}` 字面量填进输入框；需要账号时优先依赖已加载的登录态，否则等用户处理登录。',
  '- 目标是给计划中未绑定的步骤 probe 定位器并提交，不要偏离需求另开探索。',
].join('\n');

export function buildUiAgentSystemPrompt(
  project: UiAutoProject,
  target: UiTestTarget,
  plan?: UiPlanStep[],
  custom?: string,
  codeRules?: string,
  skeletonRules?: string,
): string {
  const planText = formatPlan(plan);
  // 提示词管理里有这份提示词就用它（占位符替换后整段作为 system prompt）
  if (custom?.trim()) {
    const main = applyPromptVars(custom.trim(), {
      project: project.name,
      dir: project.dir,
      language: languageLabel(target),
      plan: planText || '如果还没有计划：先调用 ui_plan_steps 列出计划，再开始探索。',
      kind: frameworkKindLabel(project.kind),
    });
    // 「项目骨架 / 生成代码」两段：目录与标签口径、出码与写入的工程约定，
    // 都是「生成」这一侧的规范，跟着探索阶段一起给模型（不参与新建项目）
    const rules = [String(skeletonRules ?? '').trim(), String(codeRules ?? '').trim()]
      .filter(Boolean)
      .join('\n\n');
    return [main, rules, EXPLORE_DISCIPLINE].filter(Boolean).join('\n\n');
  }
  // 兜底：提示词管理里没有这份文件时才会走到这里，只写最关键的几句
  return [
    '你是 UI 自动化测试工程师：用浏览器把流程点一遍，确认元素能唯一定位，再提交步骤。',
    `项目：${project.name}（${project.dir}），目标语言：${languageLabel(target)}。`,
    'ref 导航后失效要重新 snapshot；每个元素先用 ui_locator_probe 拿唯一定位器，再用 ui_test_set_steps 提交。',
    '探索阶段不要自己试跑；至少一条 expect 断言用户可见的结果；账号等占位值写成 ${ENV_NAME}。',
    planText ? `\n${planText}` : '',
    EXPLORE_DISCIPLINE,
    '最后用中文简短汇报。',
  ]
    .filter(Boolean)
    .join('\n');
}

/** 规划阶段：只做测试设计，不打开浏览器 */
export function buildUiPlanSystemPrompt(
  project: UiAutoProject,
  target: UiTestTarget,
  custom?: string,
): string {
  if (custom?.trim()) {
    return applyPromptVars(custom.trim(), {
      project: project.name,
      dir: project.dir,
      language: languageLabel(target),
      plan: '',
      kind: frameworkKindLabel(project.kind),
    });
  }
  // 兜底：提示词管理里没有这份文件时才会走到这里
  return [
    '你是测试设计师：只把需求拆成「动作 + 目标描述」的步骤计划，不打开浏览器、不写定位器。',
    `项目：${project.name}（${project.dir}），目标语言：${languageLabel(target)}。`,
    '只调用一次 ui_plan_steps；4~12 步，覆盖打开页面、前置、核心操作与至少一条结果断言。',
    '账号密码等写成 ${ENV_NAME}。',
  ].join('\n');
}

export function buildUiPlanUserPrompt(
  requirement: string,
  baseURL: string,
  target: UiTestTarget,
): string {
  return [
    '需求 / 流程：',
    requirement.trim(),
    '',
    baseURL ? `起始地址（baseURL）：${baseURL}` : '起始地址：从需求里判断，用相对路径。',
    `目标语言：${target === 'python' ? 'Python (pytest)' : 'TypeScript'}`,
    '',
    '请给出步骤计划。',
  ].join('\n');
}

export function buildUiAgentUserPrompt(
  requirement: string,
  baseURL: string,
  target: UiTestTarget,
  plan?: UiPlanStep[],
): string {
  return [
    '要自动化的流程 / 需求：',
    requirement.trim(),
    '',
    baseURL ? `起始地址（baseURL）：${baseURL}` : '起始地址：从需求里判断，用相对路径。',
    `目标语言：${target === 'python' ? 'Python (pytest)' : 'TypeScript'}`,
    plan?.length
      ? '\n已确认的步骤计划（必须严格按顺序执行，probe 时带上 stepId）：\n' + formatPlan(plan)
      : '',
    '',
    '请按计划开始：只打开计划中的页面，探索并确认元素、提交步骤；遇到验证码就停下等手动登录，不要改道打开其他页面。',
  ]
    .filter(Boolean)
    .join('\n');
}
