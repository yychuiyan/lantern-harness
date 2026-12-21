import { browserSkillAction } from './browser-skill-store';
import { spaceScopedKey } from './space-scope';

export interface SpaceSkill {
  id: string;
  key: string;
  group: string;
  name: string;
  variant: string;
  owner: string;
  pluginRefs: string[];
  source: 'bundled' | 'prompt' | 'custom' | 'imported' | string;
  system: boolean;
  kind: string;
  description: string;
  enabled: boolean;
  active: boolean;
  pluginActive: boolean;
  foundation: boolean;
  version: number;
  legacyPath: string;
  updatedAt: string;
}
export interface SkillDetail extends SpaceSkill {
  content: string;
  instructions: string;
  hash: string;
  resources: string[];
}

let browserMode = false;
const SPACE_SKILLS_CACHE = 'tw.space.skills.v1';
export const SPACE_SKILLS_CACHE_TTL_MS = 30_000;

type SpaceSkillsCache = {
  savedAt: number;
  skills: SpaceSkill[];
};

let migratePromise: Promise<unknown> | null = null;
let loadPromise: Promise<SpaceSkill[]> | null = null;
let loadSeq = 0;

function cacheKey(): string {
  return spaceScopedKey(SPACE_SKILLS_CACHE);
}

/** 技能列表首帧缓存。只缓存元数据，不把正文塞进浏览器存储。 */
export function readSpaceSkillsCache(): SpaceSkillsCache | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const raw = sessionStorage.getItem(cacheKey());
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SpaceSkillsCache>;
    if (!Array.isArray(parsed.skills) || typeof parsed.savedAt !== 'number') return null;
    return { savedAt: parsed.savedAt, skills: parsed.skills as SpaceSkill[] };
  } catch {
    return null;
  }
}

function writeSpaceSkillsCache(skills: SpaceSkill[]): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    const value: SpaceSkillsCache = { savedAt: Date.now(), skills };
    sessionStorage.setItem(cacheKey(), JSON.stringify(value));
  } catch {
    // 隐私模式写不进去时仍正常展示本次加载结果。
  }
}

function clearSpaceSkillsCache(): void {
  loadSeq += 1;
  try {
    if (typeof sessionStorage === 'undefined') return;
    sessionStorage.removeItem(cacheKey());
  } catch {
    // 忽略浏览器存储不可用。
  }
}

export function isSpaceSkillsCacheFresh(cache: SpaceSkillsCache): boolean {
  return Date.now() - cache.savedAt < SPACE_SKILLS_CACHE_TTL_MS;
}

async function ensureSpaceSkillsMigrated(): Promise<void> {
  if (!migratePromise) {
    migratePromise = skillRequest('migrate').catch((error) => {
      migratePromise = null;
      throw error;
    });
  }
  await migratePromise;
}

/**
 * 读取技能元数据列表。默认直接命中当前页会话缓存；传 refresh=true 时重新
 * 拉取权威列表并更新缓存。同一时刻的普通加载会复用同一个请求。
 */
export async function loadSpaceSkills(options: { refresh?: boolean } = {}): Promise<SpaceSkill[]> {
  const refresh = options.refresh === true;
  const cached = readSpaceSkillsCache();
  if (!refresh && cached) return cached.skills;
  if (!refresh && loadPromise) return loadPromise;

  const seq = ++loadSeq;
  const task = (async () => {
    await ensureSpaceSkillsMigrated();
    const data = await skillRequest<{ skills: SpaceSkill[] }>('list');
    if (seq === loadSeq) writeSpaceSkillsCache(data.skills);
    return data.skills;
  })();
  loadPromise = task;
  const clear = () => {
    if (loadPromise === task) loadPromise = null;
  };
  task.then(clear, clear);
  return task;
}

export function isBrowserSkillMode(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.spaceService === 'none') {
    return true;
  }
  return browserMode;
}

export async function skillRequest<T>(
  action: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const staticDeployment =
    typeof document !== 'undefined' && document.documentElement.dataset.spaceService === 'none';
  if (staticDeployment) {
    browserMode = true;
    return browserSkillAction(action, args) as T;
  }
  if (browserMode) browserMode = false;
  let res: Response;
  try {
    res = await fetch('/__tb_fs/skill-store', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...args }),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    browserMode = true;
    return browserSkillAction(action, args) as T;
  }
  const text = await res.text();
  let data: { error?: string } & T;
  try {
    data = JSON.parse(text) as { error?: string } & T;
  } catch {
    // GitHub Pages 对未知 /__tb_* 路由会返回 HTML；此时进入在线临时工作区。
    browserMode = true;
    return browserSkillAction(action, args) as T;
  }
  browserMode = false;
  // validate uses ok=false for a valid request with validation errors.
  if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
  return data as T;
}
export async function syncPluginSkills(owner: string, enabled: boolean) {
  const result = await skillRequest('lifecycle', { owner, enabled });
  clearSpaceSkillsCache();
  return result;
}

/** 插件仓库在未进入技能页时也要显示技能分组数。 */
export async function fetchSpaceSkillGroupCount(): Promise<number> {
  const skills = readSpaceSkillsCache()?.skills ?? (await loadSpaceSkills());
  return new Set(skills.map((skill) => skill.group)).size;
}

/** 可供业务插件挂载的技能：使用兼容 legacyPath 作为现有配置值。 */
export async function listMountableSkills(owner?: string): Promise<SpaceSkill[]> {
  await skillRequest('migrate');
  const data = await skillRequest<{ skills: SpaceSkill[] }>('list');
  return data.skills
    .filter(
      (skill) =>
        Boolean(skill.legacyPath) &&
        skill.enabled &&
        (!owner ||
          skill.pluginRefs.includes(owner) ||
          skill.owner === owner ||
          skill.pluginRefs.length === 0),
    )
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

/** 新建技能并返回兼容挂载路径；技能页是后续唯一编辑入口。 */
export async function createMountableSkill(name: string, content: string): Promise<string> {
  const data = await skillRequest<{ skill: SkillDetail }>('create', { name, content });
  if (!data.skill.legacyPath) throw new Error('技能未生成兼容挂载路径');
  return data.skill.legacyPath;
}

/** 确保插件内置技能存在；未改过的种子随代码升级，用户修改保持不动。 */
export async function ensureMountableSkillSeed(
  name: string,
  content: string,
  owner: string,
): Promise<string> {
  const data = await skillRequest<{ legacyPath: string }>('ensure-seed', {
    name,
    content,
    owner,
  });
  return data.legacyPath;
}

/** 读取挂载技能正文；legacyPath 只为兼容已有插件配置。 */
export async function readMountableSkill(legacyPath: string): Promise<string> {
  await skillRequest('migrate');
  const data = await skillRequest<{ skills: SpaceSkill[] }>('list');
  const skill = data.skills.find((item) => item.legacyPath === legacyPath);
  if (!skill) throw new Error('默认技能不存在，请重新打开插件或到技能页启用');
  const detail = await skillRequest<{ skill: SkillDetail }>('read', { id: skill.id });
  return detail.skill.content;
}

/** 某个插件直接推荐或拥有的启用技能。 */
export async function listPluginSkills(owner: string): Promise<SpaceSkill[]> {
  await skillRequest('migrate');
  const data = await skillRequest<{ skills: SpaceSkill[] }>('list');
  return data.skills.filter(
    (skill) => skill.enabled && (skill.owner === owner || skill.pluginRefs.includes(owner)),
  );
}

/**
 * 按插件自动解析默认技能。
 * 传入的兼容路径只用于同组内优先选择，例如功能 / 接口 / 性能 / 自动化用例变体。
 */
export async function resolvePluginSkill(
  owner: string,
  preferredLegacyPaths: readonly string[] = [],
): Promise<{ skill: SpaceSkill; content: string } | null> {
  const skills = await listPluginSkills(owner);
  if (!skills.length) return null;
  const preferred = new Set(preferredLegacyPaths.map((item) => item.trim()).filter(Boolean));
  const skill =
    skills.find((item) => preferred.has(item.legacyPath)) ||
    skills.find((item) => preferred.has(item.name)) ||
    skills[0];
  if (!skill) return null;
  const detail = await skillRequest<{ skill: SkillDetail }>('read', { id: skill.id });
  return { skill, content: detail.skill.content };
}
