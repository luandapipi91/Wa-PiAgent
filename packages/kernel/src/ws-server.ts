import type {
	WSClientEvent,
	WSServerEvent,
	TokenUsageSummary,
	ScheduledTask,
} from "@wa-pi/shared";
import {
	WS_PORT,
	SYSTEM_PROJECT_ID,
	SYSTEM_PROJECT_CWD,
	resolveSessionCwd,
	sanitizeOpenEnv,
	WA_PI_DIR,
	toKernelPayload,
	validateDelegationRequest,
} from "@wa-pi/shared";
import type { DirEntry } from "@wa-pi/shared";
import type { ConfigStore } from "./config-store";
import type { ProjectStore } from "./project-store";
import type { AgentManager } from "./agent-manager";
import { isBenignStartFailure } from "./start-failure-policy";
import type { ProviderStore } from "./provider-store";
import type { SkillManager } from "./skill-manager";
import type { ExtensionManager } from "./extension-manager";
import type { MemoryStore } from "./memory-store";
import { McpFile, projectMcpPath } from "./mcp-file";
import { McpToolDescriptionIndex } from "./mcp-tool-descriptions";
import { createMcpHandlers, createMcpRoutes } from "./routes/mcp";
import type { McpHandlers } from "./routes/mcp";
import { resolvePiCliPath, resolvePiRuntime } from "./rpc-client";
import { testProviderConnection } from "./provider-test";
import {
	loadRetrySettings,
	saveRetrySettings,
	loadHttpIdleTimeoutMs,
	loadKnowledgeRerankSettings,
	saveKnowledgeRerankSettings,
	saveHttpIdleTimeoutMs,
	DEFAULT_HTTP_IDLE_TIMEOUT_MS,
} from "./settings-store";
import {
	ensureProviderExtensionRegistered,
	resolveProviderBaseUrl,
} from "./provider-extension";
import { getAllCatalogModels, getProviderDisplayName, isOAuthOnlyProvider, providerSupportsOAuth } from "./pi-catalog";
import {
	readdir,
	readFile,
	mkdir,
	writeFile,
	copyFile,
	stat,
} from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { spawn } from "node:child_process";
import {
	extname,
	basename,
	dirname,
	join,
	resolve,
	sep,
	isAbsolute,
} from "node:path";
import { makeDefaultAgentConfig } from "./agent-md";
import { askRegistry } from "./ask-registry";
import { extUiRegistry } from "./ext-ui-registry";
import {
	setTuiHostBroadcast,
	tuiHostRegistry,
	type TuiHostFrame,
} from "./tui-host-registry";
import {
	getBridgeSession,
	handleBridgeRequest,
	handleBridgeStream,
	handleBackgroundResultsRequest,
	isBridgeStreamTool,
	verifyBridgeToken,
} from "./bridge-registry";
import {
	appendChunk,
	finalizeRecording,
	discardRecording,
} from "./recording-store";
import { SseBus } from "./sse-bus";
import { checkPreviewable, getMimeType } from "./fs-preview";
import { locateElement } from "./preview-locate";
import {
	injectInspectScript,
	PREVIEW_PARSE_MAX_BYTES,
} from "./preview-inspect";
import { HttpRouter } from "./http-router";
import { registerProjectSessionRoutes } from "./routes/projects-sessions";
import { registerChatRoutes } from "./routes/chat";
import { registerFsRoutes } from "./routes/fs";
import { registerAgentRoutes } from "./routes/agents";
import { registerProviderRoutes } from "./routes/providers";
import { registerVersionHistoryRoutes } from "./routes/version-history";
import { getRemoteVersionHistory } from "./version-history";
import { registerSkillRoutes } from "./routes/skills";
import { collectProjectSkillSources } from "./skill-sources";
import { registerExtensionRoutes } from "./routes/extensions";
import { registerMemoryRoutes } from "./routes/memory";
import { registerKnowledgeRoutes } from "./routes/knowledge";
import { runIndex, getKbFailures, clearKbFailures, type EmbedFn } from "./knowledge/indexer";
import { scanFolder, scanFolderAsync } from "./knowledge/scan";
import {
	rememberPreview,
	evaluatePreviewPlan,
	peekPreviewPlan,
} from "./knowledge/preview-plans";
import type { KbContext, KbWatchController, WatchKbOptions } from "./knowledge/index";
import { watchKb } from "./knowledge/watcher";
import type { KnowledgeStore } from "./knowledge/store";
import type { KbProgressEvent } from "@wa-pi/shared";
import { registerSettingsRoutes } from "./routes/settings";
import { registerChannelRoutes } from "./routes/channels";
import { createShareRoutes } from "./routes/share";
import { registerContactRoutes } from "./routes/contacts";
import { ChannelConflictError } from "./channel-manager";
import { registerFileRoutes } from "./routes/files";
import { createSchedulerRoutes } from "./routes/scheduler";
import { buildPurgeDeps, buildResetContextInput, purgeTaskContext } from "./scheduler-context";
import { createGitRoutes } from "./routes/git";
import { registerBackgroundTaskRoutes } from "./routes/background-tasks";
import type { FolderTaskStore } from "./scheduler-task-store";
import type { TaskScheduler } from "./scheduler";
import { readSessionHistory, computeSessionUsage } from "./session-history";
import { listPresets, getPreset, createAgentFromPreset } from "./preset-store";
import { KernelError } from "./kernel-error";
import { findConflictsFor, probeCommandPackages } from "./extension-probe";
import { LoginManager } from "./provider-login";
import { FileCredentialStore } from "./provider-auth-store";
import { loadAuthStatuses, readOAuthAccess } from "./provider-status";

/**
 * 统一错误兑底：KernelError 转结构化载荷（code/params/detail），前端按
 * kernelMsg 字典渲染；普通 Error（未迁移模块）走原 message 通道，行为不变。
 * extra 用于透传调用点已有的附加字段（如 sessionId），KernelError 分支同样保留。
 */
function replyError(
	reply: (p: any) => void,
	err: unknown,
	extra?: Record<string, unknown>,
) {
	const payload = toKernelPayload(err);
	if (payload)
		reply({
			type: "error",
			// message 保留 err.message（KernelError 的 message 即 code），
			// 兑底老前端渲染路径；新前端优先 code/params/detail
			message: err instanceof Error ? err.message : String(err),
			code: payload.code,
			params: payload.params,
			detail: payload.detail,
			...extra,
		});
	else
		reply({
			type: "error",
			message: err instanceof Error ? err.message : String(err),
			...extra,
		});
}

/**
 * 引导失败的人话原因：pi 的「已 processing」给出可操作提示，其他错误保留截断原文。
 * 字典通过 {{reason}} 插值，避免界面只剩「引导失败」四个字（无法区分等一等 vs 改配置）。
 */
function describeSteerFailure(raw: string): string {
	const text = raw.trim();
	if (/already processing/i.test(text)) {
		return "智能体仍在处理上一条消息，请稍后重试";
	}
	if (!text) return "未知原因";
	return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

/** 展开路径开头的 ~ 为 HOME 目录（Node.js 不自动展开 shell ~ 约定） */
function expandTilde(p: string): string {
	if (p.startsWith("~")) {
		return p.replace(/^~/, homedir());
	}
	return p;
}

/** 知识库同判归一：realpath 后比较（symlink、尾斜杠等不同写法实为同一目录）；realpath 失败退回原值 */
function kbPathReal(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

/** 在目录下递归搜索指定文件名，返回第一个匹配的绝对路径（深度最浅优先） */
async function findFileByBasename(
	root: string,
	name: string,
): Promise<string | null> {
	try {
		const entries = await readdir(root, { recursive: true });
		const matches = entries
			.filter((e) => basename(e) === name)
			.sort((a, b) => a.split(sep).length - b.split(sep).length);
		if (matches.length === 1) return join(root, matches[0]);
	} catch {
		/* 目录不可读则跳过 */
	}
	return null;
}

/** 把 URL 路径解析成 staticDir 下的文件路径；未知/越权路径回退 index.html（SPA）。 */
export function resolveStaticPath(urlPath: string, staticDir: string): string {
	const clean = urlPath.split("?")[0].split("#")[0];
	// 只允许纯资产形 /a/b.c；其余（含 .. 、空、根、未知深路径）回退首页
	if (!/^\/[A-Za-z0-9_@\-./]+\.[A-Za-z0-9]+$/.test(clean))
		return `${staticDir}/index.html`;
	if (clean.includes("..")) return `${staticDir}/index.html`;
	return `${staticDir}${clean}`;
}

export type PreviewPathResult =
	| { ok: true; path: string }
	| { ok: false; reason: "forbidden" | "notfound" };

/**
 * 解析 /preview/<rootEnc>/<relpath...> 为磁盘真实绝对路径（防穿越）。
 * V1 静态浏览语义：只允许浏览项目根目录内的文件。
 * 第一段是 encodeURIComponent 后的根目录绝对路径，剩余段是相对路径。
 * root（realpath 后）必须落在某项目 cwd（同样 realpath 后）内，
 * 否则 forbidden——防止客户端指定任意绝对路径根（如 /etc）读取主机任意文件。
 * HTTP 入口因 WHATWG URL 规范化到不了 `..` 段，本检查防护直接调用方与防御纵深。
 * 越权/非法 → forbidden；文件/根目录不存在 → notfound。
 */
export function resolvePreviewPath(
	urlPath: string,
	projects: { cwd: string }[],
): PreviewPathResult {
	const prefix = "/preview/";
	if (!urlPath.startsWith(prefix)) return { ok: false, reason: "forbidden" };
	const rest = urlPath.slice(prefix.length);
	const slash = rest.indexOf("/");
	const rootEnc = slash === -1 ? rest : rest.slice(0, slash);
	const rel = slash === -1 ? "" : rest.slice(slash + 1);
	if (!rel) return { ok: false, reason: "forbidden" }; // V1 只支持文件
	let root: string;
	try {
		root = decodeURIComponent(rootEnc);
	} catch {
		return { ok: false, reason: "forbidden" };
	}
	if (!isAbsolute(root)) return { ok: false, reason: "forbidden" };
	// rel 是文件名（可含中文/空格/#/? 等），同样需要解码才能映射到磁盘；解码失败（非法 % 序列）→ forbidden。
	let relPath: string;
	try {
		relPath = decodeURIComponent(rel);
	} catch {
		return { ok: false, reason: "forbidden" };
	}
	// 解码后可能拼出多层路径（%2F→/、%2E%2E→..），由下方 realpath + allowlist 双重校验兑底，不会越权。
	const candidate = join(root, relPath);
	let realRoot: string;
	try {
		realRoot = realpathSync(root);
	} catch {
		return { ok: false, reason: "notfound" };
	}
	// allowlist：realRoot 必须等于某项目 cwd（同样 realpath 后）或其子目录。
	// 双方都 realpath 后比较，避免 symlink 绕过；项目目录不存在则跳过该项目。
	let allowed = false;
	for (const p of projects) {
		if (!p.cwd) continue;
		let projectReal: string;
		try {
			projectReal = realpathSync(p.cwd);
		} catch {
			continue;
		}
		if (realRoot === projectReal || realRoot.startsWith(projectReal + sep)) {
			allowed = true;
			break;
		}
	}
	if (!allowed) return { ok: false, reason: "forbidden" };
	let realCandidate: string;
	try {
		realCandidate = realpathSync(candidate);
	} catch {
		return { ok: false, reason: "notfound" };
	}
	if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) {
		return { ok: false, reason: "forbidden" };
	}
	return { ok: true, path: realCandidate };
}

export type PathInProjectsResult =
	| { kind: "exists"; path: string }
	| { kind: "missing" }
	| { kind: "forbidden" };

/**
 * 绝对路径项目内校验（/api/preview-locate 用，与 resolvePreviewPath 同一 allowlist 口径）：
 * - realpath 后落在某项目 cwd（同样 realpath 后）内 → exists（附 realpath）；
 * - 文件本身不存在（realpath 失败）时改判父目录：父目录 realpath 后落在项目内 → missing
 *   （区分"项目内但文件不存在"，让路由能回 404 而非一刀切 403）；
 * - 其余（非绝对路径、父目录也不存在、落在项目外）→ forbidden。
 * symlink 逃逸防护口径不变：所有比较都基于 realpath 结果。
 */
export function isPathInProjects(
	absPath: string,
	projects: { cwd: string }[],
): PathInProjectsResult {
	if (!isAbsolute(absPath)) return { kind: "forbidden" };
	let real: string;
	let missing = false;
	try {
		real = realpathSync(absPath);
	} catch {
		// 文件不存在：realpath 其父目录判定项目归属
		try {
			real = realpathSync(dirname(absPath));
		} catch {
			return { kind: "forbidden" };
		}
		missing = true;
	}
	for (const p of projects) {
		if (!p.cwd) continue;
		let projectReal: string;
		try {
			projectReal = realpathSync(p.cwd);
		} catch {
			continue;
		}
		if (real === projectReal || real.startsWith(projectReal + sep)) {
			return missing ? { kind: "missing" } : { kind: "exists", path: real };
		}
	}
	return { kind: "forbidden" };
}

/**
 * 解析 /file?path=<abs>：白名单为「项目工作区内任意文件」（.wa-pi/uploads 是自然子集）。
 * realpath 后前缀必须落在某项目 cwd（同样 realpath）内——防 ../ 穿越、项目外绝对路径与
 * 符号链接逃逸；文件不存在（realpath 失败）一律拒绝。判定复用 isPathInProjects，
 * 与 /preview、/api/preview-locate 同一 allowlist 口径。
 */
export function resolveMediaFile(
	url: URL,
	projects: { cwd: string }[],
): string | null {
	const raw = url.searchParams.get("path");
	if (!raw) return null;
	const r = isPathInProjects(resolve(raw), projects);
	return r.kind === "exists" ? r.path : null;
}

/** 在项目目录下生成不重复的文件路径；仅保留文件名并拒绝 `.` / `..`，防止路径穿越。 */
export async function uniquePath(dir: string, name: string): Promise<string> {
	let safe = basename(name).replace(/[\\/]/g, "_") || "upload";
	if (safe === "." || safe === "..") safe = "upload";
	const candidate = join(dir, safe);
	if (!existsSync(candidate)) return candidate;
	const ext = extname(safe);
	const stem = basename(safe, ext);
	let i = 1;
	while (true) {
		const next = join(dir, `${stem} (${i})${ext}`);
		if (!existsSync(next)) return next;
		i++;
	}
}

/**
 * 从 fs:upload / fs:copy / fs:recording 等事件解析本次操作的 cwd。
 *
 * - 普通项目会话 / 未带 sessionId → 返回 project.cwd（行为不变）
 * - 默认工作区会话 + sessionId → 用 resolveSessionCwd 推导 ~/.pi/agent/workdir/<createdAt>/
 *
 * 携带 sessionId 但 session 实体不存在时降级返回 project.cwd（保守地与旧调用方一致）。
 */
export async function resolveCwdForFsRequest(
	projectStore: ProjectStore,
	projectId: string,
	sessionId?: string,
): Promise<string> {
	const { projects, sessions } = await projectStore.load();
	const project = projects.find((p) => p.id === projectId);
	if (!project) throw new KernelError("project.notFound", { id: projectId });
	if (!project.cwd)
		throw new KernelError("project.cwdMissing", {
			name: project.name ?? projectId,
		});
	if (!sessionId) return project.cwd;
	const session = sessions.find((s) => s.id === sessionId);
	if (!session) return project.cwd; // session 不存在 → 降级，保持向后兼容
	return resolveSessionCwd(session, project);
}

export async function searchFiles(
	root: string,
	query: string,
	showHidden: boolean,
	maxResults: number,
	maxDepth: number,
	onlyDirs: boolean = false,
	onMatch?: (m: DirEntry) => void,
	shouldStop?: () => boolean,
	skipDirs?: string[],
): Promise<{ matches: DirEntry[]; truncated: boolean }> {
	const lowerQuery = query.toLowerCase();
	const matches: DirEntry[] = [];
	const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
	const visited = new Set<string>();

	while (queue.length > 0 && matches.length < maxResults) {
		if (shouldStop?.()) break;
		const { dir, depth } = queue.shift()!;
		if (depth > maxDepth) continue;
		if (visited.has(dir)) continue;
		visited.add(dir);

		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			continue;
		}

		for (const entry of entries) {
			if (matches.length >= maxResults) break;
			if (!showHidden && entry.name.startsWith(".")) continue;
			// 被跳过的目录：既不下钻也不作为结果返回
			if (skipDirs && skipDirs.includes(entry.name)) continue;

			const fullPath = join(dir, entry.name);
			const isDir = entry.isDirectory();
			if (entry.name.toLowerCase().includes(lowerQuery)) {
				if (!onlyDirs || isDir) {
					const match = { name: entry.name, isDir, path: fullPath };
					matches.push(match);
					onMatch?.(match);
				}
			}
			if (isDir && !entry.isSymbolicLink()) {
				queue.push({ dir: fullPath, depth: depth + 1 });
			}
		}
	}

	return { matches, truncated: matches.length >= maxResults };
}

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50MB
/**
 * tui-host 输入订阅流的心跳间隔（与 bridge 流式路径一致）。
 * 必要性：Bun idleTimeout=255s 会掐断静默长连接（实测：静默 >idleTimeout 直接 ECONNRESET），
 * 而面板安静时输入流可以持续几分钟无数据；ping 无业务含义，扩展侧收到就丢（host.ts 的 handleInput）。
 */
const TUI_SUBSCRIBE_HEARTBEAT_MS = 15_000;
const activeSearches = new Set<string>();

export interface WSServerOpts {
	configStore: ConfigStore;
	projectStore: ProjectStore;
	providerStore: ProviderStore;
	skillManager: SkillManager;
	extensionManager: ExtensionManager;
	memoryStore: MemoryStore;
	/**
	 * MCP 配置读写（唯一写入者，规格 §7/F15）。缺省按 <WA_PI_DIR>/mcp.json + 项目的
	 * <cwd>/.pi/mcp.json 自建（测试可注入 tmpdir 实例）。
	 * 运行状态不走这里：那是 AgentManager 持有的按 cwd McpAdmin（全域唯一读取者）。
	 */
	mcpFile?: McpFile;
	agentManager: AgentManager;
	/**
	 * 知识库登记库（knowledge.db）。缺省惰性解析 agentManager 的共享实例
	 * （同一实例——删库回调才触发）；测试注入 tmpdir 实例。
	 */
	knowledgeStore?: KnowledgeStore;
	/**
	 * 知识库嵌入函数（测试注入 fake 绕开真实模型）。缺省用真实 embedDocuments。
	 */
	kbEmbedFn?: EmbedFn;
	/**
	 * 知识库文件监听参数（测试注入加速 pollIntervalMs/debounceMs）。缺省 60s 轮询 + 2s 防抖。
	 */
	kbWatchOpts?: WatchKbOptions;
	/**
	 * 知识库扫描函数（测试注入计数/故障复现；缺省 scanFolderAsync）。
	 * 只影响 preview / create 比对两个低频交互路径，与索主管线同用异步扫描（不阻塞事件循环）。
	 */
	kbScanFolder?: typeof scanFolder;
	/** IM 渠道机器人管理器（Task 8 注入真实实例；测试/未启用时为 null，相关 case 走降级路径） */
	channelManager: import("./channel-manager").ChannelManager | null;
	/**
	 * 后台任务管理器（任务 3 起透传，任务 5 在 WS 命令层消费：background_start/status/cancel）。
	 * 本任务只在 opts 上声明，WSServer 实现不读它。
	 */
	backgroundTasks?: import("./background-tasks").BackgroundTaskManager;
	dataDir?: string;
	/** provider-extension.ts 输出目录（测试注入临时目录，避免覆盖真实 GENERATED_DIR） */
	generatedDir?: string;
	/** 测试钩子：bridge 流式响应被消费方取消（断连）时回调，生产环境不传 */
	onBridgeStreamCancel?: () => void;
	/** 会话正文搜索服务（index.ts 构造后注入；缺省时 session:search 返回 501） */
	sessionSearch?: import("./session-search/service").SessionSearchService;
	/**
	 * 内置记忆整理任务服务（index.ts 构造后注入；记忆库打不开时不注册，
	 * memory:curation:* / memory:docs / memory:notes / memory:timeline 降级 501）。
	 * 提示词只读：本服务只暴露 getReadonlyPrompts，无任何写路径；内置任务不可删除。
	 */
	curationService?: import("./memory/curation/service").MemoryCurationService;
	port?: number;
	staticDir?: string;
}

/**
 * 归一化 pi get_session_stats 的 contextUsage 字段（版本差异：
 * 新版本 tokens/contextWindow/percent，旧版本 used/total/ratio），
 * 统一输出前端使用的 { used, total, ratio }。
 */
function normalizeContextUsage(
	cu: any,
): { used: number; total: number; ratio: number } | null {
	if (!cu || typeof cu !== "object") return null;
	const used = cu.used ?? cu.tokens;
	const total = cu.total ?? cu.contextWindow;
	if (typeof used !== "number" || typeof total !== "number" || total <= 0) {
		return null;
	}
	const ratio =
		cu.ratio ??
		(typeof cu.percent === "number" ? cu.percent / 100 : used / total);
	return { used, total, ratio };
}

/** pi tokens 字段（可选/缺 total）归一化为完整 TokenUsageSummary */
export function toTokenSummary(t: any): TokenUsageSummary {
	const input = t?.input ?? 0;
	const output = t?.output ?? 0;
	const cacheRead = t?.cacheRead ?? 0;
	const cacheWrite = t?.cacheWrite ?? 0;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		total: t?.total ?? input + output + cacheRead + cacheWrite,
	};
}

/**
 * 合并主代理用量与子代理累计：返回平铺合计 + main/subagent 拆分。
 * session:stats 的降级路径（jsonl 扫描拆分）走这里。
 */
export function mergeTokenUsage(
	main: TokenUsageSummary,
	subagent?: TokenUsageSummary,
): TokenUsageSummary & {
	main: TokenUsageSummary;
	subagent: TokenUsageSummary;
} {
	const sub = subagent ?? {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		total: 0,
	};
	return {
		input: main.input + sub.input,
		output: main.output + sub.output,
		cacheRead: main.cacheRead + sub.cacheRead,
		cacheWrite: main.cacheWrite + sub.cacheWrite,
		total: main.total + sub.total,
		main,
		subagent: sub,
	};
}

/**
 * 官方路径拆分：pi tokens 已含子代理消耗（toolResult.usage），
 * main = 合计 − 子代理（逐项 clamp ≥0，防御旧 jsonl 无 toolResult.usage 的会话）。
 */
export function splitOfficialTokens(
	total: TokenUsageSummary,
	subagent?: TokenUsageSummary,
): TokenUsageSummary & {
	main: TokenUsageSummary;
	subagent: TokenUsageSummary;
} {
	const sub = subagent ?? {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		total: 0,
	};
	const clamp = (n: number) => Math.max(0, n);
	return {
		...total,
		main: {
			input: clamp(total.input - sub.input),
			output: clamp(total.output - sub.output),
			cacheRead: clamp(total.cacheRead - sub.cacheRead),
			cacheWrite: clamp(total.cacheWrite - sub.cacheWrite),
			total: clamp(total.total - sub.total),
		},
		subagent: sub,
	};
}

export class WSServer {
	actualPort = 0;
	private server: any;
	private sseBus = new SseBus();
	private router = new HttpRouter();
	private sseHeartbeat: ReturnType<typeof setInterval> | null = null;
	/** 定时任务调度器（后续任务注入实例；null 时路由 CRUD 仍可用，仅跳过 cron 同步） */
	private scheduler: TaskScheduler | null = null;
	/** provider 登录会话（OAuth）；事件走 SSE 广播 */
	private loginManager!: LoginManager;
	private _promptLocks = new Map<string, Promise<void>>();
	private _abortVersions = new Map<string, number>();
	private _pendingAbortOnStart = new Set<string>(); // abort 时 agent 未启动则标记，agent_start 时执行 // abort 时递增，旧链 handler 版本不匹配则跳过
	/**
	 * MCP 域业务处理器（rest 与 ws 两条入口共用一份实现，避免逻辑漂移）。
	 * 在 {@link registerRoutes} 里装配：它依赖已注入的 opts.mcpFile / agentManager。
	 */
	private mcpHandlers!: McpHandlers;
	/**
	 * MCP 工具描述索引（注册名 → 服务器官方 description）：工具清单泄一时带上简介。
	 * 与 mcpHandlers 一同在 {@link registerRoutes} 里装配，复用同一个 mcpFile 实例
	 * （全局作用域：agentDir / cwd 均用 WA_PI_DIR 口径）。
	 */
	private mcpToolDescriptions!: McpToolDescriptionIndex;
	/**
	 * 知识库运行登记：kbId → { watch: 文件监听控制器, abort: 手动索引取消控制器 }。
	 * 同一时刻一个库只有一轮索引在跑（runIndex 重入防护基于 job 行，watcher 触发会
	 * 防抖等待手动完成），abort 与 watch.indexing 至多一个为真。
	 * watch 生命周期：ready 收尾 / autoWatch 开 / restore 恢复时 attach；delete /
	 * autoWatch 关 / stopAll 时 detach（最终审查修复：运行期创建的库此前永不监听）。
	 */
	private kbRuns = new Map<string, { watch: KbWatchController | null; abort: AbortController | null }>();

	/**
	 * 知识库登记库解析：opts 注入优先（测试），缺省用 agentManager 的共享实例——
	 * 同一实例，路由删库才能触发 agent-manager 里注册的 onKbDeleted 悬挂绑定清理。
	 * 惰性解析（每请求）：registerRoutes 在构造器里跑，此时 index.ts 的真实
	 * agentManager 尚未回填（占位 any），建连失败也只在该次请求报错不阻断启动。
	 */
	private kbStore(): KnowledgeStore {
		return this.opts.knowledgeStore ?? this.opts.agentManager.getKnowledgeStore();
	}

	/** 知识库运行上下文：sse 直接走 SSE 总线广播（knowledge:progress） */
	private kbContext(): KbContext {
		const store = this.kbStore();
		return { store, waPiDir: store.waPiDir, sse: (evt: KbProgressEvent) => this.broadcast(evt) };
	}

	/** 取运行登记条目（无则建空条目挂入——abort/watch 字段随后各自赋值） */
	private kbRunsEntry(kbId: string): { watch: KbWatchController | null; abort: AbortController | null } {
		let entry = this.kbRuns.get(kbId);
		if (!entry) {
			entry = { watch: null, abort: null };
			this.kbRuns.set(kbId, entry);
		}
		return entry;
	}

	/**
	 * 给 autoWatch 开且 ready 的库挂文件监听并登记（幂等：已挂跳过，不重启轮询基线）。
	 * 三个调用点：索引 ready 收尾 / PUT autoWatch=true / restore 恢复（后者走 kbWatchRegister）。
	 * 守卫挡住不满足条件的调用（delete 竞态下 getKb 为 null、error/scanning、autoWatch 关）。
	 */
	private kbWatchAttach(kbId: string): void {
		const kb = this.kbStore().getKb(kbId);
		if (!kb || !kb.autoWatch || kb.status !== "ready") return;
		const entry = this.kbRunsEntry(kbId);
		if (entry.watch) return;
		// embedFn 透传 kbEmbedFn（watcher 缺省 indexFn 只认 opts.embedFn，不传会走真实模型）；
		// kbWatchOpts 显式字段（测试注入 poll/debounce）优先覆盖
		entry.watch = watchKb(this.kbContext(), kbId, {
			embedFn: this.opts.kbEmbedFn,
			...this.opts.kbWatchOpts,
		});
	}

	/** 拆文件监听并清登记（delete / PUT autoWatch=false 共用）；无监听也无手动索引时移除条目 */
	private kbWatchDetach(kbId: string): void {
		const entry = this.kbRuns.get(kbId);
		if (!entry) return;
		entry.watch?.stop();
		entry.watch = null;
		if (!entry.abort) this.kbRuns.delete(kbId);
	}

	/** index.ts restoreWatchers 恢复挂上的 watcher 登记进同一张运行表（幂等：旧监听先拆） */
	kbWatchRegister(kbId: string, controller: KbWatchController): void {
		const entry = this.kbRunsEntry(kbId);
		entry.watch?.stop();
		entry.watch = controller;
	}

	/** 停全部文件监听并清登记表（kernel shutdown/stop 双路共用） */
	kbWatchStopAll(): void {
		for (const entry of this.kbRuns.values()) entry.watch?.stop();
		this.kbRuns.clear();
	}

	/**
	 * 异步触发一轮索引：不阻塞 HTTP/WS 响应（控制者裁决），进度经 ctx.sse 广播 SSE。
	 * 失败已由 indexer 落库（status=error）并广播，这里只防 unhandled rejection；
	 * controller 存入 kbRuns 供 cancel 端点中止，收尾自清。
	 */
	private startKbIndex(kbId: string): void {
		const controller = new AbortController();
		const entry = this.kbRunsEntry(kbId);
		entry.abort = controller;
		void runIndex(this.kbContext(), kbId, this.opts.kbEmbedFn, controller.signal)
			.catch((err) => {
				console.warn(`[kernel] 知识库索引失败 (kbId=${kbId}):`, err);
			})
			.finally(() => {
				if (entry.abort === controller) entry.abort = null;
				// 索引成功收尾（ready）且 autoWatch 开 → 挂文件监听（最终审查修复：运行期创建的库
				// 此前永不监听，自动更新主流程失效）。取消/delete/error 场景由 kbWatchAttach 内部
				// 状态守卫挡住不挂（delete 竞态 getKb 为 null → 不挂）。
				this.kbWatchAttach(kbId);
			});
	}

	constructor(private opts: WSServerOpts) {
		// tui-host registry 是模块级单例（agent-manager 的会话销毁路径也要用它），
		// 这里注入它的 SSE 出口——与 index.ts 的 crashBroadcast 同为「先建后注入」模式。
		setTuiHostBroadcast((sessionId, event) =>
			this.broadcastTuiHostEvent(sessionId, event),
		);
		// 登录会话：凭证写 auth.json（与 ProviderStore 同目录），事件直接走 SSE 广播。
		// 登录实现惰加载（见 provider-login.ts）：不进 kernel 启动关键路径。
		this.loginManager = new LoginManager({
			emit: (e) => this.broadcast(e),
			store: new FileCredentialStore(join(WA_PI_DIR, "auth.json")),
			authStatus: async (slug) => (await loadAuthStatuses())[slug] ?? {
				provider: slug,
				kind: "oauth" as const,
				configured: true,
			},
		});
		this.registerRoutes();
	}

	/** 注入定时任务调度器实例（index.ts 在 AgentManager/ChannelManager 就绪后调用） */
	setScheduler(scheduler: TaskScheduler): void {
		this.scheduler = scheduler;
	}

	// 广播给所有客户端（AgentManager.onEvent 在 index.ts 里直接调此方法）
	// 去 WS 化后只走 SSE 事件总线。
	broadcast(e: WSServerEvent): void {
		// abort 时 agent 未启动则标记 pending，agent_start 广播前拦截并执行 abort
		if (e.type === "sdk:event" && (e.event as any)?.type === "agent_start") {
			const sid = (e as any).sessionId;
			if (this._pendingAbortOnStart.has(sid)) {
				this._pendingAbortOnStart.delete(sid);
				console.log(
					`[ws-server] PENDING abort EXEC on agent_start sessionId=${sid}`,
				);
				this.opts.agentManager.abort(sid).catch(() => {});
				this._abortVersions.set(sid, (this._abortVersions.get(sid) ?? 0) + 1);
				return; // 不广播 agent_start，直接 abort
			}
		}
		this.sseBus.broadcast(e.type, e);
	}

	/**
	 * tui-host 面板事件出口（registry 的 broadcast 依赖）：按会话上下文包成 sdk:event 信封，
	 * 与 /bridge/file-changes 同一条路径。会话未注册（进程已拆）时丢弃。
	 */
	private broadcastTuiHostEvent(
		sessionId: string,
		event: Record<string, unknown>,
	): void {
		const meta = this.opts.agentManager.getSessionMeta(sessionId);
		if (!meta) return;
		this.broadcast({
			type: "sdk:event",
			projectId: meta.projectId,
			sessionId,
			agentName: meta.agentName,
			// extension_tui_* / extension_widget 帧此处按原样透传（与 file_changes 同款桥接）
			event: event as any,
		});
	}

	/**
	 * 广播当前活跃项目/会话列表（projects:list）。
	 * 统一封装 loadActive + broadcast——过滤已软删除会话，供各 handler 写操作后刷新侧栏。
	 * 公开方法：index.ts 的 archiveStaleSessions/purgeOldTrashSessions 定时任务也调用。
	 */
	async broadcastProjectsList(): Promise<void> {
		const data = await this.opts.projectStore.loadActive();
		this.broadcast({
			type: "projects:list",
			projects: data.projects,
			sessions: data.sessions,
		});
	}

	/**
	 * REST 适配器：复用 handle() 业务逻辑（不改 case），把 WS 请求/响应语义映射到 HTTP。
	 * - reply 中的 progress 帧 → SSE 总线（带 requestId/id，前端按 id 过滤）
	 * - responseTypes 之外的 reply → SSE 总线（广播语义，如 session:echo_user / extension:changed）
	 * - 其余最后一个 reply → HTTP 响应体；无 reply（fire-and-forget）→ 200 {ok:true}
	 * - {type:"error"} reply → 400 {error, ...原字段}；reply 携带 status 字段时按其映射（如 409 冲突）
	 */
	async callApi(
		event: WSClientEvent,
		opts?: { responseTypes?: string[] },
	): Promise<Response> {
		const kept: WSServerEvent[] = [];
		await this.handle(event, (e) => {
			const t = (e as any).type as string;
			if (
				t.includes("progress") ||
				(opts?.responseTypes && !opts.responseTypes.includes(t))
			) {
				this.broadcast(e);
				return;
			}
			kept.push(e);
		});
		const last = kept[kept.length - 1];
		if (!last) return Response.json({ ok: true });
		if (last.type === "error") {
			const { type: _t, message, status, ...rest } = last as any;
			const code = typeof status === "number" ? status : 400;
			return Response.json({ ...rest, error: message }, { status: code });
		}
		for (const e of kept.slice(0, -1)) this.broadcast(e);
		return Response.json(last);
	}

	/** 注册全部 REST 路由（按域分组到 routes/<domain>.ts，与 WSClientEvent 一一对应） */
	private registerRoutes(): void {
		const callApi = (e: WSClientEvent, o?: { responseTypes?: string[] }) =>
			this.callApi(e, o);
		const ctx = {
			projectStore: this.opts.projectStore,
			markAllDirty: () => this.opts.agentManager.markAllDirty(),
			backgroundTasks: this.opts.backgroundTasks,
		};
		registerProjectSessionRoutes(this.router, callApi, ctx);
		registerChatRoutes(this.router, callApi, ctx);
		registerFsRoutes(this.router, callApi, ctx);
		registerAgentRoutes(this.router, callApi, ctx);
		registerProviderRoutes(this.router, callApi, ctx);
		registerVersionHistoryRoutes(this.router, callApi, ctx);
		registerSkillRoutes(this.router, callApi, ctx);
		registerExtensionRoutes(this.router, callApi, ctx);
		registerMemoryRoutes(this.router, callApi, ctx);
		registerKnowledgeRoutes(this.router, callApi, ctx);
		// MCP 域：数据来源是 McpFile（配置，唯一写入者）+ AgentManager 按 cwd 持有的 McpAdmin
		// （状态，唯一读取者，规格 §7）。两套入口（REST/WS）共用同一份 handlers，不各自实现一遍。
		const mcpFile =
			this.opts.mcpFile ??
			new McpFile({
				globalPath: join(WA_PI_DIR, "mcp.json"),
				projectPathFor: async (projectId) =>
					projectMcpPath(
						await resolveCwdForFsRequest(this.opts.projectStore, projectId),
					),
			});
		const mcpDeps = {
			mcpFile,
			// 无 projectId = 全局作用域，cwd 用数据目录（`pi mcp list` 的全局配置就在那里）
			cwdForProject: (projectId?: string) =>
				projectId
					? resolveCwdForFsRequest(this.opts.projectStore, projectId)
					: Promise.resolve(WA_PI_DIR),
			adminForCwd: (cwd: string) => this.opts.agentManager.mcpAdminForCwd(cwd),
			invalidateCaches: () => this.opts.agentManager.invalidateMcpCaches(),
			broadcast: (e: WSServerEvent) => this.broadcast(e),
			// 登录 / 登出子进程：与 McpAdmin、会话进程同源地解析 runtime/cliPath（不另起一套）；
			// agentDir = WA_PI_DIR，与 pi 自己的 PI_CODING_AGENT_DIR 一致——凭据 mcp-auth.json
			// 就在那里，登录态（F19）与登出的删除都得看同一个目录。
			piSpawn: {
				runtime: resolvePiRuntime(),
				cliPath: resolvePiCliPath(),
				agentDir: WA_PI_DIR,
			},
		};
		this.mcpHandlers = createMcpHandlers(mcpDeps);
		// 工具描述晒探：与 McpFile 同实例（配置读取只需 list），描述缓存自己带 TTL
		this.mcpToolDescriptions = new McpToolDescriptionIndex({
			mcpFile,
			agentDir: WA_PI_DIR,
			cwd: WA_PI_DIR,
		});
		createMcpRoutes(mcpDeps)(this.router, callApi, ctx);
		registerSettingsRoutes(this.router, callApi, ctx);
		registerChannelRoutes(this.router, callApi, ctx);
		registerContactRoutes(this.router, callApi, ctx);
		registerFileRoutes(this.router, callApi, ctx);
		// Git 分支管理路由：状态改变端点成功后经 broadcast 推送 git:changed
		createGitRoutes((e) => this.broadcast(e))(this.router, callApi, ctx);
		// 后台任务路由：数据源是 BackgroundTaskManager（任务 3 起透传）；
		// 未注入时不注册（相关端点 404，由前端按能力降级）
		if (this.opts.backgroundTasks) {
			registerBackgroundTaskRoutes({ tasks: this.opts.backgroundTasks })(
				this.router,
				callApi,
				ctx,
			);
		}

		// 产物分享路由：工作区目录为本地事实源；token 与 channel 均由 handler 内
		// 每次读取最新分享设置（保存后无需重启），注册处不传死值。
		createShareRoutes(
			this.router,
			{
				token: "",
				// 上传/部署进度经 SSE 广播给前端进度条
				broadcast: (e) => this.broadcast(e),
			},
			join(WA_PI_DIR, "share-workspace"),
		);

		// 定时任务路由改由 setSchedulerStore() 延迟注册：
		// 数据源是文件夹存储（Task 6 装配），构造期 store 尚不存在
	}

	/**
	 * 注入定时任务文件夹存储并注册 scheduler REST 路由。
	 * index.ts 在调度器装配时调用（晚于构造器，可能晚于 start()——
	 * router.handle 按请求分发，补注册立即生效）。
	 */
	setSchedulerStore(store: FolderTaskStore): void {
		const callApi = (e: WSClientEvent, o?: { responseTypes?: string[] }) =>
			this.callApi(e, o);
		const ctx = {
			projectStore: this.opts.projectStore,
			markAllDirty: () => this.opts.agentManager.markAllDirty(),
		};
		// 任务变更（CRUD 落盘后）：重挂调度 + 广播刷新；onResetContext 里复用
		const onTaskChanged = (task: ScheduledTask) => {
			// 调度注册失败（cron 非法等）不让已落盘的 CRUD 返回 500：
			// 记日志 + 广播 error 事件让前端感知，任务本身已保存
			try {
				this.scheduler?.scheduleTask(task);
			} catch (err) {
				console.warn(
					`[scheduler] 任务 ${task.id}（${task.name}）调度注册失败:`,
					err,
				);
				this.broadcast({
					type: "scheduled-task:error",
					taskId: task.id,
					error: err instanceof Error ? err.message : String(err),
				});
			}
			// 任务变更后广播通知前端刷新列表
			this.broadcast({ type: "scheduled-tasks:changed" });
		};
		// 删除任务 / 清空上下文时连带清理历史执行会话（进程 → 转录文件 → 会话记录）
		const purgeTaskSessions = (taskId: string) =>
			purgeTaskContext(
				buildPurgeDeps({
					projectStore: this.opts.projectStore,
					agentManager: this.opts.agentManager,
					getScheduler: () => this.scheduler ?? undefined,
				}),
				taskId,
			);
		// 定时任务路由：直接读写文件夹存储，不走 callApi 适配器
		const schedulerRoutes = createSchedulerRoutes(
			store,
			onTaskChanged,
			async (taskId) => {
				// 先摘调度（在飞执行不再被 cron 拉起），再清理历史会话：
				// 清理失败只警告——删除动作本身已完成，不能因此给前端 500
				this.scheduler?.cancelTask(taskId);
				try {
					await purgeTaskSessions(taskId);
				} catch (err) {
					console.warn(
						`[scheduler] 删除任务 ${taskId} 时清理历史会话失败:`,
						err,
					);
				}
				// 任务变更后广播通知前端刷新列表
				this.broadcast({ type: "scheduled-tasks:changed" });
			},
			async (taskId) => {
				// 立即执行：委托 scheduler 执行（返回时 running 记录已落盘）
				if (!this.scheduler) throw new Error("调度器尚未就绪");
				const record = await this.scheduler.runTaskNow(taskId);
				return { record };
			},
			async (taskId) => {
				// 取消执行：无在飞执行时对账悬空状态（应用重启后卡住的「执行中」）
				if (!this.scheduler) throw new Error("调度器尚未就绪");
				return this.scheduler.cancelRun(taskId);
			},
			async (taskId) => {
				// 清空上下文：删历史会话 → 全字段重写任务（contextEpoch +1 开启新代际）
				const found = await store.findById(taskId);
				if (!found)
					throw new KernelError("scheduler.taskNotFound", { taskId });
				// 先摘调度：防止清空窗口内旧 cron 用旧代际起跑
				this.scheduler?.cancelTask(taskId);
				try {
					await purgeTaskSessions(taskId);
				} catch (err) {
					// 与 DELETE 路径同口径：清理尽力而为，不能阻止 epoch 递增（否则会再次续接旧会话）
					console.warn(
						`[scheduler] 清空任务 ${taskId} 的上下文时清理历史会话失败:`,
						err,
					);
				}
				// 全字段写回（字段清单锁死在 buildResetContextInput，漏一项就清空用户配置），
				// projectId 兜底到文件归属项目
				const task = await store.update(
					taskId,
					buildResetContextInput(
						found.task,
						found.task.projectId ?? found.projectId,
					),
				);
				if (!task)
					throw new KernelError("scheduler.taskNotFound", { taskId });
				onTaskChanged(task);
				return task;
			},
		);
		schedulerRoutes(this.router, callApi, ctx);
	}

	async start(): Promise<void> {
		// 内置 agent-browser 条目：启动时物化（缺了补、被改则纠正；enabled 保留）
		await this.mcpHandlers.ensureBuiltin();
		this.server = Bun.serve({
			// 单用户桌面应用：REST 全量无鉴权，只监听回环。不指定 hostname 时 Bun
			// 绑 0.0.0.0，同网段任意设备可直接读写文件/会话内容。
			hostname: "127.0.0.1",
			port: this.opts.port ?? WS_PORT,
			// Bun 默认 10s 空闲断连，SSE 长连接会被杀；放宽到 255s（心跳 30s 保活）
			idleTimeout: 255,
			fetch: async (req) => {
				let url: URL;
				try {
					url = new URL(req.url);
				} catch {
					return new Response("Invalid URL", { status: 400 });
				}
				// SSE 事件总线：所有 kernel→前端推送经此一条流广播（去 WS 化）
				if (url.pathname === "/api/events") {
					const bus = this.sseBus;
					let write: ((chunk: string) => void) | null = null;
					const stream = new ReadableStream<Uint8Array>({
						start: (controller) => {
							const enc = new TextEncoder();
							write = (chunk) => controller.enqueue(enc.encode(chunk));
							// 首帧注释：触发响应头冲刷（Bun 流式响应需首包才开始下发），
							// EventSource 收到注释帧忽略、但会立即进入 open 状态
							write(": connected\n\n");
							bus.add(write);
						},
						cancel: () => {
							if (write) bus.remove(write);
						},
					});
					return new Response(stream, {
						headers: {
							"content-type": "text/event-stream",
							"cache-control": "no-cache",
							connection: "keep-alive",
						},
					});
				}
				// /api/preview-locate 必须在下方 /api/ 统一分发之前注册：
				// HttpRouter 未命中会立即回 404，放在分发之后该分支永远不可达
				if (url.pathname === "/api/preview-locate") {
					if (req.method !== "GET")
						return new Response("Method Not Allowed", { status: 405 });
					const path = url.searchParams.get("path");
					const selector = url.searchParams.get("selector");
					if (!path || !selector) {
						return Response.json({ error: "bad_request" }, { status: 400 });
					}
					// 仅支持 html 文件定位（locateElement 按 html 行结构解析）
					if (!/\.html?$/i.test(path)) {
						return Response.json({ error: "bad_request" }, { status: 400 });
					}
					const { projects } = await this.opts.projectStore.load();
					const r = isPathInProjects(path, projects);
					if (r.kind === "forbidden")
						return Response.json({ error: "forbidden" }, { status: 403 });
					if (r.kind === "missing")
						return Response.json({ error: "not_found" }, { status: 404 });
					const file = Bun.file(r.path);
					// 大文件护栏：>10MB 不整读入内存做正则定位，直接降级 nulls（前端按无行号 chip 处理）
					if (file.size > PREVIEW_PARSE_MAX_BYTES) {
						return Response.json({ startLine: null, endLine: null });
					}
					const loc = locateElement(await file.text(), selector);
					return Response.json({
						startLine: loc?.startLine ?? null,
						endLine: loc?.endLine ?? null,
					});
				}
				// REST API（去 WS 化：复用 handle() 业务逻辑的适配器路由）
				if (url.pathname.startsWith("/api/")) {
					const res = await this.router.handle(req);
					return res ?? Response.json({ error: "not_found" }, { status: 404 });
				}
				// pi 进程内 bridge 扩展在 before_agent_start 拉取宿主委派结果（一次性消费：取走即清）。
				// GET /bridge/host-delegation?sessionId=<id>[&toolCallId=<id>]，头 x-bridge-token：<token>
				//   坏 token → 401 { ok:false, error:"bad_token" }；会话未注册 → 404 { ok:false, error:"unknown_session" }
				//   成功 → { ok:true, message: HostDelegationCustomMessage | null }（无挂起时 message 为 null）
				if (url.pathname === "/bridge/host-delegation") {
					if (req.method !== "GET")
						return new Response("Method Not Allowed", { status: 405 });
					const token = req.headers.get("x-bridge-token") ?? "";
					if (!verifyBridgeToken(token))
						return Response.json(
							{ ok: false, error: "bad_token" },
							{ status: 401 },
						);
					const sessionId = url.searchParams.get("sessionId") ?? "";
					if (typeof sessionId !== "string" || !sessionId)
						return Response.json(
							{ ok: false, error: "invalid_body" },
							{ status: 400 },
						);
					const ctx = getBridgeSession(sessionId);
					if (!ctx)
						return Response.json(
							{ ok: false, error: "unknown_session" },
							{ status: 404 },
						);
					// toolCallId 可选：传了则必须与 pending.details.toolCallId 相等才返回
					const toolCallId = url.searchParams.get("toolCallId") ?? undefined;
					const message =
						ctx.takeHostDelegation?.(toolCallId ?? undefined) ?? null;
					return Response.json({ ok: true, message }, { status: 200 });
				}
				// pi 进程内 bridge 扩展的宿主工具回调（RPC 架构下 customTools 的替代）
				if (url.pathname === "/bridge/tool") {
					if (req.method !== "POST")
						return new Response("Method Not Allowed", { status: 405 });
					let body: unknown;
					try {
						body = await req.json();
					} catch {
						return Response.json({ error: "invalid_json" }, { status: 400 });
					}
					// 诊断：记录每次宿主工具调用（崩溃定位——看最后调的工具）
					const toolName = (body as any)?.tool;
					if (toolName) console.log(`[kernel] bridge tool: ${toolName}`);

					// 流式分支：delegate/fleet/ask_user_question 返回 NDJSON 流（边执行边 enqueue，立即返回 Response）；
					// 其余工具走旧同步 JSON。
					if (isBridgeStreamTool(toolName)) {
						const enc = new TextEncoder();
						let controllerRef: ReadableStreamDefaultController<Uint8Array> | null =
							null;
						// 消费方中断（如「停止消息」导致 pi 侧 abort fetch）后 Bun 会 cancel 本流，
						// 此后 enqueue/close 都会抛 "Controller is already closed"。子代理可能仍在
						// 跑并继续产出 progress，必须用 closed 标记 + try 防护切断后续写入，
						// 否则同步 throw 沿子代理 stdout 回调链冒泡成 unhandledRejection 内核异常。
						let closed = false;
						const onStreamCancel = this.opts.onBridgeStreamCancel;
						// 消费方断连时中止 kernel 侧正在执行的 delegate/fleet：
						// cancel() 是唯一可靠的断连感知点（Bun 流式响应在客户端 abort 时触发 cancel）
						const streamAbort = new AbortController();
						const stream = new ReadableStream<Uint8Array>({
							start(controller) {
								controllerRef = controller;
							},
							cancel() {
								closed = true;
								controllerRef = null;
								// 客户端断连 → 中止子代理执行（防孤儿子代理跑满 30min settle 超时）
								streamAbort.abort();
								// 测试钩子：通知调用方服务端已感知断连（确定性等待用）
								onStreamCancel?.();
							},
						});
						const writeLine = (line: string) => {
							if (closed || !controllerRef) return;
							try {
								controllerRef.enqueue(enc.encode(line));
							} catch {
								closed = true;
								controllerRef = null;
							}
						};
						const closeStream = () => {
							if (closed) return;
							closed = true;
							try {
								controllerRef?.close();
							} catch {
								/* 已关闭 */
							}
							controllerRef = null;
						};
						// 关键时序：不 await，后台执行。立即 return Response 让消费方拿到响应头
						// （满足 headersTimeout），handleBridgeStream 边跑边 enqueue 进度帧
						// （消费方边读边收到，重置 bodyTimeout，避免 undici idle 空闲断连）。
						void handleBridgeStream(body, writeLine, {
							signal: streamAbort.signal,
						})
							.then((r) => {
								if (r) {
									// 流式工具返回了非 null：说明 handleBridgeStream 在写帧前
									// 因 token / body / session 校验失败而提前 return（返回 BridgeResponse）。
									// HTTP 已恒为 200，把错误合成成 final 帧 enqueue，保持 NDJSON
									// 协议一致（消费方读 final 帧 ok=false 即知出错）。
									const frame = {
										type: "final" as const,
										tool: toolName,
										toolCallId: (body as any)?.toolCallId,
										ok: false,
										error: r.ok ? undefined : r.error,
									};
									writeLine(JSON.stringify(frame) + "\n");
								}
								closeStream();
							})
							.catch(() => {
								closeStream();
							});
						return new Response(stream, {
							headers: {
								"content-type": "application/x-ndjson",
								"cache-control": "no-cache",
							},
						});
					}

					// 非流式工具（ask/memory）：旧同步 JSON 路径。
					// 透传 req.signal：客户端断连（pi 侧空闲超时/进程退出）时 abort，
					// 让 askRegistry 里的 pending ask 以 cancelled 解决，防僵尸提问。
					const r = await handleBridgeRequest(body, req.signal);
					if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
					return Response.json(r.result, { status: 200 });
				}
				// 桥接扩展在轮次间隙拉取后台任务暂存回写（定制消息通道的取数端点）
				if (url.pathname === "/bridge/background-results") {
					if (req.method !== "POST")
						return new Response("Method Not Allowed", { status: 405 });
					let body: unknown;
					try {
						body = await req.json();
					} catch {
						return Response.json({ error: "invalid_json" }, { status: 400 });
					}
					if (!this.opts.backgroundTasks)
						return Response.json({ error: "not_ready" }, { status: 503 });
					const r = await handleBackgroundResultsRequest(body, {
						takeDeliveries: (sid) => this.opts.backgroundTasks!.takeDeliveries(sid),
					});
					if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
					return Response.json({ results: r.results }, { status: 200 });
				}
				// pi 进程内 bridge 扩展上报本轮文件修改快照（文件修改清单）
				if (url.pathname === "/bridge/file-changes") {
					if (req.method !== "POST")
						return new Response("Method Not Allowed", { status: 405 });
					let body: any;
					try {
						body = await req.json();
					} catch {
						return Response.json({ error: "invalid_json" }, { status: 400 });
					}
					if (!verifyBridgeToken(body?.token))
						return Response.json({ error: "forbidden" }, { status: 403 });
					const sessionId = body?.sessionId;
					const files = body?.files;
					if (typeof sessionId !== "string" || !Array.isArray(files))
						return Response.json({ error: "bad_request" }, { status: 400 });
					const meta = this.opts.agentManager.getSessionMeta(sessionId);
					if (meta) {
						this.broadcast({
							type: "sdk:event",
							projectId: meta.projectId,
							sessionId,
							agentName: meta.agentName,
							event: { type: "file_changes", files } as any,
						});
					}
					return Response.json({ ok: true }, { status: 200 });
				}
				// pi 进程内 tui-host 扩展上报面板帧（长连接 NDJSON：扩展持续写、永不主动结束）
				if (url.pathname === "/bridge/tui-host/frames") {
					if (req.method !== "POST")
						return new Response("Method Not Allowed", { status: 405 });
					// 流式请求体不能 await req.json()：body 永不结束，json() 会挂死且 body 被消费。
					// 协议是「首行 {token,sessionId} 鉴权 + 之后每行一帧」（规格 §5.1，与扩展侧 host.ts 对齐）。
					const reader = req.body?.getReader();
					if (!reader)
						return Response.json({ error: "invalid_body" }, { status: 400 });
					const decoder = new TextDecoder();
					let buf = "";
					// 读下一行完整行；流结束时把残余当整行（完整 JSON body 无换行也要认）
					const nextLine = async (): Promise<string | null> => {
						for (;;) {
							const nl = buf.indexOf("\n");
							if (nl >= 0) {
								const line = buf.slice(0, nl).trim();
								buf = buf.slice(nl + 1);
								if (line) return line;
								continue;
							}
							const { done, value } = await reader.read();
							if (done) {
								const rest = buf.trim();
								buf = "";
								return rest || null;
							}
							buf += decoder.decode(value, { stream: true });
						}
					};
					try {
						const headLine = await nextLine();
						let head: { token?: unknown; sessionId?: unknown } | null = null;
						try {
							head = headLine
								? (JSON.parse(headLine) as { token?: unknown; sessionId?: unknown })
								: null;
						} catch {
							head = null;
						}
						if (typeof head?.token !== "string" || !verifyBridgeToken(head.token)) {
							// 鉴权失败尽快回 401：取消读流，不让扩展继续写
							void reader.cancel().catch(() => {});
							return Response.json({ error: "invalid_token" }, { status: 401 });
						}
						if (typeof head.sessionId !== "string" || !head.sessionId) {
							void reader.cancel().catch(() => {});
							return Response.json({ error: "invalid_body" }, { status: 400 });
						}
						const sessionId = head.sessionId;
						for (;;) {
							const line = await nextLine();
							if (line === null) break;
							let frame: TuiHostFrame | null = null;
							try {
								frame = JSON.parse(line) as TuiHostFrame;
							} catch {
								continue; // 脏行/半行：跳过，保持长连接
							}
							if (!frame || typeof frame !== "object") continue;
							tuiHostRegistry.applyFrame(sessionId, frame);
						}
					} catch {
						// 扩展断连（读流异常/连接重置）：正常收尾，客户端按退避重连
					}
					// 响应等读循环结束（客户端关流）才回：读循环期间提前返回会让扩展误判断连而重连
					return Response.json({ ok: true });
				}
				// pi 进程内 tui-host 扩展订阅面板输入（长连接 NDJSON：kernel 持续写）
				if (url.pathname === "/bridge/tui-host/subscribe") {
					if (req.method !== "POST")
						return new Response("Method Not Allowed", { status: 405 });
					let body: unknown;
					try {
						body = await req.json();
					} catch {
						return Response.json({ error: "invalid_json" }, { status: 400 });
					}
					const { token, sessionId } = (body ?? {}) as {
						token?: unknown;
						sessionId?: unknown;
					};
					if (typeof token !== "string" || !verifyBridgeToken(token))
						return Response.json({ error: "invalid_token" }, { status: 401 });
					if (typeof sessionId !== "string" || !sessionId)
						return Response.json({ error: "invalid_body" }, { status: 400 });
					const enc = new TextEncoder();
					let detach: (() => void) | null = null;
					let heartbeat: ReturnType<typeof setInterval> | null = null;
					let closed = false;
					let controllerRef: ReadableStreamDefaultController<Uint8Array> | null =
						null;
					const write = (line: string) => {
						if (closed || !controllerRef) return;
						try {
							controllerRef.enqueue(enc.encode(line + "\n"));
						} catch {
							// 连接已关：标记后停写（cancel 会摘订阅者与定时器）
							closed = true;
							controllerRef = null;
						}
					};
					const stream = new ReadableStream<Uint8Array>({
						start(controller) {
							controllerRef = controller;
							// 注册即把断连期间排队的输入按序补发（规格 §6.1）
							detach = tuiHostRegistry.attachSubscriber(sessionId, write);
							// 首行 ping：Bun 要写出首个数据块才发响应头，空流会让扩展的 fetch 永远挂起；
							// 同一帧兼作保活，之后按间隔续发。
							write(JSON.stringify({ type: "ping" }));
							heartbeat = setInterval(
								() => write(JSON.stringify({ type: "ping" })),
								TUI_SUBSCRIBE_HEARTBEAT_MS,
							);
						},
						cancel() {
							// 客户端断连（扩展重连前）在这里唯一可靠感知：摘掉订阅者，后续输入回到排队
							closed = true;
							controllerRef = null;
							if (heartbeat) {
								clearInterval(heartbeat);
								heartbeat = null;
							}
							detach?.();
							detach = null;
						},
					});
					return new Response(stream, {
						headers: {
							"content-type": "application/x-ndjson",
							"cache-control": "no-store",
						},
					});
				}
				if (url.pathname === "/file") {
					const { projects } = await this.opts.projectStore.load();
					const filePath = resolveMediaFile(url, projects);
					if (!filePath) return new Response("Forbidden", { status: 403 });
					const file = Bun.file(filePath);
					if (file.size > 0) {
						return new Response(file, {
							headers: { "content-type": getMimeType(filePath) },
						});
					}
					return new Response("Not found", { status: 404 });
				}
				if (url.pathname === "/preview-inspect.js") {
					if (req.method !== "GET")
						return new Response("Method Not Allowed", { status: 405 });
					// inspect 脚本静态资源：注入本地 html 预览，提供元素选中能力
					return new Response(
						Bun.file(new URL("./assets/preview-inspect.js", import.meta.url)),
						{
							headers: {
								"content-type": "text/javascript; charset=utf-8",
								"cache-control": "no-store",
							},
						},
					);
				}
				if (url.pathname.startsWith("/preview/")) {
					const { projects } = await this.opts.projectStore.load();
					const r = resolvePreviewPath(url.pathname, projects);
					if (!r.ok) {
						return new Response(
							r.reason === "forbidden" ? "Forbidden" : "Not found",
							{
								status: r.reason === "forbidden" ? 403 : 404,
							},
						);
					}
					const file = Bun.file(r.path);
					if (file.size > 0) {
						const mime = getMimeType(r.path);
						// 本地 html 预览注入 inspect 脚本（元素选中）；其余资源原样直出。
						// 大文件护栏：>10MB 跳过注入原样直出（避免整文件读入内存 + 全量正则扫描）
						if (
							mime.startsWith("text/html") &&
							file.size <= PREVIEW_PARSE_MAX_BYTES
						) {
							return new Response(injectInspectScript(await file.text()), {
								headers: {
									"content-type": "text/html; charset=utf-8",
									"cache-control": "no-store",
								},
							});
						}
						return new Response(file, {
							headers: {
								"content-type": mime,
								"cache-control": "no-store",
							},
						});
					}
					return new Response("Not found", { status: 404 });
				}
				if (this.opts.staticDir) {
					const urlPath = url.pathname;
					const staticFilePath = resolveStaticPath(urlPath, this.opts.staticDir);
					const file = Bun.file(staticFilePath);
					if (file.size > 0) {
						return new Response(file, {
							headers: { "content-type": getMimeType(staticFilePath) },
						});
					}
					const indexFile = Bun.file(`${this.opts.staticDir}/index.html`);
					if (indexFile.size > 0) {
						// SPA fallback：未知路由回退到前端入口
						return new Response(indexFile, {
							headers: { "content-type": "text/html" },
						});
					}
				}
				return new Response("Not Found", { status: 404 });
			},
		});
		this.actualPort = this.server.port;
		// SSE 心跳：5s 真实 data 帧，防代理/空闲断连 + 前端假活看门狗（10s 无帧判死重连）
		this.sseHeartbeat = setInterval(() => this.sseBus.heartbeat(), 5_000);
	}

	async stop(): Promise<void> {
		if (this.sseHeartbeat) {
			clearInterval(this.sseHeartbeat);
			this.sseHeartbeat = null;
		}
		this.server?.stop();
		await this.opts.agentManager.disposeAll();
	}

	/** 获取扩展技能路径 + 项目技能来源并调用 skillManager.scan，避免每处重复获取 */
	private async scanSkillsWithExtensions() {
		const extPaths = this.opts.extensionManager
			? await this.opts.extensionManager.getEnabledExtensionSkillPaths()
			: [];
		// 项目技能来源（项目维度，与当前会话无关）：<project.cwd>/.pi/skills
		const { projects } = await this.opts.projectStore.loadActive();
		return this.opts.skillManager.scan({
			projects: collectProjectSkillSources(projects),
			extensionSkillPaths: extPaths,
		});
	}

	private async handle(
		event: WSClientEvent,
		reply: (e: WSServerEvent) => void,
	): Promise<void> {
		switch (event.type) {
			case "projects:list": {
				const { projects, sessions } = await this.opts.projectStore.loadActive();
				reply({ type: "projects:list", projects, sessions }); // 定向回请求者
				break;
			}
			case "project:create": {
				const project = await this.opts.projectStore.createProject({
					name: event.name,
					cwd: event.cwd,
				});
				this.broadcast({ type: "project:created", project }); // 广播：所有客户端同步
				break;
			}
			case "project:update": {
				// 默认工作区（系统项目）不可改名：拦截在所有校验/落盘之前
				if (event.projectId === SYSTEM_PROJECT_ID) {
					this.broadcast({
						type: "error",
						message: "默认工作区不可修改",
						code: "project.defaultImmutable",
					});
					break;
				}
				await this.opts.projectStore.updateProject(event.projectId, {
					name: event.name,
					cwd: event.cwd,
				});
				await this.broadcastProjectsList();
				break;
			}
			case "project:delete": {
				// 默认工作区（系统项目）不可删除：拦截在所有校验/落盘之前
				if (event.projectId === SYSTEM_PROJECT_ID) {
					this.broadcast({
						type: "error",
						message: "默认工作区不可删除",
						code: "project.defaultUndeletable",
					});
					break;
				}
				await this.opts.projectStore.deleteProject(event.projectId);
				// 删除项目即级联取消其全部运行中后台任务（记录置 cancelled 保留）。
				// deleteProject 是软删（只标 deletedAt，不物理删会话），故无需 purgeSession。
				await this.opts.backgroundTasks?.cancelProject(
					event.projectId,
					"session-delete",
				);
				await this.broadcastProjectsList();
				break;
			}
			case "project:open-dir": {
				const data = await this.opts.projectStore.load();
				const project = data.projects.find((p) => p.id === event.projectId);
				if (!project?.cwd) break;
				// 默认工作区会话级：若有 sessionId 用 resolveSessionCwd 推导子目录
				let dir = project.cwd;
				if (event.sessionId) {
					const session = data.sessions.find((s) => s.id === event.sessionId);
					if (session) dir = resolveSessionCwd(session, project);
				}
				if (existsSync(dir)) {
					const openCmd =
						process.platform === "darwin"
							? "open"
							: process.platform === "win32"
								? "start"
								: "xdg-open";
					// 同 spawnOpen：净化环境，防被打开的访达/脚本继承 WA_PI_* 内部变量
					spawn(openCmd, [dir], {
						shell: true,
						stdio: "ignore",
						env: sanitizeOpenEnv(process.env),
					});
				}
				break;
			}
			case "session:rename": {
				await this.opts.projectStore.renameSession(event.sessionId, event.title);
				await this.broadcastProjectsList();
				break;
			}
			case "session:set-agent": {
				// 与 agent:prompt 的 agent_missing 拦截一致：目标智能体必须存在，
				// 否则 _createSession 会静默走默认配置，会话进入「已删除智能体」状态
				if (!(await this.opts.configStore.getAgent(event.agentName))) {
					reply({
						type: "error",
						message: `智能体不存在: ${event.agentName}`,
						code: "agent.notFound",
						params: { name: event.agentName },
						sessionId: event.sessionId,
					});
					break;
				}
				try {
					await this.opts.agentManager.switchAgent(event.sessionId, event.agentName);
					this.broadcast({
						type: "session:updated",
						sessionId: event.sessionId,
						primaryAgent: event.agentName,
					});
					await this.broadcastProjectsList();
				} catch (err) {
					replyError(reply, err, { sessionId: event.sessionId });
				}
				break;
			}
			case "session:reload": {
				try {
					await this.opts.agentManager.reloadSession(event.sessionId);
					// 重建后 broadcast 更新列表（重建可能改变 session 的 piSessionFile 等）
					await this.broadcastProjectsList();
				} catch (err) {
					replyError(reply, err, { sessionId: event.sessionId });
				}
				break;
			}
			case "session:commands": {
				try {
					const commands = await this.opts.agentManager.getCommands(
						event.sessionId,
						(event as any).projectId,
						(event as any).agentName,
					);
					reply({
						type: "session:commands",
						sessionId: event.sessionId,
						commands,
					});
				} catch (err) {
					replyError(reply, err, { sessionId: event.sessionId });
				}
				break;
			}
			case "session:delete": {
				// 删除立即响应：进程清理（disposeSession 内含最多 5s 的温和停止兕底）放后台，
				// 不阻塞软删/广播/IM 映射——无响应 pi 进程曾让删除固定卡 5 秒。
				// async 函数同步执行到首个 await：disposed 防复用标记在本次调用内同步生效。
				void this.opts.agentManager
					.disposeSession(event.sessionId, { dropPending: true })
					.catch((e) => {
						console.error(
							`[ws] session:delete 后台清理失败 session=${event.sessionId}:`,
							e,
						);
					});
				// 软删即级联取消该会话运行中的后台任务（记录置 cancelled 保留；
				// 软删不 purge——回收站恢复后记录仍可查看）
				void this.opts.backgroundTasks
					?.cancelSession(event.sessionId, "session-delete")
					.catch((e) => {
						console.warn(
							`[ws] session:delete 取消后台任务失败 session=${event.sessionId}:`,
							e,
						);
					});
				// 再删 ProjectStore 里的会话记录（软删进回收站）
				await this.opts.projectStore.deleteSession(event.sessionId);
				await this.broadcastProjectsList();
				// 联动清理 IM 映射（当前指针 + 历史归档），刷新 IM tab 列表。
				// 非 IM 会话在 mapping 里查不到 → no-op。
				if (this.opts.channelManager) {
					await this.opts.channelManager.onSessionDeleted(event.sessionId);
				}
				break;
			}
			// ===== 回收站（软删除）WS 事件 =====
			case "trash:list": {
				const result = await this.opts.projectStore.loadTrash({
					projectId: event.projectId,
					offset: event.offset,
					limit: event.limit ?? 100,
				});
				const { projects } = await this.opts.projectStore.load();
				reply({
					type: "trash:list",
					sessions: result.sessions,
					projects,
					total: result.total,
				});
				break;
			}
			case "trash:restore": {
				for (const id of event.sessionIds) {
					await this.opts.projectStore.restoreSession(id);
					// 恢复的会话触发一次增量读，让旧内容重新进索引
					void this.opts.sessionSearch?.notify(id);
				}
				await this.broadcastProjectsList();
				reply({ type: "trash:op", success: true });
				break;
			}
			case "trash:delete": {
				// 永久删除：先逐个取消运行中后台任务（置 cancelled），再清掉其任务记录目录
				//（cancel 后内存条目已非 running，purgeSession 不会拒删）
				for (const id of event.sessionIds) {
					await this.opts.backgroundTasks?.cancelSession(id, "session-delete");
					await this.opts.backgroundTasks?.purgeSession(id);
				}
				await this.opts.projectStore.permanentlyDeleteSessions(event.sessionIds);
				this.opts.sessionSearch?.removeSessions(event.sessionIds);
				reply({ type: "trash:op", success: true });
				break;
			}
			case "trash:empty": {
				// 清空回收站：先读出将被物理删除的会话 id，逐个取消其后台任务并清记录目录，
				// 最后清存储（与 trash:delete 同序：先 cancel 置终态，purge 不会拒删）
				const toClear = (await this.opts.projectStore.load())
					.sessions.filter((s) => s.deletedAt !== undefined)
					.map((s) => s.id);
				for (const id of toClear) {
					await this.opts.backgroundTasks?.cancelSession(id, "session-delete");
					await this.opts.backgroundTasks?.purgeSession(id);
				}
				const deleted = await this.opts.projectStore.emptyTrash();
				this.opts.sessionSearch?.removeSessions(toClear);
				reply({ type: "trash:op", success: true, deleted });
				break;
			}
			case "session:search": {
				// 外部请求可能不带 q：运行时兜底为空串，走 400
				const q = typeof event.q === "string" ? event.q : "";
				if (!q.trim()) {
					reply({
						type: "error",
						message: "缺少 q",
						failure: { code: "common.missingParam", params: { name: "q" } },
					} as any);
					break;
				}
				const svc = this.opts.sessionSearch;
				if (!svc) {
					reply({
						type: "error",
						message: "session search unavailable",
						status: 501,
					});
					break;
				}
				const { ready, results } = await svc.search(q);
				reply({ type: "session:search", ready, results });
				break;
			}
			case "session:asks": {
				// ask_user_question double check：返回该 session 当前真实 pending 的
				// toolCallId 列表，外加每个提问的状态（pending/answered/cancelled）。
				// 只给 pending 不够：用户答完后 registry 条目立刻消失，而 toolResult 可能要等
				// 同一批并行工具全部结束才广播（可长达数分钟），前端会把「回执在路上」误判成
				// 「提问失效」。states 让前端能区分「已答完」「已取消」与真正的重启残留。
				reply({
					type: "session:asks",
					sessionId: event.sessionId,
					pending: askRegistry.pendingToolCallIds(event.sessionId),
					states: askRegistry.sessionAskStates(event.sessionId),
				});
				break;
			}
			case "session:messages": {
				const { sessions } = await this.opts.projectStore.load();
				const session = sessions.find((s) => s.id === event.sessionId);
				// isActive 供前端恢复/保留会话状态：仅当会话真正在处理中
				// （handle.busy）或冷启动中且有 prompt 排队（agent:prompt 的
				// _promptLocks 命中）才为 true。冷启动但无 prompt（getCommands /
				// prewarm 预热，打开历史会话仅查看）不视为 busy——否则前端
				// setActiveStatus(true) 会把 idle 历史会话误标 thinking，且冷启动
				// 完成后无 agent 事件复位，列表项一直转圈（回归自 da7acb15）。
				const isActive = this.opts.agentManager.isSessionActive(
					event.sessionId,
					this._promptLocks.has(event.sessionId),
				);
				const thinkingSince = this.opts.agentManager.getThinkingSince(
					event.sessionId,
				);
				// 已软删除的会话只读模式：不 prewarm（仅做只读 jsonl 读取）
				const isDeleted = !!session?.deletedAt;
				// 定时任务执行存档同样只读回放：不 prewarm（详情页纯回放，不拉起 pi 进程白占空闲回收周期）
				const isScheduler = session?.source === "scheduler";
				// 打开会话查看不再视为活跃：不 touch lastActivity（点击查看不更新最后激活时间，
				// 只有发送消息 agent:prompt / 收到回复 message_end 才更新——见 agent:prompt 处理与 index.ts message_end）。
				if (!session) {
					reply({
						type: "session:messages",
						sessionId: event.sessionId,
						messages: [],
						isActive,
						thinkingSince,
					});
					break;
				}
				// 后台预热 pi 进程（点开会话即激活）。冷启动完成后广播 session:activated——
				// 官方 get_session_stats 自此可用，前端收听后重拉 /stats 补齐 contextUsage
				// （否则占比胶囊要等下一回合 message_end 才出现）。热会话不广播（stats 本就可查）。
				const prewarm = () => {
					// 已软删除的会话不启动 pi 进程（只读查看模式）
					if (isDeleted) return;
					// 定时任务执行存档：只读查看不启动 pi 进程
					if (isScheduler) return;
					const cold = !this.opts.agentManager.isSessionAlive(session.id);
					void this.opts.agentManager
						.ensureStarted(session.projectId, session.primaryAgent, session.id)
						.then(() => {
							if (cold) {
								this.broadcast({
									type: "session:activated",
									sessionId: session.id,
								});
							}
						})
						.catch((err) => {
							// dispose 竞态（session:delete / 空闲回收与预热并发）导致 ensureStarted
							// 抛「会话已清理」是预期控制流，静默不打印；其他启动失败仍打 error。
							if ((err as Error & { code?: string })?.code === "SESSION_DISPOSED")
								return;
							console.error(
								`[ws-server] 后台预热会话进程失败 ${event.sessionId}:`,
								err,
							);
						});
				};
				if (session.piSessionFile) {
					try {
						const history = await readSessionHistory(session.piSessionFile, {
							isSessionActive: isActive,
						});
						const messages = history.map((m) => ({
							message: m,
							agentName: session.primaryAgent,
						}));
						reply({
							type: "session:messages",
							sessionId: event.sessionId,
							messages,
							isActive,
							thinkingSince,
						});
						prewarm();
						break;
					} catch (err) {
						if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
							reply({
								type: "session:messages",
								sessionId: event.sessionId,
								messages: [],
								isActive,
								thinkingSince,
							});
							prewarm();
							break;
						}
						console.warn(
							`[ws-server] 会话文件直读失败，回退进程路径 ${event.sessionId}: ${err instanceof Error ? err.message : String(err)}`,
						);
					}
				}
				try {
					const sdkSession = await this.opts.agentManager.ensureStarted(
						session.projectId,
						session.primaryAgent,
						session.id,
					);
					const messages = (sdkSession.messages as any[]).map((m) => ({
						message: m,
						agentName: session.primaryAgent,
					}));
					reply({
						type: "session:messages",
						sessionId: event.sessionId,
						messages,
						isActive,
						thinkingSince,
					});
				} catch {
					reply({
						type: "session:messages",
						sessionId: event.sessionId,
						messages: [],
						isActive,
						thinkingSince,
					});
				}
				break;
			}
			case "session:stats": {
				// 主/子拆分统一来源：jsonl 全量扫描（assistant+compaction→主，
				// toolResult.usage→子代理）。delegate/fleet 的 toolResult 携带 usage 后，
				// pi 官方 stats 的 tokens 已原生含子代理消耗，官方路径只需补拆分。
				const { sessions } = await this.opts.projectStore.load();
				const session = sessions.find((s) => s.id === event.sessionId);
				const split = session?.piSessionFile
					? await computeSessionUsage(session.piSessionFile).catch(() => null)
					: null;
				// 1) 官方 stats：进程存活时直接拿 pi get_session_stats（累计含子代理 + 当前上下文占用）
				const official = await this.opts.agentManager.getSessionStats(
					event.sessionId,
				);
				if (official?.tokens) {
					reply({
						type: "session:stats",
						sessionId: event.sessionId,
						stats: {
							tokens: splitOfficialTokens(
								toTokenSummary(official.tokens),
								split?.subagent,
							),
							contextUsage: normalizeContextUsage(official.contextUsage),
						},
					});
					break;
				}
				// 2) 本地降级：jsonl 扫描拆分直接给出主/子（含压缩前历史 + 缓存），无 contextUsage
				if (split) {
					reply({
						type: "session:stats",
						sessionId: event.sessionId,
						stats: { tokens: mergeTokenUsage(split.main, split.subagent) },
					});
					break;
				}
				reply({
					type: "session:stats",
					sessionId: event.sessionId,
					stats: null,
				});
				break;
			}
			case "agent:prompt": {
				// 用前端传的 sessionId 查找已有 session；找不到则用该 id 创建，确保前后端一致
				// session 级串行锁：仅覆盖 ensureStarted（建会话/加载扩展等），不覆盖 am.prompt()。
				// 若把 prompt 也锁在内，空闲时 session.prompt() 会 await 整个 agent turn，导致后续
				// 排队消息等到 turn 完全结束才执行——此时 isStreaming=false 误走直发而非 followUp
				// 入队，与 steer:promote 配合导致消息重复发送（session s-e34af47e 日志确证）。
				const prevLock =
					this._promptLocks.get(event.sessionId) ?? Promise.resolve();
				// 启动失败 / prompt 失败只报一次：冷启动期两条路径可能先后失败（门禁前移后 prompt 不再等启动）
				let failureReported = false;
				const reportFailure = (err: unknown) => {
					if (failureReported) return;
					// 内核自己收尾（用户强行停止 / 创建期会话已清理）导致的失败不是启动失败：
					// 合成终态已告知用户，再弹「启动失败」自相矛盾
					if (
						isBenignStartFailure(
							err,
							this.opts.agentManager.isUserForceStopped(event.sessionId),
						)
					)
						return;
					failureReported = true;
					this.broadcast({
						type: "error",
						message: "agent 启动失败",
						code: "session.agentStartFailed",
						detail: (err as Error).message,
						agentName: event.agentName,
						sessionId: event.sessionId,
					});
				};
				const myVersion = this._abortVersions.get(event.sessionId) ?? 0;
				let promptReady = false; // 锁内置位：ensureStarted 成功且版本匹配，允许锁外发 prompt
				const currentLock = prevLock
					.then(async () => {
						const { sessions } = await this.opts.projectStore.load();
						const existing = sessions.find((s) => s.id === event.sessionId);
						// 存量会话的 primaryAgent 配置已删除 → 拦截，不进入 ensureStarted
						if (
							existing &&
							!(await this.opts.configStore.getAgent(existing.primaryAgent))
						) {
							// 同时广播：REST 下 reply 只进 HTTP 400 响应体，不上 SSE 总线，
							// 前端重选弹窗（AgentMissingModal）监听的是事件流里的 error 事件
							this.broadcast({
								type: "error",
								message: "agent_missing",
								sessionId: event.sessionId,
							});
							reply({
								type: "error",
								message: "agent_missing",
								sessionId: event.sessionId,
							});
							return;
						}
						const isNew = !existing;
						// 会话归属一致性：existing 复用时不校验 projectId 会导致会话记录归属与
						// 实际工作目录错位（ensureStarted 用 event.projectId 启动进程，而顶栏
						// 显示 existing 项目 cwd）。分情况：
						// - 占位会话（getCommands 预热创建，无真实消息）：以本次请求为准纠正归属
						//   （占位无内容，纠正无损失；防预热竞态把会话钉在错误项目）
						// - 真实会话：projectId 不一致说明前端项目上下文错乱 → 拒绝，防静默移动历史
						if (existing && existing.projectId !== event.projectId) {
							if (existing.placeholder) {
								await this.opts.projectStore.setSessionProjectId(
									existing.id,
									event.projectId,
								);
								existing.projectId = event.projectId;
							} else {
								reply({
									type: "error",
									message:
										"会话属于其他项目，不能跨项目发送消息；请切换到会话所属项目后再试",
									code: "session.crossProject",
									sessionId: event.sessionId,
								});
								return;
							}
						}
						// 默认工作区：先生成 ts 作为子目录名 + session.createdAt，确保两者严格一致
						// （后续 resolveSessionCwd 从 session.createdAt 推导 cwd，必须与实际目录名对齐）
						// 执行顺序：先 mkdir 子目录，成功后再 createSession 写记录——
						// 避免 mkdir 失败时留下指向不存在目录的孤儿 session 记录
						let createdAt: number | undefined;
						if (isNew && event.projectId === SYSTEM_PROJECT_ID) {
							createdAt = Date.now();
							try {
								const sessionDir = join(SYSTEM_PROJECT_CWD, String(createdAt));
								await mkdir(sessionDir, { recursive: true });
							} catch (e) {
								reply({
									type: "error",
									message: "默认工作区会话目录创建失败",
									code: "project.defaultDirCreateFailed",
									detail: (e as Error).message,
									sessionId: event.sessionId,
								});
								return;
							}
						}
						const session =
							existing ??
							(await this.opts.projectStore.createSession({
								projectId: event.projectId,
								primaryAgent: event.agentName,
								title: event.text.slice(0, 20),
								id: event.sessionId,
								createdAt,
							}));
						if (isNew) {
							this.broadcast({ type: "session:created", session });
						} else {
							// 已有会话但 primaryAgent 与本次发送不一致（新建页挂载时 getCommands
							// 兜底可能已用默认 agent 建过会话）：同步记录，避免侧栏/重开后显示旧 agent
							const agentChanged = session.primaryAgent !== event.agentName;
							if (agentChanged) {
								await this.opts.projectStore.setSessionAgent(
									session.id,
									event.agentName,
								);
							}
							// 已有会话但标题为空（如 getCommands 兜底创建的会话）：
							// 首次发送消息时用消息内容自动命名，刷新侧栏标题
							const filled = await this.opts.projectStore.fillSessionTitleIfEmpty(
								session.id,
								event.text.slice(0, 20),
							);
							if (agentChanged || filled) {
								await this.broadcastProjectsList();
							}
						}
						// slash 文本延迟回显：pi 对已注册的扩展命令直接执行 handler（拦截），
						// 不写 transcript、不发 user message 事件——若照常回显，聊天窗会
						// 多出一条并不存在的用户消息。需等 ensureStarted 后查命令清单再定。
						const deferEcho = event.text.startsWith("/");
						if (!deferEcho) {
							reply({
								type: "session:echo_user",
								sessionId: session.id,
								text: event.text,
								agentName: event.agentName,
							});
						}
						// 发消息 = 最强的「要用它」信号：会话若在回收站（无论自动归档、
						// 孤儿回滚还是误删），先恢复回列表再继续；有变动则广播刷新
						const wasDeleted = Boolean(session.deletedAt);
						if (wasDeleted) await this.opts.projectStore.restoreSession(session.id);
						const revived = await this.opts.projectStore.touchSession(session.id);
						if (wasDeleted || revived) await this.broadcastProjectsList();
						// ★ 启动只触发不等待，消息按到达顺序写入 pi（2026-12-16 冷启动倒序根治）：此前
						//   await ensureStarted（冷启动 5-10s）后才 prompt()，期间经引导/立即入口到达的消息
						//   会先写进 pi 造成反超。现在只等会话登记（毫秒级）即发，完整启动由 pi 侧命令队列
						//   承接；「启动期间停止/清空则不发」由 prompt() 准备期代际检查承担。
						const started = this.opts.agentManager.ensureStarted(
							event.projectId,
							event.agentName,
							session.id,
						);
						started.catch(reportFailure);
						try {
							await this.opts.agentManager.ensureRegistered(session.id);
						} catch {
							return; // 登记前就失败：原因由 started 的 reject 报出
						}
						// 等登记期间可能收到 abort/clear，再次检查版本
						const curVersion = this._abortVersions.get(event.sessionId) ?? 0;
						if (curVersion !== myVersion) {
							return;
						}
						// 新消息 = 新意图：清掉上一条在启动期被停止时登记的「启动即中止」，否则会误停本轮
						this._pendingAbortOnStart.delete(event.sessionId);
						promptReady = true;
						if (deferEcho) {
							// 命中已注册扩展命令 → pi 直接消费、无用户消息，不回显；
							// 未注册 / prompt / skill 来源 → 会展开为用户消息发给 LLM，照常回显。
							// 查询失败时兜底回显（宁可多显示一条，不丢用户消息）。
							void started
								.then(async () => {
									const cmdName = event.text.slice(1).split(/\s/, 1)[0];
									const commands = await this.opts.agentManager.getCommands(session.id);
									const hit = commands.find((c) => c.name === cmdName);
									if (hit?.source !== "extension") {
										reply({
											type: "session:echo_user",
												sessionId: session.id,
												text: event.text,
												agentName: event.agentName,
										});
									}
								})
								.catch(() => {
									reply({
										type: "session:echo_user",
										sessionId: session.id,
										text: event.text,
										agentName: event.agentName,
									});
								});
						}
					})
					.finally(() => {
						if (this._promptLocks.get(event.sessionId) === currentLock) {
							this._promptLocks.delete(event.sessionId);
						}
					});
				this._promptLocks.set(event.sessionId, currentLock);
				await currentLock;
				// prompt 在锁外且不 await turn：提交即返回，不阻塞同一 ws 连接的后续消息。
				// 若 await 整个 turn，后续消息（如排队中的"2"）要等 turn 完全结束才被处理，
				// 此时 isStreaming=false 误走直发而非 followUp 入队，与 steer:promote 配合导致
				// 消息重复发送（session s-e34af47e 日志确证）。错误走 catch 广播。
				if (promptReady) {
					// @ 委派批次错误广播（本地辅助：校验与归一两处复用同一广播形状）。
					// delegationId 随错误下发：前端回滚凭据按它精确匹配，过期批次不误还卡片
					const broadcastDelegationInvalid = (detail: string, delegationId?: string) => {
						this.broadcast({
							type: "error",
							message: "委派参数无效",
							code: "session.delegationsInvalid",
							detail,
							delegationId,
							agentName: event.agentName,
							sessionId: event.sessionId,
						});
					};
					// @ 委派批次校验（结构 + 名单）：失败广播错误并拦截，不投递。
					// 此刻 ensureStarted 已完成，handle 在场 → 名单校验生效
					//（与 delegate 工具同一谓词，两处名单口径一致）。
					const delegationErr =
						this.opts.agentManager.validateHostDelegations(
							event.sessionId,
							event.delegationId,
							event.delegations,
						);
					if (delegationErr !== null) {
						broadcastDelegationInvalid(delegationErr, event.delegationId);
						return;
					}
					// 名单已过：宽松归一（缺省字段补默认值）后透传给 prompt
					const dv = validateDelegationRequest({
						delegationId: event.delegationId,
						delegations: event.delegations,
					});
					if (!dv.ok) {
						// 理论不可达（上方 validateHostDelegations 已含同一结构校验）：防御性兜底
						broadcastDelegationInvalid(dv.error, event.delegationId);
						return;
					}
					this.opts.agentManager
						.prompt(event.sessionId, event.text, {
							model: event.model,
							thinking: event.thinking,
							delegateModel: event.delegateModel,
							delegateThinking: event.delegateThinking,
							attachments: event.attachments,
							delegationId: dv.delegationId,
							delegations: dv.delegations,
						})
						.catch((err) => {
							// 与启动失败共用一次报错：强杀后在途 prompt 以「进程已退出」reject 也不是启动失败
							reportFailure(err);
						});
				}
				break;
			}
			case "agent:abort": {
				console.log(`[ws-server] agent:abort sessionId=${event.sessionId}`);
				this._abortVersions.set(
					event.sessionId,
					(this._abortVersions.get(event.sessionId) ?? 0) + 1,
				);
				const wasStreaming = this.opts.agentManager.isSessionStreaming(
					event.sessionId,
				);
				await this.opts.agentManager.abort(event.sessionId);
				if (!wasStreaming) {
					this._pendingAbortOnStart.add(event.sessionId);
					console.log(
						`[ws-server] PENDING abort on agent_start sessionId=${event.sessionId}`,
					);
				}
				console.log(`[ws-server] agent:abort DONE sessionId=${event.sessionId}`);
				break;
			}
			case "agent:forceStop": {
				// 显式强行停止：前端「停止中…」超过 3 秒后由用户点击触发。
				// 版本号同样 +1：在途的 ensureStarted/prompt 看到版本变化后丢弃后续投递。
				console.log(`[ws-server] agent:forceStop sessionId=${event.sessionId}`);
				this._abortVersions.set(
					event.sessionId,
					(this._abortVersions.get(event.sessionId) ?? 0) + 1,
				);
				const wasStreaming = this.opts.agentManager.isSessionStreaming(
					event.sessionId,
				);
				await this.opts.agentManager.forceStop(event.sessionId);
				if (!wasStreaming) this._pendingAbortOnStart.add(event.sessionId);
				console.log(`[ws-server] agent:forceStop DONE sessionId=${event.sessionId}`);
				break;
			}
			case "agent:answer": {
				// ask_user_question 应答：直达 AskRegistry.resolve（幂等）。
				// 未命中（stale ask：已取消/会话切换/重启残留）时 reply 错误，
				// 前端收到 400 才能恢复“提交中”状态并提示用户，否则永久卡住。
				const ok = askRegistry.resolve(
					event.sessionId,
					event.toolCallId,
					event.reply,
				);
				if (!ok) {
					reply({
						type: "error",
						message: "该提问已失效（可能已取消或会话已切换），请重新发起",
						code: "session.promptStale",
					});
				}
				break;
			}
			case "agent:cancel-ask": {
				// ask_user_question 取消：直达 AskRegistry.cancel（幂等）。
				// 未命中（stale ask：已取消/会话切换/重启残留）时 reply 错误——
				// 失效 ask 取消是 no-op、也不会再产生 toolResult，前端必须靠 400 判定
				// 该卡片不会再自行消失并本地关闭，否则点击取消无任何反馈、卡片永久阻塞输入框。
				const ok = askRegistry.cancel(event.sessionId, event.toolCallId);
				if (!ok) {
					reply({
						type: "error",
						message: "该提问已失效（可能已被取消或会话已切换）",
						code: "session.promptStale",
					});
				}
				break;
			}
			case "steer:message": {
				try {
					await this.opts.agentManager.steerMessage(event.sessionId, event.text, {
						attachments: event.attachments,
					});
				} catch (err) {
					// 先落内核日志：此前该路径只 broadcast、不打日志，desktop.log 搜「引导失败」零命中，
					// 排障只能从前端 console 的一条 detail 反推（2026-12-11 现场）。
					console.error(
						`[ws-server] steer:message 失败 sessionId=${event.sessionId}:`,
						err,
					);
					const detail = err instanceof Error ? err.message : String(err);
					this.broadcast({
						type: "error",
						message: "引导失败",
						code: "session.steerFailed",
						// 人话原因（字典插值进主文案）：用户能分清「等一等再发」还是「该改配置」
						params: { reason: describeSteerFailure(detail) },
						detail,
						// 带归属：前端精确路由到出错会话，不再回落到 currentSession 并显示成 "dev"
						sessionId: event.sessionId,
						agentName: this.opts.agentManager.getSessionMeta(event.sessionId)?.agentName,
					});
					break;
				}
				// 注入成功：若会话标题为空则自动补全（与 agent:prompt 行为一致）
				await this.fillEmptySessionTitle(event.sessionId, event.text);
				break;
			}
			case "steer:immediate-message": {
				try {
					// 立即执行 = 中断当前轮 + 该条马上跑，其余排队消息由 kernel 保留续跑
					//（2026-11-18 语义修正：此前 abort+steer 会在 abort 里丢光队列）
					await this.opts.agentManager.steerImmediate(event.sessionId, event.text, {
						attachments: event.attachments,
					});
				} catch (err) {
					this.broadcast({
						type: "error",
						message: "立即执行失败",
						code: "session.executeFailed",
						detail: (err as Error).message,
					});
					break;
				}
				// 注入成功：若会话标题为空则自动补全（与 agent:prompt 行为一致）
				await this.fillEmptySessionTitle(event.sessionId, event.text);
				break;
			}
			case "clear-queue": {
				await this.opts.agentManager.clearQueue(event.sessionId);
				break;
			}

			case "agent:list": {
				reply({
					type: "agent:list",
					agents: await this.opts.configStore.listAgents(),
				});
				break;
			}
			case "agent:create": {
				try {
					const agent = await this.opts.configStore.createAgent(event.displayName);
					reply({ type: "agent:created", agent });
					this.broadcast({
						type: "agent:list",
						agents: await this.opts.configStore.listAgents(),
					});
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "agent:presets": {
				try {
					reply({ type: "agent:presets", presets: listPresets() });
				} catch (err) {
					console.error("[ws] agent:presets error:", err);
					reply({ type: "agent:presets", presets: [] });
				}
				break;
			}
			case "agent:preset:get": {
				// 单个预设完整内容（含 body 正文），供「查看提示词」按需获取
				const preset = getPreset(event.id);
				if (preset) {
					reply({ type: "agent:preset", preset });
				} else {
					reply({
						type: "error",
						message: `预设不存在: ${event.id}`,
						code: "agent.presetNotFound",
						params: { id: event.id },
						status: 404,
					});
				}
				break;
			}
			case "agent:create-from-preset": {
				const result = await createAgentFromPreset(
					this.opts.configStore,
					event.id,
					event.displayName,
				);
				if (result.ok) {
					reply({ type: "agent:created", agent: result.agent });
					this.broadcast({
						type: "agent:list",
						agents: await this.opts.configStore.listAgents(),
					});
				} else {
					reply({
						type: "error",
						message: result.error,
						status: result.status,
					});
				}
				break;
			}
			case "agent:delete": {
				try {
					// 删除前取渠道引用计数（渠道服务未启用则缺省）：随响应返回，便于调用方提示影响面
					const channelRefs = this.opts.channelManager
						? await this.opts.channelManager.agentUsage(event.name)
						: undefined;
					await this.opts.configStore.deleteAgent(event.name);
					reply({ type: "agent:deleted", name: event.name, channelRefs });
					this.broadcast({
						type: "agent:list",
						agents: await this.opts.configStore.listAgents(),
					});
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "agent:tools:list": {
				// 先用当前缓存立即回包（清单不能被没见过服务器拖住）；过期则后台重探，
				// 完成后广播新的完整清单（前端已监听 agent:tools:list，无需额外请求）。
				reply({
					type: "agent:tools:list",
					tools: await this.opts.agentManager.listGlobalTools(
						this.mcpToolDescriptions.descriptions(),
					),
				});
				if (this.mcpToolDescriptions.needsRefresh()) {
					void this.mcpToolDescriptions
						.refresh()
						.then(() =>
							this.opts.agentManager.listGlobalTools(
								this.mcpToolDescriptions.descriptions(),
							),
						)
						.then((tools) => this.broadcast({ type: "agent:tools:list", tools }))
						.catch((err) => {
							// 背景探测失败只影响本次描述刷新，不能导致请求级错误
							console.warn("[kernel] MCP 工具描述刷新失败:", err);
						});
				}
				break;
			}
			case "agent:config:get": {
				const config =
					(await this.opts.configStore.getAgent(event.agentName)) ??
					makeDefaultAgentConfig(event.agentName);
				reply({ type: "agent:config", agentName: event.agentName, config }); // 定向
				break;
			}
			case "agent:config:save": {
				// 改名（agentName 为旧 displayName，config.displayName 为新值）：走 renameAgent 并联动会话与关系网
				if (event.agentName !== event.config.displayName) {
					const errs = await this.opts.configStore.renameAgent(
						event.agentName,
						event.config,
					);
					if (errs.length > 0) {
						reply({ type: "error", message: errs.join("；") });
						break;
					}
					// 联动：会话 primaryAgent 批量改
					const { sessions } = await this.opts.projectStore.load();
					for (const s of sessions.filter(
						(x) => x.primaryAgent === event.agentName,
					)) {
						await this.opts.projectStore.setSessionAgent(
							s.id,
							event.config.displayName,
						);
					}
					// 联动：其他 agent 的 partners.askTo 中旧名替换为新名
					for (const a of await this.opts.configStore.listAgents()) {
						if (
							a.displayName !== event.config.displayName &&
							a.partners.askTo.includes(event.agentName)
						) {
							a.partners.askTo = a.partners.askTo.map((n) =>
								n === event.agentName ? event.config.displayName : n,
							);
							await this.opts.configStore.saveAgent(a);
						}
					}
					this.opts.agentManager.renameAgentSessions(
						event.agentName,
						event.config.displayName,
					);
					await this.broadcastProjectsList();
					this.broadcast({
						type: "agent:list",
						agents: await this.opts.configStore.listAgents(),
					});
					break;
				}
				const errs = await this.opts.configStore.saveAgent(event.config);
				if (errs.length) {
					reply({ type: "error", message: errs.join("; ") });
					break;
				}
				// 工具集 / 系统提示词是 pi 的启动参数：保存后标记该智能体的活跃会话待整进程重建，
				// 下一次对话（ensureStarted）就用新配置——否则设置里关掉的工具在旧进程里仍可用
				this.opts.agentManager.markAgentDirty(event.config.displayName);
				this.broadcast({
					type: "agent:list",
					agents: await this.opts.configStore.listAgents(),
				});
				break;
			}
			case "subagent:list": {
				try {
					const { loadSubagentOverrides } = await import("./subagent-store");
					const { getSubagentInfo } = await import("./subagent-info");
					const { SUBAGENT_OVERRIDES_FILE } = await import("@wa-pi/shared");
					const overrides = await loadSubagentOverrides(SUBAGENT_OVERRIDES_FILE);
					const subagents = await getSubagentInfo(overrides);
					reply({ type: "subagent:list", subagents });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "subagent:save-override": {
				try {
					const { saveSubagentOverride, loadSubagentOverrides } = await import(
						"./subagent-store"
					);
					const { getSubagentInfo } = await import("./subagent-info");
					const { SUBAGENT_OVERRIDES_FILE } = await import("@wa-pi/shared");
					await saveSubagentOverride(SUBAGENT_OVERRIDES_FILE, event.override);
					const overrides = await loadSubagentOverrides(SUBAGENT_OVERRIDES_FILE);
					const subagents = await getSubagentInfo(overrides);
					// 保存后广播更新列表给所有前端
					reply({ type: "subagent:list", subagents });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "fs:home": {
				reply({ type: "fs:home", home: homedir() });
				break;
			}
			case "fs:roots": {
				if (process.platform === "win32") {
					const roots: string[] = [];
					for (let i = 67; i <= 90; i++) {
						// 'C'(67) 到 'Z'(90)
						const drive = String.fromCharCode(i) + ":\\";
						if (existsSync(drive)) roots.push(drive);
					}
					reply({ type: "fs:roots", roots });
				} else {
					reply({ type: "fs:roots", roots: ["/"] });
				}
				break;
			}
			case "fs:listDir": {
				try {
					const absPath = expandTilde(event.path);
					const dirents = await readdir(absPath, { withFileTypes: true });
					const entries: DirEntry[] = (
						await Promise.all(
							dirents.map(async (d) => {
								let isDir = d.isDirectory();
								if (d.isSymbolicLink()) {
									try {
										const s = await stat(join(absPath, d.name));
										isDir = s.isDirectory();
									} catch {
										isDir = false;
									}
								}
								return { name: d.name, isDir };
							}),
						)
					).filter((e) => event.showHidden || !e.name.startsWith("."));
					reply({ type: "fs:listDir", path: event.path, entries });
				} catch (e) {
					reply({
						type: "fs:error",
						path: event.path,
						reason: String(e instanceof Error ? e.message : e),
					});
				}
				break;
			}
			case "fs:readFile": {
				try {
					const absPath = expandTilde(event.path);
					const check = await checkPreviewable(absPath);
					if (!check.ok) {
						reply({
							type: "fs:unsupported",
							path: event.path,
							reason: check.reason,
							code: check.code,
							params: check.params,
						});
						break;
					}
					const buffer = await readFile(absPath);
					const content = buffer.toString("base64");
					const mimeType = getMimeType(event.path);
					reply({ type: "fs:readFile", path: event.path, content, mimeType });
				} catch (e) {
					const reason = String(e instanceof Error ? e.message : e);
					// ENOENT 回退：在最近存在祖先目录下递归搜索同名文件
					if (reason.includes("ENOENT")) {
						const resolved = expandTilde(event.path);
						const name = basename(resolved);
						let searchRoot = resolve(resolved, "..");
						while (searchRoot && !existsSync(searchRoot)) {
							const parent = resolve(searchRoot, "..");
							if (parent === searchRoot) {
								searchRoot = "";
								break;
							}
							searchRoot = parent;
						}
						if (searchRoot && name) {
							try {
								const found = await findFileByBasename(searchRoot, name);
								if (found) {
									const check2 = await checkPreviewable(found);
									if (!check2.ok) {
										reply({
											type: "fs:unsupported",
											path: found,
											reason: check2.reason,
											code: check2.code,
											params: check2.params,
										});
										break;
									}
									const buffer = await readFile(found);
									const content = buffer.toString("base64");
									const mimeType = getMimeType(found);
									reply({
										type: "fs:readFile",
										path: event.path,
										content,
										mimeType,
										resolvedPath: found,
									});
									break;
								}
							} catch {
								/* 搜索失败，回退到原始错误 */
							}
						}
					}
					reply({ type: "fs:error", path: event.path, reason });
				}
				break;
			}
			case "fs:upload": {
				try {
					const cwd = await resolveCwdForFsRequest(
						this.opts.projectStore,
						event.projectId,
						event.sessionId,
					);
					const buffer = Buffer.from(event.content, "base64");
					if (buffer.byteLength > MAX_UPLOAD_BYTES) {
						throw new KernelError("attachment.tooLarge", {
							maxMb: MAX_UPLOAD_BYTES / 1024 / 1024,
						});
					}
					const uploadDir = join(cwd, ".wa-pi", "uploads");
					await mkdir(uploadDir, { recursive: true });
					const filePath = await uniquePath(uploadDir, event.name);
					await writeFile(filePath, buffer);
					reply({ type: "fs:upload", id: event.id, path: filePath });
				} catch (e) {
					const payload = toKernelPayload(e);
					reply({
						type: "fs:upload",
						id: event.id,
						path: "",
						error: String(e instanceof Error ? e.message : e),
						code: payload?.code,
						params: payload?.params,
					});
				}
				break;
			}
			case "fs:copy": {
				try {
					const cwd = await resolveCwdForFsRequest(
						this.opts.projectStore,
						event.projectId,
						event.sessionId,
					);
					const expandedSource = expandTilde(event.source);
					const sourceStat = await stat(expandedSource);
					const isDir = sourceStat.isDirectory();

					if (isDir) {
						// 文件夹直接返回真实路径，不再创建软链接
						reply({ type: "fs:copy", id: event.id, path: event.source });
					} else {
						const uploadDir = join(cwd, ".wa-pi", "uploads");
						await mkdir(uploadDir, { recursive: true });
						const name = basename(event.source);
						const destPath = await uniquePath(uploadDir, name);
						await copyFile(expandedSource, destPath);
						reply({ type: "fs:copy", id: event.id, path: destPath });
					}
				} catch (e) {
					reply({
						type: "fs:copy",
						id: event.id,
						path: "",
						error: String(e instanceof Error ? e.message : e),
					});
				}
				break;
			}
			case "fs:search": {
				const requestId = event.requestId || crypto.randomUUID();
				activeSearches.add(requestId);
				const start = Date.now();
				const query = event.query;
				const root = event.root ?? homedir();
				const maxResults = event.maxResults ?? 100;
				const showHidden = event.showHidden ?? false;
				const onlyDirs = event.onlyDirs ?? false;
				const skipDirs = event.skipDirs;

				let buffer: DirEntry[] = [];
				let lastFlush = start;
				const flush = () => {
					if (buffer.length === 0 || !activeSearches.has(requestId)) return;
					reply({
						type: "fs:search:progress",
						requestId,
						query,
						matches: buffer,
						durationMs: Date.now() - start,
						truncated: false,
					});
					buffer = [];
					lastFlush = Date.now();
				};
				const onMatch = (m: DirEntry) => {
					buffer.push(m);
					if (buffer.length >= 50 || Date.now() - lastFlush > 200) flush();
				};

				try {
					const { matches, truncated } = await searchFiles(
						root,
						query,
						showHidden,
						maxResults,
						12,
						onlyDirs,
						onMatch,
						() => !activeSearches.has(requestId),
						skipDirs,
					);
					flush();
					if (activeSearches.has(requestId)) {
						reply({
							type: "fs:search",
							requestId,
							query,
							matches,
							durationMs: Date.now() - start,
							truncated,
						});
					}
				} catch {
					if (activeSearches.has(requestId)) {
						reply({
							type: "fs:search",
							requestId,
							query,
							matches: [],
							durationMs: Date.now() - start,
							truncated: false,
						});
					}
				} finally {
					activeSearches.delete(requestId);
				}
				break;
			}
			case "fs:search:cancel": {
				if (event.requestId) activeSearches.delete(event.requestId);
				break;
			}
			case "fs:recording:append": {
				try {
					const cwd = await resolveCwdForFsRequest(
						this.opts.projectStore,
						event.projectId,
						event.sessionId,
					);
					const uploadDir = join(cwd, ".wa-pi", "uploads");
					await appendChunk(uploadDir, event.recId, event.chunk);
					reply({ type: "fs:recording:append", id: event.id });
				} catch (e) {
					reply({
						type: "fs:recording:append",
						id: event.id,
						error: String(e instanceof Error ? e.message : e),
					});
				}
				break;
			}
			case "fs:recording:finalize": {
				try {
					const cwd = await resolveCwdForFsRequest(
						this.opts.projectStore,
						event.projectId,
						event.sessionId,
					);
					const uploadDir = join(cwd, ".wa-pi", "uploads");
					const path = await finalizeRecording(
						uploadDir,
						event.recId,
						event.finalName,
					);
					reply({ type: "fs:recording:finalize", id: event.id, path });
				} catch (e) {
					reply({
						type: "fs:recording:finalize",
						id: event.id,
						path: "",
						error: String(e instanceof Error ? e.message : e),
					});
				}
				break;
			}
			case "fs:recording:discard": {
				try {
					const cwd = await resolveCwdForFsRequest(
						this.opts.projectStore,
						event.projectId,
						event.sessionId,
					);
					const uploadDir = join(cwd, ".wa-pi", "uploads");
					await discardRecording(uploadDir, event.recId);
					reply({ type: "fs:recording:discard", id: event.id });
				} catch (e) {
					reply({
						type: "fs:recording:discard",
						id: event.id,
						error: String(e instanceof Error ? e.message : e),
					});
				}
				break;
			}
			case "provider:list": {
				const providers = await this.opts.providerStore.load();
				const authStatuses = await loadAuthStatuses();
				reply({ type: "provider:list", providers, authStatuses });
				break;
			}
			case "provider:save": {
				await this.opts.providerStore.save(event.provider);
				// 新建供应商的草稿登录凭证：保存时才落 auth.json（未保存不写 pi 配置）。
				// takeDraft 是取值即删（幂等）；slug 不一致时 commit 返回 false，草稿一并丢弃。
				if (event.draftId) {
					const draft = this.loginManager.takeDraft(event.draftId);
					if (draft) {
						await this.opts.providerStore.commitDraftCredential(
							event.provider.id,
							draft,
						);
					}
				}
				await ensureProviderExtensionRegistered(
					this.opts.providerStore,
					this.opts.generatedDir,
				);
				// provider-extension.ts 已重写，但运行中的 pi session 进程仍加载旧版本，
				// 新增/删除/改 id 的模型在旧 session 里会 "Model not found"。
				// provider-extension 经 -e 固化，热重载（markAllDirty/reloadExtensions）不重读 -e，
				// 必须走整进程重建（markProvidersDirty → skillDirty → _rebuildSession），
				// 让激活会话下次使用时重新 spawn 并加载最新 extension。
				this.opts.agentManager.markProvidersDirty();
				const providers = await this.opts.providerStore.load();
				this.broadcast({
					type: "provider:changed",
					providers,
					authStatuses: await loadAuthStatuses(),
				});
				break;
			}
			case "provider:delete": {
				await this.opts.providerStore.delete(event.id);
				await ensureProviderExtensionRegistered(
					this.opts.providerStore,
					this.opts.generatedDir,
				);
				this.opts.agentManager.markProvidersDirty();
				const providers = await this.opts.providerStore.load();
				this.broadcast({
					type: "provider:changed",
					providers,
					authStatuses: await loadAuthStatuses(),
				});
				break;
			}
			case "provider:login-start": {
				// 登录是长任务（等用户在浏览器/配对页操作），HTTP 只能先受理：
				// 回 loginId，后续进度走 SSE provider:login 事件。
				const { loginId } = await this.loginManager.start(event.slug, {
					...(event.prefer ? { prefer: event.prefer } : {}),
					...(event.draft ? { draft: true } : {}),
				});
				reply({ type: "provider:login-start", slug: event.slug, loginId });
				break;
			}
			case "provider:login-answer": {
				const ok = await this.loginManager.answer(
					event.loginId,
					event.promptId,
					event.value,
				);
				if (!ok) {
					reply({
						type: "error",
						message: "登录会话不存在或已结束",
						status: 400,
					} as any);
				}
				break;
			}
			case "provider:cancel-login": {
				await this.loginManager.cancel(event.loginId, event.slug);
				break;
			}
			case "provider:discard-draft": {
				// 新建供应商取消/关表单：丢弃暂存在内核内存的草稿凭证（无 reply → 200 {ok:true}）
				this.loginManager.dropDraft(event.draftId);
				break;
			}
			case "provider:logout": {
				try {
					await this.loginManager.logout(event.slug);
					reply({
						type: "provider:logout",
						slug: event.slug,
						authStatuses: await loadAuthStatuses(),
					});
				} catch (e) {
					// 登出只改本地文件，失败属于请求错误（400）而不是内核故障：
					// 带 failure.code 让前端能按 i18n 字典渲染
					reply({
						type: "error",
						message: e instanceof Error ? e.message : String(e),
						status: 400,
						failure: { code: "provider.logoutFailed" },
					} as any);
				}
				break;
			}
			case "provider:test": {
				// openai-completions 的 baseUrl 需要带 /v1（拼 /models），用内置目录的正确 baseUrl
				// 纠正 providers.json 里缺后缀的旧值；按 slug 过滤避免同名模型跨 provider 污染。
				// anthropic-messages 的 baseUrl 不带 /v1（testProviderConnection 自己拼 /v1/messages），不覆盖。
				let testBaseUrl = event.baseUrl;
				if (event.api === "openai-completions") {
					try {
						const allModels = await getAllCatalogModels();
						testBaseUrl = resolveProviderBaseUrl(
							event.slug,
							(event.models ?? []).map((m) => m.id),
							event.baseUrl,
							allModels,
							event.api,
						);
					} catch {
						// 目录查询失败：回退用户配置的 baseUrl，不阻断测试
					}
				}
				// oauth 接入方式的供应商在 providers.json 里 apiKey 是空串，直接用会得到
				// `401 Missing gateway API key`（与卡片上「已登录」自相矛盾）。
				// 空 key 时回退到 auth.json 里该 slug 的 OAuth access。
				let testApiKey = event.apiKey;
				if (!testApiKey && event.slug) {
					testApiKey = (await readOAuthAccess(event.slug)) ?? "";
				}
				const result = await testProviderConnection({
					baseUrl: testBaseUrl,
					apiKey: testApiKey,
					api: event.api,
					models: event.models,
					slug: event.slug,
				});
				// failure 结构化透传：前端按 code 查 kernelMsg 字典渲染（优先于 error 兑底串）
				reply({
					type: "provider:test",
					ok: result.ok,
					error: result.error,
					failure: result.failure,
				});
				break;
			}
			case "settings:get": {
				const retry = await loadRetrySettings();
				const httpIdleTimeoutMs = await loadHttpIdleTimeoutMs();
				reply({ type: "settings:current", retry, httpIdleTimeoutMs });
				break;
			}
			case "settings:save": {
				try {
					const retry = await saveRetrySettings(event.retry);
					// httpIdleTimeoutMs 可选：缺省（undefined）不变更，null 恢复默认，数字则校验保存
					let httpIdleTimeoutMs = await loadHttpIdleTimeoutMs();
					if (event.httpIdleTimeoutMs !== undefined) {
						httpIdleTimeoutMs =
							event.httpIdleTimeoutMs === null
								? // 恢复默认必须落盘：只改局部变量的话重启后旧值复活
									await saveHttpIdleTimeoutMs(DEFAULT_HTTP_IDLE_TIMEOUT_MS)
								: await saveHttpIdleTimeoutMs(event.httpIdleTimeoutMs);
					}
					// 运行中的 pi 进程仍持启动时加载的旧 settings；标脏让会话下次
					// 使用时重建进程加载新配置（与 provider:save 一致）。
					this.opts.agentManager.markAllDirty();
					reply({ type: "settings:current", retry, httpIdleTimeoutMs });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "version-history:get": {
				// 线上完整版本历史：内核代拉 + 6 小时缓存（见 version-history.ts），
				// 失败返回空数组（前端用内置/缓存兜底），本接口永不报错。
				// event.refresh：发现新版本但历史里没有它时绕过缓存重拉（发版后不必等 6h）。
				const history = await getRemoteVersionHistory({
					force: event.refresh === true,
				});
				reply({
					type: "version-history:get",
					history,
					source: history.length ? "remote" : "unavailable",
				});
				break;
			}
			case "model:presets": {
				try {
					// pi 内置模型目录（pi-catalog.ts，只读数据，不经 SDK）
					const all = (await getAllCatalogModels()).filter(
						(m) => !isOAuthOnlyProvider(m.provider),
					);
					const map = new Map<string, any>();
					for (const m of all) {
						const k = m.provider;
						if (!map.has(k))
							map.set(k, {
								key: k,
								name: (await getProviderDisplayName(k)) || k,
								baseUrl: m.baseUrl || "",
								api: m.api || "openai-completions",
								baseUrls: {} as Record<string, string>,
								supportsOAuth: providerSupportsOAuth(k),
								models: [] as any[],
							});
						const e = map.get(k)!;
						// 各协议族的 baseUrl 全量带给前端：前端切 API 格式时按所选协议族换 URL
						// （如 OpenCode Go：OpenAI 兼容 /go/openai/v1 ↔ Anthropic /go/anthropic）。
						if (m.api && m.baseUrl && !e.baseUrls[m.api]) e.baseUrls[m.api] = m.baseUrl;
						// 预设统一优先采用 openai-completions 分节的 baseUrl/api：目录按 api 分节排列
						// （如 opencode-go 第一节是 anthropic-messages），取第一条会把预设填成
						// Anthropic 格式 + /go/anthropic，而多数模型实际走 OpenAI 兼容。
						if (m.api === "openai-completions" && e.api !== "openai-completions") {
							e.api = m.api;
							e.baseUrl = m.baseUrl || e.baseUrl;
						} else if (!e.baseUrl && m.baseUrl) e.baseUrl = m.baseUrl;
						e.models.push({
							id: m.id,
							contextWindow: m.contextWindow,
							maxTokens: m.maxTokens,
							supportsVision: (m.input as string[])?.includes("image") ?? false,
						});
					}
					const presets = Array.from(map.values())
						.filter((p: any) => p.models.length > 0)
						.sort((a: any, b: any) => a.key.localeCompare(b.key));
					reply({ type: "model:presets", presets });
				} catch (err) {
					console.error("[ws] model:presets error:", err);
					reply({ type: "model:presets", presets: [] });
				}
				break;
			}
			case "skill:list": {
				try {
					const result = await this.scanSkillsWithExtensions();
					reply({ type: "skill:list", ...result });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "skill:toggle": {
				await this.opts.skillManager.toggleSkill(event.skillName, event.disabled);
				// reload 所有会话让禁用/启用热生效
				this.opts.agentManager.markSkillsDirty();
				const result = await this.scanSkillsWithExtensions();
				this.broadcast({ type: "skill:changed", ...result });
				break;
			}
			case "extension:list": {
				try {
					// latestVersion 不等 registry：先回缓存，后台刷新完重播 extension:changed（见 ExtensionManager.list）
					const { packages } = await this.opts.extensionManager.list(
						(fresh) => this.broadcast({ type: "extension:changed", packages: fresh }),
					);
					reply({ type: "extension:list", packages });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "extension:toggle": {
				try {
					if (event.enabled) {
						await this.opts.extensionManager.enable(event.name);
					} else {
						await this.opts.extensionManager.disable(event.name);
					}
					this.opts.agentManager.markAllDirty();
					const { packages } = await this.opts.extensionManager.list();
					this.broadcast({ type: "extension:changed", packages });
					const skillResult = await this.scanSkillsWithExtensions();
					this.broadcast({ type: "skill:changed", ...skillResult });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "extension:install": {
				// install:done / error / changed 必须显式走 SSE 广播：前端 installPackage 用
				// fire-and-forget 丢弃 HTTP 响应体，仅靠 SSE 事件翻转 installs 占位状态。
				// progress 类型含 "progress" 被 callApi 自动广播，reply 即可。
				try {
					const onProgress = (message: string) =>
						reply({ type: "extension:progress", name: event.name, message });
					const installed = await this.opts.extensionManager.install(
						event.name,
						onProgress,
					);
					// 注册面冲突校验：装完后直接用 pi 的运行时注册表判断（不猜源码）。pi 对重名
					// 命令不拦、加 :1/:2 后缀双侧加载，两个功能重复的插件共存时命令归属取决于
					// 加载顺序。冲突则回滚本次安装；探测失败返回 null → 放行（不阻断正常安装）。
					const owners = await probeCommandPackages();
					const conflicts = owners ? findConflictsFor(owners, installed.name) : [];
					if (conflicts.length > 0) {
						await this.opts.extensionManager
							.uninstall(installed.name)
							.catch(() => undefined);
						this.opts.agentManager.markAllDirty();
						const { packages } = await this.opts.extensionManager.list();
						this.broadcast({ type: "extension:changed", packages });
						const others = [
							...new Set(
								conflicts.flatMap((c) =>
									c.packages.filter((p) => p !== installed.name),
								),
							),
						];
						throw new KernelError(
							"ext.commandConflict",
							{
								name: installed.name,
								other: others.join(" / "),
								names: conflicts.map((c) => `/${c.name}`).join(" / "),
							},
							conflicts.map((c) => `/${c.name} ← ${c.packages.join(",")}`).join("; "),
						);
					}
					this.opts.agentManager.markAllDirty();
					const { packages } = await this.opts.extensionManager.list();
					this.broadcast({ type: "extension:changed", packages });
					// 成功终态：前端据此清除占位卡（真实卡片由上面的 changed 提供）
					this.broadcast({ type: "extension:install:done", name: event.name });
					const skillResult = await this.scanSkillsWithExtensions();
					this.broadcast({ type: "skill:changed", ...skillResult });
				} catch (err) {
					const payload = toKernelPayload(err);
					this.broadcast({
						type: "extension:error",
						name: event.name,
						error: (err as Error).message,
						...(payload ?? {}),
					});
				}
				break;
			}
			case "extension:uninstall": {
				try {
					await this.opts.extensionManager.uninstall(event.name);
					this.opts.agentManager.markAllDirty();
					const { packages } = await this.opts.extensionManager.list();
					this.broadcast({ type: "extension:changed", packages });
					const skillResult = await this.scanSkillsWithExtensions();
					this.broadcast({ type: "skill:changed", ...skillResult });
				} catch (err) {
					const payload = toKernelPayload(err);
					this.broadcast({
						type: "extension:error",
						name: event.name,
						error: (err as Error).message,
						...(payload ?? {}),
					});
				}
				break;
			}
			case "extension:upgrade": {
				try {
					// 包管理器日志行流式回推给请求者（与 install 一致）
					const onProgress = (message: string) =>
						reply({ type: "extension:progress", name: event.name, message });
					const info = await this.opts.extensionManager.upgrade(
						event.name,
						onProgress,
					);
					this.opts.agentManager.markAllDirty();
					if (info.changelog)
						this.broadcast({
							type: "extension:upgrade:done",
							name: event.name,
							changelog: info.changelog,
						});
					const { packages } = await this.opts.extensionManager.list();
					this.broadcast({ type: "extension:changed", packages });
					const skillResult = await this.scanSkillsWithExtensions();
					this.broadcast({ type: "skill:changed", ...skillResult });
				} catch (err) {
					const payload = toKernelPayload(err);
					this.broadcast({
						type: "extension:error",
						name: event.name,
						error: (err as Error).message,
						...(payload ?? {}),
					});
				}
				break;
			}
			case "extension:repair": {
				try {
					// 类型含 "progress" → callApi 自动 SSE 广播，reply 即可（与 install/upgrade 一致）
					const onProgress = (message: string) =>
						reply({ type: "extension:repair:progress", message });
					await this.opts.extensionManager.repair(onProgress);
					this.opts.agentManager.markAllDirty();
					const { packages } = await this.opts.extensionManager.list();
					this.broadcast({ type: "extension:changed", packages });
					this.broadcast({ type: "extension:repair:done" });
					const skillResult = await this.scanSkillsWithExtensions();
					this.broadcast({ type: "skill:changed", ...skillResult });
				} catch (err) {
					// name=repair 不匹配任何 installs/upgrading → 前端落全局 error 区
					const payload = toKernelPayload(err);
					this.broadcast({
						type: "extension:error",
						name: "repair",
						error: (err as Error).message,
						...(payload ?? {}),
					});
				}
				break;
			}
			case "extension:commands:list": {
				// 插件命令页无 session 上下文：传空 sessionId，getCommands 会借用任意
				// 活跃 pi 进程实时拉取命令（无活跃进程返回空数组，不创建孤儿进程）。
				// enabled 已由 AgentManager._fetchCommands 统一合并（对齐 session:commands 路径），
				// 这里不再二次合并，直接透传，避免双份合并逻辑漂移。
				//
				// 唯一的展示层过滤：pi 内置扩展命令（builtinExtension，/mcp、/llama）没有归属包、
				// 没有开关，不属于「附加命令」页。它们**不能**在 AgentManager 层被剔除——同一条
				// 清单还要供 session:commands 路径判定「pi 会不会拦截这条命令」（回显抑制），
				// 剔除会让聊天窗凭空多出一条并不存在的用户消息（见 tui-command-filter 文件头）。
				try {
					const commands = (
						await this.opts.agentManager.getCommands("")
					).filter((c) => c.builtinExtension !== true);
					reply({ type: "extension:commands:list", commands });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "extension:commands:toggle": {
				try {
					await this.opts.extensionManager.setCommandToggle(
						event.packageName,
						event.command,
						event.enabled,
					);
					reply({ type: "extension:commands:toggle", ok: true });
					// 广播命令变更事件：前端据此刷新 / 菜单命令列表（开启/关闭后立即生效）
					this.broadcast({ type: "extension:commands:changed" });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "extension:dialog:respond": {
				// pi 扩展 dialog 应答：直达 ExtUiRegistry.respond（幂等；未知/已应答 id 报 400）
				const ok = extUiRegistry.respond(event.requestId, {
					value: event.value,
					confirmed: event.confirmed,
					cancelled: event.cancelled,
				});
				if (!ok) {
					reply({
						type: "error",
						message: "对话不存在或已应答",
						code: "extui.dialogMissing",
						params: { requestId: event.requestId },
						sessionId: event.sessionId,
					});
					break;
				}
				reply({ type: "extension:dialog:respond", ok: true });
				break;
			}
			case "extension:tui:input": {
				// 扩展 TUI 面板输入：入队 → 由扩展的输入订阅流取走（未就绪则暂存，重连后补发）
				tuiHostRegistry.enqueueInput({
					sessionId: event.sessionId,
					panelId: event.panelId,
					type: event.inputType,
					data: event.data,
					cols: event.cols,
					rows: event.rows,
				});
				reply({ type: "extension:tui:input", ok: true });
				break;
			}
			case "extension:tui:snapshot": {
				// 面板快照（补发，规格 §5.4）：registry 里的元数据 + 最新帧。
				// 未注册会话 / 无面板在快照里同样是「无」，统一回空数组。
				reply({
					type: "extension:tui:snapshot",
					panels: tuiHostRegistry.snapshot(event.sessionId)?.panels ?? [],
				});
				break;
			}
			// ===== 记忆管理 =====
			case "memory:list:page": {
				try {
					const result = await this.opts.memoryStore.listPage({
						scope: event.scope || "global",
						projectId: event.projectId || undefined,
						tab: event.tab,
						kind: event.kind || undefined,
						since: event.since,
						until: event.until,
						offset: event.offset,
						limit: event.limit,
					});
					reply({ type: "memory:list:page", ...result });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "memory:list": {
				try {
					const result = await this.opts.memoryStore.list(event.projectId);
					reply({ type: "memory:list", ...result });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "memory:update": {
				try {
					await this.opts.memoryStore.update(event.entryId, event.text);
					const result = await this.opts.memoryStore.list(event.projectId);
					this.broadcast({ type: "memory:changed", ...result });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "memory:archive": {
				try {
					await this.opts.memoryStore.archive(event.entryId);
					const result = await this.opts.memoryStore.list(event.projectId);
					this.broadcast({ type: "memory:changed", ...result });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "memory:restore": {
				try {
					await this.opts.memoryStore.restore(event.entryId);
					const result = await this.opts.memoryStore.list(event.projectId);
					this.broadcast({ type: "memory:changed", ...result });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "memory:purge": {
				try {
					await this.opts.memoryStore.purge(event.entryId);
					const result = await this.opts.memoryStore.list(event.projectId);
					this.broadcast({ type: "memory:changed", ...result });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "memory:add": {
				try {
					await this.opts.memoryStore.add(event.scope, event.text, event.projectId);
					const result = await this.opts.memoryStore.list(event.projectId);
					this.broadcast({ type: "memory:changed", ...result });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "memory:search": {
				try {
					// 空串参数归一为 undefined：路由层用 "" 表示「未传」，直接下传会让 DAO
					// 按 scope='' / kind='' 过滤而一律零命中
					const { results, totalMatched, hasMore } = await this.opts.memoryStore.search({
						query: event.query,
						scope: event.scope || undefined,
						kind: event.kind || undefined,
						projectId: event.projectId || undefined,
						limit: event.limit,
						includeArchived: event.includeArchived,
						archivedOnly: event.archivedOnly,
						since: event.since,
						until: event.until,
						offset: event.offset,
					});
					reply({ type: "memory:search", results, totalMatched, hasMore });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "instruction:list": {
				try {
					const instructions = await this.opts.memoryStore.listInstructions(
						event.projectId,
					);
					reply({ type: "instruction:list", instructions });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "memory:config:get": {
				try {
					const config = await this.opts.memoryStore.getConfig();
					reply({ type: "memory:config", config });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "memory:config:set": {
				try {
					await this.opts.memoryStore.setConfig(event);
					// 配置变更后标脏所有会话，下次 idle 时 reload 读新配置
					this.opts.agentManager.markAllDirty();
					const config = await this.opts.memoryStore.getConfig();
					this.broadcast({ type: "memory:config", config });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			// ===== 记忆整理（内置任务，任务 9）：提示词只 GET 暴露，无任何写接口；
			// 服务未注册（记忆库打不开降级）时统一 501，与 session:search 同款语义 =====
			case "memory:curation:status:get":
			case "memory:curation:pause":
			case "memory:curation:model:set":
			case "memory:curation:run":
			case "memory:curation:runs:list":
			case "memory:curation:revisions:list":
			case "memory:curation:revision:get":
			case "memory:curation:revision:rollback":
			case "memory:docs:get":
			case "memory:notes:set":
			case "memory:docs:reset":
			case "memory:timeline:list": {
				const cur = this.opts.curationService;
				if (!cur) {
					reply({
						type: "error",
						message: "memory curation unavailable",
						status: 501,
					});
					break;
				}
				try {
					switch (event.type) {
						case "memory:curation:status:get": {
							reply({
								type: "memory:curation:status:get",
								status: await cur.getStatus(),
							});
							break;
						}
						case "memory:curation:pause": {
							await cur.setPaused(event.paused);
							reply({ type: "memory:curation:pause", ok: true, paused: event.paused });
							break;
						}
						case "memory:curation:model:set": {
							await cur.setModel(event.model);
							reply({
								type: "memory:curation:model:set",
								ok: true,
								model: event.model,
							});
							break;
						}
						case "memory:curation:run": {
							reply({
								type: "memory:curation:run",
								run: await cur.runNow("manual", {
									group: event.group,
									projectId: event.projectId,
								}),
							});
							break;
						}
						case "memory:curation:runs:list": {
							reply({
								type: "memory:curation:runs:list",
								runs: await cur.listRuns(event.limit),
							});
							break;
						}
						case "memory:curation:revisions:list": {
							const page = await cur.listRevisionsPage({ offset: event.offset, limit: event.limit });
							reply({
								type: "memory:curation:revisions:list",
								...page,
							});
							break;
						}
						case "memory:curation:revision:get": {
							reply({
								type: "memory:curation:revision:get",
								diff: await cur.getRevisionDiff(event.revisionId),
							});
							break;
						}
						case "memory:curation:revision:rollback": {
							const newId = await cur.rollback(event.revisionId);
							reply({
								type: "memory:curation:revision:rollback",
								ok: true,
								revisionId: newId,
							});
							break;
						}
						case "memory:docs:get": {
							reply({
								type: "memory:docs:get",
								docs: await cur.getDocs(event.projectId || undefined),
							});
							break;
						}
						case "memory:notes:set": {
							await cur.setNotes(
								event.scope,
								event.projectId || undefined,
								event.content,
							);
							reply({ type: "memory:notes:set", ok: true });
							break;
						}
						case "memory:docs:reset": {
							const docKey = await cur.resetSummary(event.scope, event.projectId);
							reply({ type: "memory:docs:reset", ok: true, docKey });
							break;
						}
						case "memory:timeline:list": {
							const { items, hasMore } = await cur.listTimeline(
								event.projectId || undefined,
								event.limit,
								event.offset,
							);
							reply({ type: "memory:timeline:list", items, hasMore });
							break;
						}
					}
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			// ===== 内置知识库（任务 10：REST 与 WS 共用同一批事件）=====
			case "knowledge:list": {
				try {
					reply({ type: "knowledge:list", kbs: this.kbStore().listKbs() });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "knowledge:preview": {
				try {
					const folderPath = String(event.folderPath ?? "").trim();
					if (!folderPath) {
						reply({ type: "error", message: "folderPath 必填" });
						break;
					}
					if (!existsSync(folderPath)) {
						reply({ type: "error", message: `目录不存在：${folderPath}` });
						break;
					}
					// 低频交互路径，但目录可能很大：用异步扫描让出事件循环，避免卡住 SSE 心跳
					// （同步 readdirSync 曾把前端看门狗饿断）。excludePaths（扫描第 1 层）未接线，省略 = 不过滤
					const preview = await (this.opts.kbScanFolder ?? scanFolderAsync)(folderPath);
					// 计划令牌：记住本次可索引清单，创建时比对是否过期（任务 9，S13）。
					// 目录统一按绝对路径记（与创建侧的 resolve 一致），相对路径不会误判目录不符。
					const planToken = rememberPreview(
						resolve(folderPath),
						preview.indexable.map((f) => f.relPath),
					);
					reply({
						type: "knowledge:preview",
						planToken,
						preview: {
							totalFiles: preview.indexable.length,
							totalBytes: preview.indexable.reduce((sum, f) => sum + f.size, 0),
							skippable: preview.skips.map((s) => ({ path: s.path, reason: s.reason })),
						},
					});
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "knowledge:create": {
				try {
					const rawFolderPath = String(event.folderPath ?? "").trim();
					if (!rawFolderPath) {
						reply({ type: "error", message: "folderPath 必填" });
						break;
					}
					// 库根必须是绝对路径：相对路径会在索引期随 cwd 漂移，检索时的库根前缀校验也依赖它。
					// `~` 展开是 shell 的职责，这里不代劳——直接报错让用户给绝对路径。
					if (rawFolderPath.startsWith("~")) {
						reply({
							type: "error",
							message: `请使用绝对路径（不支持 ~ 展开）：${rawFolderPath}`,
						});
						break;
					}
					const folderPath = resolve(rawFolderPath);
					if (!existsSync(folderPath)) {
						reply({ type: "error", message: `目录不存在：${folderPath}` });
						break;
					}
					// 同一文件夹只允许登记一个库：realpath 归一后比对（symlink/尾斜杠等不同写法实为同一目录），
					// 重复索引同一份资料只会浪费空间与检索排序；fail-fast 放在扫描比对之前，不白扫一遍
					const incomingReal = kbPathReal(folderPath);
					const duplicated = this
						.kbStore()
						.listKbs()
						.find((k) => kbPathReal(k.folderPath) === incomingReal);
					if (duplicated) {
						reply({
							type: "error",
							message: `该文件夹已登记为知识库「${duplicated.name}」，同一文件夹不能重复添加`,
						});
						break;
					}
					// 预览后目录可能已被改动：有有效 token 就重扫一次比对，只报告差异、不阻断创建
					// （索引管线本身会按最新目录重建，用户看到的预览只是信息，不是白名单）
					const planToken = String(event.planToken ?? "").trim();
					let planChanged: { added: string[]; removed: string[] } | undefined;
					// 先 peek（只判存在/过期/目录一致）再决定要不要扫：无效令牌不白扫一遍全目录
					if (planToken && peekPreviewPlan(planToken, folderPath).hit) {
						try {
							const current = await (this.opts.kbScanFolder ?? scanFolderAsync)(folderPath);
							const diff = evaluatePreviewPlan(
								planToken,
								folderPath,
								current.indexable.map((f) => f.relPath),
							);
							if (diff.hit && diff.changed) {
								planChanged = { added: diff.added ?? [], removed: diff.removed ?? [] };
							}
						} catch (err) {
							// 比对是纯提示性质：扫描失败（网络盘掉线/权限回收）不能连坐创建，按未命中处理
							console.warn("[knowledge] 预览计划比对失败，按未命中处理：", err);
						}
					}
					const kb = this.kbStore().createKb({
						folderPath,
						name: event.name,
						description: event.description,
					});
					reply({ type: "knowledge:create", kb, ...(planChanged ? { planChanged } : {}) });
					this.startKbIndex(kb.id);
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "knowledge:index": {
				try {
					const store = this.kbStore();
					const kb = store.getKb(event.kbId);
					if (!kb) {
						reply({ type: "error", message: `知识库不存在：${event.kbId}` });
						break;
					}
					if (store.getJob(event.kbId)) {
						reply({ type: "error", message: `知识库 ${event.kbId} 已有进行中的索引任务` });
						break;
					}
					reply({ type: "knowledge:index", kb });
					this.startKbIndex(event.kbId);
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "knowledge:cancel": {
				try {
					const entry = this.kbRuns.get(event.kbId);
					if (!entry || (!entry.abort && !entry.watch?.indexing)) {
						reply({ type: "error", message: "该库没有进行中的索引任务" });
						break;
					}
					entry.abort?.abort();
					// watcher 源触发的自动索引走 watcher 内部 signal，一并取消（最终审查修复：
					// 此前只查手动索引登记，watcher 触发的索引无法取消）；只中止当前轮，
					// 监听/轮询继续存活接后续变更
					entry.watch?.cancelIndex();
					// 取消语义（恢复原状态/删 job 行）由 indexer 收尾完成；即时返回当前快照
					const kb = this.kbStore().getKb(event.kbId);
					if (!kb) {
						reply({ type: "error", message: `知识库不存在：${event.kbId}` });
						break;
					}
					reply({ type: "knowledge:cancel", kb });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "knowledge:delete": {
				try {
					const store = this.kbStore();
					if (!store.getKb(event.kbId)) {
						reply({ type: "error", message: `知识库不存在：${event.kbId}` });
						break;
					}
					// 索引进行中禁止删除：runIndex 持有每库 db 句柄，Windows 上删不掉文件
					//（POSIX 也会留下无主写入）；前端先 cancel 再 delete
					if (store.getJob(event.kbId)) {
						reply({ type: "error", message: "索引进行中，请先取消再删除" });
						break;
					}
					// 同步拆文件监听并清登记（最终审查修复：ready 库此前留孤儿 watcher，
					// 60s 轮询+反复 warn 直到重启）。getJob 检查已保证此刻无索引在跑
					//（watcher 触发的索引同样建 job 行），stop 安全；无 watcher 时幂等 no-op
					this.kbWatchDetach(event.kbId);
					store.deleteKb(event.kbId);
					clearKbFailures(event.kbId);
					reply({ type: "knowledge:delete", ok: true });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "knowledge:update": {
				try {
					const store = this.kbStore();
					if (!store.getKb(event.kbId)) {
						reply({ type: "error", message: `知识库不存在：${event.kbId}` });
						break;
					}
					if (event.name !== undefined || event.description !== undefined) {
						store.updateKbMeta(event.kbId, {
							name: event.name,
							description: event.description,
						});
					}
					if (event.autoWatch !== undefined) {
						store.setAutoWatch(event.kbId, event.autoWatch);
						// 运行中 watcher 感知开关切换（最终审查修复）：开 → 给 ready 库挂监听
						//（内部守卫：scanning/error 不挂，等索引收尾再挂）；关 → 拆监听清登记
						if (event.autoWatch) this.kbWatchAttach(event.kbId);
						else this.kbWatchDetach(event.kbId);
					}
					reply({ type: "knowledge:update", kb: store.getKb(event.kbId)! });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "knowledge:failed": {
				try {
					if (!this.kbStore().getKb(event.kbId)) {
						reply({ type: "error", message: `知识库不存在：${event.kbId}` });
						break;
					}
					reply({ type: "knowledge:failed", failures: getKbFailures(event.kbId) });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "knowledge:rerank": {
				try {
					const { rerankerStatus } = await import("./knowledge/reranker");
					const settings = await loadKnowledgeRerankSettings();
					reply({
						type: "knowledge:rerank",
						enabled: settings.enabled,
						...rerankerStatus(),
					});
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "knowledge:rerank:save": {
				try {
					const settings = await saveKnowledgeRerankSettings({ enabled: event.enabled === true });
					const { prepareReranker, unloadReranker, rerankerStatus } = await import("./knowledge/reranker");
					if (settings.enabled) {
						// 后台下载/加载，不阻塞响应；状态由前端轮询 GET 获取
						void prepareReranker();
					} else {
						void unloadReranker();
					}
					reply({ type: "knowledge:rerank", enabled: settings.enabled, ...rerankerStatus() });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "knowledge:rerank:retry": {
				try {
					const { prepareReranker, rerankerStatus } = await import("./knowledge/reranker");
					void prepareReranker();
					const settings = await loadKnowledgeRerankSettings();
					reply({ type: "knowledge:rerank", enabled: settings.enabled, ...rerankerStatus() });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "knowledge:health": {
				try {
					if (!this.kbStore().getKb(event.kbId)) {
						reply({ type: "error", message: `知识库不存在：${event.kbId}` });
						break;
					}
					const { diagnoseKb } = await import("./knowledge/diagnostics");
					reply({
						type: "knowledge:health",
						diagnostic: await diagnoseKb(this.kbContext(), event.kbId),
					});
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "knowledge:doctor": {
				try {
					const { runDoctor } = await import("./knowledge/doctor");
					reply({ type: "knowledge:doctor", report: await runDoctor(this.kbContext()) });
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			// ===== MCP 域（rest 与 ws 共用路由层的 handlers，规格 §7） =====
			// 数据来源：盘上配置走 McpFile（唯一写入者），运行状态走按 cwd 的 McpAdmin
			// （`pi mcp list --json`，唯一读取者）。旧 McpStore / mcp-connector 已删除。
			case "mcp:list": {
				try {
					const payload = await this.mcpHandlers.list(event.projectId);
					reply({
						type: "mcp:list",
						projectId: event.projectId,
						servers: payload.servers,
					});
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "mcp:save": {
				try {
					const res = await this.mcpHandlers.save({
						projectId: event.projectId,
						config: event.config,
						originalName: event.originalName,
					});
					// 校验失败不是异常（字段级错误只有 REST 面能承载：ErrorEvent 无 errors 字段），
					// WS 面退化为「首条字段错误」的纯文案（无 code → 前端原样展示）。
					// mcp:changed 由 handler 在写盘成功后自行广播，此处不重复。
					if (!res.ok) {
						throw new Error(
							res.errors.map((e) => `${e.field}: ${e.message}`).join("；"),
						);
					}
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "mcp:delete": {
				try {
					await this.mcpHandlers.remove({
						serverName: event.serverName,
						projectId: event.projectId,
					});
				} catch (err) {
					replyError(reply, err);
				}
				break;
			}
			case "mcp:test": {
				// mcp:testResult 只走 SSE 广播（handler 内 broadcast）：前端用 fire-and-forget
				// 丢弃 HTTP 响应体，仅靠 SSE 事件翻转 testingServers。失败也在事件里表达，不抛。
				await this.mcpHandlers.test({
					serverName: event.serverName,
					projectId: event.projectId,
				});
				break;
			}
			case "mcp:listTools": {
				// 与 mcp:test 同理：mcp:tools 只走 SSE 广播，不 reply。
				await this.mcpHandlers.listTools({
					serverName: event.serverName,
					projectId: event.projectId,
				});
				break;
			}
			// ---------- IM 渠道机器人域（Task 7） ----------
			// channelManager 可空：未启用时列表类返回空，写操作不走（前端不暴露入口）。
			// create/update/delete 用 try/catch：ChannelManager 抛错 → reply error → callApi 映射 HTTP 400；
			// ChannelConflictError（Bot ID 冲突）额外携带 status:409 → callApi 映射 HTTP 409。
			case "channels:list": {
				const channels = this.opts.channelManager
					? await this.opts.channelManager.listWithStatus()
					: [];
				reply({ type: "channels:current", channels });
				break;
			}
			case "channels:create":
			case "channels:update":
			case "channels:delete": {
				try {
					const cm = this.opts.channelManager!;
					if (event.type === "channels:create") await cm.create(event.channel);
					else if (event.type === "channels:update")
						await cm.update(event.id, event.channel);
					else await cm.remove(event.id);
					reply({
						type: "channels:current",
						channels: await cm.listWithStatus(),
					});
				} catch (err) {
					reply({
						type: "error",
						message: (err as Error).message,
						...(err instanceof ChannelConflictError ? { status: 409 } : {}),
					});
				}
				break;
			}
			case "channels:agent-usage": {
				const usage = await this.opts.channelManager!.agentUsage(event.agentName);
				reply({
					type: "channels:agent-usage-result",
					agentName: event.agentName,
					...usage,
				});
				break;
			}
			case "channel-conversations:list": {
				const conversations = this.opts.channelManager
					? await this.opts.channelManager.listConversations()
					: [];
				reply({ type: "channel-conversations:current", conversations });
				break;
			}
			case "contacts:list": {
				const contacts = this.opts.channelManager
					? await this.opts.channelManager.listContacts(event.channelId || undefined)
					: [];
				reply({ type: "contacts:current", contacts });
				break;
			}
			case "contacts:rename": {
				if (!this.opts.channelManager) {
					reply({
						type: "error",
						message: "通讯录未启用",
						code: "contacts.disabled",
						status: 400,
					});
					break;
				}
				try {
					const c = await this.opts.channelManager.renameContact(
						event.id,
						event.remark,
					);
					if (!c) {
						reply({
							type: "error",
							message: "联系人不存在",
							code: "contacts.notFound",
							params: { id: event.id },
							status: 404,
						});
						break;
					}
					this.broadcast({ type: "contacts:changed" });
					reply({
						type: "contacts:current",
						contacts: await this.opts.channelManager.listContacts(),
					});
				} catch (err) {
					reply({
						type: "error",
						message: (err as Error).message,
						status: 500,
					});
				}
				break;
			}
			case "contacts:ensure": {
				if (!this.opts.channelManager) {
					reply({
						type: "error",
						message: "通讯录未启用",
						code: "contacts.disabled",
						status: 400,
					});
					break;
				}
				try {
					const c = await this.opts.channelManager.ensureContact(
						event.kind === "person"
							? { channelId: event.channelId, kind: "person", userId: event.userId! }
							: { channelId: event.channelId, kind: "group", chatId: event.chatId! },
					);
					reply({ type: "contacts:ensured", contact: c });
				} catch (err) {
					reply({
						type: "error",
						message: (err as Error).message,
						status: 500,
					});
				}
				break;
			}
			case "contacts:sync-wecom": {
				if (!this.opts.channelManager) {
					reply({
						type: "error",
						message: "通讯录未启用",
						code: "contacts.disabled",
						status: 400,
					});
					break;
				}
				try {
					const { added, updated } =
						await this.opts.channelManager.syncWecomContacts(
							event.channelId,
							event.keywords,
						);
					this.broadcast({ type: "contacts:changed" });
					reply({ type: "contacts:sync-wecom-result", added, updated });
				} catch (err) {
					reply({
						type: "error",
						message: (err as Error).message,
						status: 500,
					});
				}
				break;
			}
			// mock 端点（测试专用，事件类型未进 WSClientEvent 联合，用 as any 兜底）
			case "channels:mock-inbound" as any: {
				this.opts.channelManager?.mockInbound(
					(event as any).id,
					(event as any).chatId,
					(event as any).text,
					{
						fromUserId: (event as any).fromUserId,
						chatType: (event as any).chatType,
					},
				);
				reply({ type: "ok" } as any);
				break;
			}
			case "channels:mock-outbox" as any: {
				const messages =
					this.opts.channelManager?.mockOutbox((event as any).id) ?? [];
				reply({ type: "ok", messages } as any);
				break;
			}
		}
	}

	/**
	 * 引导（steer）注入消息成功后，若会话标题为空则用消息前 20 字补全并广播 projects:list，
	 * 与 agent:prompt 的 fillSessionTitleIfEmpty 行为一致。补全失败不影响注入主流程。
	 */
	private async fillEmptySessionTitle(
		sessionId: string,
		text: string,
	): Promise<void> {
		try {
			const filled = await this.opts.projectStore.fillSessionTitleIfEmpty(
				sessionId,
				text.slice(0, 20),
			);
			if (filled) {
				await this.broadcastProjectsList();
			}
		} catch (err) {
			console.error(`[ws-server] 引导后自动补全标题失败 ${sessionId}:`, err);
		}
	}
}
