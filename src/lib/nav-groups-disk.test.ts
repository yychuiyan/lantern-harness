/**
 * 分组 = 物理归档：菜单分组的成员在磁盘上应搬进分组文件夹，取消分组后搬回空间根。
 * 这些用例直接用临时空间目录跑 syncNavGroups / scanNavGroups，不启动服务。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  autoEnableDetectedPlugins,
  markPluginsDisabled,
  scanNavGroups,
  syncNavGroups,
} from '../../builtin/session/lh-nav-groups.mjs';
import { prepareSpaceDir } from '../../cli/data-root.mjs';
import { resolveContentRoot } from '../../builtin/session/space-layout.mjs';
import { DOC_ROOT_DIRS } from '../../lh-plugins/lh-project-docs.mjs';
import { PM_ENTITY_META, pmEntityPath } from '../../lh-plugins/lh-pm.mjs';
import {
  REQ_ANALYSIS_DIR_NAME,
  REQ_ANALYSIS_STORE_FILE,
  reqAnalysisStorePath,
} from '../../lh-plugins/lh-req-analysis.mjs';
import { REPORT_KINDS, REPORT_ROOT_DIR } from '../../lh-plugins/lh-reports.mjs';
import {
  TASK_DIR_NAME,
  TASK_STORE_FILE,
  TODO_DIR_NAME,
  TODO_STORE_FILE,
} from '../../lh-plugins/lh-work-store.mjs';

const REQ = DOC_ROOT_DIRS.requirements.dirName;
const CASES = DOC_ROOT_DIRS.cases.dirName;

let space = '';

function write(rel: string, body: string) {
  const abs = path.join(space, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, 'utf8');
}

function exists(rel: string) {
  return fs.existsSync(path.join(space, rel));
}

describe('分组文件夹与内容目录', () => {
  before(() => {
    space = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-nav-'));
    write(`${REQ}/a.md`, '# a');
    write(`${CASES}/b.md`, '# b');
  });

  after(() => {
    try {
      fs.rmSync(space, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('组内菜单对应的内容目录搬进分组文件夹', () => {
    const out = syncNavGroups(space, [{ id: 'g_docs', name: '文档组', items: ['requirements'] }]);
    assert.deepEqual(out.warnings, []);
    assert.equal(exists(`文档组/${REQ}/a.md`), true, '内容应跟着分组走');
    assert.equal(exists(`${REQ}`), false, '空间根上不应再留同名目录');
    assert.equal(exists(`${CASES}/b.md`), true, '未分组的内容不动');
    assert.equal(resolveContentRoot(space, REQ).grouped, true);
    assert.equal(exists(`${CASES}`), true);
  });

  it('从文件夹结构也能还原出组内菜单', () => {
    const scanned = scanNavGroups(space);
    const g = scanned.groups.find((x) => x.name === '文档组');
    assert.ok(g, '应识别出文档组');
    assert.deepEqual(g!.items, ['requirements']);
  });

  it('取消分组后内容目录搬回空间根', () => {
    const out = syncNavGroups(space, []);
    assert.deepEqual(out.warnings, []);
    assert.equal(exists(`${REQ}/a.md`), true);
    assert.equal(exists(`文档组/${REQ}`), false);
    assert.equal(exists('文档组'), false, '取消分组后分组文件夹不应残留');
    assert.equal(resolveContentRoot(space, REQ).grouped, false);
  });

  it('删除分组时组内内容先搬出来，再删空的分组目录', () => {
    syncNavGroups(space, [{ id: 'g_cases', name: '用例组', items: ['cases'] }]);
    assert.equal(exists(`用例组/${CASES}/b.md`), true);

    const out = syncNavGroups(space, []);
    assert.deepEqual(out.warnings, []);
    assert.equal(exists(`${CASES}/b.md`), true, '内容不能跟着分组一起消失');
    assert.equal(exists('用例组'), false, '只剩清单的分组目录应被删掉');
  });

  it('分组名与内容根同名时接管该目录，不再生成「 (分组)」副本', () => {
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-nav-reserved-'));
    fs.mkdirSync(path.join(own, CASES), { recursive: true });
    fs.writeFileSync(path.join(own, CASES, 'c.md'), '# c', 'utf8');
    const out = syncNavGroups(own, [{ id: 'g_same', name: CASES, items: ['templates'] }]);
    assert.deepEqual(out.warnings, []);
    // 空间里只留一个同名目录：原内容根被收进分组里，对应菜单项一并并入本组
    assert.equal(fs.existsSync(path.join(own, `${CASES} (分组)`)), false, '不应再生成副本目录');
    assert.equal(fs.existsSync(path.join(own, CASES, '.group.json')), true);
    assert.equal(fs.readFileSync(path.join(own, CASES, CASES, 'c.md'), 'utf8'), '# c');
    assert.equal(out.groups[0]?.name, CASES, '返回给界面的应是用户取的名字');
    assert.deepEqual([...out.groups[0]!.items].sort(), ['cases', 'templates']);

    // 重新扫描（重启 / 换机器）也还是原名，数据也还找得到
    assert.equal(scanNavGroups(own).groups[0]?.name, CASES);
    assert.equal(resolveContentRoot(own, CASES).abs, path.join(own, CASES, CASES));

    // 老数据：清单里没有 name，文件夹已被改名 → 扫描时还原成原名
    const legacy = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-nav-legacy-'));
    fs.mkdirSync(path.join(legacy, `${CASES} (分组)`), { recursive: true });
    fs.writeFileSync(
      path.join(legacy, `${CASES} (分组)`, '.group.json'),
      '{"id":"g_legacy","items":["cases"]}\n',
      'utf8',
    );
    assert.equal(scanNavGroups(legacy).groups[0]?.name, CASES);

    fs.rmSync(own, { recursive: true, force: true });
    fs.rmSync(legacy, { recursive: true, force: true });
  });

  it('用例子分组直接复用内容根，父组不会抢走子组菜单', () => {
    const nested = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-nav-nested-reserved-'));
    const parent = '测试管理';
    const child = '用例管理';
    fs.mkdirSync(path.join(nested, parent, CASES, '功能测试'), { recursive: true });
    fs.writeFileSync(path.join(nested, parent, CASES, '功能测试', 'a.md'), '# a', 'utf8');
    fs.writeFileSync(
      path.join(nested, parent, '.group.json'),
      JSON.stringify({ id: 'g_parent', items: ['caseExecution'] }),
      'utf8',
    );

    const out = syncNavGroups(nested, [
      { id: 'g_parent', name: parent, items: ['caseExecution'] },
      {
        id: 'g_child',
        name: child,
        parentId: 'g_parent',
        items: ['cases', 'caseApi', 'casePerformance', 'caseAutomation'],
      },
    ]);
    assert.deepEqual(out.warnings, []);
    const childDir = path.join(nested, parent, child);
    assert.equal(fs.readFileSync(path.join(childDir, '功能测试用例', 'a.md'), 'utf8'), '# a');
    assert.equal(
      resolveContentRoot(nested, CASES).abs,
      childDir,
      '内容根应解析到子分组内的用例目录',
    );

    const scanned = scanNavGroups(nested).groups;
    const parentGroup = scanned.find((g) => g.id === 'g_parent');
    const childGroup = scanned.find((g) => g.id === 'g_child');
    assert.deepEqual(parentGroup?.items, ['caseExecution']);
    assert.deepEqual([...(childGroup?.items ?? [])].sort(), [
      'caseApi',
      'caseAutomation',
      'casePerformance',
      'cases',
    ]);

    // 兼容旧布局：子分组文件夹曾直接叫「用例管理」，扫描也不能把它当内容根。
    const legacyChild = path.join(nested, parent, `${child} (分组)`);
    fs.renameSync(childDir, legacyChild);
    fs.writeFileSync(
      path.join(legacyChild, '.group.json'),
      JSON.stringify({ id: 'g_legacy_child', items: ['cases'] }),
      'utf8',
    );
    const legacyScanned = scanNavGroups(nested).groups;
    assert.deepEqual(legacyScanned.find((g) => g.id === 'g_parent')?.items, ['caseExecution']);
    assert.deepEqual(legacyScanned.find((g) => g.id === 'g_legacy_child')?.items, ['cases']);

    fs.rmSync(nested, { recursive: true, force: true });
  });

  it('兜底分组与内容根同名时收敛数字副本并清理旧子分组', () => {
    const fallback = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-nav-fallback-reserved-'));
    const top = CASES;
    const parent = '测试管理';
    const oldChild = '用例管理 (分组)';
    fs.mkdirSync(path.join(fallback, top, `${top} 2`, '功能测试'), { recursive: true });
    fs.writeFileSync(path.join(fallback, top, `${top} 2`, '功能测试', 'a.md'), '# a', 'utf8');
    fs.writeFileSync(
      path.join(fallback, top, '.group.json'),
      JSON.stringify({
        id: 'g_top',
        items: ['cases', 'caseApi', 'casePerformance', 'caseAutomation'],
      }),
      'utf8',
    );
    fs.mkdirSync(path.join(fallback, parent, oldChild), { recursive: true });
    fs.writeFileSync(
      path.join(fallback, parent, oldChild, '.group.json'),
      JSON.stringify({ id: 'g_old_child', items: ['caseOther'] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(fallback, parent, '.group.json'),
      JSON.stringify({ id: 'g_parent', items: ['caseExecution'] }),
      'utf8',
    );

    const out = syncNavGroups(fallback, [
      {
        id: 'g_top',
        name: top,
        items: ['cases', 'caseApi', 'casePerformance', 'caseAutomation', 'caseOther'],
      },
      { id: 'g_parent', name: parent, items: ['caseExecution'] },
    ]);
    assert.deepEqual(out.warnings, []);
    assert.equal(fs.readFileSync(path.join(fallback, top, '功能测试用例', 'a.md'), 'utf8'), '# a');
    assert.equal(fs.existsSync(path.join(fallback, top, `${top} 2`)), false);
    assert.equal(fs.existsSync(path.join(fallback, parent, oldChild)), false);
    assert.equal(resolveContentRoot(fallback, CASES).abs, path.join(fallback, top));
    assert.deepEqual([...(out.groups.find((g) => g.id === 'g_top')?.items ?? [])].sort(), [
      'caseApi',
      'caseAutomation',
      'caseOther',
      'casePerformance',
      'cases',
    ]);

    fs.rmSync(fallback, { recursive: true, force: true });
  });

  it('同名用例分组迁移重复层、保留平铺文件和备份，重复同步与取消分组不丢数据', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-case-direct-'));
    try {
      const base = path.join(root, CASES);
      fs.mkdirSync(path.join(base, CASES, '功能测试', '备份列表'), { recursive: true });
      fs.mkdirSync(path.join(base, '功能测试'), { recursive: true });
      fs.writeFileSync(path.join(base, CASES, '功能测试', 'a.md'), 'a');
      fs.writeFileSync(path.join(base, '功能测试', 'b.md'), 'b');
      fs.writeFileSync(path.join(base, CASES, '功能测试', '备份列表', 'old.md'), 'backup');
      fs.writeFileSync(path.join(base, CASES, '旧_功能测试用例.xlsx'), 'legacy');
      fs.mkdirSync(path.join(base, CASES, '自动化测试'));
      fs.writeFileSync(path.join(base, CASES, '自动化测试', 'auto.md'), 'auto');
      const groups = [
        {
          id: 'g_cases',
          name: CASES,
          items: ['cases', 'caseApi', 'casePerformance', 'caseAutomation'],
        },
      ];
      fs.writeFileSync(path.join(base, '.group.json'), JSON.stringify(groups[0]));
      assert.equal(resolveContentRoot(root, CASES).abs, path.join(base, CASES));
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(syncNavGroups(root, groups).warnings, []);
        assert.equal(resolveContentRoot(root, CASES).abs, base);
        assert.deepEqual(scanNavGroups(root).groups[0]?.items, groups[0].items);
        assert.equal(fs.readFileSync(path.join(base, '自动化测试用例', 'auto.md'), 'utf8'), 'auto');
        assert.equal(fs.existsSync(path.join(base, CASES)), false);
        assert.equal(fs.readFileSync(path.join(base, '功能测试用例', 'a.md'), 'utf8'), 'a');
        assert.equal(fs.readFileSync(path.join(base, '功能测试用例', 'b.md'), 'utf8'), 'b');
        assert.equal(
          fs.readFileSync(path.join(base, '功能测试用例', '备份列表', 'old.md'), 'utf8'),
          'backup',
        );
        assert.equal(
          fs.readFileSync(path.join(base, '功能测试用例', '旧_功能测试用例.xlsx'), 'utf8'),
          'legacy',
        );
      }
      assert.deepEqual(syncNavGroups(root, []).warnings, []);
      assert.equal(fs.existsSync(path.join(base, '.group.json')), false);
      assert.equal(fs.readFileSync(path.join(base, '功能测试用例', 'a.md'), 'utf8'), 'a');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('直接用例分组改名、移入父组再取消后仍能解析文件', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-case-rename-'));
    try {
      const base = path.join(root, CASES);
      fs.mkdirSync(path.join(base, '功能测试'), { recursive: true });
      fs.writeFileSync(path.join(base, '功能测试', 'a.md'), 'a');
      const variants = [
        [{ id: 'g', name: CASES, items: ['cases', 'caseApi'] }],
        [{ id: 'g', name: '测试用例', items: ['cases', 'caseApi'] }],
        [{ id: 'g', name: CASES, items: ['cases', 'caseApi'] }],
        [
          { id: 'parent', name: '测试管理', items: [] },
          { id: 'g', name: CASES, parentId: 'parent', items: ['cases', 'caseApi'] },
        ],
        [],
      ];
      for (const groups of variants) {
        assert.deepEqual(syncNavGroups(root, groups).warnings, []);
        const resolved = resolveContentRoot(root, CASES).abs;
        assert.equal(fs.readFileSync(path.join(resolved, '功能测试用例', 'a.md'), 'utf8'), 'a');
        assert.equal(fs.existsSync(path.join(resolved, CASES)), false);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('重复层存在同名文件时保持旧布局与两份内容', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-case-conflict-'));
    try {
      const base = path.join(root, CASES);
      fs.mkdirSync(path.join(base, CASES, '功能测试'), { recursive: true });
      fs.mkdirSync(path.join(base, '功能测试用例'), { recursive: true });
      fs.mkdirSync(path.join(base, '功能测试'), { recursive: true });
      fs.writeFileSync(path.join(base, CASES, '功能测试', 'a.md'), 'old');
      fs.writeFileSync(path.join(base, '功能测试用例', 'a.md'), 'new');
      fs.writeFileSync(path.join(base, '功能测试', 'a.md'), 'conflict');
      const groups = [{ id: 'g_cases', name: CASES, items: ['cases'] }];
      fs.writeFileSync(path.join(base, '.group.json'), JSON.stringify(groups[0]));
      assert.match(syncNavGroups(root, groups).warnings.join(), /同名内容/);
      assert.equal(resolveContentRoot(root, CASES).abs, path.join(base, CASES));
      assert.equal(fs.readFileSync(path.join(base, CASES, '功能测试', 'a.md'), 'utf8'), 'old');
      assert.equal(fs.readFileSync(path.join(base, '功能测试用例', 'a.md'), 'utf8'), 'new');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('待办 / 任务 / 工作汇报的数据目录也跟着分组走', () => {
    write(`${TODO_DIR_NAME}/${TODO_STORE_FILE}`, '{"items":[]}\n');
    write(`${TASK_DIR_NAME}/${TASK_STORE_FILE}`, '{"items":[]}\n');
    const reportRel = `${REPORT_ROOT_DIR}/${REPORT_KINDS.day}/2026-10-18.md`;
    write(reportRel, '# 今天的日报');

    const out = syncNavGroups(space, [
      { id: 'g_work', name: '待办管理', items: ['todos', 'tasks', 'reports'] },
    ]);
    assert.deepEqual(out.warnings, []);
    assert.equal(exists(`待办管理/${TODO_DIR_NAME}/${TODO_STORE_FILE}`), true);
    assert.equal(exists(`待办管理/${TASK_DIR_NAME}/${TASK_STORE_FILE}`), true);
    assert.equal(exists(`待办管理/${reportRel}`), true);
    assert.equal(exists(TODO_DIR_NAME), false);
    assert.equal(resolveContentRoot(space, TODO_DIR_NAME).grouped, true);
    assert.equal(resolveContentRoot(space, REPORT_ROOT_DIR).grouped, true);

    // 只看文件夹结构也能还原出这三个菜单项
    const g = scanNavGroups(space).groups.find((x) => x.name === '待办管理');
    assert.ok(g, '应识别出待办管理分组');
    assert.deepEqual([...g!.items].sort(), ['reports', 'tasks', 'todos']);

    // 取消分组：数据目录搬回空间根，分组文件夹本身也不应留下
    syncNavGroups(space, []);
    assert.equal(exists(`${TODO_DIR_NAME}/${TODO_STORE_FILE}`), true);
    assert.equal(exists(reportRel), true);
    assert.equal(exists('待办管理'), false);
    assert.equal(resolveContentRoot(space, TODO_DIR_NAME).grouped, false);
  });

  it('项目管理 / 需求分析的数据目录跟着分组走，插件仍能读到', () => {
    // 分组名与 PM 数据目录同名：分组直接接管这个目录，不再出现「需求管理 (分组)」
    write(
      `${PM_ENTITY_META.requirements.dir}/${PM_ENTITY_META.requirements.file}`,
      '{"items":[]}\n',
    );
    write(`${REQ_ANALYSIS_DIR_NAME}/${REQ_ANALYSIS_STORE_FILE}`, '{"docs":[]}\n');

    const out = syncNavGroups(space, [
      {
        id: 'g_pm',
        name: PM_ENTITY_META.requirements.dir,
        items: ['pmRequirements', 'reqAnalysis'],
      },
    ]);
    assert.deepEqual(out.warnings, []);
    const groupDir = PM_ENTITY_META.requirements.dir;
    assert.equal(
      exists(`${groupDir}/${PM_ENTITY_META.requirements.dir}/${PM_ENTITY_META.requirements.file}`),
      true,
      '需求管理数据目录应搬进分组',
    );
    assert.equal(
      exists(`${groupDir}/${REQ_ANALYSIS_DIR_NAME}/${REQ_ANALYSIS_STORE_FILE}`),
      true,
      '需求分析目录应搬进分组',
    );
    assert.equal(exists(`${groupDir} (分组)`), false, '不应再出现避让用的副本目录');
    assert.equal(exists(REQ_ANALYSIS_DIR_NAME), false);

    // 插件侧按解析后的位置读写，搬家后依然能读到
    assert.equal(
      pmEntityPath(space, 'requirements'),
      path.join(space, groupDir, PM_ENTITY_META.requirements.dir, PM_ENTITY_META.requirements.file),
    );
    assert.equal(
      reqAnalysisStorePath(space),
      path.join(space, groupDir, REQ_ANALYSIS_DIR_NAME, REQ_ANALYSIS_STORE_FILE),
    );

    // 只看文件夹结构也能还原这两个菜单项
    const g = scanNavGroups(space).groups.find((x) => x.id === 'g_pm');
    assert.ok(g, '应识别出分组');
    assert.deepEqual([...g!.items].sort(), ['pmRequirements', 'reqAnalysis']);

    // 取消分组：搬回空间根，插件路径随之落回根目录
    syncNavGroups(space, []);
    assert.equal(
      exists(`${PM_ENTITY_META.requirements.dir}/${PM_ENTITY_META.requirements.file}`),
      true,
    );
    assert.equal(exists(`${REQ_ANALYSIS_DIR_NAME}/${REQ_ANALYSIS_STORE_FILE}`), true);
    assert.equal(exists(`${groupDir}/.group.json`), false, '解散后不应再留分组清单');
    assert.equal(
      pmEntityPath(space, 'requirements').startsWith(
        path.join(space, PM_ENTITY_META.requirements.dir),
      ),
      true,
    );
    assert.equal(
      reqAnalysisStorePath(space),
      path.join(space, REQ_ANALYSIS_DIR_NAME, REQ_ANALYSIS_STORE_FILE),
    );
  });

  it('分组叫「需求管理」而组里没选需求管理菜单时，合并成一个目录而不是留两份', () => {
    const pool = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-nav-merge-'));
    const pm = PM_ENTITY_META.requirements.dir;
    const put = (rel: string, body: string) => {
      const abs = path.join(pool, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body, 'utf8');
    };
    put(`${pm}/${PM_ENTITY_META.requirements.file}`, '{"items":[{"id":"r1"}]}\n');
    put(`${REQ_ANALYSIS_DIR_NAME}/${REQ_ANALYSIS_STORE_FILE}`, '{"docs":[]}\n');
    put(`${REQ}/a.md`, '# a');

    const out = syncNavGroups(pool, [
      { id: 'g_req', name: '需求管理', items: ['requirements', 'reqAnalysis'] },
    ]);
    assert.deepEqual(out.warnings, []);
    // 只剩一个「需求管理」目录：组内装需求文档库 / 需求分析 / 需求管理数据
    assert.equal(fs.existsSync(path.join(pool, '需求管理 (分组)')), false);
    assert.equal(fs.existsSync(path.join(pool, `${REQ}`)), false);
    assert.equal(
      fs.readFileSync(path.join(pool, pm, pm, PM_ENTITY_META.requirements.file), 'utf8'),
      '{"items":[{"id":"r1"}]}\n',
    );
    assert.equal(
      pmEntityPath(pool, 'requirements'),
      path.join(pool, pm, pm, PM_ENTITY_META.requirements.file),
    );
    // 需求管理菜单被并入分组，侧栏不再和分组重名
    assert.deepEqual([...(out.groups[0]?.items ?? [])].sort(), [
      'pmRequirements',
      'reqAnalysis',
      'requirements',
    ]);
    assert.equal(scanNavGroups(pool).groups[0]?.name, '需求管理');

    fs.rmSync(pool, { recursive: true, force: true });
  });

  it('旧版本留下的残留文件夹：数据搬回空间根后空目录被清掉', () => {
    // 现场形态：清单已被删（不再算分组），数据还留在里面，空间根只有插件铺出来的空壳
    const loose = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-nav-orphan-'));
    const put = (rel: string, body: string) => {
      const abs = path.join(loose, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body, 'utf8');
    };
    put(`${TODO_DIR_NAME}/${TODO_STORE_FILE}`, '{"items":[1]}\n');
    put(`${TASK_DIR_NAME}/${TASK_STORE_FILE}`, '{"items":[2]}\n');
    put('待办管理/.group.json', '{"id":"g_old","items":["todos","tasks"]}\n');
    syncNavGroups(loose, [{ id: 'g_old', name: '待办管理', items: ['todos', 'tasks'] }]);
    fs.rmSync(path.join(loose, '待办管理', '.group.json'), { force: true });
    fs.mkdirSync(path.join(loose, TODO_DIR_NAME), { recursive: true });
    fs.mkdirSync(path.join(loose, TASK_DIR_NAME), { recursive: true });

    const out = syncNavGroups(loose, []);
    assert.equal(
      fs.readFileSync(path.join(loose, TODO_DIR_NAME, TODO_STORE_FILE), 'utf8'),
      '{"items":[1]}\n',
      '数据要原样搬回来',
    );
    assert.equal(fs.existsSync(path.join(loose, '待办管理')), false, '残留空目录应被清掉');
    assert.ok(
      out.warnings.some((w) => w.includes('待办管理')),
      '应给出清理提示',
    );

    fs.rmSync(loose, { recursive: true, force: true });
  });
});

describe('新建空间的插件默认开关', () => {
  const prevXdg = process.env.XDG_CONFIG_HOME;
  let fresh = '';
  let defaults: Record<string, boolean> = {};

  before(() => {
    // 隔离识别账本，避免写进真实的 ~/.config
    process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-user-cfg-'));
    fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-fresh-space-'));
    prepareSpaceDir(fresh);
    const raw = fs.readFileSync(
      path.join(fresh, '.lantern', 'config', 'app.defaults.json'),
      'utf8',
    );
    defaults = (JSON.parse(raw).plugins ?? {}) as Record<string, boolean>;
  });

  after(() => {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    try {
      fs.rmSync(fresh, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('扩展插件默认关闭', () => {
    for (const id of [
      'cases',
      'caseGen',
      'knowledgeLib',
      'knowledgeGen',
      'requirements',
      'templates',
      'knowledge',
      'memory',
      'pluginDev',
    ]) {
      assert.equal(defaults[id], false, `${id} 新建空间默认应关闭`);
    }
    // 生成提示词归到内置插件且默认打开，不需要开关
  });

  it('种子文件不触发自动开插件，用户放入内容后仍会', () => {
    const seeded = autoEnableDetectedPlugins(fresh, defaults, []);
    assert.equal(seeded.changed, false, '种子文件不应让插件自动打开');
    assert.equal(seeded.plugins.templates, false);

    const dir = path.join(fresh, DOC_ROOT_DIRS.cases.dirName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.md'), '# a', 'utf8');
    const out = autoEnableDetectedPlugins(fresh, defaults, []);
    assert.equal(out.plugins.cases, true, '用户放入的内容仍应自动打开对应插件');
  });

  it('用户手动关掉的插件不会被自动识别重新打开', () => {
    // 第二个空间：内容已存在，但用户在自动识别之前就关掉了 cases
    const space2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-manual-off-'));
    fs.mkdirSync(path.join(space2, '.lantern'), { recursive: true });
    fs.writeFileSync(
      path.join(space2, '.lantern', 'space.json'),
      JSON.stringify({ kind: 'lantern-harness-space', id: 'sp_off', name: '手动关闭' }),
      'utf8',
    );
    fs.mkdirSync(path.join(space2, DOC_ROOT_DIRS.cases.dirName), { recursive: true });
    fs.writeFileSync(path.join(space2, DOC_ROOT_DIRS.cases.dirName, 'a.md'), '# a', 'utf8');

    markPluginsDisabled(space2, ['cases']);
    const out = autoEnableDetectedPlugins(space2, { ...defaults, cases: false }, []);
    assert.equal(out.plugins.cases, false, '手动关闭的开关应保持关闭');

    fs.rmSync(space2, { recursive: true, force: true });
  });

  it('空间目录改名后不会重跑自动识别并覆盖开关', () => {
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-rename-a-'));
    fs.mkdirSync(path.join(before, '.lantern'), { recursive: true });
    fs.writeFileSync(
      path.join(before, '.lantern', 'space.json'),
      JSON.stringify({ kind: 'lantern-harness-space', id: 'sp_rename', name: '改名空间' }),
      'utf8',
    );
    fs.mkdirSync(path.join(before, DOC_ROOT_DIRS.cases.dirName), { recursive: true });
    fs.writeFileSync(path.join(before, DOC_ROOT_DIRS.cases.dirName, 'a.md'), '# a', 'utf8');
    const first = autoEnableDetectedPlugins(before, defaults, []);
    assert.equal(first.plugins.cases, true);

    // 用户随即关掉，并把整个空间目录改名
    const after = `${before}-renamed`;
    fs.renameSync(before, after);
    const second = autoEnableDetectedPlugins(after, { ...defaults, cases: false }, []);
    assert.equal(second.plugins.cases, false, '改名后不应因为账本换 key 而重新打开');

    fs.rmSync(after, { recursive: true, force: true });
  });
});
