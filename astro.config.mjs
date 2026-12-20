// @ts-check
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';
import { lhMemoryPlugin } from './lh-plugins/lh-memory.mjs';
import { lhKbPlugin } from './lh-plugins/lh-kb.mjs';
import { lhBashPlugin } from './builtin/session/lh-bash.mjs';
import { lhFsPlugin } from './builtin/session/lh-fs.mjs';
import { lhSchedulePlugin } from './builtin/session/lh-schedule.mjs';
import { lhSpillPlugin } from './builtin/session/lh-spill.mjs';
import { lhWebPlugin } from './builtin/session/lh-web.mjs';
import { tbSessionRunsPlugin } from './builtin/session/session-runs.mjs';
import { lhSpacesPlugin } from './builtin/session/lh-spaces.mjs';
import { lhNavGroupsPlugin } from './builtin/session/lh-nav-groups.mjs';
import { lhTodosPlugin } from './lh-plugins/lh-todos.mjs';
import { lhTasksPlugin } from './lh-plugins/lh-tasks.mjs';
import { lhPmPlugin } from './lh-plugins/lh-pm.mjs';
import { lhLifePlugin } from './lh-plugins/lh-life.mjs';
import { lhReportsPlugin } from './lh-plugins/lh-reports.mjs';
import { lhStatsPlugin } from './lh-plugins/lh-stats.mjs';
import { lhUiautoPlugin } from './lh-plugins/lh-uiauto.mjs';
import { lhApiTestingPlugin } from './lh-plugins/lh-api-testing.mjs';
import { lhPerfTestingPlugin } from './lh-plugins/lh-perf-testing.mjs';
import { lhQualityGatesPlugin } from './lh-plugins/lh-quality-gates.mjs';
import { lhCredentialGovernancePlugin } from './lh-plugins/lh-credential-governance.mjs';
import { lhAssetVersionsPlugin } from './lh-plugins/lh-asset-versions.mjs';
import { lhReqAnalysisPlugin } from './lh-plugins/lh-req-analysis.mjs';
import { lhReqBreakdownLibraryPlugin } from './lh-plugins/lh-req-breakdown-library.mjs';
import { lhBusinessMapPlugin } from './lh-plugins/lh-business-map.mjs';
import { lhDefectSubmitPlugin } from './lh-plugins/lh-defect-submit.mjs';
import { lhCaseDesignPlugin } from './lh-plugins/lh-case-design.mjs';
import { lhCaseExecutionPlugin } from './lh-plugins/lh-case-execution.mjs';
import { lhCaseAutomationPlugin } from './lh-plugins/lh-case-automation.mjs';
import { lhStoryReviewPlugin } from './lh-plugins/lh-story-review.mjs';
import { lhTestPointsPlugin } from './lh-plugins/lh-test-points.mjs';
import { lhCaseBlindspotPlugin, lhCaseReviewPlugin } from './lh-plugins/lh-case-review.mjs';
import { lhTestReportReviewPlugin } from './lh-plugins/test-report-review.mjs';
import { lhUpdatePlugin } from './lh-plugins/lh-update.mjs';
import { lhConfigPlugin } from './lh-plugins/lh-config.mjs';
import { lhModelGatewayPlugin } from './lh-plugins/lh-model-gateway.mjs';
import { lhResourcesPlugin } from './lh-plugins/lh-resources.mjs';
import { lhAttachPlugin } from './lh-plugins/lh-attach.mjs';
import { lhMcpPlugin } from './lh-plugins/lh-mcp.mjs';
import { lhOraclePlugin } from './lh-plugins/lh-oracle.mjs';
import { lhQueuePlugin } from './lh-plugins/lh-queue.mjs';
import {
  lhCasesPlugin,
  lhKnowledgePlugin,
  lhRequirementsPlugin,
  lhTemplatesPlugin,
  lhTestReportsPlugin,
} from './lh-plugins/lh-project-docs.mjs';
import { prepareSpacesRoot } from './cli/data-root.mjs';
import { resolveRuntimeSpacesRoot } from './cli/user-config.mjs';

const PROJECT_ROOT = path.dirname(fileURLToPath(import.meta.url));

// 开发池根：config.devDataRoot → dataRoot → 仓库根。铺骨架保证内容集合目录存在。
const DEV_SPACES_ROOT = resolveRuntimeSpacesRoot({
  role: 'dev',
  fallback: PROJECT_ROOT,
}).dataRoot;
prepareSpacesRoot(DEV_SPACES_ROOT || PROJECT_ROOT);

// BASE_PATH 由 GitHub Actions 注入为 /<仓库名>（项目站点子路径），
// 本地开发不设置，默认 '/'
export default defineConfig({
  output: 'static',
  base: process.env.BASE_PATH ?? '/',
  /** 开发环境固定 IPv4，避免只监听 [::1] 导致 127.0.0.1 / 回环工具失败 */
  server: {
    host: '127.0.0.1',
    port: 4321,
  },
  /** 开发环境右下角 Astro 工具条（审计/设置等） */
  devToolbar: { enabled: false },
  /** 站内链接悬停预取，配合 ClientRouter 减少「每次整页重载」感 */
  prefetch: {
    prefetchAll: true,
    defaultStrategy: 'hover',
  },
  integrations: [react()],
  vite: {
    server: {
      watch: {
        // 业务内容目录由库页 API 自刷新；监听它们会在增删文件时整页 HMR
        ignored: [
          '**/AGENTS.md',
          '**/AGENTS.local.md',
          '**/CLAUDE.md',
          '**/CLAUDE.local.md',
          '**/空间池/**',
          '**/公共空间/**',
          '**/.lantern/**',
          '**/.tb/**',
          '**/.local/**',
          '**/用例管理/**',
          '**/知识库管理/**',
          '**/提示词管理/**',
          '**/需求文档库/**',
          '**/测试模板库/**',
          '**/报告管理/**',
        ],
      },
    },
    plugins: [
      lhQueuePlugin(),
      lhApiTestingPlugin(),
      lhPerfTestingPlugin(),
      lhQualityGatesPlugin(),
      lhCredentialGovernancePlugin(),
      lhAssetVersionsPlugin(),
      lhOraclePlugin(),
      tailwindcss(),
      tbSessionRunsPlugin(),
      // 数据空间上下文必须最先初始化，其余插件靠它取当前数据根
      lhSpacesPlugin(),
      lhTodosPlugin(),
      lhTasksPlugin(),
      lhPmPlugin(),
      lhLifePlugin(),
      lhReportsPlugin(),
      lhStatsPlugin(),
      lhUiautoPlugin(),
      lhReqAnalysisPlugin(),
      lhReqBreakdownLibraryPlugin(),
      lhBusinessMapPlugin(),
      lhDefectSubmitPlugin(),
      lhCaseExecutionPlugin(),
      lhCaseDesignPlugin(),
      lhCaseAutomationPlugin(),
      lhStoryReviewPlugin(),
      lhTestPointsPlugin(),
      lhCaseReviewPlugin(),
      lhCaseBlindspotPlugin(),
      lhTestReportReviewPlugin(),
      lhUpdatePlugin(),
      lhNavGroupsPlugin(),
      lhConfigPlugin(),
      lhModelGatewayPlugin(),
      lhResourcesPlugin(),
      lhAttachPlugin(),
      lhMcpPlugin(),
      lhMemoryPlugin(),
      lhKbPlugin(),
      lhFsPlugin(),
      lhBashPlugin(),
      lhSchedulePlugin(),
      lhSpillPlugin(),
      lhWebPlugin(),
      lhRequirementsPlugin(),
      lhCasesPlugin(),
      lhTemplatesPlugin(),
      lhTestReportsPlugin(),
      lhKnowledgePlugin(),
    ],
  },
  markdown: {
    shikiConfig: {
      theme: 'github-light',
    },
  },
});
