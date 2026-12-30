// ===== MCP 服务器配置管理类型定义 =====
//
// pi-mcp-adapter 时代字段（lifecycle / idleTimeout / requestTimeoutMs / directTools /
// excludeTools / exposeResources / debug）随 adapter 移除（任务 8 移除最后一个消费者）：
// 迁移读取它们走 `mcp-migrate.ts` 的原始对象（`Record<string, unknown>`），不再需要类型声明。

/** 工具暴露方式（规格 §8）。
 *
 * pi 1.2.0 起 `codemode-deferred` 降级为 alias（`MCP_EXPOSURE_ALIASES`：配置里仍接受，
 * 但验证时静默替换为 `codemode`，「工具清单按需加载」的独立语义不复存在），
 * 本项目自 1.2.0 升级起同步收窄为四档（用户裁决：彻底对齐），旧值经 {@link normalizeMcpExposure}
 * 在读取/迁移/运行时状态三条路径归一化。
 */
export type McpExposure =
  | "codemode"
  | "deferred"
  | "direct"
  | "hidden";

/** pi 1.2.0 起被并入现行档位的旧值（旧 mcp.json / 旧 pi 输出仍可能出现） */
const LEGACY_EXPOSURES: Record<string, McpExposure> = {
  "codemode-deferred": "codemode",
};

/** 归一化曝光档：现行四档原样返回，旧档位映射到现行档位，未知值 / 非字符串返回 null
 * （调用方决定报错还是保留原样——运行时状态路径选择保留，配置路径选择跟随 pi 落新值）。 */
export function normalizeMcpExposure(value: unknown): McpExposure | null {
  if (typeof value !== "string") return null;
  if (LEGACY_EXPOSURES[value]) return LEGACY_EXPOSURES[value];
  switch (value) {
    case "codemode":
    case "deferred":
    case "direct":
    case "hidden":
      return value;
    default:
      return null;
  }
}

/** MCP 服务器配置（兼容 .mcp.json 格式） */
export interface McpServerConfig {
  name: string;
  /** 传输类型；缺省时按 command / url 推断 */
  type?: "stdio" | "http" | "streamable-http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  /** 超时（秒），必须是正数 */
  timeout?: number;
  /** 协议版本：auto（缺省，先握手被拒再无状态）或 2026-07-28（跳过握手） */
  protocol?: "auto" | "2026-07-28";
  /** 是否启用；缺省为启用 */
  enabled?: boolean;
  /** 该服务器所有工具的默认暴露方式 */
  exposure?: McpExposure;
  /** 按工具名覆盖暴露方式 */
  toolExposure?: Record<string, McpExposure>;
}

/** 配置作用域 */
export interface McpScope {
  /** 缺省为全局 */
  projectId?: string;
}

/** 字段级校验错误（field 供表单定位，message 供展示） */
export interface McpFieldError {
  field: string;
  message: string;
}

/** 服务器名允许的字符集 */
const SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;

/** 校验单个服务器配置；返回字段级错误（空数组表示合法）。规格 §8 */
export function validateMcpServer(input: McpServerConfig): McpFieldError[] {
  const errors: McpFieldError[] = [];
  if (!SERVER_NAME_RE.test(input.name ?? "")) {
    errors.push({ field: "name", message: "只允许字母、数字、下划线与连字符" });
  }
  const hasCommand = typeof input.command === "string" && input.command.length > 0;
  const hasUrl = typeof input.url === "string" && input.url.length > 0;
  if (hasCommand === hasUrl) {
    errors.push({
      field: hasCommand ? "url" : "command",
      message: "必须且只能提供 command 或 url 之一",
    });
  }
  if (input.type && input.type !== "stdio" && !hasUrl) {
    errors.push({ field: "type", message: `${input.type} 需要 url` });
  }
  if (input.type === "stdio" && !hasCommand) {
    errors.push({ field: "command", message: "stdio 需要 command" });
  }
  if (
    input.timeout !== undefined &&
    (!Number.isFinite(input.timeout) || input.timeout <= 0)
  ) {
    errors.push({ field: "timeout", message: "必须是正数（秒）" });
  }
  if (
    input.protocol !== undefined &&
    input.protocol !== "auto" &&
    input.protocol !== "2026-07-28"
  ) {
    errors.push({ field: "protocol", message: "protocol 只能是 auto 或 2026-07-28" });
  }
  return errors;
}

/** 工具参数摘要 */
export interface McpToolParam {
  name: string;
  type: string;
  description?: string;
  required?: boolean;
}

/** MCP 工具摘要（tools/list 响应的 name / description / inputSchema 三件套） */
export interface McpToolSummary {
  name: string;
  description?: string;
  parameters?: McpToolParam[];
}

/**
 * MCP 工具的 `inputSchema`（JSON Schema object）→ 参数摘要。
 *
 * 规则（与「不虚构字段」同源）：拿不到 `properties` 就返回 undefined，让调用方
 * 什么都不渲染，而不是显示一个空「参数」块；单个参数没有 `type` 时 `type` 为空串，
 * 由展示层决定是否隐藏。`required` 统一给布尔值（不在 required 列表里就是 false）。
 */
export function toolParamsFromSchema(inputSchema: unknown): McpToolParam[] | undefined {
  if (!inputSchema || typeof inputSchema !== "object" || Array.isArray(inputSchema)) {
    return undefined;
  }
  const properties = (inputSchema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
    return undefined;
  }
  const requiredRaw = (inputSchema as { required?: unknown }).required;
  const required = new Set(
    Array.isArray(requiredRaw) ? requiredRaw.filter((r): r is string => typeof r === "string") : [],
  );
  const params: McpToolParam[] = [];
  for (const [name, raw] of Object.entries(properties as Record<string, unknown>)) {
    const prop = raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as { type?: unknown; description?: unknown })
      : {};
    let type = "";
    if (typeof prop.type === "string") type = prop.type;
    else if (Array.isArray(prop.type)) {
      type = prop.type.filter((v): v is string => typeof v === "string").join(" | ");
    }
    params.push({
      name,
      type,
      ...(typeof prop.description === "string" ? { description: prop.description } : {}),
      required: required.has(name),
    });
  }
  return params.length > 0 ? params : undefined;
}

/**
 * 连接测试结果的状态：connected 已连上；needs-auth 服务器要求登录（授权失败，不是连接失败）；
 * disconnected 已停用；error 连接/协议等其它失败。
 */
export type McpServerStatus = "disconnected" | "connected" | "error" | "needs-auth";

// ===== WS 协议事件 =====

// 前端 → 内核
export interface McpListEvent {
  type: "mcp:list";
  projectId?: string;
}
export interface McpSaveEvent {
  type: "mcp:save";
  projectId?: string;
  config: McpServerConfig;
  originalName?: string;
}
export interface McpDeleteEvent {
  type: "mcp:delete";
  projectId?: string;
  serverName: string;
}
export interface McpTestEvent {
  type: "mcp:test";
  projectId?: string;
  serverName: string;
}
export interface McpListToolsEvent {
  type: "mcp:listTools";
  projectId?: string;
  serverName: string;
}

// 内核 → 前端
export interface McpListResult {
  type: "mcp:list";
  projectId?: string;
  servers: McpServerConfig[];
}
export interface McpChangedEvent {
  type: "mcp:changed";
  projectId?: string;
  servers: McpServerConfig[];
  // 与 `GET /api/mcp` 的清单元信息同形（kernel 的 broadcastChanged 逐字段拷贝）：
  // 前端据此显示「状态未知」（stale）与「项目未受信、配置被忽略」（note），
  // 去掉它们会让一次保存的广播抹掉这两处说明。可缺省是为了兼容不带元信息的生产者。
  /** pi / 写入层的错误列表 */
  errors?: string[];
  /** 命令本身没跑起来 / 输出不可解析 */
  commandFailed?: boolean;
  /** 有启用中的 server 处于异常态 */
  hasProblems?: boolean;
  /** 状态读取层无法刷新、用的是上一条缓存 → UI 必须显示「状态未知」 */
  stale?: boolean;
  /** pi 的顶层提示（项目未受信任时配置被忽略的唯一信号） */
  note?: string;
}
/**
 * 单台探测结果（kernel 的并发池探测器逐台推送，规格：单台独立、互不拖累）。
 * GUI 的列表状态不再依赖全量 `pi mcp list`：一台卡住只影响它自己。
 */
export interface McpProbeEvent {
  type: "mcp:probe";
  /** 作用域（与 mcp:changed 同一语义）：前端据此丢弃不属于当前视图的进度 */
  projectId?: string;
  serverName: string;
  /** 探测出的运行时状态（connected / needs-auth / failed / disabled） */
  state: string;
  /** 已连接时的工具名清单 */
  tools: string[];
  /** 失败原因（超时 / HTTP 错误等） */
  error?: string;
  /** 登录态（仅可能走 OAuth 的台下发，语义与列表条目同） */
  signedIn?: boolean;
}
/** 浏览器安装进度（仅内置 agent-browser 使用）：start → line×N → done/error */
export interface McpInstallProgressEvent {
  type: "mcp:installProgress";
  phase: "start" | "line" | "done" | "error";
  message?: string;
}

export interface McpTestResult {
  type: "mcp:testResult";
  serverName: string;
  /** true 仅表示「已连上」 */
  success: boolean;
  /** 运行时状态 */
  status?: McpServerStatus;
  /** 连上时的工具数，供卡片展示 */
  toolCount?: number;
  /** 错误信息（KernelError 时为 code，老渲染兜底用） */
  error?: string;
  /** 结构化错误：code 由前端字典渲染；detail 为技术细节 */
  code?: string;
  params?: Record<string, string | number>;
  detail?: string;
}
export interface McpToolsResult {
  type: "mcp:tools";
  serverName: string;
  /** 成功时的工具列表（与 error 互斥） */
  tools?: McpToolSummary[];
  /** listTools 失败时填充（与 tools 互斥） */
  error?: string;
}
/**
 * OAuth 登录进度（规格 F20）：`POST /api/mcp/login` 只有「已受理」一个回包，
 * 授权 URL 与最终结果都在这条事件里回流。
 */
export interface McpLoginEvent {
  type: "mcp:login";
  serverName: string;
  /** 作用域（与 mcp:changed 同一语义）：前端据此丢弃不属于当前视图的登录进度 */
  projectId?: string;
  /**
   * running = pi 的进度行（尚未拿到 URL）；
   * authorizationUrl = 授权 URL 已就绪；
   * ok = 登录成功（凭据已落盘）；error = 失败/超时/不支持 OAuth。
   */
  phase: "running" | "authorizationUrl" | "ok" | "error";
  /** phase=authorizationUrl 时的授权 URL（pi 已经自己打开过浏览器，前端只展示） */
  url?: string;
  /** phase=running 时的原始输出行（已剥 ANSI） */
  line?: string;
  /** phase=error 时失败文案（pi 的末行输出，如随超时一起打的 cancelled） */
  error?: string;
}

/** 内置 agent-browser MCP 的固定服务器名：常驻 MCP 列表、不可删除、不可编辑，只可停用 */
export const BUILTIN_MCP_NAME = "agent-browser";
