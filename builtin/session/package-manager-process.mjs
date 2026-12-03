/** Windows 优先通过 Node 执行 npm，避免 .cmd / shell 的路径转义与控制台问题。 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function packageManagerCommand(
  pm,
  args,
  { platform = process.platform, execPath = process.execPath } = {},
) {
  if (platform === 'win32' && pm === 'npm') {
    const script = path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(script)) return { command: execPath, args: [script, ...args], shell: false };
  }
  return { command: pm, args, shell: platform === 'win32' };
}

export function runPackageManagerSync(pm, args, options = {}) {
  const invocation = packageManagerCommand(pm, args);
  return spawnSync(invocation.command, invocation.args, {
    ...options,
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
