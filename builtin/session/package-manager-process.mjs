/** Windows 优先通过 Node 执行 npm，避免 .cmd / shell 的路径转义与控制台问题。 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function fileExists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * 从正在运行的包目录反推全局安装前缀。
 *
 * 同一台机器可能同时有系统 Node、nvm Node 和 pnpm，PATH 里的 npm/pnpm
 * 不一定就是安装当前包的那一个。页面更新前必须先识别包的真实安装布局，
 * 否则会把全局安装误判成源码，或把新版本装进另一套 Node。
 */
export function inferGlobalPackageInstall(pkgRoot) {
  const abs = path.resolve(String(pkgRoot || ''));
  if (!pkgRoot || !abs) return null;
  const segments = abs.split(path.sep);
  if (segments.includes('_npx')) return null;

  const globalRoot = path.dirname(abs);
  if (path.basename(globalRoot) !== 'node_modules') return null;
  const nodeModulesParent = path.dirname(globalRoot);

  const pnpmIndex = segments.lastIndexOf('pnpm');
  if (pnpmIndex >= 0 && segments[pnpmIndex + 1] === 'global' && segments.length >= pnpmIndex + 5) {
    return { pm: 'pnpm', globalRoot, prefix: '' };
  }

  if (path.basename(nodeModulesParent) === 'lib') {
    const prefix = path.dirname(nodeModulesParent);
    const nodeCommand = path.join(
      prefix,
      'bin',
      process.platform === 'win32' ? 'node.exe' : 'node',
    );
    const npmCli = path.join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fileExists(nodeCommand) && fileExists(npmCli)) {
      return { pm: 'npm', globalRoot, prefix };
    }
  }

  if (process.platform === 'win32') {
    const npmCommand = path.join(nodeModulesParent, 'npm.cmd');
    if (fileExists(npmCommand)) {
      return { pm: 'npm', globalRoot, prefix: nodeModulesParent };
    }
  }

  return null;
}

/** 返回与当前包安装前缀匹配的包管理器运行时；无法精确匹配时返回 null。 */
export function resolvePackageManagerLaunch(pm, pkgRoot) {
  if (pm !== 'npm') return null;
  const inferred = inferGlobalPackageInstall(pkgRoot);
  if (!inferred || inferred.pm !== 'npm' || !inferred.prefix) return null;
  const nodeCommand = path.join(
    inferred.prefix,
    'bin',
    process.platform === 'win32' ? 'node.exe' : 'node',
  );
  const npmCli = path.join(inferred.prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fileExists(nodeCommand) && fileExists(npmCli)) {
    return { command: nodeCommand, args: [npmCli], shell: false };
  }
  return null;
}

export function packageManagerCommand(
  pm,
  args,
  { platform = process.platform, execPath = process.execPath, pkgRoot = '' } = {},
) {
  const matched = resolvePackageManagerLaunch(pm, pkgRoot);
  if (matched) return { ...matched, args: [...matched.args, ...args] };
  if (platform === 'win32' && pm === 'npm') {
    const script = path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(script)) return { command: execPath, args: [script, ...args], shell: false };
  }
  return { command: pm, args, shell: platform === 'win32' };
}

export function runPackageManagerSync(pm, args, options = {}) {
  const { pkgRoot = '', ...spawnOptions } = options;
  const invocation = packageManagerCommand(pm, args, { pkgRoot });
  return spawnSync(invocation.command, invocation.args, {
    ...spawnOptions,
    shell: invocation.shell,
    windowsHide: true,
  });
}

/** 仅取本轮安装输出尾部，避免把旧日志误当成这次更新的失败原因。 */
export function installFailureDetail(result, logPath, startOffset = 0) {
  const messages = [];
  if (result.error) messages.push(`${result.error.code || '启动失败'}: ${result.error.message}`);
  if (result.signal) messages.push(`进程被信号 ${result.signal} 终止`);
  let fd;
  try {
    fd = fs.openSync(logPath, 'r');
    const end = fs.fstatSync(fd).size;
    const start = Math.max(startOffset, end - 8192);
    const buffer = Buffer.alloc(Math.max(0, end - start));
    fs.readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer
      .toString('utf8')
      .replace(/\x1b\[[0-9;]*m/g, '')
      .trim();
    if (text) messages.push(text.split(/\r?\n/).slice(-20).join('\n'));
  } catch {
    // 命令尚未启动或日志不可读时，仍保留原始进程错误。
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return messages.join('\n').slice(-4000);
}
