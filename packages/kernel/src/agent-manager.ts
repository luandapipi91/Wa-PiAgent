// AgentManager：管 pi rpc 子进程会话
//
// 架构（RPC 迁移后）：
// - 每个 WaPi 会话对应一个 `pi --mode rpc` 子进程（rpc-client.ts 驱动），
//   不再 import @earendil-works/pi-coding-agent 的 SDK API。
// - 引导消息走 pi 原生 steer()（turn_end 后自动投递）。
// - 排队消息存 WaPi 本地 followUpList，agent_settled 时逐条 drain。
//   pi RPC 的 queue_update 事件直接透传给前端，kernel 不合成。
// - 宿主工具（ask/memory/delegate）经 wa-pi-bridge 扩展注册到 pi 进程，
//   工具 execute 回调 kernel /bridge/tool（bridge-registry.ts 注册的 ctx 执行）。
// - 系统提示词组合（composePrompt）结果写入临时文件，经 --system-prompt <file> 传入。
// - 工具放行：默认排除式（-xt subagent）；agent 配置显式 tools 时用 --tools 白名单
//   （config.tools ∪ mcp-admin 枚举出的 pi 内置 MCP 工具名 mcp__<server>__<tool>）。
//
// 依赖注入：
// - createClientFn 可选参数，缺省时用真实 RpcClient（测试注入假 client）
// - bridgeBaseUrl 惰性取值：kernel 启动时 WS 端口在 AgentManager 构造后才确定

import type {
	AgentName,
	AgentMessage,
	AttachmentRef,
	ThinkingLevel,
	MemoryConfig,
	SkillInfo,
	CommandInfo,
	SubagentProgressEvent,
	CodemodeLevel,
	DelegationSpec,
	HostDelegationCustomMessage,
} from "@wa-pi/shared";
import { BACKGROUND_TOOL_NAMES } from "@wa-pi/shared";
import {
	WA_PI_DIR,
	GENERATED_DIR,
	DEFAULT_AGENT_TOOLS,
	BUILTIN_SKILLS_DIR,
	resolveAgentTools,
	resolveSessionCwd,
	PROMPTS_FILE,
	PROVIDERS_FILE,
	SUBAGENT_TYPES,
	isSubagentType,
	SYSTEM_PROJECT_ID,
	SYSTEM_PROJECT_CWD,
	matchKernelCommand,
	BUILTIN_TOOL_DESCRIPTIONS,
	validateDelegationRequest,
	HOST_DELEGATION_CUSTOM_TYPE,
	buildContextExcerpt,
	buildHostDelegationResultText,
} from "@wa-pi/shared";
import type { ProjectStore } from "./project-store";
import type { ConfigStore } from "./config-store";
import type { ProviderStore } from "./provider-store";
import { join, extname } from "node:path";
import { logAgentCrash } from "./crash-logger";
import {
	mkdir,
	writeFile,
	rm,
	appendFile,
	readFile,
	stat,
} from "node:fs/promises";
import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { buildAdditionalExtensionPaths } from "./extensions";
import {
	enqueue as enqueuePending,
	listAll as listPending,
	ack as ackPending,
	remove as removePending,
	markFailed as markPendingFailed,
	clearSession as clearPending,
} from "./pending-messages";
import { attachPackageName, type RawCommandInfo } from "./tui-command-filter";
import { Database } from "bun:sqlite";
import { MemoryDao } from "./memory/dao";
import { openMemoryDb } from "./memory/db";
import { resolveProjectKey } from "./memory/projects";
import type { MemoryToolContext } from "./memory/tools";
import { renderCurationSnapshot, buildInjection } from "./memory/curation/render";
import { reconcileDanglingAsks } from "./ask-tool";
import { trimBurstToolCalls } from "./session-history";
import {
	makeDelegateTool,
	makeCanInvoke,
	buildDelegateRoster,
	makeSpawnFn,
} from "./delegate-tool";
import {
	ensureProviderExtensionRegistered,
	extensionCoversProvider,
	isProviderExtensionStale,
} from "./provider-extension";
import { SubagentTelemetry } from "./subagent-telemetry";
import {
	AUTO_COMPACT_USAGE_RATIO,
	shouldCompactBeforeSend,
} from "./auto-compact";
import { estimateContextTokens } from "./context-estimate";
import type { WaPiSpawnConfig } from "./subagent-runner";
import { seedBuiltinAgents } from "./builtin-agents";
import { readBuiltinAgentPrompt } from "./subagent-info";
import { askRegistry } from "./ask-registry";
import type { SkillManager } from "./skill-manager";
import { projectSkillsDirOf } from "./skill-sources";
import type { ExtensionManager } from "./extension-manager";
import { DEFAULT_LIST_TIMEOUT_MS, McpAdmin } from "./mcp-admin";
import { hasProjectMcpFile } from "./mcp-file";
import { browserSessionName, closeBrowserSession, resolveAgentBrowserBinary } from "./agent-browser-session";
import { mcpEntryToolsOf, MCP_HARD_FILTER_ENTRY, mcpServerPatternsOf, mcpToolNamesOf } from "./mcp-tool-names";
import { applyCodemodeToolSelection } from "./codemode";
import { loadCodemodeLevel, loadSessionDir } from "./settings-store";
import {
	registerBridgeSession,
	unregisterBridgeSession,
	getBridgeToken,
	makeDefaultBridgeContext,
	type BridgeSessionContext,
	type BridgeToolResult,
} from "./bridge-registry";
import type { BackgroundToolHandler } from "./background-task-tools";
import { makeKnowledgeToolContext } from "./knowledge/tool";
import { buildKnowledgeBasesPrompt } from "./knowledge/prompt";
import { KnowledgeStore } from "./knowledge/store";
import { knowledgeDbPath } from "./knowledge/paths";
import { KB_SCHEMA_SQL } from "./knowledge/schema";
import {
	RpcClient,
	buildPiArgs,
	resolvePiCliPath,
	resolvePiRuntime,
	stripAnsi,
	type RpcClientOpts,
	type RpcEvent,
	type RpcUiRequest,
	type UiResponseFields,
} from "./rpc-client";
import { extUiRegistry } from "./ext-ui-registry";
import { tuiHostRegistry } from "./tui-host-registry";
import { KernelError } from "./kernel-error";
import {
	composePrompt,
	loadPromptSegments,
	ensureImChannelSegment,
	ensureImPushSegment,
	ensureUseMcpSegment,
	ensureScheduledTasksSegment,
	ensureSelfProtectionSegment,
	ensureKnowledgeBasesSegment,
	buildScheduledTasksSystemPrompt,
	buildSelfProtectionPrompt,
	DEFAULT_PROMPT_SEGMENTS,
	DEFAULT_MEMORY_POLICY_PROMPT,
	DEFAULT_USE_MCP_PROMPT,
	COMPACT_MEMORY_POLICY_PROMPT,
	resolveMemoryPolicyPrompt,
	WA_PI_DEFAULT_BASE_PROMPT,
	type PromptSegment,
} from "./system-prompt";
import {
	buildImPushSystemPrompt,
	GENERIC_IM_PUSH_PROMPT,
} from "./tools/robot-push";

/** 可注入的 client 工厂（测试用假 client 替换；生产 new RpcClient） */
export type CreateClientFn = (opts: RpcClientOpts) => RpcClient;

/** 定时任务会话注入的 im_push_to 能力（ensureStarted 传入，经 bridge 分发执行）。
 *  targets：任务 prompt 中 @im-push-to 标记的联系人 id 列表（写入子进程 env 供扩展注册工具）；
 *  execute：kernel 侧推送实现（index.ts 用 createImPushTool 构造），返回结果文本。 */
export interface ImPushInjection {
	targets: string[];
	execute: (contact: string, message: string) => Promise<string>;
}

/** 上层事件回调携带的事件类型：pi RPC 事件 + kernel 合成的 queue_update */
export type AgentManagerEvent = RpcEvent;

/** 新会话目录读取器缺省实现：读全局设置（空 → undefined = 不向 pi 传 --session-dir） */
const defaultSessionDirLoader = async (): Promise<string | undefined> =>
	(await loadSessionDir()) || undefined;

export interface AgentManagerOpts {
	projectStore: ProjectStore;
	// configStore 可空：测试用 mock client 时不需要真实配置
	configStore: ConfigStore | null;
	// providerStore 可空：保留兼容（RPC 模式下模型能力查询走 pi 进程，暂未使用）
	providerStore?: ProviderStore;
	// 上层事件回调：携带 sessionId/projectId/agentName 上下文，转发 pi 事件与合成事件
	onEvent: (
		sessionId: string,
		projectId: string,
		agentName: AgentName,
		e: AgentManagerEvent,
	) => void;
	/** 子代理进度广播出口（index.ts 接到 server.broadcast → SSE → 前端 DelegateCard）。
	 *  由流式 bridge 的 onProgress 帧触发，携带 sessionId 与本次工具调用的 toolCallId。 */
	onSubagentProgress?: (
		sessionId: string,
		toolCallId: string,
		event: SubagentProgressEvent,
	) => void;
	// 孤儿会话回滚：进程退出时若该会话从未写过消息文件（piSessionFile 不存在），
	// 删除记录后通知上层广播 projects:list 刷新前端列表
	onSessionRollback?: (sessionId: string) => void;
	// skillManager 可空：生产注入真实 SkillManager，解析启用 skill 目录传给 --skill
	skillManager?: SkillManager;
	// extensionManager 可空：用于按已启用动态插件决定 -e 扩展路径与工具放行
	extensionManager?: ExtensionManager;
	// mcpAdmin 可注入：测试注入 fake，避免单测真的 spawn `pi mcp list`；缺省自建真实实例。
	mcpAdmin?: Pick<McpAdmin, "list" | "invalidate" | "cached">;
	/** 按 cwd 解析 MCP 状态读取者（测试注入；同时传 mcpAdmin 时以 mcpAdmin 为准）。
	 *  生产不传：有 `.pi/mcp.json` 的 cwd 各建一个实例——pi 的项目级 MCP 配置就是该文件
	 *  （F11/F12），cwd 传错就永远枚举不到项目级 server，其工具名进不了白名单；
	 *  无该文件的 cwd（含默认工作区每会话唯一的 `<workdir>/<createdAt>`）复用全局实例，
	 *  不在会话创建路径上多 spawn 一次 `pi mcp list`。 */
	mcpAdminFor?: (cwd: string) => Pick<McpAdmin, "list" | "invalidate" | "cached">;
	/** codemode 档位读取器：生产默认读 settings.json.codemodeLevel（默认 compat）；
	 *  测试注入固定档位（默认档行为测试不注入，靠 tests/setup.ts 的 WA_PI_DIR 隔离）。 */
	codemodeLevelLoader?: () => Promise<CodemodeLevel>;
	/** 新会话目录读取器（全局设置，只影响新建会话、不迁移已有会话）：非空时主会话
	 *  向 pi 追加 --session-dir；空/缺省不传。子代理路径不加（--no-session）。
	 *  生产默认读 settings.json.sessionDir；测试可注入固定值。 */
	sessionDir?: () => Promise<string | undefined>;
	/** MCP 工具清单延时刷新的延迟（ms）：缺省 {@link MCP_TOOL_REFRESH_DELAY_MS}；测试注入小值 */
	mcpToolRefreshDelayMs?: number;
	// 惰性取 bridge 回调地址（kernel WS 端口在 AgentManager 构造后才确定）
	bridgeBaseUrl?: () => string;
	/** 主聊天 im_push_to 全局执行器：调用时实时按联系人 id 走 channelManager 全局长连接推送。
	 *  channelManager 构造晚于 AgentManager（循环依赖），由 index.ts 经 setImPushExecutor 后绑定；
	 *  定时任务会话仍用 ensureStarted 的 imPush 注入（优先于本执行器）。 */
	imPushExecutor?: (contact: string, message: string) => Promise<string>;
	/** 主聊天 list_contacts 全局执行器：调用时实时按 channelId 走 channelManager 拉取联系人列表。
	 *  channelManager 构造晚于 AgentManager（循环依赖），由 index.ts 经 setListContactsExecutor 后绑定。 */
	listContactsExecutor?: (channelId?: string) => Promise<string>;
	/** preview_open 执行器：把 url/项目内 html 送到内置预览面板（broadcast preview:open）。
	 *  server.broadcast（端口相关）晚于 AgentManager 就绪，由 index.ts 经 setPreviewOpenExecutor 后绑定。 */
	previewOpenExecutor?: (
		sessionId: string,
		params: { url?: string; path?: string },
	) => Promise<BridgeToolResult>;
	/** background_run/status/cancel 处理器：BackgroundTaskManager 晚于 AgentManager 就绪，
	 *  由 index.ts 经 setBackgroundTasksHandler 后绑定；未绑定时 handleTool 返回「未就绪」文本。 */
	backgroundToolsHandler?: BackgroundToolHandler;
	// 测试注入 mock；生产留空 → 真实 RpcClient
	createClientFn?: CreateClientFn;
	// abort RPC 无响应的兜底超时（ms）：超时强杀 pi 进程，保证「停止」一定生效。
	// 默认 5000；测试注入小值。
	abortTimeoutMs?: number;
	/** 续跑窗口（ms），覆盖 TURN_RESUME_WINDOW_MS（测试注入 0 表示任何无 user 的新轮都不接上一轮起点） */
	turnResumeWindowMs?: number;
	// 记忆配置读取（reviewEnabled 记忆功能开关 / memoryPolicyStyle 记忆注入开关）。
	// 可空：测试场景不传视为全开（与历史行为一致）；生产注入 MemoryStore。
	memoryStore?: { getConfig(): Promise<MemoryConfig> };
}

// 系统提示词的默认兜底基础段（被 prompts.json 的 base.content 覆盖；
// 若 base.content 也未写、且 config.systemPromptBody 未指定，最终使用此值）。
// 完整提示词段落组装见 system-prompt.ts。
export const WA_PI_DEFAULT_SYSTEM_PROMPT = WA_PI_DEFAULT_BASE_PROMPT;

/** 永不放行给 LLM 直接调用的工具（subagent 必须走宿主 delegate 工具） */
const ALWAYS_EXCLUDED_TOOLS = ["subagent"];

/** 知识库工具组：可见性同进同出（绑定即可见；未绑定则不可见）。
 *  必须一起处理——只放 knowledge_search 会让模型拿到路径后去读原文件（docx/pdf 二进制读不了，
 *  于是它自己写脚本解析），knowledge_read 才是「读已抽取正文」的入口。 */
const KNOWLEDGE_TOOLS = ["knowledge_search", "knowledge_read"];

/** 单个任务周期内崩溃自动接力上限：超过后回落为报错提示，不再自动续跑（用户拍板 2 次） */
const AUTO_RESUME_MAX_ATTEMPTS = 2;
/** 崩溃后延迟重建毫秒数：给进程退出/资源释放留缓冲 */
const AUTO_RESUME_DELAY_MS = 1_000;
/** 续跑触发消息前缀标记：LLM 可见、前端按此过滤不渲染（用户无感） */
export const AUTO_RESUME_MARKER = "[WAPI-AUTO-RESUME]";
/** 续跑触发指令：告知 agent 从中断处接续任务（隐藏于 UI） */
const AUTO_RESUME_PROMPT = `${AUTO_RESUME_MARKER} 你之前的运行因故障异常中断。请根据上方对话历史判断已完成进度，先检查可能写到一半的文件或操作，从中断处继续完成原任务，不要重复已完成的工作。`;

/** 单个会话的运行时句柄 */
interface SessionHandle {
	client: RpcClient;
	cwd: string;
	meta: { projectId: string; agentName: AgentName };
	/** agent 是否忙碌（prompt 发送后置 true，agent_settled 置 false） */
	busy: boolean;
	/** prompt() 准备中计数（已进入、尚未决定排队/直发）：期间 setModel 等 RPC 在 pi 冷启动时可达数秒，
	 *  引导/立即入口视为忙走 pi steer 排队（由 pi 在本轮开头注入），不得空闲直发反超。
	 *  不能复用 busy：prompt() 自身判忙会把自己挡进队列。 */
	promptPreparing: number;
	/** 发送代际：abort()/clearQueue() 递增；空闲时进入准备的 prompt 若在准备期间代际变化 → 放弃发送 */
	sendGeneration: number;
	/** 投递中的账本条目 id（_sendPromptNow / client.steer 在途）：启动补发只接管无主条目，不重投 */
	inflightPending: Set<string>;
	/** agent_start 的时间戳（ms），用于前端恢复思考计时 */
	thinkingSince: number | null;
	/** 本轮 user 消息落盘时刻（kernel 收到 user message_end 的 Date.now()，≈ jsonl 行级落盘）
	 *  起点保留到下一次 user 落盘或续跑窗口过期：goal 的自动续跑段要累加进同一轮 */
	turnUserAt: number | null;
	/** 上一次 agent_end 结算时刻（ms）：用于判断下一次无 user 的 agent_start 是否在续跑窗口内 */
	turnEndedAt: number | null;
	/** 用户主动停止（abort）后置位：pi 随后广播的真实 agent_end 要标 synthetic——
	 *  主动停止不是任务完成，前端不该播完成音效/蹦青蛙。下一轮 agent_start 或该 agent_end 消费后清位。 */
	userAborted: boolean;
	/** 历史消息快照（创建时经 get_messages 拉取 + message_end 增量追加） */
	messages: any[];
	/** 排队消息列表（agent_settled 时逐条 drain）；pendingId 关联 pending WAL 条目，投递成功后 ack */
	followUpList: Array<{
		text: string;
		images?: ImageContent[];
		pendingId?: string;
		/** @ 委派批次 id（与 pending WAL 条目同形；无委派时缺省） */
		delegationId?: string;
		/** @ 委派批次规格：drain 读回传给 _sendPromptNow（与 WAL 条目字段一致） */
		delegations?: DelegationSpec[];
	}>;
	/** 引导消息列表（优先级高于 followUpList，agent_settled 时优先 drain；images 随条目透传；pendingId 同上） */
	steerList: Array<{
		text: string;
		images?: ImageContent[];
		pendingId?: string;
	}>;
	/** 系统提示词临时文件（dispose 时清理） */
	promptFile: string | null;
	/** 记忆快照临时文件（dispose 时清理） */
	memorySnapshotFile: string | null;
	/** pi 会话文件路径：进程退出时据其是否存在判断是否孤儿（从未 prompt） */
	piSessionFile: string | null;
	/** 进程意外退出标记（下次 ensureStarted 重建） */
	crashed: boolean;
	/** dispose 标记（防止 onExit 误判为崩溃） */
	disposed: boolean;
	/** 子代理派发遥测收集器（会话销毁时 flush 到 subagent-telemetry.jsonl） */
	subagentTelemetry: SubagentTelemetry;
	/** 在跑子代理的中止控制器登记表（delegate 每次派发创建一个，完成移除）：
	 *  abort()/_teardownSession 级联触发，让子代理进程随主会话一起停止 */
	subagentAborts: Set<AbortController>;
	/** 主会话当前模型（"provider/modelId"）：子智能体「跟随主模型」时透传给 spawn --model */
	currentModel: string | null;
	/** 当前模型上下文窗口（token）：取 set_model 返回的模型真值，未知为 null */
	modelContextWindow: number | null;
	/** 当前模型最大输出（token）：取 set_model 返回的模型真值，未知为 null */
	modelMaxTokens: number | null;
	/** 上次压缩完成时刻（ms）：估算时用于跳过压缩前的 assistant usage 锚点 */
	lastCompactionAt: number | null;
	/** 压缩后消息快照已过期：pi 压缩后上下文变为 summary + 保留消息，下次发送前需重拉 */
	messagesStale: boolean;
	/** 主会话当前 thinking level（prompt 时记录），子智能体「跟随主配置」时透传 */
	currentThinking: ThinkingLevel | null;
	/** 会话级委派覆盖模型（"provider/modelId"）：委派给子智能体时覆盖其自身配置；null=跟随 */
	currentDelegateModel: string | null;
	/** 会话级委派覆盖 thinking 档位：委派给子智能体时覆盖其自身配置；null=跟随 */
	currentDelegateThinking: ThinkingLevel | null;
	/** transient 网络错误标记：true 时 agent_settled 跳过 followUp/steer drain，
	 *  避免网络不可用时自动发送排队消息（会再失败）。用户重发后清除。 */
	netDegraded: boolean;
	/** 队列暂停标记：用户点「停止」后置位，被中止轮的 agent_settled 不 drain——
	 *  停下来就是停下来，否则下一条排队消息会立刻把「停止」顶起来。
	 *  排队队列本身保留（用户随时可「立即」/「清空」）；用户下一次发送
	 *  （prompt / 引导 / 立即，统一经 _sendPromptNow）自动解除。 */
	queuePaused: boolean;
	/** @ 智能体直达委派的名单谓词（makeCanInvoke(askTo)：askTo 名单 + 内置 subagent 类型）。
	 *  validateHostDelegations 用它校验请求里的 agent 是否可调起，与 delegate 工具同一份
	 *  askToTargets，两处名单口径一致。 */
	canInvokeAgent: (name: string) => boolean;
	/** 崩溃自动接力计数（当前任务周期内）：用户主动发消息时清零（熔断参数） */
	autoResumeCount: number;
	/** 最近一次活跃时间戳（ms）：prompt / message_end / steer / 打开会话时刷新。
	 *  供 reapIdleSessions 判断是否回收该会话子进程，避免每轮读盘。 */
	lastActiveAt: number;
	/** @ 宿主委派执行结果（任务 5，最终审查 P-K1 改 FIFO 队列）：本轮 prompt 发出前由
	 *  runHostDelegations 预执行挂入（push），pi 侧扩展在 before_agent_start 经
	 *  bridgeCtx.takeHostDelegation 从队首逐批取走；扩展取走失败时结果留在队列，
	 *  下批投递只追加不覆盖，等待下轮 before_agent_start 继续取。 */
	pendingHostDelegations: HostDelegationCustomMessage[];
	/** @ 宿主委派执行器（_createSession 闭包，绑定本会话的 delegateTool/subagentAborts/进度槽位）：
	 *  每任务构造摘录与附件后经 delegate 通道并发执行。返回 message（结果消息）与 userAborted
	 *  （「用户停止」事实：闭包内 controller.signal.aborted，只有 abort/teardown 级联触发；
	 *  runner 的 crash/探活超时兑底也标 interrupted 但不代表用户停止，不能用作判定）。 */
	runHostDelegations: (
		delegationId: string,
		delegations: DelegationSpec[],
		history: AgentMessage[],
	) => Promise<{ message: HostDelegationCustomMessage; userAborted: boolean }>;
}

/** abort RPC 无响应的默认兜底超时（ms）：pi agent loop 卡死时强杀进程，保证停止生效 */
const ABORT_RPC_TIMEOUT_MS = 5_000;
/** dispose 后探活复查延迟（ms）：给 graceful kill 一点时间，仍存活则重试强杀 */
const LIVENESS_RECHECK_DELAY_MS = 200;
/**
 * 空闲会话子进程回收阈值（ms）：lastActiveAt 超过此值且非 busy 才回收进程。
 * 5 分钟（原 60s）：pi ≥1.5.1 默认 cacheWarming: "idle"，进程在两次 run 之间
 * 刷新 Anthropic prompt cache（TTL 300s，刷新间隔 270s）；60s 会在首次刷新
 * tick 前回收进程、保温一次都发不出，300s 让进程活过首次刷新（缓存续命到
 * ~9.5 分钟），代价是空闲会话进程多常驻约 4 分钟。
 */
export const IDLE_REAP_THRESHOLD_MS = 300_000;

/**
 * MCP 工具清单延时刷新的延迟（ms）。
 *
 * pi 内置 MCP 扩展在会话启动后才**异步**注册工具（规格 F10：POC 实测约 t+2s），
 * 启动瞬间枚举会得到空清单——而这份空结果会被 McpAdmin 的缓存固定住（`pi mcp list`
 * 会真连每台 server，很贵，不允许每次调用重跑）。故会话启动后延迟失效缓存并重算一次，
 * 让后续消费者（UI 工具列表、下一个会话的 --tools 白名单）拿到已注册的工具名。
 */
const MCP_TOOL_REFRESH_DELAY_MS = 3_000;

/**
 * 续跑窗口（ms）：上一次结算后多久内开始的无 user 轮算作「同一次任务的续跑」。
 *
 * goal 类长任务由扩展用 custom 消息自动续跑（多次 agent_start/agent_end，中间没有新的 user
 * 落盘）。起点在窗口内就接上，整轮耗时覆盖任务全程；超过窗口的无 user 轮视为无关的新轮，
 * 丢弃旧起点（不把中间空闲算进时长）。
 */
const TURN_RESUME_WINDOW_MS = 5 * 60_000;

/**
 * 删库后的悬挂绑定清理（任务 9，规格 §6.6：库被删除时从所有智能体绑定中移除该 id）。
 * 遍历 subagent overrides（~/.pi/agent/subagent-overrides.json）与命名 agent configs
 * （agentsDir/*.md），从各自的 knowledgeBaseIds 中移除 kbId 并写回；无绑定的记录不重写。
 * 由 KnowledgeStore 的 onKbDeleted 回调触发（见 getKnowledgeStore）；overridesFile 可注入
 * 供测试隔离（缺省用全局 SUBAGENT_OVERRIDES_FILE）。
 */
export async function removeKbBinding(
	kbId: string,
	opts?: {
		configStore?: ConfigStore | null;
		overridesFile?: string;
	},
): Promise<void> {
	const { SUBAGENT_OVERRIDES_FILE } = await import("@wa-pi/shared");
	const { loadSubagentOverrides, saveSubagentOverride } = await import(
		"./subagent-store"
	);
	const overridesFile = opts?.overridesFile ?? SUBAGENT_OVERRIDES_FILE;
	// 内置 subagent overrides：仅重写含该 id 的记录，其余不动（避免无谓写盘）
	const overrides = await loadSubagentOverrides(overridesFile);
	for (const o of overrides) {
		if (!o.knowledgeBaseIds?.includes(kbId)) continue;
		await saveSubagentOverride(overridesFile, {
			...o,
			knowledgeBaseIds: o.knowledgeBaseIds.filter((id) => id !== kbId),
		});
	}
	// 命名智能体 configs：同上
	const configStore = opts?.configStore;
	if (!configStore) return;
	const configs = await configStore.listAgents();
	for (const c of configs) {
		if (!c.knowledgeBaseIds?.includes(kbId)) continue;
		await configStore.saveAgent({
			...c,
			knowledgeBaseIds: c.knowledgeBaseIds.filter((id) => id !== kbId),
		});
	}
}

export class AgentManager {
	// sessionId → SessionHandle（核心数据结构，一个 WaPi 会话对应一个 pi rpc 子进程）
	private sessions = new Map<string, SessionHandle>();
	// 并发创建锁：同 sessionId 同时只创建一次，防止快速连发导致重复初始化同一 jsonl
	private starting = new Map<string, Promise<SessionHandle>>();
	// 等待 handle 登记的调用方（ensureRegistered）：_createSession 登记时 resolve，启动失败时 reject
	private registerWaiters = new Map<
		string,
		Array<{ resolve: (h: SessionHandle) => void; reject: (e: Error) => void }>
	>();
	// 标记在创建过程中被 dispose 的 sessionId，防止已清理的会话在创建完成后重新泄漏回 Map
	private disposed = new Set<string>();
/** 用户显式强行停止过的会话（forceStop reason=user）：ws-server 据此静默随后的
 *  「agent 启动失败」误报——强杀导致的在途 prompt RPC 失败不是启动失败。下次 ensureStarted 复位。 */
	private userForceStopped = new Set<string>();
	// 标记在 _createSession 期间收到的 abort 请求：client 注册后立即执行
	private pendingAborts = new Set<string>();
	// deferred reload：技能/扩展配置变更后标脏；会话下次命中缓存时重建（pi 进程重启）
	private dirty = new Set<string>();
	// deferred 重建：skill 配置变更（目录增删 / skill 禁用）后标脏；与 dirty 统一为进程重启，
	// 保留两个集合仅为调用方语义区分（skill:toggle 走 markSkillsDirty，extension 走 markAllDirty）
	private skillDirty = new Set<string>();
	// 系统提示词段落配置缓存（首次加载后缓存；用户编辑 prompts.json 后需重启 kernel 刷新）
	private promptSegments: PromptSegment[] | null = null;
	// 知识库登记库（knowledge.db）惰性连接：会话启动读绑定清单渲染 system prompt 段、
	// 删库回调注册（悬挂绑定清理）。打开失败由调用方降级，不阻断会话创建。
	private knowledgeStore: KnowledgeStore | null = null;
	// MCP 状态读取者（规格 §7）：只 shell out `pi mcp list --json`，不自建连接。
	// 按 cwd 缓存**有 `.pi/mcp.json` 的**项目实例（项目级 MCP 配置随 cwd 生效，F11/F12）；
	// 其余 cwd 复用 mcpAdmin——它同时是「无 cwd 上下文」的默认实例（全局作用域，
	// listGlobalTools 与任务 8 的失效入口）。
	// 不变量：构造时就把它登记进 mcpAdmins（见构造函数），`invalidateMcpCaches()` 正是在
	// 遍历 mcpAdmins 时把全局这份一并失效——这是**隐式约定**，改动时不得把全局实例挪出
	// 该 map，否则全局作用域的 GUI 配置改动会等到下次会话启动才进工具清单（Task 7 修过的
	// 同类回归：全局实例不在 map 里 → 缓存永不失效）。由 agent-manager.test.ts 的
	// 「invalidateMcpCaches 失效全局实例与所有按 cwd 实例」用例锁定。
	readonly mcpAdmin: Pick<McpAdmin, "list" | "invalidate" | "cached">;
	private readonly mcpAdmins = new Map<
		string,
		Pick<McpAdmin, "list" | "invalidate" | "cached">
	>();
	// MCP 工具清单延时刷新定时器（F10）：实例级单例，避免多会话并发启动重复 spawn
	private mcpToolRefreshTimer: ReturnType<typeof setTimeout> | null = null;
	// agent-browser 平台原生二进制（缺失为 null）：会话拆除时用于 close --session
	private readonly agentBrowserBinary: string | null;

	constructor(private opts: AgentManagerOpts) {
		this.agentBrowserBinary = resolveAgentBrowserBinary();
		// 默认实例用全局作用域（数据目录）的 cwd；带项目上下文的枚举走 _mcpAdminFor(会话 cwd)
		this.mcpAdmin =
			opts.mcpAdmin ??
			opts.mcpAdminFor?.(WA_PI_DIR) ??
			this._createMcpAdmin(WA_PI_DIR);
		this.mcpAdmins.set(WA_PI_DIR, this.mcpAdmin);
	}

	/** 新建一个按 cwd 生效的真实 McpAdmin（`pi mcp list` 子进程的 cwd = 项目级配置的作用域） */
	private _createMcpAdmin(
		cwd: string,
	): Pick<McpAdmin, "list" | "invalidate" | "cached"> {
		return new McpAdmin({
			runtime: resolvePiRuntime(),
			cliPath: resolvePiCliPath(),
			agentDir: WA_PI_DIR,
			cwd,
			timeoutMs: DEFAULT_LIST_TIMEOUT_MS,
		});
	}

	/**
	 * 按 cwd 解析 MCP 状态读取者（同一 cwd 复用同一实例，带自己的缓存）。
	 *
	 * cwd 就是 `pi mcp list` 子进程的工作目录：pi 用 process.cwd() 去找 `<cwd>/.pi/mcp.json`
	 * （受信项目才读，F11/F12），所以项目级 server 只有按项目 cwd 枚举才看得见。
	 *
	 * cwd 下**没有** `.pi/mcp.json` 时直接复用全局实例：那种 cwd 的项目作用域枚举与全局
	 * 等价（pi 找不到项目配置，系统项目又禁止受信，任务 4），而枚举会真 spawn `pi mcp list`
	 * （缺省 30s 上限），且它就落在会话创建路径上。默认工作区（系统项目）的会话 cwd 是
	 * `<workdir>/<createdAt>`——每会话唯一，给它们各建实例等于每开一个会话多一次冷枚举，
	 * 缓存也永不命中（实测一次正常调用约 2.1s，卡住的 server 要到 30s 上限）。
	 *
	 * 注入顺序与生产决策同序（`mcpAdmin` → 项目文件判定 → `mcpAdminFor`），所以注入面测到
	 * 的就是真实决策：`mcpAdminFor` 只对有 `.pi/mcp.json` 的 cwd 生效。
	 */
	private _mcpAdminFor(cwd: string): Pick<McpAdmin, "list" | "invalidate" | "cached"> {
		const cached = this.mcpAdmins.get(cwd);
		if (cached) return cached;
		// 固定 fake：所有 cwd 共用（既有注入面的语义不变）
		if (this.opts.mcpAdmin) return this.opts.mcpAdmin;
		// 无项目级配置 → 与全局等价，复用全局实例（不缓存该 cwd，避免长跑 kernel 无界增长）
		if (!hasProjectMcpFile(cwd)) return this.mcpAdmin;
		const admin = this.opts.mcpAdminFor?.(cwd) ?? this._createMcpAdmin(cwd);
		this.mcpAdmins.set(cwd, admin);
		return admin;
	}

	/**
	 * 按 cwd 取 MCP 状态读取者（REST 的 mcp 域与工具枚举共用同一批实例与缓存）。
	 * REST 的 mcp:list / mcp:test / mcp:listTools 与白名单枚举看的是同一份
	 * `pi mcp list` 结果，共用缓存才不会一次 GUI 刷新触发多次冷枚举。
	 *
	 * 实例登记在 mcpAdmins，故 {@link invalidateMcpCaches} 能覆盖到它们（含全局那份）。
	 */
	mcpAdminForCwd(cwd: string): Pick<McpAdmin, "list" | "invalidate" | "cached"> {
		return this._mcpAdminFor(cwd);
	}

	/**
	 * 失效**所有**按 cwd 的 McpAdmin 缓存。
	 *
	 * 必要性：`pi mcp list` 的缓存按 cwd 分实例（见 {@link _mcpAdminFor}），而 GUI 改配置
	 * （mcp:save / mcp:delete）只改盘上文件——不失效就只剩下次会话启动的延时刷新能进新工具清单，
	 * GUI 里刚加/删的 server 在「智能体设置-工具」里看不到变化。
	 *
	 * 覆盖面（显式契约）：遍历 mcpAdmins，因此失效的是【全局那份 + 每一个已建出的按 cwd 实例】。
	 * 全局那份能用上这一步，靠的是构造函数把它也写进 mcpAdmins（mcpAdmins 与 mcpAdmin 共享
	 * 同一个实例）；`_mcpAdminFor` 对无 `.pi/mcp.json` 的 cwd 也复用该实例，故不存在漏网的 cwd。
	 * 改动此处（例如改成只失效 `this.mcpAdmin`、或不再缓存按 cwd 实例）必须有测试同步，
	 * 现有守卫：agent-manager.test.ts 断言三个实例（含 `WA_PI_DIR` 的全局那份）的 invalidate
	 * 各被调一次。
	 */
	invalidateMcpCaches(): void {
		for (const admin of this.mcpAdmins.values()) admin.invalidate();
	}

	/**
	 * 加载系统提示词段落配置（启动后首次调用时读 PROMPTS_FILE，之后用缓存）。
	 * 读失败或格式错误时降级用代码内置默认配置，绝不抛错（保证 agent 创建不被提示词文件阻塞）。
	 */
	private async getPromptSegments(): Promise<PromptSegment[]> {
		if (this.promptSegments !== null) return this.promptSegments;
		// ensurePromptsConfig 幂等：版本匹配时不动，版本过旧时迁移静态段（生产环境 index.ts 已调，此处兜底测试/直接构造场景）
		const { ensurePromptsConfig } = await import("./system-prompt");
		await ensurePromptsConfig(PROMPTS_FILE);
		const loaded = await loadPromptSegments(PROMPTS_FILE);
		// im-channel 段不落盘（savePromptSegments 剔除），运行时补回占位
		this.promptSegments = ensureImChannelSegment(
			loaded ?? DEFAULT_PROMPT_SEGMENTS,
		);
		// im-push 段同样不落盘，运行时补回（im-channel 之后、memory-policy 之前）
		this.promptSegments = ensureImPushSegment(this.promptSegments);
		// use-mcp 段同样不落盘，运行时补回（memory-policy 之前，与 im-push 同侧）
		this.promptSegments = ensureUseMcpSegment(this.promptSegments);
		// self-protection 段同样不落盘，运行时补回（base 之后、delegate-mechanism 之前）
		this.promptSegments = ensureSelfProtectionSegment(this.promptSegments);
		// scheduled-tasks 段同样不落盘，运行时补回（memory-policy 之前、im-push 之后）
		this.promptSegments = ensureScheduledTasksSegment(this.promptSegments);
		// knowledge-bases 段同样不落盘，运行时补回（默认顺序即末尾，memory-snapshot 之后）
		this.promptSegments = ensureKnowledgeBasesSegment(this.promptSegments);
		return this.promptSegments;
	}

	/**
	 * 知识库登记库（knowledge.db）惰性连接：首个调用方建连后缓存。
	 * 建连同时注册删库回调——库被删除时清理所有智能体绑定中的悬挂引用
	 * （遍历 subagent overrides 与命名 agent configs 写回，规格 §6.6）。
	 * 打开失败由调用方降级（catch），不阻断会话创建。
	 *
	 * 公开给 ws-server 的知识库路由复用同一实例（任务 10）：路由删库必须触发这里的
	 * onKbDeleted 回调，新建实例会导致回调不触发、悬挂绑定无人清理。
	 */
	getKnowledgeStore(): KnowledgeStore {
		if (!this.knowledgeStore) {
			const db = new Database(knowledgeDbPath(WA_PI_DIR));
			// WAL 允许读写并发，busy_timeout 防短暂锁竞争直接抛错（与 memory/db.ts、kb-db.ts 同款先例）
			db.run("PRAGMA journal_mode = WAL");
			db.run("PRAGMA busy_timeout = 60000");
			db.exec(KB_SCHEMA_SQL); // 幂等建表（不存在 knowledge.db 时自动创建）
			this.knowledgeStore = new KnowledgeStore(db, WA_PI_DIR);
			this.knowledgeStore.setOnKbDeleted((kbId) => {
				// 回调是同步遍历触发的 void promise：清理失败只告警，不阻断删库流程
				void removeKbBinding(kbId, {
					configStore: this.opts.configStore,
				}).catch((err) => {
					console.warn(
						`[kernel] 知识库 ${kbId} 悬挂绑定清理失败:`,
						err,
					);
				});
			});
		}
		return this.knowledgeStore;
	}

	/** 关闭知识库登记库句柄（kernel 优雅退出用；下次 getKnowledgeStore 重连） */
	disposeKnowledgeStore(): void {
		try {
			this.knowledgeStore?.close();
		} catch {
			/* 已关闭/损坏时忽略——进程退出路径，无可补救 */
		}
		this.knowledgeStore = null;
	}

	/** 后绑定 im_push_to 全局执行器（index.ts 在 channelManager 构造后调用）。 */
	setImPushExecutor(
		executor: (contact: string, message: string) => Promise<string>,
	): void {
		this.opts.imPushExecutor = executor;
	}

	/** 后绑定 list_contacts 全局执行器（channelManager 晚置，index.ts 构造后调用）。 */
	setListContactsExecutor(
		executor: (channelId?: string) => Promise<string>,
	): void {
		this.opts.listContactsExecutor = executor;
	}

	/** 后绑定 preview_open 执行器（server.broadcast 晚置，index.ts 启动后调用）。 */
	setPreviewOpenExecutor(
		executor: (
			sessionId: string,
			params: { url?: string; path?: string },
		) => Promise<BridgeToolResult>,
	): void {
		this.opts.previewOpenExecutor = executor;
	}

	/** 后绑定 background_* 处理器（BackgroundTaskManager 晚置，index.ts 构造后调用）。 */
	setBackgroundTasksHandler(handler: BackgroundToolHandler): void {
		this.opts.backgroundToolsHandler = handler;
	}

	/**
	 * 启动或复用一个会话。
	 * 同 sessionId 命中 Map 缓存则直接返回；进程崩溃/标脏则重建；否则创建新 pi 进程。
	 * 并发调用时共享同一个创建 Promise。
	 */
	async ensureStarted(
		projectId: string,
		agentName: AgentName,
		sessionId: string,
		opts?: {
			imChannelContext?: string;
			imPush?: ImPushInjection;
			/** 强制排除的工具（如定时任务排除 ask_user_question——无人值守会话无应答会挂起） */
			excludeTools?: string[];
		},
	): Promise<SessionHandle> {
		// 命中缓存：进程已崩溃则拆除重建；agentName 不一致也拆除（新会话页 getCommands
		// 兜底已用默认 agent 启动进程，用户切换后发送若复用会把消息交给旧 agent）；
		// 否则按 dirty 标记决定重建或直接复用
		const existing = this.sessions.get(sessionId);
		if (existing) {
			if (
				existing.crashed ||
				!existing.client.isAlive() ||
				existing.meta.agentName !== agentName ||
				// 进程归属项目与会话记录不符（占位会话跨项目接管/记录被纠正）：复用会让
				// 消息交给带「旧项目 cwd/系统提示词」的进程——2026-10-08「会话 2 操作
				// 会话 1 工作目录」事故的 kernel 侧根因。忙碌中也不复用：未投递消息
				// 已在 pending WAL，重建后由新进程重投，不丢失。
				existing.meta.projectId !== projectId
			) {
				this._teardownSession(sessionId);
			} else {
				// 复用缓存即视为"会话被访问"（如打开会话查看消息），刷新活跃时间避免被空闲回收
				existing.lastActiveAt = Date.now();
				return await this._reloadIfDirty(sessionId, existing);
			}
		}

		// 同 sessionId 正在创建中则复用创建 Promise
		const inFlight = this.starting.get(sessionId);
		if (inFlight) return await inFlight;

		// 之前被 dispose 过的 sessionId 允许重新创建
		this.disposed.delete(sessionId);
	this.userForceStopped.delete(sessionId);

		const promise = this._createSession(
			projectId,
			agentName,
			sessionId,
			opts?.imChannelContext,
			opts?.imPush,
			opts?.excludeTools,
		);
		this.starting.set(sessionId, promise);
		try {
			return await promise;
		} finally {
			this.starting.delete(sessionId);
			// 登记前就失败（如进程拉不起来）：让等登记的调用方退出，真实原因由 ensureStarted 的 reject 带出
			this._settleRegisterWaiters(sessionId, new Error("会话启动失败"));
		}
	}

	/** 等待会话 handle 登记（毫秒级，早于进程就绪）：agent:prompt 路由用它替代「等完整启动」，
	 *  让消息按到达顺序写入 pi（pi 侧命令队列按序处理）；完整启动由 pi 自己承接。
	 *  调用方须已触发 ensureStarted；已登记且不在重建中则立即返回。 */
	async ensureRegistered(sessionId: string): Promise<SessionHandle> {
		// 已登记即返回——即便创建流程尚未完全结束（pi 仍在初始化）：消息可先写入 pi 的命令队列。
		// 重建路径会先 _teardownSession 删掉旧 handle 再登记新的，这里不会误返旧 handle。
		const existing = this.sessions.get(sessionId);
		if (existing) return existing;
		if (!this.starting.has(sessionId)) throw new Error(`会话未在启动中: ${sessionId}`);
		return await new Promise<SessionHandle>((resolve, reject) => {
			const list = this.registerWaiters.get(sessionId) ?? [];
			list.push({ resolve, reject });
			this.registerWaiters.set(sessionId, list);
		});
	}

	private _settleRegisterWaiters(sessionId: string, err: Error | null, handle?: SessionHandle): void {
		const list = this.registerWaiters.get(sessionId);
		if (!list) return;
		this.registerWaiters.delete(sessionId);
		for (const w of list) {
			if (err) w.reject(err);
			else w.resolve(handle!);
		}
	}

	/**
	 * 标记当前所有活跃会话为待重建（扩展/插件配置变更后调用）。
	 * 不立即重建——各会话在下次被 ensureStarted（切换/使用）时各自重建一次。
	 */
	markAllDirty(): void {
		for (const id of this.sessions.keys()) this.dirty.add(id);
	}

	/**
	 * 标记当前所有活跃会话为待重建（skill 目录增删 / skill 禁用后调用）。
	 * 与 markAllDirty 统一为进程重启（--skill 列表构造时固定，只能重启刷新）。
	 */
	markSkillsDirty(): void {
		for (const id of this.sessions.keys()) this.skillDirty.add(id);
	}

	/**
	 * 智能体配置保存后：该智能体的活跃会话标记为待整进程重建。
	 *
	 * 工具集 / 系统提示词都是 pi 的启动参数（--tools / --system-prompt），热重载不重读；
	 * 不重建进程的话，设置里关掉的工具在现有会话的下一次对话里仍可用。等 idle 时（
	 * `_reloadIfDirty`）重建，进行中的回合不被打断。与 renameAgentSessions 共用
	 * skillDirty（整进程重建集合）。
	 */
	markAgentDirty(agentName: string): void {
		for (const [id, handle] of this.sessions) {
			if (handle.meta.agentName === agentName) this.skillDirty.add(id);
		}
	}

	/**
	 * 标记当前所有活跃会话为待整进程重建（provider 增删/改 model id 后调用）。
	 * provider-extension.ts 经 -e 参数在 pi 进程 spawn 时固化加载，session.reload()
	 * 热重载不会重读 -e——若走 markAllDirty（dirty 集合 → reloadExtensions 热重载），
	 * 运行中的 pi 进程仍持旧模型注册表，setModel(新 id) 会报 Model not found。
	 * 故与 markSkillsDirty 同走 skillDirty 集合，下次 ensureStarted 时整进程重建、
	 * 重新加载最新 provider-extension（与 --skill 列表构造时固化同理，只能重启刷新）。
	 */
	markProvidersDirty(): void {
		for (const id of this.sessions.keys()) this.skillDirty.add(id);
	}

	/** agent 重命名联动：更新活跃会话 meta，标 skillDirty 使下次 ensureStarted 重建 */
	renameAgentSessions(oldName: string, newName: string): void {
		for (const [id, handle] of this.sessions) {
			if (handle.meta.agentName === oldName) {
				this.sessions.set(id, {
					...handle,
					meta: { ...handle.meta, agentName: newName },
				});
				this.skillDirty.add(id);
			}
		}
	}

	/** 对话中切换智能体：运行中先 abort，拆除后按同一 sessionId 重建（jsonl 历史保留） */
	async switchAgent(sessionId: string, agentName: AgentName): Promise<void> {
		const old = this.sessions.get(sessionId);
		if (old?.busy) {
			old.userAborted = true; // 切换智能体触发的 abort 同样不是任务完成
			try {
				await old.client.abort();
			} catch (e) {
				void e; /* 忽略 */
			}
		}
		const meta = old?.meta;
		// 先解析 projectId（old 存在时取 meta，无额外 I/O；old 为 null 时读盘兜底），
		// 并把持久化更新移到 teardown 之前：消除「teardown 后、starting.set 前」的异步竞态窗口。
		// 否则用户切换角色后立即发消息，ensureStarted 会因 sessions/starting 均为空而
		// 启动第二个 _createSession，两个 pi 进程并发创建同一 jsonl → 冲突失败 → 会话未启动。
		const projectId =
			meta?.projectId ??
			(await this.opts.projectStore.load()).sessions.find(
				(s) => s.id === sessionId,
			)?.projectId;
		if (!projectId) throw new KernelError("session.notFound", { sessionId });
		await this.opts.projectStore.setSessionAgent(sessionId, agentName);
		// 拆除 + 重建为连续同步段（无 await）：并发 ensureStarted 会命中 starting 复用同一创建 promise。
		// 清除 disposed 标记（与 ensureStarted 对齐）：missing 会话可能已被空闲回收（disposed.add），
		// 否则 _createSession 末尾命中 disposed.has() 会拆掉刚建好的进程、抛「会话已清理」，
		// 用户重选恢复必失败一次。
		this.disposed.delete(sessionId);
		this._teardownSession(sessionId);
		const promise = this._createSession(projectId, agentName, sessionId);
		this.starting.set(sessionId, promise);
		try {
			await promise;
		} finally {
			this.starting.delete(sessionId);
		}
	}

	/**
	 * 枚举 pi 内置 MCP 注册出的工具名（listGlobalTools 的 UI 清单用，展示真实注册名）。
	 *
	 * `cwd` 是枚举作用域：`pi mcp list` 在自己的工作目录里找 `<cwd>/.pi/mcp.json`，
	 * 用会话/项目 cwd 才能带上受信项目的服务器（F11/F12）；不传则用全局作用域。
	 *
	 * 命名由 {@link mcpToolNamesOf} 负责：复刻 pi 的 sanitize / 超长 hash 变体 / 撞名，输出
	 * **所有已连服务器**的工具名，并为非 direct 曝光一并放行入口工具（`codemode` /
	 * `tool_search`，规格 §6）——否则 codemode（pi 的缺省曝光）配置下这些工具谁都调不到。
	 * 连不上/需登录的服务器工具名未知，不输出。
	 *
	 * **白名单组装不用本方法**：pi 1.0.4 起 `--tools` 支持 `mcp__<server>__*` 通配
	 * （POC 实测），内置只读子代理的白名单用 {@link getMcpToolPatterns} 的服务器粒度模式
	 * （子代理没有勾选清单，只能整台放行）；主会话受限路径按用户勾选的精确名放行
	 * （{@link getMcpEntryTools}）；本方法仅供 UI 展示（勾选清单需要真实注册名）。
	 *
	 * McpAdmin 自带缓存，故本方法不额外缓存；F10 的失效由 {@link _scheduleMcpToolRefresh} 负责。
	 */
	private async getMcpToolNames(cwd: string = WA_PI_DIR): Promise<string[]> {
		try {
			const { servers } = await this._mcpAdminFor(cwd).list();
			return mcpToolNamesOf(servers);
		} catch (err) {
			// 枚举失败（pi 跑不起来 / spawn 异常）不得阻断会话启动：退回空清单，
			// 与迁移前 "MCP 全连不上不阻断会话" 的既有策略一致（规格 §8）。
			console.error("[kernel] MCP 工具名枚举失败，跳过:", err);
			return [];
		}
	}

	/**
	 * 内置只读子代理白名单用的 MCP 放行集：服务器粒度通配模式 + 非 direct 入口工具。
	 *
	 * 子代理是独立 pi 进程，没有「智能体设置里的勾选清单」可依据，只能整台服务器放行
	 * （主会话受限路径按勾选的精确名放行，见 {@link getMcpEntryTools}）。
	 *
	 * pi 1.0.4 起 `--tools` 含任何 `mcp__` 前缀条目即进入 MCP 硬过滤，条目支持 `*`
	 * 通配（POC 实测：`mcp__poc_mcp_server__*` 放行整台服务器，含 hash 退化名；
	 * 未 sanitize 的 `mcp__poc-mcp-server__*` 静默不匹配）。与逐工具精确名相比，
	 * 模式不受「枚举竞态时工具清单未就绪」影响（服务器连上后注册什么就放行什么）。
	 *
	 * `cwd` 语义与 {@link getMcpToolNames} 相同（受信项目的服务器也要能放行，F11/F12）；
	 * 枚举失败同样退空数组不阻断会话启动。
	 */
	private async getMcpToolPatterns(cwd: string = WA_PI_DIR): Promise<string[]> {
		try {
			const { servers } = await this._mcpAdminFor(cwd).list();
			return mcpServerPatternsOf(servers);
		} catch (err) {
			console.error("[kernel] MCP 通配模式枚举失败，跳过:", err);
			return [];
		}
	}

	/**
	 * 受限 agent 主会话白名单用的 MCP 入口工具（`codemode` / `tool_search`）。
	 *
	 * 主会话的工具集由用户在智能体设置里逐个勾选，白名单只按勾选的**精确名**放行（
	 * 不再整台服务器通配——否则关掉的工具照旧可用）。勾选了非 direct 曝光的工时时，
	 * 它们必须靠入口工具才可达（规格 §6）；勾选清单里没有 MCP 工具时直接跳过枚举。
	 *
	 * `cwd` 语义与 {@link getMcpToolNames} 相同（受信项目的服务器也要能枚举到，F11/F12）；
	 * 枚举失败退空数组不阻断会话启动。
	 */
	private async getMcpEntryTools(
		selectedTools: string[],
		cwd: string = WA_PI_DIR,
	): Promise<string[]> {
		if (!selectedTools.some((t) => t.startsWith("mcp__"))) return [];
		try {
			const { servers } = await this._mcpAdminFor(cwd).list();
			return mcpEntryToolsOf(servers, selectedTools);
		} catch (err) {
			console.error("[kernel] MCP 入口工具枚举失败，跳过:", err);
			return [];
		}
	}

	/**
	 * 是否存在 codemode/deferred 曝光的 MCP 服务器（codemode 关闭档决定 tool_search 兜底）。
	 * 枚举失败不阻断会话启动：视为无（与 getMcpToolNames 的既有容错策略一致）。
	 */
	private async hasDeferredCodemodeMcp(
		cwd: string = WA_PI_DIR,
	): Promise<boolean> {
		try {
			const { servers } = await this._mcpAdminFor(cwd).list();
			return servers.some(
				(s) => s.exposure === "codemode" || s.exposure === "deferred",
			);
		} catch (err) {
			console.error("[kernel] MCP 曝光枚举失败，跳过 tool_search 兜底:", err);
			return false;
		}
	}

	/**
	 * 会话启动后延迟刷新 MCP 工具清单（F10）：失效各作用域的 McpAdmin 缓存并预热全局实例。
	 *
	 * 为什么需要：会话启动瞬间 MCP 工具还没注册（约 t+2s 才出现），此时枚举得到的
	 * 空清单会被缓存固定，导致后续 UI 工具列表与白名单永久漏掉 MCP 工具。
	 *
	 * 实例级单例：多会话并发启动只刷一次（`pi mcp list` 会真连每台 server）。
	 * 失效覆盖已建的全部 cwd 实例（各自持一份缓存）；只预热全局那份，项目作用域的实例
	 * 下次被枚举时缓存已空，会自然重跑（不必在这里为每个项目各跑一次）。
	 * 定时器在 disposeAll 里清除；会话销毁不需要单独清（清单是实例级缓存，不属于会话）。
	 */
	private _scheduleMcpToolRefresh(): void {
		if (this.mcpToolRefreshTimer) return;
		this.mcpToolRefreshTimer = setTimeout(() => {
			this.mcpToolRefreshTimer = null;
			for (const admin of this.mcpAdmins.values()) admin.invalidate();
			// 重算一次把结果重新入缓存（下一次 listGlobalTools / 受限会话直接命中）
			void this.getMcpToolNames();
		}, this.opts.mcpToolRefreshDelayMs ?? MCP_TOOL_REFRESH_DELAY_MS);
	}

	/** 全局工具清单：内置（DEFAULT_AGENT_TOOLS）+ MCP 工具 + 动态插件登记，供详情弹窗勾选。
	 *  剔除 subagent（宿主不允许直接暴露，关系网调起走 delegate）。
	 *  source 值：内置 → "内置"，MCP 工具 → "MCP"。
	 *
	 *  `descriptions`（可选）：MCP 注册名 → 服务器官方 description（来自
	 *  McpToolDescriptionIndex）。不传/查不到时不带 description 字段（不要空字符串，
	 *  展示端据此决定是否渲染简介行）。内置工具的中文简介直接查 BUILTIN_TOOL_DESCRIPTIONS。 */
	async listGlobalTools(
		descriptions?: Map<string, string>,
	): Promise<{ name: string; source: string; description?: string }[]> {
		const items: { name: string; source: string; description?: string }[] =
			DEFAULT_AGENT_TOOLS.filter((t) => t !== "subagent").map((name) => {
				const description = BUILTIN_TOOL_DESCRIPTIONS[name];
				return description === undefined
					? { name, source: "内置" }
					: { name, source: "内置", description };
			});
		const seen = new Set(items.map((i) => i.name));
		// MCP 工具：mcp-admin 实时枚举（命名复刻 pi 内置 MCP，规格 F4）。
		// 无项目上下文（宿主全局工具清单）→ 全局作用域枚举。
		for (const t of await this.getMcpToolNames()) {
			if (!seen.has(t)) {
				seen.add(t);
				const description = descriptions?.get(t);
				items.push(
					description === undefined
						? { name: t, source: "MCP" }
						: { name: t, source: "MCP", description },
				);
			}
		}
		// 注：第三方扩展运行时注册的工具不在此列——pi 不给宿主查询已注册工具的接口
		// （RPC 无列工具命令、package.json 无 tools 声明），wa-pi 无法采集。扩展工具的
		// 放行靠默认 agent 的排除式路径（不配 tools 白名单时全部放行）。
		return items;
	}

	/**
	 * 命中缓存时：dirty 标记（skill / extension 配置变更）→ 重建进程；进行中则跳过等 idle。
	 */
	private async _reloadIfDirty(
		sessionId: string,
		handle: SessionHandle,
	): Promise<SessionHandle> {
		const isSkillDirty = this.skillDirty.has(sessionId);
		const isExtDirty = this.dirty.has(sessionId);
		if (!isSkillDirty && !isExtDirty) return handle;
		if (handle.busy || handle.followUpList.length > 0) return handle; // 进行中，保留 dirty 等 idle

		this.skillDirty.delete(sessionId);
		this.dirty.delete(sessionId);

		// skillDirty（agent 重命名 / 技能白名单变更）：改 agent 定义层（系统提示词 / 工具集），
		// session.reload() 不重新读 agent 配置 → 必须整进程重建。
		if (isSkillDirty) {
			return this._rebuildSession(sessionId, handle);
		}

		// dirty（扩展装卸）：走热重载。动态扩展走 pi 官方 packages 机制，session.reload() 重读
		// settings.json packages 让装卸立即生效；reload 保留进程 + -e 内置扩展，重放 session_start
		// 让活跃扩展重发 widget/status 恢复 UI。先发 extension_ui_reset 清被卸载扩展的 UI 残留。
		//
		// 安全检查：热重载经 prompt("/__!wa_pi_reload") 触发，依赖 pi 拦截为扩展命令。
		// 若命令未注册（扩展加载竞态 / pi 版本差异 / reload 后 runner 丢失注册），
		// pi 会把 /__!wa_pi_reload 当普通消息发给 LLM——prompt 仍成功返回（LLM 回复了），
		// catch 分支不会触发，导致内部命令泄漏到会话 transcript。
		// 发 prompt 前先验证命令是否注册，未注册直接走整进程重建。
		this.opts.onEvent(sessionId, handle.meta.projectId, handle.meta.agentName, {
			type: "extension_ui_reset",
		} as RpcEvent);
		try {
			const { commands } = await handle.client.getCommands();
			const hasReloadCmd = commands?.some(
				(c: any) => c.name === "__!wa_pi_reload",
			);
			if (!hasReloadCmd) {
				console.warn(
					`[kernel] 会话 ${sessionId} 未注册 __!wa_pi_reload 命令，回退整进程重建`,
				);
				return this._rebuildSession(sessionId, handle);
			}
			await handle.client.reloadExtensions();
			return handle;
		} catch (err) {
			// 兜底：热重载失败（桥接扩展未注册 __!wa_pi_reload / pi 旧版本 / 进程异常）
			// → 回退整进程重建（_rebuildSession 会再发一次 extension_ui_reset）。
			console.warn(
				`[kernel] 会话 ${sessionId} 热重载扩展失败，回退整进程重建:`,
				err,
			);
			return this._rebuildSession(sessionId, handle);
		}
	}

	/** 整进程重建：拆除旧进程 + 重新 _createSession（同一会话文件，历史不丢）+ 发 extension_ui_reset。 */
	private async _rebuildSession(
		sessionId: string,
		handle: SessionHandle,
	): Promise<SessionHandle> {
		this._teardownSession(sessionId);
		const promise = this._createSession(
			handle.meta.projectId,
			handle.meta.agentName,
			sessionId,
		);
		this.starting.set(sessionId, promise);
		try {
			const h = await promise;
			this.opts.onEvent(sessionId, h.meta.projectId, h.meta.agentName, {
				type: "extension_ui_reset",
			} as RpcEvent);
			return h;
		} finally {
			this.starting.delete(sessionId);
		}
	}

	private async _createSession(
		projectId: string,
		agentName: AgentName,
		sessionId: string,
		imChannelContext?: string,
		imPush?: ImPushInjection,
		excludeTools?: string[],
	): Promise<SessionHandle> {
		const createStartedAt = Date.now(); // 任务 4：spawn 耗时可观测
		// 启动时写入内置 subagent 的 .md 定义文件（~/.pi/agent/agents/*.md），已存在不覆盖
		const agentsDir = join(WA_PI_DIR, "agents");
		seedBuiltinAgents(agentsDir);

		// 从 ProjectStore 拉 project + session 实体（校验存在性 + 拿 cwd / piSessionFile）
		const { projects, sessions } = await this.opts.projectStore.load();
		const project = projects.find((p) => p.id === projectId);
		if (!project) throw new KernelError("project.notFound", { id: projectId });
		if (!project.cwd) {
			throw new KernelError("project.cwdMissing", {
				name: project.name ?? projectId,
			});
		}

		const sessionEntity = sessions.find((s) => s.id === sessionId);
		if (!sessionEntity) throw new KernelError("session.notFound", { sessionId });
		if (!sessionEntity.piSessionFile) {
			throw new KernelError("session.fileMissing", { sessionId });
		}

		// 计算本次会话的 cwd（普通项目会话用 project.cwd；默认工作区会话用 resolveSessionCwd 推导）
		const cwd = resolveSessionCwd(sessionEntity, project);
		// 确保 cwd 存在（默认工作区可能尚未创建 workdir；普通项目 cwd 一般已存在）
		await mkdir(cwd, { recursive: true });

		// 自愈：pi 会话文件首行记录的 stored cwd 若已丢失（存量会话 sessionId 时间戳与
		// createdAt 错位、workdir-cleaner 按 TTL 清理、手动删除等），resume 时 pi 非交互
		// 模式直接 exit(1)（"Stored session working directory does not exist"），调用方
		// 只会看到"pi rpc 进程不可用"。spawn 前按 stored cwd 重建目录，存量错位会话即可
		// 恢复且历史上下文不丢。读不到 stored cwd 时维持原行为。
		const storedCwd = await readStoredSessionCwd(sessionEntity.piSessionFile);
		if (storedCwd && storedCwd !== cwd) {
			await mkdir(storedCwd, { recursive: true }).catch(() => {});
		}

		// 读 agent 配置（系统提示词 / 工具 / 模型 / thinking level）
		const config = this.opts.configStore
			? await this.opts.configStore.getAgent(agentName)
			: null;

		// 解析启用 skill 的路径，传给 pi 的 --skill 参数（项目目录在前，同名时项目技能生效）。
		// 注意用 project.cwd（项目维度）而非 cwd（会话 cwd，默认工作区会带 <createdAt> 子目录）。
		const projectSkillsDir = projectSkillsDirOf(project.cwd);
		// 先按全局启用状态扫描，再按 agent 配置的 skills 白名单过滤（空数组 = 全量）。
		// skillsAllOff=true 表示显式全不选：不传任何技能路径。
		const enabledSkills = await resolveEnabledSkills(
			this.opts.skillManager,
			this.opts.extensionManager,
			projectSkillsDir,
		);
		const additionalSkillPaths = (
			config?.skillsAllOff
				? []
				: config?.skills?.length
					? enabledSkills.filter((s) => config.skills!.includes(s.name))
					: enabledSkills
		).map((s) => s.path);

		// host-controlled 记忆：预取全局+项目记忆快照注入系统提示词；记忆读取失败降级为空快照。
		// 「记忆注入」开关（memoryPolicyStyle=none）关闭时不注入。
		const memConfig = await this.opts.memoryStore
			?.getConfig()
			.catch(() => undefined);
		const memorySnapshot =
			memConfig?.memoryPolicyStyle === "none"
				? ""
				: await buildMemorySnapshot(WA_PI_DIR, cwd).catch((err) => {
						console.error(`[kernel] 读取记忆快照失败，跳过注入:`, err);
						return "";
					});

		// 关系网调起：delegate 工具的可用名单与 roster（与迁移前一致，内置 subagent 类型始终可调用）
		const askToNames = config?.partners?.askTo ?? [];
		const askToConfigs = (
			await Promise.all(askToNames.map((n) => this.opts.configStore!.getAgent(n)))
		).filter((c): c is NonNullable<typeof c> => c != null);
		// 加载系统提示词段落配置（首次加载后缓存）
		const promptSegments = await this.getPromptSegments();
		const askToTargets = askToConfigs.map((c) => ({
			name: c.displayName,
			description: c.description,
			delegationHints: c.delegationHints,
		}));

		// resolveSpawnConfig：从 ConfigStore 读 WaPi 配置（用户在 UI 设置的 model/thinking/tools/skills），
		// 内置 subagent 类型不在 store 里——从 SUBAGENT_TYPES 常量读元信息 + ~/.pi/agent/agents/*.md 读系统提示词。
		// task：本次委派的卡片级显式覆盖（@ 智能体直达委派），空/缺省=不覆盖，走会话/配置链
		const resolveSpawnConfig = async (
			agentName: string,
			task?: { model?: string | null; thinking?: ThinkingLevel | null },
		): Promise<WaPiSpawnConfig | null> => {
			// 内置 subagent 类型：从 SUBAGENT_TYPES 元信息 + agents/*.md 读定义（用户可覆盖）
			if (isSubagentType(agentName)) {
				const builtin = SUBAGENT_TYPES.find((t) => t.name === agentName);
				if (builtin) {
					const prompt = await readBuiltinAgentPrompt(agentsDir, agentName);
					// 读取用户保存的 model/thinking 覆盖（~/.pi/agent/subagent-overrides.json）
					const { getSubagentOverride } = await import("./subagent-store");
					const { SUBAGENT_OVERRIDES_FILE } = await import("@wa-pi/shared");
					const override = await getSubagentOverride(
						SUBAGENT_OVERRIDES_FILE,
						agentName,
					);
					// 校验 model：WaPi 模型标识固定为 "provider/modelId" 格式；不含 "/" 的视为无效并降级
					let model = override?.model ?? null;
					if (model && !model.includes("/")) {
						console.warn(
							`[kernel] 子智能体「${agentName}」的 override model "${model}" 格式无效（缺少 /），已降级为跟随主智能体`,
						);
						model = null;
					}
					// 取值优先级链抽纯函数（规格 §6.3）：task（卡片级）→ delegate（会话级委派覆盖）→ override → current → null
					const session = this.sessions.get(sessionId);
					const targets = resolveSpawnTargets({
						isNamedAgent: false,
						override: { model, thinking: override?.thinking ?? null },
						currentModel: session?.currentModel ?? null,
						currentThinking: session?.currentThinking ?? null,
						delegateModel: session?.currentDelegateModel ?? null,
						delegateThinking: session?.currentDelegateThinking ?? null,
						taskModel: task?.model ?? null,
						taskThinking: task?.thinking ?? null,
					});
					return {
						name: builtin.name,
						description: builtin.description,
						systemPrompt: prompt,
						// 跟随主模型：无 override 时用主会话当前模型（prompt 时记录到 handle.currentModel）
						model: targets.model,
						thinking: targets.thinking,
						// 内置只读类型白名单并入 MCP 服务器通配模式：子代理是独立 pi 进程，MCP 工具由
						// 子进程内的 pi 内置扩展（builtin:mcp，默认加载）自行注册，注册出的
						// 名字恒为 mcp__<server>__<tool>（规格 F4）；白名单不放行则加载了也看不见。
						// pi 1.0.4 起 --tools 支持 mcp__<server>__* 通配（模式前缀覆盖退化名，
						// POC 实测），与主会话 restricted 路径镜像。
						tools: builtin.readOnly
							? resolveAgentTools(
									["read", "bash", "grep", "find", "ls"],
									await this.getMcpToolPatterns(cwd),
								)
							: [],
						skills: [],
					};
				}
			}
			// 命名智能体：从 ConfigStore 读配置
			const cfg = await this.opts.configStore
				?.getAgent(agentName)
				.catch(() => null);
			if (!cfg) return null;
			let cfgModel = cfg.model;
			if (cfgModel && !cfgModel.includes("/")) {
				console.warn(
					`[kernel] 智能体「${agentName}」的 model "${cfgModel}" 格式无效（缺少 /），已降级为跟随主智能体`,
				);
				cfgModel = null;
			}
			// 取值优先级链抽纯函数（规格 §6.3）：task（卡片级）→ delegate → cfg → currentModel；
			// thinking 不回退 currentThinking（resolveSpawnTargets 命名分支钉住）
			const session = this.sessions.get(sessionId);
			const targets = resolveSpawnTargets({
				isNamedAgent: true,
				agentConfig: { model: cfgModel, thinking: cfg.thinking ?? null },
				currentModel: session?.currentModel ?? null,
				currentThinking: session?.currentThinking ?? null,
				delegateModel: session?.currentDelegateModel ?? null,
				delegateThinking: session?.currentDelegateThinking ?? null,
				taskModel: task?.model ?? null,
				taskThinking: task?.thinking ?? null,
			});
			return {
				name: cfg.displayName,
				description: cfg.description,
				systemPrompt: cfg.systemPromptBody ?? "",
				// 跟随主模型：agent 未单独配置时用主会话当前模型
				model: targets.model,
				thinking: targets.thinking,
				// 原始设计：命名智能体按「智能体设置-工具」勾选集透传放行——勾选即放行；
				// 未勾选（空数组）= 不传 --tools 全放行。不自动并入 MCP 工具名：需要
				// MCP 工具可直接勾选，或不勾选走全放行（内置只读类型除外，见上）。
				tools: cfg.tools,
				skills: cfg.skills,
				skillsAllOff: cfg.skillsAllOff,
			};
		};

		// 会话级子代理遥测收集器：随 spawnFn 生命周期创建，_teardownSession 时 flush
		const subagentTelemetry = new SubagentTelemetry();
		// 在跑子代理的中止控制器登记表：spawn 闭包每次派发创建/移除，
		// abort()/_teardownSession 级联触发（stop 主会话时子代理一起停）
		const subagentAborts = new Set<AbortController>();
		// 子进程必须加载 provider-extension（providers.json → 自定义 provider + apiKey），
		// 否则「跟随主模型」传入的 --model 在子进程里查无此 provider，报 No API key
		const providerExtPath = join(GENERATED_DIR, "provider-extension.ts");

		// 子代理进度透传槽位：spawn 闭包在 _createSession 里构造一次（此时绑定 onProgress 闭包），
		// 但 bridgeCtx.handleTool 是每次工具调用时才执行。handleTool 接到的 onProgress 是「本次调用」的，
		// 无法直接传给已绑定的 spawn 闭包。解法：handleTool 调用前把 onProgress 写入本槽位，
		// spawn 闭包的 onProgress 从槽位取最新值；finally 清空避免泄漏到下次调用。
		// 多任务在同一 handleTool await 内并发多个子代理，它们共享同一 onProgress（同一次 delegate 调用的 toolCallId），
		// 槽位在整个 handleTool 调用期间稳定，天然不串。
		// 注意：槽位签名是 (event) => void（对齐 bridge-registry 的 onProgress），
		// emit 闭包自身已绑定 toolCallId（handleBridgeStream 里捕获），无需再传。
		let currentSubagentOnProgress:
			| ((event: SubagentProgressEvent) => void)
			| undefined;
		// 调用级断连信号槽位：与 currentSubagentOnProgress 同生命周期（handleTool 调用期间稳定），
		// spawn 闭包经 getCallSignal 取值叠加中止（bridge 流式断连 → 中止子代理）
		let currentCallSignal: AbortSignal | undefined;

		// 中止快照进度转发槽：delegate 工具实例在其后创建，届时回填
		//（spawnFn onProgress 触发时喂给工具，供中止占位快照聚合 toolStats）
		let toolProgressTap:
			| ((toolCallId: string, event: SubagentProgressEvent) => void)
			| undefined;

		// 子进程扩展集：provider-extension（自定义 provider/apiKey，缺失会 No API key）+
		// web-access（web_search/fetch_content，DeepSeek：纯出站 HTTP + 读本地 settings.json，
		// 不依赖宿主回调，子代理可安全使用）。
		// MCP 工具由 pi 内置扩展（builtin:mcp，默认加载）在子进程内自行注册，不随主
		// 会话继承，故无需再注入扩展入口。
		// 不带 wa-pi-bridge：子代理无 WA_PI_BRIDGE_URL（bridge 工具全依赖宿主回调）。
		const webAccessExtPath = join(GENERATED_DIR, "web-access.ts");
		const spawnFn = makeSpawnFn({
			resolveConfig: resolveSpawnConfig,
			extensionPaths: [
				...(existsSync(providerExtPath) ? [providerExtPath] : []),
				...(existsSync(webAccessExtPath) ? [webAccessExtPath] : []),
			],
			// 派发前自愈：extension 文件可能与 providers.json 不同步（空壳/过时/手动改坏），
			// 导致子进程报 "No API key found"。按需重生，保证子进程加载到含所需 provider 的 extension。
			ensureExtension: this.opts.providerStore
				? async (requiredSlug?: string) => {
						// mtime 兜底：providers.json 被手改（绕过 provider:save）时 extension 不会
						// 自动刷新，派发前比对 mtime，过期则重生成，保证子进程加载到含最新
						// contextWindow 的 extension。与 extensionCoversProvider 并列为重生成条件。
						const stale = await isProviderExtensionStale(
							PROVIDERS_FILE,
							providerExtPath,
						);
						// 无具体 slug（跟随主模型）、extension 不含该 slug、或 providers.json
						// 比 extension 更新——任一命中即重新生成
						if (
							stale ||
							!requiredSlug ||
							!extensionCoversProvider(providerExtPath, requiredSlug)
						) {
							await ensureProviderExtensionRegistered(this.opts.providerStore!);
						}
					}
				: undefined,
			resolveSkillPaths: async (skillNames) => {
				// 从全局启用的技能中按名称解析路径（项目级目录在前，同名项目级优先）
				const enabled = await resolveEnabledSkills(
					this.opts.skillManager,
					this.opts.extensionManager,
					projectSkillsDir,
				);
				return enabled
					.filter((s) => skillNames.includes(s.name))
					.map((s) => s.path);
			},
			cwd,
			abortRegistry: subagentAborts,
			getCallSignal: () => currentCallSignal,
			onSpawnComplete: (input) => subagentTelemetry.record(input),
			// spawn 闭包的 onProgress：从槽位取本次 handleTool 调用注入的 onProgress，
			// 再叠加会话级 onSubagentProgress（注入 sessionId 后广播到 SSE）。
			// 槽位为空时（非 bridge 流式调用路径，如直接调 spawnFn 的测试）仅走 onSubagentProgress。
			// 槽位签名是 (event)，toolCallId 由 handleBridgeStream 的 emit 闭包自带。
			onProgress: (toolCallId, event) => {
				currentSubagentOnProgress?.(event);
				this.opts.onSubagentProgress?.(sessionId, toolCallId, event);
				toolProgressTap?.(toolCallId, event);
			},
		});

		// 内置 subagent 的委派引导从 ~/.pi/agent/agents/*.md 的 frontmatter 提取（与命名智能体统一来源）
		const { getSubagentInfo } = await import("./subagent-info");
		const builtinSubagents = await getSubagentInfo([]);
		const builtinHints: Record<
			string,
			import("@wa-pi/shared").DelegationHints | undefined
		> = {};
		for (const s of builtinSubagents) {
			if (s.delegationHints) builtinHints[s.name] = s.delegationHints;
		}
		// 可用子智能体总览段：内置 + 命名统一列表（注入系统提示词 delegate-roster 段）
		const delegateRoster = buildDelegateRoster(
			askToTargets,
			builtinHints,
			agentsDir,
		);

		// 知识库绑定清单（规格 §6.6）：命名 agent 从 config 读；内置 subagent 主会话
		// （configStore 只覆盖命名智能体）回落 override——两条路径都要接。
		// 无绑定/库清单为空 → knowledgeBasesContext 不传（段不出现）、工具不可见（见 toolArgs）。
		let knowledgeKbIds: string[] | undefined;
		let knowledgeBasesContext: string | undefined;
		try {
			let boundKbIds = config?.knowledgeBaseIds;
			if (!boundKbIds?.length) {
				const { getSubagentOverride } = await import("./subagent-store");
				const { SUBAGENT_OVERRIDES_FILE } = await import("@wa-pi/shared");
				const override = await getSubagentOverride(
					SUBAGENT_OVERRIDES_FILE,
					agentName,
				);
				boundKbIds = override?.knowledgeBaseIds;
			}
			if (boundKbIds?.length) {
				// 按 id 过滤：悬挂引用（库已删但清理回调未及写回）自然跳过
				const kbs = this
					.getKnowledgeStore()
					.listKbs()
					.filter((kb) => boundKbIds!.includes(kb.id));
				if (kbs.length > 0) {
					knowledgeKbIds = boundKbIds;
					knowledgeBasesContext = buildKnowledgeBasesPrompt(kbs);
				}
			}
		} catch (err) {
			// 登记库打开失败（磁盘/权限/损坏）：降级跳过清单注入，不阻断会话创建
			//（knowledge_search 调用时另有 bridge 层兜底）
			console.warn(`[kernel] 知识库清单注入跳过（agent=${agentName}）:`, err);
		}

		// delegate 工具实例（execute 由 bridge ctx 调用；schema 在 wa-pi-bridge 扩展里）
		const delegateTool = makeDelegateTool({
			askTo: askToTargets,
			spawn: spawnFn,
			// 父会话 id：子代理转录落盘到 <WA_PI_DIR>/subagents/<本会话 id>/<agentId>.jsonl
			sessionId,
			// 与 spawnFn 同源的调用级信号：abort 瞬间写中止占位快照（pi 侧轮询中转）
			getCallSignal: () => currentCallSignal,
		});
		// 回填进度转发：spawnFn onProgress → 工具进度采集（中止占位快照的 toolStats 来源）
		toolProgressTap = (toolCallId, event) => {
			delegateTool.notifyProgress(toolCallId, event);
		};

		// @ 宿主委派执行器（任务 5）：闭包绑定本会话的 delegateTool/subagentAborts/进度槽位。
		// 在 _sendPromptNow 发 prompt 前调用：并发跑完委派批次，结果消息由调用方 push 进
		// handle.pendingHostDelegations（FIFO 队列），pi 侧扩展经 bridgeCtx.takeHostDelegation
		// 从队首逐批取走。
		// 返回 userAborted：「用户停止」事实，以本闭包的 controller.signal.aborted 为准——
		// 只有 abort()/teardown 级联会触发它；runner 的 crash/探活超时兑底同样把批次标为
		// interrupted，但不代表用户停止（失败不连坐，不能据此中止主回合）。
		const runHostDelegations = async (
			delegationId: string,
			delegations: DelegationSpec[],
			history: AgentMessage[],
		): Promise<{ message: HostDelegationCustomMessage; userAborted: boolean }> => {
			// 委派开始时刻：卡片行头「委派时间」用它（结果消息的 timestamp 是跑完回注时刻）
			const startedAt = Date.now();
			// 中止登记：与 delegate 派发同一张表——用户点停止时 abort()/_teardownSession 对全表 abort；
			// 下面的 currentCallSignal 让 delegateTool.execute 经 getCallSignal 拿到本信号，
			// 既有中止级联（中止占位快照 + 子代理优雅中止）原样生效。
			const controller = new AbortController();
			subagentAborts.add(controller);
			try {
				// 开始前每个任务先发一条 running 进度：卡片立即出现，不必等子进程首帧
				delegations.forEach((d, taskIndex) => {
					this.opts.onSubagentProgress?.(sessionId, delegationId, {
						agent: d.agent,
						status: "running",
						output: "",
						tools: [],
						elapsedMs: 0,
						taskIndex,
					});
				});
				// 每任务构造 execute 入参：attachRounds>0 时附父会话摘录（history 为空 → 摘录空串，
				// 不报错）；附件经 buildPromptContent（snippet 内联 / 图片读为 ImageContent / 文件路径引用）。
				// promptText 随子代理 prompt 发送，meta.task 仍为原文（delegate 内层保证）。
				const tasks = await Promise.all(
					delegations.map(async (d) => {
						const excerpt =
							d.attachRounds > 0
								? buildContextExcerpt(history, d.attachRounds)
								: "";
						const { text, images } = await buildPromptContent(
							excerpt ? `${excerpt}\n\n${d.task}` : d.task,
							d.attachments,
						);
						return {
							agent: d.agent,
							task: d.task,
							thinking: d.thinking ?? undefined,
							model: d.model,
							promptText: text,
							images,
						};
					}),
				);
				// 填充调用级信号：执行期间子代理经 getCallSignal 拿到中止信号。
				// 进度不设 currentSubagentOnProgress（保持 undefined）：spawnFn onProgress 三路分发里
				// 已有 this.opts.onSubagentProgress 直发（toolCallId=delegationId），若槽位再指向同一
				// 出口每条进度会从 SSE 发两次；toolProgressTap（中止快照采集）不在槽位上，不受影响。
				currentCallSignal = controller.signal;
				try {
					// 经 delegate 通道并发执行：单任务失败/异常由 execute 结构化返回（不连坐、不抛）；
					// 本函数自身异常向上抛（_sendPromptNow 的 catch 复位 busy 并 rethrow）
					const r = await delegateTool.execute(delegationId, { tasks });
					// 「用户停止」事实：在 execute 返回后、finally 清理前读取——只有 abort()/
					// teardown 级联触发本 controller；批次 interrupted 的其它来源（runner crash/
					// 探活超时兑底）不改变它，避免子代理崩溃被误判为用户停止
					const userAborted = controller.signal.aborted;
					// 组装结果消息（shared 定稿形状）：content 按 delegations 对齐各结果块
					return {
						message: {
							role: "custom",
							customType: HOST_DELEGATION_CUSTOM_TYPE,
							display: true,
							timestamp: Date.now(),
							content: buildHostDelegationResultText(
								delegations,
								r.content.map((c) => c.text),
							),
							details: {
								toolCallId: delegationId,
								delegations,
								subagents: r.details?.subagents ?? [],
								interrupted: r.details?.interrupted ?? false,
								startedAt,
							},
						},
						userAborted,
					};
				} finally {
					// 调用级信号清空，避免泄漏到下次工具调用（宿主路径未设进度槽位，不重复清）
					currentCallSignal = undefined;
				}
			} finally {
				// 无论成败都移除登记，防泄漏（abort() clear 前已触发的 abort 不受影响）
				subagentAborts.delete(controller);
			}
		};

		// bridge 会话上下文：ask/memory 走默认工厂，delegate 接宿主实现；
		// reviewEnabled=false 时记忆工具返回关闭提示（对齐迁移前「不注册记忆工具」的行为）
		const memoryEnabled = memConfig?.reviewEnabled !== false;
		// 记忆库打开失败（磁盘/权限/损坏）只降级记忆功能，不阻断会话创建
		const memoryCtx = tryOpenMemoryCtx(WA_PI_DIR, cwd);
		const am = this; // handleTool 是对象方法简写，this 指向 bridgeCtx；AgentManager 实例另存
		const defaultCtx = makeDefaultBridgeContext({
			sessionId,
			cwd,
			// 记忆工具走 SQLite DAO；库不可用时给占位上下文（memory_* 已在 handleTool 拦下）。
			// 语义开关与 reviewEnabled / memoryPolicyStyle 同源于本次 getConfig：未显式关闭
			// （undefined / true）→ 保持默认启用；false 时 memory_search 只走词法通道。
			memoryCtx: memoryCtx
				? {
						...memoryCtx,
						semanticEnabled: memConfig?.semanticEnabled !== false,
					}
				: unavailableMemoryCtx(),
			// 知识库检索：绑定清单来自 config（命名 agent）或 override（内置 subagent 主会话）
			// 合并后的 knowledgeKbIds（组装处已含登记库可用性降级）；未绑定（空/缺省）
			// 不注入，handleTool 对 knowledge_search 返回「未绑定」友好提示。
			// 复用上面已打开的共享登记库连接（getKnowledgeStore 缓存实例）：所有会话不再
			// 各自新建连接（会话结束的 fd 泄漏），删库回调也仍只注册一份。
			knowledgeCtx: knowledgeKbIds?.length
				? makeKnowledgeToolContext({
						waPiDir: WA_PI_DIR,
						kbIds: knowledgeKbIds,
						store: this.getKnowledgeStore(),
					})
				: undefined,
		});
		const bridgeCtx: BridgeSessionContext = {
			cwd,
			async handleTool(
				tool,
				toolCallId,
				params,
				signal,
				// 子代理进度回调（流式 bridge 经 handleBridgeStream 注入）：
				// delegate 执行期间由 spawn 闭包的 onProgress 触发，回写 NDJSON progress 帧。
				onProgress,
			): Promise<BridgeToolResult> {
				// delegate：把本次调用的 onProgress 写入会话级槽位，spawn 闭包从槽位取最新值；
				// finally 清空避免泄漏到下次工具调用（如 ask/memory 不需要进度）。
				// 多任务在此 await 内并发多个子代理，共享同一 onProgress + toolCallId，槽位稳定不串。
				if (tool === "delegate") {
					currentSubagentOnProgress = onProgress;
					currentCallSignal = signal;
					try {
						return await delegateTool.execute(
							toolCallId,
							params as {
								tasks: Array<{ agent: string; task: string; resume?: string }>;
							},
						);
					} finally {
						currentSubagentOnProgress = undefined;
						currentCallSignal = undefined;
					}
				}
				// background_run/status/cancel：后台任务工具面。处理器由 index.ts 在
				// BackgroundTaskManager 构造后绑定（后绑定，学 preview_open）；未绑定返回未就绪文本。
				if (
					tool === "background_run" ||
					tool === "background_status" ||
					tool === "background_cancel"
				) {
					const execute = am.opts.backgroundToolsHandler;
					if (!execute) {
						return {
							content: [
								{
									type: "text",
									text: "后台任务功能未就绪（kernel 未接线）",
								},
							],
							details: { error: "background unavailable" },
						};
					}
					try {
						return await execute(sessionId, projectId, cwd, tool, params);
					} catch (err) {
						const error = err instanceof Error ? err.message : String(err);
						return {
							content: [{ type: "text", text: `后台任务失败：${error}` }],
							details: { error },
						};
					}
				}
				// im_push_to：定时任务会话注入优先；主聊天走全局 executor（channelManager
				// 全局长连接，调用时实时按 contact 解析路由，无会话级注册状态）。工具始终注册。
				if (tool === "im_push_to") {
					const execute = imPush?.execute ?? am.opts.imPushExecutor;
					if (!execute) {
						return {
							content: [
								{
									type: "text",
									text: "IM 推送功能未就绪（kernel 未接线 channelManager）",
								},
							],
							details: { error: "im push unavailable" },
						};
					}
					const p = params as { contact: string; message: string };
					try {
						const text = await execute(p.contact, p.message);
						return { content: [{ type: "text", text }], details: {} };
					} catch (err) {
						const error = err instanceof Error ? err.message : String(err);
						return {
							content: [{ type: "text", text: `推送失败：${error}` }],
							details: { error },
						};
					}
				}
				// list_contacts：查询当前系统可用联系人（只读）。走全局 executor（channelManager
				// 全局长连接，调用时实时按 channelId 拉取联系人列表），工具始终注册。
				if (tool === "list_contacts") {
					const execute = am.opts.listContactsExecutor;
					if (!execute) {
						return {
							content: [
								{
									type: "text",
									text: "通讯录未就绪（kernel 未接线 channelManager）",
								},
							],
							details: { error: "contacts unavailable" },
						};
					}
					const p = params as { channelId?: string };
					try {
						const text = await execute(p.channelId);
						return { content: [{ type: "text", text }], details: {} };
					} catch (err) {
						const error = err instanceof Error ? err.message : String(err);
						return {
							content: [{ type: "text", text: `获取联系人失败：${error}` }],
							details: { error },
						};
					}
				}
				// preview_open：把网址/项目内 html 送到用户的内置预览面板（内核只广播事件，
				// 展示形态由前端按 sessionId 决定）。执行器由 index.ts 后绑定（依赖 server.broadcast）。
				if (tool === "preview_open") {
					const execute = am.opts.previewOpenExecutor;
					if (!execute) {
						return {
							content: [
								{
									type: "text",
									text: "预览功能未就绪（kernel 未接线 preview 工具）",
								},
							],
							details: { error: "preview unavailable" },
						};
					}
					const p = params as { url?: string; path?: string };
					try {
						return await execute(sessionId, p);
					} catch (err) {
						const error = err instanceof Error ? err.message : String(err);
						return {
							content: [{ type: "text", text: `打开预览失败：${error}` }],
							details: { error },
						};
					}
				}
				if (!memoryEnabled && tool.startsWith("memory_")) {
					return {
						content: [
							{ type: "text", text: "记忆功能已关闭（reviewEnabled=false）" },
						],
						details: { error: "memory_disabled" },
					};
				}
				// 记忆库不可用（打开失败）：明确报错降级，不让占位 DAO 承接写入
				if (!memoryCtx && tool.startsWith("memory_")) {
					return {
						content: [{ type: "text", text: "记忆库不可用，记忆功能已降级" }],
						details: { error: "memory_unavailable" },
					};
				}
				return defaultCtx.handleTool(tool, toolCallId, params, signal);
			},
			// @ 宿主委派结果取走（任务 5，任务 6 的 pi 扩展在 before_agent_start 调用；
			// 最终审查 P-K1：pending 改 FIFO 队列，扩展每轮循环逐批取尽）：
			// 缺省 id 从队首取走一条；传 id 则必须与队首 details.toolCallId 相等才取走，
			// 不匹配返回 null 且不动队列（防止误取非目标批次）。一次性消费。
			takeHostDelegation: (id?: string) => {
				const m = handle.pendingHostDelegations[0];
				if (!m) return null;
				if (id !== undefined && m.details.toolCallId !== id) return null;
				handle.pendingHostDelegations.shift();
				return m;
			},
		};

		// 组合系统提示词并写入临时文件（pi 的 --system-prompt 支持文件路径，规避命令行长度限制）。
		// 角色提示词（agent.md 正文 systemPromptBody）非空时替代默认 base 提示词。
		// 注意：prompts.json 的 base.content（用户全局覆盖）优先级最高——
		// renderSegment 里 segment.content 非空时直接使用，不看 defaultBasePrompt。
		const defaultBasePrompt = config?.systemPromptBody
			? config.systemPromptBody
			: WA_PI_DEFAULT_BASE_PROMPT;
		const composedPrompt = composePrompt(promptSegments, {
			defaultBasePrompt,
			delegateRoster,
			builtinSkillsDir: BUILTIN_SKILLS_DIR,
			// 项目级技能目录（<project.cwd>/.pi/skills）：无 cwd 时为 undefined → 该行不出现
			projectSkillsDir,
			// 记忆策略引导：「策略注入」开关与 memoryPolicyStyle（快照注入）解耦，
			// 默认注入完整版；关闭「记忆注入」不影响这里的查/写记忆引导。
			memoryPolicy: resolveMemoryPolicyPrompt(memConfig),
			// 记忆快照不再注入 composePrompt，改为 --append-system-prompt 挂载到末尾，
			// 使核心提示词完全静态化，最大化 LLM prompt caching 前缀命中率。
			memorySnapshot: "",
			// IM 渠道附加提示词（仅渠道会话传入，非渠道会话为空 → im-channel 段不出现）。
			// 渠道提示词变更后由调用方 markAllDirty() 触发下次 ensureStarted 重建生效。
			imChannelContext: imChannelContext ?? "",
			// IM 推送引导：定时任务会话用具体目标版；其余会话注入通用常驻版——
			// 工具始终注册后任何会话都可能出现 @im-push-to 标记，引导需常驻说明语义
			// （参照 delegate-mechanism 常驻段模式；联系人在消息标记中自描述）。
			imPushContext: imPush?.targets?.length
				? buildImPushSystemPrompt(imPush.targets)
				: GENERIC_IM_PUSH_PROMPT,
			// @use-mcp 连接器点名语义（常驻段）：所有会话固定注入同一份常量文案——
			// 前端「连接器」命令插入的标记随消息自描述，无需按会话定制（仿 GENERIC_IM_PUSH_PROMPT 模式）
			useMcpContext: DEFAULT_USE_MCP_PROMPT,
			// 定时任务管理引导（含路径/CLI 指引）：由构造函数产出经 ctx 注入，不在渲染层写死
			scheduledTasksContext: buildScheduledTasksSystemPrompt(),
			// 自身进程保护：按实际启动的 bridge 端口生成（不写死 9778/9776）。
			// bridgeBaseUrl 惰性取值——WS 端口在 AgentManager 构造后才确定，故此处实时调用。
			selfProtectionContext: buildSelfProtectionPrompt(
				this.opts.bridgeBaseUrl?.(),
			),
			// 绑定知识库清单（buildKnowledgeBasesPrompt 产出）：无绑定/清单为空为 undefined
			// → knowledge-bases 段不出现（规格 §6.6，仿 skill 清单）
			knowledgeBasesContext,
		});
		const tmpDir = join(WA_PI_DIR, "tmp", "sysprompts");
		await mkdir(tmpDir, { recursive: true });
		const promptFile = join(tmpDir, `${sessionId}.md`);
		await writeFile(promptFile, composedPrompt, "utf8");

		// 记忆快照：写入独立文件，经 --append-system-prompt 追加到提示词末尾。
		// pi 在 customPrompt 之后拼接 appendSystemPrompt → 不影响前缀缓存。
		let memorySnapshotFile: string | undefined;
		if (memorySnapshot) {
			memorySnapshotFile = join(tmpDir, `${sessionId}-memory.md`);
			await writeFile(memorySnapshotFile, memorySnapshot, "utf8");
		}

		// 工具放行策略：
		// - 默认（agent 未显式配置 tools）：排除式——不传 --tools，仅 -xt subagent；
		//   内置 7 工具 + 扩展工具 + 内置 MCP 工具全部可用（扩展工具/ MCP 工具靠 pi 进程
		//   加载扩展后运行时注册，wa-pi 不感知其全部工具名但默认全部放行）。
		// - 显式配置 tools：白名单——config.tools ∪ mcp-admin 枚举的 MCP 工具名
		//   （mcp__<server>__<tool>，规格 F4）。
		// 动态扩展走 pi 官方 packages 机制（settings.json packages + ~/.pi/agent/npm/），
		// 不再经 -e；-e 只传内置（PKG_EXTENSIONS）+ provider-extension + wa-pi-bridge + wa-pi-tui-host。
		const extensionPaths = buildAdditionalExtensionPaths();

		const restricted = !!config?.tools?.length;
		// 知识库工具可见性（规格 §6.6：「不是禁用，是不可见」）：知识库工具只随「实际绑定」出现。
		// - restricted（白名单模式）且绑定非空：白名单并入 knowledge_search（照 im_push_to 先例——
		//   绑定了库却静默无工具属于静默失败）；绑定空则剔除——含 agent 配置里显式写了
		//   knowledge_search 的情况（白名单会把不可用工具重新放出来），并入项与显式项统一去重
		// - 非 restricted（默认全放行）：绑定非空不动作（全放行已含）；绑定空则追加 exclude，
		//   屏蔽未绑定智能体的 knowledge_search 可见性
		const hasKbBinding = (knowledgeKbIds?.length ?? 0) > 0;
		const toolArgs: { tools?: string[]; excludeTools?: string[] } = restricted
			? {
					tools: Array.from(
						new Set([
							// 受限 agent 白名单无条件并入 im_push_to：工具始终注册（bridge 扩展），
							// 不并入会被白名单挡掉（主聊天 @im-push-to 标记会话同样需要推送能力）
							"im_push_to",
							...(hasKbBinding ? KNOWLEDGE_TOOLS : []),
							...resolveAgentTools(
								config!.tools!,
								// 只按勾选的 MCP 工具精确名放行（不再整台服务器通配）——
								// 设置里关掉的工具必须真的不可用；非 direct 服务器的入口工具按需并入。
								// 一个 MCP 工具都没勾时也要放一个匹配不到任何工具的 mcp__ 条目：
								// pi 仅以「--tools 含 mcp__ 前缀条目」作为 MCP 硬过滤开关（1.5.0
								// agent-session 的 _allowlistFiltersMcp），不硬过滤时未点名的
								// codemode/deferred 工具仍会注册，codemode 工具能直接调到它们。
								[
									...await this.getMcpEntryTools(config!.tools!, cwd),
									...(config!.tools!.some((t) => t.startsWith("mcp__"))
										? []
										: [MCP_HARD_FILTER_ENTRY]),
								],
							).filter((t) => hasKbBinding || !KNOWLEDGE_TOOLS.includes(t)),
						]),
					),
				}
			: {
					excludeTools: [
						...ALWAYS_EXCLUDED_TOOLS,
						...(hasKbBinding ? [] : KNOWLEDGE_TOOLS),
					],
				};
		// Codemode 两档（系统设置 > 通用）：compat 注入 codemode 工具；off 时若存在
		// codemode/deferred 曝光的 MCP 服务器则注入 tool_search 兜底（这些 MCP 工具唯一
		// 的发现通道，缺了就不可达）。白名单路径追加普通名（pi 禁止 +name 与普通名混用）。
		const codemodeLevel = await (this.opts.codemodeLevelLoader ??
			loadCodemodeLevel)();
		const hasDeferredMcp =
			codemodeLevel === "off" && !restricted
				? await this.hasDeferredCodemodeMcp(cwd)
				: false;
		applyCodemodeToolSelection(toolArgs, codemodeLevel, {
			restricted,
			hasDeferredMcp,
		});
		// 调用方强制排除（定时任务等无人值守会话排除 ask 类交互工具——无应答会挂起任务）：
		// 黑名单并入；白名单模式下从白名单剔除（im_push_to 不可被剔除）
		// 按会话来源持久排除：IM 会话与定时任务会话不允许后台任务工具（IM 模式不开放；定时任务的
		// 执行记录语义不覆盖后台任务，回写会在无人监控的会话里再起一轮）。按 source 判定而不只靠
		// 启动参数——桌面端预热/重建进程时也保持排除。
		const sourceExclude =
			sessionEntity.source === "im" || sessionEntity.source === "scheduler"
				? [...BACKGROUND_TOOL_NAMES]
				: [];
		const forcedExclude = [...(excludeTools ?? []), ...sourceExclude];
		if (forcedExclude.length > 0) {
			if (toolArgs.tools) {
				toolArgs.tools = toolArgs.tools.filter((t) => !forcedExclude.includes(t));
			}
			toolArgs.excludeTools = [
				...new Set([...(toolArgs.excludeTools ?? []), ...forcedExclude]),
			];
		}

		// 注册 bridge 上下文（pi 进程内 wa-pi-bridge 扩展回调用）
		registerBridgeSession(sessionId, bridgeCtx);

		// thinking level 映射（default→medium，disabled→off，max→xhigh，其余透传）
		const thinking = mapThinkingLevel(config?.thinking ?? "medium");

		// spawn pi rpc 子进程
		const createClient: CreateClientFn =
			this.opts.createClientFn ?? ((o) => new RpcClient(o));
		const handle: SessionHandle = {
			// SAFETY: client 为占位，随后的 _initClient/handle 流程立即赋值真实 RpcClient；
			// 会话生命周期内使用时必已初始化（busy 门控保证）。
			client: null as unknown as RpcClient,
			cwd,
			meta: { projectId, agentName },
			busy: false,
			promptPreparing: 0,
			sendGeneration: 0,
			inflightPending: new Set(),
			thinkingSince: null,
			turnUserAt: null,
			turnEndedAt: null,
			userAborted: false,
			messages: [],
			followUpList: [],
			steerList: [],
			promptFile,
			memorySnapshotFile: memorySnapshotFile ?? null,
			piSessionFile: sessionEntity.piSessionFile,
			crashed: false,
			disposed: false,
			autoResumeCount: 0,
			subagentTelemetry,
			subagentAborts,
			currentModel: null,
			currentThinking: null,
			currentDelegateModel: null,
			currentDelegateThinking: null,
			modelContextWindow: null,
			modelMaxTokens: null,
			lastCompactionAt: null,
			messagesStale: false,
			netDegraded: false,
			queuePaused: false,
			// @ 委派名单谓词：与 delegate 工具同一份 askToTargets，口径一致
			canInvokeAgent: makeCanInvoke(askToTargets),
			lastActiveAt: Date.now(),
			// @ 宿主委派：结果消息队列（FIFO，pi 扩展经 bridgeCtx.takeHostDelegation 从队首逐批取走）
			pendingHostDelegations: [],
			runHostDelegations,
		};
		const client = createClient({
			cliPath: resolvePiCliPath(),
			runtime: resolvePiRuntime(),
			args: buildPiArgs({
				sessionFile: sessionEntity.piSessionFile,
				// 自定义会话目录（全局设置）：非空时新建会话落该目录并向 pi 传 --session-dir；空不传。
				// 落盘目录在 project-store 创建时已推导，这里只负责告知 pi 派生（/new、/fork、/clone）落点。
				sessionDir: await (this.opts.sessionDir ?? defaultSessionDirLoader)(),
				systemPromptFile: promptFile,
				appendSystemPrompt: memorySnapshotFile,
				extensionPaths: extensionPaths,
				skillPaths: additionalSkillPaths,
				noSkills: true,
				offline: true,
				thinking,
				name: `${agentName}-${sessionId.slice(0, 8)}`,
				...toolArgs,
			}),
			cwd,
			env: {
				PI_CODING_AGENT_DIR: WA_PI_DIR,
				WA_PI_BRIDGE_URL: this.opts.bridgeBaseUrl?.() ?? "",
				WA_PI_BRIDGE_TOKEN: getBridgeToken(),
				WA_PI_SESSION_ID: sessionId,
				// agent-browser 会话名：每个 wa-pi 会话一套独立 daemon/浏览器（pi 展开模板后传给 MCP 子进程）
				WA_PI_BROWSER_SESSION: browserSessionName(sessionId),
				// 定时任务归属当前会话项目：agent 调 CLI 建任务时自动用本项目（隔离）
				WA_PI_SCHEDULER_PROJECT_ID: projectId,
				// 定时任务继承当前会话角色：agent 调 CLI 建任务未传 --agent 时自动用当前角色
				WA_PI_SCHEDULER_AGENT_ID: agentName,
				// 定时任务会话：联系人列表注入 env，bridge 扩展读到才注册 im_push_to
				...(imPush?.targets?.length
					? {
							WA_PI_IM_PUSH_TARGETS: imPush.targets.join(","),
						}
					: {}),
			},
			onEvent: (e) => this._onSessionEvent(sessionId, e),
			onUiRequest: (req) =>
				this._onExtUiRequest(sessionId, projectId, agentName, req),
			onExit: (code, signal) =>
				this._onProcessExit(sessionId, code, signal, handle),
		});
		handle.client = client;

		// 提前注册 handle 到 map，让 abort / queue 操作在 start 期间即可用
		this.sessions.set(sessionId, handle);
		// 等登记的 agent:prompt 此刻可以发消息了（不必等进程就绪）
		this._settleRegisterWaiters(sessionId, null, handle);

		try {
			await client.start();
		} catch (err) {
			this._teardownSession(sessionId);
			throw err;
		}

		// MCP 工具在会话启动后才异步注册（F10）：启动后延迟刷新一次工具清单，
		// 避免把启动瞬间的空枚举结果固化进 McpAdmin 缓存（见 _scheduleMcpToolRefresh）
		this._scheduleMcpToolRefresh();

		// _createSession 期间收到的 abort 请求：client 已注册，立即执行
		if (this.pendingAborts.has(sessionId)) {
			this.pendingAborts.delete(sessionId);
			const pendingHandle = this.sessions.get(sessionId);
			if (pendingHandle) pendingHandle.userAborted = true;
			try {
				await client.abort();
			} catch {
				/* abort 失败不阻塞创建 */
			}
			// 结算清位（同 abort()）：创建期停止时 pi 空闲、不会有 agent_end 消费标记，
			// 不清则首条真实完成会被误标 synthetic 静音。
			if (pendingHandle && this.sessions.get(sessionId) === pendingHandle)
				pendingHandle.userAborted = false;
		}

		// 历史消息快照（ws-server 的 session:messages 依赖该同步读取）。
		// 重启兜底：对「无 result 的 ask 调用」在快照里注入 cancelled，避免前端展示悬挂提问。
		try {
			const messages = await client.getMessages();
			handle.messages = reconcileDanglingAsks(trimBurstToolCalls(messages)) as any[];
		} catch (err) {
			// dispose 打断 getMessages 是预期路径（reapIdleSessions/session:delete 与冷启动并发），
			// 静默不打印；非 dispose 的拉取失败（进程崩溃等）仍打 error 便于排障。
			if (!this.disposed.has(sessionId)) {
				console.error(`[kernel] session ${sessionId} 拉取历史消息失败:`, err);
			}
			handle.messages = [];
		}

		// 如果创建过程中被 dispose，清理已提前注册的 handle
		if (this.disposed.has(sessionId)) {
			this.disposed.delete(sessionId);
			this._teardownSession(sessionId);
			const err = new Error(`会话已清理: ${sessionId}`);
			(err as Error & { code?: string }).code = "SESSION_DISPOSED";
			throw err;
		}

		// 进程 ready：drain 该会话的 pending WAL（回收/崩溃交接窗口内落盘的消息重投）。
		// 灌入内存排队队列（带 pendingId），立即投第一条（此刻必不 busy），后续条目由
		// agent_settled drain 按序投递；投递成功由 _sendPromptNow 内 ack 删除 WAL 条目。
		try {
			// 只接管无主条目：已在本进程 steerList/followUpList 里、或正在经其他路径投递中的条目各有其主，
			// 重投会造成倒序/重复（2026-12-16 现场日志里的「pending 重投失败」即此）
			const pendings = (await listPending(sessionId)).filter(
				(p) =>
					!handle.inflightPending.has(p.id) &&
					!handle.steerList.some((e) => e.pendingId === p.id) &&
					!handle.followUpList.some((e) => e.pendingId === p.id),
			);
			if (pendings.length > 0) {
				handle.followUpList.push(
					...pendings.map((p) => ({
						text: p.text,
						images: p.images,
						pendingId: p.id,
						// @ 委派批次随条目读回（旧条目/普通消息无此字段，为 undefined 不影响）
						delegationId: p.delegationId,
						delegations: p.delegations,
					})),
				);
				console.log(
					`[kernel] session ${sessionId} 进程 ready，重投 ${pendings.length} 条 pending 消息`,
				);
				const first = handle.followUpList.shift()!;
				void this._sendPromptNow(
					sessionId,
					handle,
					first.text,
					first.images,
					first.pendingId,
					// @ 委派批次随重投透传：delegations 在场时 delegationId 必非空（validateDelegationRequest 保证）
					first.delegations
						? {
								delegationId: first.delegationId!,
								delegations: first.delegations,
							}
						: undefined,
				).catch((err) => {
					console.error(`[kernel] session ${sessionId} pending 重投失败:`, err);
					// 投递失败不丢：放回队头等下一次 agent_settled 重试，WAL 条目保留
					handle.followUpList.unshift(first);
					if (first.pendingId)
						void markPendingFailed(sessionId, first.pendingId).catch(() => {});
				});
			}
		} catch (err) {
			// WAL 读取失败不阻塞会话创建（下次重建再试）
			console.error(`[kernel] session ${sessionId} pending 重投读取失败:`, err);
		}

		console.log(
			`[agent-manager] pi 进程就绪 session=${sessionId} cwd=${cwd} 耗时=${Date.now() - createStartedAt}ms`,
		);
		return handle;
	}

	// ---- 事件与队列 ----

	/** pi 事件入口：维护 busy/队列，再转发给上层 */
	private _onSessionEvent(sessionId: string, event: RpcEvent): void {
		const handle = this.sessions.get(sessionId);
		if (!handle) return;

		switch (event.type) {
			case "agent_start":
				handle.busy = true;
				handle.thinkingSince = Date.now();
				// 中止标记（userAborted）不在 agent_start 清位：用户在回合尚在启动时点停止，
				// pi 仍会广播被中止轮自己的 agent_start 再立即中止（pi _handleAgentEvent 对
				// _agentRunAbortRequested 的处理）——在这里清标记会把随后的 agent_end 漏标
				// synthetic，前端误当真实完成播提示音/蹦青蛙。清位职责由 abort() 在 RPC 结算处
				// 承担（覆盖空闲停止时 pi 无 agent_end 的场景，标记不泄漏到下一轮）。
				// 续跑窗口：无新 user 的下一段（goal 自动续跑）在一次结算后紧接着开始 → 起点接上，
				// 整轮耗时继续覆盖任务全程；间隔超过窗口才丢弃起点（不把中间空闲算进时长）。
				if (
					handle.turnUserAt != null &&
					handle.turnEndedAt != null &&
					Date.now() - handle.turnEndedAt >=
						(this.opts.turnResumeWindowMs ?? TURN_RESUME_WINDOW_MS)
				) {
					handle.turnUserAt = null;
				}
				// 新一轮开始说明网络可能已恢复：清除 transient degraded 标记，
				// 避免上一轮 transient 错误后 netDegraded 永久卡死 drain（原来只能靠用户重发清除）。
				if (handle.netDegraded) handle.netDegraded = false;
				break;
			case "message_end":
				if (event.message) {
					handle.messages.push(event.message);
				}
				// 本轮 user 落盘时刻（≈ jsonl 行级落盘）：整轮耗时的起点。
				// 不能用 message.timestamp——Pi 单块轮 assistant 消息对象在 prompt 时预创建，
				// message.timestamp ≈ user 时刻，算出的时长≈0；真实耗时看落盘时刻。
				if ((event.message as any)?.role === "user") {
					handle.turnUserAt = Date.now();
					handle.turnEndedAt = null;
				}
				// agent 回复完成视为活跃（与磁盘 touchSession 同步），刷新空闲回收计时
				handle.lastActiveAt = Date.now();
				break;
			case "agent_end": {
				// 用户主动停止（abort）后 pi 仍会广播真实 agent_end（willRetry:false）：
				// 标记成 synthetic，前端只复位思考态、不播完成音效/不蹦青蛙（主动停止不是任务完成）
				if (handle.userAborted) {
					handle.userAborted = false;
					(event as any).synthetic = true;
				}
				// 整轮耗时：user 落盘（kernel 收到 user message_end）→ agent_end 到达
				// （≈ 最后 assistant 落盘后）。与 session-history 历史注入（行级落盘时刻）同语义。
				// 仅成功轮附加；失败回合/无 user 不附加。
				const msgs = handle.messages;
				const lastAssistant = [...msgs]
					.reverse()
					.find((m: any) => m?.role === "assistant");
				if (
					handle.turnUserAt != null &&
					lastAssistant &&
					lastAssistant.stopReason !== "error"
				) {
					(event as any).elapsedMs = Date.now() - handle.turnUserAt;
				}
				// 结算后只记时刻，不重置起点：goal 的自动续跑段（无新 user）要接着累加，
				// 下一次 agent_start 靠 turnEndedAt 判断是否还在续跑窗口内。
				handle.turnEndedAt = Date.now();
				break;
			}
			case "agent_settled":
				handle.busy = false;
				handle.thinkingSince = null;
				// 一轮对话结束：清空该会话残留的 ask 条目（含断开保留的 disconnected，防泄漏）
				askRegistry.clearSession(sessionId);
				// 队列暂停（用户刚点了停止）：不 drain。排队消息保留，等用户下一次操作
				// （立即/引导/发消息）恢复——否则下一条排队消息会立刻把「停止」顶起来。
				if (handle.queuePaused) break;
				// transient 网络错误期间跳过 drain：此时网络仍不可用，
				// 自动发送排队/引导消息会再失败。队列保留，等用户重发恢复。
				if (handle.netDegraded) {
					break;
				}
				// 优先 drain 引导消息（如果 pi 已投递则 queue_update 会清掉 steerList）
				if (handle.steerList.length > 0) {
					const entry = handle.steerList.shift()!;
					this._emitLocalQueueUpdate(sessionId, handle);
					void this._sendPromptNow(
						sessionId,
						handle,
						entry.text,
						entry.images,
						entry.pendingId,
					).catch((err) => {
						console.error(`[kernel] session ${sessionId} steer drain 失败:`, err);
						// 投递失败不丢消息：条目放回队头等下一次 agent_settled 重试，
						// pending WAL 同步保留并记失败次数
						handle.steerList.unshift(entry);
						if (entry.pendingId)
							void markPendingFailed(sessionId, entry.pendingId).catch(() => {});
					});
				} else if (handle.followUpList.length > 0) {
					// 无引导消息时才 drain 排队消息
					const entry = handle.followUpList.shift()!;
					this._emitLocalQueueUpdate(sessionId, handle);
					void this._sendPromptNow(
						sessionId,
						handle,
						entry.text,
						entry.images,
						entry.pendingId,
						// @ 委派批次随排队条目读回透传（steer 条目无此字段，不传）
						entry.delegations
							? {
									delegationId: entry.delegationId!,
									delegations: entry.delegations,
								}
							: undefined,
					).catch((err) => {
						console.error(`[kernel] session ${sessionId} followUp drain 失败:`, err);
						// 投递失败不丢消息：条目放回队头等下一次 agent_settled 重试，
						// pending WAL 同步保留并记失败次数
						handle.followUpList.unshift(entry);
						if (entry.pendingId)
							void markPendingFailed(sessionId, entry.pendingId).catch(() => {});
					});
				} else if (this.skillDirty.has(sessionId) || this.dirty.has(sessionId)) {
					// 真正 idle（无排队/引导消息）且有 dirty：补重载。对话中装卸插件被 busy 挡住
					// （保留 dirty），对话结束（agent_settled）且队列空时补热重载/重建。
					void this._reloadIfDirty(sessionId, handle).catch((err) => {
						console.error(`[kernel] session ${sessionId} idle 后补重载失败:`, err);
					});
				}
				break;
			// pi 投递引导消息后 queue_update 的 steering 为空 → 同步清 steerList 防重复
			case "queue_update":
				if ((event as any).steering && (event as any).steering.length === 0) {
					handle.steerList = [];
				}
				break;
			// 压缩完成（手动 / 自动 / pi 自身阈值三路径都会 emit）：
			// 1) 记录压缩时刻——估算时跳过「压缩前的 assistant usage 锚点」（反映的是压缩前上下文）
			// 2) 标记消息快照过期——压缩后 pi 上下文已变为 summary + 保留消息，快照必须与之一致，
			//    否则 estimateContextTokens 无锚点时会把压缩前历史重复计入 → 反复触发压缩
			case "compaction_end": {
				const ce = event as any;
				if (!ce?.errorMessage && !ce?.aborted) {
					handle.lastCompactionAt = Date.now();
					handle.messagesStale = true;
				}
				break;
			}
		}

		// pi 的 queue_update.followUp 始终为空（pi 不管排队），
		// 转发前用 WaPi 本地队列状态替换（不拼接！pi steering 和 steerList 是同一份）
		if (event.type === "queue_update") {
			event = {
				...event,
				steering: handle.steerList.map((e) => e.text),
				followUp: handle.followUpList.map((e) => e.text),
			};
		}

		this.opts.onEvent(
			sessionId,
			handle.meta.projectId,
			handle.meta.agentName,
			event,
		);
	}

	/** 进程退出：非主动 dispose 的退出视为崩溃，合成错误事件通知前端，标记待重建 */
	private _onProcessExit(
		sessionId: string,
		code: number | null,
		signal: string | null,
		handle: SessionHandle,
	): void {
		if (handle.disposed) return;
		// 孤儿会话回滚：piSessionFile 不存在说明从未 prompt（如 getCommands 兜底创建后
		// 用户离开）。仅清理预热占位记录（deleteSessionIfPlaceholder），避免误伤
		// 「用户创建后还没来得及发消息」的正常会话（曾致新会话被误删进回收站）；
		// 正常会话崩溃不删（有消息文件）。
		if (handle.piSessionFile && !existsSync(handle.piSessionFile)) {
			void this.opts.projectStore
				.deleteSessionIfPlaceholder(sessionId)
				.then((removed) => {
					if (removed)
						console.error(
							`[kernel] 孤儿会话回滚：${sessionId} 从未写入消息文件，已清理占位记录`,
						);
					if (removed) this.opts.onSessionRollback?.(sessionId);
				})
				.catch((e) => console.error(`[kernel] 孤儿回滚删除失败 ${sessionId}:`, e));
			return;
		}
		handle.crashed = true;
		handle.busy = false;
		handle.thinkingSince = null;
		// 进程已死：挂起的扩展对话永远等不到应答，以 cancelled 解决防 registry 泄漏
		extUiRegistry.cancelAllForSession(sessionId);
		console.error(
			`[kernel] session ${sessionId} pi 进程意外退出 (code=${code} signal=${signal ?? "none"})`,
		);
		// 崩溃现场落盘：子进程 stderr 尾部（Bun/Node 原生崩溃的 panic 原文在这）
		// 是定位 code=133/139 类信号崩溃的唯一线索，内存尾巴随对象丢弃即失。
		// 异步追加到 <WA_PI_DIR>/logs/agent-crash.log；getStderrTail 用可选链兼容
		// 测试假 client（退出处理链路上任何异常都不允许影响错误事件与重建流程）。
		try {
			logAgentCrash(join(process.env.WA_PI_DIR ?? "", "logs", "agent-crash.log"), {
				sessionId,
				agentName: handle.meta.agentName,
				code,
				signal,
				pid: handle.client.pid ?? null,
				stderrLines: handle.client.getStderrTail?.() ?? [],
			});
		} catch (e) {
			void e;
		}
		// 合成 message_end 错误事件：复用 extractSdkErrorMessage → 前端 ⚠️ 渲染管线
		this.opts.onEvent(sessionId, handle.meta.projectId, handle.meta.agentName, {
			type: "message_end",
			message: {
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: `agent 进程意外退出 (code=${code})，请重新发送消息`,
				timestamp: Date.now(),
			},
		});
		// 崩溃同步进诊断列表（系统设置 > 诊断）：进程已死，pi 侧 extension_error 发不出
		// 来，kernel 合成一条复用前端既有管线（toast + 诊断留痕，前端零改造）。pi 0.87
		// 起崩溃诊断会在 stderr 点名可疑扩展——stderr 尾部（panic 原文/扩展提示）作为
		// error 正文，截断尾部 800 字符防刷屏；空 stderr 走落盘提示分支。
		const stderrLines: string[] = handle.client.getStderrTail?.() ?? [];
		const stderrText = stderrLines.join("\n").trim().slice(-800);
		this.opts.onEvent(sessionId, handle.meta.projectId, handle.meta.agentName, {
			type: "extension_error",
			extensionPath: "agent-crash",
			event: `crash(code=${code}${signal ? ` signal=${signal}` : ""})`,
			error: stderrText
				? `${handle.meta.agentName} 进程崩溃，stderr 尾部：\n${stderrText}`
				: `${handle.meta.agentName} 进程崩溃，现场已落盘 logs/agent-crash.log`,
		});
	}

	/** pi 扩展 dialog 请求（select/confirm/input/editor）：注册 pending + 广播给前端，阻塞等应答 */
	private _onExtUiRequest(
		sessionId: string,
		projectId: string,
		agentName: AgentName,
		req: RpcUiRequest,
	): Promise<UiResponseFields> {
		const promise = extUiRegistry.register(sessionId, req);
		this.opts.onEvent(sessionId, projectId, agentName, {
			type: "extension_dialog",
			requestId: req.id,
			method: req.method,
			title: typeof req.title === "string" ? stripAnsi(req.title) : undefined,
			message:
				typeof req.message === "string" ? stripAnsi(req.message) : undefined,
			options: Array.isArray(req.options)
				? req.options.map((o) => stripAnsi(String(o)))
				: undefined,
			placeholder: req.placeholder,
			prefill: req.prefill,
			timeout: req.timeout,
		});
		return promise;
	}

	/** _sendPromptNow 外壳：登记在途账本条目——启动补发（_createSession 末尾 drain）据此跳过
	 *  正在经其他路径投递的条目，否则会把在途的引导/首条当无主消息重投（倒序 + 重复）。 */
	private async _sendPromptNow(
		sessionId: string,
		handle: SessionHandle,
		text: string,
		images?: ImageContent[],
		pendingId?: string,
		host?: { delegationId: string; delegations: DelegationSpec[] },
		streamingBehavior?: "steer" | "followUp",
	): Promise<void> {
		if (pendingId) handle.inflightPending.add(pendingId);
		try {
			await this._sendPromptNowInner(
				sessionId,
				handle,
				text,
				images,
				pendingId,
				host,
				streamingBehavior,
			);
		} finally {
			if (pendingId) handle.inflightPending.delete(pendingId);
		}
	}

	/** 立即发送 prompt（busy 置位 + 失败回退）；pendingId 传入时投递成功后 ack 删除 WAL 条目 */
	private async _sendPromptNowInner(
		sessionId: string,
		handle: SessionHandle,
		text: string,
		images?: ImageContent[],
		pendingId?: string,
		/** @ 智能体直达委派批次（任务 4 只透传登记，不做任何执行；任务 5 接入）：
		 *  随本轮 prompt 到位后由 delegate 通道执行。无委派时为 undefined。 */
		host?: { delegationId: string; delegations: DelegationSpec[] },
		/** 排队语义：pi 忙时按该模式排队（不传则 pi 直接拒 "already processing"）。
		 *  引导类投递传 "steer"：即使内核 busy 判定与 pi 实际状态错位，消息也能排队落实。 */
		streamingBehavior?: "steer" | "followUp",
	): Promise<void> {
		// pi RPC 模式不解析内置斜杠命令（仅交互模式解析，见 pi.dev/docs/latest/rpc：
		// builtin TUI 命令不会通过 prompt 执行），文本若按普通 prompt 发出会被当作
		// user 消息发给 LLM，压缩从不发生。kernel 拦截的内置命令（清单与匹配规则
		// 统一在 shared matchKernelCommand）显式转对应 RPC 调用。
		// 覆盖 busy 排队 drain / steer 空闲直发等所有经过 _sendPromptNow 的路径。
		if (matchKernelCommand(text) === "compact") {
			await this._runCompactCommand(sessionId, handle, text);
			// 命令已消费（压缩 RPC 已执行，无论成败 pi 都已处理该指令）：ack WAL。
			// 漏掉会残留条目——进程重建时 _createSession 末尾 drain 把它当新消息重投，
			// 现场表现：点击已停止的会话会「自己启动」并再压缩一遍（且重投路径同样
			// 被拦截、同样不 ack，残留永不消失）。重投一次压缩没有语义收益，直接确认。
			if (pendingId) {
				try {
					await ackPending(sessionId, pendingId);
				} catch (err) {
					console.error(
						`[kernel] session ${sessionId} compact 命令 ack 失败（重建后会重投一次）:`,
						err,
					);
				}
			}
			return;
		}
		// 一进入就同步占位 busy，不等下面的 auto-compact RPC（pi 冷启动时可达数秒）：期间同会话
		// 再来的 prompt()/steerMessage() 若查到 busy=false 会走空闲直发且不带 streamingBehavior，
		// pi 按 FIFO 只接受先到的一条、其余拒 "Agent is already processing" → 消息被拒丢
		//（2026-12-16 现场：冷启动中发首条后立刻 Ctrl+Enter 发引导，引导反超、首条丢失）。
		handle.busy = true;
		// 发送前自动压缩防护：上下文将超限时先 compact 再继续，避免 400
		await this._autoCompactIfNeeded(sessionId, handle);
		// 等待后重新确认占位：期间可能被 abort() 结算复位，auto-compact 压缩后也会清位；
		// 此刻起才真正发 prompt，busy 须保持到 pi 的 agent 终态事件。
		handle.busy = true;
		// 任何一次真实发送都解除「停止」造成的队列暂停：用户动起来了，队列恢复续跑
		handle.queuePaused = false;
		// 用户重发触发直接 prompt：网络已恢复，清除 transient degraded 标记，恢复 drain。
		if (handle.netDegraded) handle.netDegraded = false;
		try {
			// @ 宿主委派预执行（任务 5）：本轮 prompt 发出前并发跑完委派批次，
			// 结果消息挂 handle 待 pi 扩展在 before_agent_start 取走注入本轮上下文。
			// 异常向上抛：下方 catch 复位 busy 并 rethrow（与 prompt 失败同路径，
			// WAL 条目保留待重投）。
			// hostAborted：「用户停止」事实，来自 runHostDelegations 闭包内 controller.signal.aborted
			//（只有 abort/teardown 级联触发；批次 interrupted 另有 runner crash/探活超时兑底来源，
			// 不代表用户停止，子代理崩溃不连坐、不中止主回合）。
			let hostAborted = false;
			if (host) {
				const run = await handle.runHostDelegations(
					host.delegationId,
					host.delegations,
					handle.messages,
				);
				// P-K1：追加而非覆盖——上批结果若未被扩展取走（before_agent_start 取值失败
				// 留在队列），本批 push 到队尾，两批都等后续 before_agent_start 循环取尽落盘。
				handle.pendingHostDelegations.push(run.message);
				hostAborted = run.userAborted;
			}
			await handle.client.prompt(text, {
				...(images && images.length > 0 ? { images } : {}),
				...(streamingBehavior ? { streamingBehavior } : {}),
			});
			// @ 委派批次执行期间用户点了停止（hostAborted）：主消息仍发出（落盘 +
			// pi 扩展 before_agent_start 投递结果，任务 6 机制），但主回合立即中止——
			// 用户已喊停，LLM 不继续跑。不用 handle.userAborted 判定：abort() 的结算清位
			// 发生在其自身 await 链内（pi 空闲时 RPC 立即返回），委派返回前已被清位。
			// 复用既有 abort()：置 userAborted（被中止轮 agent_end 标 synthetic 不播音效）
			// → abort RPC（不限时；无响应时挂起，用户可点强行停止）→ 暂停队列 → 结算复位 + 合成 agent_end。
			// 之后的 WAL ack 等逻辑不变（消息已投递，应 ack）。
			if (hostAborted) {
				console.log(
					`[agent-manager] 委派执行期间被停止，中止本轮主回合 session=${sessionId}`,
				);
				await this.abort(sessionId);
			}
		} catch (err) {
			handle.busy = false;
			handle.thinkingSince = null;
			// @ 委派批次已执行成功但 prompt 发送失败：本轮 prompt 视为未发生（前端已回滚
			// 乐观行），结果消息无人消费——若留在 FIFO，下一次任意回合的扩展取尽循环会把
			// 它落盘成「孤儿卡片」（无对应用户消息），且 WAL 重投还会重跑一遍委派造成重复。
			// 按批次 id（details.toolCallId === delegationId）移除本批结果；更早批次因
			// before_agent_start 取值失败残留的（toolCallId 不等于本批 id）不受影响，继续
			// 等后续投递。崩溃恢复语义与此一致：FIFO 随进程消亡清空，WAL 保留重投重做。
			if (host) {
				handle.pendingHostDelegations = handle.pendingHostDelegations.filter(
					(m) => m.details.toolCallId !== host.delegationId,
				);
			}
			throw err;
		}
		// RPC resolve = pi 已接收该消息：确认消费，删除 pending WAL 条目。
		// 已知权衡（与 pending-messages.ts 头注释一致）：RPC resolve 后、ack 写盘前崩溃
		// 的极小窗口会重投一次（消息重复远好于丢失，可接受）。ack 失败只打日志不抛：
		// 消息已投出的事实优先于 WAL 清理失败，残留条目靠重启后 drain 幂等重投。
		if (pendingId) {
			try {
				await ackPending(sessionId, pendingId);
				console.log(
					`[agent-manager] pending 已投递 session=${sessionId} id=${pendingId}`,
				);
			} catch (err) {
				console.error(
					`[kernel] session ${sessionId} pending ack 失败（重启后会重投一次）:`,
					err,
				);
			}
		}
		// 用户发送消息（含排队 drain / steer 空闲直发）视为活跃，刷新空闲回收计时
		handle.lastActiveAt = Date.now();
		// 扩展命令（如 /goal）拦截 prompt 后 agent_start 不会触发，乐观设置的 busy=true
		// 必须复位，否则前端永远显示"思考中"——该兜底只对「斜杠命令」成立。
		// 普通文本 prompt 的 busy 由 pi 的 agent 事件驱动：agent_start 可能数秒后才到
		//（冷启动/排队等当前轮），不能按 50ms 猜测终态——否则会把「已排队等当前轮的
		// 引导」误判成完成（busy 复位 + 伪造 agent_end，界面显示结束而 pi 仍在跑；
		// 2026-12-11 引导失败同源竞态）。
		if (text.trimStart().startsWith("/")) {
			setTimeout(() => {
				if (handle.busy && handle.thinkingSince === null) {
					handle.busy = false;
					// 扩展命令不产生任何 agent 事件：前端 optimisticSend 的 thinking/loading
					// 占位等不到终态事件，会一直转圈。合成 agent_end 让前端退出思考态。
					this.opts.onEvent(sessionId, handle.meta.projectId, handle.meta.agentName, {
						type: "agent_end",
						synthetic: true,
					});
				}
			}, 50);
		}
	}

	/**
	 * 执行 /compact 压缩上下文命令：转 pi RPC compact（自定义指令透传）。
	 *
	 * 压缩是长耗时操作（LLM 摘要生成），RPC 会 await 到压缩完成才返回；期间保持
	 * busy 防并发。完成后合成 agent_end（前端退出思考态 + /compact 检测触发 token 刷新）
	 * 与 agent_settled（复位 busy + drain 压缩期间排队的消息——pi 手动 compact 后
	 * 不会发 agent_settled，需 kernel 补）。失败复用 message_end{stopReason:"error"}
	 * 错误渲染管线播报，并同样合成 agent_end 防止思考态卡死。
	 */
	private async _runCompactCommand(
		sessionId: string,
		handle: SessionHandle,
		text: string,
	): Promise<void> {
		const trimmed = text.trim();
		const customInstructions =
			trimmed === "/compact"
				? undefined
				: trimmed.slice("/compact".length).trim() || undefined;
		handle.busy = true;
		try {
			await handle.client.compact(customInstructions);
		} catch {
			handle.busy = false;
			handle.thinkingSince = null;
			// 压缩失败（如会话太小 / 已压缩过）：pi 已 emit compaction_end{errorMessage}，
			// 前端 compaction_end case 负责展示失败文案（单一来源，避免与 message_end 重复）。
			// 这里只合成 agent_end 让前端退出思考态（压缩不产生 agent 事件）。
			this.opts.onEvent(sessionId, handle.meta.projectId, handle.meta.agentName, {
				type: "agent_end",
				synthetic: true,
			});
			return;
		}
		handle.busy = false;
		handle.thinkingSince = null;
		handle.lastActiveAt = Date.now();
		// 压缩完成：合成 agent_end（前端退出思考态 + 触发 /compact token 刷新）
		this.opts.onEvent(sessionId, handle.meta.projectId, handle.meta.agentName, {
			type: "agent_end",
			synthetic: true,
		});
		// 合成 agent_settled：走内部事件入口（复位 busy + drain 压缩期间排队的
		// steer/followUp 消息），尾部转发 opts.onEvent 通知前端
		this._onSessionEvent(sessionId, { type: "agent_settled" } as RpcEvent);
	}

	/**
	 * 发送前自动压缩防护。
	 * 当前上下文占用将越过窗口时，先 compact 再继续发送，作为 pi「prompt preflight 隐性压缩
	 * + turn 结束后阈值压缩」之外的发送前提前量。判定保留「占用超窗口比例（AUTO_COMPACT_USAGE_RATIO）」
	 * 并新增「输入 + 最大输出 + 预留余量越窗口」双条件（见 auto-compact.ts）。
	 *
	 * 占用取两个来源的较大值：
	 * - 引擎口径 `get_session_stats().contextUsage.tokens`（pi 按 chars/4 估算，对 CJK 严重低估，作下限）
	 * - 内核修正估算 `estimateContextTokens(handle.messages)`（CJK 加权 + 尾部 1.15 安全系数）
	 * 窗口优先用 set_model 缓存的模型真值（用户自定义中转模型不在 pi 模型目录时同样可靠），
	 * 回退 pi 上报的 contextWindow。压缩失败不阻断发送（退回现状，让原消息走正常错误渲染）。
	 */
	private async _autoCompactIfNeeded(
		sessionId: string,
		handle: SessionHandle,
	): Promise<void> {
		try {
			// 引擎口径水位（失败不阻断：窗口可来自缓存的模型真值）
			let cu: any = null;
			try {
				const stats = await handle.client.getSessionStats();
				cu = stats?.contextUsage;
			} catch {
				/* 统计查询失败：忽略，靠缓存模型真值 + 本地估算继续判定 */
			}

			// 压缩后消息快照过期：重拉 pi 当前上下文（summary + 保留消息），与估算口径对齐。
			// 在发送前（非事件回调内）同步刷新，避开与流式 message_end 的竞态。
			if (handle.messagesStale) {
				try {
					handle.messages = reconcileDanglingAsks(
						trimBurstToolCalls(await handle.client.getMessages()),
					) as any[];
					handle.messagesStale = false;
				} catch {
					/* 刷新失败沿用旧快照，仅影响估算精度，不影响发送 */
				}
			}

			// 窗口真值：优先 set_model 返回的模型 contextWindow，回退 pi contextUsage.contextWindow
			const modelWindow = handle.modelContextWindow;
			const engineWindow = cu?.contextWindow;
			const contextWindow =
				typeof modelWindow === "number" && modelWindow > 0
					? modelWindow
					: typeof engineWindow === "number" && engineWindow > 0
						? engineWindow
						: 0;
			if (contextWindow <= 0) return;

			// 引擎口径（tokens 为 null——压缩边界后尚无新 assistant usage——时取 0）
			const rawEngineTokens = cu?.tokens ?? cu?.used;
			const engineUsed =
				typeof rawEngineTokens === "number" && rawEngineTokens > 0
					? rawEngineTokens
					: 0;

			// 内核修正估算（CJK 加权）；messages 缺失/为空时回退引擎口径，不抛错
			const estimate =
				Array.isArray(handle.messages) && handle.messages.length > 0
					? estimateContextTokens(handle.messages, {
							afterTs: handle.lastCompactionAt ?? undefined,
						})
					: null;
			const used = Math.max(engineUsed, estimate?.tokens ?? 0);
			if (used <= 0) return;

			// 双条件判定：占用超比例，或本次输入 + 最大输出 + 预留余量越窗口
			if (
				!shouldCompactBeforeSend(
					used,
					contextWindow,
					handle.modelMaxTokens ?? undefined,
				)
			) {
				return;
			}

			console.log(
				`[kernel] session ${sessionId} 自动压缩：used=${used}（引擎=${engineUsed}，估算=${estimate?.tokens ?? 0}，${(
					(used / contextWindow) * 100
				).toFixed(
					1,
				)}%）contextWindow=${contextWindow} maxOut=${handle.modelMaxTokens ?? "?"} 阈值=${(AUTO_COMPACT_USAGE_RATIO * 100).toFixed(0)}%`,
			);
			// 自动 compact（busy 防并发；compact RPC 超时 10 分钟；完成后由 _sendPromptNow 继续设 busy 发 prompt）
			handle.busy = true;
			try {
				await handle.client.compact();
			} finally {
				handle.busy = false;
			}
			console.log(`[kernel] session ${sessionId} 自动压缩完成`);
		} catch (err) {
			console.error(
				`[kernel] session ${sessionId} 自动压缩失败（继续发送）:`,
				err,
			);
		}
	}

	/** 推送本地队列快照给前端（补充 pi queue_update 缺失的 followUpList） */
	private _emitLocalQueueUpdate(sessionId: string, handle: SessionHandle): void {
		this.opts.onEvent(sessionId, handle.meta.projectId, handle.meta.agentName, {
			type: "queue_update",
			steering: handle.steerList.map((e) => e.text),
			followUp: handle.followUpList.map((e) => e.text),
		});
	}

	/**
	 * 校验 @ 智能体直达委派请求（结构 + 名单）：返回 null=合法，否则为中文错误文案（带「第 N 项」）。
	 * 先走 shared validateDelegationRequest（宽松归一 + 结构校验），再逐项过 handle.canInvokeAgent
	 * 名单（makeCanInvoke(askTo)，与 delegate 工具同一谓词，两处口径一致）。
	 * handle 缺失（冷启动/重建中）时名单校验跳过：留到任务 5 执行时由 delegate 内层拒绝。
	 */
	validateHostDelegations(
		sessionId: string,
		delegationId: string | undefined,
		delegations: unknown,
	): string | null {
		const v = validateDelegationRequest({ delegationId, delegations });
		if (!v.ok) return v.error;
		if (!v.delegations) return null; // 无委派批次 = 普通消息，合法
		const handle = this.sessions.get(sessionId);
		// handle 缺失：canInvokeAgent 不可用，名单校验留给执行时（delegate 内层）
		if (!handle) return null;
		for (let i = 0; i < v.delegations.length; i++) {
			const spec = v.delegations[i];
			if (!handle.canInvokeAgent(spec.agent)) {
				return `第 ${i + 1} 项的智能体「${spec.agent}」不在可调起列表中`;
			}
		}
		return null;
	}

	/** 发送用户输入。agent 运行中时进本地排队列表；空闲时直接 prompt。 */
	async prompt(
		sessionId: string,
		text: string,
		opts?: {
			model?: string;
			thinking?: ThinkingLevel;
			/** 会话级委派覆盖：undefined=不变更句柄记录，null=显式重置为跟随 */
			delegateModel?: string | null;
			/** 会话级委派覆盖：undefined=不变更句柄记录，null=显式重置为跟随 */
			delegateThinking?: ThinkingLevel | null;
			attachments?: AttachmentRef[];
			/** @ 委派批次 id（"host_" + uuid，与 delegations 成对） */
			delegationId?: string;
			/** @ 委派批次规格（宽松归一后由 validateDelegationRequest 保证结构合法） */
			delegations?: DelegationSpec[];
		},
	): Promise<void> {
		// 全链路日志（任务 4）：desktop.log 此前对消息收发零记录，排障无痕
		console.log(
			`[agent-manager] prompt session=${sessionId} len=${text.length} images=${opts?.attachments?.length ?? 0}`,
		);
		const handle = this.sessions.get(sessionId);

		// @ 委派批次校验（双保险：ws-server 已拦截，这里兜住 REST/IM 等直调方）。
		// 先结构校验 + 宽松归一；handle 在场时 validateHostDelegations 再过名单——
		// 它内部对 handle 缺失自动跳过名单校验（冷启动 WAL 只做结构校验，
		// 名单留到任务 5 执行时由 delegate 内层拒绝）。
		const dv = validateDelegationRequest({
			delegationId: opts?.delegationId,
			delegations: opts?.delegations,
		});
		if (!dv.ok) {
			throw new KernelError("session.delegationsInvalid", undefined, dv.error);
		}
		const delegationErr = this.validateHostDelegations(
			sessionId,
			dv.delegationId,
			dv.delegations,
		);
		if (delegationErr !== null) {
			throw new KernelError(
				"session.delegationsInvalid",
				undefined,
				delegationErr,
			);
		}
		// handle 不存在（冷启动进行中 / 进程已被回收待重建）：先落 pending WAL，
		// 进程 ready 后由 _createSession 末尾的 drain 自动重投。
		// 修复交接窗口静默丢消息（2026-10-08 事故）：此前此处直接 throw，上层仅
			// 广播错误且无重试，消息从未落盘。model 校验保留（排队 drain 与既有
			// followUpList 行为一致：不存 model，重投用会话当前模型）。
		if (!handle) {
			// 所有消息必须跟随用户显式选择的模型，禁止回退到 agent config 或 pi 默认模型
			if (!opts?.model) {
				throw new KernelError("model.notSelected");
			}
			const { text: finalText, images } = await buildPromptContent(
				text,
				opts?.attachments ?? [],
			);
			await enqueuePending(sessionId, {
				text: finalText,
				images,
				// @ 委派批次随条目落盘：drain 重投时读回传 _sendPromptNow（卡片不丢）
				delegationId: dv.delegationId,
				delegations: dv.delegations,
			});
			// 排队回执：WAL 落盘即广播 pending_update（前端队列面板三态「待投递」消费）。
			// handle 未就绪无 meta，projectId/agentName 传空串：事件沿 sdk:event 信封走
			// 既有 onEvent 通道，前端按信封的 sessionId 路由，不依赖这两个字段。
			// texts 带待投递文本：前端面板渲染条目（仅 count 渲染不出是哪条）。
			const pendings = await listPending(sessionId);
			this.opts.onEvent(sessionId, "", "", {
				type: "pending_update",
				count: pendings.length,
				texts: pendings.map((p) => p.text),
			});
			return;
		}

		// 所有消息必须跟随用户显式选择的模型，禁止回退到 agent config 或 pi 默认模型
		if (!opts?.model) {
			throw new KernelError("model.notSelected");
		}

		// ★ 准备中占位（在任何 await 之前）：下方 setModel 等 RPC 在 pi 冷启动时可达数秒，期间经
		// 引导/立即入口到达的消息若判空闲会直发反超（2026-12-16 冷启动倒序事故）。占位期间这些
		// 入口视为忙走 pi steer 排队，由 pi 在本轮开头注入；本方法自身的判忙不受占位影响。
		const wasBusyAtEntry = handle.busy;
		const generation = handle.sendGeneration;
		handle.promptPreparing++;
		try {
			// model 已在上方校验非空；展开成必填类型交给准备主体
			const model = opts.model;
			await this._promptPrepared(
				sessionId,
				handle,
				text,
				{ ...opts!, model },
				dv,
				wasBusyAtEntry,
				generation,
			);
		} finally {
			handle.promptPreparing--;
		}
	}

	/** prompt() 的准备与投递主体（已持有 handle、已校验 model）：切模型/思考档位 → 落账本 → 排队或直发。 */
	private async _promptPrepared(
		sessionId: string,
		handle: SessionHandle,
		text: string,
		opts: NonNullable<Parameters<AgentManager["prompt"]>[2]> & { model: string },
		dv: Extract<ReturnType<typeof validateDelegationRequest>, { ok: true }>,
		wasBusyAtEntry: boolean,
		generation: number,
	): Promise<void> {
		// 按请求切换模型（"provider/modelId" 拆分；无 "/" 时经 get_available_models 解析）
		const { provider, modelId } = await this._resolveModel(
			handle.client,
			opts.model,
		);
		// set_model 成功时 pi 返回所设模型对象（含 contextWindow / maxTokens）：
		// 缓存为真值供发送前压缩判定使用（模型目录可能缺字段，故不做假设）
		const modelInfo = await handle.client.setModel(provider, modelId);
		if (modelInfo && typeof modelInfo === "object") {
			const cw = Number((modelInfo as any).contextWindow);
			if (Number.isFinite(cw) && cw > 0) handle.modelContextWindow = cw;
			const mt = Number((modelInfo as any).maxTokens);
			if (Number.isFinite(mt) && mt > 0) handle.modelMaxTokens = mt;
		}
		// 记录主会话当前模型：子智能体「跟随主模型」（override/config model 为空）时透传
		handle.currentModel = `${provider}/${modelId}`;

		// 按请求切换 thinking level（default→medium，disabled→off，max→xhigh；
		// pi 侧对不支持的档位自动 clamp: 支持思考→中等强度，不支持→off）
		if (opts?.thinking) {
			await handle.client.setThinkingLevel(mapThinkingLevel(opts.thinking));
			handle.currentThinking = opts.thinking;
		}

		// 会话级委派覆盖记录：undefined=不变更（定时任务/IM 调 prompt 不带字段，
		// 绝不能抹掉 web 已设值）；null=显式重置为跟随。字段存在性写入用严格 ===undefined 判定。
		if (opts?.delegateModel !== undefined) {
			handle.currentDelegateModel = opts.delegateModel;
		}
		if (opts?.delegateThinking !== undefined) {
			handle.currentDelegateThinking = opts.delegateThinking;
		}

		// 构建最终 prompt 文本：snippet 直接内联，文件统一用绝对路径 path: 引用（不依赖 cwd 解析），
		// 图片额外读取为 ImageContent（多模态），随 prompt 一起发给 pi。
		const { text: finalText, images } = await buildPromptContent(
			text,
			opts?.attachments ?? [],
		);

		// 入口先落 pending WAL（含 id/时间戳）：投递成功（RPC resolve）后 ack 删除，
		// 投递失败保留 —— 任何一条消息的磁盘账本在投递前就存在。
		const pendingEntry = await enqueuePending(sessionId, {
			text: finalText,
			images,
			// @ 委派批次随条目落盘：busy 排队/重试都以此为账本
			delegationId: dv.delegationId,
			delegations: dv.delegations,
		});

		// 准备期间用户停止/清空（代际变化）：放弃发送——与旧路由「启动期间停止则跳过」语义一致
		//（消息未发出、账本条目移除）。仅限进入时空闲（本条本该开启下一轮）的情形；进入时已有
		// 轮次在跑的消息维持排队语义，不受停止影响。
		if (!wasBusyAtEntry && handle.sendGeneration !== generation) {
			await removePending(sessionId, pendingEntry.id).catch(() => {});
			return;
		}

		if (handle.busy) {
			// agent 运行中 → 追加到本地排队列表（图片随文本一并排队，settled 后 drain）
			handle.followUpList.push({
				text: finalText,
				images,
				pendingId: pendingEntry.id,
				// @ 委派批次随条目排队：drain 读回传 _sendPromptNow
				delegationId: dv.delegationId,
				delegations: dv.delegations,
			});
			this._emitLocalQueueUpdate(sessionId, handle);
			return;
		}
		// 空闲直发：消息越过了排队路径（未进入 followUpList）。但前端在 isRunning=true
		// 时可能已乐观把这条消息加入队列面板（busy 竞态——本函数多个 await 期间本轮已
		// agent_settled，busy 翻 false 导致走这里的直发）。这里补发 queue_update，让前端
		// 同步真实队列（该消息不在队列里），清掉乐观残留。
		await this._sendPromptNow(
			sessionId,
			handle,
			finalText,
			images,
			pendingEntry.id,
			// @ 委派批次直发透传：delegations 在场时 delegationId 必非空（validateDelegationRequest 保证）
			dv.delegations
				? {
						delegationId: dv.delegationId!,
						delegations: dv.delegations,
					}
				: undefined,
		);
		this._emitLocalQueueUpdate(sessionId, handle);
	}

	/** 立即执行：中断当前轮并立刻发送该条消息，其余排队消息保留、这轮跑完继续按序发出。
	 *
	 *  语义分工（2026-11-18 用户拍板）：
	 *  - 停止（abort）：只中断当前轮，队列保留并暂停，不自动续跑
	 *  - 立即（本方法）：中断 + 该条马上跑，其余保留续跑
	 *  - 清空（clearQueue）：唯一丢队列的入口
	 *
	 *  空闲（没有在跑的轮次）时等价于直接发送该条。 */
	async steerImmediate(
		sessionId: string,
		text: string,
		opts?: { attachments?: AttachmentRef[] },
	): Promise<void> {
		console.log(`[agent-manager] immediate session=${sessionId} len=${text.length}`);
		const handle = this.sessions.get(sessionId);
		// 进程已被回收/冷启动中：与 steerMessage 同一条 pending WAL 交接路径
		if (!handle) return this.steerMessage(sessionId, text, opts);
		// prompt() 准备中：与引导同语义排队——既不中止准备中的消息，也不直发反超
		if (handle.promptPreparing > 0) return this.steerMessage(sessionId, text, opts);

		// 来自排队条目：附件从条目继承（前端只有文本，无法重传）；
		// 界面新发的「立即」：attachments 经同一套 buildPromptContent 转换。
		const queued = handle.followUpList.find((e) => e.text === text);
		const images = queued
			? queued.images
			: (await buildPromptContent(text, opts?.attachments ?? [])).images;
		// 先出队：被中止轮的 settled / queue_update 不得把它打回排队区
		//（否则用户点了「立即」，消息却又回到排队列里，看起来没反应）
		const fi = handle.followUpList.findIndex((e) => e.text === text);
		if (fi >= 0) handle.followUpList.splice(fi, 1);

		if (handle.busy) {
			await this.abort(sessionId);
			// 用户强行停止会杀进程并拆掉会话：退回 WAL 交接路径（消息不丢）
			if (this.sessions.get(sessionId) !== handle) {
				await this.steerMessage(sessionId, text, opts);
				return;
			}
		}

		// 入口先落 pending WAL：与 steerMessage 同语义（复用原条目 id，避免一条消息两个 WAL 条目）
		const pendingId =
			queued?.pendingId ??
			(await enqueuePending(sessionId, { text, images })).id;
		await this._sendPromptNow(sessionId, handle, text, images, pendingId);
		handle.lastActiveAt = Date.now();
		this._emitLocalQueueUpdate(sessionId, handle);
	}

	/** 发送引导消息。运行中优先调 pi steer()（mid-loop 投递），同时存本地兜底。
	 *  attachments 附件全量透传（大文本片段内联、文件转 path: 引用、图片转多模态 images），
	 *  与普通 prompt 路径同一套 buildPromptContent 转换。 */
	async steerMessage(
		sessionId: string,
		text: string,
		opts?: { attachments?: AttachmentRef[] },
	): Promise<void> {
		// 全链路日志（任务 4）：同 prompt 入口
		console.log(
			`[agent-manager] steer session=${sessionId} len=${text.length} images=${opts?.attachments?.length ?? 0}`,
		);
		const handle = this.sessions.get(sessionId);
		// handle 不存在（进程已被回收待重建）：原静默 return 会丢消息 → 入 pending WAL，
			// 进程重建 ready 后由 _createSession 末尾的 drain 自动重投（2026-10-08 事故缺口）
		if (!handle) {
			const { text: finalText, images } = await buildPromptContent(
				text,
				opts?.attachments ?? [],
			);
			await enqueuePending(sessionId, { text: finalText, images });
			// 排队回执：同 prompt 的 handle 不存在分支（空 meta 说明见那里）。
			// texts 同步携带待投递文本（任务 5 前端三态渲染）。
			const pendings = await listPending(sessionId);
			this.opts.onEvent(sessionId, "", "", {
				type: "pending_update",
				count: pendings.length,
				texts: pendings.map((p) => p.text),
			});
			return;
		}

		// 来自排队列表的提升（前端只有文本，附件无法重传）：images 从排队 entry 继承；
		// 新发起的引导（Ctrl+Enter 等）：attachments 经 buildPromptContent 统一转换。
		const queued = handle.followUpList.find((e) => e.text === text);
		const { text: finalText, images } = queued
			? { text, images: queued.images }
			: await buildPromptContent(text, opts?.attachments ?? []);

		// 入口先落 pending WAL（含 id/时间戳）：确认消费后 ack。
		// 来自排队列表的提升复用原条目 id，避免同一条消息在 WAL 里产生两个条目。
		const pendingId =
			queued?.pendingId ??
			(await enqueuePending(sessionId, { text: finalText, images })).id;

		// prompt() 准备中视同为忙：准备期的消息尚未发出，引导若空闲直发会反超（2026-12-16 冷启动倒序）；
		// 走下方 busy 分支由 pi 排队，在准备中的那条消息开启本轮时注入（pi 语义：空闲时 steer 只排队不开轮）。
		if (!handle.busy && handle.promptPreparing === 0) {
			// 空闲直发（用户点「引导/立即」时 agent 已 settled）。
			// 先发送：成功了才从 followUpList 移除该条并广播 queue_update，
			// 避免发送失败时消息已出队（丢失）。必须与下方 busy 分支一致地从
			// followUpList 移除，否则后续 queue_update（如 drain/prompt/settled）
			// 会把它打回队列，前端乐观移除的第一条又恢复——「顶部的待引导消息没变化」。
			// streamingBehavior=steer：内核 busy 与 pi 实际状态可能错位（如上一轮失败
			// 复位 busy 后 pi 仍在收尾），引导必须能排队，否则 pi 直接拒
			// "Agent is already processing" → 前端弹「引导失败」（2026-12-11 现场）。
			await this._sendPromptNow(
				sessionId,
				handle,
				finalText,
				images,
				pendingId,
				undefined,
				"steer",
			);
			const fi = handle.followUpList.findIndex((e) => e.text === text);
			if (fi >= 0) handle.followUpList.splice(fi, 1);
			this._emitLocalQueueUpdate(sessionId, handle);
			return;
		}

		// 同一会话同时只允许一条引导中：若 steerList 已有引导（busy 且有引导在流中），
		// 第二条引导消息不叠加，转入 followUpList 排队（agent_settled 时按顺序发送）。
		if (handle.steerList.length > 0) {
			if (!handle.followUpList.some((e) => e.text === text)) {
				handle.followUpList.push({
					text: finalText,
					images,
					pendingId,
				});
			}
			this._emitLocalQueueUpdate(sessionId, handle);
			handle.lastActiveAt = Date.now();
			return;
		}

		// 扩展命令文本不能走 pi steer()：pi 对排队型入口（steer/followUp）一律拒绝扩展
		// 命令（AgentSession._throwIfExtensionCommand 直接抛 "cannot be queued"），busy
		// 时用户会立刻收到「引导消息投递失败」错误，命令要等 settled 兜底才真正执行。
		// prompt 通道入口会同步执行扩展命令（_tryExecuteExtensionCommand，streaming 中
		// 同样生效），因此命中已注册扩展命令（source=extension）的引导文本改走
		// _sendPromptNow 直发（与 idle 分支、settled drain 同通道）。判定失败按非命令
		// 处理，维持原 steer 路径。
		if (
			finalText.startsWith("/") &&
			(await this._isRegisteredExtensionCommand(handle, finalText))
		) {
			// 同上：扩展命令直发同样带 steer 语义（pi 忙时排队，不拒 already processing）
			await this._sendPromptNow(
				sessionId,
				handle,
				finalText,
				images,
				pendingId,
				undefined,
				"steer",
			);
			// 与 idle 分支一致：发送成功后从 followUpList 移除（若来自排队提升），
			// 并广播 queue_update 让前端清掉乐观残留。
			const cmdFi = handle.followUpList.findIndex((e) => e.text === text);
			if (cmdFi >= 0) handle.followUpList.splice(cmdFi, 1);
			this._emitLocalQueueUpdate(sessionId, handle);
			return;
		}

		// 双保险：pi steer() 尝试 mid-loop 投递 + 本地 steerList 兜底
		handle.steerList.push({ text: finalText, images, pendingId });
		// 如果该消息来自排队列表，则移除（避免 settled 时重复发送）
		const fi = handle.followUpList.findIndex((e) => e.text === text);
		if (fi >= 0) handle.followUpList.splice(fi, 1);
		this._emitLocalQueueUpdate(sessionId, handle);
		// 用户发送引导消息视为活跃，刷新空闲回收计时
		handle.lastActiveAt = Date.now();
		if (pendingId) handle.inflightPending.add(pendingId); // 投递中：启动补发不得重投
		handle.client.steer(finalText, images).then(
			async () => {
				if (pendingId) handle.inflightPending.delete(pendingId);
				// steer RPC resolve = pi 已接收引导：确认消费，删除 WAL 条目（幂等；
				// 若 settled drain 先行投出已 ack，这里静默返回）。ack 失败只打日志：
				// 残留条目靠重启后 drain 幂等重投，与 _sendPromptNow 的 ack 同一权衡。
				try {
					await ackPending(sessionId, pendingId);
					console.log(
						`[agent-manager] pending 已投递 session=${sessionId} id=${pendingId}`,
					);
				} catch (err) {
					console.error(
						`[kernel] session ${sessionId} pending ack 失败（重启后会重投一次）:`,
						err,
					);
				}
			},
			(err) => {
				// steer 失败不丢消息——agent_settled 时 steerList 会兜底；
				if (pendingId) handle.inflightPending.delete(pendingId);
				// WAL 条目保留并记失败次数。同时必须广播错误回执（extension_error 通道，
				// 同 _onProcessExit 崩溃广播：前端 toast + 诊断列表，任务 2 消灭静默缺口）。
				void markPendingFailed(sessionId, pendingId).catch(() => {});
				this.opts.onEvent(sessionId, handle.meta.projectId, handle.meta.agentName, {
					type: "extension_error",
					extensionPath: "agent-steer",
					event: "引导消息投递失败（已保留，agent 结束后自动重试）",
					error: err instanceof Error ? err.message : String(err),
				});
			},
		);
	}

	/** 判断引导文本是否命中 pi 已注册的扩展命令（source=extension，含 pi 内置扩展命令）。
	 *  pi 的排队型入口（steer/followUp）对此类文本直接抛 "cannot be queued"，
	 *  需改走 prompt 通道。非 "/" 开头、命令清单拉取失败时返回 false（回退 steer 原路径）。 */
	private async _isRegisteredExtensionCommand(
		handle: SessionHandle,
		text: string,
	): Promise<boolean> {
		const trimmed = text.trim();
		if (!trimmed.startsWith("/")) return false;
		const spaceIndex = trimmed.indexOf(" ");
		const commandName =
			spaceIndex === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIndex);
		if (!commandName) return false;
		try {
			const { commands } = await handle.client.getCommands();
			return (commands ?? []).some(
				(c: { name: string; source?: string }) =>
					c.name === commandName && c.source === "extension",
			);
		} catch (err) {
			console.warn(
				`[agent-manager] 引导命令判定 getCommands 失败，回退 steer 通道:`,
				err,
			);
			return false;
		}
	}

	/** 中止当前会话：清空引导队列 + abort。
	 *  用户停止路径（前端「停止」按钮）不传 timeoutMs——优雅等待 pi 取消本轮，不自动强杀：
	 *  pi 冷启动 preflight 实测 20-45s，期间 abort RPC 不应答（session.abort 内 await
	 *  waitForIdle），原 5s 超时会把正常冷启动误杀成「agent 启动失败」。杀不杀由用户在
	 *  界面点「强行停止」（forceStop）决定。内部清理（disposeSession：删除/回收/关闭）
	 *  传入有限 timeoutMs，超时仍强杀兜底——这些路径必须能收尾。 */
	async abort(
		sessionId: string,
		opts?: { timeoutMs?: number },
	): Promise<void> {
		const handle = this.sessions.get(sessionId);
		if (!handle) {
			if (this.starting.has(sessionId)) this.pendingAborts.add(sessionId);
			return;
		}

		this._preAbortCleanup(sessionId, handle);
		console.log(`[agent-manager] abort session=${sessionId} busy=${handle.busy}`);
		const abortRpc = handle.client.abort().catch((err) => {
			console.error(`[agent-manager] abort 命令失败 session=${sessionId}:`, err);
		});
		if (opts?.timeoutMs !== undefined) {
			// pi agent loop 卡死时（如实测等挂起的 LLM 响应）abort RPC 无人应答——
			// 内部清理路径加超时兜底，超时强杀进程。
			const timeoutMs = opts.timeoutMs;
			const timedOut = await Promise.race([
				abortRpc.then(() => false as const),
				new Promise<true>((r) => setTimeout(() => r(true), timeoutMs)),
			]);
			if (timedOut) {
				// 并发/重复 abort：会话已被先到的 abort 拆除则不再重复处理
				if (this.sessions.get(sessionId) !== handle) return;
				console.warn(
					`[agent-manager] abort 无响应（${timeoutMs}ms），强杀 pi 进程 session=${sessionId}`,
				);
				this._forceStopSession(sessionId, handle, "timeout");
				return;
			}
		}
		await abortRpc;
		// 续跑守卫：等待期间被 forceStop（或并发的另一次带超时的 abort）拆除了会话——
		// 进程已退出、合成 agent_end 已发，此处不得再走正常结算重复广播。
		if (this.sessions.get(sessionId) !== handle) return;
		// pi 侧 steering 队列清空（Best effort）：本地 steerList 已作废，但 pi 的
		// agent.steeringQueue 里可能还压着本轮未消费的引导消息——不清的话下次 prompt
		// 起跑时 pi 会把它们当 steering 注入，变成「已作废的引导又冒出来」的重复投递。
		try {
			await handle.client.clearQueue();
		} catch (err) {
			console.warn(
				`[agent-manager] abort 后清 pi 侧队列失败（旧版 pi 无 clear_queue，忽略）session=${sessionId}:`,
				err,
			);
		}
		handle.busy = false;
		handle.thinkingSince = null;
		// 结算清位：abort 响应与事件同一 stdout 管道 FIFO，pi 的 waitForIdle 返回前
		// 被中止轮的 agent_end 已广播并被 _onSessionEvent 消费标记，此刻清位不会漏标；
		// 空闲时停止 pi 不广播任何 agent_end（合成兑底走 opts.onEvent 直发、不经
		// _onSessionEvent），不清则标记泄漏到下一轮真实完成 → 误标 synthetic 静音。
		handle.userAborted = false;
		// abort RPC 成功返回时 pi 不一定广播 agent_settled（如 agent 已 idle 时
		// session.abort() 的 waitForIdle 立即返回，_emitAgentSettled 不触发）。
		// 前端退出思考态靠 agent_end/agent_settled 事件，此处合成 agent_end 兜底，
		// 否则停止成功后前端永远卡在「思考中」。超时强杀路径已在上方广播，此分支补。
		// synthetic 标记：pi 可能已广播真实 agent_end（第 1 声），合成兑底不得再触发
		// 完成音效（第 2 声）——一次任务完成只叫一声。
		this.opts.onEvent(sessionId, handle.meta.projectId, handle.meta.agentName, {
			type: "agent_end",
			synthetic: true,
		});
		console.log(`[agent-manager] abort DONE session=${sessionId}`);
	}


	/** 显式强行停止：不等 abort RPC，立即杀 pi 进程并合成终态事件。
	 *  前端「停止中…」超过 3 秒后按钮变「强行停止」，由用户点击触发（POST /force-stop、
	 *  WS agent:forceStop）。用于 abort 迟迟不应答的场景：冷启动 preflight 很慢、
	 *  或 agent loop 真卡死——要不要杀由用户判断，内核不再自动猜超时。 */
	async forceStop(sessionId: string): Promise<void> {
		const handle = this.sessions.get(sessionId);
		if (!handle) {
			// 冷启动窗口：进程尚未就绪。登记 pendingAborts 让 _createSession 就绪后先 abort，
			// 同时标记 disposed 让其走 SESSION_DISPOSED 拆除路径，排队消息不再投递。
			if (this.starting.has(sessionId)) {
				this.pendingAborts.add(sessionId);
				this.disposed.add(sessionId);
			}
			return;
		}
		this._preAbortCleanup(sessionId, handle);
		console.warn(`[agent-manager] forceStop 强杀 pi 进程 session=${sessionId}`);
		this._forceStopSession(sessionId, handle, "user");
	}

	/** 该会话是否被用户显式强行停止过（自上次 ensureStarted 起）。ws-server 用它区分
	  「强杀导致的在途 RPC 失败」与真实启动失败。 */
	isUserForceStopped(sessionId: string): boolean {
		return this.userForceStopped.has(sessionId);
	}

	/** abort / forceStop 共用的前置清理：取消挂起交互、暂停队列、级联停子代理。 */
	private _preAbortCleanup(sessionId: string, handle: SessionHandle): void {
		askRegistry.cancelAll(sessionId);
		extUiRegistry.cancelAllForSession(sessionId); // 挂起的扩展对话一并作废
		// 队列保留 + 暂停（2026-11-18 语义修正）：停止只中断当前轮。此前这里连带清空
		// 内存双队列与 pending WAL，导致「运行中想用立即」这条路走不通——界面提示
		// 「停止当前后可点击立即」，可停完队列表里的消息（含要立即执行的那条）已经没了。
		// 现分工：停止 = 中断（队列保留但暂停，不自动续跑）、立即 = 中断 + 该条马上跑、
		// 清空 = 唯一丢队列的入口。
		handle.sendGeneration++; // 准备中的 prompt 据此放弃发送（用户已喊停）
		handle.queuePaused = true;
		// 引导消息随被中止的那一轮作废（它们本就是投给这一轮的），pi 侧 steering 队列
		// 在 abort 结算后一并清掉，避免下次 prompt 时被 pi 自动注入造成重复投递。
		handle.steerList = [];
		this._emitLocalQueueUpdate(sessionId, handle);
		// 级联中止在跑的子代理进程（delegate 派发时登记）：
		// 不中止的话主会话停了子代理仍跑到完成，成孤儿且结果无人消费。
		for (const c of handle.subagentAborts) c.abort();
		handle.subagentAborts.clear();
		handle.userAborted = true;
	}

	/** 杀 pi 进程并收尾：合成 message_end(error) + agent_end 后拆除会话。
	 *  进程被杀后 pi 不会再发任何 agent 事件，不合成则界面永远转圈。
	 *  会话记录与 jsonl 保留，下次使用时 ensureStarted 自动重建。 */
	private _forceStopSession(
		sessionId: string,
		handle: SessionHandle,
		reason: "timeout" | "user",
	): void {
		// 标记 disposed：forceStop 可能打在「handle 已注册、client.start() 仍在飞」的窗口，
		// 拆除后 start() 若迟到 resolve，_createSession 据此以 SESSION_DISPOSED 退出，不再 drain
		// 排队消息（与 disposeSession 入口的同名标记对齐；ensureStarted 下次进入时清除）。
		this.disposed.add(sessionId);
		if (reason === "user") this.userForceStopped.add(sessionId);
		const errorMessage =
			reason === "user"
				? "已强行停止（进程已终止），可重新发送消息"
				: "agent 无响应，已强制停止（进程已终止），可重新发送消息";
		this.opts.onEvent(sessionId, handle.meta.projectId, handle.meta.agentName, {
			type: "message_end",
			message: {
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage,
				timestamp: Date.now(),
			},
		});
		this.opts.onEvent(sessionId, handle.meta.projectId, handle.meta.agentName, {
			type: "agent_end",
			synthetic: true,
		});
		this._teardownSession(sessionId);
	}

	/** 清空排队消息：调 pi clear_queue RPC（0.84.4+）清 pi 侧 steering/followUp 队列，
	 *  同步清本地 steerList/followUpList 并推送 queue_update 对齐前端。
	 *  不 abort、不取消 ask。RPC 失败（旧版 pi 无 clear_queue）时兑底仅清本地队列，
	 *  不阻塞用户操作。
	 *  这是唯一「丢弃排队消息」的入口（停止/立即都保留队列），因此 pending WAL 必须
	 *  一并清空——否则重启后 drain 会把用户已明确放弃的消息重投回来（诈尸）。 */
	async clearQueue(sessionId: string): Promise<void> {
		const handle = this.sessions.get(sessionId);
		if (handle) {
			try {
				await handle.client.clearQueue();
			} catch (err) {
				// 旧版 pi 无 clear_queue 或 RPC 失败：仍清本地队列（不阻塞用户操作）
				console.warn(
					`[agent-manager] clear_queue RPC 失败，兑底仅清本地队列 session=${sessionId}:`,
					err,
				);
			}
			handle.steerList = [];
			handle.followUpList = [];
			handle.sendGeneration++; // 准备中的 prompt 据此放弃发送（用户已清空）
			handle.queuePaused = false;
		}
		// handle 不存在（进程已回收，消息只在 WAL 里）同样要清，否则重启后照旧重投
		try {
			await clearPending(sessionId);
		} catch (e) {
			console.error(`[kernel] session ${sessionId} 清空 pending WAL 失败:`, e);
		}
		if (handle) this._emitLocalQueueUpdate(sessionId, handle);
	}

	/**
	 * 标记/清除会话的 transient 网络错误态。
	 * degraded=true 时，agent_settled 会跳过 followUp/steer drain（避免网络不可用时
	 * 自动发送排队消息再次失败），队列保留等用户重发恢复。
	 * degraded=false 在用户重发（_sendPromptNow）成功后自动清除，也可手动调用。
	 */
	markNetDegraded(sessionId: string, degraded: boolean): void {
		const handle = this.sessions.get(sessionId);
		if (!handle) return;
		handle.netDegraded = degraded;
	}

	/** 读取会话历史消息快照（session 不存在时返回空数组） */
	getMessages(sessionId: string): any[] {
		return this.sessions.get(sessionId)?.messages ?? [];
	}

	/** 查询会话元信息（projectId/agentName）；未注册返回 undefined */
	getSessionMeta(
		sessionId: string,
	): { projectId: string; agentName: AgentName } | undefined {
		const h = this.sessions.get(sessionId);
		return h
			? { projectId: h.meta.projectId, agentName: h.meta.agentName }
			: undefined;
	}

	/** 检查 session 是否正在运行（供外部判断 abort 时 agent 是否已启动） */
	isSessionStreaming(sessionId: string): boolean {
		return this.sessions.get(sessionId)?.busy ?? false;
	}

	/**
	 * 会话销毁时把子代理派发遥测追加到 WA_PI_DIR/subagent-telemetry.jsonl（fire-and-forget）。
	 *
	 * 正常路径：records 有内容 → 序列化每条记录 + session_summary → append 到 jsonl 文件。
	 *
	 * 边界情况：
	 *
	 * 1.【无记录时不落盘】records.length === 0 → 直接返回，不写入文件也不打印日志。
	 *    避免在 subagent-telemetry.jsonl 中产生空行或仅含 session_summary 的无效条目。
	 *    常见场景：从未派发过子代理的会话销毁时。
	 *
	 * 2.【异常状态仍落盘】records 有值但 summary.spawnCount === 0 时仍然序列化落盘，
	 *    不丢弃已收集的记录，保留调试线索。
	 *
	 * 3.【落盘失败静默吞错】appendFile 的 catch 为空函数，不阻塞会话拆除流程。
	 *
	 * 4.【快照非引用锁定】records 数组取的是调用瞬间的快照（const records），
	 *    不持有与 SubagentTelemetry 内部的引用锁——后续并发修改不影响已序列化的 lines。
	 *
	 * 5.【无记录时不打日志】空会话快速销毁时避免日志行泛滥。
	 */
	private _flushSubagentTelemetry(
		sessionId: string,
		handle: SessionHandle,
	): void {
		const records = handle.subagentTelemetry.records;
		// ── 边界：无记录时不落盘 ──
		// 没有派发过子代理的会话销毁时 records 为空。此时直接返回，不写入文件也不打印日志，
		// 避免在 subagent-telemetry.jsonl 中产生空行或仅含 session_summary 的无效条目。
		if (records.length === 0) return;
		const summary = handle.subagentTelemetry.summary;
		const lines = [
			...records.map((r) => JSON.stringify({ sessionId, ...r })),
			JSON.stringify({
				type: "session_summary",
				sessionId,
				ts: new Date().toISOString(),
				...summary,
			}),
		];
		console.log(
			`[telemetry] session ${sessionId.slice(0, 8)}: ${summary.spawnCount} 次派发，` +
				`成功率 ${(summary.successRate * 100).toFixed(0)}%，` +
				`估计节省父上下文 ${summary.totalSavingsTokensEst} tokens，` +
				`压缩率 ${summary.aggregateCompressionRatio.toFixed(2)}`,
		);
		void appendFile(
			join(WA_PI_DIR, "subagent-telemetry.jsonl"),
			lines.join("\n") + "\n",
			"utf8",
		).catch(() => {});
	}

	/** 拆除单个会话的内部资源（注销 bridge ctx + kill 进程 + 清临时文件与各 Map），不动 disposed 标记 */
	private _teardownSession(sessionId: string): void {
		// agent-browser 视图随会话销毁（防 daemon/Chrome 泄漏；失败不阻断拆除）
		void closeBrowserSession(this.agentBrowserBinary, sessionId);
		askRegistry.cancelAll(sessionId); // 拆除资源时作废 pending ask
		// 挂起的扩展对话必须以 cancelled 解决：否则 rpc-client 的 handleUiRequest
		// 永远不返回（进程已死无实际阻塞，但 registry 条目会泄漏）
		extUiRegistry.cancelAllForSession(sessionId);
		unregisterBridgeSession(sessionId);
		// tui-host 面板状态（帧缓存 + 输入队列）随会话销毁清掉：否则同一 sessionId
		// 重建/恢复时会补发已死进程的旧帧与陈旧输入
		tuiHostRegistry.clearSession(sessionId);
		const handle = this.sessions.get(sessionId);
		if (handle) {
			handle.disposed = true;
			this._flushSubagentTelemetry(sessionId, handle);
			// 拆除会话时级联中止在跑的子代理进程（防孤儿泄漏）
			for (const c of handle.subagentAborts) c.abort();
			handle.subagentAborts.clear();
			// dispose 是异步 kill，fire-and-forget（调用方多为同步拆除路径）。
			// 探活复查：dispose 返回后进程若仍存活（强杀未落地/竞态，事故实证：强杀
			// 后 31 秒 jsonl 仍有写入），延迟重试一次强杀。
			void handle.client
				.dispose()
				.catch(() => {})
				.finally(() => {
					const t = setTimeout(() => {
						if (!handle.client.isAlive()) return;
						console.warn(
							`[agent-manager] dispose 后 pi 进程仍存活，重试强杀 session=${sessionId}`,
						);
						void handle.client.dispose().catch(() => {});
					}, LIVENESS_RECHECK_DELAY_MS);
					(t as any).unref?.(); // 不阻塞进程退出
				});
			if (handle.promptFile) {
				void rm(handle.promptFile, { force: true }).catch(() => {});
			}
			if (handle.memorySnapshotFile) {
				void rm(handle.memorySnapshotFile, { force: true }).catch(() => {});
			}
		}
		this.sessions.delete(sessionId);
		this.dirty.delete(sessionId);
		this.skillDirty.delete(sessionId);
	}

	/**
	 * 查询会话是否正在处理中（agent_start 后 agent_settled 前）。
	 * @deprecated 仅保留为公开 API 兼容；GET /messages 的 isActive 请用
	 * isSessionActive（含冷启动 + prompt 排队语义）。本方法只查 handle.busy，
	 * 冷启动 + prompt 排队时返回 false 但 isActive 应为 true。
	 */
	isSessionBusy(sessionId: string): boolean {
		return this.sessions.get(sessionId)?.busy === true;
	}

	/**
	 * 判断会话对 GET /messages 应报告的 isActive。
	 * - 真正在处理中（handle.busy，agent_start 后 agent_settled 前）→ true
	 * - 冷启动中且 prompt 排队中（新建会话发送消息，等待 pi 进程就绪后即将 prompt）→ true
	 * - 冷启动中但无 prompt 排队（getCommands / prewarm 预热，打开历史会话仅查看）→ false
	 * - 会话已预热（handle 存在）但 prompt 排队中（_promptLocks 已 set、prompt() 尚未调用）：
	 *   starting.has=false 且 handle.busy=false → false；该窗口极短（锁内 I/O 后同微任务
	 *   批次调用 prompt），与 da7acb15 之前行为一致，无回归。
	 *
	 * 不能仅用 starting.has 判 busy：冷启动被多种场景共用，打开历史会话时
	 * getCommands 也会触发 ensureStarted，若视为 busy，前端 setActiveStatus(true)
	 * 会把 idle 会话误标 thinking 且无 agent 事件复位（一直转圈）——回归自 da7acb15。
	 */
	isSessionActive(sessionId: string, promptQueued: boolean): boolean {
		const handle = this.sessions.get(sessionId);
		if (handle?.busy === true || (handle?.promptPreparing ?? 0) > 0) return true;
		return this.starting.has(sessionId) && promptQueued;
	}

	/** 查询会话开始处理的时间戳，用于前端恢复思考计时 */
	getThinkingSince(sessionId: string): number | null {
		return this.sessions.get(sessionId)?.thinkingSince ?? null;
	}

	/**
	 * 获取会话 token 统计（pi get_session_stats 官方口径：全会话累计 + 当前上下文占用）。
	 * 仅当该会话已有存活 pi 进程时返回官方统计；无进程或查询失败返回 undefined，
	 * 调用方（ws-server session:stats）应降级为本地 jsonl 全量累计（computeSessionUsage）。
	 */
	async getSessionStats(sessionId: string): Promise<any | undefined> {
		const handle = this.sessions.get(sessionId);
		if (!handle?.client?.isAlive()) return undefined;
		try {
			return await handle.client.getSessionStats();
		} catch {
			return undefined;
		}
	}

	/** 会话 pi 进程是否存活（供预热前判断冷/热，决定是否广播 session:activated） */
	isSessionAlive(sessionId: string): boolean {
		return this.sessions.get(sessionId)?.client?.isAlive() ?? false;
	}

	/**
	 * 唤起后台任务回写通知命令（__!wa_pi_bg_notify）起一轮：桥接扩展在命令里向
	 * kernel 取暂存回写文本并注入定制消息。照 _reloadIfDirty 的安全检查：发 prompt
	 * 前先验证命令已注册，未注册返回 false（调用方回退 steer），避免把内部命令
	 * 当普通消息发给 LLM。任何异常 → console.warn 并 false（调用方回退）。
	 */
	async invokeBackgroundNotify(sessionId: string): Promise<boolean> {
		const handle = this.sessions.get(sessionId);
		if (!handle) return false;
		try {
			const { commands } = await handle.client.getCommands();
			const hasNotifyCmd = commands?.some(
				(c: any) => c.name === "__!wa_pi_bg_notify",
			);
			if (!hasNotifyCmd) return false;
			await handle.client.prompt("/__!wa_pi_bg_notify");
			return true;
		} catch (err) {
			console.warn(
				`[kernel] 会话 ${sessionId} 唤起后台任务通知命令失败:`,
				err,
			);
			return false;
		}
	}

	/** 重载当前会话配置：杀旧 pi 进程并用同一 agent 重建（技能/扩展变更生效） */
	async reloadSession(sessionId: string): Promise<void> {
		const handle = this.sessions.get(sessionId);
		// 无活跃进程（如只浏览历史未发消息）：先冷启动再重建
		if (!handle) {
			const { sessions } = await this.opts.projectStore.load();
			const se = sessions.find((s) => s.id === sessionId);
			if (!se) throw new KernelError("session.notFound", { sessionId });
			await this.ensureStarted(se.projectId, se.primaryAgent, sessionId);
		}
		const h = this.sessions.get(sessionId);
		if (!h) throw new KernelError("session.startFailed", { sessionId });
		await this.switchAgent(sessionId, h.meta.agentName);
	}

	/**
	 * 拉取当前会话可用的 slash 命令清单（来自 pi 运行时 get_commands）。
	 * 冷启动守卫同 reloadSession：无活跃进程时先 ensureStarted。
	 *
	 * 新会话页面场景：session 尚未在后端创建。此时不创建新 session（避免孤儿进程），
	 * 而是借用同 agent 已有活跃 session 的 pi 进程实时拉取命令（不缓存）。
	 * 若同 agent 无任何活跃进程，返回空数组——用户发送第一条消息后 session 被创建，
	 * 下次 / 菜单即会显示插件命令。
	 */
	async getCommands(
		sessionId: string,
		projectId?: string,
		agentName?: string,
	): Promise<CommandInfo[]> {
		// 1. 当前 session 已有活跃进程 → 直接取；dirty（扩展/技能变更待重建）则先重建再取，
		// 否则安装插件后 / 菜单与「附加命令」弹窗拿到的仍是旧进程的过期清单
		const handle = this.sessions.get(sessionId);
		if (handle?.client.isAlive()) {
			const h = await this._reloadIfDirty(sessionId, handle);
			return this._fetchCommands(h.client);
		}

		// 2. 当前 session 存在但进程未启动 → ensureStarted 后取
		const { sessions } = await this.opts.projectStore.load();
		const se = sessions.find((s) => s.id === sessionId);
		if (se) {
			await this.ensureStarted(se.projectId, se.primaryAgent, sessionId);
			const h = this.sessions.get(sessionId);
			if (h?.client.isAlive()) {
				return this._fetchCommands(h.client);
			}
			return [];
		}

		// 3. session 不存在（新会话页面）：借用任意活跃进程。
		// 跳过 dirty 进程（清单已过期）；无干净进程可借时重建首个空闲 dirty 进程再取。
		let dirtyCandidate: { id: string; handle: SessionHandle } | undefined;
		for (const [id, h] of this.sessions) {
			if (!h.client.isAlive()) continue;
			if (this.dirty.has(id) || this.skillDirty.has(id)) {
				dirtyCandidate ??= { id, handle: h };
				continue;
			}
			return this._fetchCommands(h.client);
		}
		if (dirtyCandidate && !dirtyCandidate.handle.busy) {
			const h = await this._reloadIfDirty(
				dirtyCandidate.id,
				dirtyCandidate.handle,
			);
			if (h.client.isAlive()) {
				return this._fetchCommands(h.client);
			}
		}

		// 4. 无进程可借但有 projectId+agentName：创建 session + 启动 pi 进程
		if (projectId && agentName) {
			// 默认工作区需要先创建 workdir 子目录（与 agent:prompt 行为一致）
			let createdAt: number | undefined;
			if (projectId === SYSTEM_PROJECT_ID) {
				createdAt = Date.now();
				await mkdir(join(SYSTEM_PROJECT_CWD, String(createdAt)), {
					recursive: true,
				});
			}
			await this.opts.projectStore.createSession({
				projectId,
				primaryAgent: agentName as AgentName,
				id: sessionId,
				// 兜底创建时还没有用户消息文本，留空占位；
				// 后续 agent:prompt 首次发送时会用消息内容填充标题。
				// placeholder 标记使该记录不进侧栏（loadActive 过滤），避免用户
				// 未发送就离开时留下「莫名其妙的空会话」；首次发消息时转正。
				title: "",
				createdAt,
				placeholder: true,
			});
			await this.ensureStarted(projectId, agentName as AgentName, sessionId);
			const h = this.sessions.get(sessionId);
			if (h?.client.isAlive()) {
				return this._fetchCommands(h.client);
			}
		}

		return [];
	}

	/**
	 * 从 pi 进程拉取命令清单：附加 packageName、合并插件开关状态后返回（不缓存）。
	 * enabled 合并对齐 extension:commands:list 的语义（kernel 侧统一，/ 菜单与插件页一致）：
	 * 有 packageName（extension 来源）→ 用 waPiCommandToggles 值（缺省 true：附加命令默认全部开启）；
	 * 无 packageName（prompt/builtin 等）→ 不附加 enabled（kernel 不填 → undefined，前端缺省 false）。
	 * 无 extensionManager（测试等场景）→ 保持原样。
	 */
	private async _fetchCommands(client: RpcClient): Promise<CommandInfo[]> {
		const { commands } = await client.getCommands();
		const cmds = attachPackageName((commands ?? []) as RawCommandInfo[]);
		if (!this.opts.extensionManager) return cmds;
		const toggles = await this.opts.extensionManager.getCommandToggles();
		return cmds.map((cmd) =>
			cmd.packageName
				? { ...cmd, enabled: toggles[cmd.packageName]?.[cmd.name] ?? true }
				: cmd,
		);
	}

	/** 清理单个会话：标记 disposed（防创建中被复用）+ 先温和停止再拆除资源。
	 *  opts.dropPending：会话被**删除**时传 true，排队消息再无归属，pending WAL 一并清掉
	 *  （否则重启后重投一个已删除会话的消息，且孤儿 WAL 会阻塞空闲回收）。
	 *  空闲回收/进程退出不传：排队消息属于用户，必须留给下次冷启动重投。 */
	async disposeSession(
		sessionId: string,
		opts?: { dropPending?: boolean },
	): Promise<void> {
		// 标记已被 dispose：若创建仍在进行中，_createSession 完成时会据此清理并放弃
		this.disposed.add(sessionId);
		// 预热占位回滚（与 _onProcessExit 崩溃路径同口径）：空闲回收 / 应用退出等主动关闭
		// 走本方法，而 _onProcessExit 对 disposed 的 handle 首行即 return，崩溃路径的回滚
		// 在这里永远不会触发 → 占位记录残留，被自动归档扫进回收站显示为空白行。
		// 故主动关闭时若仍是占位且从未写入消息文件，同样物理删除记录。
		// 必须在 abort/_teardownSession 之前取 handle：拆除后 handle 已从 Map 移除。
		const handle = this.sessions.get(sessionId);
		if (handle?.piSessionFile && !existsSync(handle.piSessionFile)) {
			await this.opts.projectStore.deleteSessionIfPlaceholder(sessionId);
		}
		// 删除前先温和停止。直接强杀有两个洞：
		// ① busy 会话被 SIGTERM 硬叔，pi 侧 agent loop 无机会收尾，
		//    且不合成 agent_end → 其他端/视图永远卡在思考态；
		// ② 冷启动窗口 proc 未就绪时 rpc-client.dispose() 开头的
		//    `if (!proc || !isAlive()) return` 直接返回 → 进程照常起来
		//    把排队任务跑完，成为 sessions Map 之外的孤儿继续消耗。
		// 复用 abort 的完整语义（中断当前轮 + 级联停子代理 + client.abort RPC +
		// 超时强杀兕底 + 合成 agent_end）。abort 超时路径已自行 _teardownSession，
		// 下方再调一次是幂等的（handle 已从 Map 移除时为 no-op）。
		// abort() 默认不限时（用户停止路径）；这里是内部清理（删除/回收/关闭），必须能收尾，
		// 故传入有限超时：超时仍强杀兜底，行为与此前一致。
		try {
			await this.abort(sessionId, {
				timeoutMs: this.opts.abortTimeoutMs ?? ABORT_RPC_TIMEOUT_MS,
			});
		} catch {
			/* abort 失败不阻塞拆除：_teardownSession 兜底杀进程 */
		}
		// 会话被删除：排队消息不再有归属，pending WAL 一并清掉
		if (opts?.dropPending) {
			try {
				await clearPending(sessionId);
			} catch (e) {
				console.error(
					`[kernel] session ${sessionId} 删除时清空 pending WAL 失败:`,
					e,
				);
			}
		}
		this._teardownSession(sessionId);
	}

	/** 清理所有会话（进程退出 / 测试 teardown 用） */
	async disposeAll(): Promise<void> {
		// MCP 工具清单延时刷新定时器：进程退出后不能再 spawn `pi mcp list`
		if (this.mcpToolRefreshTimer) {
			clearTimeout(this.mcpToolRefreshTimer);
			this.mcpToolRefreshTimer = null;
		}
		// 复制 keys 避免 disposeSession 修改 Map 时迭代异常
		for (const id of [...this.sessions.keys()]) {
			await this.disposeSession(id);
		}
	}

	/**
	 * 回收空闲会话的子进程：lastActiveAt 超过阈值且非 busy 的会话调 disposeSession。
	 * busy 会话跳过（_teardownSession 不检查 busy、不先 abort，强杀会丢失正在跑的工具/
	 * 排队消息），留待 agent_settled 后下一轮回收。dispose 只杀进程、保留会话记录与 jsonl
	 * 历史，用户再点开时 ensureStarted 从 jsonl 冷启动恢复。
	 * 返回被回收的 sessionId 列表，供调用方记日志。
	 */
	async reapIdleSessions(thresholdMs: number = IDLE_REAP_THRESHOLD_MS): Promise<string[]> {
		const now = Date.now();
		const reaped: string[] = [];
		// 复制 keys：disposeSession 会改 sessions Map，避免迭代异常
		for (const id of [...this.sessions.keys()]) {
			const handle = this.sessions.get(id);
			if (!handle) continue;
			// 正在思考/跑工具/准备发送的会话绝不回收，留到下一轮
			if (handle.busy || handle.promptPreparing > 0) continue;
			// 有未投递 pending 消息的会话不回收：WAL 虽保证消息不丢，但回收会把重投
			// 拖到下次冷启动，且无谓放大「回收-重生」交接窗口（2026-10-08 事故前提）
			if (
				await listPending(id)
					.then((entries) => entries.length > 0)
					.catch(() => false)
			)
				continue;
			if (now - handle.lastActiveAt > thresholdMs) {
				await this.disposeSession(id);
				console.log(
					`[agent-manager] 空闲回收 session=${id} 空闲 ${now - handle.lastActiveAt}ms`,
				);
				reaped.push(id);
			}
		}
		return reaped;
	}

	/**
	 * 把模型字符串解析成 provider + modelId。
	 * 常规形式 "provider/modelId"（按第一个 "/" 拆分，modelId 允许含 "/"）。
	 * 无 "/" 时经 pi 的 get_available_models 模糊匹配（兼容旧数据里的裸 modelId）。
	 */
	private async _resolveModel(
		client: RpcClient,
		pattern: string,
	): Promise<{ provider: string; modelId: string }> {
		const slash = pattern.indexOf("/");
		if (slash > 0) {
			return {
				provider: pattern.slice(0, slash),
				modelId: pattern.slice(slash + 1),
			};
		}
		try {
			const data = await client.command({ type: "get_available_models" });
			const models: Array<{ id: string; provider: string }> = data?.models ?? [];
			const exact = models.find((m) => m.id === pattern);
			if (exact) return { provider: exact.provider, modelId: exact.id };
			const ci = models.find((m) => m.id.toLowerCase() === pattern.toLowerCase());
			if (ci) return { provider: ci.provider, modelId: ci.id };
		} catch {
			/* 查询失败走下面的错误 */
		}
		throw new KernelError("model.parseFailed", { pattern });
	}
}

/**
 * spawn 取值优先级链（规格 §6.3）：决定委派 spawn 子代理时使用的 model/thinking。
 * 卡片级显式覆盖（taskModel/taskThinking，@ 智能体直达委派）最高优先；其次是
 * 会话级委派覆盖（delegateModel/delegateThinking）；null=跟随（未设置/显式重置，
 * 任务 1 的 prompt 写入路径保证句柄上只有 null 或具体值）。
 * - 内置 subagent：model/thinking 依次 task → delegate → override → current → null；
 * - 命名 agent：model 走 task → delegate → agentConfig.model → currentModel → null；
 *   thinking 只走 task → delegate → agentConfig.thinking → null（不回退 currentThinking，
 *   与改造前 cfg.thinking 单值行为一致，见规格 §6.3 行为变更标注）。
 * 调用级 tasks[].thinking/model 已统一作为本函数入参走链，不再另行后置覆盖。
 */
export function resolveSpawnTargets(input: {
	isNamedAgent: boolean;
	override?: { model?: string | null; thinking?: ThinkingLevel | null } | null; // subagent-overrides.json
	agentConfig?: { model?: string | null; thinking?: ThinkingLevel | null } | null; // 命名 agent frontmatter
	currentModel: string | null;
	currentThinking: ThinkingLevel | null;
	delegateModel: string | null; // 会话级委派覆盖，null=跟随
	delegateThinking: ThinkingLevel | null;
	taskModel?: string | null; // 卡片级显式 model（最高优先），null/缺省=不覆盖
	taskThinking?: ThinkingLevel | null; // 卡片级显式 thinking（最高优先），null/缺省=不覆盖
}): { model: string | null; thinking: ThinkingLevel | null } {
	const {
		isNamedAgent,
		override,
		agentConfig,
		currentModel,
		currentThinking,
		delegateModel,
		delegateThinking,
		taskModel,
		taskThinking,
	} = input;
	if (isNamedAgent) {
		// 命名 agent：thinking 不回退 currentThinking（钉住现状，不回归）
		return {
			model:
				taskModel ?? delegateModel ?? agentConfig?.model ?? currentModel ?? null,
			thinking:
				taskThinking ?? delegateThinking ?? agentConfig?.thinking ?? null,
		};
	}
	// 内置 subagent：无 override 时跟随主会话当前 model/thinking
	return {
		model:
			taskModel ?? delegateModel ?? override?.model ?? currentModel ?? null,
		thinking:
			taskThinking ?? delegateThinking ?? override?.thinking ?? currentThinking ?? null,
	};
}

/** thinking level 映射：default→medium（交给 pi 的 clampThinkingLevel 按模型能力钳制：
 *  支持思考→中等强度，不支持→off）、disabled→off、max→xhigh，其余透传。
 *  注意 medium 档已从 ThinkingLevel 移除（由 default 取代），这里不再特判它；
 *  万一有遗留值传进来，透传给 pi 也是同样的 medium 语义，无需额外分支。 */
function mapThinkingLevel(thinking: string): string {
	if (thinking === "default") return "medium";
	if (thinking === "disabled") return "off";
	if (thinking === "max") return "xhigh";
	return thinking;
}

/** pi RPC prompt 命令的图片内容块（与 @earendil-works/pi-ai ImageContent 同形）。
 *  data 为 base64，pi 侧会组装为 user content 的 image part 并转成
 *  { type: "image_url", image_url: { url: "data:<mimeType>;base64,<data>" } }。 */
export interface ImageContent {
	type: "image";
	mimeType: string;
	data: string;
}

/** 支持内联发送的图片扩展名 → mime 映射（与 pi detectSupportedImageMimeTypeFromFile 对齐） */
const IMAGE_MIME_BY_EXT: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	bmp: "image/bmp",
	svg: "image/svg+xml",
	ico: "image/x-icon",
};

/** 原始图片字节上限：单张超出则跳过内联（仅保留 @路径 文本引用）。
 *  3.5MB 原始 ≈ 4.67MB base64，对齐业界最严的 Anthropic 5MB base64 限制（pi 生态用 4.5MB 留余量）。 */
const MAX_IMAGE_INLINE_BYTES = 3.5 * 1024 * 1024;

/** 单次请求图片累计字节上限：超出部分回退为附件（@路径 引用），避免 RPC payload 过大（≈10MB base64 13.3MB）。 */
const MAX_TOTAL_IMAGE_INLINE_BYTES = 10 * 1024 * 1024;

/** 压缩目标的图片字节上限：超过单张上限的图尝试用 bun:image 压缩到 ≤ 此值再内联（对应「大图压到 3M 一张」需求）。 */
const MAX_IMAGE_COMPRESS_BYTES = 3 * 1024 * 1024;

/** 压缩尝试的原始图片大小上限：超过此值不压缩（超大图压缩无谓消耗 CPU）、直接降级为附件。 */
const MAX_IMAGE_COMPRESS_SOURCE_BYTES = 30 * 1024 * 1024;

/**
 * 用 bun:image 把图片压缩到 ≤ targetBytes（原始字节）。
 * 策略：缩尺寸优先——视觉模型通常把输入图缩到 ~1024px 处理，发送超过 4K 的分辨率
 * 既慢也无增益。因此先把宽缩小到 ≤ MAX_COMPRESS_TARGET_WIDTH，再 webp 编码（质量 85）。
 * 若仍超目标，逐级降质量 + 进一步缩小（每次 ×0.7），最多 MAX_COMPRESS_ITERATIONS 轮。
 * 失败（非位图/解码失败/始终超标）返回 null。只对 byte 级位图有效；
 * svg/ico 等矢量/图标不适合 webp 压缩，由调用方前置排除。
 */
async function compressImageToSize(
	buf: Uint8Array,
	targetBytes: number,
): Promise<{ content: ImageContent; bytes: number } | null> {
	const MAX_COMPRESS_ITERATIONS = 6; // 最多 6 轮（质量 + 缩尺寸），保证收敛不卡死
	const MAX_COMPRESS_TARGET_WIDTH = 4096; // 压缩后最大宽度：压倒 4K 内（视觉识别绰绰有余）；超过编码既慢又无增益
	const qualities = [85, 70, 60];
	let image: Bun.Image;
	try {
		image = new Bun.Image(buf);
	} catch {
		return null;
	}
	// 每轮都先缩到 ≤ MAX_COMPRESS_TARGET_WIDTH，再 webp 编码——对原始大图直接 webp
	// 编码既慢且体积常超标（视觉模型通常把图缩到 ~1024px 处理，发 4K 已足够）。
	// 注意 Bun.Image 是链式 pipeline：resize()/webp() 返回同一对象，bytes()/metadata() 才是 await terminal。
	let w: number;
	try {
		const meta = await image.metadata();
		w = meta.width;
	} catch {
		return null;
	}
	let scale = 1;
	for (let i = 0; i < MAX_COMPRESS_ITERATIONS; i++) {
		const quality = qualities[Math.min(i, qualities.length - 1)];
		// 第 0 轮缩到 min(原宽, 4096)，后续轮按 scale 等比缩小（每次 ×0.7），fit inside 不拉伸
		const targetW = Math.max(
			1,
			Math.round(Math.min(w, MAX_COMPRESS_TARGET_WIDTH) * scale),
		);
		try {
			const out = await image
				.resize(targetW, 66, { fit: "inside", withoutEnlargement: true })
				.webp({ quality })
				.bytes();
			if (out.length <= targetBytes) {
				return {
					content: {
						type: "image",
						mimeType: "image/webp",
						data: Buffer.from(out).toString("base64"),
					},
					bytes: out.length,
				};
			}
		} catch {
			return null;
		}
		scale *= 0.7;
	}
	return null;
}

/** 读取图片文件并转为 pi ImageContent（base64）。非图片扩展名/读取失败/超大时返回 null，不阻塞发送。
 *  maxBytes 为单张允许的最大原始字节数（调用方取「单张上限」与「累计剩余预算」的较小值）。
 *  超过单张上限但 ≤ 30MB 的图先尝试压缩到 ≤ maxBytes（webp）再内联；压缩失败/超 30MB/预算过小则降级为附件。 */
async function readImageContent(
	path: string,
	maxBytes: number,
): Promise<{ content: ImageContent; bytes: number } | null> {
	try {
		const st = await stat(path);
		if (!st.isFile() || st.size <= 0) {
			return null;
		}
		const ext = extname(path).slice(1).toLowerCase();
		const mimeType = IMAGE_MIME_BY_EXT[ext];
		if (!mimeType) return null;
		const buf = await readFile(path);
		// 源大小在允许范围内 → 直接内联（现状不变）
		if (st.size <= maxBytes) {
			return {
				content: { type: "image", mimeType, data: buf.toString("base64") },
				bytes: st.size,
			};
		}
		// 超单张上限：仅对位图（png/jpg/jpeg/gif/webp/bmp）尝试压缩；svg/ico 为矢量/图标不压缩。
		// 源大小 ≤ 30MB 且 maxBytes ≥ 1MB（预算过小强行压缩会毁图）才值得压缩。
		if (
			st.size <= MAX_IMAGE_COMPRESS_SOURCE_BYTES &&
			maxBytes >= 1 * 1024 * 1024 &&
			mimeType !== "image/svg+xml" &&
			mimeType !== "image/x-icon"
		) {
			const compressed = await compressImageToSize(
				buf,
				Math.min(maxBytes, MAX_IMAGE_COMPRESS_BYTES),
			);
			if (compressed) return compressed;
		}
		// 压缩失败或不应压缩 → 降级为附件（返回 null，文本保留 @路径 引用）
		return null;
	} catch {
		return null;
	}
}

/** 构建 prompt 最终文本。snippet 直接内联；文件统一用绝对路径 path: 引用（不依赖 cwd 解析）；图片额外读取为 ImageContent 供多模态发送。 */
interface PromptContent {
	text: string;
	images: ImageContent[];
}

async function buildPromptContent(
	text: string,
	attachments: AttachmentRef[],
): Promise<PromptContent> {
	const textParts: string[] = [];
	const fileRefs: string[] = [];
	const images: ImageContent[] = [];
	let usedBytes = 0; // 已内联图片累计原始字节数（预算控制）

	for (const a of attachments) {
		if (a.kind === "snippet") {
			textParts.push(`[片段: ${a.name}]\n${a.content}`);
		} else if (a.kind === "image") {
			const ref = a.path.replace(/\\/g, "/");
			fileRefs.push(`path:${ref}`);
			// 图片同时作为多模态 content part 发给 pi：
			// - 单张超过 MAX_IMAGE_INLINE_BYTES（对齐业界最严 Anthropic 5MB base64）→ 不内联
			// - 累计超过 MAX_TOTAL_IMAGE_INLINE_BYTES → 超出部分不内联
			// - 读取失败/非图片扩展名 → 不内联
			// 以上均降级为纯文本 @路径 引用，不阻塞发送。
			const remaining = MAX_TOTAL_IMAGE_INLINE_BYTES - usedBytes;
			if (remaining > 0) {
				const img = await readImageContent(
					a.path,
					Math.min(MAX_IMAGE_INLINE_BYTES, remaining),
				);
				if (img) {
					images.push(img.content);
					usedBytes += img.bytes;
				}
			}
		} else {
			const ref = a.path.replace(/\\/g, "/");
			fileRefs.push(`path:${ref}`);
		}
	}

	textParts.push(text);

	if (fileRefs.length > 0) {
		const refsText = `[${fileRefs.join(",\n")}]`;
		textParts.push(`Attachments:\n${refsText}`);
	}

	return { text: textParts.join("\n\n"), images };
}

/**
 * 构造注入系统提示词的记忆快照：全局段 + 当前项目段各渲染一次（摘要文档渲染）。
 * 只读——agent 写记忆走 bridge 回调的记忆工具，全局记忆由用户经 UI 维护。
 * 只注入 memory_docs 摘要文档（画像/备注/项目摘要），execution 与知识条目不进注入、
 * 走 memory_search 按需检索。两段都空时返回空串（调用方据此整段不注入）；
 * 拼接后总量由 buildInjection 兑底 ≤ INJECTION_MAX_CHARS（global 段优先全保），
 * 检索提示行只在最终末尾出现一次。
 */
async function buildMemorySnapshot(
	waPiDir: string,
	projectCwd: string,
): Promise<string> {
	const db = openMemoryDb(waPiDir);
	const parts: string[] = [];
	const globalSnap = renderCurationSnapshot(db, {
		scope: "global",
		projectId: null,
	});
	if (globalSnap) parts.push(globalSnap);
	// 项目身份走登记表（稳定 id）：移动/改名可接回，默认工作区所有会话共用一份记忆
	const projectId = resolveProjectKey(db, projectCwd, {
		defaultWorkspaceDir: SYSTEM_PROJECT_CWD,
	});
	if (projectId) {
		const projectSnap = renderCurationSnapshot(db, {
			scope: "project",
			projectId,
		});
		if (projectSnap) parts.push(projectSnap);
	}
	// 拼接层统一追加检索提示（恰好一次），并对拼接后总量做兑底（global 优先全保，
	// INJECTION_MAX_CHARS 适用于拼接后总量而非单段）
	return buildInjection(parts);
}

/**
 * 打开会话记忆上下文（SQLite DAO + 项目标识）。
 * openMemoryDb 会同步 mkdir + 建表，而会话创建路径在 SQLite 迁移前不做任何记忆 I/O
 * （旧 markdown store 是惰性构造），所以这里必须兜底：
 * 记忆库打不开只降级记忆功能，绝不阻断会话创建。
 */
export function tryOpenMemoryCtx(
	waPiDir: string,
	cwd: string,
): MemoryToolContext | null {
	try {
		const dao = new MemoryDao(openMemoryDb(waPiDir));
		return {
			dao,
			projectId: resolveProjectKey(dao.db, cwd, {
				defaultWorkspaceDir: SYSTEM_PROJECT_CWD,
			}),
		};
	} catch (err) {
		console.error("[kernel] 记忆库不可用，本次会话的记忆功能已降级:", err);
		return null;
	}
}

/**
 * 记忆库不可用时的占位上下文（只为满足 makeDefaultBridgeContext 的类型）。
 * memory_* 已在 handleTool 里被前置拦下并回错误，这个空 DAO 不会被读到；
 * 万一将来有代码绕过拦截，它会报 SQL 错误而不是静默丢数据。
 */
function unavailableMemoryCtx(): MemoryToolContext {
	return { dao: new MemoryDao(new Database(":memory:")), projectId: null };
}

/**
 * 解析所有已启用的技能（项目级目录 → 内置 → 扩展包）。
 * pi 的默认技能发现已关闭（--no-skills），必须显式传入全部技能路径。
 * 项目目录排在数组最前，故 --skill 顺序为项目在前，pi 侧同名时项目技能胜出。
 *
 * @param projectSkillsDir 该会话所属项目的技能目录（<project.cwd>/.pi/skills）
 */
async function resolveEnabledSkills(
	skillManager: SkillManager | undefined,
	extensionManager?: ExtensionManager,
	projectSkillsDir?: string,
): Promise<SkillInfo[]> {
	if (!skillManager) return [];

	const extSkillPaths = extensionManager
		? await extensionManager.getEnabledExtensionSkillPaths()
		: [];

	const projects = projectSkillsDir
		? [{ id: "", name: "", dir: projectSkillsDir }]
		: [];
	const { skills } = await skillManager.scan({
		projects,
		extensionSkillPaths: extSkillPaths,
	});

	return skills;
}

/**
 * 读取 pi 会话文件首行记录的工作目录（pi resume 时校验的就是它）。
 * jsonl 可能很大，流式只读首行；文件不存在/解析失败/无 cwd 字段一律返回 null（不阻断 spawn）。
 */
export async function readStoredSessionCwd(
	piSessionFile: string,
): Promise<string | null> {
	try {
		const rl = createInterface({
			input: createReadStream(piSessionFile, { encoding: "utf8" }),
			crlfDelay: Infinity,
		});
		for await (const line of rl) {
			rl.close();
			try {
				const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
				return typeof cwd === "string" && cwd ? cwd : null;
			} catch {
				return null;
			}
		}
		return null;
	} catch {
		return null;
	}
}
