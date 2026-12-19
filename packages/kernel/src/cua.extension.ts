// cua.extension.ts —— wa-pi 内置「自动化控制」扩展。
//
// 用途：让智能体通过 Cua Driver（MIT，用户自行安装）操作本机桌面应用，并用三档等级控制它能做到哪一步：
//   auto  全部工具可用，智能体自行点击、输入；
//   guide 只读窗口 + 移动 agent 光标：用文字告诉用户点哪里并把光标移过去，动作类工具不可达；
//   off   不注册驱动、不注入提示词。
//
// 等级事实源：<rootDir>/wa-cua.json（全局、持久化）。切换入口是斜杠命令 /wa-cua [guide|auto|off]。
// 指导档的门禁主机制是 pi 的 toolExposure：服务级 hidden + 白名单精确名 direct，
// 动作类工具对模型和 codemode 脚本都不可达；tool_call 拦截只做兜底。
//
// 显示链路：ctx.ui.setStatus("waCua", text) → kernel rpc-client 桥为 extension_status
// → 前端 ExtStatusBar（AnsiText 渲染 truecolor，圆点取首个色码）。
//
// 本文件会被原样部署到 pi 扩展目录（pi-extensions/cua/index.ts），运行时只能 import node 内置模块。

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ── 常量 ────────────────────────────────────────────────

export type Level = "auto" | "guide" | "off";
export const LEVELS: readonly Level[] = ["auto", "guide", "off"];
export const LEVEL_FILE_NAME = "wa-cua.json";
/** 注册到 pi 的 MCP 服务名；工具命名空间即 mcp__cua_driver__* */
export const MCP_SERVER_NAME = "cua-driver";
export const MCP_TOOL_PREFIX = "mcp__cua_driver__";
/** 扩展状态条 key */
export const STATUS_KEY = "waCua";
/** 注入系统提示词的段名 */
export const PROMPT_SECTION = "wa_cua";
export const COMMAND_NAME = "wa-cua";
/** 显式指定驱动路径的环境变量：设置了就只认它 */
export const DRIVER_ENV = "WA_CUA_DRIVER";

/** 指导档可用的只读工具 */
export const GUIDE_READ_TOOLS: readonly string[] = [
	"get_window_state",
	"get_desktop_state",
	"get_screen_size",
	"get_cursor_position",
	"list_apps",
	"list_windows",
	"list_sessions",
	"get_session",
	"get_browser_state",
	"page",
	"zoom",
	"verify_state",
	"health_report",
	"get_guide",
	"check_permissions",
	"check_for_update",
	"get_config",
	"debug_window_info",
	"parse_visual_regions",
];
/** 指导档可用的光标与光标会话工具（只动 agent 光标叠加层，不动真实鼠标；命名会话 = 带编号的独立光标） */
export const GUIDE_CURSOR_TOOLS: readonly string[] = [
	"start_session",
	"end_session",
	"move_cursor",
	"set_agent_cursor_enabled",
	"set_agent_cursor_badge",
	"set_agent_cursor_theme",
	"set_agent_cursor_motion",
	"get_agent_cursor_state",
];
export const GUIDE_TOOLS: readonly string[] = [
	...GUIDE_READ_TOOLS,
	...GUIDE_CURSOR_TOOLS,
];

export type StatusView =
	| { kind: "level"; level: Level }
	| { kind: "driverMissing" }
	| { kind: "conflict" }
	| { kind: "registerFailed" };

/** 等级的中文标签（通知与状态条共用） */
export const LEVEL_LABEL: Readonly<Record<Level, string>> = {
	auto: "自动",
	guide: "指导",
	off: "关闭",
};

// ── 等级参数与文件 ──────────────────────────────────────

/** 解析命令参数：大小写不敏感；空或非法 → null。 */
export function parseLevelArg(arg: string | undefined): Level | null {
	if (!arg) return null;
	const v = arg.trim().toLowerCase() as Level;
	return LEVELS.includes(v) ? v : null;
}

type Env = Record<string, string | undefined>;

/** 等级文件所在的根目录：pi 子进程环境变量优先，兜底 ~/.pi/agent。 */
export function rootDirFromEnv(env: Env): string {
	const home = env.HOME ?? env.USERPROFILE ?? homedir();
	return env.PI_CODING_AGENT_DIR ?? env.WA_PI_DIR ?? join(home, ".pi", "agent");
}

export function levelFilePath(rootDir: string): string {
	return join(rootDir, LEVEL_FILE_NAME);
}

/** 读等级；任何读取/解析失败一律按 auto（默认档）处理，绝不抛错。 */
export function readLevel(rootDir: string): Level {
	try {
		const raw = readFileSync(levelFilePath(rootDir), "utf8");
		const parsed = JSON.parse(raw) as { level?: unknown } | null;
		const level = parsed?.level;
		return typeof level === "string" && LEVELS.includes(level as Level)
			? (level as Level)
			: "auto";
	} catch {
		return "auto";
	}
}

/** 写等级：同目录临时文件 + rename，避免半截 JSON 被并发进程读到。 */
export function writeLevel(rootDir: string, level: Level): void {
	mkdirSync(rootDir, { recursive: true });
	const target = levelFilePath(rootDir);
	const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random()
		.toString(36)
		.slice(2)}`;
	writeFileSync(tmp, JSON.stringify({ level }), "utf8");
	renameSync(tmp, target);
}

// ── 曝光与文案 ──────────────────────────────────────────

/**
 * 按等级生成 MCP 注册配置的曝光部分。
 * guide：服务级 hidden，只有白名单精确名 direct（pi 解析顺序：精确名 → 模式 → 服务级）。
 * auto：服务级 direct。
 */
export function exposureFor(level: Level): {
	exposure: "direct" | "hidden";
	toolExposure?: Record<string, "direct">;
} {
	if (level === "guide") {
		const toolExposure: Record<string, "direct"> = {};
		for (const t of GUIDE_TOOLS) toolExposure[t] = "direct";
		return { exposure: "hidden", toolExposure };
	}
	return { exposure: "direct" };
}

/** truecolor 前景色包裹（与 pi-speed 同款，AnsiText 支持）。 */
export function colorize(text: string, hex: string): string {
	const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
	if (!m) return text;
	const r = parseInt(m[1]!, 16);
	const g = parseInt(m[2]!, 16);
	const b = parseInt(m[3]!, 16);
	return `\x1b[38;2;${r};${g};${b}m${text}\x1b[0m`;
}

const STATUS_COLORS = {
	auto: "#4ade80",
	guide: "#fbbf24",
	off: "#9ca3af",
	alert: "#ef4444",
} as const;

/** 状态条文案：`🖥 ` + 着色的「自动化 · <等级/异常>」。 */
export function formatStatus(view: StatusView): string {
	switch (view.kind) {
		case "level":
			return `🖥 ${colorize(`自动化 · ${LEVEL_LABEL[view.level]}`, STATUS_COLORS[view.level])}`;
		case "driverMissing":
			return `🖥 ${colorize("自动化 · 驱动未安装", STATUS_COLORS.alert)}`;
		case "conflict":
			return `🖥 ${colorize("自动化 · 驱动被其他扩展占用", STATUS_COLORS.alert)}`;
		case "registerFailed":
			return `🖥 ${colorize("自动化 · 驱动注册失败", STATUS_COLORS.alert)}`;
	}
}

const PROMPT_COMMON =
	'你可以通过 Cua Driver 操作这台电脑上的桌面应用。工具在 mcp__cua_driver__* 命名空间（首次使用先 describeNamespace("mcp__cua_driver")）。只在任务确实需要桌面应用时使用。对某个窗口动手前先调 get_window_state 读取控件树和截图，按名称/角色定位控件；每次动作后根据返回的 effect 与 escalation 决定是否重读窗口。';
const PROMPT_AUTO =
	"当前等级为「自动」：全部工具可用，你可以自行点击、输入、滚动。不可逆操作（删除、发送、提交、支付）先向用户确认再执行。";
const PROMPT_GUIDE =
	"当前等级为「指导」：你不能点击、输入、滚动、拖拽或运行脚本（这些工具未注册），只能读窗口和在屏幕上放置带编号的光标。用户让你做的操作，由你把每一步钉在真实窗口上、让用户自己点。每次指导严格按下面做：\n" +
	"1. 先对上一轮用过的编号各调一次 end_session（session 为该编号），清掉旧标记。\n" +
	"2. get_window_state（tree_format:\"elements\"）读窗口。若窗口已经处于用户要的结果，直接说明并结束，不要再教。\n" +
	"3. 一次把所有步骤标完：第 k 步要操作的控件，依次调 start_session(session:\"k\")、set_agent_cursor_enabled(session:\"k\", enabled:true)、move_cursor(session:\"k\", target:{kind:\"window\",pid,window_id}, x, y)，x/y 取该控件 frame 的中心（屏幕坐标）。光标下方会显示编号 k，最多标 9 步，超出部分只写文字。\n" +
	"4. 回复只给与编号一一对应的清单（如「① 点「6」 ② 点「×」 ③ 输入 7」），每步一行；不要解释你没有点击权限，不要复述窗口内容，不要问用户要不要继续。用户说完成后，对各编号调 end_session 清掉标记。";

/** 注入系统提示词的段落；off 不注入。 */
export function promptFor(level: Level): string | undefined {
	if (level === "off") return undefined;
	return `${PROMPT_COMMON}\n${level === "guide" ? PROMPT_GUIDE : PROMPT_AUTO}`;
}

// ── 驱动查找 ────────────────────────────────────────────

/**
 * 定位 cua-driver 可执行文件；只 stat 不运行。
 * WA_CUA_DRIVER 显式即裁决：设置了就只认它（不存在 → null，不兜底）。
 * 否则依次：PATH 各目录 → %LOCALAPPDATA%\Programs\Cua\cua-driver\bin → ~/.local/bin → ~/.cua-driver/packages/current。
 */
export function locateDriver(
	env: Env,
	platform: NodeJS.Platform,
	exists: (p: string) => boolean = existsSync,
): string | null {
	const exe = platform === "win32" ? "cua-driver.exe" : "cua-driver";
	const explicit = env[DRIVER_ENV];
	if (explicit) return exists(explicit) ? explicit : null;

	const home = env.HOME ?? env.USERPROFILE ?? homedir();
	const candidates: string[] = [];
	const path = env.PATH ?? "";
	if (path) {
		const sep = platform === "win32" ? ";" : ":";
		for (const dir of path.split(sep)) {
			if (dir) candidates.push(join(dir, exe));
		}
	}
	if (env.LOCALAPPDATA) {
		candidates.push(
			join(env.LOCALAPPDATA, "Programs", "Cua", "cua-driver", "bin", exe),
		);
	}
	candidates.push(join(home, ".local", "bin", exe));
	candidates.push(join(home, ".cua-driver", "packages", "current", exe));
	for (const c of candidates) {
		if (exists(c)) return c;
	}
	return null;
}

// ── 扩展接线 ────────────────────────────────────────────

const USAGE = "用法：/wa-cua [guide|auto|off]（guide 只读+光标指位，auto 自动操作，off 关闭）";
const SWITCH_NOTICE: Readonly<Record<Level, string>> = {
	auto: "自动化控制已切换为「自动」：智能体可自行点击、输入、操作桌面应用。",
	guide: "自动化控制已切换为「指导」：只读窗口 + 光标指位，不会点击或输入。",
	off: "自动化控制已关闭：不加载驱动，智能体当没有桌面操作能力。",
};

/** 各平台的驱动安装命令（只用于提示，不自动安装） */
function installCommand(platform: NodeJS.Platform): string {
	return platform === "win32"
		? "irm https://cua.ai/driver/install.ps1 | iex"
		: "curl -fsSL https://cua.ai/driver/install.sh | sh";
}

/** 测试注入点：根目录 / 环境 / 平台 */
export interface CuaExtensionOverrides {
	rootDir?: string;
	env?: Env;
	platform?: NodeJS.Platform;
}

interface ApplyDeps {
	pi: ExtensionAPI;
	rootDir: string;
	env: Env;
	platform: NodeJS.Platform;
	/** 本进程已注册服务时的等级；null = 未注册 */
	registeredLevel: { value: Level | null };
}

interface ApplyOutcome {
	level: Level;
	driver: string | null;
	conflict: boolean;
	/** 注册/注销抛错：本轮驱动不可用，提示词未注入，下一轮会重试 */
	registerFailed: boolean;
	error?: string;
}

/** cua-driver 是否已被别处注册：别的扩展（pi API 可见）或 <rootDir>/mcp.json（pi API 看不到，自己读）。 */
function driverTakenByOthers(pi: ExtensionAPI, rootDir: string): boolean {
	try {
		if (pi.getMcpServers().some((s) => s.name === MCP_SERVER_NAME)) return true;
	} catch {
		/* 忽略：按未占用处理 */
	}
	try {
		const parsed = JSON.parse(
			readFileSync(join(rootDir, "mcp.json"), "utf8"),
		) as { mcpServers?: Record<string, unknown> } | null;
		return Boolean(parsed?.mcpServers?.[MCP_SERVER_NAME]);
	} catch {
		return false;
	}
}

/**
 * 按当前等级对齐 MCP 注册、提示词段与状态条。任何异常只记日志，绝不向 pi 事件抛出。
 * 传入 sections 时同步增删提示词段（before_agent_start / 命令处理器）；不传只刷新注册与状态条。
 */
function applyLevel(
	deps: ApplyDeps,
	ctx: ExtensionContext,
	sections?: Record<string, string>,
): ApplyOutcome {
	const { pi, rootDir, env, platform, registeredLevel } = deps;
	const level = readLevel(rootDir);
	let driver: string | null = null;
	let conflict = false;
	let registerFailed = false;
	let error: string | undefined;
	let view: StatusView = { kind: "level", level };
	try {
		// off 档也定位一次驱动（只是几次 stat），供 /wa-cua 无参输出如实报告；不注册
		driver = locateDriver(env, platform);
		if (level === "off") {
			if (registeredLevel.value !== null) {
				pi.unregisterMcpServer(MCP_SERVER_NAME);
				registeredLevel.value = null;
			}
		} else {
			// 只在本进程尚未注册时查冲突：自己注册的 cua-driver 也会出现在 getMcpServers() 里，
			// 不是"别的扩展占用"（pi 保证同名不能被其它扩展再注册）
			conflict =
				registeredLevel.value === null && driverTakenByOthers(pi, rootDir);
			if (!driver) view = { kind: "driverMissing" };
			else if (conflict) view = { kind: "conflict" };
			else if (registeredLevel.value !== level) {
				// 同名重复注册会替换先前的；只在等级变化时重注册，避免每轮重启 MCP 进程
				pi.registerMcpServer(MCP_SERVER_NAME, {
					command: driver,
					args: ["mcp"],
					...exposureFor(level),
				});
				registeredLevel.value = level;
			}
		}
	} catch (err) {
		error = err instanceof Error ? err.message : String(err);
		console.error("[wa-cua] 注册/注销 cua-driver 失败:", err);
		// 不能让用户看到绿灯却没注册上（规格反目标）：红色 + 不注入提示词，下一轮重试
		registerFailed = true;
		view = { kind: "registerFailed" };
	}
	if (sections) {
		const prompt =
			level !== "off" && driver && !conflict && !registerFailed
				? promptFor(level)
				: undefined;
		if (prompt) sections[PROMPT_SECTION] = prompt;
		else delete sections[PROMPT_SECTION];
	}
	try {
		ctx.ui.setStatus(STATUS_KEY, formatStatus(view));
	} catch {
		/* 忽略：无 UI 通道的上下文 */
	}
	return { level, driver, conflict, registerFailed, error };
}

/**
 * 扩展入口。overrides 仅供单测注入根目录 / 环境 / 平台；生产不传。
 */
export default function cuaExtension(
	pi: ExtensionAPI,
	overrides: CuaExtensionOverrides = {},
): void {
	const env = overrides.env ?? process.env;
	const deps: ApplyDeps = {
		pi,
		rootDir: overrides.rootDir ?? rootDirFromEnv(env),
		env,
		platform: overrides.platform ?? process.platform,
		registeredLevel: { value: null },
	};

	pi.on("session_start", (_event, ctx) => {
		applyLevel(deps, ctx);
	});

	pi.on("before_agent_start", (event, ctx) => {
		applyLevel(deps, ctx, event.systemPromptOptions.sections as Record<string, string>);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	// 兜底门禁：指导档靠 toolExposure 已让动作类工具不可达；这里再按文件里的最新等级拦一次，
	// 覆盖「对话中途切等级、注册尚未重做」的窗口。
	pi.on("tool_call", (_event, ctx) => {
		const toolName = (_event as { toolName?: string }).toolName;
		if (!toolName?.startsWith(MCP_TOOL_PREFIX)) return undefined;
		const short = toolName.slice(MCP_TOOL_PREFIX.length);
		const level = readLevel(deps.rootDir);
		if (level === "off") {
			return { block: true, reason: `自动化控制已关闭，不能执行 ${short}。` };
		}
		if (level === "guide" && !GUIDE_TOOLS.includes(short)) {
			return {
				block: true,
				reason: `用户把自动化控制设为「指导」：只能读窗口和移动 agent 光标，不能执行 ${short}。请用文字说明该点哪里，并用 move_cursor 把光标移过去。`,
			};
		}
		return undefined;
	});

	pi.registerCommand(COMMAND_NAME, {
		description:
			"控制智能体操作本机桌面应用的等级：guide 只读+光标指位 / auto 自动操作 / off 关闭",
		getArgumentCompletions: () => LEVELS.map((l) => ({ value: l, label: l })),
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			const level = parseLevelArg(raw);
			if (level === null) {
				if (raw) {
					ctx.ui.notify(USAGE, "warning");
					return;
				}
				const { level: current, driver, conflict, registerFailed, error } =
					applyLevel(deps, ctx);
				const lines = [
					`自动化控制：当前等级「${LEVEL_LABEL[current]}」`,
					`驱动：${driver ?? `未安装（${installCommand(deps.platform)}）`}`,
				];
				if (conflict) {
					lines.push(
						"驱动已被其他扩展注册（cua-driver），请卸载 ta-computer-use 或移除 mcp.json 里的同名条目",
					);
				}
				if (registerFailed) {
					lines.push(`驱动注册/注销失败，下一轮对话会重试：${error ?? "未知错误"}`);
				}
				lines.push("切换：/wa-cua [guide|auto|off]");
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			writeLevel(deps.rootDir, level);
			applyLevel(deps, ctx);
			ctx.ui.notify(SWITCH_NOTICE[level], "info");
		},
	});
}
