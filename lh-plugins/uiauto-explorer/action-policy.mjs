import fs from 'node:fs';
import path from 'node:path';

/** 上传只允许项目目录内的真实文件；相对路径按项目目录解析，符号链接越界同样拒绝。 */
export function resolveApprovedUploadFiles(projectDir, inputFiles) {
  const files = Array.isArray(inputFiles) ? inputFiles.map(String).filter(Boolean) : [];
  if (!files.length) throw new Error('upload 需要 files');
  const root = fs.realpathSync(projectDir);
  return files.slice(0, 20).map((file) => {
    const candidate = path.isAbsolute(file) ? file : path.resolve(root, file);
    const real = fs.realpathSync(candidate);
    if (real !== root && !real.startsWith(`${root}${path.sep}`)) {
      throw new Error(`上传文件不在批准目录内：${file}`);
    }
    if (!fs.statSync(real).isFile()) throw new Error(`上传目标不是文件：${file}`);
    return real;
  });
}

export function safeDownloadFileName(suggested = 'download.bin', now = Date.now()) {
  const raw = String(suggested || 'download.bin');
  const safe = raw.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'download.bin';
  return `${now}-${path.basename(safe)}`.slice(0, 120);
}

export function normalizeDialogPolicy(value) {
  return value === 'accept' ? 'accept' : 'dismiss';
}
