/**
 * 本地一体服务：静态 dist + 现有 Vite 本地中间件（/__tb_*）。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import connect from 'connect';
import sirv from 'sirv';

import { lhConfigPlugin } from '../lh-plugins/lh-config.mjs';
import { lhModelGatewayPlugin } from '../lh-plugins/lh-model-gateway.mjs';
import { lhBashPlugin } from '../builtin/session/lh-bash.mjs';
import { lhFsPlugin } from '../builtin/session/lh-fs.mjs';
import { lhSchedulePlugin } from '../builtin/session/lh-schedule.mjs';
import { lhSpillPlugin } from '../builtin/session/lh-spill.mjs';
import { lhKbPlugin } from '../lh-plugins/lh-kb.mjs';
import { lhMemoryPlugin } from '../lh-plugins/lh-memory.mjs';
import { lhResourcesPlugin } from '../lh-plugins/lh-resources.mjs';
import { lhAttachPlugin } from '../lh-plugins/lh-attach.mjs';
import { lhMcpPlugin } from '../lh-plugins/lh-mcp.mjs';
import { lhOraclePlugin } from '../lh-plugins/lh-oracle.mjs';
import { lhQueuePlugin, stopAllLocalQueueWorkers } from '../lh-plugins/lh-queue.mjs';
import { lhTodosPlugin } from '../lh-plugins/lh-todos.mjs';
import { lhTasksPlugin } from '../lh-plugins/lh-tasks.mjs';
import { lhPmPlugin } from '../lh-plugins/lh-pm.mjs';
import { lhLifePlugin } from '../lh-plugins/lh-life.mjs';
import { lhReportsPlugin } from '../lh-plugins/lh-reports.mjs';
import { lhStatsPlugin } from '../lh-plugins/lh-stats.mjs';
import { lhUiautoPlugin } from '../lh-plugins/lh-uiauto.mjs';
import { lhApiTestingPlugin } from '../lh-plugins/lh-api-testing.mjs';
import { lhPerfTestingPlugin } from '../lh-plugins/lh-perf-testing.mjs';
import { lhQualityGatesPlugin } from '../lh-plugins/lh-quality-gates.mjs';
import { lhCredentialGovernancePlugin } from '../lh-plugins/lh-credential-governance.mjs';
import { lhAssetVersionsPlugin } from '../lh-plugins/lh-asset-versions.mjs';
import { lhReqAnalysisPlugin } from '../lh-plugins/lh-req-analysis.mjs';
import { lhReqBreakdownLibraryPlugin } from '../lh-plugins/lh-req-breakdown-library.mjs';
import { lhBusinessMapPlugin } from '../lh-plugins/lh-business-map.mjs';
import { lhDefectSubmitPlugin } from '../lh-plugins/lh-defect-submit.mjs';
import { lhCaseDesignPlugin } from '../lh-plugins/lh-case-design.mjs';
import { lhCaseExecutionPlugin } from '../lh-plugins/lh-case-execution.mjs';
import { lhCaseAutomationPlugin } from '../lh-plugins/lh-case-automation.mjs';
import { stopAllTriggerSchedulers } from '../lh-plugins/case-automation/triggers.mjs';
import { lhStoryReviewPlugin } from '../lh-plugins/lh-story-review.mjs';
import { lhTestPointsPlugin } from '../lh-plugins/lh-test-points.mjs';
import { lhCaseBlindspotPlugin, lhCaseReviewPlugin } from '../lh-plugins/lh-case-review.mjs';
import { lhTestReportReviewPlugin } from '../lh-plugins/test-report-review.mjs';
import { lhUpdatePlugin } from '../lh-plugins/lh-update.mjs';
import { lhWebPlugin } from '../builtin/session/lh-web.mjs';
import { tbSessionRunsPlugin } from '../builtin/session/session-runs.mjs';
import { lhSpacesPlugin } from '../builtin/session/lh-spaces.mjs';
import { lhNavGroupsPlugin } from '../builtin/session/lh-nav-groups.mjs';
import { ensureSpaceContext, getDataRoot } from '../builtin/session/space-context.mjs';
import { prepareSpacesRoot } from './data-root.mjs';
import {
  lhCasesPlugin,
  lhKnowledgePlugin,
  lhRequirementsPlugin,
  lhTemplatesPlugin,
  lhTestReportsPlugin,
} from '../lh-plugins/lh-project-docs.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
export const DIST_DIR = path.join(PKG_ROOT, 'dist');

// 数据根初始化已抽到 `cli/data-root.mjs`（lh-spaces 插件也要用，避免循环依赖）；
// 这里继续对外导出，保持既有调用方不受影响。
export { prepareSpacesRoot, prepareSpaceDir } from './data-root.mjs';

function attachPlugins(app, dataRoot) {
  // 数据空间上下文：所有插件通过 getDataRoot() 惰性取根，切换空间无需重启
  ensureSpaceContext(dataRoot);
  const fakeServer = {
    config: { root: dataRoot },
    middlewares: app,
  };
  const plugins = [
    lhQueuePlugin(),
    lhApiTestingPlugin(),
    lhPerfTestingPlugin(),
    lhQualityGatesPlugin(),
    lhCredentialGovernancePlugin(),
    lhAssetVersionsPlugin(),
    lhOraclePlugin(),
    tbSessionRunsPlugin(),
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
    lhCaseAutomationPlugin(),
    lhCaseDesignPlugin(),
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
  ];
  for (const plugin of plugins) {
    if (typeof plugin.configureServer === 'function') {
      plugin.configureServer(fakeServer);
    }
  }
}

/**
 * @param {{ dataRoot: string, host?: string, port?: number }} opts
 * `opts.dataRoot` 是池根（lantern 记住的数据目录）：公共空间在 `<池根>/公共空间`。
 * @returns {Promise<{ url: string, server: http.Server, dataRoot: string, spacesRoot: string }>}
 *   dataRoot 为当前生效的空间目录；spacesRoot 为池根（重启时要带回去，否则会掉到默认目录）
 */
export function startLocalServer(opts) {
  const spacesRoot = prepareSpacesRoot(opts.dataRoot);
  const host = opts.host ?? '127.0.0.1';
  const port = Number(opts.port) || 4321;

  if (!fs.existsSync(DIST_DIR) || !fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error(
      `未找到构建产物 dist/。请先在仓库执行 pnpm build，或重新安装 lantern-harness 包。\n路径：${DIST_DIR}`,
    );
  }

  const app = connect();
  attachPlugins(app, spacesRoot);

  const staticHandler = sirv(DIST_DIR, {
    dev: false,
    etag: true,
    single: false,
    setHeaders(res, pathname) {
      // 构建产物的文件名带内容哈希，可以长缓存；
      // HTML 必须每次回源校验，否则升级后浏览器仍用旧文档，
      // 而旧文档引用的 /_astro 旧哈希文件已被删掉，页面就会白屏 / 不渲染。
      if (pathname.startsWith('/_astro/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      }
    },
  });
  app.use((req, res, next) => {
    // API 未命中时走静态；sirv 404 时 next
    staticHandler(req, res, next);
  });
  app.use((_req, res) => {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not Found');
  });

  const server = http.createServer(app);
  server.once('close', () => {
    void stopAllLocalQueueWorkers({ abortInFlight: true });
    stopAllTriggerSchedulers();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const url = `http://${host}:${port}/`;
      resolve({ url, server, dataRoot: getDataRoot(), spacesRoot });
    });
  });
}
