import fs from 'node:fs';
import path from 'node:path';
import { CASE_DIRECTORIES } from '../case-directory-contract.mjs';
import { resolveContentRoot, spaceLocalFile } from './space-layout.mjs';

/** 按菜单整理目录，并同步用例模块自己的持久化路径引用；冲突文件留在原处。 */
export function migrateCaseDirectories(spaceDir, navItems = CASE_DIRECTORIES.map((d) => d.navId)) {
  const root = resolveContentRoot(spaceDir, '用例管理').abs;
  if (!fs.existsSync(root)) return { moved: [], warnings: [] };
  // 重复层未能合并时（有同名冲突），保持整份旧布局，等待用户处理冲突。
  if (
    path.basename(path.dirname(root)) === '用例管理' &&
    fs.existsSync(path.join(path.dirname(root), '.group.json'))
  )
    return { moved: [], warnings: [] };
  const moved = [],
    warnings = [];
  // 迁移意图先落盘；重试时只更新源文件已消失且目标存在的路径引用。
  const journal = spaceLocalFile(spaceDir, 'case-directory-migration.json');
  const mappings = fs.existsSync(journal) ? JSON.parse(fs.readFileSync(journal, 'utf8')) : {};
  const writeJson = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  };
  const move = (from, to) => {
    if (!fs.existsSync(from)) return;
    const stat = fs.lstatSync(from);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      if (fs.existsSync(path.join(from, '.group.json'))) return;
      if (fs.existsSync(to) && !fs.statSync(to).isDirectory()) {
        warnings.push(`用例目录目标已被占用：${path.relative(root, to)}`);
        return;
      }
      fs.mkdirSync(to, { recursive: true });
      for (const name of fs.readdirSync(from)) move(path.join(from, name), path.join(to, name));
      if (!fs.readdirSync(from).length) fs.rmdirSync(from);
    } else if (stat.isFile()) {
      if (fs.existsSync(to)) {
        warnings.push(`用例文件同名，保留原文件：${path.relative(root, from)}`);
        return;
      }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      const fromRel = path.relative(root, from).split(path.sep).join('/');
      const toRel = path.relative(root, to).split(path.sep).join('/');
      mappings[fromRel] = toRel;
      writeJson(journal, mappings);
      fs.renameSync(from, to);
      moved.push([fromRel, toRel]);
    }
  };
  for (const def of CASE_DIRECTORIES) {
    if (navItems.includes(def.navId))
      fs.mkdirSync(path.join(root, def.folder), { recursive: true });
    move(path.join(root, def.legacy), path.join(root, def.folder));
  }
  // 历史平铺文件及根备份按文件名中的类型词归档，无法识别的内容保持原位。
  for (const sub of ['', '备份列表']) {
    const dir = path.join(root, sub);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const def = CASE_DIRECTORIES.find((item) => entry.name.includes(item.folder));
      if (def) move(path.join(dir, entry.name), path.join(root, def.folder, sub, entry.name));
    }
    if (sub && fs.readdirSync(dir).every((name) => ['.DS_Store', '.gitkeep'].includes(name))) {
      fs.rmSync(dir, { recursive: true });
    }
  }
  const replacements = new Map(
    Object.entries(mappings).filter(
      ([from, to]) => !fs.existsSync(path.join(root, from)) && fs.existsSync(path.join(root, to)),
    ),
  );
  if (!replacements.size) return { moved, warnings };
  for (const [from, to] of [...replacements])
    replacements.set(path.join(root, from), path.join(root, to));
  const replace = (value) => {
    if (typeof value === 'string') return replacements.get(value) || value;
    if (Array.isArray(value)) return value.map(replace);
    if (!value || typeof value !== 'object') return value;
    const result = Object.create(null);
    for (const [key, child] of Object.entries(value)) {
      const nextKey = replacements.get(key) || key;
      if (Object.hasOwn(result, nextKey)) throw new Error(`用例路径引用冲突：${key}`);
      result[nextKey] = replace(child);
    }
    return result;
  };
  const update = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) update(file);
      else if (entry.isFile() && entry.name.endsWith('.json')) {
        let raw, next;
        try {
          raw = JSON.parse(fs.readFileSync(file, 'utf8'));
          next = replace(raw);
        } catch {
          warnings.push(`用例记录暂未更新，请检查：${path.relative(spaceDir, file)}`);
          continue;
        }
        if (JSON.stringify(raw) !== JSON.stringify(next)) writeJson(file, next);
      }
    }
  };
  for (const name of ['case-review', 'case-automation', 'case-workflow', 'case-execution'])
    update(spaceLocalFile(spaceDir, name));
  update(resolveContentRoot(spaceDir, '用例评审').abs);
  return { moved, warnings };
}
