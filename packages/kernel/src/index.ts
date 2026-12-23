import { ConfigStore } from "./config-store";
import { detectBash } from "./shell-detect";
import { createCascadingProjectStore } from "./subagent-cascade-store";
import { createMemoryAwareProjectStore } from "./memory/curation/project-hooks";
import { MemoryCurationService } from "./memory/curation/service";
import { createPiCurationModelRunner } from "./memory/curation/model-adapter";
import { readSessionHistory } from "./session-history";
import { ProviderStore } from "./provider-store";
import { syncCompactionOverrides } from "./compaction-overrides";
import { AgentManager, IDLE_REAP_THRESHOLD_MS } from "./agent-manager";
import { BackgroundTaskManager } from "./background-tasks";
import { createBackgroundToolHandler } from "./background-task-tools";
import {
	createBackgroundTaskDeliverer,
	deliverIfResult,
	flushHeldDeliveries,
} from "./background-task-deliver";
import { WSServer } from "./ws-server";
import { createSessionSearchService } from "./session-search/service";
import { closeAllSessionSearchDbs } from "./session-search/db";
import { SkillManager } from "./skill-manager";
import { ExtensionManager } from "./extension-manager";
import { MemoryStore } from "./memory-store";
import { MemoryDao } from "./memory/dao";
import { closeAllMemoryDbs, openMemoryDb } from "./memory/db";
import { importLegacyMemories } from "./memory/import";
import { migrateGlobalMcpFile, normalizeMcpStdioCwd } from "./mcp-migrate";
import { migrateLegacySessions } from "./migrate";
import { ensureProviderExtensionRegistered } from "./provider-extension";
import { getBuiltinProviderIds } from "./pi-catalog";
import { refreshCatalogAndRegenerate } from "./model-catalog-refresh";
import { ensureBridgeExtension } from "./bridge-extension";
import { ensureWebAccessExtension } from "./web-access-deploy";
import { ensurePiSpeedReady } from "./pi-speed-deploy";
import { ensureCuaReady } from "./cua-deploy";
import { deployTuiHostExtension } from "./tui-host-deploy";
import { ensureSystemProject } from "./ensure-system-project";
import { cleanupExpiredWorkdirs } from "./workdir-cleaner";
import { sweepOrphanRunning } from "./subagent-instance-store";
import { ensurePromptsConfig } from "./system-prompt";
import { ensureSubagentOverrides } from "./subagent-store";
import { ensureToolBinaries } from "./tool-binaries";
import {
	loadTrashSettings,
	ensureHttpIdleTimeout,
	applySystemProxy,
	ensureDefaultTools,
	ensureShellPath,
	normalizeLegacyCodemode,
	startSystemProxyWatcher,
	refreshSystemProxyOnFailure,
	loadSessionDir,
} from "./settings-store";
import { classifySdkError } from "./sdk-errors";
import { onProxyStatus, setUpstreamFailHook } from "./proxy-relay";
import { SdkEventThrottle, SubagentProgressThrottle } from "./event-throttle";
import { cleanupRecordingTemp } from "./recording-store";
import { createCrashLogger, installCrashHandlers } from "./crash-logger";
import { ChannelManager } from "./channel-manager";
import { WecomAdapter } from "./channels/wecom-adapter";
import { MockAdapter } from "./channels/mock-adapter";
import {
	TaskScheduler,
	resolveTaskModel,
	waitForSessionSettle,
} from "./scheduler";
import { createFolderTaskStore } from "./scheduler-task-store";
import { TaskFolderWatcher } from "./scheduler-watcher";
import { buildPurgeDeps, purgeTaskContext } from "./scheduler-context";
import {
	assembleSchedulerPrompt,
	prepareSchedulerSession,
} from "./scheduler-session";
import { migrateLegacySchedulerFiles } from "./scheduler-migrate";
import { atomicWrite, ensureScheduledTasksAssets } from "./scheduler-assets";
import { buildSchedulerProjects } from "./scheduler-projects";
import {
	parseImPushMentions,
	createImPushTool,
	createListContactsTool,
} from "./tools/robot-push";
import { createPreviewOpenTool } from "./preview-tools";
import type { ImPushInjection } from "./agent-manager";
import { expandSkillTokens } from "./channels/skill-expand";
import {
	WS_PORT,
	WA_PI_DIR,
	BUILTIN_SKILLS_DIR,
	SYSTEM_PROJECT_CWD,
	SYSTEM_PROJECT_ID,
	PROMPTS_FILE,
	PROJECTS_FILE,
	SUBAGENT_OVERRIDES_FILE,
	SCHEDULED_TASKS_FILE,
	EXECUTION_RECORDS_FILE,
	KERNEL_INFO_FILE,
	assertBunVersionOrExit,
	ensureBunBeBunEnv,
} from "@wa-pi/shared";
import { KernelError, toKernelPayload } from "./kernel-error";
import { restoreWatchers } from "./knowledge/watcher";
import type { ExecutionRecord, ScheduledTask, PushResult, SessionEntity } from "@wa-pi/shared";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { WSServerEvent } from "@wa-pi/shared";

/**
 * 启动时确保 web-search.json 的 provider/workflow 为默认值（不弹 curator）。
 * 只合并覆盖这两个键，保留用户手动配置的其他字段（如各 provider 的 API key）。
 */
async function ensureWebSearchConfig(waPiDir: string): Promise<void> {
	const configPath = join(waPiDir, "web-search.json");
	// 默认 anysearch：匿名可用、无需 API key，开箱即用；
	// 用户如需其他 provider，显式配置 provider 字段即可（不会被覆盖）。
	const defaults = { provider: "anysearch", workflow: "auto-summary" };
	try {
		await mkdir(waPiDir, { recursive: true });
		let existing: Record<string, unknown> = {};
		try {
			existing = JSON.parse(await readFile(configPath, "utf8"));
		} catch {
			/* 文件不存在或损坏 → 用默认值 */
		}
		const config = { ...existing, ...defaults };
		await writeFile(configPath, JSON.stringify(config) + "\n", "utf8");
	} catch {
		/* 静默忽略 */
	}
}

/**
 * 最近一次本地交互会话实际使用的模型（同步读，整理任务低频调用）。
 * 规格语音（4.4.6）：curationModel=null 时后端解析顺序①：从会话记录读最近一次
 * 本地交互会话（非 IM/定时、未删除、非占位）实际使用的模型——读该会话 jsonl 中
 * 最后一条成功 assistant 消息的 provider/model。取不到（无会话/文件缺失/损坏）
 * 返回 null，由 resolveCurationModel 退回调度器兑底（首个 provider 首模型）。
 */
function readLastInteractiveModelSync(): string | null {
	try {
		const data = JSON.parse(readFileSync(PROJECTS_FILE, "utf8")) as {
			sessions?: SessionEntity[];
		};
		const latest = (data.sessions ?? [])
			.filter(
				(s) =>
					s.deletedAt === undefined &&
					s.placeholder !== true &&
					s.source !== "im" &&
					s.source !== "scheduler",
			)
			.sort((a, b) => b.lastActivity - a.lastActivity)[0];
		if (!latest) return null;
		let found: string | null = null;
		for (const line of readFileSync(latest.piSessionFile, "utf8").split("\n")) {
			if (!line.trim()) continue;
			try {
				const e = JSON.parse(line) as {
					type?: string;
					message?: { role?: string; provider?: unknown; model?: unknown; stopReason?: unknown };
				};
				const m = e.message;
				if (
					e.type === "message" &&
					m?.role === "assistant" &&
					m.stopReason !== "error" &&
					typeof m.provider === "string" &&
					typeof m.model === "string"
				) {
					found = `${m.provider}/${m.model}`;
				}
			} catch {
				/* 坏行跳过 */
			}
		}
		return found;
	} catch {
		return null; // projects.json / jsonl 缺失或损坏：降级为未知，由兑底顺序接管
	}
}

/**
 * 生产 SessionReader（整理任务的 readSessionTranscript deps）。
 * - 普通会话：projectStore 查会话记录 → readSessionHistory 读当前分支消息
 *   （压缩感知）→ 拼 "role: 正文" 文本；来源按会话 source 归类；
 * - legacy 原料行（sessionId 以 legacy: 开头）：ref 是旧 execution memory id，
 *   正文直读 memories 表；来源归 scheduler（非本地交互，不作画像候选）。
 * 任何失败（文件缺失/损坏/无正文）返回 null，调用方跳过该候选，不写库。
 */
async function readCurationTranscript(
	sessionId: string,
	ref: string,
	projectStore: { load(): Promise<{ sessions: SessionEntity[] }> },
): Promise<{
	content: string;
	source: "interactive" | "scheduler" | "im";
	projectId: string;
} | null> {
	try {
		if (sessionId.startsWith("legacy:")) {
			const row = openMemoryDb(WA_PI_DIR)
				.query("SELECT content, project_id FROM memories WHERE id = ? AND kind = 'execution'")
				.get(ref) as { content: string; project_id: string | null } | null;
			if (!row?.content?.trim()) return null;
			return {
				content: String(row.content),
				source: "scheduler",
				projectId: row.project_id ?? "",
			};
		}
		const { sessions } = await projectStore.load();
		const s = sessions.find((x) => x.id === sessionId);
		if (!s) return null;
		const msgs = await readSessionHistory(ref || s.piSessionFile);
		const lines: string[] = [];
		for (const m of msgs) {
			const c = (m as { content?: unknown }).content;
			const body =
				typeof c === "string"
					? c
					: Array.isArray(c)
						? c
							.filter((x: { type?: string }) => x?.type === "text")
							.map((x: { text?: string }) => x.text ?? "")
							.join("\n")
						: "";
			if (!body.trim()) continue;
			lines.push(`${m.role}: ${body}`);
		}
		const content = lines.join("\n\n");
		if (!content.trim()) return null;
		const source = s.source === "im" ? "im" : s.source === "scheduler" ? "scheduler" : "interactive";
		return { content, source, projectId: s.projectId };
	} catch {
		return null;
	}
}

export async function startKernel(opts?: {
	staticDir?: string;
	port?: number;
}): Promise<{
	port: number;
	stop: () => Promise<void>;
	/** 后台任务管理器（集成测试与后续 WS 命令接线用） */
	backgroundTasks: BackgroundTaskManager;
}> {
	// 强制校验 Bun ≥ 1.4.0：版本不满足立即退出，避免定时任务按 UTC 静默错 8 小时。
	// 三条启动链（dev:kernel / dev:desktop / 打包 sidecar）都汇聚到 startKernel，
	// 这里作为最终守卫；dev.ts 另有快速失败提示。打包 sidecar 固定 1.4.0 理论不触发。
	assertBunVersionOrExit();

	// 启动期心跳：编译产物（bun --compile）下，启动阶段的 await 存在「事件循环被判定为空
	// → 进程提前以 code 0 退出」的竞态：某些异步完成（文件读、模块加载等）不被登记为
	// 待处理 handle，若此刻又没有别的 handle，Bun 就直接正常退出。表现见本轮 P0：打包版内核
	// 只打印一行 defaultTools 就静默退出、应用永远不就绪；而**源码/dev 形态不复现**
	// （故单测/typecheck/E2E 全绿也照样出坏包）。用 1s 心跳兜住整个启动过程，
	// HTTP 监听后立即清掉——不留常驻 handle，不影响空闲功耗与退出语义。
	const startupKeepAlive = setInterval(() => {}, 1000);

	// 编译产物形态下子进程（pi RPC / bun add / MCP 服务器）的运行时仍是编译产物，
	// 需 BUN_BE_BUN=1 才充当 bun CLI；此处写入 process.env 供所有子进程继承。
	ensureBunBeBunEnv();

	// 内置默认工具清单对齐（settings.json.defaultTools）：pi 引擎默认激活集仅
	// read/bash/edit/write，grep/find/ls 注册但未激活；wa-pi 产品语义是内置工具
	// 全放行，用 defaultTools 替换默认激活集——不生成硬白名单，扩展/MCP 工具仍
	// 全放行。Windows 上的命令工具按本机能力落地：探测到 bash（Git Bash / Cygwin /
	// MSYS2 / WSL，见 shell-detect.ts）就用 bash，没有才回退 powershell。未配置或
	// 仍是自动写入的清单时写入/升级；用户自定义不被覆盖。
	const defaultToolsOutcome = await ensureDefaultTools();
	if (process.platform === "win32") {
		// 探测一次，同时决定默认工具清单与 shellPath：引擎自己只认 ProgramFiles
		// 两处 + PATH，注册表 / LOCALAPPDATA / C:\msys64 这些位置靠 shellPath 告知。
		const bashPath = detectBash();
		const shellPathOutcome = await ensureShellPath(bashPath);
		console.log(
			bashPath
				? `[tools] bash 已检测到（${bashPath}），命令工具默认使用 bash${shellPathOutcome === "written" ? "，已写入 settings.json shellPath" : ""}`
				: "[tools] 未检测到 bash，命令工具回退 powershell",
		);
	}
	// Codemode only 档移除后的存量清理（full 归位 compat、删 pi 引擎键 codemode.mode）
	await normalizeLegacyCodemode();
	if (defaultToolsOutcome !== "kept") {
		console.log(
			"[tools] 默认内置工具清单已写入 settings.json.defaultTools（新 pi 会话生效）",
		);
	}
	// 让 kernel 内部用到的 pi 扩展包代码在本进程内解析到 ~/.pi/agent 作为 agent 目录；
	// RPC 模式下 pi 子进程的环境变量由 AgentManager 在 spawn 时逐个注入
	// （PI_CODING_AGENT_DIR=WA_PI_DIR）。
	process.env.PI_CODING_AGENT_DIR = WA_PI_DIR;

	// 启用 pi 0.84.2+ 的实验性严格 JSON-schema 约束采样
	// （对内置 read/bash/edit/write 工具的输出做约束解码，提升工具调用稳定性）。
	// 经 rpc-client 的 process.env 展开，自动覆盖主会话与子代理 spawn 的 pi 进程。
	process.env.PI_EXPERIMENTAL = "1";

	// 全局异常兜底（尽早注册）：任何未捕获异常/unhandledRejection 写入崩溃日志 +
	// 广播 error 给前端，绝不退出进程。bun 默认对未捕获 rejection 终止进程，
	// 历史中曾因此杀死 kernel（发消息回复部分内容后 SSE 断开，日志仅 code=null 无堆栈）。
	// broadcast 在下方 server 就绪后赋值（此前为 null，仅写日志）。
	let crashBroadcast: ((e: { type: "error"; message: string }) => void) | null =
		null;
	const crashLogger = createCrashLogger(
		join(WA_PI_DIR, "logs", "kernel-crash.log"),
	);

	installCrashHandlers(process, crashLogger, (e) => crashBroadcast?.(e));

	// 确保内置技能目录存在
	await mkdir(BUILTIN_SKILLS_DIR, { recursive: true });
	// 确保 sessions 目录存在（Pi SDK SessionManager.open 需要）
	await mkdir(`${WA_PI_DIR}/sessions`, { recursive: true });
	// 自定义新会话目录（全局设置，只影响新建会话）：pi 1.8.0 打开会话时不再建目录、
	// 首写才建，提前建一次避免用户看到「目录不存在」类错误；空串（默认目录）不处理。
	// 若用户把一个已存在的普通文件路径（如 D:\notes.txt）填进了会话目录，这里会拋
	// EEXIST——提前建目录只是保险，pi 1.8.0 首写会自己 mkdirSync(dirname, {recursive:true})，
	// 建不成不应阻断 kernel 启动，告警后继续。
	const customSessionDir = await loadSessionDir();
	if (customSessionDir) {
		try {
			await mkdir(customSessionDir, { recursive: true });
		} catch (err) {
			console.warn(`[kernel] 自定义会话目录创建失败（不影响启动，首次写会话时 pi 会重试创建）: ${customSessionDir}`, err);
		}
	}

	const configStore = new ConfigStore();
	// 永久删除会话时级联清理其子代理转录目录（规格 §10；软删除不清理）。
	// 这是生产环境唯一的 store 构造点，装饰器挂在这里即覆盖全部永久删除入口。
	// 记忆整理：外层再包记忆感知装饰——软删会话传播知识失效、回收站恢复撤销失效（§4.3.1）。
	// 记忆库打不开（磁盘满/库损坏）时退回纯级联 store：只损失失效即时性，不影响启动。
	let projectStore = createCascadingProjectStore();
	try {
		projectStore = createMemoryAwareProjectStore(projectStore, openMemoryDb(WA_PI_DIR));
	} catch (err) {
		console.warn("[kernel] 记忆库打开失败，会话删除不传播知识失效（不影响启动）:", err);
	}
	const providerStore = new ProviderStore();
	// 压缩预算同步（pi 0.86+ modelOverrides）：失败不影响启动；写在 pi 子进程 spawn 前以保证首个会话生效
	await syncCompactionOverrides().catch(() => {});
	const skillManager = new SkillManager(WA_PI_DIR);
	const extensionManager = new ExtensionManager(WA_PI_DIR);
	const memoryStore = new MemoryStore({ waPiDir: WA_PI_DIR, projectStore });

	// 存量记忆一次性迁移（markdown/归档 sidecar → SQLite）：放在初始化之后、接受会话之前，
	// 让首个会话就能检索到历史记忆。幂等——源文件重命名为 .imported 后不再重复导入。
	// 模块内部已逐来源容错，这里再兜一层 catch：迁移任何异常都不能阻断 kernel 启动。
	// 关键：openMemoryDb 必须在 async 包裹内部**延迟求值**。它是同步抛的（磁盘满 / 权限 /
	// memories.db 损坏），若作为实参在 .catch() 挂载之前求值，异常会逃逸到 desktop-server
	// 的 catch → process.exit(1)，后端进程直接起不来。
	await (async () =>
		importLegacyMemories(
			WA_PI_DIR,
			new MemoryDao(openMemoryDb(WA_PI_DIR)),
		))().catch((err) => {
		console.error("[kernel] 记忆迁移失败（不影响启动）:", err);
	});

	// 启动后异步回填未索引的记忆（存量库升级到 v3 后、或上次退出前没来得及索引的条目）。
	// 不阻塞服务启动：整个任务 `void` 掉，只在真写入过向量时打一条完成日志；失败（模型不可用 /
	// 扩展加载失败 / 原生二进制或模型资产缺失）只告警——语义检索静默降级，绝不能因此让 kernel 起不来。
	// vector-ext / vector-index 走**动态 import**：把这两个模块挪出启动关键路径（回填的真入口），
	// 且这两个模块自身解析失败（打包裁剪等）也只落到本 catch。
	// ⚠️ 事实：本文件顶部**静态 import `./memory/db`**，而 db.ts 静态 import `./vector-ext`，
	//    vector-ext 顶层又静态 import @sqliteai/sqlite-vector —— 这条静态边依然在启动关键路径上，
	//    本段动态 import 并不能把 vector-ext 从启动期剥离。今天不会因此抛错，是因为该主包是**纯
	//    JS**（导入期不加载原生库）且被内联进产物；真正碰原生的一步是运行时
	//    require('@sqliteai/sqlite-vector-<platform>')，它落在 loadVectorExtension 的 try/catch 内，
	//    失败只降级。若将来把原生依赖改成 --external 或裁剪掉主包，需重新评估这条静态边。
	void (async () => {
		try {
			// 性能体检（2026-11-06）：不再无条件 preloadModel 预热——空库预热让 onnxruntime + bge 模型
			// （净增 ~110MB）永久常驻。模型改由首次真实使用懒加载（embedder.getPipeline 懒加载单例）：
			//   - 有存量待回填：indexPendingMemories → embedDocuments → getPipeline await 加载完成后才编码，
			//     「下载就绪后才回填」的顺序由该 await 链天然保证，无需预热先行；
			//   - 无待回填：完全不触碰模型，启动期不下载、不加载（tests/memory-preload-lazy.test.ts 钉住）。
			const { initVectorColumn } = await import("./memory/vector-ext");
			const { indexPendingMemories } = await import("./memory/vector-index");
			const db = openMemoryDb(WA_PI_DIR);
			initVectorColumn(db);
			const res = await indexPendingMemories(new MemoryDao(db));
			if (res.indexed > 0) console.log(`[memory-semantic] 回填完成：${res.indexed} 条`);
		} catch (err) {
			console.error("[memory-semantic] 启动回填失败（不影响服务）:", err);
		}
	})();

	// 启动时对齐扩展 pin（幂等）：依赖树被盘外重解析（repair 删 lock 后 bun install、
	// 装/卸其它包时的 bun add）会把 node_modules 顶到新版本而 settings 的 pin 未变，
	// pi 在 --offline 下遇到「pin ≠ 实装」会整包跳过该扩展（静默不加载、界面无报错）。
	const { aligned: alignedPins } = await extensionManager.alignPackagePins();
	if (alignedPins.length > 0) {
		console.log(`[kernel] 扩展版本 pin 已对齐：${alignedPins.join("；")}`);
	}

	// 启动时把已有 providers 注册成 Pi extension（幂等）
	await ensureProviderExtensionRegistered(providerStore);

	// 后台拉一次 pi.dev 的模型目录（**不 await**）：**全量**拉全部内置 provider，
	// 拉到新数据就重生成 provider-extension，让模型的价格/上下文长度跟上远端。
	// pi 自己在 --offline 下不发这个请求，但**会读**我们落盘的结果，
	// 所以这一拉对 pi 子进程也生效。拉不到/超时/写盘失败均静默降级。
	void (async () => {
		try {
			const providerIds = await getBuiltinProviderIds();
			await refreshCatalogAndRegenerate(providerIds, {
				agentDir: WA_PI_DIR,
				regenerate: () => ensureProviderExtensionRegistered(providerStore),
			});
		} catch (err) {
			// 兜住枚举 provider 列表时的意外；目录刷新本身不抛错
			console.error("[catalog] 后台刷新模型目录失败（不影响使用）:", err);
		}
	})();

	// 启动时生成 bridge 扩展（幂等）：RPC 模式下 pi 子进程经它注册宿主工具并回调 /bridge/tool
	await ensureBridgeExtension();

	// 启动时部署 web-access 扩展（幂等）：pi 子进程经它注册 web_search/fetch_content（DeepSeek）
	await ensureWebAccessExtension();

	// 启动时部署宿主扩展（幂等）：RPC 模式下 pi 子进程经它接管 ctx.ui.custom，渲染图形面板
	await deployTuiHostExtension();

	// 官方「生成速度」扩展：部署目录 + 首装把绝对路径写进 settings.packages（仅一次）。
	// 用户可像普通插件一样卸载；卸载后标记保证不再自动装回。失败不阻塞启动。
	const piSpeed = await ensurePiSpeedReady();
	if (piSpeed.error) {
		console.error("[pi-speed] 部署失败（不影响启动）:", piSpeed.error);
	}

	// 内置「自动化控制」扩展：同一部署链路；/wa-cua guide|auto|off 切等级，失败不阻塞启动。
	const cua = await ensureCuaReady();
	if (cua.error) {
		console.error("[cua] 部署失败（不影响启动）:", cua.error);
	}

	// 迁移旧版 agent 数据（含 name 字段、文件名用内部 name）到 displayName 作 id（幂等）
	const nameMapping = await configStore.migrateNameToDisplayName();
	if (nameMapping.size > 0) {
		const { sessions } = await projectStore.load();
		for (const s of sessions) {
			const newName = nameMapping.get(s.primaryAgent);
			if (newName) await projectStore.setSessionAgent(s.id, newName);
		}
		console.log(
			`[kernel] 已迁移 ${nameMapping.size} 个智能体 name → displayName`,
		);
	}

	// 逐角色检查、缺失才写入的幂等 seed（存量环境自动补齐新角色，不覆盖已有同名文件）
	await configStore.seedDefaults();

	// 存量智能体回填内置 agent-browser MCP（默认打开）：受限白名单补服务器粒度通配（幂等，
	// tools 为空的全放行智能体本就可用不动；详见 ConfigStore.migrateAgentBrowserTools）
	const agentBrowserMigrated = await configStore.migrateAgentBrowserTools();
	if (agentBrowserMigrated.length > 0) {
		console.log(
			`[kernel] 已为 ${agentBrowserMigrated.length} 个存量智能体默认打开 agent-browser MCP`,
		);
	}
	// 存量智能体回填后台任务工具：只给显式白名单里有 bash 的智能体（详见 ConfigStore.migrateAgentBackgroundTools）
	const backgroundMigrated = await configStore.migrateAgentBackgroundTools();
	if (backgroundMigrated.length > 0) {
		console.log(
			`[kernel] 已为 ${backgroundMigrated.length} 个存量智能体默认打开后台任务工具`,
		);
	}

	const migrated = await migrateLegacySessions(projectStore);
	if (migrated) console.log("[kernel] 已迁移老数据至默认项目");

	// 启动时 seed 默认工作区虚拟项目（幂等）+ 确保 workdir 根目录存在
	await ensureSystemProject(projectStore);
	console.log(`[kernel] 默认工作区已就绪: ${SYSTEM_PROJECT_CWD}`);

	// 全局 <WA_PI_DIR>/mcp.json 的 adapter 字段一次性**加法**合并（幂等：只补缺失字段）。
	// 全局文件是旧 adapter 与 pi 共读的共享文件，故只补写 exposure / toolExposure / timeout，
	// 保留旧字段、settings 段与未知顶层字段，并留一份 mcp.json.bak（固定名）；
	// 无字段可补时不落盘、不产生备份。项目级那份**不在这里跑**：它由用户在界面上
	// 开启「项目级 MCP」时触发（见 routes/mcp.ts 的 setProjectMcpScope）。
	try {
		const res = await migrateGlobalMcpFile(WA_PI_DIR);
		if (res.migrated > 0) {
			console.log(`[mcp] 已迁移全局 mcp.json 的 ${res.migrated} 个 MCP 服务器配置`);
		}
	} catch (err) {
		console.warn("[mcp] 迁移全局 mcp.json 失败（不影响启动）:", err);
	}

	// 存量包管理器型 stdio（npx/npm/...）缺 cwd → 补数据目录（幂等，无变化不写盘）。
	// 会话 cwd 是项目目录时 npx 会读项目 package.json，带 overrides 的项目直接 EOVERIDE
	// 秒退、运行时工具数恒为 0（面板探测因已兜底而正常）。项目级那份在开启项目受信时补
	// （见 routes/mcp.ts 的 setProjectMcpScope）。
	try {
		const res = await normalizeMcpStdioCwd(join(WA_PI_DIR, "mcp.json"), WA_PI_DIR);
		if (res.changed > 0) {
			console.log(`[mcp] 已为 ${res.changed} 个包管理器型 MCP 服务器补全 cwd`);
		}
	} catch (err) {
		console.warn("[mcp] 补全 MCP 服务器 cwd 失败（不影响启动）:", err);
	}

	await ensureWebSearchConfig(WA_PI_DIR);

	// httpIdleTimeoutMs 默认值落盘：pi 缺省回退官方 300s，断网反馈慢 2.5 倍
	await ensureHttpIdleTimeout();

	// 应用已保存的系统代理（useSystemProxy + httpProxy）到进程环境变量
	await applySystemProxy();

	// 预置 pi 内置工具（grep→rg / find→fd）所需二进制到 WA_PI_DIR/bin：pi 恒以
	// --offline spawn，其 ensureTool 在离线时跳过下载；而 getToolPath 先查该目录
	// 且早于离线门控，故由 kernel 提前预置。不阻塞启动，失败仅告警、下次重试。
	void ensureToolBinaries({
		log: (level, message) =>
			(level === "warn" ? console.warn : console.log)(`[tool-binaries] ${message}`),
	}).catch((e) => {
		console.warn("[tool-binaries] 预置失败:", e);
	});

	// 启动时确保 prompts.json 配置存在（幂等），用户可手动编辑调整段落顺序/内容
	await ensurePromptsConfig(PROMPTS_FILE);

	// 启动时确保 subagent-overrides.json 存在（幂等初始化空配置）
	await ensureSubagentOverrides(SUBAGENT_OVERRIDES_FILE);

	// 启动时清理过期 workdir 子目录（默认工作区会话被删后保留 7 天）
	try {
		const cleaned = await cleanupExpiredWorkdirs(projectStore);
		if (cleaned > 0)
			console.log(`[kernel] 已清理 ${cleaned} 个过期 workdir 子目录`);
	} catch (e) {
		console.warn("[kernel] workdir 清理失败:", e);
	}
	// 每天定时清理一次
	const DAY_MS = 24 * 60 * 60 * 1000;
	setInterval(() => {
		cleanupExpiredWorkdirs(projectStore).catch((e) => {
			console.warn("[kernel] workdir 定时清理失败:", e);
		});
	}, DAY_MS);

	// 启动清理：上次崩溃/异常退出遗留的录音临时分片
	try {
		const { projects } = await projectStore.load();
		await Promise.allSettled(
			projects.map((p) =>
				p.cwd
					? cleanupRecordingTemp(join(p.cwd, ".wa-pi", "uploads"))
					: Promise.resolve(),
			),
		);
	} catch (e) {
		console.warn("[kernel] 清理录音临时文件失败:", e);
	}

	// 用占位 agentManager 先建 server（解决循环依赖：onEvent 要用 server.broadcast）
	// broadcast 在 ws-server.ts 已改为 public，AgentManager.onEvent 可直接调
	let broadcast: (e: WSServerEvent) => void = () => {};
	// 后台任务管理器：只依赖 broadcast（闭包惰性解析），先建好随 server 注入（类型）；
	// deliverer/onSettled 依赖 agentManager，在其创建之后接线（见下方）。
	const backgroundTasks = new BackgroundTaskManager({
		broadcast: (e) => broadcast(e),
	});
	const server = new WSServer({
		configStore,
		projectStore,
		providerStore,
		skillManager,
		extensionManager,
		memoryStore,
		dataDir: WA_PI_DIR,
		agentManager: null as any, // 占位，下面赋值
		channelManager: null, // Task 8 注入真实 ChannelManager 实例
		backgroundTasks, // 任务 5 在 WS 命令层消费；本任务只透传
		port: opts?.port ?? WS_PORT,
		...(opts?.staticDir ? { staticDir: opts.staticDir } : {}),
	});
	broadcast = (e) => server.broadcast(e);
	// 会话正文搜索：独立索引库（可删除重建），message_end 增量同步、启动空闲回填。
	// 索引库打不开（损坏且自愈失败/目录不可写/磁盘满）绝不能拖垮 kernel 启动——
	// 它是纯派生数据，缺失时 session:search 返回 501（WSServerOpts.sessionSearch 可选）。
	let sessionSearch: ReturnType<typeof createSessionSearchService> | undefined;
	try {
		sessionSearch = createSessionSearchService({
			waPiDir: WA_PI_DIR,
			projectStore,
		});
		(server as any).opts.sessionSearch = sessionSearch;
	} catch (e) {
		console.warn(
			"[kernel] 会话正文索引不可用，正文搜索降级（session:search → 501）:",
			e,
		);
	}
	// 上游代理可用性翻转 → 推前端（代理连不上时弹提示，恢复后收起）
	onProxyStatus((s) => broadcast({ type: "proxy:status", ...s }));
	// 上游连接失败 → 重读一次系统代理（节流 2s）：代理软件换端口/重开能自己跟上
	setUpstreamFailHook(() => void refreshSystemProxyOnFailure());
	// 每 5s 重读系统代理：用户在系统设置/代理软件里开关，内核不用重启也能跟上
	const stopProxyWatch = startSystemProxyWatcher(5000);
	// server 就绪：让全局 crash handler 也能广播 error 给前端
	crashBroadcast = broadcast;

	// AgentManager.onEvent 直接广播 sdk:event
	// pi RPC 事件与 shared SDKEvent 结构兼容但 TS 判为不同类型，event 用 any 桥接
	// 0.84 起 message_update 只携带 delta 增量（无 partial 快照）：SdkEventThrottle
	// 不再节流合并（丢帧=丢字），全部事件原样透传、顺序不变；渲染合帧由前端承担。
	const eventThrottle = new SdkEventThrottle((e) => broadcast(e));
	// subagent:progress 经 SubagentProgressThrottle 窗口合并（delegate/fleet 每 token
	// 一帧 SSE → 前端卡片每帧重渲染的卡顿修复），终态立即透传不延迟。
	const subagentProgressThrottle = new SubagentProgressThrottle(
		(sessionId, toolCallId, event) =>
			broadcast({
				type: "subagent:progress",
				sessionId,
				toolCallId,
				progress: event,
			}),
	);
	// 前向声明：onEvent 闭包内引用 channelManager，但其值在下方 AgentManager 构造后才赋。
	// 闭包仅在运行期（首条事件到达时）解析，此时 const 已初始化，故安全；TS 需显式声明以通过。
	let channelManager: ChannelManager;
	const agentManager = new AgentManager({
		projectStore,
		configStore,
		providerStore,
		skillManager,
		extensionManager,
		memoryStore,
		// MCP 工具枚举已改由 AgentManager 自建的 McpAdmin 实时读取（pi 内置 MCP），
		// 注入面也是 AgentManager 自己持有的那个（任务 8 删除了旧的 mcpStore）。
		// bridge 回调地址惰性取值：WS 端口在 server.start() 后才确定（AgentManager 构造在前）
		bridgeBaseUrl: () => `http://127.0.0.1:${server.actualPort}`,
		onEvent: (sessionId, projectId, agentName, event) => {
			// 诊断：记录工具执行事件（崩溃定位——看崩溃前最后执行的工具/事件）
			const et = (event as any)?.type;
			if (et === "tool_execution_start" || et === "tool_execution_end") {
				console.log(
					`[kernel] sdk ${et}: ${(event as any)?.toolName} sid=${sessionId}`,
				);
			}
			// 渠道回复出口：agent_settled 时按 replyGranularity 组装 IM 回复。
			// 必须在 throttle 之前——agent_settled 不可被节流丢弃（否则渠道收不到回复）。
			channelManager.onSessionEvent(sessionId, event as any);
			// 后台任务暂存回写的兵底：结果在最后一轮之后到达、run 结束前没经过
			// turn_end 钩子的竞态下，由 kernel 在 settled 后主动唤起扩展命令消费暂存。
			// setTimeout 0：不在事件回调栈内同步唤起（避免重入当前 run 的收尾）。
			if (
				(event as any)?.type === "agent_settled" &&
				backgroundTasks.hasHeldDeliveries(sessionId)
			) {
				setTimeout(
					() =>
						void flushHeldDeliveries(
							{
								agentManager,
								tasks: backgroundTasks,
							},
							sessionId,
						),
					0,
				);
			}
			eventThrottle.handle({
				type: "sdk:event",
				projectId,
				sessionId,
				agentName,
				event: event as any,
			});
			// pi 运行时错误（不可用模型 / 鉴权失败 / 网络等）不抛异常，而是编码进
			// message_end{stopReason:"error", errorMessage}。ws-server 的 try/catch 抓不到，
			// 前端又不读这些字段 → 静默。这里按错误分类翻译广播：
			//   - transient（网络/超时/限流）→ {type:"net:status"} 状态条提示，不进对话流
			//   - fatal（鉴权/配额/模型不可用）→ {type:"error"} 红色会话消息
			const classified = classifySdkError(event as any);
			if (classified) {
				// 结构化字段透传：前端 formatKernelError 按 code 查 kernelMsg 字典渲染，
				// message（中文兼容文案）保留供未迁移的老渲染路径兑底
				const structured = {
					code: classified.failure?.code,
					params: classified.failure?.params,
					detail: classified.failure?.detail,
				};
				if (classified.category === "transient") {
					broadcast({
						type: "net:status",
						status: "degraded",
						message: classified.message,
						...structured,
						agentName,
						sessionId,
					});
					// 标记 transient：agent_settled 时跳过 followUp/steer drain，
					// 避免网络不可用时自动发送排队消息再次失败；队列保留等用户重发。
					agentManager.markNetDegraded(sessionId, true);
				} else {
					broadcast({
						type: "error",
						message: classified.message,
						...structured,
						agentName,
						sessionId,
					});
				}
			}
			// agent 回复完成时更新 lastActivity，让会话列表的时间反映最新活动（而非仅用户发送时间）
			if ((event as any).type === "message_end") {
				projectStore.touchSession(sessionId).catch(() => {});
				// 会话正文索引增量同步（索引器内部按偏移读，重复触发安全）
				void sessionSearch?.notify(sessionId);
			}
		},
		// 孤儿会话回滚：删除记录后刷新前端会话列表（projects:list）。
		// 必须走 broadcastProjectsList（loadActive 过滤 soft-deleted / placeholder /
		// scheduler），不能用 projectStore.load()——后者是全量读数，会把「新开会话」
		// 预热时写入的空白占位记录一并广播，侧栏出现一堆空白行。
		onSessionRollback: () => {
			server.broadcastProjectsList().catch(() => {});
		},
		// 子代理进度广播出口：spawn 闭包 onProgress → onSubagentProgress → 节流合并 → SSE subagent:progress → 前端卡片
		onSubagentProgress: (sessionId, toolCallId, event) => {
			subagentProgressThrottle.handle(sessionId, toolCallId, event);
		},
	});
	// 回填真实 agentManager（绕开 TS 的「构造时已确定」语义；opts 为 private 故用 any 桥接）
	(server as any).opts.agentManager = agentManager;

	// 后台任务终态回写：结果走 pi 定制消息通道（不再进 kernel 引导槽/排队列表）。
	// - 会话 active → tasks.holdDelivery 暂存，等桥接扩展在轮次间隙（turn_end 钩子 /
	//   __!wa_pi_bg_notify 命令）经 /bridge/background-results 取走注入；
	// - 空闲 → invokeBackgroundNotify 唤起扩展命令起一轮；命令未注册回退 steer；
	// - 软删或不存在 → skip。onWriteBack 接 updateWriteBack（落盘+广播），每次
	//   writeBack 状态迁移都持久化——重启对账靠盘上 pending 识别中断。
	// onSettled 收到的是尚未带 writeBack 的终态记录；cancelled/interrupted 由
	// deliverIfResult 过滤不投递。广播与 updateWriteBack 的重复无妨（前端 upsert 幂等）。
	const deliverBackgroundTask = deliverIfResult(
		createBackgroundTaskDeliverer({
			agentManager,
			tasks: backgroundTasks,
			// SessionEntity 直接传入（deletedAt 是 epoch ms，投递器同类型，无映射）
			loadSessions: async () => (await projectStore.load()).sessions,
			onWriteBack: (id, wb) => backgroundTasks.updateWriteBack(id, wb),
		}),
	);
	backgroundTasks.setOnSettled(async (task) => {
		const updated = await deliverBackgroundTask(task);
		broadcast({
			type: "background-task:changed",
			sessionId: task.sessionId,
			task: updated,
		});
	});
	// 工具面生产绑定：background_run/status/cancel 三工具经 AgentManager.handleTool
	// 分发到统一处理器（计划缺漏补齐：不绑定则 handleTool 对三工具永远回「未就绪」）。
	agentManager.setBackgroundTasksHandler(createBackgroundToolHandler(backgroundTasks));

	// 知识库登记库：启动即打开（建表幂等），并把同一实例注入 server（routes/WS 复用——
	// 删库回调 setOnKbDeleted 已在该实例上注册，另建实例会导致悬挂绑定清理不触发）。
	// 打开失败仅降级知识库功能（路由请求时另惰性重试 agentManager 的连接），不阻断启动。
	// 打开成功后接看文件监听恢复（任务 11，规格 §6.7）：autoWatch 且 ready 的库挂监听；
	// 上次中断（status=indexing）的库置 error，不自动续跑。恢复挂上的 watcher 经 onAttach
	// 登记进 server 的运行登记表（最终审查修复：与运行期 attach 同一登记，delete 才能
	// 同步 detach、stopAll 才能一并清理）。恢复失败同样只降级，不阻断启动。
	try {
		const kbStore = agentManager.getKnowledgeStore();
		(server as any).opts.knowledgeStore = kbStore;
		restoreWatchers(
			{
				store: kbStore,
				waPiDir: WA_PI_DIR,
				sse: (evt) => broadcast(evt),
			},
			{},
			{
				onAttach: (kbId, controller) => (server as any).kbWatchRegister(kbId, controller),
			},
		);
	} catch (err) {
		console.warn("[kernel] 知识库登记库打开失败，知识库功能降级:", err);
	}

	// 渠道管理器：在 agentManager 之后构造（onEvent 闭包与 replyTurn 依赖它）。
	// adapterFactories 显式传入，避免 ChannelManager 构造函数的 mock 兜底重复注册。
	// WA_PI_CHANNELS_MOCK=1 时附带注册 mock 工厂，供 E2E 与开发注入测试消息。
	channelManager = new ChannelManager({
		configStore,
		projectStore,
		agentManager,
		skillManager, // 渠道提示词 $[技能名] token 内联展开用
		broadcast,
		adapterFactories: {
			wecom: (c) => new WecomAdapter(c),
			...(process.env.WA_PI_CHANNELS_MOCK === "1"
				? { mock: (c) => new MockAdapter(c) }
				: {}),
		},
	});
	(server as any).opts.channelManager = channelManager; // 与 agentManager 同模式回填

	// 主聊天 im_push_to 全局执行器后绑定：channelManager 构造晚于 AgentManager（循环依赖），
	// 沿用 bridgeBaseUrl 惰性模式。im_push_to 调用时实时按联系人 id 解析——联系人 id 全局唯一，
	// pushToContact 内部按 contact.channelId 路由到渠道长连接（kernel 启动即建立），无需每会话注册表。
	// 定时任务的 imPush 注入（executeTask）优先，不受影响。
	agentManager.setImPushExecutor(async (contact, message) => {
		await channelManager.pushToContact(contact, message);
		return `已成功推送给 ${contact}`;
	});

	// 主聊天 list_contacts 全局执行器后绑定：与 im_push_to 同款惰性模式（channelManager 晚构造）。
	// 调用时实时按 channelId 拉取联系人列表 + 渠道名映射并格式化，供 agent 枚举推送目标。
	const listContactsTool = createListContactsTool({ channelManager });
	agentManager.setListContactsExecutor((channelId?: string) =>
		listContactsTool.execute({ channelId }),
	);

	// preview_open 执行器后绑定：把网址/项目内 html 广播到用户的内置预览面板（依赖 server.broadcast）。
	// selfOrigins 惰性取值（kernel 端口 server.start() 后才确定），用于拒绝打开应用自身地址。
	const previewOpenTool = createPreviewOpenTool({
		projectStore,
		selfOrigins: () => [
			`http://127.0.0.1:${server.actualPort}`,
			`http://localhost:${server.actualPort}`,
		],
		broadcast: (e) => broadcast(e),
	});
	agentManager.setPreviewOpenExecutor((sessionId, params) =>
		previewOpenTool.execute(params, sessionId),
	);

	await server.start();
	console.log(`[kernel] HTTP 监听 http://127.0.0.1:${server.actualPort}`);
	// 启动阶段已过（HTTP 已监听，此后有真实 handle 撑着），撤掉启动期心跳
	clearInterval(startupKeepAlive);

	// 深度重排开关的启动恢复：开关持久化在 settings.json，模型就绪态只活在进程内存。
	// 不按开关恢复加载的话，重启后状态恒为 idle（菜单里显示「未开启」），deep 检索静默
	// 退化为普通排序。后台执行、不阻塞启动；失败只落到 failed 状态（菜单可点重试）。
	void (async () => {
		try {
			const { prepareRerankerIfEnabled, rerankerStatus } = await import("./knowledge/reranker");
			if (await prepareRerankerIfEnabled()) {
				console.log(`[knowledge] 深度重排已按设置恢复：${rerankerStatus().model}`);
			}
		} catch (err) {
			console.warn("[knowledge] 深度重排恢复失败（不影响启动，可在知识库菜单重试）:", err);
		}
	})();

	// 子代理残留状态自愈：meta 的 running → 终态只发生在 delegate-tool 的 settle（spawn 返回后），
	// 上次进程被强杀 / 整体退出时没人收尾 → meta 停在 running，那个实例再也 resume 不了
	// （被「正在运行，不能并发续聊」拒掉）。子代理是 kernel 的子进程，重启后不可能还活着，
	// 故残留 running 一律按中断修正。挂在启动早期：必须在任何新子代理派发之前完成。
	try {
		const fixed = await sweepOrphanRunning("kernel 启动");
		if (fixed > 0) console.log(`[kernel] 已修正 ${fixed} 个残留的子代理运行状态`);
	} catch (e) {
		console.warn("[kernel] 子代理残留状态修正失败（忽略）:", e);
	}

	// kernel 信息文件：CLI 据此发现运行中的 kernel（端口/pid/启动时间）
	// 原子写（tmp+rename）：kernel.json 是 CLI 发现 kernel 的读入口，避免中断留下半个文件
	await atomicWrite(
		KERNEL_INFO_FILE,
		JSON.stringify(
			{ port: server.actualPort, pid: process.pid, startedAt: Date.now() },
			null,
			2,
		),
	);

	// 启动全部 enabled 渠道（无渠道时 ChannelManager.start() 空转不报错）。
	// 放在 server.start() 之后：渠道进站会触发 ensureStarted/broadcast，HTTP 已就绪。
	await channelManager.start();

	// —— 定时任务：文件夹存储 + watcher 热加载 ——
	const schedulerProjectsProvider = () =>
		buildSchedulerProjects(async () => (await projectStore.load()).projects);
	const taskStore = createFolderTaskStore({
		projectsProvider: schedulerProjectsProvider,
	});

	// 旧 JSON 一次性迁移（幂等，无旧文件 no-op）
	// 迁移在启动时执行：先一次性取出项目列表，resolveProject 同步查表（不再次读盘）
	const legacyProjectById = new Map(
		(await projectStore.load()).projects.map((p) => [p.id, p] as const),
	);
	const legacySysProject = { id: SYSTEM_PROJECT_ID, cwd: SYSTEM_PROJECT_CWD };
	const { migrated: legacyMigrated } = await migrateLegacySchedulerFiles({
		legacyTasksFile: SCHEDULED_TASKS_FILE,
		legacyRecordsFile: EXECUTION_RECORDS_FILE,
		resolveProject: (projectId?: string) => {
			const p = projectId ? legacyProjectById.get(projectId) : undefined;
			return p ? { id: p.id, cwd: p.cwd } : legacySysProject; // 查不到的项目回退默认工作区
		},
	});
	if (legacyMigrated > 0)
		console.log(`[kernel] 已迁移 ${legacyMigrated} 个旧定时任务到项目文件夹`);

	// 确保全局定时任务目录 + CLI/README 资产（全局统一存放，仅一次）
	await ensureScheduledTasksAssets();

	const scheduler = new TaskScheduler({
		loadTasks: async () => (await taskStore.listAll()).tasks,
		dataDir: WA_PI_DIR,
		broadcast: (event) => broadcast(event as WSServerEvent),
		// 悬空 running 对账：上次进程被杀/崩溃时终态行来不及落盘，「执行中」会永久卡住
		markInterruptedRuns: async (taskId, opts) => {
			const interrupted = await taskStore.markInterrupted(taskId, opts);
			if (interrupted.length > 0) {
				console.log(
					`[kernel] 已收尾 ${interrupted.length} 条残留的「执行中」执行记录（执行进程已退出）`,
				);
				broadcast({ type: "scheduled-tasks:changed" } as WSServerEvent);
			}
			return interrupted;
		},
		abortSession: (sessionId) => agentManager.abort(sessionId),
		// 取消执行时级联取消该会话的运行中后台任务（同一会话不再继续拉起回写）
		backgroundTasks: {
			cancelSession: (sessionId, by) => backgroundTasks.cancelSession(sessionId, by),
		},
		// 阶段一：落盘 running 记录 + 广播（快返回；「立即执行」接口据此在响应前拿到该记录）
		prepareRun: async (task): Promise<ExecutionRecord> => {
			const record: ExecutionRecord = {
				id: randomUUID(),
				taskId: task.id,
				taskName: task.name,
				agentId: task.agentId,
				status: "running",
				startedAt: Date.now(),
			};
			await taskStore.appendRecord(
				task.projectId ?? SYSTEM_PROJECT_ID,
				task.id,
				record,
			);
			broadcast({
				type: "scheduled-tasks:changed",
			} as WSServerEvent);
			return record;
		},
		// 阶段二：执行链（长跑，后台进行；结束时把终态写回同 id 记录）
		executeRun: async (task, record, ctx): Promise<ExecutionRecord> => {
			const projectId = task.projectId ?? SYSTEM_PROJECT_ID;

			try {
				// 1. 准备会话：继承开且同代际会话已存在 → 复用（保留历史，先拆掉残留进程）；
				//    否则新建（默认工作区需先生成 workdir 子目录）。
				const { sessionId, createdAt, hasHistory } = await prepareSchedulerSession(
					{
						loadSessions: async () => (await projectStore.load()).sessions,
						isSystemProject: projectId === SYSTEM_PROJECT_ID,
						makeWorkdir: async (createdAt) => {
							await mkdir(join(SYSTEM_PROJECT_CWD, String(createdAt)), {
								recursive: true,
							});
						},
						isSessionAlive: (id) => agentManager.isSessionAlive(id),
						// 复用会话时先拆掉残留进程；这不是删除会话，不传 dropPending
						disposeSession: (id) => agentManager.disposeSession(id),
						// 任务被移动到别的项目后复用同一会话：先把会话归属改到新项目，
						// 否则 agent 侧仍按旧归属算 cwd（会污染新项目目录）
						setSessionProjectId: (id, nextProjectId) =>
							projectStore.setSessionProjectId(id, nextProjectId),
					},
					// projectId 传归一后的值（缺省项目即默认工作区），与上面判定同一口径
					{
						id: task.id,
						inheritContext: task.inheritContext,
						contextEpoch: task.contextEpoch,
						projectId,
					},
				);
				// 复用会话时 createdAt 为 undefined（沿用会话原值），新建时为本次时间戳
				await projectStore.createSession({
					projectId,
					primaryAgent: task.agentId as any,
					title: `定时任务 · ${task.name}`,
					id: sessionId,
					createdAt,
					source: "scheduler", // 执行会话独立于侧栏列表，只在执行记录里查看
				});
				record.sessionId = sessionId;
				// 回填会话 id：取消执行时据此中止本次会话；已请求取消则不再拉起 agent
				ctx.setSessionId(sessionId);
				if (ctx.isCancelled()) {
					throw new KernelError("scheduler.taskCancelled");
				}

				// 2. 解析 @im-push-to(ch_xxx,ct_xxx) 标记：非空时构造 im_push_to 工具注入该会话
				// （pi 进程内 bridge 扩展经 env 注册工具，execute 经 /bridge/tool 回调到
				// agentManager.handleTool → pushToContact 主动推送），推送结果回填执行记录。
				const contactIds = parseImPushMentions(task.prompt);
				const pushResults: PushResult[] = [];
				let imPush: ImPushInjection | undefined;
				if (contactIds.length > 0) {
					// targetName 用联系人 id 占位（联系人名需查通讯录；后续优化点，不影响推送本身）
					const imPushTool = createImPushTool({
						channelManager,
						contactIds,
						onPushResult: (r) => {
							pushResults.push({
								targetId: r.targetId,
								targetName: r.targetId,
								success: r.success,
								error: r.error,
							});
						},
					});
					imPush = {
						targets: contactIds,
						execute: (contact, message) => imPushTool.execute({ contact, message }),
					};
				}

				// 3. 启动 agent 进程（imPush 非空时注入推送工具）。
				// 定时任务无人值守：排除 ask_user_question——无用户应答会让任务挂起直至超时
				await agentManager.ensureStarted(
					projectId,
					task.agentId as any,
					sessionId,
					{
						...(imPush ? { imPush } : {}),
						excludeTools: ["ask_user_question"],
					},
				);

				// 4. 解析任务模型：task.model 优先，缺省回退到第一个 provider 的第一个模型
				const providers = await providerStore.load();
				const model = resolveTaskModel(task.model, providers);
				record.model = model;

				// 5. 发送 prompt（任务指令 + 可选的 $[技能名] 技能标记）。
				// @im-push-to 推送引导不再拼进 prompt——已在 ensureStarted 时注入 system prompt
				// 的 im-push 段（buildImPushSystemPrompt，agent 系统提示词里明确标记语义与工具用法）。
				// 技能标记在 kernel 侧展开：SDK 只展开消息开头的 /skill:，定时任务的
				// $[技能名] 可在任意位置，复用渠道提示词的展开逻辑（未知技能保留原文）。
				let promptToSend = task.prompt;
				if (promptToSend.includes("$")) {
					// 技能按任务所属项目派生（与会话 spawn / 渠道提示词同一口径）
					const { projects } = await projectStore.load();
					const projectCwd = projects.find((p) => p.id === projectId)?.cwd;
					const skills = await channelManager.loadSkillContents(projectCwd);
					promptToSend = expandSkillTokens(promptToSend, skills);
				}
				// 继承上下文：复用历史会话时，在指令前加一段说明提醒「上文是历史，以本次为准」。
				// 前缀拼在技能展开之后（技能标记已解析完毕），@im-push-to 解析在第 2 步用的是
				// 未加前缀的原文，不受影响。拼接规则收口在纯函数 assembleSchedulerPrompt（单测钉住）。
				promptToSend = assembleSchedulerPrompt(task, hasHistory, promptToSend);
				// 取消检查点：等待期间被请求取消 → 让会话收敛（中止已由 scheduler 发出）
				if (ctx.isCancelled()) {
					throw new KernelError("scheduler.taskCancelled");
				}
				await agentManager.prompt(sessionId, promptToSend, { model });

				// 6. 等待 agent 执行完成（探活语义，无时间上限）：pi 进程活着就让它继续跑，
				// 与主会话一致（旧实现 30 分钟硬超时会杀掉仍在工作的长任务）；进程死亡
				//（崩溃/被杀）立即报错，不无限死等，也避免崩溃被误标成功
				await waitForSessionSettle({
					isBusy: () => agentManager.isSessionBusy(sessionId),
					isAlive: () => agentManager.isSessionAlive(sessionId),
					isCancelled: () => ctx.isCancelled(),
				});
				if (ctx.isCancelled()) {
					throw new KernelError("scheduler.taskCancelled");
				}

				// 7. 收集最后一条 assistant 消息作为摘要
				const messages = agentManager.getMessages(sessionId);
				const lastAssistant = [...messages]
					.reverse()
					.find((m: any) => m?.role === "assistant");
				record.status = "success";
				record.finishedAt = Date.now();
				record.durationMs = record.finishedAt - record.startedAt;
				if (lastAssistant) {
					const textBlocks = (lastAssistant as any).content?.filter(
						(c: any) => c.type === "text",
					);
					if (textBlocks?.length > 0) {
						record.summary = textBlocks
							.map((c: any) => c.text)
							.join("\n")
							.slice(0, 500);
					}
				}
				// 8. 推送结果回填执行记录（im_push_to 调用后由 onPushResult 收集）
				if (pushResults.length > 0) {
					record.pushResults = pushResults;
					console.log(
						`[scheduler] 任务 ${task.name} 推送结果: ${pushResults
							.map((p) => `${p.targetId}=${p.success ? "ok" : p.error}`)
							.join(", ")}`,
					);
				}
			} catch (err) {
				record.status = "failed";
				record.finishedAt = Date.now();
				record.durationMs = record.finishedAt - record.startedAt;
				// 取消导致的失败（含 agent 因中止而报错的情况）：统一记为「已取消」，
				// 避免把用户主动停止显示成执行故障
				if (ctx.isCancelled()) {
					record.error = "scheduler.taskCancelled";
					record.errorCode = "scheduler.taskCancelled";
					delete record.errorParams;
				} else {
					record.error = err instanceof Error ? err.message : String(err);
					// 结构化错误随记录落盘：前端按 errorCode 查字典渲染
					const payload = toKernelPayload(err);
					if (payload) {
						record.errorCode = payload.code;
						record.errorParams = payload.params;
					}
				}
			}

			// 更新执行记录（覆盖 running 态的初始记录）—— append-only + 读取去重即完成回写
			await taskStore.appendRecord(
				task.projectId ?? SYSTEM_PROJECT_ID,
				task.id,
				record,
			);
			return record;
		},
	});

	// 清理依赖（定时任务历史会话）：watcher 检测到外部删除任务文件时复用
	const purgeDeps = buildPurgeDeps({
		projectStore,
		agentManager,
		getScheduler: () => scheduler,
	});

	// watcher：外部（CLI/agent 手改）文件变化 → 热生效 + 广播（全局单目录）
	const watcher = new TaskFolderWatcher({
		store: taskStore,
		applyTasks: (tasks, errors, removedIds) => {
			// 外部删除（CLI delete / 手动删任务文件）：与界面删除同语义——先摘调度，
			// 再清理该任务的历史执行会话（否则删后同名重建会接上旧历史）。清理失败只告警。
			for (const removedId of removedIds) {
				scheduler.cancelTask(removedId);
				void purgeTaskContext(purgeDeps, removedId).catch((err) => {
					console.warn(
						`[scheduler] 外部删除任务 ${removedId} 时清理历史会话失败:`,
						err,
					);
				});
			}
			// 全量对账：新/改 → scheduleTask；消失 → cancelTask（TaskScheduler 内部幂等）
			const ids = new Set(tasks.map((t) => t.id));
			for (const t of tasks) {
				try {
					scheduler.scheduleTask(t);
				} catch (err) {
					broadcast({
						type: "scheduled-task:error",
						taskId: t.id,
						error: String(err),
					} as WSServerEvent);
				}
			}
			for (const oldId of scheduler.scheduledIds()) {
				if (!ids.has(oldId)) scheduler.cancelTask(oldId);
			}
			for (const e of errors) {
				broadcast({
					type: "scheduled-task:error",
					taskId: e.taskId,
					error: e.error,
				} as WSServerEvent);
			}
			broadcast({ type: "scheduled-tasks:changed" } as WSServerEvent);
		},
	});
	await watcher.start();
	server.setSchedulerStore(taskStore);
	server.setScheduler(scheduler);
	// 上次进程退出时来不及写终态的 running 记录：启动即对账为「已中断」，
	// 否则前端会永久显示「执行中」（状态点/记录列表/详情页都按 running 渲染）。
	// 对账失败只告警：非核心步骤不得拖垮 kernel 启动
	try {
		await scheduler.reconcileStaleRuns();
	} catch (err) {
		console.warn("[kernel] 悬空执行状态对账失败（忽略，继续启动）:", err);
	}
	// 后台任务启动对账：running → interrupted、writeBack pending → failed；
	// knownSessionIds 含软删未清的会话（它们的任务目录保留），硬删/不存在的目录被清。
	// 同样只告警不拖垮启动。
	try {
		await backgroundTasks.reconcile({
			knownSessionIds: (await projectStore.load()).sessions.map((s) => s.id),
		});
	} catch (err) {
		console.warn("[kernel] 后台任务对账失败（忽略，继续启动）:", err);
	}
	await scheduler.start();
	console.log("[kernel] 定时任务调度器已启动");

	// 空闲会话子进程回收：每 30s 扫描，回收 lastActivity 超过 5 分钟且非 busy 的会话进程
	// （阈值 IDLE_REAP_THRESHOLD_MS 定义在 agent-manager.ts，5 分钟让 pi 的 cacheWarming
	// "idle" 首次刷新 tick（真实请求开始 + 270s）有机会发生）。
	// dispose 只杀进程、保留会话记录与 jsonl 历史，用户再点开时冷启动恢复。
	const IDLE_REAP_INTERVAL_MS = 30 * 1000;
	const reapTimer = setInterval(() => {
		agentManager
			.reapIdleSessions(IDLE_REAP_THRESHOLD_MS)
			.then((reaped) => {
				if (reaped.length > 0) {
					console.log(
						`[kernel] 回收 ${reaped.length} 个空闲会话进程: ${reaped.join(", ")}`,
					);
				}
			})
			.catch((e) => {
				console.warn("[kernel] 空闲会话回收失败:", e);
			});
	}, IDLE_REAP_INTERVAL_MS);

	// —— 会话自动归档调度器 ——
	// 每 6 小时检查一次：把超过 autoArchiveDays 未活动的会话软删除到回收站，
	// 可选永久清理超过 autoPurgeDays 的回收站会话。归档后刷新前端会话列表。
	// 必须在 server 就绪后启动：runAutoArchive 调用 server.broadcastProjectsList()。
	const ARCHIVE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 小时
	async function runAutoArchive() {
		try {
			// 存量清理：修复前预热占位记录曾被自动归档扫进回收站（归档区空白行），启动时物理移除。
			// 放在自动归档开关之前：关了自动归档的用户同样需要清掉这批历史垃圾。
			const purgedPlaceholders = await projectStore.purgeArchivedPlaceholderSessions();
			if (purgedPlaceholders > 0) {
				console.log(`[kernel] 清理了 ${purgedPlaceholders} 条已归档的预热占位记录`);
				await server.broadcastProjectsList();
			}
			const settings = await loadTrashSettings();
			if (!settings.autoArchiveEnabled) return;

			const thresholdMs = settings.autoArchiveDays * DAY_MS;
			const archived = await projectStore.archiveStaleSessions(thresholdMs);
			if (archived.length > 0) {
				console.log(`[kernel] 自动归档了 ${archived.length} 个未活动会话到回收站`);
				// 归档即软删：终止该会话仍在跑的后台任务（记录保留为 cancelled，session-delete）
				for (const s of archived) {
					await backgroundTasks.cancelSession(s.id, "session-delete");
				}
				await server.broadcastProjectsList();
				// 归档即回收：同步清理 IM 映射（当前指针 + 历史归档），防止 IM 继续
				// 往已回收会话里写消息 / IM 窗口继续展示已回收会话；下一条 IM 消息
				// 经 ensureSession 兑底自动新建全新会话。
				await channelManager
					.onSessionsArchived(archived.map((s) => s.id))
					.catch((e) =>
						console.warn("[kernel] 归档后联动清理 IM 映射失败:", e),
					);
			}

			// 可选：自动清理过期回收站会话（物理删除）
			if (settings.autoPurgeEnabled) {
				const purgeBefore = Date.now() - settings.autoPurgeDays * DAY_MS;
				// purge 前先读出将被物理删除的回收站会话，逐一取消后台任务并清掉记录目录
				//（deletedAt 是 epoch ms，直接数值比较；与 trash:delete 同序：先 cancel 置终态，
				// purgeSession 便不会因运行中拒删）
				const toPurge = (await projectStore.load())
					.sessions.filter(
						(s) => s.deletedAt !== undefined && s.deletedAt < purgeBefore,
					)
					.map((s) => s.id);
				const purged = await projectStore.purgeOldTrashSessions(purgeBefore);
				for (const id of toPurge) {
					await backgroundTasks.cancelSession(id, "session-delete");
					await backgroundTasks.purgeSession(id);
				}
				// 与 trash:delete / trash:empty 同口径：硬删的会话不能把正文留在索引里
				sessionSearch?.removeSessions(toPurge);
				if (purged > 0) {
					console.log(`[kernel] 自动清理了 ${purged} 个过期回收站会话`);
				}
			}
		} catch (e) {
			console.warn("[kernel] 回收站自动归档失败:", e);
		}
	}
	// 启动时立即检查一次 + 定时执行
	void runAutoArchive();
	// 会话正文索引回填：启动 3 秒后空闲进行，每批限时让出，不阻塞请求
	setTimeout(() => void sessionSearch?.backfill(), 3000);
	const archiveTimer = setInterval(
		() => void runAutoArchive(),
		ARCHIVE_CHECK_INTERVAL_MS,
	);

	// —— 内置记忆整理任务（规格 §4.4.1：默认开启/可暂停/不可删除，固定 id memory-curation）——
	// 生产 deps：模型调用走 pi-ai 通路（model-adapter，凭证 = auth.json + providers.json）;
	// 记忆库打不开（磁盘满/库损坏）时降级不注册：整理缺席只停写入侧，不影响注入与检索。
	let curationService: MemoryCurationService | undefined;
	try {
		curationService = new MemoryCurationService({
			db: openMemoryDb(WA_PI_DIR),
			projectStore,
			modelRunner: createPiCurationModelRunner({
				loadProviders: () => providerStore.load(),
			}),
			loadProviders: () => providerStore.load(),
			getLastInteractiveModel: readLastInteractiveModelSync,
			readSessionTranscript: (sessionId, ref) =>
				readCurationTranscript(sessionId, ref, projectStore),
		});
		// 启动延迟补偿扫描 + 每小时定时扫描（service 内部自带 startupDelayMs=30s 延迟）
		curationService.start();
		// REST/WS 分发层注入（sessionSearch 同款做法）：memory:curation:* / docs / notes /
		// timeline 事件经 ws-server 的 opts.curationService 到达本实例
		(server as any).opts.curationService = curationService;
		console.log(`[kernel] 内置任务已就绪: ${curationService.name}(${curationService.id})`);
	} catch (err) {
		console.warn("[kernel] 记忆整理任务注册失败（不影响启动）:", err);
	}
// 后台任务日志定期清理：启动后立即一次，之后每小时一次。删除 3 天前已结束任务的 .log，
// 记录（JSON）保留并标 outputPrunedAt（界面据此隐藏「查看输出」）；运行中的不动。
const BACKGROUND_LOG_RETENTION_MS = 3 * 24 * 60 * 60 * 1000; // 3 天
const BACKGROUND_LOG_PRUNE_INTERVAL_MS = 60 * 60 * 1000; // 1 小时
async function runBackgroundLogPrune() {
	try {
		const r = await backgroundTasks.pruneLogs(BACKGROUND_LOG_RETENTION_MS);
		if (r.prunedLogs > 0 || r.removedDirs > 0) {
			console.log(
				`[kernel] 后台任务日志清理：删除 ${r.prunedLogs} 个日志、${r.removedDirs} 个空目录（扫描 ${r.scanned} 条记录）`,
			);
		}
	} catch (e) {
		console.warn("[kernel] 后台任务日志清理失败:", e);
	}
}
void runBackgroundLogPrune();
const bgLogPruneTimer = setInterval(
	() => void runBackgroundLogPrune(),
	BACKGROUND_LOG_PRUNE_INTERVAL_MS,
);

	// 启动期打开的资源统一释放序列：信号退出（shutdown）与测试/嵌入场景的 stop() 共用一份，
	// 避免两份清单各自演化而漏项（此前 stop() 只释放了 1/3：定时任务目录 watch、会话正文索引/
	// 记忆库连接、cron、渠道长连接、后台任务、pi 子进程都没收——Windows 下 sqlite 句柄与
	// fs.watch 句柄会把 WA_PI_DIR 钉成 EBUSY，删也删不掉，memory-db-open-failure 用例的
	// afterAll 因此在全量批里间歇性红）。
	// 顺序：先断进站与定时触发（渠道/cron/定时器/watch），再终止后台任务、回收 pi 子进程，
	// 最后停 HTTP、关库句柄、落盘崩溃日志。
	const releaseKernelResources = async (reason: string) => {
		clearInterval(reapTimer);
		clearInterval(archiveTimer); // 回收站自动归档
		curationService?.stop(); // 停内置记忆整理任务的启动延迟/定时扫描
		clearInterval(bgLogPruneTimer); // 后台任务日志清理
		stopProxyWatch();
		eventThrottle.dispose();
		(server as any).kbWatchStopAll(); // 停止知识库文件监听 + 清运行登记表（fs.watch 句柄 + 轮询 interval）
		watcher.stop(); // 停止定时任务目录热加载（fs.watch 句柄 + 5s 轮询）
		scheduler.stopAll(); // 停止全部 cron 调度（避免退出期再触发新执行）
		// 先断渠道长连接（避免关闭期收到新进站再触发 agent 调用），再终止后台任务、回收 pi 子进程
		await channelManager.stop().catch(() => {});
		// 先终止全部后台任务（杀进程组、置 interrupted）再回收 pi 子进程，避免孤儿 shell
		await backgroundTasks.cancelAll().catch(() => {});
		await agentManager.disposeAll().catch(() => {});
		// 关闭知识库登记库句柄（Windows：句柄挂着会让测试/重启时目录无法删除）
		agentManager.disposeKnowledgeStore();
		// 会话正文索引 / 记忆库连接是模块级缓存（同进程复用），停内核时一并关闭并清缓存：
		// 实测 stop() 后正是这个 sqlite 句柄把 WA_PI_DIR 钉成 EBUSY
		closeAllSessionSearchDbs();
		closeAllMemoryDbs();
		// 子代理已全部回收：把仍标记 running 的实例修正为 interrupted（下次启动还有一道兜底）
		await sweepOrphanRunning(reason).catch(() => {});
		await server.stop().catch(() => {});
		await crashLogger.flush().catch(() => {}); // 确保崩溃日志落盘
	};

	// 优雅退出：RPC 架构下每个会话是一个 pi 子进程，kernel 退出时必须统一回收，
	// 避免孤儿进程滞留（SIGINT/SIGTERM 先 disposeAll 再停 server）。
	// 注意：pi 子进程在 stdin 关闭后也会自行退出（EOF 兜底），这里是主动加速回收。
	const shutdown = async (signal: string) => {
		console.log(`[kernel] ${signal} 收到，回收 pi 子进程并停止服务...`);
		await releaseKernelResources(`kernel 退出(${signal})`);
		process.exit(0);
	};
	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("SIGTERM", () => void shutdown("SIGTERM"));

	return {
		port: server.actualPort,
		backgroundTasks,
		// stop = 同一条释放序列（不退出进程）：测试/嵌入场景停掉内核后要能删掉 WA_PI_DIR、
		// 不留 watch/子进程/定时器
		stop: () => releaseKernelResources("kernel stop()"),
	};
}
