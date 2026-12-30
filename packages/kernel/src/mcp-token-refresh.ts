// MCP OAuth access token 过期后的自动刷新（探测前用）。
//
// 背景（2026-12-30 用户复现）：OAuth 登录拿到的 access token 有 TTL（hlk 的 expires_in=7200 → 2 小时）。
// 过期后 probeHttp 的 readValidToken 返回 null → 不带 Authorization 探测 → 401 → needs-auth「需登录」，
// 用户看到「授权还在有效期却让我重新登录」。实际上 refresh_token 仍在，pi 在下次启动会话时会静默
// 刷新（mcp-auth.json 被更新、有效期延长）——但 Wa-Pi 面板在此之前一直显示需登录。
//
// 本模块把「access token 过期但 refresh_token 有效」那次刷新搬到探测前做：
//   - 成功 → 用新 token 探测（connected），并把新 tokens 写回 mcp-auth.json；
//   - 服务器拒绝（invalid_grant）→ needs-auth（真的需要重新登录）；
//   - 网络 / 5xx / 端点缺失 → error（调用方标 failed，不是需登录）；
//   - 没有凭据条目 / 没有 refresh_token → none（调用方照旧不带 token 探测，401 才 needs-auth）。
//
// 与 pi 的并发安全：与 pi-coding-agent 的 McpOAuthCredentialStore 用同一把 proper-lockfile 锁
// （路径 `mcp-auth-refresh-<sha256(key) 前 16 位>`，同 stale/重试参数），锁内重读一次状态——
// 另一个进程刚刷过就直接用它的新 token。refresh token 会轮换，两个进程并发刷新会丢 grant，不能省锁。
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { mcpNamespace, normalizeMcpAuthKey } from "./mcp-admin";

/** 刷新请求自身上限：与 pi-mcp 的 OAUTH_REQUEST_TIMEOUT_MS 一致（15s） */
export const MCP_TOKEN_REFRESH_TIMEOUT_MS = 15_000;
/** 与 pi-coding-agent McpOAuthCredentialStore 的刷新锁参数保持一致 */
const REFRESH_LOCK_STALE_MS = 20_000;
const REFRESH_LOCK_WAIT_MS = 25_000;
const REFRESH_LOCK_RETRY_MS = 100;

export type McpTokenRefreshOutcome =
  | { kind: "refreshed"; accessToken: string }
  | { kind: "needs-auth" }
  | { kind: "error"; error: string }
  | { kind: "none" };

interface StoredTokens {
  access_token?: unknown;
  refresh_token?: unknown;
  [k: string]: unknown;
}

interface StoredAuthEntry {
  tokens?: StoredTokens;
  tokensExpireAt?: unknown;
  clientInformation?: {
    client_id?: unknown;
    client_secret?: unknown;
    token_endpoint_auth_method?: unknown;
  };
  discovery?: {
    authorizationServerUrl?: unknown;
    authorizationServerMetadata?: {
      token_endpoint?: unknown;
      token_endpoint_auth_methods_supported?: unknown;
    };
    resourceMetadata?: { resource?: unknown };
  };
  [k: string]: unknown;
}

export interface RefreshMcpTokenOpts {
  /** mcp-auth.json 所在目录（与 pi 的 agentDir 同一个） */
  agentDir: string;
  serverName: string;
  serverUrl: string;
  /** 刷新请求超时，缺省 {@link MCP_TOKEN_REFRESH_TIMEOUT_MS} */
  timeoutMs?: number;
  /** 测试注入 */
  fetchImpl?: typeof fetch;
}

/** 读整份 mcp-auth.json；文件缺失 / 坏 JSON / 不是对象 → null */
async function readAuthFile(path: string): Promise<Record<string, StoredAuthEntry> | null> {
  try {
    const parsed: unknown = JSON.parse(
      (await readFile(path, "utf8")).replace(/^\uFEFF/, ""),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, StoredAuthEntry>;
  } catch {
    return null;
  }
}

/** 仍在有效期内的 access token；过期 / 缺失 → null（与 mcp-probe 的 readValidToken 同判据） */
function validAccessToken(entry: StoredAuthEntry | undefined): string | null {
  const token = entry?.tokens?.access_token;
  if (typeof token !== "string" || !token) return null;
  const exp = entry?.tokensExpireAt;
  if (typeof exp === "number" && exp <= Date.now()) return null;
  return token;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 进程内 single-flight：同一个 (agentDir, key) 的并发刷新共享同一次执行。
 * 并发探测（如「连接测试」与列表探测同时跑）不再各发一次刷新请求——refresh token 轮换时
 * 多发一次就可能丢 grant；也不必在文件锁上排队重试。跨进程仍由 proper-lockfile + 锁内重读兜底。
 */
const inflightRefresh = new Map<string, Promise<McpTokenRefreshOutcome>>();

/**
 * access token 过期 / 缺失时，用 refresh_token 向授权服务器的 token_endpoint 换新令牌。
 *
 * 返回 `refreshed` 时新 token、新 refresh_token 与新的 tokensExpireAt 已写回 mcp-auth.json
 * （原子替换，保留其它 server 的条目）。其余返回见 {@link McpTokenRefreshOutcome}。
 */
export function refreshExpiredMcpAccessToken(opts: RefreshMcpTokenOpts): Promise<McpTokenRefreshOutcome> {
  const canonical = normalizeMcpAuthKey(opts.serverUrl);
  if (!canonical) return Promise.resolve({ kind: "none" });
  const key = `${mcpNamespace(opts.serverName)}|${canonical}`;
  const flightKey = `${opts.agentDir}\0${key}`;
  const running = inflightRefresh.get(flightKey);
  if (running) return running;
  const p = doRefreshExpiredMcpAccessToken(opts, canonical, key).finally(() => {
    if (inflightRefresh.get(flightKey) === p) inflightRefresh.delete(flightKey);
  });
  inflightRefresh.set(flightKey, p);
  return p;
}

async function doRefreshExpiredMcpAccessToken(
  opts: RefreshMcpTokenOpts,
  canonical: string,
  key: string,
): Promise<McpTokenRefreshOutcome> {
  const path = join(opts.agentDir, "mcp-auth.json");
  const readEntry = async (): Promise<StoredAuthEntry | undefined> => {
    const all = await readAuthFile(path);
    if (!all) return undefined;
    const entry = all[key] ?? all[canonical];
    return entry && typeof entry === "object" ? entry : undefined;
  };

  const first = await readEntry();
  const existing = validAccessToken(first);
  if (existing) return { kind: "refreshed", accessToken: existing };
  if (!first) return { kind: "none" };
  if (typeof first.tokens?.refresh_token !== "string" || !first.tokens.refresh_token) {
    return { kind: "none" };
  }

  // 与 pi 同一把刷新锁（同一路径算法、同参数）——不能省：refresh token 轮换时并发刷新会丢 grant
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  let release: (() => Promise<void>) | undefined;
  try {
    release = await lockfile.lock(join(opts.agentDir, `mcp-auth-refresh-${hash}`), {
      realpath: false,
      stale: REFRESH_LOCK_STALE_MS,
      retries: {
        retries: REFRESH_LOCK_WAIT_MS / REFRESH_LOCK_RETRY_MS,
        factor: 1,
        minTimeout: REFRESH_LOCK_RETRY_MS,
        maxTimeout: REFRESH_LOCK_RETRY_MS,
      },
      onCompromised: () => {},
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      kind: "error",
      error:
        code === "ELOCKED"
          ? "另一个进程正在刷新登录令牌，请稍后重试"
          : `无法获取令牌刷新锁：${errorMessage(err)}`,
    };
  }

  try {
    // 锁内重读：另一个进程（如 pi 会话启动）可能刚刷新完
    const entry = await readEntry();
    const afterLock = validAccessToken(entry);
    if (afterLock) return { kind: "refreshed", accessToken: afterLock };
    if (!entry) return { kind: "none" };
    const refreshToken = entry.tokens?.refresh_token;
    if (typeof refreshToken !== "string" || !refreshToken) return { kind: "none" };

    const meta = entry.discovery?.authorizationServerMetadata;
    const authServer = entry.discovery?.authorizationServerUrl;
    let tokenEndpoint: string | null = null;
    if (typeof meta?.token_endpoint === "string" && meta.token_endpoint) {
      tokenEndpoint = meta.token_endpoint;
    } else if (typeof authServer === "string" && authServer) {
      try {
        tokenEndpoint = new URL("/token", authServer).href;
      } catch {
        tokenEndpoint = null;
      }
    }
    if (!tokenEndpoint) {
      return { kind: "error", error: "缺少授权服务器令牌端点，无法刷新登录令牌" };
    }

    const ci = entry.clientInformation;
    const clientId = typeof ci?.client_id === "string" ? ci.client_id : undefined;
    if (!clientId) {
      return { kind: "error", error: "缺少 OAuth 客户端信息，无法刷新登录令牌" };
    }
    const clientSecret = typeof ci?.client_secret === "string" ? ci.client_secret : undefined;
    const supported = Array.isArray(meta?.token_endpoint_auth_methods_supported)
      ? meta.token_endpoint_auth_methods_supported.filter((m): m is string => typeof m === "string")
      : [];
    const hinted = typeof ci?.token_endpoint_auth_method === "string" ? ci.token_endpoint_auth_method : undefined;
    const validMethods = ["client_secret_basic", "client_secret_post", "none"];
    let method: string;
    if (hinted && validMethods.includes(hinted) && (supported.length === 0 || supported.includes(hinted))) {
      method = hinted;
    } else if (clientSecret && (supported.length === 0 || supported.includes("client_secret_basic"))) {
      method = "client_secret_basic";
    } else if (clientSecret && supported.includes("client_secret_post")) {
      method = "client_secret_post";
    } else {
      method = "none";
    }

    const params = new URLSearchParams();
    params.set("grant_type", "refresh_token");
    params.set("refresh_token", refreshToken);
    const headers = new Headers({
      Accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    });
    if (method === "client_secret_basic" && clientSecret) {
      headers.set(
        "Authorization",
        `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      );
    } else {
      params.set("client_id", clientId);
      if (method === "client_secret_post" && clientSecret) params.set("client_secret", clientSecret);
    }
    // RFC 8707：pi 的 tokenRequest 会带 resource（来自 discovery 的 resourceMetadata）
    const resource = entry.discovery?.resourceMetadata?.resource;
    if (typeof resource === "string" && resource) params.set("resource", resource);

    const fetchImpl = opts.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await fetchImpl(tokenEndpoint, {
        method: "POST",
        headers,
        body: params,
        signal: AbortSignal.timeout(opts.timeoutMs ?? MCP_TOKEN_REFRESH_TIMEOUT_MS),
      });
    } catch (err) {
      const e = err as Error;
      const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
      return { kind: "error", error: `刷新登录令牌失败：${timedOut ? "请求超时" : errorMessage(err)}` };
    }

    let body: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(await res.text());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = null;
    }
    // 授权服务器拒绝：只有 invalid_grant 说明 refresh token 已失效 → 真需要重新登录
    if (body && typeof body.error === "string") {
      if (body.error === "invalid_grant") return { kind: "needs-auth" };
      const desc = typeof body.error_description === "string" ? `（${body.error_description}）` : "";
      return { kind: "error", error: `刷新登录令牌被拒：${body.error}${desc}` };
    }
    if (!res.ok) return { kind: "error", error: `刷新登录令牌失败：HTTP ${res.status}` };
    const newAccessToken = typeof body?.access_token === "string" ? body.access_token : "";
    if (!newAccessToken) return { kind: "error", error: "刷新登录令牌失败：响应缺少 access_token" };

    // 新 tokens：响应没给 refresh_token 就沿用旧的（RFC 6749 §6；给了新的就用新的，轮换）
    const nextTokens: Record<string, unknown> = { ...entry.tokens };
    for (const field of ["access_token", "token_type", "expires_in", "refresh_token", "scope"]) {
      if (body![field] !== undefined) nextTokens[field] = body![field];
    }
    const expiresIn = typeof body!.expires_in === "number" && Number.isFinite(body!.expires_in)
      ? body!.expires_in
      : undefined;
    const nextEntry: StoredAuthEntry = { ...entry, tokens: nextTokens };
    if (expiresIn !== undefined) nextEntry.tokensExpireAt = Date.now() + expiresIn * 1000;
    else delete nextEntry.tokensExpireAt;

    const all = await readAuthFile(path);
    if (!all) return { kind: "error", error: "mcp-auth.json 无法读取，未保存新令牌" };
    // 旧版纯 URL 键：沿用 pi 的「先加载者接管」语义，搬到带命名空间的新键
    if (!(key in all) && canonical in all) delete all[canonical];
    all[key] = nextEntry;
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(all, null, 2)}\n`, "utf8");
    await rename(tmp, path);
    return { kind: "refreshed", accessToken: newAccessToken };
  } catch (err) {
    return { kind: "error", error: `刷新登录令牌失败：${errorMessage(err)}` };
  } finally {
    await release().catch(() => {
      /* 释放失败不改变本次刷新结果 */
    });
  }
}
