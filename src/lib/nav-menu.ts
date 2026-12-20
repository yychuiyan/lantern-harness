/**
 * 侧栏菜单项与用户分组（邮箱文件夹那种：勾选条目，创建/编辑分组）。
 * 默认不带任何分组：菜单平铺，分组由用户创建或由磁盘文件夹扫描得出。
 */
export type NavEntryId =
  | 'dashboard'
  | 'tasks'
  | 'todos'
  | 'lifeKrTodos'
  | 'lifeKrTasks'
  | 'lifeObjectives'
  | 'lifeReviews'
  | 'lifeYearPlans'
  | 'lifeStages'
  | 'projects'
  | 'iterations'
  | 'pmRequirements'
  | 'bugs'
  | 'reports'
  | 'testStats'
  | 'caseExec'
  | 'caseExecution'
  | 'uiAutoProjects'
  | 'uiAuto'
  | 'apiTesting'
  | 'perfTesting'
  | 'qualityGates'
  | 'credentialGovernance'
  | 'assetVersions'
  | 'reqAnalysis'
  | 'reqBreakdowns'
  | 'businessMap'
  | 'defectSubmit'
  | 'cases'
  | 'caseApi'
  | 'casePerformance'
  | 'caseAutomation'
  | 'caseOther'
  | 'knowledgeLib'
  | 'requirements'
  | 'templates'
  | 'testReports'
  | 'testReportApi'
  | 'testReportPerformance';

export type NavOrderKey = `item:${NavEntryId}` | `group:${string}`;

export interface NavEntryDef {
  id: NavEntryId;
  href: string;
  i18n:
    | 'nav.dashboard'
    | 'nav.tasks'
    | 'nav.todos'
    | 'nav.lifeKrTodos'
    | 'nav.lifeKrTasks'
    | 'nav.lifeObjectives'
    | 'nav.lifeReviews'
    | 'nav.lifeYearPlans'
    | 'nav.lifeStages'
    | 'nav.projects'
    | 'nav.iterations'
    | 'nav.requirementsMgmt'
    | 'nav.bugs'
    | 'nav.reports'
    | 'nav.testStats'
    | 'nav.caseExec'
    | 'nav.caseExecution'
    | 'nav.uiAutoProjects'
    | 'nav.uiAuto'
    | 'nav.apiTesting'
    | 'nav.perfTesting'
    | 'nav.qualityGates'
    | 'nav.credentialGovernance'
    | 'nav.assetVersions'
    | 'nav.reqAnalysis'
    | 'nav.reqBreakdowns'
    | 'nav.businessMap'
    | 'nav.defectSubmit'
    | 'nav.caseManage'
    | 'nav.caseFunctional'
    | 'nav.caseApi'
    | 'nav.casePerformance'
    | 'nav.caseAutomation'
    | 'nav.caseOther'
    | 'nav.knowledge'
    | 'nav.requirements'
    | 'nav.templates'
    | 'nav.testReports'
    | 'nav.testReportFunctional'
    | 'nav.testReportApi'
    | 'nav.testReportPerformance';
  /** 对应扩展插件；未设则始终可见 */
  plugin?:
    | 'dashboard'
    | 'tasks'
    | 'todos'
    | 'life'
    | 'projects'
    | 'iterations'
    | 'pmRequirements'
    | 'bugs'
    | 'reports'
    | 'testStats'
    | 'caseExec'
    | 'caseExecution'
    | 'uiAuto'
    | 'apiTesting'
    | 'perfTesting'
    | 'qualityGates'
    | 'credentialGovernance'
    | 'assetVersions'
    | 'reqAnalysis'
    | 'reqBreakdowns'
    | 'businessMap'
    | 'defectSubmit'
    | 'cases'
    | 'knowledgeLib'
    | 'requirements'
    | 'templates'
    | 'testReports';
  match: string;
}

export interface NavMenuGroup {
  id: string;
  name: string;
  items: NavEntryId[];
  /** 子分组的父级；只支持一层 */
  parentId?: string;
}

export const NAV_ENTRIES: readonly NavEntryDef[] = [
  {
    id: 'dashboard',
    href: 'dashboard/',
    i18n: 'nav.dashboard',
    plugin: 'dashboard',
    match: 'dashboard',
  },
  {
    id: 'tasks',
    href: 'tasks/',
    i18n: 'nav.tasks',
    plugin: 'tasks',
    match: 'tasks',
  },
  {
    id: 'todos',
    href: 'todos/',
    i18n: 'nav.todos',
    plugin: 'todos',
    match: 'todos',
  },
  {
    id: 'lifeKrTodos',
    href: 'life/kr-todos/',
    i18n: 'nav.lifeKrTodos',
    plugin: 'life',
    match: 'life/kr-todos',
  },
  {
    id: 'lifeKrTasks',
    href: 'life/kr-tasks/',
    i18n: 'nav.lifeKrTasks',
    plugin: 'life',
    match: 'life/kr-tasks',
  },
  {
    id: 'lifeObjectives',
    href: 'life/objectives/',
    i18n: 'nav.lifeObjectives',
    plugin: 'life',
    match: 'life/objectives',
  },
  {
    id: 'lifeReviews',
    href: 'life/reviews/',
    i18n: 'nav.lifeReviews',
    plugin: 'life',
    match: 'life/reviews',
  },
  {
    id: 'lifeYearPlans',
    href: 'life/year-plans/',
    i18n: 'nav.lifeYearPlans',
    plugin: 'life',
    match: 'life/year-plans',
  },
  {
    id: 'lifeStages',
    href: 'life/stages/',
    i18n: 'nav.lifeStages',
    plugin: 'life',
    match: 'life/stages',
  },
  {
    id: 'projects',
    href: 'pm/projects/',
    i18n: 'nav.projects',
    plugin: 'projects',
    match: 'pm/projects',
  },
  {
    id: 'iterations',
    href: 'pm/iterations/',
    i18n: 'nav.iterations',
    plugin: 'iterations',
    match: 'pm/iterations',
  },
  {
    id: 'pmRequirements',
    href: 'pm/requirements/',
    i18n: 'nav.requirementsMgmt',
    plugin: 'pmRequirements',
    match: 'pm/requirements',
  },
  {
    id: 'bugs',
    href: 'pm/bugs/',
    i18n: 'nav.bugs',
    plugin: 'bugs',
    match: 'pm/bugs',
  },
  {
    id: 'reports',
    href: 'reports/',
    i18n: 'nav.reports',
    plugin: 'reports',
    match: 'reports',
  },
  {
    id: 'testStats',
    href: 'test-stats/',
    i18n: 'nav.testStats',
    plugin: 'testStats',
    match: 'test-stats',
  },
  {
    id: 'caseExec',
    href: 'case-exec/',
    i18n: 'nav.caseExec',
    plugin: 'caseExec',
    match: 'case-exec',
  },
  {
    id: 'caseExecution',
    href: 'case-execution/',
    i18n: 'nav.caseExecution',
    plugin: 'caseExecution',
    match: 'case-execution',
  },
  {
    id: 'uiAutoProjects',
    href: 'test-automation/projects/',
    i18n: 'nav.uiAutoProjects',
    plugin: 'uiAuto',
    match: 'test-automation/projects',
  },
  {
    id: 'uiAuto',
    href: 'test-automation/',
    i18n: 'nav.uiAuto',
    plugin: 'uiAuto',
    match: 'test-automation',
  },
  {
    id: 'apiTesting',
    href: 'api-testing/',
    i18n: 'nav.apiTesting',
    plugin: 'apiTesting',
    match: 'api-testing',
  },
  {
    id: 'perfTesting',
    href: 'perf-testing/',
    i18n: 'nav.perfTesting',
    plugin: 'perfTesting',
    match: 'perf-testing',
  },
  {
    id: 'qualityGates',
    href: 'quality-gates/',
    i18n: 'nav.qualityGates',
    plugin: 'qualityGates',
    match: 'quality-gates',
  },
  {
    id: 'credentialGovernance',
    href: 'credential-governance/',
    i18n: 'nav.credentialGovernance',
    plugin: 'credentialGovernance',
    match: 'credential-governance',
  },
  {
    id: 'assetVersions',
    href: 'asset-versions/',
    i18n: 'nav.assetVersions',
    plugin: 'assetVersions',
    match: 'asset-versions',
  },
  {
    id: 'reqAnalysis',
    href: 'requirement-analysis/',
    i18n: 'nav.reqAnalysis',
    plugin: 'reqAnalysis',
    match: 'requirement-analysis',
  },
  {
    id: 'reqBreakdowns',
    href: 'requirement-breakdowns/',
    i18n: 'nav.reqBreakdowns',
    plugin: 'reqBreakdowns',
    match: 'requirement-breakdowns',
  },
  {
    id: 'businessMap',
    href: 'business-map/',
    i18n: 'nav.businessMap',
    plugin: 'businessMap',
    match: 'business-map',
  },
  {
    id: 'defectSubmit',
    href: 'defect-rules/',
    i18n: 'nav.defectSubmit',
    plugin: 'defectSubmit',
    match: 'defect-rules',
  },
  {
    id: 'cases',
    href: 'cases/functional/',
    i18n: 'nav.caseFunctional',
    plugin: 'cases',
    match: 'cases/functional',
  },
  {
    id: 'caseApi',
    href: 'cases/api/',
    i18n: 'nav.caseApi',
    plugin: 'cases',
    match: 'cases/api',
  },
  {
    id: 'casePerformance',
    href: 'cases/performance/',
    i18n: 'nav.casePerformance',
    plugin: 'cases',
    match: 'cases/performance',
  },
  {
    id: 'caseAutomation',
    href: 'cases/automation/',
    i18n: 'nav.caseAutomation',
    plugin: 'cases',
    match: 'cases/automation',
  },
  {
    id: 'caseOther',
    href: 'cases/other/',
    i18n: 'nav.caseOther',
    plugin: 'cases',
    match: 'cases/other',
  },
  {
    id: 'knowledgeLib',
    href: 'knowledge/',
    i18n: 'nav.knowledge',
    plugin: 'knowledgeLib',
    match: 'knowledge',
  },
  {
    id: 'requirements',
    href: 'requirements/',
    i18n: 'nav.requirements',
    plugin: 'requirements',
    match: 'requirements',
  },
  {
    id: 'templates',
    href: 'templates/',
    i18n: 'nav.templates',
    plugin: 'templates',
    match: 'templates',
  },
  {
    id: 'testReports',
    href: 'test-reports/functional/',
    i18n: 'nav.testReportFunctional',
    plugin: 'testReports',
    match: 'test-reports/functional',
  },
  {
    id: 'testReportApi',
    href: 'test-reports/api/',
    i18n: 'nav.testReportApi',
    plugin: 'testReports',
    match: 'test-reports/api',
  },
  {
    id: 'testReportPerformance',
    href: 'test-reports/performance/',
    i18n: 'nav.testReportPerformance',
    plugin: 'testReports',
    match: 'test-reports/performance',
  },
];

/**
 * 默认不预置任何分组：空间新建时菜单平铺，分组由用户创建或由磁盘文件夹扫描得出。
 * （历史版本曾内置「文档库」分组，导致空空间刷新时闪一下写死的分组。）
 */
export const DEFAULT_NAV_GROUPS: NavMenuGroup[] = [];

export const CASE_TYPE_NAV_ENTRY_IDS = [
  'cases',
  'caseApi',
  'casePerformance',
  'caseAutomation',
  'caseOther',
] as const satisfies readonly NavEntryId[];

/**
 * 旧空间只有「用例管理」一个菜单。一次性迁移时，把缺失的用例类型菜单
 * 插入原菜单所在的同一分组；已经手动放到其它分组的条目保持不动。
 */
export function addMissingCaseTypeSiblings(groups: NavMenuGroup[]): NavMenuGroup[] {
  const grouped = new Set(groups.flatMap((group) => group.items));
  const owner = groups.find((group) => group.items.includes('cases'));
  const missing = CASE_TYPE_NAV_ENTRY_IDS.filter((id) => id !== 'cases' && !grouped.has(id));
  if (!owner || !missing.length) return groups;
  return groups.map((group) => {
    if (group.id !== owner.id) return group;
    const at = group.items.indexOf('cases');
    const items = [...group.items];
    items.splice(at + 1, 0, ...missing);
    return { ...group, items };
  });
}

export const TEST_REPORT_TYPE_NAV_ENTRY_IDS = [
  'testReports',
  'testReportApi',
  'testReportPerformance',
] as const satisfies readonly NavEntryId[];

/**
 * 旧空间只有「报告管理」一个菜单。一次性迁移时，把缺失的报告类型菜单
 * 插入原菜单所在的同一分组；旧菜单 id 继续作为“功能测试报告”。
 */
export function addMissingTestReportTypeSiblings(groups: NavMenuGroup[]): NavMenuGroup[] {
  const grouped = new Set(groups.flatMap((group) => group.items));
  const owner = groups.find((group) => group.items.includes('testReports'));
  const missing = TEST_REPORT_TYPE_NAV_ENTRY_IDS.filter(
    (id) => id !== 'testReports' && !grouped.has(id),
  );
  if (!owner || !missing.length) return groups;
  return groups.map((group) => {
    if (group.id !== owner.id) return group;
    const at = group.items.indexOf('testReports');
    const items = [...group.items];
    items.splice(at + 1, 0, ...missing);
    return { ...group, items };
  });
}

/** 固定条目：不参与分组与手动排序，始终渲染在侧栏底部（帮助中心上方）。 */
export const PINNED_NAV_ENTRIES: readonly NavEntryId[] = [];

export function isPinnedNavEntry(id: NavEntryId): boolean {
  return PINNED_NAV_ENTRIES.includes(id);
}

/** 菜单图标：内置一组线性图标，用户可在菜单的「选择图标」里换 */
export type NavIconId =
  | 'check'
  | 'pencil'
  | 'book'
  | 'fileText'
  | 'layers'
  | 'list'
  | 'folder'
  | 'star'
  | 'database'
  | 'target'
  | 'code'
  | 'flask'
  | 'home'
  | 'clipboard'
  | 'bug'
  | 'calendar'
  | 'chart'
  | 'globe'
  | 'link'
  | 'users'
  | 'terminal'
  | 'tag'
  | 'flag'
  | 'zap'
  | 'dashboard'
  | 'search'
  | 'settings'
  | 'bell'
  | 'clock'
  | 'mail'
  | 'message'
  | 'image'
  | 'video'
  | 'download'
  | 'upload'
  | 'plus'
  | 'trash'
  | 'lock'
  | 'shield'
  | 'key'
  | 'cloud'
  | 'box'
  | 'filter'
  | 'grid'
  | 'pin'
  | 'sparkle'
  | 'rocket'
  | 'eye'
  | 'bookmark'
  | 'archive'
  | 'refresh'
  | 'play'
  | 'map'
  | 'activity'
  | 'cpu'
  | 'briefcase'
  | 'presentation'
  | 'copy'
  | 'save';

export const NAV_ICON_IDS: readonly NavIconId[] = [
  'check',
  'pencil',
  'book',
  'fileText',
  'layers',
  'list',
  'folder',
  'star',
  'database',
  'target',
  'code',
  'flask',
  'home',
  'clipboard',
  'bug',
  'calendar',
  'chart',
  'globe',
  'link',
  'users',
  'terminal',
  'tag',
  'flag',
  'zap',
  'dashboard',
  'search',
  'settings',
  'bell',
  'clock',
  'mail',
  'message',
  'image',
  'video',
  'download',
  'upload',
  'plus',
  'trash',
  'lock',
  'shield',
  'key',
  'cloud',
  'box',
  'filter',
  'grid',
  'pin',
  'sparkle',
  'rocket',
  'eye',
  'bookmark',
  'archive',
  'refresh',
  'play',
  'map',
  'activity',
  'cpu',
  'briefcase',
  'presentation',
  'copy',
  'save',
];

export const DEFAULT_NAV_ICONS: Record<NavEntryId, NavIconId> = {
  dashboard: 'dashboard',
  tasks: 'clipboard',
  todos: 'list',
  lifeKrTodos: 'list',
  lifeKrTasks: 'clipboard',
  lifeObjectives: 'target',
  lifeReviews: 'fileText',
  lifeYearPlans: 'calendar',
  lifeStages: 'flag',
  projects: 'folder',
  iterations: 'calendar',
  pmRequirements: 'fileText',
  bugs: 'bug',
  reports: 'fileText',
  testStats: 'chart',
  caseExec: 'target',
  caseExecution: 'terminal',
  uiAutoProjects: 'layers',
  uiAuto: 'terminal',
  apiTesting: 'link',
  perfTesting: 'activity',
  qualityGates: 'shield',
  credentialGovernance: 'key',
  assetVersions: 'layers',
  reqAnalysis: 'fileText',
  reqBreakdowns: 'layers',
  businessMap: 'map',
  defectSubmit: 'bug',
  cases: 'check',
  caseApi: 'code',
  casePerformance: 'flask',
  caseAutomation: 'terminal',
  caseOther: 'folder',
  knowledgeLib: 'book',
  requirements: 'fileText',
  templates: 'layers',
  testReports: 'fileText',
  testReportApi: 'code',
  testReportPerformance: 'flask',
};

export function isNavIconId(id: unknown): id is NavIconId {
  return typeof id === 'string' && (NAV_ICON_IDS as readonly string[]).includes(id);
}

export function normalizeNavIcons(raw: unknown): Record<NavEntryId, NavIconId> {
  const out = { ...DEFAULT_NAV_ICONS };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const entry of NAV_ENTRIES) {
    const value = (raw as Record<string, unknown>)[entry.id];
    if (isNavIconId(value)) out[entry.id] = value;
  }
  return out;
}

const ENTRY_IDS = new Set<NavEntryId>(NAV_ENTRIES.map((e) => e.id));

export function isNavEntryId(id: unknown): id is NavEntryId {
  return typeof id === 'string' && ENTRY_IDS.has(id as NavEntryId);
}

export function getNavEntry(id: NavEntryId): NavEntryDef {
  return NAV_ENTRIES.find((e) => e.id === id)!;
}

/**
 * 当前路径命中的侧栏菜单项（长的 match 优先，避免前缀互相盖住）。
 * 用于切空间后判断新空间是否还有当前页面对应的菜单。
 */
export function navEntryForPath(pathname: string, base = '/'): NavEntryDef | null {
  const root = base.replace(/\/$/, '');
  const rest = root && pathname.startsWith(root) ? pathname.slice(root.length) : pathname;
  const path = rest.replace(/^\/+/, '');
  if (!path) return null;
  const hit = NAV_ENTRIES.filter((e) => path === e.match || path.startsWith(`${e.match}/`)).sort(
    (a, b) => b.match.length - a.match.length,
  )[0];
  return hit ?? null;
}

export function itemOrderKey(id: NavEntryId): NavOrderKey {
  return `item:${id}`;
}

export function groupOrderKey(id: string): NavOrderKey {
  return `group:${id}`;
}

function uid(): string {
  return `ng_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function cloneDefault(): NavMenuGroup[] {
  return DEFAULT_NAV_GROUPS.map((g) => ({ id: g.id, name: g.name, items: [...g.items] }));
}

export function normalizeNavGroups(raw: unknown, fallbackToDefault = true): NavMenuGroup[] {
  // 磁盘扫描结果为空就是「没有分组」，不能回落到默认分组
  if (raw === undefined || raw === null) return fallbackToDefault ? cloneDefault() : [];
  if (!Array.isArray(raw)) return fallbackToDefault ? cloneDefault() : [];
  const seen = new Set<NavEntryId>();
  const parsed: NavMenuGroup[] = [];
  const usedIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const name = String(o.name ?? '').trim();
    if (!name) continue;
    let id = String(o.id ?? '').trim() || uid();
    if (usedIds.has(id)) id = uid();
    const items: NavEntryId[] = [];
    if (Array.isArray(o.items)) {
      for (const x of o.items) {
        if (!isNavEntryId(x) || seen.has(x)) continue;
        seen.add(x);
        items.push(x);
      }
    }
    const parentId = String(o.parentId ?? '').trim() || undefined;
    usedIds.add(id);
    parsed.push({ id, name, items, parentId });
  }
  const ids = new Set(parsed.map((g) => g.id));
  const cleaned: NavMenuGroup[] = parsed.map((g) => {
    let parentId = g.parentId;
    if (!parentId || parentId === g.id || !ids.has(parentId)) parentId = undefined;
    return parentId ? { ...g, parentId } : { id: g.id, name: g.name, items: g.items };
  });
  const byId = new Map(cleaned.map((g) => [g.id, g]));
  const hoisted: NavMenuGroup[] = cleaned.map((g) => {
    if (!g.parentId) return g;
    const parent = byId.get(g.parentId);
    if (parent?.parentId) {
      const root = parent.parentId;
      return root && root !== g.id && ids.has(root)
        ? { ...g, parentId: root }
        : { id: g.id, name: g.name, items: g.items };
    }
    return g;
  });
  const childOf = new Set(hoisted.map((g) => g.parentId).filter((x): x is string => Boolean(x)));
  return hoisted.filter((g) => g.items.length > 0 || childOf.has(g.id));
}

export function upsertNavGroup(
  groups: NavMenuGroup[],
  draft: { id?: string; name: string; items: NavEntryId[]; parentId?: string },
): { groups: NavMenuGroup[]; id: string } {
  const name = draft.name.trim();
  const items = draft.items.filter((id, i, arr) => isNavEntryId(id) && arr.indexOf(id) === i);
  if (!name || !items.length) return { groups, id: draft.id?.trim() || '' };
  const id = draft.id?.trim() || uid();
  const existing = groups.find((g) => g.id === id);
  let parentId =
    draft.parentId !== undefined ? draft.parentId.trim() || undefined : existing?.parentId;
  if (parentId === id) parentId = undefined;
  if (parentId) {
    const parent = groups.find((g) => g.id === parentId);
    if (!parent) parentId = undefined;
    else if (parent.parentId) parentId = parent.parentId;
  }
  const take = new Set(items);
  const next = groups
    .filter((g) => g.id !== id)
    .map((g) => ({ ...g, items: g.items.filter((x) => !take.has(x)) }));
  next.push(parentId ? { id, name, items, parentId } : { id, name, items });
  return { groups: normalizeNavGroups(next), id };
}

export function childGroupIds(groups: NavMenuGroup[], parentId: string): string[] {
  return groups.filter((g) => g.parentId === parentId).map((g) => g.id);
}

export function listChildGroups(groups: NavMenuGroup[], parentId: string): NavMenuGroup[] {
  return groups.filter((g) => g.parentId === parentId);
}

export function topLevelGroups(groups: NavMenuGroup[]): NavMenuGroup[] {
  return groups.filter((g) => !g.parentId);
}

export function removeNavGroup(groups: NavMenuGroup[], id: string): NavMenuGroup[] {
  const removed = groups.find((g) => g.id === id);
  if (!removed) return groups;
  const rest = groups.filter((g) => g.id !== id);
  if (removed.parentId) {
    return rest.map((g) => {
      if (g.id === removed.parentId) {
        return { ...g, items: [...g.items, ...removed.items] };
      }
      if (g.parentId === id) return { ...g, parentId: removed.parentId };
      return g;
    });
  }
  return rest.map((g) => (g.parentId === id ? { id: g.id, name: g.name, items: g.items } : g));
}

export function addItemToGroup(
  groups: NavMenuGroup[],
  groupId: string,
  itemId: NavEntryId,
): NavMenuGroup[] {
  const g = groups.find((x) => x.id === groupId);
  if (!g || !isNavEntryId(itemId) || g.items.includes(itemId)) return groups;
  return upsertNavGroup(groups, { id: g.id, name: g.name, items: [...g.items, itemId] }).groups;
}

export function removeItemFromGroup(
  groups: NavMenuGroup[],
  itemId: NavEntryId,
): { groups: NavMenuGroup[]; owner: NavMenuGroup | null } {
  const owner = groups.find((g) => g.items.includes(itemId)) ?? null;
  if (!owner) return { groups, owner: null };
  return {
    groups: groups
      .map((g) => (g.id === owner.id ? { ...g, items: g.items.filter((x) => x !== itemId) } : g))
      .filter((g) => g.items.length > 0),
    owner,
  };
}

export function orderAfterLeaveGroup(
  order: readonly string[],
  itemId: NavEntryId,
  owner: NavMenuGroup,
  nextGroups: NavMenuGroup[],
): NavOrderKey[] {
  const itemKey = itemOrderKey(itemId);
  const groupKey = groupOrderKey(owner.id);
  const still = nextGroups.some((g) => g.id === owner.id);
  const idx = order.indexOf(groupKey);
  const filtered = order.filter((k) => k !== itemKey && (still || k !== groupKey));
  const at = idx < 0 ? filtered.length : still ? idx + 1 : idx;
  filtered.splice(at, 0, itemKey);
  return normalizeNavOrder(filtered, nextGroups);
}

export type NavRenderNode =
  { type: 'item'; id: NavEntryId } | { type: 'group'; group: NavMenuGroup };

/** 未分组项按目录顺序；顶层分组出现在其（含子孙）第一个成员原本的位置 */
export function catalogNavRenderList(groups: NavMenuGroup[]): NavRenderNode[] {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const grouped = new Map<NavEntryId, NavMenuGroup>();
  for (const g of groups) {
    const top = g.parentId ? (byId.get(g.parentId) ?? g) : g;
    for (const id of g.items) grouped.set(id, top);
  }
  const emitted = new Set<string>();
  const out: NavRenderNode[] = [];
  for (const entry of NAV_ENTRIES) {
    const g = grouped.get(entry.id);
    if (g) {
      if (emitted.has(g.id)) continue;
      emitted.add(g.id);
      out.push({ type: 'group', group: g });
    } else {
      out.push({ type: 'item', id: entry.id });
    }
  }
  return out;
}

/**
 * 默认顺序：顶层项 / 顶层分组照目录顺序，子分组的 key 紧跟在父组后面。
 * 子分组 key 不参与侧栏顶层渲染，只用来记同一父组内的相对顺序。
 */
export function defaultNavOrder(groups: NavMenuGroup[]): NavOrderKey[] {
  const childrenOf = new Map<string, NavMenuGroup[]>();
  for (const g of groups) {
    if (!g.parentId) continue;
    const list = childrenOf.get(g.parentId);
    if (list) list.push(g);
    else childrenOf.set(g.parentId, [g]);
  }
  const out: NavOrderKey[] = [];
  const emitted = new Set<string>();
  const pushGroup = (g: NavMenuGroup) => {
    if (emitted.has(g.id)) return;
    emitted.add(g.id);
    out.push(groupOrderKey(g.id));
    for (const child of childrenOf.get(g.id) ?? []) pushGroup(child);
  };
  for (const node of catalogNavRenderList(groups)) {
    if (node.type === 'item') out.push(itemOrderKey(node.id));
    else pushGroup(node.group);
  }
  // 目录顺序里没出现的分组（例如父组分面没有自己的菜单项）兜底接在后面
  for (const g of groups) pushGroup(g);
  return out;
}

function validOrderKeys(groups: NavMenuGroup[]): Set<string> {
  const grouped = new Set<NavEntryId>();
  const valid = new Set<string>();
  for (const g of groups) {
    // 顶层与子分组都记顺序：子分组只用相对顺序，渲染时不会出现在顶层
    valid.add(groupOrderKey(g.id));
    for (const id of g.items) grouped.add(id);
  }
  for (const e of NAV_ENTRIES) {
    if (!grouped.has(e.id)) valid.add(itemOrderKey(e.id));
  }
  return valid;
}

/**
 * 后加的菜单项：老空间保存的顺序里没有它们。
 * 这类 key 不一律追加到末尾（会离兄弟项很远），而是插到默认顺序里前一个兄弟项后面。
 * 新增菜单项时把它加进来，并删掉已不再需要的旧项。
 */
const LATE_ADDED_NAV_IDS = new Set<NavEntryId>([
  'uiAutoProjects',
  'caseApi',
  'casePerformance',
  'caseAutomation',
  'caseOther',
  'testReportApi',
  'testReportPerformance',
  'apiTesting',
  'perfTesting',
  'qualityGates',
  'credentialGovernance',
  'assetVersions',
]);

export function normalizeNavOrder(raw: unknown, groups: NavMenuGroup[]): NavOrderKey[] {
  const valid = validOrderKeys(groups);
  const out: NavOrderKey[] = [];
  const seen = new Set<string>();
  const saved = new Set<string>();
  if (Array.isArray(raw)) {
    for (const x of raw) {
      if (typeof x !== 'string' || !valid.has(x) || seen.has(x)) continue;
      saved.add(x);
      seen.add(x);
      out.push(x as NavOrderKey);
    }
  }
  const defaults = defaultNavOrder(groups);
  for (const key of defaults) {
    if (seen.has(key)) continue;
    out.push(key);
    seen.add(key);
  }
  // 老空间缺的新菜单项：挪到默认顺序里的前一个兄弟项后面
  for (let i = 0; i < defaults.length; i += 1) {
    const key = defaults[i];
    if (saved.has(key)) continue;
    const id = key.startsWith('item:') ? (key.slice(5) as NavEntryId) : null;
    if (!id || !LATE_ADDED_NAV_IDS.has(id)) continue;
    let prev: NavOrderKey | '' = '';
    for (let j = i - 1; j >= 0; j -= 1) {
      if (seen.has(defaults[j])) {
        prev = defaults[j];
        break;
      }
    }
    if (!prev) continue;
    const from = out.indexOf(key);
    const at = out.indexOf(prev);
    if (from < 0 || at < 0) continue;
    out.splice(from, 1);
    out.splice(out.indexOf(prev) + 1, 0, key);
  }
  return out;
}

export function buildNavRenderList(
  groups: NavMenuGroup[],
  order?: readonly string[],
): NavRenderNode[] {
  const byGroup = new Map(groups.map((g) => [g.id, g]));
  const groupedItems = new Set(groups.flatMap((g) => g.items));
  const keys = normalizeNavOrder(order, groups);
  const out: NavRenderNode[] = [];
  for (const key of keys) {
    if (key.startsWith('group:')) {
      const g = byGroup.get(key.slice(6));
      // 子分组的 key 只用于父组内排序，不能出现在侧栏顶层
      if (g && !g.parentId) out.push({ type: 'group', group: g });
      continue;
    }
    if (key.startsWith('item:')) {
      const id = key.slice(5);
      if (isNavEntryId(id) && !groupedItems.has(id)) out.push({ type: 'item', id });
    }
  }
  return out;
}

export function orderAfterUpsert(
  order: readonly string[],
  nextGroups: NavMenuGroup[],
  groupId: string,
): NavOrderKey[] {
  const g = nextGroups.find((x) => x.id === groupId);
  if (!g) return normalizeNavOrder(order, nextGroups);
  const take = new Set(g.items.map((id) => itemOrderKey(id)));
  const groupKey = groupOrderKey(groupId);
  // 子分组不占顶层位置：key 紧跟在父组后面，只影响同一父组内的相对顺序
  if (g.parentId) {
    const rest = order.filter((k) => k !== groupKey);
    const parentKey = groupOrderKey(g.parentId);
    const at = rest.indexOf(parentKey);
    const filtered = [...rest];
    if (at < 0) filtered.push(groupKey);
    else filtered.splice(at + 1, 0, groupKey);
    return normalizeNavOrder(filtered, nextGroups);
  }
  const prev = [...order];
  let insertAt = prev.length;
  for (let i = 0; i < prev.length; i++) {
    const k = prev[i];
    if (k === groupKey || take.has(k as NavOrderKey)) {
      insertAt = prev
        .slice(0, i)
        .filter((x) => x !== groupKey && !take.has(x as NavOrderKey)).length;
      break;
    }
  }
  const filtered = prev.filter((k) => k !== groupKey && !take.has(k as NavOrderKey));
  filtered.splice(insertAt, 0, groupKey);
  return normalizeNavOrder(filtered, nextGroups);
}

/**
 * 同一父组下的子分组按 navOrder 的相对顺序排列。
 * 顺序里没有的子分组保持在原数组位置（排在已记录的后面）。
 */
export function orderedChildGroups(
  groups: NavMenuGroup[],
  parentId: string,
  order?: readonly string[],
): NavMenuGroup[] {
  const children = listChildGroups(groups, parentId);
  if (!order?.length || children.length < 2) return children;
  const index = new Map<string, number>();
  order.forEach((key, i) => {
    if (!index.has(key)) index.set(key, i);
  });
  return children
    .map((group, i) => ({ group, i, at: index.get(groupOrderKey(group.id)) }))
    .sort((a, b) => {
      const av = a.at ?? Number.POSITIVE_INFINITY;
      const bv = b.at ?? Number.POSITIVE_INFINITY;
      return av === bv ? a.i - b.i : av - bv;
    })
    .map((x) => x.group);
}

/** 把某个父组下的子分组顺序写回 navOrder（不改动其它分组的 key） */
export function orderAfterChildReorder(
  order: readonly string[],
  groups: NavMenuGroup[],
  parentId: string,
  childIds: readonly string[],
): NavOrderKey[] {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const moved = childIds.filter((id) => byId.get(id)?.parentId === parentId);
  const movedKeys = new Set<string>(moved.map(groupOrderKey));
  const rest = order.filter((k) => !movedKeys.has(k));
  const parentKey = groupOrderKey(parentId);
  const at = rest.indexOf(parentKey);
  const insert = moved.map(groupOrderKey);
  const next = [...rest];
  if (at < 0) next.push(...insert);
  else next.splice(at + 1, 0, ...insert);
  return normalizeNavOrder(next, groups);
}

/** navOrder 里的 key 是否属于子分组（顶层排序弹层要跳过） */
export function isChildGroupKey(key: string, groups: NavMenuGroup[]): boolean {
  if (!key.startsWith('group:')) return false;
  const id = key.slice(6);
  return groups.some((g) => g.id === id && Boolean(g.parentId));
}

export function orderAfterRemove(
  order: readonly string[],
  removed: NavMenuGroup,
  nextGroups: NavMenuGroup[],
  childIds: readonly string[] = [],
): NavOrderKey[] {
  if (removed.parentId) return normalizeNavOrder(order, nextGroups);
  const groupKey = groupOrderKey(removed.id);
  // 删除分组后，组内菜单平铺到侧栏底部（帮助中心上方），而不是占回分组原来的位置
  const append = [
    ...childIds.map((id) => groupOrderKey(id)),
    ...removed.items.map((id) => itemOrderKey(id)),
  ];
  const filtered = order.filter((k) => k !== groupKey);
  filtered.push(...append);
  return normalizeNavOrder(filtered, nextGroups);
}

export function moveNavOrder(
  order: readonly NavOrderKey[],
  key: NavOrderKey,
  dir: -1 | 1,
): NavOrderKey[] {
  const i = order.indexOf(key);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= order.length) return [...order];
  const next = [...order];
  const a = next[i];
  const b = next[j];
  if (a === undefined || b === undefined) return next;
  next[i] = b;
  next[j] = a;
  return next;
}

export function moveListItem<T>(list: readonly T[], id: T, dir: -1 | 1): T[] {
  const i = list.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return [...list];
  const next = [...list];
  const a = next[i];
  const b = next[j];
  if (a === undefined || b === undefined) return next;
  next[i] = b;
  next[j] = a;
  return next;
}

export function reorderList<T>(list: readonly T[], from: T, to: T): T[] {
  const i = list.indexOf(from);
  const j = list.indexOf(to);
  if (i < 0 || j < 0 || i === j) return [...list];
  const next = [...list];
  const [item] = next.splice(i, 1);
  if (item === undefined) return [...list];
  next.splice(j, 0, item);
  return next;
}

export function reorderNavOrder(
  order: readonly NavOrderKey[],
  fromKey: NavOrderKey,
  toKey: NavOrderKey,
): NavOrderKey[] {
  return reorderList(order, fromKey, toKey);
}
