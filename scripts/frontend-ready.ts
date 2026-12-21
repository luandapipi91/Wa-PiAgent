// 前端 dev server 就绪探测:按 R 重载 / 首次启动后,不依赖 vite 的 stdout 输出判断就绪。
// 背景:bun run --filter 的输出转发偶发丢输出(2026-09-01 现场取证:vite 正常监听服务
// 但终端零 [web] 输出),依赖 stdout 正则判断就绪会漏开浏览器、漏反馈,表现为"卡死"。

/** ANSI SGR 转义序列:Vite 在 TTY / FORCE_COLOR 下输出带色 */
const ANSI_SGR = /\x1b\[[0-9;]*m/g;

/**
 * 从 Vite stdout 的一行里解析 dev server 端口(`Local:   http://<host>:<port>/`),非 Local 行返回 null。
 * 先剥掉 ANSI 色码再匹配:Vite 打印的是 bold("Local") + ":" + 色块包着的 URL 与端口,
 * 带色终端下 `Local:` 与端口数字都不连续,裸正则永远匹配不上(2026-12-21 实测)。
 * host 兼容 localhost / 127.0.0.1(vite.config 显式 host 后的形态)。
 */
export function parseViteLocalPort(line: string): number | null {
  const m = line
    .replace(ANSI_SGR, "")
    .match(/Local:\s+http:\/\/(?:localhost|127\.0\.0\.1):(\d+)/);
  return m ? Number(m[1]) : null;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

/** 一次探测:能建立 HTTP 连接即视为服务就绪(不校验状态码;连接拒绝/超时=未就绪) */
export async function isFrontendReady(
  port: number,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    // 用 localhost 而非 127.0.0.1:vite 在 macOS 下可能只绑 ::1,fetch 对 localhost 会自动回退 v6/v4
    const res = await fetchImpl(`http://localhost:${port}/`, {
      signal: AbortSignal.timeout(1500),
    });
    // 拿到响应头即算就绪,立即丢弃 body 释放连接
    await res.body?.cancel().catch(() => {});
    return true;
  } catch {
    return false;
  }
}

export interface WaitFrontendReadyOptions {
  timeoutMs?: number;
  intervalMs?: number;
  fetchImpl?: typeof fetch;
  /** 每次轮询后回调,入参为已耗时毫秒(调用方用于节流打印进度) */
  onPoll?: (elapsedMs: number) => void;
}

/** 轮询等待前端就绪:就绪返回 true,超时返回 false */
export async function waitFrontendReady(
  port: number,
  opts: WaitFrontendReadyOptions = {},
): Promise<boolean> {
  const {
    timeoutMs = 60_000,
    intervalMs = 500,
    fetchImpl = fetch,
    onPoll,
  } = opts;
  const start = Date.now();
  for (;;) {
    if (await isFrontendReady(port, fetchImpl)) return true;
    const elapsed = Date.now() - start;
    if (elapsed >= timeoutMs) return false;
    onPoll?.(elapsed);
    await sleep(intervalMs);
  }
}
