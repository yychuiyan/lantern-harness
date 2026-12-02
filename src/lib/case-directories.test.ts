import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { migrateCaseDirectories } from '../../builtin/session/case-directories.mjs';
import { normalizeCaseTypes } from './case-type-defs';

it('内置目录采用菜单名称，旧默认配置升级且保留自定义目录', () => {
  const types = normalizeCaseTypes([
    { id: 'functional', label: '功能测试', casesFolder: '功能测试' },
    { id: 'api', label: '接口测试', casesFolder: '团队接口' },
  ]);
  assert.equal(types[0].casesFolder, '功能测试用例');
  assert.equal(types[1].casesFolder, '团队接口');
});

it('按菜单归档平铺文件、旧目录和备份，并保留评审及自动化关联', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-case-folders-'));
  try {
    const base = path.join(root, '用例管理');
    const write = (rel: string, body: string) => {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
    };
    write('用例管理/功能测试/a.md', 'old folder');
    write('用例管理/产品_功能测试用例.xlsx', 'flat');
    write('用例管理/备份列表/产品_功能测试用例_bak.xlsx', 'backup');
    write('用例管理/备份列表/.DS_Store', 'index');
    write('用例管理/说明.md', 'unknown');
    write(
      '用例评审/用例评审.json',
      JSON.stringify({ files: [{ path: '功能测试/a.md', hash: 'same' }] }),
    );
    write(
      '.lantern/local/case-automation/projects.json',
      JSON.stringify({ files: { '产品_功能测试用例.xlsx': { projectId: 'p' } } }),
    );
    write(
      '.lantern/local/case-automation/links.json',
      JSON.stringify({ items: [{ source: { casePath: '功能测试/a.md' } }] }),
    );
    const out = migrateCaseDirectories(root);
    assert.deepEqual(out.warnings, []);
    assert.equal(out.moved.length, 3);
    for (const folder of ['功能测试用例', '性能测试用例', '接口测试用例', '自动化测试用例']) {
      assert.ok(fs.statSync(path.join(base, folder)).isDirectory());
    }
    assert.equal(fs.existsSync(path.join(base, '功能测试')), false);
    assert.equal(fs.existsSync(path.join(base, '备份列表')), false);
    assert.equal(fs.readFileSync(path.join(base, '功能测试用例/a.md'), 'utf8'), 'old folder');
    assert.equal(
      fs.readFileSync(path.join(base, '功能测试用例/产品_功能测试用例.xlsx'), 'utf8'),
      'flat',
    );
    assert.equal(
      fs.readFileSync(path.join(base, '功能测试用例/备份列表/产品_功能测试用例_bak.xlsx'), 'utf8'),
      'backup',
    );
    assert.equal(fs.readFileSync(path.join(base, '说明.md'), 'utf8'), 'unknown');
    const review = JSON.parse(fs.readFileSync(path.join(root, '用例评审/用例评审.json'), 'utf8'));
    assert.equal(review.files[0].path, '功能测试用例/a.md');
    assert.equal(review.files[0].hash, 'same');
    const projects = JSON.parse(
      fs.readFileSync(path.join(root, '.lantern/local/case-automation/projects.json'), 'utf8'),
    );
    assert.equal(projects.files['功能测试用例/产品_功能测试用例.xlsx'].projectId, 'p');
    const links = JSON.parse(
      fs.readFileSync(path.join(root, '.lantern/local/case-automation/links.json'), 'utf8'),
    );
    assert.equal(links.items[0].source.casePath, '功能测试用例/a.md');
    assert.deepEqual(migrateCaseDirectories(root).moved, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('同名文件冲突时保留两份文件，未启用的空空间不建目录', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-case-conflict-'));
  try {
    assert.deepEqual(migrateCaseDirectories(root), { moved: [], warnings: [] });
    assert.equal(fs.existsSync(path.join(root, '用例管理')), false);
    for (const folder of ['功能测试', '功能测试用例']) {
      fs.mkdirSync(path.join(root, '用例管理', folder), { recursive: true });
      fs.writeFileSync(path.join(root, '用例管理', folder, 'a.md'), folder);
    }
    assert.match(migrateCaseDirectories(root).warnings.join(), /同名/);
    for (const folder of ['功能测试', '功能测试用例']) {
      assert.equal(fs.readFileSync(path.join(root, '用例管理', folder, 'a.md'), 'utf8'), folder);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
