#!/usr/bin/env node
/**
 * lantern CLI：数据空间 init + 本地服务启停 / 版本与排障。
 *
 * 用法见 `lantern help`。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  installFailureDetail,
  runPackageManagerSync,
} from '../builtin/session/package-manager-process.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { stdin as input, stdout as output } from 'node:process';
import { nativePickDirectory } from '../builtin/session/lh-fs.mjs';
import { runAcpServer } from './acp-server.mjs';
import { headlessAsk, loadHeadlessSettings } from './headless.mjs';
import { runJsonRpcServer } from './jsonrpc-server.mjs';
import { runLanternMcpServer } from './mcp-server.mjs';
import { displaySpacePath, publicSpacePath } from '../builtin/session/space-layout.mjs';
import {
  detachedCwd,
  detectInstallMode,
  proxyEnv,
  resolveGlobalRoot,
  resolvePackageManager,
  waitForUpdateStopHandoff,
  writeUpdateStatus,
  updateLogHint,
} from '../builtin/session/update-check.mjs';
import { prepareSpaceDir, prepareSpacesRoot, startLocalServer } from './server.mjs';
import {
  clearDataRootFromConfig,
  clearDevDataRootFromConfig,
  clearRunState,
  ensureLogFile,
  getConfigPath,
  getLogPath,
  isPidAlive,
  loadRunState,
  loadUserConfig,
  normalizeDataRootScope,
  printDataRootUnavailable,
  resolveConfiguredDataRoot,
  resolveRuntimeSpacesRoot,
  saveDataRootForScope,
  saveRunState,
  saveUserConfig,
} from './user-config.mjs';
import {
  copySpace,
  createSpace,
  discoverSpaces,
  exportSpaceToZip,
  forgetRegistryRoot,
  importSpaceFromZip,
  listSpaces,
  PUBLIC_SPACE_LABEL,
  removeSpace,
  renameSpace,
  resolveSpace,
  setActiveSpace,
  setRegistryRoot,
} from './spaces.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const PKG_JSON = path.join(PKG_ROOT, 'package.json');
const CLI_PATH = path.join(__dirname, 'lantern.mjs');
const APP_NAME = 'Lantern Harness';
const PKG_NAME = (() => {
  try {
    return JSON.parse(fs.readFileSync(PKG_JSON, 'utf8')).name || 'lantern-harness';
  } catch {
    return 'lantern-harness';
  }
})();

function readPkgVersion() {
  try {
    return JSON.parse(fs.readFileSync(PKG_JSON, 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** 是否运行在 npx 临时缓存里（形如 ~/.npm/_npx/<hash>/…），此时本机还没有 lantern 命令 */
function isNpxRun() {
  return __dirname.split(path.sep).includes('_npx');
}

/** 优先 pnpm（可直接用于全局安装时）；否则回退 npm */
function getPackageManager() {
  return resolvePackageManager(PKG_ROOT);
}

/** 全局安装 / 卸载 / 查询版本列表的 argv（pnpm 与 npm 子命令不同） */
function pmGlobalArgs(pm, action, target) {
  if (pm === 'pnpm') {
    if (action === 'install') return ['add', '-g', target];
    if (action === 'uninstall') return ['remove', '-g', target];
    return ['view', target, 'versions', '--json'];
  }
  if (action === 'install') return ['i', '-g', target];
  if (action === 'uninstall') return ['uninstall', '-g', target];
  return ['view', target, 'versions', '--json'];
}

/**
 * 裸跑 `lantern`（无子命令）且来自 npx 时：先把全局命令装上，
 * 之后 `lantern init` / `lantern web` 才可用。
 */
function installGlobalCli() {
  const pm = getPackageManager();
  console.log('');
  console.log('正在安装全局命令 lantern');
  const r = runPackageManagerSync(pm, pmGlobalArgs(pm, 'install', PKG_NAME), {
    stdio: 'inherit',
    pkgRoot: PKG_ROOT,
  });
  if (r.status !== 0) {
    console.error('');
    console.error('✗ 全局安装失败（可能需要管理员权限）。');
    console.error(`请手动执行后重试：${pm} ${pmGlobalArgs(pm, 'install', PKG_NAME).join(' ')}`);
    process.exit(1);
  }
  console.log('✓ 安装完成。');
  console.log('');
  console.log('下一步：');
  console.log('  lantern init     选择并记住数据空间');
  console.log('  lantern web      启动本地 Web 服务');
  console.log('');
}

function printHelp() {
  console.log(`${APP_NAME} · lantern

用法:
  lantern init              选择并记住数据空间池根
  lantern init --scope=both 同时写入产品与本地开发池根（默认）
  lantern init --scope=web  仅产品（lantern web / npx）
  lantern init --scope=dev  仅本地开发（pnpm dev）
  lantern web [--port <端口>]  后台启动本地 Web 服务
  lantern stop              停止服务
  lantern restart [--port <端口>]  重启服务
  lantern status            运行状态、端口、产品/开发池根
  lantern open              在浏览器中打开工作台
  lantern path              显示产品池根路径
  lantern config            显示配置文件地址
  lantern logs              查看服务日志
  lantern doctor            检查运行环境与配置
  lantern help              显示本帮助
  lantern version           显示当前版本号
  lantern list              显示可用版本列表
  lantern update            更新到最新版本（自动重启在跑的服务）
  lantern update <版本>     更新到指定版本（自动重启在跑的服务）
  lantern uninstall         卸载本机 lantern（保留数据空间）
  lantern wipe              删除当前产品池根目录（需确认）

数据空间:
  lantern space list        列出全部数据空间与当前项
  lantern space add <名称>  新建数据空间（--use 顺带设为当前）
  lantern space use <名称>  切换当前数据空间（重启服务后生效）
  lantern space rename <旧> <新>   重命名数据空间
  lantern space copy <源> <新名称> 复制数据空间（含全部内容）
  lantern space rm <名称>   仅从列表移除（--purge --yes 连数据删除）
  lantern space export <名称> [输出.zip] [--content-only]  导出为 zip
  lantern space import <file.zip> [新名称] 从 zip 导入
  lantern space discover    扫描托管目录，纳入带 .lantern/space.json 清单的空间文件夹
                           （--parent <目录> 指定要扫描的目录）
                           其它文件夹会列为候选；--adopt <文件夹名> 确认纳入
                           （只登记进列表，不写入元数据，内容保持原样）

进阶:
  lantern ask <提示词>      无界面单轮问答（可选 --access / --tools）
  lantern rpc               以 stdio JSON-RPC 暴露本地问答能力
  lantern acp               以 ACP 子集供外部编排驱动无 UI Agent
  lantern mcp [--url <地址>] [--port <端口>]  以 stdio MCP 向 Codex 暴露 Lantern 能力

说明:
  首次请执行 lantern init；产品服务读 dataRoot，pnpm dev 读 devDataRoot
  （未单独配置时回退 dataRoot）。两边路径相同则共用同一份数据。
  若池根被移动/重命名/删除，请重新 lantern init（可加 --scope）。
`);
}

async function promptDataRoot() {
  const cwd = process.cwd();
  const rl = readline.createInterface({ input, output });
  try {
    console.log('');
    console.log('选择数据目录：');
    console.log('  1) 打开系统文件夹选择器');
    console.log(`  2) 当前目录（当前终端所在位置）  ${cwd}`);
    console.log('  3) 自定义路径（手输）');
    const ans = (await rl.question('请输入 1 / 2 / 3（默认 1）：')).trim() || '1';
    if (ans === '2') return cwd;
    if (ans === '3') {
      const raw = (await rl.question('请输入绝对或相对路径：')).trim();
      if (!raw) throw new Error('未输入路径');
      return path.resolve(cwd, raw);
    }
    if (!process.stdin.isTTY) {
      throw new Error('非交互环境无法打开文件夹选择器，请使用选项 2 / 3 或在终端中执行');
    }
    const picked = await nativePickDirectory();
    if (!picked) throw new Error('已取消选择文件夹');
    return path.resolve(picked);
  } finally {
    rl.close();
  }
}

/** @param {string | null | undefined} dirOverride */
function requireDataRoot(dirOverride) {
  const result = resolveRuntimeSpacesRoot({
    role: 'web',
    dir: dirOverride,
    mkdir: Boolean(dirOverride),
  });
  if (!result.ok) {
    printDataRootUnavailable(result);
    process.exit(1);
  }
  // 注册表按池根分区：换过数据空间后，只认这个目录下的空间
  setRegistryRoot(result.dataRoot);
  return result.dataRoot;
}

/**
 * @param {string | null | undefined} scopeFlag
 * @returns {Promise<'both'|'web'|'dev'>}
 */
async function promptOrResolveScope(scopeFlag) {
  const fromFlag = scopeFlag ? normalizeDataRootScope(scopeFlag) : null;
  if (fromFlag) return fromFlag;
  if (scopeFlag) {
    throw new Error(`未知 --scope：${scopeFlag}（可用 both / web / dev）`);
  }
  if (!process.stdin.isTTY) return 'both';
  const rl = readline.createInterface({ input, output });
  try {
    console.log('');
    console.log('此池根用于：');
    console.log('  1) 仅产品（lantern web / npx）');
    console.log('  2) 仅本地开发（pnpm dev）');
    console.log('  3) 两者（路径相同则共用数据）');
    const ans = (await rl.question('请输入 1 / 2 / 3（默认 3）：')).trim() || '3';
    const scope = normalizeDataRootScope(ans);
    if (!scope) throw new Error('请输入 1 / 2 / 3');
    return scope;
  } finally {
    rl.close();
  }
}

function getServerOpts() {
  const cfg = loadUserConfig();
  return {
    host: cfg.host || '127.0.0.1',
    port: Number(cfg.port) || 4321,
  };
}

function getAliveRun() {
  const state = loadRunState();
  if (!state?.pid || !isPidAlive(state.pid)) {
    if (state) clearRunState();
    return null;
  }
  return state;
}

/** @param {{ scope?: string|null }} [opts] */
async function cmdInit(opts = {}) {
  const spacesRoot = await promptDataRoot();
  if (!fs.existsSync(spacesRoot)) {
    fs.mkdirSync(spacesRoot, { recursive: true });
  }
  const scope = await promptOrResolveScope(opts.scope);
  prepareSpacesRoot(spacesRoot);
  saveDataRootForScope(spacesRoot, scope, { host: '127.0.0.1', port: 4321 });
  // 换数据目录后注册表要按新池根分区，别把上一个目录的空间与激活项带过来
  setRegistryRoot(spacesRoot);
  const cfg = loadUserConfig();
  console.log('');
  console.log('数据目录已关联：');
  console.log(`  ${spacesRoot}`);
  console.log(
    `  作用域：${scope === 'both' ? '产品 + 本地开发' : scope === 'web' ? '仅产品' : '仅本地开发'}`,
  );
  if (cfg.dataRoot) console.log(`  产品池根：${cfg.dataRoot}`);
  if (cfg.devDataRoot) console.log(`  开发池根：${cfg.devDataRoot}`);
  console.log(`  公共空间：${displaySpacePath(publicSpacePath(spacesRoot), spacesRoot)}`);
  console.log(`  配置：${getConfigPath()}`);
  printInitNextSteps(scope);
  console.log('');
}

/** 当前 CLI 从哪启动：npx 缓存 / 源码仓库 / 全局安装 */
function detectCliContext() {
  if (isNpxRun()) return 'npx';
  try {
    const pkg = JSON.parse(fs.readFileSync(PKG_JSON, 'utf8'));
    if (
      pkg?.name === 'lantern-harness' &&
      (fs.existsSync(path.join(PKG_ROOT, '.git')) ||
        fs.existsSync(path.join(PKG_ROOT, 'pnpm-lock.yaml')))
    ) {
      return 'source';
    }
  } catch {
    /* ignore */
  }
  try {
    const cwdPkg = path.join(process.cwd(), 'package.json');
    if (fs.existsSync(cwdPkg)) {
      const pkg = JSON.parse(fs.readFileSync(cwdPkg, 'utf8'));
      if (pkg?.name === 'lantern-harness') return 'source';
    }
  } catch {
    /* ignore */
  }
  return 'global';
}

/**
 * 按 init 作用域 + 启动环境提示下一步命令。
 * @param {'both'|'web'|'dev'} scope
 */
function printInitNextSteps(scope) {
  const ctx = detectCliContext();
  const wantWeb = scope === 'web' || scope === 'both';
  const wantDev = scope === 'dev' || scope === 'both';
  /** @type {string[]} */
  const lines = [];

  if (wantWeb) {
    if (ctx === 'npx') {
      lines.push('lantern web          # 全局 lantern 已安装时启动产品服务');
    } else if (ctx === 'source') {
      lines.push('lantern web          # 全局命令');
      lines.push('pnpm start           # 或在本仓库前台跑产品服务');
    } else {
      lines.push('lantern web');
    }
  }
  if (wantDev) {
    if (ctx === 'source') {
      lines.push('pnpm dev             # 本地开发（读开发池根）');
    } else {
      lines.push('pnpm dev             # 需在源码仓库目录执行');
    }
  }

  console.log('接下来可执行：');
  for (const line of lines) console.log(`  ${line}`);
}

function normalizePort(value) {
  if (value == null || value === '') return null;
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

async function runForegroundServer(dataRoot, requestedPort = null) {
  const { host, port: configuredPort } = getServerOpts();
  const port = normalizePort(requestedPort) ?? configuredPort;
  const {
    url,
    server,
    dataRoot: root,
    spacesRoot,
  } = await startLocalServer({ dataRoot, host, port });
  saveRunState({
    pid: process.pid,
    url,
    host,
    port,
    dataRoot: root,
    // 池根单独记：更新重启时用它还原 `--dir`，避免掉回默认数据目录
    spacesRoot,
  });
  const shutdown = () => {
    clearRunState();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  console.log('');
  console.log(`Lantern Harness v${readPkgVersion()} 已启动`);
  console.log(`  地址：${url}`);
  console.log(`  当前空间：${root}`);
  console.log('  按 Ctrl+C 停止');
  console.log('');
}

function cmdStart({ foreground = false, dir = null, soft = false, port = null } = {}) {
  const dataRoot = requireDataRoot(dir);
  const requestedPort = normalizePort(port);
  const alive = getAliveRun();
  if (alive) {
    console.log(`服务已在运行（pid ${alive.pid}）`);
    console.log(`  地址：${alive.url}`);
    console.log(`  当前空间：${alive.dataRoot}`);
    if (requestedPort && Number(alive.port) !== requestedPort) {
      console.log(
        `  要切换到端口 ${requestedPort}，请先执行：lantern restart --port ${requestedPort}`,
      );
    }
    return true;
  }

  if (requestedPort) saveUserConfig({ port: requestedPort });

  if (foreground) {
    return runForegroundServer(dataRoot, requestedPort);
  }

  const logPath = ensureLogFile();
  const out = fs.openSync(logPath, 'a');
  const childArgs = [CLI_PATH, 'web', '--foreground'];
  if (dir) childArgs.push('--dir', dataRoot);
  if (requestedPort) childArgs.push('--port', String(requestedPort));
  const child = spawn(process.execPath, childArgs, {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', out, out],
    env: { ...process.env },
    cwd: PKG_ROOT,
  });
  child.unref();
  fs.closeSync(out);

  const sleepSync = (ms) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  };
  // 等待子进程写入 run.json
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    sleepSync(150);
    const state = getAliveRun();
    if (state) {
      console.log('');
      console.log(`Lantern Harness v${readPkgVersion()} 已在后台启动`);
      console.log(`  地址：${state.url}`);
      console.log(`  当前空间：${state.dataRoot}`);
      console.log('  停止：lantern stop');
      console.log('  更新：lantern update');
      console.log('  更多命令：lantern help');
      console.log('');
      return true;
    }
  }
  const state = getAliveRun();
  if (state) {
    console.log(`Lantern Harness v${readPkgVersion()} 已启动：${state.url}`);
    return true;
  }
  console.error('启动超时或失败，请查看日志：');
  console.error(`  ${logPath}`);
  console.error('或前台排查：lantern web --foreground');
  if (soft) return false;
  process.exit(1);
}

/** 轮询等 run.json 出现（新服务写完才开始监听）；超时返回 null */
function waitForAliveRun(deadlineMs = 8000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    const state = getAliveRun();
    if (state) return state;
  }
  return null;
}

function cmdStop() {
  const state = loadRunState();
  if (!state?.pid) {
    console.log('当前没有在运行的服务。');
    return;
  }
  if (!isPidAlive(state.pid)) {
    clearRunState();
    console.log('服务未在运行（已清理状态）。');
    return;
  }
  try {
    process.kill(state.pid, 'SIGTERM');
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && isPidAlive(state.pid)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  if (isPidAlive(state.pid)) {
    try {
      process.kill(state.pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
  }
  clearRunState();
  console.log('服务已停止。');
}

async function cmdRestart(port = null) {
  const previous = getAliveRun();
  const targetPort = normalizePort(port) ?? normalizePort(previous?.port);
  cmdStop();
  await new Promise((r) => setTimeout(r, 300));
  cmdStart({ foreground: false, port: targetPort });
}

function cmdStatus() {
  const cfg = loadUserConfig();
  const web = resolveRuntimeSpacesRoot({ role: 'web' });
  const dev = resolveRuntimeSpacesRoot({ role: 'dev', fallback: PKG_ROOT });
  const run = getAliveRun();
  console.log(`版本：${readPkgVersion()}`);
  console.log(`配置：${getConfigPath()}`);
  if (!web.ok) {
    if (web.reason === 'missing_config') {
      console.log('产品池根：未配置');
      console.log('  → 请使用 lantern init 初始化或选择已有数据空间');
    } else {
      console.log(`产品池根：不可用（${web.dataRoot}）`);
      console.log('  → 请重新 lantern init：初始化或选择已有数据空间');
    }
  } else {
    console.log(`产品池根：${web.dataRoot}`);
  }
  if (cfg.devDataRoot) {
    console.log(
      `开发池根：${cfg.devDataRoot}${dev.ok && dev.source === 'fallback' ? '（不可用，dev 将回退仓库根）' : ''}`,
    );
  } else if (web.ok) {
    console.log(`开发池根：未单独配置（回退产品池根）`);
  } else {
    console.log(`开发池根：未配置（pnpm dev 回退仓库根）`);
  }
  if (web.ok && cfg.devDataRoot && path.resolve(cfg.devDataRoot) === path.resolve(web.dataRoot)) {
    console.log('池根关系：产品与开发相同（共用数据）');
  } else if (cfg.devDataRoot && web.ok) {
    console.log('池根关系：产品与开发不同');
  }
  console.log(`监听：${cfg.host || '127.0.0.1'}:${Number(cfg.port) || 4321}`);
  if (run) {
    console.log(`状态：运行中（pid ${run.pid}）`);
    console.log(`地址：${run.url}`);
    console.log(`当前空间：${run.dataRoot}`);
  } else {
    console.log('状态：未运行');
  }
}

function cmdOpen() {
  const run = getAliveRun();
  const { host, port } = getServerOpts();
  const url = run?.url || `http://${host}:${port}/`;
  if (!run) {
    console.error('服务未运行。请先执行：lantern web');
    process.exit(1);
  }
  const platform = process.platform;
  let r;
  if (platform === 'darwin') r = spawnSync('open', [url], { stdio: 'inherit' });
  else if (platform === 'win32')
    r = spawnSync('cmd', ['/c', 'start', '', url], { stdio: 'inherit', windowsHide: true });
  else r = spawnSync('xdg-open', [url], { stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`无法自动打开浏览器，请手动访问：${url}`);
    process.exit(1);
  }
  console.log(`已打开：${url}`);
}

function cmdPath() {
  console.log(requireDataRoot());
}

function cmdConfig() {
  console.log(getConfigPath());
}

function cmdLogs() {
  const logPath = getLogPath();
  if (!fs.existsSync(logPath)) {
    console.log(`尚无日志文件：${logPath}`);
    return;
  }
  const text = fs.readFileSync(logPath, 'utf8');
  const lines = text.split('\n');
  const tail = lines.slice(Math.max(0, lines.length - 80)).join('\n');
  console.log(`日志：${logPath}`);
  console.log('---');
  process.stdout.write(tail.endsWith('\n') ? tail : `${tail}\n`);
}

function cmdDoctor() {
  const issues = [];
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 20) {
    issues.push(`Node.js 版本过低（当前 ${process.version}，需要 >= 20）`);
  } else {
    console.log(`✓ Node.js ${process.version}`);
  }

  const distIndex = path.join(PKG_ROOT, 'dist', 'index.html');
  if (!fs.existsSync(distIndex)) {
    issues.push(`缺少构建产物：${distIndex}（请 pnpm build 或重装包）`);
  } else {
    console.log(`✓ dist 就绪`);
  }

  console.log(
    `✓ 配置文件 ${getConfigPath()}${fs.existsSync(getConfigPath()) ? '' : '（尚未创建）'}`,
  );

  const resolved = resolveConfiguredDataRoot();
  if (!resolved.ok) {
    if (resolved.reason === 'missing_config') {
      issues.push('未初始化数据空间（请使用 lantern init 初始化或选择已有数据空间）');
    } else {
      issues.push(
        `数据空间不可用：${resolved.dataRoot}（请重新 lantern init：初始化或选择已有数据空间）`,
      );
    }
  } else {
    console.log(`✓ 数据空间 ${resolved.dataRoot}`);
  }

  const run = getAliveRun();
  console.log(run ? `✓ 服务运行中 ${run.url}` : '· 服务未运行');

  if (issues.length) {
    console.log('');
    console.log('发现问题：');
    for (const m of issues) console.log(`  - ${m}`);
    process.exit(1);
  }
  console.log('');
  console.log('环境检查通过。');
}

function cmdVersion() {
  console.log(readPkgVersion());
}

function cmdList() {
  const pm = getPackageManager();
  const r = runPackageManagerSync(pm, pmGlobalArgs(pm, 'list', PKG_NAME), {
    encoding: 'utf8',
    pkgRoot: PKG_ROOT,
  });
  if (r.status !== 0) {
    console.error(r.stderr || r.stdout || '无法查询版本列表');
    process.exit(1);
  }
  let versions;
  try {
    versions = JSON.parse(r.stdout);
  } catch {
    console.error('解析版本列表失败');
    process.exit(1);
  }
  const list = Array.isArray(versions) ? versions : [versions];
  const current = readPkgVersion();
  for (const v of list) {
    console.log(v === current ? `${v}  (current)` : v);
  }
}

function parseNpmPackResult(stdout) {
  const text = String(stdout || '').trim();
  const starts = [text.indexOf('['), text.indexOf('{')].filter((index) => index >= 0);
  if (!starts.length) throw new Error('npm pack 没有返回 JSON');
  const start = Math.min(...starts);
  const end = text.lastIndexOf(text[start] === '[' ? ']' : '}');
  if (end < start) throw new Error('npm pack 返回的 JSON 不完整');
  const parsed = JSON.parse(text.slice(start, end + 1));
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!entry || typeof entry !== 'object' || !entry.filename || !entry.version) {
    throw new Error('npm pack 返回内容缺少文件名或版本号');
  }
  return entry;
}

function tarballDigests(file) {
  const data = fs.readFileSync(file);
  return {
    integrity: `sha512-${createHash('sha512').update(data).digest('base64')}`,
    shasum: createHash('sha1').update(data).digest('hex'),
  };
}

/** 后台下载并校验更新包；期间不停止当前服务。 */
function downloadUpdateTarball(spec, version) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-update-'));
  try {
    const result = runPackageManagerSync(
      'npm',
      ['pack', spec, '--pack-destination', dir, '--json'],
      {
        encoding: 'utf8',
        cwd: detachedCwd(),
        env: { ...process.env, ...proxyEnv() },
        pkgRoot: PKG_ROOT,
      },
    );
    if (result.status !== 0) {
      const detail = String(result.stderr || result.stdout || result.error?.message || '').trim();
      throw new Error(
        `下载失败（npm 退出码 ${result.status ?? '?'}）${detail ? `：${detail}` : ''}`,
      );
    }
    const entry = parseNpmPackResult(result.stdout);
    const nextVersion = String(entry.version).trim();
    if (version && nextVersion !== version) {
      throw new Error(`下载版本不符：期望 ${version}，实际 ${nextVersion}`);
    }
    const filename = path.basename(String(entry.filename));
    const tarballPath = path.join(dir, filename);
    if (!fs.existsSync(tarballPath) || !fs.statSync(tarballPath).isFile()) {
      throw new Error(`下载完成但找不到缓存包：${filename}`);
    }
    const digests = tarballDigests(tarballPath);
    if (entry.integrity && entry.integrity !== digests.integrity) {
      throw new Error('下载包 SHA-512 校验失败');
    }
    if (entry.shasum && entry.shasum !== digests.shasum) {
      throw new Error('下载包 SHA-1 校验失败');
    }
    return { dir, tarballPath, version: nextVersion };
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function cmdUpdate(version) {
  const pm = getPackageManager();
  const spec = version ? `${PKG_NAME}@${version}` : `${PKG_NAME}@latest`;
  const background = process.env.LANTERN_UPDATE_FROM_UI === '1';
  // 页面里点「更新」时，CLI 读到的当前版本就是被替换前的版本
  const from = readPkgVersion();
  const mode = detectInstallMode(PKG_ROOT, pm);
  console.log(`正在后台下载 ${spec}；当前服务继续运行 …`);
  writeUpdateStatus({ phase: 'downloading', from, to: version || '' });

  let downloaded;
  try {
    downloaded = downloadUpdateTarball(spec, version || '');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeUpdateStatus({
      phase: 'failed',
      from,
      to: version || '',
      error: `${message}\n日志：${updateLogHint()}`,
    });
    console.error(`下载更新失败：${message}`);
    process.exit(1);
  }
  console.log(`已下载并校验 v${downloaded.version}，准备停服安装 …`);
  writeUpdateStatus({ phase: 'installing', from, to: downloaded.version });

  // 更新前先停掉后台服务：
  // 1) 进程里跑的是旧代码 + 旧 dist，不停就算装完了页面也还是旧版本；
  // 2) Windows 上文件被运行中的进程占用时，全局安装替换目录可能直接失败。
  const running = getAliveRun();
  // 用 --dir 启动过的服务要把池根带回去，否则重启会掉到默认数据目录
  const spacesRoot = running?.spacesRoot || '';
  const restartPort = normalizePort(running?.port);
  if (running && background) {
    // 下载完成后不要立刻停服：先让页面拿到 installing，避免界面仍停在
    // 「下载中」时手动刷新却遇到连接拒绝。
    console.log('正在通知页面同步更新状态 …');
    waitForUpdateStopHandoff();
  }
  if (running) {
    console.log(`正在停止后台服务（pid ${running.pid}）…`);
    cmdStop();
  }

  const logPath = ensureLogFile();
  const out = background ? fs.openSync(logPath, 'a') : null;
  const logStart = fs.statSync(logPath).size;
  let r;
  try {
    r = runPackageManagerSync(pm, pmGlobalArgs(pm, 'install', downloaded.tarballPath), {
      stdio: background ? ['ignore', out, out] : 'inherit',
      // Windows 上 cwd 在包目录里会锁住要被替换的文件。
      cwd: detachedCwd(),
      env: { ...process.env, ...proxyEnv() },
      pkgRoot: PKG_ROOT,
    });
  } finally {
    if (out !== null) fs.closeSync(out);
    fs.rmSync(downloaded.dir, { recursive: true, force: true });
  }
  const code = r.status === null ? 1 : r.status;
  if (code !== 0) {
    const detail = installFailureDetail(r, logPath, logStart);
    console.error('更新失败。', detail);
    writeUpdateStatus({
      phase: 'failed',
      from,
      to: downloaded.version,
      error: `全局安装失败（${pm} 退出码 ${code}）${detail ? `\n${detail}` : ''}\n日志：${updateLogHint()}`,
    });
    if (running) {
      console.log('正在用更新前的版本恢复启动 …');
      cmdStart({ foreground: false, dir: spacesRoot || null, port: restartPort });
    }
    process.exit(code);
  }

  // npx 模式下本进程读到的还是 npx 缓存里的旧副本，新版本要从全局包看
  const globalRoot = resolveGlobalRoot(pm);
  let next = downloaded.version;
  if (mode === 'npx' && globalRoot) {
    try {
      const raw = JSON.parse(
        fs.readFileSync(path.join(globalRoot, PKG_NAME, 'package.json'), 'utf8'),
      );
      if (typeof raw.version === 'string' && raw.version) next = raw.version;
    } catch {
      // 读不到就沿用当前版本号，不影响已完成的安装
    }
  }

  if (!running) {
    writeUpdateStatus({ phase: 'done', from, to: next });
    console.log('');
    console.log(`已更新到 ${next}，下次 lantern web 会使用新版本。`);
    return;
  }

  console.log(`已更新到 ${next}，正在后台重启 …`);
  writeUpdateStatus({ phase: 'restarting', from, to: next });

  if (mode === 'npx') {
    // npx 的临时副本仍是旧的，重启必须走刚装好的全局命令
    const globalEntry = globalRoot ? path.join(globalRoot, PKG_NAME, 'cli', 'lantern.mjs') : '';
    if (!globalEntry || !fs.existsSync(globalEntry)) {
      writeUpdateStatus({
        phase: 'failed',
        from,
        to: next,
        error: '全局包已安装，但找不到全局 lantern 命令，请运行 npx lantern-harness@latest web',
      });
      console.error('已安装全局包，但找不到全局 lantern 命令。');
      console.error('请手动启动：npx lantern-harness@latest web');
      process.exit(1);
    }
    const logPath = ensureLogFile();
    const out = fs.openSync(logPath, 'a');
    const args = ['web', '--foreground'];
    if (spacesRoot) args.push('--dir', spacesRoot);
    if (restartPort) args.push('--port', String(restartPort));
    const child = spawn(process.execPath, [globalEntry, ...args], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', out, out],
      env: { ...process.env, ...proxyEnv() },
      cwd: detachedCwd(),
    });
    child.unref();
    fs.closeSync(out);
    const state = waitForAliveRun(12000);
    if (state) {
      writeUpdateStatus({ phase: 'done', from, to: next });
      console.log(`已用全局命令重启：${state.url}`);
      return;
    }
    writeUpdateStatus({
      phase: 'failed',
      from,
      to: next,
      error: `重启超时，请查看日志：${updateLogHint()}`,
    });
    console.error(`重启超时，请查看日志：${logPath}`);
    process.exit(1);
  }

  // soft：重启失败时不要 process.exit，否则状态文件会一直停在 restarting，
  // 页面只能干等到超时；这里拿到 false 就把失败原因写进状态再退出。
  const restarted = cmdStart({
    foreground: false,
    dir: spacesRoot || null,
    soft: true,
    port: restartPort,
  });
  const state = restarted ? getAliveRun() : null;
  writeUpdateStatus({
    phase: state ? 'done' : 'failed',
    from,
    to: next,
    error: state ? '' : `重启失败，请查看日志：${updateLogHint()}`,
  });
  if (!state) process.exit(1);
}

// ── 数据空间（多空间数据隔离）────────────────────────────────

/** CLI 里的「基准根」：与网页端一致 —— 已记住的数据空间 */
function spaceBaseRoot() {
  const result = resolveConfiguredDataRoot();
  if (result.ok) {
    setRegistryRoot(result.dataRoot);
    return result.dataRoot;
  }
  // 尚未 init 时，池根退化到当前目录，保证 space 命令本身可用
  setRegistryRoot(process.cwd());
  return process.cwd();
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function printSpaceList() {
  const base = spaceBaseRoot();
  const listed = listSpaces(base);
  console.log('');
  for (const s of listed.spaces) {
    const marks = [s.isActive ? '●' : ' ', s.isPublic ? '[默认]' : '      '].join(' ');
    const label = s.isPublic ? PUBLIC_SPACE_LABEL : s.name;
    console.log(`${marks} ${label}`);
    console.log(
      `          ${displaySpacePath(s.path, listed.baseRoot)}${s.exists ? '' : '  (目录不存在)'}`,
    );
  }
  console.log('');
  const current = listed.spaces.find((s) => s.isActive);
  const currentLabel = current?.isPublic ? PUBLIC_SPACE_LABEL : (current?.name ?? '(未知)');
  console.log(`当前空间：${currentLabel}`);
  console.log(`新建位置：${displaySpacePath(listed.managedParent, listed.baseRoot)}`);
  console.log('');
}

function cmdSpace(args, flags) {
  return cmdSpaceAsync(args, flags);
}

async function cmdSpaceAsync(args, flags) {
  const action = (args[0] || 'list').trim();
  const base = spaceBaseRoot();

  switch (action) {
    case 'list':
    case 'ls':
      printSpaceList();
      return;

    case 'add':
    case 'create':
    case 'new': {
      const name = args.slice(1).join(' ').trim();
      if (!name) {
        console.error('用法：lantern space add <名称>');
        process.exit(1);
      }
      const created = createSpace({ name, baseRoot: base });
      if (!created.ok) {
        console.error(created.error);
        process.exit(1);
      }
      prepareSpaceDir(created.space.path);
      console.log(`已创建数据空间：${created.space.name}`);
      console.log(`  ${created.space.path}`);
      if (flags.use) {
        setActiveSpace(created.space.id);
        console.log('已设为当前空间（下次启动生效；若服务正在运行，也可在界面里切换）。');
      }
      return;
    }

    case 'use':
    case 'switch': {
      const target = args.slice(1).join(' ').trim();
      if (!target) {
        console.error('用法：lantern space use <名称或 id>');
        process.exit(1);
      }
      const found = resolveSpace(target, base);
      if (!found.ok) {
        console.error(found.error);
        process.exit(1);
      }
      setActiveSpace(found.space.id);
      console.log(`当前空间已设为「${found.space.name}」`);
      console.log(`  ${found.space.path}`);
      console.log('若服务已在运行：重启后生效（lantern restart），或直接在网页界面切换。');
      return;
    }

    case 'rename': {
      const [from, ...rest] = args.slice(1);
      const to = rest.join(' ').trim();
      if (!from || !to) {
        console.error('用法：lantern space rename <原名> <新名>');
        process.exit(1);
      }
      const out = renameSpace(from, to, base);
      if (!out.ok) {
        console.error(out.error);
        process.exit(1);
      }
      console.log(`已重命名：「${from}」→「${out.space.name}」`);
      console.log(`  ${out.space.path}`);
      return;
    }

    case 'copy': {
      const [from, ...rest] = args.slice(1);
      const to = rest.join(' ').trim();
      if (!from || !to) {
        console.error('用法：lantern space copy <源空间> <新名称>');
        process.exit(1);
      }
      const out = copySpace(from, to, base);
      if (!out.ok) {
        console.error(out.error);
        process.exit(1);
      }
      console.log(`已复制为「${out.space.name}」`);
      console.log(`  ${out.space.path}`);
      return;
    }

    case 'rm':
    case 'remove':
    case 'delete': {
      const target = args[1];
      if (!target) {
        console.error('用法：lantern space rm <名称> [--purge]');
        process.exit(1);
      }
      const resolved = resolveSpace(target, base);
      if (!resolved.ok) {
        console.error(resolved.error);
        process.exit(1);
      }
      const purge = flags.purge === true;
      if (purge) {
        // 不可逆操作：打印将被删除的绝对路径，并要求显式确认
        console.log('即将永久删除以下目录及其全部数据：');
        console.log(`  ${resolved.space.path}`);
        if (!flags.yes) {
          console.error(
            '请追加 --yes 以确认（例如：lantern space rm ' + target + ' --purge --yes）',
          );
          process.exit(1);
        }
      }
      const out = removeSpace({ id: resolved.space.id, purge, baseRoot: base });
      if (!out.ok) {
        console.error(out.error);
        process.exit(1);
      }
      console.log(
        out.purged
          ? `已删除空间「${resolved.space.name}」及其数据。`
          : `已从列表移除「${resolved.space.name}」，磁盘数据保留在：${resolved.space.path}`,
      );
      if (out.warning) console.warn(`注意：${out.warning}`);
      return;
    }

    case 'export': {
      // 输出的位置参数可能有两个（名称 + 输出文件），过滤掉开关后再取
      const target = args[1];
      if (!target) {
        console.error('用法：lantern space export <名称> [输出.zip] [--content-only]');
        process.exit(1);
      }
      const resolved = resolveSpace(target, base);
      if (!resolved.ok) {
        console.error(resolved.error);
        process.exit(1);
      }
      const scope = flags.contentOnly ? 'content' : 'full';
      const suffix = scope === 'content' ? '-content' : '';
      const outFile = args[2] || path.join(process.cwd(), `${resolved.space.name}${suffix}.zip`);
      const out = await exportSpaceToZip({
        id: resolved.space.id,
        outFile,
        baseRoot: base,
        scope,
      });
      if (!out.ok) {
        console.error(out.error);
        process.exit(1);
      }
      console.log(`已导出：${out.file}（${formatBytes(out.bytes)}）`);
      if (scope === 'content') {
        console.log('范围：内容库（已排除密钥、会话、记忆与缓存）');
      } else {
        console.log('范围：完整备份（含密钥、会话与本机状态，请勿随意外发）');
      }
      return;
    }

    case 'discover': {
      const out = discoverSpaces({
        managedParent: flags.parent,
        baseRoot: base,
        adopt: flags.adopt?.length ? flags.adopt : undefined,
      });
      console.log(`扫描目录：${displaySpacePath(out.managedParent, base)}`);
      if (out.added.length) {
        console.log(`已纳入 ${out.added.length} 个空间：`);
        for (const s of out.added) console.log(`  ${s.name}  ${displaySpacePath(s.path, base)}`);
      } else {
        console.log('未发现可纳入的空间文件夹（只认带 .lantern/space.json 清单的目录）。');
      }
      if (out.backfilled.length) {
        console.log(
          `已为 ${out.backfilled.length} 个已有空间补写 space.json：${out.backfilled.join('、')}`,
        );
      }
      for (const s of out.skipped) console.log(`跳过 ${s.path}：${s.reason}`);
      if (out.candidates.length) {
        console.log(`发现 ${out.candidates.length} 个不是数据空间的文件夹（未纳入）：`);
        for (const c of out.candidates) {
          console.log(`  ${c.name}  ${displaySpacePath(c.path, base)}`);
        }
        console.log(
          '如需纳入，用 --adopt 指定（可重复）：lantern space discover --adopt <文件夹名>',
        );
        console.log('纳入只登记进列表，不写入 .lantern/space.json，文件夹内容保持原样。');
      }
      return;
    }

    case 'import': {
      const zipFile = args[1];
      if (!zipFile) {
        console.error('用法：lantern space import <file.zip> [新名称]');
        process.exit(1);
      }
      const name = args.slice(2).join(' ').trim() || undefined;
      const out = await importSpaceFromZip({ zipFile, name, baseRoot: base });
      if (!out.ok) {
        console.error(out.error);
        process.exit(1);
      }
      prepareSpaceDir(out.space.path);
      console.log(`已导入为「${out.space.name}」`);
      console.log(`  ${out.space.path}`);
      return;
    }

    default:
      console.error(`未知子命令：lantern space ${action}`);
      console.error('可用：list | add | use | rename | copy | rm | export | import | discover');
      process.exit(1);
  }
}

function cmdUninstall() {
  const pm = getPackageManager();
  console.log(`正在卸载全局包 ${PKG_NAME}（数据空间与配置保留）…`);
  const r = runPackageManagerSync(pm, pmGlobalArgs(pm, 'uninstall', PKG_NAME), {
    stdio: 'inherit',
    pkgRoot: PKG_ROOT,
  });
  process.exit(r.status === null ? 1 : r.status);
}

async function cmdWipe() {
  const dataRoot = requireDataRoot();
  const home = path.resolve(os.homedir());
  const resolved = path.resolve(dataRoot);
  if (resolved === path.parse(resolved).root || resolved === home) {
    console.error('拒绝删除系统主目录或磁盘根，请检查数据空间路径。');
    process.exit(1);
  }
  if (resolved === path.resolve(PKG_ROOT)) {
    console.error('拒绝删除软件安装目录。请将数据空间设到其他文件夹。');
    process.exit(1);
  }

  const rl = readline.createInterface({ input, output });
  try {
    console.log('即将删除数据空间（不可恢复）：');
    console.log(`  ${resolved}`);
    const ans = (await rl.question('确认删除请输入 yes：')).trim();
    if (ans !== 'yes') {
      console.log('已取消。');
      return;
    }
  } finally {
    rl.close();
  }

  const run = getAliveRun();
  if (run) cmdStop();

  fs.rmSync(resolved, { recursive: true, force: true });
  forgetRegistryRoot(resolved);
  const cfg = loadUserConfig();
  clearDataRootFromConfig();
  if (cfg.devDataRoot && path.resolve(cfg.devDataRoot) === resolved) {
    clearDevDataRootFromConfig();
  }
  console.log('数据空间已删除，配置中的关联已清除。');
  console.log('如需继续使用，请使用 lantern init 初始化或选择已有数据空间。');
}

/**
 * 解析 argv → { cmd, args, flags }
 */
function parseArgv(argv) {
  const flags = {
    foreground: false,
    help: false,
    dir: null,
    /** init：both | web | dev */
    scope: null,
    purge: false,
    yes: false,
    use: false,
    contentOnly: false,
    parent: null,
    /** 用户确认纳入的普通文件夹（可重复），仅用于 space discover */
    adopt: [],
    /** headless：readonly | readwrite | full */
    access: null,
    /** headless：none | fs-readonly | true/false */
    tools: null,
    /** mcp：可连接已运行的 Lantern 服务 */
    url: null,
    /** mcp：内嵌服务端口；不填自动选择 */
    port: null,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') flags.help = true;
    else if (a === '--foreground') flags.foreground = true;
    // 数据空间相关开关
    else if (a === '--purge') flags.purge = true;
    else if (a === '--yes' || a === '-y') flags.yes = true;
    else if (a === '--content-only') flags.contentOnly = true;
    else if (a === '--parent') {
      flags.parent = argv[++i];
      if (!flags.parent) throw new Error('--parent 需要路径参数');
    } else if (a.startsWith('--parent=')) flags.parent = a.slice('--parent='.length);
    else if (a === '--adopt') {
      const v = argv[++i];
      if (!v) throw new Error('--adopt 需要文件夹名或路径');
      flags.adopt.push(v);
    } else if (a.startsWith('--adopt=')) flags.adopt.push(a.slice('--adopt='.length));
    else if (a === '--use') flags.use = true;
    else if (a === '-d' || a === '--dir') {
      flags.dir = argv[++i];
      if (!flags.dir) throw new Error('--dir 需要路径参数');
    } else if (a.startsWith('--dir=')) flags.dir = a.slice('--dir='.length);
    else if (a === '--scope') {
      flags.scope = argv[++i];
      if (!flags.scope) throw new Error('--scope 需要 both|web|dev');
    } else if (a.startsWith('--scope=')) flags.scope = a.slice('--scope='.length);
    else if (a === '--access') {
      flags.access = argv[++i];
      if (!flags.access) throw new Error('--access 需要 readonly|readwrite|full');
    } else if (a.startsWith('--access=')) flags.access = a.slice('--access='.length);
    else if (a === '--tools') {
      const next = argv[i + 1];
      if (
        next &&
        !next.startsWith('-') &&
        /^(none|fs-readonly|fs|true|false|on|off|readonly)$/i.test(next)
      ) {
        flags.tools = argv[++i];
      } else {
        flags.tools = 'fs-readonly';
      }
    } else if (a.startsWith('--tools=')) flags.tools = a.slice('--tools='.length);
    else if (a === '--url') {
      flags.url = argv[++i];
      if (!flags.url) throw new Error('--url 需要地址参数');
    } else if (a.startsWith('--url=')) flags.url = a.slice('--url='.length);
    else if (a === '--port') {
      flags.port = Number(argv[++i]);
      if (!Number.isInteger(flags.port) || flags.port < 1 || flags.port > 65535)
        throw new Error('--port 需要 1–65535 的端口号');
    } else if (a.startsWith('--port=')) {
      flags.port = Number(a.slice('--port='.length));
      if (!Number.isInteger(flags.port) || flags.port < 1 || flags.port > 65535)
        throw new Error('--port 需要 1–65535 的端口号');
    } else if (a.startsWith('-')) throw new Error(`未知参数：${a}`);
    else positional.push(a);
  }
  const cmd = positional[0] || 'help';
  const args = positional.slice(1);
  return { cmd, args, flags, bare: positional.length === 0 };
}

async function main() {
  let parsed;
  try {
    parsed = parseArgv(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }

  const { cmd, args, flags, bare } = parsed;
  if (flags.help || cmd === 'help') {
    // 裸跑（无子命令）且来自 npx：先装上全局命令，再让用户执行 init / start
    if (bare && !flags.help && isNpxRun()) {
      installGlobalCli();
      return;
    }
    printHelp();
    return;
  }

  try {
    switch (cmd) {
      case 'init':
        await cmdInit({ scope: flags.scope });
        break;
      case 'web':
        await cmdStart({ foreground: flags.foreground, dir: flags.dir, port: flags.port });
        break;
      case 'stop':
        cmdStop();
        break;
      case 'restart':
        await cmdRestart(flags.port);
        break;
      case 'status':
        cmdStatus();
        break;
      case 'open':
        cmdOpen();
        break;
      case 'path':
        cmdPath();
        break;
      case 'config':
        cmdConfig();
        break;
      case 'logs':
        cmdLogs();
        break;
      case 'doctor':
        cmdDoctor();
        break;
      case 'version':
        cmdVersion();
        break;
      case 'list':
        cmdList();
        break;
      case 'update':
      // 旧文档 / 老脚本里的 install 仍可用，输出与 update 一致
      case 'install':
        cmdUpdate(args[0]);
        break;
      case 'uninstall':
        cmdUninstall();
        break;
      case 'wipe':
        await cmdWipe();
        break;
      case 'space':
        await cmdSpace(args, flags);
        break;
      case 'ask': {
        const dataRoot = requireDataRoot(flags.dir);
        const prompt = args.join(' ').trim();
        if (!prompt) {
          console.error(
            '用法：lantern ask [--access readonly|readwrite|full] [--tools none|fs-readonly] <提示词>',
          );
          process.exit(1);
        }
        const settings = loadHeadlessSettings(dataRoot);
        const text = await headlessAsk(settings, prompt, {
          access: flags.access || undefined,
          toolProfile: flags.tools || undefined,
          workspace: dataRoot,
        });
        process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
        break;
      }
      case 'rpc': {
        const dataRoot = requireDataRoot(flags.dir);
        await runJsonRpcServer({
          dataRoot,
          access: flags.access || undefined,
          tools: flags.tools || undefined,
        });
        break;
      }
      case 'acp': {
        const dataRoot = requireDataRoot(flags.dir);
        await runAcpServer({
          dataRoot,
          tools: flags.tools || undefined,
          workspace: dataRoot,
          access: flags.access || undefined,
        });
        break;
      }
      case 'mcp': {
        const dataRoot = requireDataRoot(flags.dir);
        await runLanternMcpServer({
          dataRoot,
          url: flags.url || '',
          port: flags.port || 0,
        });
        break;
      }
      default:
        console.error(`未知命令：${cmd}`);
        console.error('执行 lantern help 查看可用命令。');
        process.exit(1);
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}

main();
