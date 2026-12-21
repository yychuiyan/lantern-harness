/**
 * 版本检测 / 一键更新的前端取数。
 *
 * 约定：这里所有请求都可能因为「服务正在重启」而失败，
 * 因此失败一律返回 null 或 `{ ok: false }`，不向上抛——
 * 调用方需要区分「没有新版本」和「暂时连不上」时看 null。
 */

export type UpdateMode = 'npx' | 'global' | 'dev';

export interface UpdateStatus {
  phase: 'downloading' | 'installing' | 'restarting' | 'done' | 'failed';
  from: string;
  to: string;
  startedAt: string;
  finishedAt: string;
  error: string;
}

export interface UpdateInfo {
  ok: boolean;
  current: string;
  latest: string;
  hasUpdate: boolean;
  mode: UpdateMode;
  pm: string;
  registry: string;
  checkedAt: string;
  error: string;
  status: UpdateStatus | null;
  logPath: string;
}

const API = '/__tb_update';

function normalizeVersion(value: string | undefined): string {
  return String(value ?? '')
    .trim()
    .replace(/^[vV]/, '');
}

/**
 * 更新进行中展示的版本号。
 *
 * 正常情况优先使用本次更新状态里的目标版本；但如果旧状态仍把「当前已运行
 * 版本」当成安装目标，而检查结果已经发现更新的版本，则展示最新版本，
 * 避免出现「平台版本 vX，正在安装 vX」的矛盾文案。
 */
export function resolveUpdateTarget(
  info: Pick<UpdateInfo, 'current' | 'latest' | 'hasUpdate' | 'status'> | null,
): string {
  if (!info) return '';
  const current = normalizeVersion(info.current);
  const latest = normalizeVersion(info.latest);
  const statusTarget = normalizeVersion(info.status?.to);
  if (latest && info.hasUpdate && (!statusTarget || statusTarget === current)) return latest;
  return statusTarget || latest;
}

/** 取版本信息；离线 / 服务重启中返回 null */
export async function fetchUpdateInfo(refresh = false): Promise<UpdateInfo | null> {
  try {
    const res = await fetch(refresh ? `${API}?refresh=1` : API, {
      signal: AbortSignal.timeout(6000),
      headers: { accept: 'application/json' },
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const data = (await res.json()) as UpdateInfo;
    if (!data || typeof data.current !== 'string') return null;
    return data;
  } catch {
    return null;
  }
}

async function requestUpdate(
  body: Record<string, unknown>,
  allowDisconnect: boolean,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(API, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: { 'content-type': 'application/json' },
      // confirm 是服务端的硬约束：没有它一律拒绝，避免旧页面 / 脚本顺手把服务停掉升级
      body: JSON.stringify({ confirm: true, ...body }),
    });
    // 202：已受理；后台先下载校验，随后停服安装并重启
    if (res.status === 202) return { ok: true };
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    return { ok: false, error: data?.error || `HTTP ${res.status}` };
  } catch (e) {
    // 请求已发出但响应没读到，多半是服务已经开始重启：按成功处理，
    // 由后续轮询确认最终版本；真正失败时状态文件会写 failed。
    if (allowDisconnect) return { ok: true, error: e instanceof Error ? e.message : String(e) };
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 启动后台更新：先下载校验，完成后停服安装并自动重启。 */
export async function startUpdate(version?: string): Promise<{ ok: boolean; error?: string }> {
  return requestUpdate(version ? { version } : {}, true);
}
