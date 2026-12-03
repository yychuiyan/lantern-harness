/** 本地服务首次初始化可能较慢；只重试只读 GET，避免重放上传或写入。 */
export async function fetchLocalStartupRead(url: string, timeoutMs = 1500): Promise<Response> {
  const timeouts = [timeoutMs, 8000];
  for (let attempt = 0; attempt < timeouts.length; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeouts[attempt]) });
      if (attempt === 0 && [502, 503, 504].includes(response.status)) {
        await response.body?.cancel();
        continue;
      }
      return response;
    } catch (error) {
      if (attempt === timeouts.length - 1) throw error;
    }
  }
  throw new Error('本地服务读取失败');
}
