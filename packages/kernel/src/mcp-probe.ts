// 单台 MCP 探测器：对一台 server 发标准 MCP 协议的最小握手（initialize + tools/list）。
//
// 背景（2026-11-04 设计缺陷修复）：此前「连接测试 / 查看工具」走全量 `pi mcp list --json`，
// 一台 server 卡住（如 OAuth 刷新挂 60s）就把所有台的测试一起拖死。探测器让单台彻底独立：
// 纯 fetch / Bun.spawn 实现、单台一个总截止时间、不 import pi SDK（仓库约定 kernel 不引用
// pi SDK API）。OAuth：仅在 access token 过期但 refresh_token 还在时做一次刷新（见 mcp-token-refresh，
// 有 15s 上限且与 pi 同一把刷新锁）；其它情况不做 OAuth 交互——不刷新成功又 401 才如实报 needs-auth。
//
// 协议子集（JSON-RPC 2.0，与 pi 连 server 的报文一致）：
//   → {"jsonrpc":"2.0","id":1,"method":"initialize","params":{...}}        （握手）
//   ← result（HTTP 200；响应体可能是纯 JSON 或 SSE `data:` 行）
//   → {"jsonrpc":"2.0","method":"notifications/initialized"}               （通知，无 id）
//   → {"jsonrpc":"2.0","id":2,"method":"tools/list"}                        （拿工具名）
//   ← result.tools[].{name,description,inputSchema}（名字进 tools，三者进 toolSummaries）
// stdio 传输为换行分隔 JSON（与 pi-mcp 的 stdio transport 一致）。
import { join } from "node:path";
import { WA_PI_DIR, toolParamsFromSchema } from "@wa-pi/shared";
import type { McpServerConfig, McpToolSummary } from "@wa-pi/shared";
import { canUseOAuth, mcpNamespace, normalizeMcpAuthKey } from "./mcp-admin";
import { refreshExpiredMcpAccessToken } from "./mcp-token-refresh";
import { killProcessTree } from "./process-tree";

export type McpProbeState = "connected" | "needs-auth" | "failed" | "disabled";

export interface McpProbeResult {
  state: McpProbeState;
  /** 工具名清单（既有消费者：工具数、mcp:probe 事件） */
  tools: string[];
  /** 工具摘要（name / description / inputSchema 三件套）；`tools` 是它的名字投影 */
  toolSummaries: McpToolSummary[];
  error?: string;
}

export interface McpProbeOpts {
  /** 单台总截止时间（毫秒），缺省 10s；列表批量探测按台分档（http 3s / stdio 10s） */
  timeoutMs?: number;
  /** mcp-auth.json 所在目录，缺省 WA_PI_DIR */
  agentDir?: string;
  /**
   * stdio 子进程的**兜底 cwd**（调用方应传探测作用域的目录，与 pi spawn MCP 子进程同源）。
   * 缺省 WA_PI_DIR。绝不继承 kernel 进程 cwd：npx/npm 会读 cwd 的 package.json，
   * 在仓库/运行时目录里跑用户的 npx 命令会触发 EOVERRIDE 之类的 npm 错误而秒退
   * （2026-11-04 Context7 误报「连接失败」的根因——pi 的 cwd 是数据目录所以没这问题）。
   */
  cwd?: string;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
/** 与 pi-mcp 一致：非 Windows 上让被探测的服务器独占进程组（detached → setsid），探测结束后可整组清理，
 *  npx/uvx 这类包装器留下的子进程一并清掉。Windows 没有进程组，detached 只会让子进程脱离父进程，不开。 */
const USE_PROCESS_GROUPS = process.platform !== "win32";
/** initialize 握手用的协议版本（对齐 pi-mcp 1.8.0 的 LATEST_PROTOCOL_VERSION） */
export const MCP_PROTOCOL_VERSION = "2025-11-25";
/** 无状态协议版本（pi-mcp 1.8.0 的 STATELESS_PROTOCOL_VERSION）：拒绝 initialize 的服务器走 server/discover */
const MCP_STATELESS_PROTOCOL_VERSION = "2026-07-28";
/** server/discover 请求的 _meta：无状态协议要求带协议版本 / 客户端身份 / 客户端能力三键 */
const DISCOVER_META = {
  "io.modelcontextprotocol/protocolVersion": MCP_STATELESS_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "wa-pi-probe", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

interface JsonRpcResponse {
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string };
}

/** 失败结果快捷构造 */
function failed(error: string): McpProbeResult {
  return { state: "failed", tools: [], toolSummaries: [], error };
}

/** 响应体解析：先按纯 JSON，失败再按 SSE 的 `data:` 行逐条试 */
function parseRpcPayload(text: string): JsonRpcResponse | null {
  try {
    return JSON.parse(text) as JsonRpcResponse;
  } catch {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      try {
        return JSON.parse(trimmed.slice(5).trim()) as JsonRpcResponse;
      } catch {
        // 不是 JSON 的 data 行（心跳注释等），继续找
      }
    }
    return null;
  }
}

/** server/discover 结果校验：result 是对象、supportedVersions 为含 2026-07-28 的字符串数组、capabilities 为对象 */
function isDiscoverSupported(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const versions = (result as { supportedVersions?: unknown }).supportedVersions;
  if (!Array.isArray(versions)) return false;
  if (!versions.every((v) => typeof v === "string")) return false;
  if (!(versions as string[]).includes(MCP_STATELESS_PROTOCOL_VERSION)) return false;
  const capabilities = (result as { capabilities?: unknown }).capabilities;
  // 与 pi-mcp 1.8.0 的 isObject 对齐：数组 typeof 也是 "object"，需显式排除
  return typeof capabilities === "object" && capabilities !== null && !Array.isArray(capabilities);
}

function extractTools(payload: JsonRpcResponse | null): McpToolSummary[] {
  const result = payload?.result as { tools?: unknown } | undefined;
  if (!Array.isArray(result?.tools)) return [];
  const summaries: McpToolSummary[] = [];
  for (const raw of result.tools) {
    const tool = raw as { name?: unknown; description?: unknown; inputSchema?: unknown };
    if (typeof tool?.name !== "string" || !tool.name) continue;
    const parameters = toolParamsFromSchema(tool.inputSchema);
    summaries.push({
      name: tool.name,
      ...(typeof tool.description === "string" && tool.description
        ? { description: tool.description }
        : {}),
      ...(parameters ? { parameters } : {}),
    });
  }
  return summaries;
}

function errorMessage(err: unknown): string {
  const e = err as Error;
  return e?.message ?? String(err);
}

/**
 * 「确需登录」的响应：401，或 403 且 `WWW-Authenticate` 明确要求补授权范围
 * （RFC 6750 `insufficient_scope`，OAuth step-up）。普通 403 是权限不足/网关拦截，
 * 不是登录问题——归 failed（HTTP 403），不能显示成「需登录」。与 pi-mcp 的 needsAuthorization 同判据。
 */
function needsAuthorization(res: Response): boolean {
  if (res.status === 401) return true;
  if (res.status !== 403) return false;
  return /(?:^|[\s,])error="?insufficient_scope"?/i.test(res.headers.get("www-authenticate") ?? "");
}

/**
 * 读 `<agentDir>/mcp-auth.json` 里该 server（名 + URL）的**未过期** access_token。
 *
 * 探测不做 OAuth 刷新：token 过期就返回 null（请求将得到 401 → 如实报 needs-auth）。
 * 键形与 pi 一致（F19）：1.0.0 起 `mcp__<name>|<规范化URL>`，迁移前纯规范化 URL。
 */
async function readValidToken(
  agentDir: string,
  name: string,
  url: string,
): Promise<string | null> {
  let raw: unknown;
  try {
    raw = await Bun.file(join(agentDir, "mcp-auth.json")).json();
  } catch {
    return null; // 文件不存在 / 损坏
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const canonical = normalizeMcpAuthKey(url);
  if (!canonical) return null;
  const map = raw as Record<string, { tokens?: { access_token?: unknown }; tokensExpireAt?: unknown }>;
  const entry = map[`${mcpNamespace(name)}|${canonical}`] ?? map[canonical];
  const token = entry?.tokens?.access_token;
  if (typeof token !== "string" || !token) return null;
  if (typeof entry!.tokensExpireAt === "number" && entry!.tokensExpireAt! <= Date.now()) return null;
  return token;
}

// ---------------------------------------------------------------- http 探测

async function probeHttp(
  config: McpServerConfig,
  timeoutMs: number,
  agentDir: string,
): Promise<McpProbeResult> {
  const url = config.url!;
  // 凭据 token 只对「可能走 OAuth」的台读取：带静态 Authorization 头的台（如 yunxiao）
  // 直接用配置头，不读凭据文件（判据与 pi 一致，见 canUseOAuth）。
  let token: string | null = null;
  if (canUseOAuth(config)) {
    token = await readValidToken(agentDir, config.name, url!);
    if (!token) {
      // access token 过期/缺失但 refresh_token 还在 → 先刷新：授权没失效，不该让用户重新登录
      const refreshed = await refreshExpiredMcpAccessToken({
        agentDir,
        serverName: config.name,
        serverUrl: url!,
      });
      if (refreshed.kind === "refreshed") token = refreshed.accessToken;
      else if (refreshed.kind === "needs-auth") {
        return { state: "needs-auth", tools: [], toolSummaries: [] };
      } else if (refreshed.kind === "error") return failed(refreshed.error);
      // none：没有可用的 OAuth 凭据（未登录 / 无 refresh_token）→ 照旧不带 token 探测
    }
  }
  // 截止时间从刷新之后起算：刷新是探测的一部分，但它耗掉的时间不该把后续握手挤没
  const deadline = Date.now() + timeoutMs;
  const buildHeaders = (): Record<string, string> => ({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...config.headers,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  });

  // 总截止：一个 AbortController 贯穿握手与取 body（abort 同样中断挂住的 body 读取）
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(1, deadline - Date.now()));
  try {
    // 成功收尾：tools/list 拿工具名与摘要。此步失败不影响「已连接」的结论（tools 记为空）
    const finishConnected = async (sessionId?: string): Promise<McpProbeResult> => {
      const headers = buildHeaders();
      if (sessionId) headers["mcp-session-id"] = sessionId;
      let toolSummaries: McpToolSummary[] = [];
      if (deadline - Date.now() > 0) {
        try {
          const toolsRes = await fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
            signal: ac.signal,
          });
          if (toolsRes.ok) {
            toolSummaries = extractTools(parseRpcPayload(await toolsRes.text()));
          }
        } catch {
          // tools/list 失败不改变 connected 结论
        }
      }
      return { state: "connected", tools: toolSummaries.map((t) => t.name), toolSummaries };
    };

    // server/discover（无状态协议）：请求 + 校验 + tools/list。prefix 区分直接无状态与 initialize 回退的失败文案
    const runDiscover = async (prefix: string): Promise<McpProbeResult> => {
      const headers = buildHeaders();
      // 无状态协议要求每个请求都带 MCP-Protocol-Version 头
      headers["MCP-Protocol-Version"] = MCP_STATELESS_PROTOCOL_VERSION;
      const discoverRes = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "server/discover",
          params: { _meta: DISCOVER_META },
        }),
        signal: ac.signal,
      });
      if (needsAuthorization(discoverRes)) {
        return { state: "needs-auth", tools: [], toolSummaries: [] };
      }
      const payload = parseRpcPayload(await discoverRes.text());
      let message: string;
      if (!discoverRes.ok) message = `HTTP ${discoverRes.status}`;
      else if (payload?.error) message = payload.error.message ?? "server/discover 被拒绝";
      else if (!isDiscoverSupported(payload?.result)) message = "响应不是有效的 server/discover 结果";
      else return await finishConnected();
      return failed(`${prefix}：${message}`);
    };

    // 显式无状态：跳过 initialize，直接 server/discover
    if (config.protocol === MCP_STATELESS_PROTOCOL_VERSION) {
      return await runDiscover("server/discover 失败");
    }

    const initRes = await fetch(url, {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "wa-pi-probe", version: "1.0.0" },
        },
      }),
      signal: ac.signal,
    });
    if (needsAuthorization(initRes)) {
      return { state: "needs-auth", tools: [], toolSummaries: [] };
    }
    if (!initRes.ok) {
      // HTTP 400 且 body 可解析出 JSON-RPC error → 服务器只讲无状态协议，回退 server/discover；
      // body 不是 JSON（普通错误页）则维持原有 HTTP 失败判定，不回退
      if (initRes.status === 400) {
        const rejected = parseRpcPayload(await initRes.text());
        if (rejected?.error) {
          return await runDiscover("initialize 被拒绝，且 server/discover 失败");
        }
      }
      return failed(`HTTP ${initRes.status}`);
    }
    const sessionId = initRes.headers.get("mcp-session-id") ?? undefined;
    const initPayload = parseRpcPayload(await initRes.text());
    // 2xx 但 JSON-RPC error：同样回退无状态协议
    if (initPayload?.error) {
      return await runDiscover("initialize 被拒绝，且 server/discover 失败");
    }
    if (!initPayload?.result) return failed("响应不是有效的 MCP initialize 结果");
    return await finishConnected(sessionId);
  } catch (err) {
    const e = err as Error;
    if (e?.name === "AbortError" || e?.name === "TimeoutError") {
      return failed("探测超时，未在设定时限内完成握手");
    }
    return failed(errorMessage(err));
  } finally {
    clearTimeout(timer);
  }
}


// --------------------------------------------------------------- stdio 探测

/**
 * stdio 子进程的 cwd 解析：config.cwd（用户显式配置）→ opts.cwd（作用域目录）→ WA_PI_DIR。
 * 见 {@link McpProbeOpts.cwd}——绝不能继承 kernel 进程 cwd。
 */
export function stdioCwd(config: McpServerConfig, opts: McpProbeOpts): string {
  return config.cwd ?? opts.cwd ?? WA_PI_DIR;
}

/** 结束一台被探测的服务器：有独占进程组时先杀整组（组长已退出、子进程还在时组仍然存在），
 *  没有这个组再回退为只杀直接子进程。
 *  注意：这会一并回收「探测期间被探测命令拉起的常驻子进程」（如 agent-browser 这类 daemon）——
 *  与 pi-mcp 语义一致（不留孤儿）；代价是下次真实调用时 daemon 需冷启动。 */
function killProcTree(proc: Bun.Subprocess<"pipe", "pipe", "ignore">): void {
  if (USE_PROCESS_GROUPS) {
    try {
      process.kill(-proc.pid, "SIGTERM");
      return;
    } catch {
      /* 没有这个进程组（未 detached / 已回收）：回退只杀直接子进程 */
    }
  } else if (process.platform === "win32" && typeof proc.pid === "number") {
    // Windows 没有进程组：单杀只会结束被探测命令本身，它拉起的孙进程（npx wrapper、
    // agent-browser daemon 等）会留下。taskkill /T /F 连整棵树一起回收。
    killProcessTree(proc.pid);
    return;
  }
  try {
    proc.kill();
  } catch {
    /* 已退出 */
  }
}

async function probeStdio(
  config: McpServerConfig,
  deadline: number,
  opts: McpProbeOpts,
): Promise<McpProbeResult> {
  const spawnProc = (): Bun.Subprocess<"pipe", "pipe", "ignore"> =>
    Bun.spawn([config.command!, ...(config.args ?? [])], {
      env: { ...process.env, ...(config.env ?? {}) },
      cwd: stdioCwd(config, opts),
      stdin: "pipe",
      stdout: "pipe",
      // stderr 直接丢弃：mock server 与真 server 的调试输出不应阻塞管道（同 McpAdmin 的取舍）
      stderr: "ignore",
      detached: USE_PROCESS_GROUPS,
      // Windows：不带 windowsHide 会给每个 console 子进程附带一个 conhost（「控制台窗口主机」）
      windowsHide: true,
    });
  let proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
  try {
    proc = spawnProc();
  } catch (err) {
    return failed(`无法启动命令：${errorMessage(err)}`);
  }
  const cleanup = () => {
    try {
      proc.stdin?.end();
    } catch {
      /* 已关闭 */
    }
    killProcTree(proc);
  };

  let reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // 到点一次性 reject 的 deadline promise：所有读操作与它 race，保证单台总截止
  let fireDeadline: (() => void) | undefined;
  const deadlineHit = new Promise<"deadline">((resolve) => {
    fireDeadline = () => resolve("deadline");
  });
  const timer = setTimeout(() => fireDeadline?.(), Math.max(1, deadline - Date.now()));

  try {
    const stdin = proc.stdin;
    if (!stdin) return failed("子进程 stdin 不可用");
    const send = (msg: unknown) => {
      try {
        proc.stdin?.write(`${JSON.stringify(msg)}\n`);
      } catch {
        // 进程已退出（写死管道）：后续 readLine 会以 done 收场，由无状态回退决定是否重启
      }
    };
    const sendDiscover = () => {
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "server/discover",
        params: { _meta: DISCOVER_META },
      });
    };

    // 按行读 stdout：race 读流与到点；进程提前退出时 pipe 关闭，read 返回 done → 视为握手失败
    const readLine = async (): Promise<string | null> => {
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          return line || null;
        }
        const chunk = await Promise.race([reader.read(), deadlineHit]);
        if (chunk === "deadline") return null;
        if (chunk.done) return null;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    };

    // server/discover 响应处理：校验 supportedVersions → tools/list → connected。
    // prefix 区分直接无状态与 initialize 回退的失败文案
    const finishDiscover = async (
      payload: JsonRpcResponse | null,
      prefix: string,
    ): Promise<McpProbeResult> => {
      if (!isDiscoverSupported(payload?.result)) {
        return failed(
          `${prefix}：${payload?.error?.message ?? "响应不是有效的 server/discover 结果"}`,
        );
      }
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const toolsLine = await readLine();
      if (toolsLine === null) return { state: "connected", tools: [], toolSummaries: [] };
      const toolSummaries = extractTools(parseRpcPayload(toolsLine));
      return { state: "connected", tools: toolSummaries.map((t) => t.name), toolSummaries };
    };

    // 显式无状态：跳过 initialize，只发 server/discover
    if (config.protocol === MCP_STATELESS_PROTOCOL_VERSION) {
      sendDiscover();
      const line = await readLine();
      if (line === null) return failed("server/discover 失败：握手超时或进程提前退出");
      return await finishDiscover(parseRpcPayload(line), "server/discover 失败");
    }

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "wa-pi-probe", version: "1.0.0" },
      },
    });

    const initLine = await readLine();
    if (initLine === null) return failed("握手超时或进程提前退出");
    const initPayload = parseRpcPayload(initLine);
    if (!initPayload?.error) {
      if (!initPayload?.result) return failed("响应不是有效的 MCP initialize 结果");
      // 标准顺序：initialized 通知（无 id，server 不回）→ tools/list
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const toolsLine = await readLine();
      if (toolsLine === null) return { state: "connected", tools: [], toolSummaries: [] };
      const toolSummaries = extractTools(parseRpcPayload(toolsLine));
      return { state: "connected", tools: toolSummaries.map((t) => t.name), toolSummaries };
    }

    // initialize 被拒：先在同一连接上试 server/discover；进程已退出（或同一管道没回）再
    // cleanup 后重启一次、直接发 server/discover。仅重启一次，第二次仍失败才 failed。
    sendDiscover();
    let line = await readLine();
    if (line === null) {
      cleanup();
      try {
        proc = spawnProc();
      } catch (err) {
        return failed(
          `initialize 被拒绝，且 server/discover 失败：无法重启命令：${errorMessage(err)}`,
        );
      }
      reader = proc.stdout.getReader();
      buffer = "";
      sendDiscover();
      line = await readLine();
    }
    if (line === null) {
      return failed("initialize 被拒绝，且 server/discover 失败：握手超时或进程提前退出");
    }
    return await finishDiscover(
      parseRpcPayload(line),
      "initialize 被拒绝，且 server/discover 失败",
    );
  } catch (err) {
    return failed(errorMessage(err));
  } finally {
    clearTimeout(timer);
    cleanup();
    try {
      reader.releaseLock();
    } catch {
      /* 流已关闭 */
    }
  }
}

// ------------------------------------------------------------------- 入口

/**
 * 对单台 MCP server 做连通性探测。
 *
 * - `enabled: false` → `disabled`，不发起任何连接；
 * - http / streamable-http（有 url）→ POST initialize（401/403 → needs-auth）→ tools/list；
 * - stdio（有 command）→ spawn 子进程走换行分隔 JSON-RPC，结束即杀进程；
 * - type 缺省时按 url / command 推断；两者都缺 → failed。
 *
 * 单台总截止 `timeoutMs`（缺省 10s；列表批量探测传 3000）：到点就地判 failed，
 * 绝不拖住调用方——一台卡死只影响它自己。
 */
export async function probeMcpServer(
  config: McpServerConfig,
  opts: McpProbeOpts = {},
): Promise<McpProbeResult> {
  if (config.enabled === false) return { state: "disabled", tools: [], toolSummaries: [] };
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const agentDir = opts.agentDir ?? WA_PI_DIR;
  const deadline = Date.now() + timeoutMs;
  const type = config.type ?? (config.url ? "http" : config.command ? "stdio" : undefined);
  if (type === "http" || type === "streamable-http") {
    if (!config.url) return failed("配置缺少 url，无法探测");
    return probeHttp(config, timeoutMs, agentDir);
  }
  if (type === "stdio") {
    if (!config.command) return failed("配置缺少 command，无法探测");
    return probeStdio(config, deadline, opts);
  }
  return failed("无法识别的传输类型（既无 url 也无 command）");
}
