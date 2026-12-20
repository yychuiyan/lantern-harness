/**
 * 工作汇报插件：开关联动「关联技能 + 汇报文件夹」。
 *
 * - 打开：补齐工作汇报技能（已存在不覆盖，保留用户改过的内容），
 *   同时在当前空间铺出 `工作汇报/日报`、`工作汇报/周报`、`工作汇报/月报` 三个目录
 * - 关闭：只把插件停用，**技能保留**（下次打开还是原来那份，改过的内容不会丢）；
 *   汇报文件夹与里面已有的汇报同样保留
 *
 * 固定使用默认工作汇报技能；状态只记录插件是否开启。
 *
 * 汇报列表直接读上面三个目录里的文本文件（.md / .txt / .html），文件就是数据，
 * 页面上按「生成日期 + 文件名」展示，点文件名用系统默认程序在本地打开（`/__tb_reports/open`）；
 * 删除走 `/__tb_reports/delete`（单条 / 批量，只删当前类型目录内的文件）；
 * `/__tb_reports/file` 仍保留，供其它客户端直接取正文。
 */
import { migratedPromptPath, migrateSpaceSkills } from '../builtin/session/space-skills.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getDataRoot } from '../builtin/session/space-context.mjs';
import { resolveContentRoot, spaceLocalFile } from '../builtin/session/space-layout.mjs';
import { DOC_ROOT_DIRS, openLocalPath } from './lh-project-docs.mjs';

const PREFIX = '/__tb_reports';

/** 默认技能兼容路径（前端读同一个名字） */
export const REPORT_PROMPT_FILE = '工作汇报提示词.md';

/** 汇报根目录与三类子目录：日报 / 周报 / 月报 */
export const REPORT_ROOT_DIR = '工作汇报';
export const REPORT_KINDS = {
  day: '日报',
  week: '周报',
  month: '月报',
};

/** 技能选择器里不参与选择的文件：空间基础规则不属于普通业务技能 */
const RESERVED_PROMPT_FILES = new Set(['默认提示词.md']);

const PROMPT_EXTS = new Set(['.md', '.markdown', '.txt']);

/**
 * 缺文件时写入技能迁移兼容目录的短种子。
 * 运行时整份追加进系统提示词；日常增删改请到「插件仓库 → 技能」。
 * 完整写法可参考仓库 `prompt/工作汇报提示词.md`。
 */
export const REPORT_PROMPT_TEMPLATE = `# 工作汇报提示词

> 由「工作汇报」插件关联。日常增删改请到本空间「插件仓库 → 技能」。
> 完整写法可参考仓库 \`prompt/工作汇报提示词.md\`。运行时整份追加进系统提示词。

## 角色

（请在关联技能中维护汇报角色说明。）

## 任务

（请在关联技能中维护：按周期生成并 fs_write 落盘。）

## 数据来源

（请在关联技能中维护数据来源与区间约定。）

## 正文结构（按此顺序，不要改成别的模板口径）

（请在关联技能中维护日报 / 周报 / 月报结构。）

## 落盘

（请在关联技能中维护落盘路径约定。）

## 限制

（请在关联技能中维护限制条款。）
`;

/** 列表里认的文本文件：其它格式（docx / pdf）交给系统程序打开，不在页面渲染 */
const TEXT_EXTS = new Set(['.md', '.markdown', '.txt', '.html', '.htm']);

const CONTENT_TYPES = {
  '.md': 'text/plain; charset=utf-8',
  '.markdown': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
};

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** 当前空间的提示词目录（可能被归进分组文件夹，统一走 resolveContentRoot） */
function promptsDir(spaceDir) {
  return resolveContentRoot(spaceDir, DOC_ROOT_DIRS.prompts.dirName).abs;
}

function reportsRoot(spaceDir) {
  // 跟着菜单分组走：被拖进分组文件夹时，汇报目录也在分组里
  return resolveContentRoot(spaceDir, REPORT_ROOT_DIR).abs;
}

/** 相对空间的目录（分组后是「分组名/工作汇报/日报」），页面顶部展示用 */
function reportKindRel(spaceDir, kind) {
  const dir = kindDir(spaceDir, kind);
  if (!dir) return '';
  return path.relative(path.resolve(spaceDir), dir).split(path.sep).join('/');
}

/** 某一类的目录（kind 非法时返回 null） */
function kindDir(spaceDir, kind) {
  const name = REPORT_KINDS[kind];
  return name ? path.join(reportsRoot(spaceDir), name) : null;
}

/*
 * 汇报目录（工作汇报/日报|周报|月报）不在打开插件时预建：
 * 只有真正写进汇报文件时，才由写入方（fs 工具等）铺出对应目录。
 */

/* ── 插件状态：开关 ── */

function statePath(spaceDir) {
  return spaceLocalFile(spaceDir, 'reports.json');
}

function readState(spaceDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(spaceDir), 'utf8'));
    return {
      enabled: raw?.enabled === true,
    };
  } catch {
    return { enabled: false };
  }
}

function writeState(spaceDir, state) {
  const fp = statePath(spaceDir);
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const tmp = `${fp}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmp,
      `${JSON.stringify({ enabled: state.enabled === true }, null, 2)}\n`,
      'utf8',
    );
    fs.renameSync(tmp, fp);
  } catch {
    // 状态只是锦上添花：写不进去也不影响提示词本身
  }
}

function reportFileRevision(file) {
  return fs.existsSync(file)
    ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    : 'new';
}

function reportReceiptsFile(spaceDir) {
  return spaceLocalFile(spaceDir, 'report-archive-receipts.json');
}

function readReportReceipts(spaceDir) {
  try {
    const value = JSON.parse(fs.readFileSync(reportReceiptsFile(spaceDir), 'utf8'));
    return value && typeof value.receipts === 'object' ? value : { receipts: {} };
  } catch {
    return { receipts: {} };
  }
}

/** 当前空间可挂载技能的兼容路径列表（排除空间基础规则与隐藏文件） */
function listPromptFiles(spaceDir) {
  const dir = promptsDir(spaceDir);
  let names = [];
  try {
    names = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((ent) => ent.isFile() && !ent.name.startsWith('.'))
      .map((ent) => ent.name)
      .filter((name) => PROMPT_EXTS.has(path.extname(name).toLowerCase()))
      .filter((name) => !RESERVED_PROMPT_FILES.has(name));
  } catch {
    return [];
  }
  return names
    .map((name) => {
      const abs = path.join(dir, name);
      let stat = null;
      try {
        stat = fs.statSync(abs);
      } catch {
        // ignore
      }
      return { name, size: stat?.size ?? 0, mtime: stat?.mtimeMs ?? 0 };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

/**
 * 解析当前生效的提示词文件名。
 * 选中的文件被改名 / 删除时，依次回退：默认名 → 名字里带「工作汇报」→ 无。
 * @returns {string} 文件名；没有可用文件时为空串
 */
function resolvePromptName(spaceDir) {
  const files = listPromptFiles(spaceDir);
  const names = new Set(files.map((f) => f.name));
  if (names.has(REPORT_PROMPT_FILE)) return REPORT_PROMPT_FILE;
  const guess = files.find((f) => f.name.includes('工作汇报'));
  return guess ? guess.name : '';
}

/** 打开插件：缺提示词就补一份；已有内容不覆盖（用户的修改优先） */
function ensurePrompt(spaceDir, state) {
  // 只认现在还在的文件；选中的文件被改名 / 删掉时回退到默认名，不复活旧名字
  const name = resolvePromptName(spaceDir) || REPORT_PROMPT_FILE;
  const dir = promptsDir(spaceDir);
  const dest = path.join(dir, name);
  if (fs.existsSync(dest)) return { created: false, name };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dest, REPORT_PROMPT_TEMPLATE, 'utf8');
  migrateSpaceSkills(spaceDir);
  return { created: true, name };
}

/** 文件读取地址：页面已不再展示，供其它客户端直接取正文 */
function fileUrl(kind, name) {
  const qs = new URLSearchParams({ kind, name });
  return `${PREFIX}/file?${qs.toString()}`;
}

/** 列表项：只认文本文件，按修改时间从新到旧 */
function listReports(spaceDir, kind) {
  const dir = kindDir(spaceDir, kind);
  if (!dir) return null;
  const items = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // 还没有任何汇报文件：目录不存在就是空列表，不顺手铺空目录
    return items;
  }
  for (const ent of entries) {
    if (!ent.isFile() || ent.name.startsWith('.')) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (!TEXT_EXTS.has(ext)) continue;
    const abs = path.join(dir, ent.name);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    items.push({
      name: ent.name,
      kind,
      size: stat.size,
      generatedAt: stat.mtimeMs,
      url: fileUrl(kind, ent.name),
    });
  }
  items.sort((a, b) => b.generatedAt - a.generatedAt);
  return items;
}

/** 解析文件请求：kind + 文件名，禁止跳出该类目录 */
function resolveReportFile(spaceDir, kind, name, options = {}) {
  const dir = kindDir(spaceDir, kind);
  if (!dir || !name) return null;
  const base = path.basename(name);
  if (!base || base.startsWith('.')) return null;
  const ext = path.extname(base).toLowerCase();
  // 页面渲染只认文本；「在本地打开」交给系统默认程序，任何文件都能开
  if (!options.anyExt && !TEXT_EXTS.has(ext)) return null;
  const abs = path.join(dir, base);
  if (!abs.startsWith(dir + path.sep)) return null;
  if (!fs.existsSync(abs)) return null;
  return { abs, base, ext };
}

/**
 * @returns {import('vite').Plugin}
 */
export function lhReportsPlugin() {
  return {
    name: 'lh-reports',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = req.url?.split('?')[0] ?? '';
        if (!url.startsWith(PREFIX)) return next();

        try {
          // 数据根惰性读取：切换空间后自动作用到新空间
          const spaceDir = getDataRoot();
          const query = new URLSearchParams(req.url?.split('?')[1] ?? '');
          const state = readState(spaceDir);
          const promptName = resolvePromptName(spaceDir);

          if (url === `${PREFIX}/health` && req.method === 'GET') {
            return sendJson(res, 200, {
              ok: true,
              exists: Boolean(promptName),
              file: promptName || REPORT_PROMPT_FILE,
              root: REPORT_ROOT_DIR,
            });
          }

          /** 当前状态：开关 + 生效的提示词 */
          if (url === `${PREFIX}/state` && req.method === 'GET') {
            return sendJson(res, 200, {
              ok: true,
              enabled: state.enabled,
              promptFile: promptName,
              exists: Boolean(promptName),
              root: REPORT_ROOT_DIR,
            });
          }

          if (url === `${PREFIX}/prompt` && req.method === 'GET') {
            if (!promptName) {
              return sendJson(res, 200, { ok: true, exists: false, content: '' });
            }
            const dest =
              migratedPromptPath(spaceDir, promptName) ||
              path.join(promptsDir(spaceDir), promptName);
            return sendJson(res, 200, {
              ok: true,
              exists: true,
              file: promptName,
              content: fs.readFileSync(dest, 'utf8'),
            });
          }

          if (url === `${PREFIX}/sync` && req.method === 'POST') {
            const body = JSON.parse((await readBody(req)) || '{}');
            if (body.enabled === true) {
              const out = ensurePrompt(spaceDir, state);
              writeState(spaceDir, { enabled: true });
              return sendJson(res, 200, {
                ok: true,
                enabled: true,
                file: out.name,
                created: out.created,
                root: REPORT_ROOT_DIR,
              });
            }
            // 关闭只停用，不删文件：重新打开仍是原来那份（改过的内容也还在）
            writeState(spaceDir, { enabled: false });
            return sendJson(res, 200, {
              ok: true,
              enabled: false,
              file: promptName || REPORT_PROMPT_FILE,
              removed: false,
              root: REPORT_ROOT_DIR,
            });
          }

          if (url === `${PREFIX}/list` && req.method === 'GET') {
            const kind = query.get('kind') ?? 'day';
            const items = listReports(spaceDir, kind);
            if (!items) return sendJson(res, 400, { error: `未知的汇报类型：${kind}` });
            return sendJson(res, 200, {
              ok: true,
              kind,
              label: REPORT_KINDS[kind],
              dir: reportKindRel(spaceDir, kind),
              items,
            });
          }

          if (url === `${PREFIX}/archive` && req.method === 'POST') {
            if (!state.enabled) {
              return sendJson(res, 403, {
                ok: false,
                code: 'REPORTS_DISABLED',
                error: '请先在插件仓库开启「工作汇报」',
              });
            }
            const body = JSON.parse((await readBody(req)) || '{}');
            if (body.confirm !== true) {
              return sendJson(res, 409, {
                ok: false,
                code: 'REPORT_ARCHIVE_CONFIRM_REQUIRED',
                error: '归档汇报必须显式确认 confirm=true',
              });
            }
            const kind = typeof body.kind === 'string' ? body.kind : '';
            if (!REPORT_KINDS[kind]) {
              return sendJson(res, 400, { ok: false, error: '未知的汇报类型' });
            }
            const idempotencyKey = String(body.idempotencyKey || '')
              .trim()
              .slice(0, 120);
            const receipts = readReportReceipts(spaceDir);
            if (idempotencyKey && receipts.receipts[idempotencyKey]) {
              return sendJson(res, 200, {
                ok: true,
                ...receipts.receipts[idempotencyKey],
                duplicate: true,
              });
            }
            const rawName = String(body.name || body.fileName || '').trim();
            const name =
              rawName.endsWith('.md') || rawName.endsWith('.txt') || rawName.endsWith('.html')
                ? rawName
                : `${rawName || `${REPORT_KINDS[kind]}-${new Date().toISOString().slice(0, 10)}`}.md`;
            if (
              !name ||
              name === '.' ||
              name === '..' ||
              name.includes('/') ||
              name.includes('\\') ||
              name.includes('\0') ||
              name.startsWith('.')
            ) {
              return sendJson(res, 400, { ok: false, error: '汇报文件名不合法' });
            }
            const content = String(body.content ?? '');
            if (!content.trim()) {
              return sendJson(res, 400, { ok: false, error: '汇报正文不能为空' });
            }
            if (Buffer.byteLength(content, 'utf8') > 800_000) {
              return sendJson(res, 413, { ok: false, error: '汇报正文超过 800KB 上限' });
            }
            const dir = kindDir(spaceDir, kind);
            fs.mkdirSync(dir, { recursive: true });
            const file = path.join(dir, name);
            const revision = reportFileRevision(file);
            const expected = String(body.expectedRevision || '').trim();
            if (!expected) {
              return sendJson(res, 409, {
                ok: false,
                code: 'REPORT_REVISION_REQUIRED',
                error: '保存汇报必须提供 expectedRevision；新文件使用 new',
                revision,
              });
            }
            if (expected !== revision) {
              return sendJson(res, 409, {
                ok: false,
                code: 'REPORT_REVISION_CONFLICT',
                error: '汇报文件已变化，请重新预览',
                revision,
              });
            }
            const normalized = content.endsWith('\n') ? content : `${content}\n`;
            const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
            fs.writeFileSync(tmp, normalized, 'utf8');
            fs.renameSync(tmp, file);
            const receipt = {
              kind,
              name,
              path: `${REPORT_ROOT_DIR}/${REPORT_KINDS[kind]}/${name}`,
              revision: reportFileRevision(file),
              size: Buffer.byteLength(normalized, 'utf8'),
              created: revision === 'new',
              idempotencyKey,
              savedAt: new Date().toISOString(),
            };
            if (idempotencyKey) {
              receipts.receipts[idempotencyKey] = receipt;
              const receiptFile = reportReceiptsFile(spaceDir);
              fs.mkdirSync(path.dirname(receiptFile), { recursive: true });
              fs.writeFileSync(receiptFile, `${JSON.stringify(receipts, null, 2)}\n`, 'utf8');
            }
            return sendJson(res, 200, { ok: true, ...receipt, duplicate: false });
          }

          if (url === `${PREFIX}/file` && req.method === 'GET') {
            const found = resolveReportFile(
              spaceDir,
              query.get('kind') ?? 'day',
              query.get('name') ?? '',
            );
            if (!found) return sendJson(res, 404, { error: '文件不存在' });
            const buf = fs.readFileSync(found.abs);
            res.statusCode = 200;
            res.setHeader('Content-Type', CONTENT_TYPES[found.ext] ?? 'text/plain; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store');
            // 文件名可能含中文：按 RFC 5987 给一份 UTF-8 名，避免乱码
            res.setHeader(
              'Content-Disposition',
              `inline; filename*=UTF-8''${encodeURIComponent(found.base)}`,
            );
            res.end(buf);
            return;
          }

          /** 在本地打开：交给系统默认程序（macOS 的访达/编辑器、Windows 的关联程序） */
          if (url === `${PREFIX}/open` && req.method === 'POST') {
            const body = JSON.parse((await readBody(req)) || '{}');
            const found = resolveReportFile(
              spaceDir,
              typeof body.kind === 'string' ? body.kind : 'day',
              typeof body.name === 'string' ? body.name : '',
              { anyExt: true },
            );
            if (!found) return sendJson(res, 404, { ok: false, error: '文件不存在' });
            try {
              await openLocalPath(found.abs);
              return sendJson(res, 200, { ok: true, name: found.base });
            } catch (e) {
              return sendJson(res, 500, {
                ok: false,
                error: e instanceof Error ? e.message : String(e),
              });
            }
          }

          /** 删除汇报文件：单条或批量（names[]），只删当前 kind 目录内的 basename */
          if (url === `${PREFIX}/delete` && req.method === 'POST') {
            const body = JSON.parse((await readBody(req)) || '{}');
            const kind = typeof body.kind === 'string' ? body.kind : '';
            if (!REPORT_KINDS[kind]) {
              return sendJson(res, 400, { ok: false, error: `未知的汇报类型：${kind || '(空)'}` });
            }
            const rawNames = Array.isArray(body.names)
              ? body.names
              : typeof body.name === 'string'
                ? [body.name]
                : [];
            const names = [
              ...new Set(
                rawNames
                  .map((n) => path.basename(String(n ?? '').trim()))
                  .filter((n) => n && !n.startsWith('.')),
              ),
            ];
            if (!names.length) {
              return sendJson(res, 400, { ok: false, error: '请指定要删除的汇报文件' });
            }
            const deleted = [];
            const missing = [];
            for (const name of names) {
              const found = resolveReportFile(spaceDir, kind, name, { anyExt: true });
              if (!found) {
                missing.push(name);
                continue;
              }
              fs.unlinkSync(found.abs);
              deleted.push(found.base);
            }
            if (!deleted.length) {
              return sendJson(res, 404, {
                ok: false,
                error: '文件不存在',
                deleted,
                missing,
              });
            }
            return sendJson(res, 200, {
              ok: true,
              kind,
              deleted,
              missing,
            });
          }

          return sendJson(res, 404, { error: 'not found' });
        } catch (e) {
          return sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
        }
      });
    },
  };
}
