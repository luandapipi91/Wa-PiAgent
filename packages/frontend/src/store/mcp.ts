import { create } from "zustand";
import i18n from "../i18n";
import type {
  McpFieldError,
  McpServerConfig,
  McpServerStatus,
  McpToolSummary,
} from "@wa-pi/shared";
import type {
  McpChangedEvent,
  McpInstallProgressEvent,
  McpListResult,
  McpLoginEvent,
  McpProbeEvent,
  McpTestResult,
  McpToolsResult,
} from "@wa-pi/shared";
import { api, MCP_RPC_TIMEOUT_MS } from "../api-client";
import { formatApiError, formatKernelError } from "../util/kernel-error";
import { useToastStore } from "./toast";

/**
 * `GET /api/mcp` 的清单条目 = 盘上配置 + pi 报的运行时状态
 * （对齐 kernel `routes/mcp.ts` 的 `McpServerEntry`）。
 */
export interface McpServerEntry extends McpServerConfig {
  /** pi 报的作用域（global / project）；未被 pi 识别时缺省 */
  scope?: string;
  /**
   * pi 报的**原始** state 串：connected / failed / needs-auth / disabled / 其它
   * —— **不是** shared 里的测试结果联合 `McpServerStatus`（后者只用于本会话内的测试结果）。
   * 缺省 = pi 没报（未连上 / 未受信 / 状态读不到）→ UI 显示「状态未知」。
   */
  state?: string;
  /** pi 报的工具名清单（只有名字） */
  tools?: string[];
  error?: string;
  /**
   * 是否已登录（凭据在 kernel 的 `<agent-dir>/mcp-auth.json`，F19）。
   * 只对 HTTP server 下发（stdio 没有 OAuth）→ 缺省 = 「不知道」，卡片既不显示登录也不显示登出。
   */
  signedIn?: boolean;
  /** 内置 agent-browser 条目：UI 隐藏删除/编辑，只留启停 switch */
  builtin?: boolean;
}

/** 浏览器就绪三态（kernel doctor 检查结果） */
export interface BrowserStatus {
  state: "ready" | "missing" | "unknown";
  message?: string;
  chromePath?: string;
}

/** 单台服务器本次会话内的登录流程状态（作者内存，不持久化） */
export interface McpLoginState {
  /** 正在等 pi / 等用户在浏览器里授权 */
  pending: boolean;
  /** pi 打到 stdout 的授权 URL（拿到后展示 + 可复制） */
  url?: string;
  /** pi 最新的进度行（如 “Sign in to MCP server … in your browser:”） */
  progress?: string;
  /** 失败/超时文案（pi 的末行输出） */
  error?: string;
}

/** `GET /api/mcp` 回包（对齐 kernel 的 `McpListPayload`） */
export interface McpListPayload {
  servers: McpServerEntry[];
  errors?: string[];
  commandFailed?: boolean;
  hasProblems?: boolean;
  /** 状态读取层无法刷新、用的是上一条缓存（规格 §8）→ UI 必须显示「状态未知」 */
  stale?: boolean;
  /** pi 的顶层提示（项目未受信任时配置被忽略的唯一信号） */
  note?: string;
}

/** 保存结果：字段级错误交给表单逐项绑定到输入框 */
export interface McpSaveResult {
  ok: boolean;
  /** 4xx 的字段级校验错误（kernel `errors[]`） */
  errors?: McpFieldError[];
  /** 非字段级的整体提示（如 mcp.originalServerNotFound） */
  message?: string;
}

/** 全局作用域在 `serversByScope` / `loadingScopes` 中的键 */
export const GLOBAL_MCP_SCOPE_KEY = "__global__";

/** 把作用域（null/undefined = 全局，否则 projectId）归一化为缓存键 */
export function mcpScopeKey(projectId?: string | null): string {
  return projectId ? projectId : GLOBAL_MCP_SCOPE_KEY;
}

interface McpState {
  servers: McpServerEntry[];
  /** 按作用域缓存的清单（键为 GLOBAL_MCP_SCOPE_KEY 或 projectId），供连接器选择器同时展示全局 + 项目 */
  serversByScope: Record<string, McpServerEntry[]>;
  /** 按作用域跟踪加载中状态 */
  loadingScopes: Record<string, boolean>;
  /** 本次清单是否 stale（状态读不到、用的是上一条缓存）→ 全页显示「状态未知」 */
  stale: boolean;
  /**
   * 本轮状态探测是否仍在进行：骨架清单（stale=true）回来 → true；收尾帧（mcp:changed
   * stale=false）或全部台都探到 → false。
   * 打开面板时先回骨架、后台逐台探测，探测过程本身不是异常——「状态未知」横幅要等探测
   * 结束（第一次列表更新完毕）后才出现，否则每次进面板都先闪一条黄条。
   */
  probing: boolean;
  /** pi 的顶层提示（如「项目未受信任」），供 UI 解释配置为何不生效 */
  note?: string;
  selectedProjectId: string | null;
  /**
   * 项目级 MCP 开关的**真值**（`GET /api/mcp/project-scope`）：
   * `true` / `false` = trust.json 里显式设置过；`null` = 未设置（跟随上层）。
   * 不能由 pi 的 note 反推——项目还没有 `.pi/mcp.json` 时没有 note，会把「未设置」显示成「已开」。
   */
  projectScopeEnabled: boolean | null;
  searchQuery: string;
  loading: boolean;
  /** 各服务器**本次会话内测试**得出的状态（客户端内存，不持久化） */
  serverStatuses: Record<string, McpServerStatus>;
  /** 连接测试成功时的工具数（供卡片展示「已连接 · N 工具」） */
  toolCounts: Record<string, number>;
  /** 工具列表缓存（按 serverName） */
  toolsCache: Record<string, McpToolSummary[]>;
  /** 正在加载工具列表的服务器集合（查看工具时的 loading 过渡） */
  loadingTools: Record<string, boolean>;
  /** 正在测试的服务器集合 */
  testingServers: Record<string, boolean>;
  /** 各服务器最近一次错误信息（测试失败时填充） */
  errors: Record<string, string>;
  /** 各服务器登录流程的状态（本会话内；按 serverName 键控） */
  loginStates: Record<string, McpLoginState>;
  /** 内置 agent-browser 的浏览器就绪状态（doctor 结果，页面打开时刷新） */
  builtinBrowserStatus: BrowserStatus | null;
  /** 浏览器下载进行中 */
  installingBrowser: boolean;
  /** 最近若干行安装输出（UI 展示进度） */
  browserInstallLog: string[];

  load(projectId?: string): void;
  /** 按指定作用域加载清单到 `serversByScope`（不切换 `selectedProjectId`，不干扰 McpPage） */
  loadScope(projectId: string | null): void;
  /**
   * 装载清单。`scope` 为该清单所属作用域（`null` = 全局）：
   * 与当前选中作用域不符的清单直接丢弃——否则项目级改动会覆盖全局视图
   * （登记在案的既有缺陷，任务 9 修）。
   *
   * `sourceSeq` 为**来源序号**（内部参数）：`load` 传入请求发出时取的号，事件路径省略
   * （到达时取号，必然大于任何在飞请求的号）。序号更小的来源一律丢弃——否则先发出、
   * 后到达的 `GET /api/mcp` 响应（改动前读到的清单）会覆盖之后到达的 `mcp:changed` 广播。
   */
  setServers(
    data: McpListPayload | McpChangedEvent | McpListResult,
    scope?: string | null,
    sourceSeq?: number,
  ): void;
  setTestResult(data: McpTestResult): void;
  /** 单台探测结果（mcp:probe）：列表并发池逐台推送 */
  applyProbe(data: McpProbeEvent): void;
  setToolsResult(data: McpToolsResult): void;
  save(
    config: McpServerConfig,
    projectId?: string,
    originalName?: string,
  ): Promise<McpSaveResult>;
  deleteServer(serverName: string, projectId?: string): Promise<void>;
  /** 内置条目启停（只改 enabled） */
  setServerEnabled(
    serverName: string,
    enabled: boolean,
    projectId?: string,
  ): Promise<void>;
  /** 刷新内置条目的浏览器就绪状态 */
  loadBuiltinStatus(): Promise<void>;
  /** 触发浏览器下载（POST 只表示受理，进度经 SSE mcp:installProgress） */
  installBuiltinBrowser(): void;
  /** 处理 mcp:installProgress 事件 */
  setInstallProgress(data: McpInstallProgressEvent): void;
  testConnection(serverName: string, projectId?: string): void;
  listTools(serverName: string, projectId?: string): void;
  /**
   * 发起 OAuth 登录（`POST /api/mcp/login`）：HTTP 只是受理，授权 URL 与结果经 SSE
   * 的 `mcp:login` 回流（登录要等用户在浏览器里授权，不能押在请求上）。
   */
  login(serverName: string, timeoutSec?: number, projectId?: string): void;
  /** 登出（`POST /api/mcp/logout`）：kernel 同步等 `pi mcp logout` 跑完，失败弹 toast */
  logout(serverName: string, projectId?: string): Promise<void>;
  /** 处理 `mcp:login` 事件（登录进度 / 授权 URL / 成功 / 失败） */
  setLoginEvent(data: McpLoginEvent): void;
  /** 项目级 MCP 作用域开关（写 trust.json；`__system__` 会被 kernel 以 400 拒绝） */
  setProjectMcpScope(projectId: string, enabled: boolean): Promise<void>;
  /** 回读项目级开关真值（trust.json），供开关显示初值；晚到的回包不覆盖已切走的项目 */
  loadProjectScope(projectId: string): Promise<void>;
  setSelectedProjectId(id: string | null): void;
  setSearchQuery(q: string): void;
}

/**
 * 清单来源的单调序号（模块级，不进 store state：只用于丢弃过期来源，不该引起额外重渲染）。
 *
 * `GET /api/mcp` 是冷路径——内核要真 spawn `pi mcp list`（本机实测 6~7s），而写操作后的
 * `mcp:changed` 广播在写盘后立刻发出。同一次改动里**先发出的请求可能后到达**：把这份
 * 「改动前读到的清单」当最新写入 store，用户刚添加的服务器就从界面上消失，而且没有任何
 * 后续刷新把它带回来（`onReconnect` 也不刷新 MCP）。故每次请求发出 / 每帧事件到达都取一个
 * 更大的号，只有比「已应用的来源」更大的来源才允许写入。
 */
/** 「测试中」状态的看门狗：广播丢失/请求挂死时强制复位，不让按钮永久转圈 */
const PROBE_WATCHDOG_MS = 60_000;
const probeWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * 作废若干台的**本会话测试结果**（serverStatuses / errors / toolCounts）。
 *
 * 为什么需要它：`McpPage.effectiveState()` 里「本会话测试结果」优先级高于清单 state，
 * 而这些记录原先只有「再点一次测试」「切作用域」两条清空路径。于是授权前点过「连接测试」
 * （needs-auth 被映射成 error）后，授权成功 → kernel 广播 state=connected 也盖不掉那条旧结果，
 * 卡片一直停在「连接失败」，必须手点「连接测试」才变绿。
 *
 * 规则：**更晚发生的真实探测赢**。服务端刚探测出的结论比用户上一次手动测试更新，就作废它
 * （不是清空所有台——没被这次探测覆盖的台，其旧测试结果仍然是最新信息）。
 */
function dropTestState(
  s: Pick<McpState, "serverStatuses" | "errors" | "toolCounts">,
  names: Iterable<string>,
): { serverStatuses?: McpState["serverStatuses"]; errors?: McpState["errors"]; toolCounts?: McpState["toolCounts"] } {
  const serverStatuses = { ...s.serverStatuses };
  const errors = { ...s.errors };
  const toolCounts = { ...s.toolCounts };
  let touched = false;
  for (const name of names) {
    let hit = false;
    for (const bucket of [serverStatuses, errors, toolCounts] as Record<string, unknown>[]) {
      if (name in bucket) {
        delete bucket[name];
        hit = true;
      }
    }
    if (hit) touched = true;
  }
  if (!touched) return {};
  return { serverStatuses, errors, toolCounts };
}

let listSourceSeq = 0;
/** 已应用的清单来源序号（见 {@link listSourceSeq}）：序号更小的来源一律丢弃 */
let appliedListSeq = 0;
/** 按作用域记录已应用的清单序号，防止多作用域并发加载互相覆盖 */
const appliedScopeSeq = new Map<string, number>();

/** 骨架清单按 serverName 保留旧 state；终局清单直接覆盖 */
function mergeSkeletonServers(
  incoming: McpServerEntry[],
  prev: McpServerEntry[] | undefined,
  isSkeleton: boolean,
): McpServerEntry[] {
  if (!isSkeleton || !prev || prev.length === 0) return incoming;
  const prevStateByName = new Map(prev.map((sv) => [sv.name, sv.state]));
  return incoming.map((sv) => {
    const oldState = sv.state === undefined ? prevStateByName.get(sv.name) : undefined;
    return oldState !== undefined ? { ...sv, state: oldState } : sv;
  });
}

export const useMcpStore = create<McpState>((set, get) => ({
  servers: [],
  serversByScope: {},
  loadingScopes: {},
  stale: false,
  probing: false,
  note: undefined,
  selectedProjectId: null,
  projectScopeEnabled: null,
  searchQuery: "",
  loading: false,
  serverStatuses: {},
  toolCounts: {},
  toolsCache: {},
  loadingTools: {},
  testingServers: {},
  errors: {},
  loginStates: {},
  builtinBrowserStatus: null,
  installingBrowser: false,
  browserInstallLog: [],

  load: (projectId) => {
    // 未显式传作用域时沿用当前选中（与既有语义一致）；请求 URL 与过滤用的 scope 必须是同一个值
    const scope =
      projectId !== undefined ? projectId : (get().selectedProjectId ?? null);
    set({ loading: true, selectedProjectId: scope });
    const url = scope ? `/api/mcp?projectId=${encodeURIComponent(scope)}` : "/api/mcp";
    // 请求发出时取号：这期间到达的 `mcp:changed` 广播比本响应更新，靠这个号把过期响应挡在 store 外
    const seq = ++listSourceSeq;
    // MCP_RPC_TIMEOUT_MS：kernel 冷缓存要真 spawn `pi mcp list`（慢 server 可耗 60s+），
    // 默认 30s 会在 kernel 读状态时把请求掲断 → 「加载中」后列表空白
    api
      .get(url, MCP_RPC_TIMEOUT_MS)
      .then((data: any) => {
        // 本请求发出之后已有更新的清单来源写入过 → 这份是过期数据，丢弃（不能回退视图）
        if (seq <= appliedListSeq) return;
        // 响应回来时用户可能已切到别的作用域：晚到的清单不得覆盖新视图
        if (!data || (get().selectedProjectId ?? null) !== scope) return;
        get().setServers(data, scope, seq);
      })
      .catch(() => set({ loading: false }));
  },
  loadScope: (projectId) => {
    const scope = projectId ?? null;
    const key = mcpScopeKey(scope);
    set((s) => ({
      loadingScopes: { ...s.loadingScopes, [key]: true },
    }));
    const url = scope ? `/api/mcp?projectId=${encodeURIComponent(scope)}` : "/api/mcp";
    const seq = ++listSourceSeq;
    api
      .get(url, MCP_RPC_TIMEOUT_MS)
      .then((data: any) => {
        if (!data) {
          set((s) => ({ loadingScopes: { ...s.loadingScopes, [key]: false } }));
          return;
        }
        get().setServers(data, scope, seq);
        set((s) => ({ loadingScopes: { ...s.loadingScopes, [key]: false } }));
      })
      .catch(() =>
        set((s) => ({ loadingScopes: { ...s.loadingScopes, [key]: false } })),
      );
  },
  setServers: (data, scope, sourceSeq) => {
    // 来源序号：REST 清单由 load 给（请求发出时的号），事件在到达时取号
    const seq = sourceSeq ?? ++listSourceSeq;
    const s = get();
    // 作用域过滤：事件自带 projectId（REST 清单则由调用方给 scope），无 projectId 视为全局
    const owner =
      scope !== undefined
        ? scope
        : ((data as { projectId?: string }).projectId ?? null);
    const ownerKey = mcpScopeKey(owner);
    const payload = data as McpListPayload;

    // 按作用域缓存更新（供连接器选择器同时读取全局 + 项目，不受 selectedProjectId 限制）
    const prevScopeSeq = appliedScopeSeq.get(ownerKey) ?? 0;
    let nextServersByScope = s.serversByScope;
    if (seq > prevScopeSeq) {
      appliedScopeSeq.set(ownerKey, seq);
      const mergedForScope = mergeSkeletonServers(
        payload.servers ?? [],
        s.serversByScope[ownerKey] ??
          (owner === (s.selectedProjectId ?? null) ? s.servers : undefined),
        payload.stale === true,
      );
      nextServersByScope = { ...s.serversByScope, [ownerKey]: mergedForScope };
    }

    // 已有更新的来源写入过 → 这份是过期数据。**必须先于作用域守卫**：作用域不符的来源
    // 不推进 appliedListSeq，否则会把本作用域仍在飞的清单请求一并判死、列表永远刷不出来。
    if (seq <= appliedListSeq || owner !== (s.selectedProjectId ?? null)) {
      if (nextServersByScope !== s.serversByScope) {
        set({ serversByScope: nextServersByScope });
      }
      return;
    }
    appliedListSeq = seq;
    const servers = mergeSkeletonServers(
      payload.servers ?? [],
      s.servers,
      payload.stale === true,
    );
    // 元信息（stale/note）的来源分两类，缺字段的含义不同：
    //   · REST 清单回包（无 type，由 kernel 的 listWithState 产出）**恒带**完整元信息
    //     → 缺 note 就是「没有 note」（项目转为受信后横幅必须跟着消失）；
    //   · 事件（mcp:changed / mcp:list）历史上不带元信息 → 只在字段确实出现时才改写、
    //     否则保留旧值：清零 note 会让「项目未受信、配置被忽略」的说明在用户保存/删除后
    //     凭空消失（而 pi 仍忽略该项目配置），清零 stale 会把缓存里的连接态当成最新显示。
    const has = (k: "stale" | "note") =>
      typeof (payload as { type?: unknown }).type !== "string" ||
      Object.prototype.hasOwnProperty.call(payload, k);
    set({
      servers,
      serversByScope: nextServersByScope,
      // 状态读不到时（stale）不把可能过期的连接态当成最新
      stale: has("stale") ? payload.stale === true : s.stale,
      // 骨架（stale=true）到收尾帧（stale=false）之间是正常的探测过程，不算「状态未知」
      probing: has("stale") ? payload.stale === true : s.probing,
      note: has("note") ? payload.note : s.note,
      loading: false,
      // 清单里**带 state 的那几台**算本轮探测已落地：它们的新结论比会话内的旧测试结果更晚，
      // 旧结果必须作废（否则授权成功后的 connected 会被授权前的 error 死死按住）。
      // state 缺省的台（骨架语义 / 这次没探到）不动，它们手测的结果仍是最新信息。
      ...dropTestState(
        s,
        // 吃原始 payload（非合并后 servers）：骨架里 connected 是「借来的旧 state」展示，
        // 非本轮新探测结论，不应据此作废用户手测结果；probe SSE 到达时才逐台作废。
        (payload.servers ?? [])
          .filter((sv) => sv.state !== undefined)
          .map((sv) => sv.name),
      ),
    });
  },
  /**
   * 单台探测结果（mcp:probe）：列表并发池逐台推送。
   * 更新对应作用域缓存中的该台状态；若与当前选中作用域一致，同步更新当前视图。
   */
  applyProbe: (data) => {
    const s = get();
    const owner = data.projectId ?? null;
    const ownerKey = mcpScopeKey(owner);
    const patchList = (list: McpServerEntry[]) =>
      list.map((sv) =>
        sv.name === data.serverName
          ? {
              ...sv,
              state: data.state,
              tools: data.tools,
              ...(data.error ? { error: data.error } : {}),
              ...(data.signedIn !== undefined ? { signedIn: data.signedIn } : {}),
            }
          : sv,
      );
    const cachedList = s.serversByScope[ownerKey];
    const nextServersByScope = cachedList
      ? { ...s.serversByScope, [ownerKey]: patchList(cachedList) }
      : s.serversByScope;

    if (owner !== (s.selectedProjectId ?? null)) {
      if (nextServersByScope !== s.serversByScope) {
        set({ serversByScope: nextServersByScope });
      }
      return;
    }
    const servers = patchList(s.servers);
    // 收尾帧万一丢了（广播丢失），全部台都探到也算本轮探测结束：
    // 否则「状态未知」横幅会被一个不上不下的 probing 永久按住
    const allProbed =
      servers.length > 0 && servers.every((sv) => sv.state !== undefined);
    set({
      servers,
      serversByScope: nextServersByScope,
      ...(allProbed ? { probing: false } : {}),
      // 这一台刚被真实探测过 → 它会话内的旧测试结果（授权前的 error 等）立即作废。
      // 授权成功后 kernel 会逐台广播 mcp:probe，靠这一步卡片自己变绿，不必用户再手点测试。
      ...dropTestState(s, [data.serverName]),
    });
  },
  setTestResult: (data) =>
    set((s) => {
      // 正常结果到达 → 撤掉该台的看门狗（不撤的话它到点会误报「测试超时」）
      const watchdog = probeWatchdogs.get(data.serverName);
      if (watchdog) {
        clearTimeout(watchdog);
        probeWatchdogs.delete(data.serverName);
      }
      const status: McpServerStatus =
        data.status ?? (data.success ? "connected" : "error");
      const nextTesting = { ...s.testingServers };
      delete nextTesting[data.serverName];
      return {
        testingServers: nextTesting,
        serverStatuses: { ...s.serverStatuses, [data.serverName]: status },
        errors:
          status === "error"
            ? {
                ...s.errors,
                [data.serverName]: data.code
                  ? // code 化错误：按字典渲染，老文案兜底
                    formatKernelError({
                      code: data.code,
                      params: data.params,
                      detail: data.detail,
                      message: data.error,
                    }).main
                  : (data.error ?? i18n.t("store.mcpConnectFailed")),
              }
            : s.errors,
        toolCounts:
          status === "connected" && data.toolCount != null
            ? { ...s.toolCounts, [data.serverName]: data.toolCount }
            : s.toolCounts,
      };
    }),
  setToolsResult: (data) =>
    set((s) => ({
      // listTools 失败分支（error）无 tools 字段，记为空数组
      toolsCache: { ...s.toolsCache, [data.serverName]: data.tools ?? [] },
      loadingTools: { ...s.loadingTools, [data.serverName]: false },
    })),
  save: async (config, projectId, originalName) => {
    try {
      await api.post("/api/mcp", { projectId, config, originalName });
      return { ok: true };
    } catch (e) {
      // 字段级错误（kernel 的 { error, errors[] }）交给表单逐项绑到输入框；
      // 用鸭子类型取 errors（不 instanceof ApiError：组件测试常 mock api-client 模块）
      const errors = (e as { errors?: McpFieldError[] } | null)?.errors;
      if (Array.isArray(errors) && errors.length > 0) {
        return { ok: false, errors };
      }
      return { ok: false, message: formatApiError(e) };
    }
  },
  deleteServer: async (serverName, projectId) => {
    try {
      await api.del(
        projectId
          ? `/api/mcp/${encodeURIComponent(serverName)}?projectId=${encodeURIComponent(projectId)}`
          : `/api/mcp/${encodeURIComponent(serverName)}`,
      );
    } catch (e) {
      // 删除失败不能静默（配置还在盘上，界面刷新后仍在）
      useToastStore.getState().add(formatApiError(e), "error");
    }
  },
  setServerEnabled: async (serverName, enabled, projectId) => {
    // 乐观更新：开关立即翻转。REST 写盘本身毫秒级，但其后的 mcp:changed 广播要等
    // 全部服务器探测完（agent-browser daemon 拉起等，秒级）才回推权威清单——
    // 不乐观翻转让用户干等几秒，开关体感就是「点了没反应」。
    const patch = (on: boolean) =>
      set((s) => ({
        servers: s.servers.map((srv) => {
          if (srv.name !== serverName) return srv;
          const next = { ...srv };
          if (on) delete next.enabled; // 无键 = 启用（与盘上语义一致）
          else next.enabled = false;
          return next;
        }),
      }));
    patch(enabled);
    try {
      await api.post(`/api/mcp/${encodeURIComponent(serverName)}/enabled`, {
        enabled,
        projectId,
      });
    } catch (e) {
      // 失败回滚乐观态：盘上 enabled 没变，界面回滚后与盘一致，再提示
      patch(!enabled);
      useToastStore.getState().add(formatApiError(e), "error");
    }
  },
  loadBuiltinStatus: async () => {
    try {
      const res = (await api.get("/api/mcp/agent-browser/status")) as BrowserStatus;
      set({ builtinBrowserStatus: res });
    } catch {
      set({ builtinBrowserStatus: { state: "unknown" } });
    }
  },
  installBuiltinBrowser: () => {
    set({ installingBrowser: true, browserInstallLog: [] });
    void api.post("/api/mcp/agent-browser/install", {}).catch((e) => {
      set({ installingBrowser: false });
      useToastStore.getState().add(formatApiError(e), "error");
    });
  },
  setInstallProgress: (data) => {
    if (data.phase === "start") {
      set({ installingBrowser: true, browserInstallLog: [] });
      return;
    }
    if (data.phase === "line") {
      set((s) => ({
        browserInstallLog: [...s.browserInstallLog.slice(-19), data.message ?? ""],
      }));
      return;
    }
    // done / error：复位并回读状态（done 后 doctor 应报 ready）
    set({ installingBrowser: false });
    void api
      .get("/api/mcp/agent-browser/status")
      .then((res) => set({ builtinBrowserStatus: res as BrowserStatus }))
      .catch(() => {});
  },

  testConnection: (serverName, projectId) => {
    set((s) => {
      const nextErrors = { ...s.errors };
      delete nextErrors[serverName];
      return {
        testingServers: { ...s.testingServers, [serverName]: true },
        errors: nextErrors,
      };
    });
    // 看门狗：kernel 探测本身有单台超时（10s），但广播/HTTP 链路若挂死，
    // 「测试中」不能永久卡住——到点强制复位并提示（正常结果到达时撤狗）
    const previous = probeWatchdogs.get(serverName);
    if (previous) clearTimeout(previous);
    probeWatchdogs.set(
      serverName,
      setTimeout(() => {
        probeWatchdogs.delete(serverName);
        set((s) => {
          if (!s.testingServers[serverName]) return s;
          const nextTesting = { ...s.testingServers };
          delete nextTesting[serverName];
          return {
            testingServers: nextTesting,
            errors: { ...s.errors, [serverName]: i18n.t("store.mcpProbeTimeout") },
          };
        });
      }, PROBE_WATCHDOG_MS),
    );
    void api.post("/api/mcp/test", { serverName, projectId }, MCP_RPC_TIMEOUT_MS);
  },
  listTools: (serverName, projectId) => {
    set((s) => ({ loadingTools: { ...s.loadingTools, [serverName]: true } }));
    void api.get(
      projectId
        ? `/api/mcp/${encodeURIComponent(serverName)}/tools?projectId=${encodeURIComponent(projectId)}`
        : `/api/mcp/${encodeURIComponent(serverName)}/tools`,
      MCP_RPC_TIMEOUT_MS,
    );
  },
  login: (serverName, timeoutSec, projectId) => {
    const scope =
      projectId !== undefined ? projectId : (get().selectedProjectId ?? null);
    // 本视图立刻进入「等待授权」：这不是乐观假设，而是事实——POST 一发出去 pi 就开始走
    // OAuth 流程了（pi 会自己打开浏览器）。没这一步，用户点完按钮会以为没反应。
    set((s) => ({
      loginStates: { ...s.loginStates, [serverName]: { pending: true } },
    }));
    api
      .post("/api/mcp/login", {
        serverName,
        timeoutSec,
        projectId: scope ?? undefined,
      })
      .catch((e) => {
        // 受理就失败了（400 参数非法 / 404 项目不存在）→ 不会再有 SSE 事件，
        // 必须就地报错，否则卡片永远停在「等待授权」
        set((s) => ({
          loginStates: {
            ...s.loginStates,
            [serverName]: { pending: false, error: formatApiError(e) },
          },
        }));
      });
  },
  logout: async (serverName, projectId) => {
    try {
      await api.post("/api/mcp/logout", {
        serverName,
        projectId: projectId ?? undefined,
      });
    } catch (e) {
      // 失败原因（pi 报「服务器不存在」等）只有这一条通道；成功则靠 kernel 广播的
      // mcp:changed 刷新登录态与清单（不必在这里手动改 signedIn）
      useToastStore.getState().add(formatApiError(e), "error");
    }
  },
  setLoginEvent: (data) => {
    // 作用域不符的进度不属于本视图：同名 server 在另一作用域的登录过程不得污染当前列表
    if ((data.projectId ?? null) !== (get().selectedProjectId ?? null)) return;
    set((s) => {
      const prev: McpLoginState = s.loginStates[data.serverName] ?? {
        pending: true,
      };
      const next = { ...s.loginStates };
      if (data.phase === "ok") {
        // 清掉本次流程状态：卡片回到「已登录」形态，由随后的 mcp:changed 把 signedIn 带回来
        delete next[data.serverName];
      } else if (data.phase === "error") {
        next[data.serverName] = {
          pending: false,
          error: data.error ?? i18n.t("mcpCard.loginFailed"),
        };
      } else if (data.phase === "authorizationUrl") {
        next[data.serverName] = {
          ...prev,
          pending: true,
          error: undefined,
          url: data.url,
        };
      } else {
        next[data.serverName] = {
          ...prev,
          pending: true,
          error: undefined,
          progress: data.line ?? prev.progress,
        };
      }
      return { loginStates: next };
    });
  },
  setProjectMcpScope: async (projectId, enabled) => {
    try {
      await api.post("/api/mcp/project-scope", { projectId, enabled });
    } catch (e) {
      useToastStore.getState().add(formatApiError(e), "error");
      return;
    }
    // 写入成功后开关真值就地更新（POST 回包的 enabled 即确定值，不必再回读一次）。
    // 切走项目时忽略：这个结果属于源项目，不能污染新选中项目的开关
    if (get().selectedProjectId === projectId) set({ projectScopeEnabled: enabled });
    // 受信状态变了 → 该作用域的清单要重读（pi 才会去读 .pi/mcp.json）
    get().load(get().selectedProjectId ?? undefined);
  },
  loadProjectScope: (projectId) =>
    api
      .get(`/api/mcp/project-scope?projectId=${encodeURIComponent(projectId)}`)
      .then((data: any) => {
        // 响应回来时用户可能已切走：晚到的真值不得覆盖新项目的开关
        if (get().selectedProjectId !== projectId) return;
        set({
          // null / 缺字段 都表示「未显式设置（跟随上层）」
          projectScopeEnabled:
            typeof data?.enabled === "boolean" ? data.enabled : null,
        });
      })
      .catch(() => {
        if (get().selectedProjectId !== projectId) return;
        // 读不到真值不谎报「已开」（受信是安全决定）→ 按「未设置」显示
        set({ projectScopeEnabled: null });
      }),
  setSelectedProjectId: (id) =>
    set({
      selectedProjectId: id,
      // 上一个项目的开关态不得被当成新项目的状态显示
      projectScopeEnabled: null,
      // 本会话的测试结果 / 工具缓存都按 serverName 键控、没有作用域前缀：
      // 不清掉的话，另一作用域的同名 server 会把自己的连接态与工具数「继承」给新作用域
      // （切作用域不再逐台自动重测，这些陈旧值会一直留到用户手动重测）
      serverStatuses: {},
      toolCounts: {},
      errors: {},
      toolsCache: {},
      // 登录进度同理：它属于切走前的作用域（卡片上可能还挂着 pi 的授权 URL）
      loginStates: {},
    }),
  setSearchQuery: (q) => set({ searchQuery: q }),
}));
