// cua.extension.ts —— wa-pi 内置「自动化控制」扩展。
//
// 用途：让智能体通过 Cua Driver（MIT，用户自行安装）操作本机桌面应用，并用三档等级控制它能做到哪一步：
//   auto  全部工具可用（codemode 曝光，脚本以 tools.mcp__cua_driver__* 调用），智能体自行点击、输入；
//   guide 只读窗口 + 在截图上标注每一步：用文字告诉用户点哪里，动作类工具不可达；
//   off   不注册驱动、不注入提示词。
// 默认等级 guide（最安全），用户按需切到 auto。
//
// 等级事实源：<rootDir>/wa-cua.json（全局、持久化）。切换入口是斜杠命令 /wa-cua [on|guide|auto|off]（on 等同 guide）。
// 指导档的门禁主机制是 pi 的 toolExposure：服务级 hidden + 白名单精确名 direct，
// 动作类工具对模型和 codemode 脚本都不可达；tool_call 拦截只做兜底。
//
// 显示链路：ctx.ui.setStatus("waCua", text) → kernel rpc-client 桥为 extension_status
// → 前端 ExtStatusBar（AnsiText 渲染 truecolor，圆点取首个色码）。
//
// 本文件会被原样部署到 pi 扩展目录（pi-extensions/cua/index.ts），运行时只能 import node 内置模块。

import { execFile, spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	watch,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ── 常量 ────────────────────────────────────────────────

export type Level = "auto" | "guide" | "off";
export const LEVELS: readonly Level[] = ["auto", "guide", "off"];
/** 默认等级（用户拍板：升级/新装后默认开启且为指导档，最安全） */
export const DEFAULT_LEVEL: Level = "guide";
export const LEVEL_FILE_NAME = "wa-cua.json";
/** 界面语言偏好所在的 settings.json（与 kernel settings-store 同一文件） */
export const SETTINGS_FILE_NAME = "settings.json";
/** 注册到 pi 的 MCP 服务名；工具命名空间即 mcp__cua_driver__* */
export const MCP_SERVER_NAME = "cua-driver";
export const MCP_TOOL_PREFIX = "mcp__cua_driver__";
/** 服务器简介：codemode 曝光下出现在 mcp_servers 提示词段与 describeNamespace 结果里 */
export const SERVER_DESCRIPTION =
	"在后台操作本机桌面应用：读取窗口控件树与截图、点击、输入、滚动（Cua Driver）。" +
	"严禁改变用户窗口的位置、尺寸、层级或前台状态：set_window_frame 与 bring_to_front 只在用户明确要求「把某个指定窗口挪开 / 调到前面」时对那一个窗口用一次；需要让用户看到结果时，把截图存成文件给出路径，或用标注图，绝不为了「让用户看见」去挪窗口、抢前台、最大化或还原用户已打开的窗口。";
/** 扩展状态条 key */
export const STATUS_KEY = "waCua";

/** 本次 type_text 调用是否缺少定位信息、需要引导先取 element_token。 */
export function shouldInjectElementToken(
	input: Record<string, unknown>,
): boolean {
	if (input.element_token !== undefined) return false;
	if (input.element_index !== undefined) return false;
	// driver 要求 x/y 成对；只给一个不算坐标定位（否则它会直接报错）
	if (input.x !== undefined && input.y !== undefined) return false;
	return true;
}

/** 后台 type_text 的引导拦截：返回拦截理由（表示 block），undefined 表示放行。 */
export function typeTextGuidanceFor(opts: {
	level: Level;
	platform: string;
	toolName: string;
	input: Record<string, unknown>;
}): string | undefined {
	if (opts.level !== "auto" || opts.platform !== "win32") return undefined;
	if (opts.toolName !== `${MCP_TOOL_PREFIX}type_text`) return undefined;
	// 缺 pid/window_id 时让 driver 自己报错（那里有更准确的提示），不在这里拦
	if (
		typeof opts.input.pid !== "number" ||
		typeof opts.input.window_id !== "number"
	)
		return undefined;
	if (!shouldInjectElementToken(opts.input)) return undefined;
	return (
		"后台 type_text 未指定 element_token：Windows 上会走 PostMessage(WM_CHAR)，" +
		"未聚焦的窗口会把文字静默丢弃（驱动仍报已发送）。" +
		'请先调 get_window_state（tree_format:"elements"）取目标编辑控件的 element_token，' +
		"再带该 token 重试 type_text。"
	);
}
/** 注入系统提示词的段名 */
export const PROMPT_SECTION = "wa_cua";
export const COMMAND_NAME = "wa-cua";
/** 显式指定驱动路径的环境变量：设置了就只认它 */
export const DRIVER_ENV = "WA_CUA_DRIVER";

/**
 * 0.8x 起 `cua-driver mcp` 默认只暴露打包面（apps / computer / browser / recording），
 * 旧工具面（list_windows / get_window_state / type_text …）必须加 `--legacy-mcp`。
 * 本扩展的白名单、提示词与拦截逻辑全部基于旧工具名，所以固定走旧面。
 * 旧驱动不认识该参数（传了会报错），所以按 `mcp --help` 文本探测。
 */
export function supportsLegacyMcpFlag(helpText: string): boolean {
	return helpText.includes("--legacy-mcp");
}

/** MCP 服务启动参数：支持时显式要求旧工具面。 */
export function mcpServerArgs(supportsLegacy: boolean): string[] {
	return supportsLegacy ? ["mcp", "--legacy-mcp"] : ["mcp"];
}

/** 探测结果按驱动路径缓存：applyLevel 每轮都会调用，不能每轮 spawn 一个进程。 */
const legacyMcpProbeCache = new Map<string, boolean>();

/** 探测驱动是否支持 `--legacy-mcp`（跑一次 `mcp --help`，失败按不支持处理）。 */
function probeLegacyMcpFlag(driver: string): boolean {
	const cached = legacyMcpProbeCache.get(driver);
	if (cached !== undefined) return cached;
	let supported = false;
	try {
		const r = spawnSync(driver, ["mcp", "--help"], {
			encoding: "utf8",
			timeout: 5000,
			windowsHide: true,
		});
		supported = supportsLegacyMcpFlag(`${r.stdout ?? ""}${r.stderr ?? ""}`);
	} catch {
		supported = false;
	}
	legacyMcpProbeCache.set(driver, supported);
	return supported;
}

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
/** 指导档允许的窗口工具：打开应用、调整窗口位置——不碰用户数据；不包含 bring_to_front（指导档不切前台） */
export const GUIDE_WINDOW_TOOLS: readonly string[] = [
	"launch_app",
	"set_window_frame",
];
export const GUIDE_TOOLS: readonly string[] = [
	...GUIDE_READ_TOOLS,
	...GUIDE_CURSOR_TOOLS,
	...GUIDE_WINDOW_TOOLS,
];

export type StatusView =
	| { kind: "level"; level: Level }
	| { kind: "driverMissing" }
	| { kind: "conflict" }
	| { kind: "registerFailed" }
	| { kind: "installing" }
	| { kind: "updating" }
	| { kind: "installFailed" }
	| { kind: "needsPermission" };

/** 界面语言：与 kernel settings.json 的 language 字段一致（zh/en）。 */
export type CuaLang = "zh" | "en";

/** 读取界面语言偏好：<rootDir>/settings.json 的 language 字段；缺失/非法/读失败 → zh（项目默认语言）。 */
export function readLanguage(rootDir: string): CuaLang {
	try {
		const parsed = JSON.parse(
			readFileSync(join(rootDir, SETTINGS_FILE_NAME), "utf8"),
		) as { language?: unknown } | null;
		return parsed?.language === "en" ? "en" : "zh";
	} catch {
		return "zh";
	}
}

/** 等级标签（按界面语言；通知与状态条共用） */
export const LEVEL_LABEL: Readonly<
	Record<CuaLang, Readonly<Record<Level, string>>>
> = {
	zh: { auto: "自动", guide: "指导", off: "关闭" },
	en: { auto: "Auto", guide: "Guide", off: "Off" },
};

// ── 等级参数与文件 ──────────────────────────────────────

/** 解析命令参数：`on` 等同 `guide`；大小写不敏感；空或非法 → null。 */
export function parseLevelArg(arg: string | undefined): Level | null {
	if (!arg) return null;
	const v = arg.trim().toLowerCase();
	if (v === "on") return "guide";
	return LEVELS.includes(v as Level) ? (v as Level) : null;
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

/** 读等级；任何读取/解析失败一律按默认档（指导）处理，绝不抛错。 */
export function readLevel(rootDir: string): Level {
	try {
		const raw = readFileSync(levelFilePath(rootDir), "utf8");
		const parsed = JSON.parse(raw) as { level?: unknown } | null;
		const level = parsed?.level;
		return typeof level === "string" && LEVELS.includes(level as Level)
			? (level as Level)
			: DEFAULT_LEVEL;
	} catch {
		return DEFAULT_LEVEL;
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
 * auto：服务级 codemode（与 ta-computer-use 一致）——工具不进模型工具表，只在 codemode 脚本里
 *   以 tools.mcp__cua_driver__* 调用（先 describeNamespace 看用法），脚本内可循环/条件/裁剪返回。
 * guide：服务级 hidden，只有白名单精确名 direct（pi 解析顺序：精确名 → 模式 → 服务级）。
 */
export function exposureFor(level: Level): {
	exposure: "codemode" | "hidden";
	toolExposure?: Record<string, "direct">;
} {
	if (level === "guide") {
		const toolExposure: Record<string, "direct"> = {};
		for (const t of GUIDE_TOOLS) toolExposure[t] = "direct";
		return { exposure: "hidden", toolExposure };
	}
	return { exposure: "codemode" };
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

type StatusDetail = Exclude<StatusView["kind"], "level">;

const STATUS_TEXT: Readonly<
	Record<
		CuaLang,
		{
			prefix: string;
			levels: Readonly<Record<Level, string>>;
			details: Readonly<Record<StatusDetail, string>>;
		}
	>
> = {
	zh: {
		prefix: "自动化",
		levels: LEVEL_LABEL.zh,
		details: {
			driverMissing: "驱动未安装",
			conflict: "驱动被其他扩展占用",
			registerFailed: "驱动注册失败",
			installing: "驱动安装中…",
			updating: "驱动升级中…",
			installFailed: "驱动安装失败",
			needsPermission: "驱动需授权",
		},
	},
	en: {
		prefix: "Automation",
		levels: LEVEL_LABEL.en,
		details: {
			driverMissing: "Driver not installed",
			conflict: "Driver in use by another extension",
			registerFailed: "Driver registration failed",
			installing: "Installing driver…",
			updating: "Updating driver…",
			installFailed: "Driver installation failed",
			needsPermission: "Driver needs permission",
		},
	},
};

/** 状态条文案：`🖥 ` + 着色的「自动化 · <等级/异常>」（英文界面 `Automation · …`）。 */
export function formatStatus(view: StatusView, lang: CuaLang = "zh"): string {
	const text = STATUS_TEXT[lang] ?? STATUS_TEXT.zh;
	if (view.kind === "level") {
		return `🖥 ${colorize(`${text.prefix} · ${text.levels[view.level]}`, STATUS_COLORS[view.level])}`;
	}
	const color =
		view.kind === "installing" || view.kind === "updating" || view.kind === "needsPermission"
			? STATUS_COLORS.guide
			: STATUS_COLORS.alert;
	return `🖥 ${colorize(`${text.prefix} · ${text.details[view.kind]}`, color)}`;
}

const PROMPT_COMMON =
	"Cua Driver 在后台操作这台电脑上的桌面应用，不占用用户的鼠标和键盘。只在任务确实需要桌面应用时使用。对某个窗口动手前先调 get_window_state 读取控件树和截图，按名称/角色定位控件；每次动作后根据返回的 effect 与 escalation 决定是否重读窗口。";
const PROMPT_AUTO =
	'当前等级为「自动」：全部工具可用，你可以自行点击、输入、滚动。工具在 mcp__cua_driver__* 命名空间，通过 codemode 脚本以 tools.mcp__cua_driver__* 调用；首次使用先在脚本里 describeNamespace("mcp__cua_driver") 查看工具和用法。不可逆操作（删除、发送、提交、支付）先向用户确认再执行。';
const PROMPT_GUIDE =
	"当前等级为「指导」：你不能点击、输入、滚动、拖拽或运行脚本（这些工具未注册）。用户让你做的操作，由你把每一步标在一张窗口截图上、让用户自己点。每次指导严格按下面做：\n" +
	"1. 不需要把窗口切到前台，也不要让用户去操作窗口：get_window_state 直接读取窗口（含截图与控件树），窗口被遮挡、不在前台、甚至最小化（list_windows 显示 [off-screen] 时也照读）都能读——最小化的窗口会在后台自动临时恢复、截图后再恢复最小化，全程不切前台、不抢焦点。只有应用还没打开时才用 launch_app（可以打开应用，但不要在里面点任何东西）。\n" +
	"2. mcp__cua_driver__get_window_state（tree_format:\"both\"）读窗口，记住截图与每个控件的 screenshot_frame。若窗口已经处于用户要的结果，直接说明并结束，不要再教。\n" +
	"3. 调 wa_cua_guide，steps 里每一步给 { n, x, y, note }：x/y 取该步控件 screenshot_frame 的中心（截图像素坐标）；把该控件的宽高也带上（w = screenshot_frame.width，h = screenshot_frame.height），红框会贴合控件并自动选形状（近方形=圆、长方形=椭圆、很宽/很高=圆角矩形；也可用 shape: \"circle\" | \"ellipse\" | \"rect\" 指定）；如果是给整块区域/说明加框而不是点按控件，用 dashed: true 画虚线框；note 写清这一步做什么，推荐「短标题：说明」格式（如「在线新建：选择在线文档 / 表格 / 幻灯片 / 收集表等类型」），右侧说明面板会自动拆成红字标题 + 黑字说明并排版。一次把所有步骤都给全，不要分多次。\n" +
	"4. 回复：第一行用 ![](工具返回的路径) 嵌入标注图，然后给与编号一一对应的操作清单，每步一行；不要解释你没有点击权限，不要复述窗口内容，不要问用户要不要继续。";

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
	if (env[DRIVER_FORCE_MISSING_ENV] === "1") return null;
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

// ── 最小化窗口的后台恢复（指导档截图用）────────────────
//
// Cua Driver 的 get_window_state 对最小化窗口只能返回 screenshot unavailable（它建议 bring_to_front，
// 但那会把窗口切到前台）。指导档在调用 get_window_state 前用 Win32 ShowWindow(SW_SHOWNOACTIVATE) 把窗口
// 临时恢复成「非最小化但不激活」——前台窗口不变、焦点不被抢走；拿到结果后立刻 ShowWindow(SW_SHOWMINNOACTIVE)
// 重新最小化（同样不激活其它窗口）。实测腾讯文档（Electron）恢复后 ~300ms 可截到正常画面。

export interface WindowControlResult {
	/** 窗口原本处于最小化（已尝试恢复） */
	restored: boolean;
	/** 恢复后仍是最小化（恢复失败） */
	stillMinimized?: boolean;
}

export interface WindowControl {
	restoreMinimized(hwnd: number, pid?: number): Promise<WindowControlResult>;
	minimizeInactive(hwnd: number): Promise<void>;
}

function runPowerShell(script: string, timeoutMs = 8000): Promise<string> {
	return new Promise((resolve, reject) => {
		// -EncodedCommand 用 UTF-16LE base64，避免引号/中文转义问题
		const encoded = Buffer.from(script, "utf16le").toString("base64");
		execFile(
			"powershell.exe",
			["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
			{ windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 },
			(err, stdout) => (err ? reject(err) : resolve(String(stdout ?? "").trim())),
		);
	});
}

const WIN_API_TYPE = `Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WaCuaWindowApi {
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@
`;

function parseLastJsonLine(out: string): Record<string, unknown> | null {
	const line = out
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.startsWith("{"))
		.at(-1);
	if (!line) return null;
	try {
		return JSON.parse(line) as Record<string, unknown>;
	} catch {
		return null;
	}
}

/** 默认实现：Windows 走 PowerShell P/Invoke；其它平台不动窗口（返回未恢复）。失败一律不抛错。 */
export function createWindowControl(platform: NodeJS.Platform): WindowControl {
	return {
		async restoreMinimized(hwnd, pid) {
			if (platform !== "win32") return { restored: false };
			const h = Math.trunc(hwnd);
			const p = pid && Number.isFinite(pid) ? Math.trunc(pid) : 0;
			// 4 = SW_SHOWNOACTIVATE（恢复但不激活）；320ms 等窗口首次绘制完成，避免截到空白帧
			const script =
				WIN_API_TYPE +
				`$h = [IntPtr]${h}\n` +
				`if (-not [WaCuaWindowApi]::IsWindow($h)) { Write-Output '{"exists":false}'; exit 0 }\n` +
				`$wpid = 0; [WaCuaWindowApi]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null\n` +
				`if (${p} -ne 0 -and $wpid -ne ${p}) { Write-Output '{"exists":false,"pidMismatch":true}'; exit 0 }\n` +
				`$iconic = [WaCuaWindowApi]::IsIconic($h)\n` +
				`if ($iconic) { [WaCuaWindowApi]::ShowWindow($h, 4) | Out-Null; Start-Sleep -Milliseconds 320 }\n` +
				`$after = [WaCuaWindowApi]::IsIconic($h)\n` +
				`Write-Output ('{"exists":true,"wasIconic":' + $iconic.ToString().ToLower() + ',"iconic":' + $after.ToString().ToLower() + '}')\n`;
			try {
				const r = parseLastJsonLine(await runPowerShell(script));
				if (!r || r.exists !== true) return { restored: false };
				return { restored: r.wasIconic === true, stillMinimized: r.iconic === true };
			} catch {
				return { restored: false };
			}
		},
		async minimizeInactive(hwnd) {
			if (platform !== "win32") return;
			const h = Math.trunc(hwnd);
			// 7 = SW_SHOWMINNOACTIVE（最小化但不激活其它窗口）
			const script =
				WIN_API_TYPE +
				`$h = [IntPtr]${h}\n` +
				`if ([WaCuaWindowApi]::IsWindow($h)) { [WaCuaWindowApi]::ShowWindow($h, 7) | Out-Null }\n` +
				`Write-Output '{"ok":true}'\n`;
			try {
				await runPowerShell(script);
			} catch {
				/* 忽略：尽力恢复原状 */
			}
		},
	};
}

// ── 指导标注图 ──────────────────────────────────────────
//
// 版式参照产品给的参考图：左侧截图只保留标注框（圆 / 椭圆 / 圆角矩形，可虚线）+ 编号徽章 + 框与徽章之间的小箭头；
// 右侧接一条白底说明面板，按编号逐条排「红字粗体标题 + 黑字说明」（自动换行、纵向排开，绝不相互覆盖）。
// 面板与原图等高（条目多时整体加高，不缩字）。

export type GuideFrameShape = "circle" | "ellipse" | "rect";

export interface GuideStep {
	/** 步骤编号（显示在徽章上的数字） */
	n: number;
	/** 截图像素坐标（与 get_window_state 返回的截图同一坐标系） */
	x: number;
	y: number;
	/** 这一步要做什么：推荐「短标题：说明」格式，面板会自动拆成红标题 + 黑说明 */
	note?: string;
	/** 可选：控件宽度（screenshot_frame 的宽，截图像素）；传了 w/h 红框会贴合控件 */
	w?: number;
	/** 可选：控件高度（screenshot_frame 的高，截图像素） */
	h?: number;
	/** 可选：框的形状；不传按宽高比自动（近方形→circle，长方形→ellipse，很宽/很高→rect） */
	shape?: GuideFrameShape;
	/** 可选：true 画虚线框（适合标区域/说明，而不是可点按钮） */
	dashed?: boolean;
}

/** 默认红圈半径（没传控件宽高时的圆形框） */
export const GUIDE_ANCHOR_RADIUS = 24;
/** 截图上的编号徽章半径 */
export const GUIDE_BADGE_RADIUS = 16;
/** 红框与控件边界之间的留白 */
export const GUIDE_FRAME_PADDING = 6;
/** 徽章与框边之间的间隙（正好留给连接小箭头） */
export const GUIDE_BADGE_GAP = 20;
/** 右侧说明面板：条目编号徽章半径 */
export const GUIDE_PANEL_BADGE_RADIUS = 15;
/** 右侧说明面板：标题字号（红字粗体） */
export const GUIDE_PANEL_TITLE_FONT_SIZE = 21;
/** 右侧说明面板：说明字号（黑字） */
export const GUIDE_PANEL_DESC_FONT_SIZE = 18;
/** 右侧说明面板版式常量 */
export const GUIDE_PANEL_PADDING_X = 24;
export const GUIDE_PANEL_PADDING_TOP = 28;
export const GUIDE_PANEL_PADDING_BOTTOM = 28;
export const GUIDE_PANEL_ITEM_GAP = 20;

const GUIDE_FRAME_STROKE = 4;
const GUIDE_FRAME_DASH = "8 6";
const GUIDE_EDGE = 6;
const GUIDE_PANEL_TITLE_LINE_HEIGHT = Math.round(GUIDE_PANEL_TITLE_FONT_SIZE * 1.4); // 29
const GUIDE_PANEL_DESC_LINE_HEIGHT = Math.round(GUIDE_PANEL_DESC_FONT_SIZE * 1.5); // 27
const GUIDE_PANEL_BADGE_COL = 2 * GUIDE_PANEL_BADGE_RADIUS + 12; // 徽章列宽：30 + 与文字的间隙 12

/** 从 PNG 的 IHDR 块读宽高；不是 PNG 返回 null。 */
export function pngSize(
	imageBase64: string,
): { width: number; height: number } | null {
	try {
		const buf = Buffer.from(imageBase64, "base64");
		if (buf.length < 24) return null;
		if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
		if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
		return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
	} catch {
		return null;
	}
}

function escapeXml(s: string): string {
	return s.replace(/[<>&"']/g, (c) =>
		({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!,
	);
}

/** 截图不是 PNG 时按常见窗口大小画（图片本身按原比例铺满） */
const FALLBACK_SIZE = { width: 1280, height: 800 };

/** 是否全角/CJK 等按 1em 计宽的字符 */
function isWideCodePoint(cp: number): boolean {
	return (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2000 && cp <= 0x2bff) ||
		(cp >= 0x2e80 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe30 && cp <= 0xfe4f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f000 && cp <= 0x1faff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	);
}

/** 估算文字宽度（偏保守，宁可早换行也不溢出）；与实际字体无关，仅用于版式计算 */
export function estimateTextWidth(text: string, fontSize: number): number {
	let em = 0;
	for (const ch of text) {
		const cp = ch.codePointAt(0)!;
		if (ch === " ") em += 0.32;
		else if (isWideCodePoint(cp)) em += 1;
		else if ("MW@%#".includes(ch)) em += 0.88;
		else if (cp >= 65 && cp <= 90) em += 0.7;
		else em += 0.6;
	}
	return em * fontSize;
}

/** 按最大宽度把文字换成多行：中文逐字可断，英文按词断，超长单词硬切；保留显式换行 */
export function wrapGuideText(text: string, maxWidth: number, fontSize: number): string[] {
	const lines: string[] = [];
	const pushTrimmed = (line: string) => {
		const t = line.replace(/[ \t]+$/g, "");
		if (t !== "") lines.push(t);
	};
	for (const para of text.replace(/\r\n?/g, "\n").split("\n")) {
		if (para.trim() === "") {
			if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
			continue;
		}
		const tokens: string[] = [];
		let word = "";
		for (const ch of para) {
			if (ch === " " || ch === "\t" || isWideCodePoint(ch.codePointAt(0)!)) {
				if (word) {
					tokens.push(word);
					word = "";
				}
				tokens.push(ch);
			} else {
				word += ch;
			}
		}
		if (word) tokens.push(word);
		let line = "";
		for (const tok of tokens) {
			if (tok === " " || tok === "\t") {
				if (line !== "") line += " ";
				continue;
			}
			if (line !== "" && estimateTextWidth(line + tok, fontSize) > maxWidth) {
				pushTrimmed(line);
				line = "";
			}
			if (estimateTextWidth(tok, fontSize) > maxWidth) {
				// 超长单词：按字符硬切
				for (const ch of tok) {
					if (line !== "" && estimateTextWidth(line + ch, fontSize) > maxWidth) {
						pushTrimmed(line);
						line = "";
					}
					line += ch;
				}
			} else {
				line += tok;
			}
		}
		pushTrimmed(line);
	}
	while (lines.length > 0 && lines[0] === "") lines.shift();
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

function clampNumber(v: number, lo: number, hi: number): number {
	return Math.min(Math.max(v, lo), hi);
}

function positiveNumber(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

/** 点（圆心）到矩形的最短距离 */
function pointRectDistance(px: number, py: number, r: { x: number; y: number; width: number; height: number }): number {
	const nx = clampNumber(px, r.x, r.x + r.width);
	const ny = clampNumber(py, r.y, r.y + r.height);
	return Math.hypot(px - nx, py - ny);
}

const num = (v: number) => String(Math.round(v * 10) / 10);

export interface GuideAnchorLayout {
	n: number;
	x: number;
	y: number;
}

export interface GuideBadgeLayout {
	n: number;
	x: number;
	y: number;
}

/** 截图上的标注框（圆 / 椭圆 / 圆角矩形；可虚线） */
export interface GuideFrameLayout {
	n: number;
	shape: GuideFrameShape;
	dashed: boolean;
	cx: number;
	cy: number;
	/** 圆形：半径 */
	r?: number;
	/** 椭圆：横/纵半径 */
	rx?: number;
	ry?: number;
	/** 圆角矩形：含留白的宽高、圆角半径 */
	width?: number;
	height?: number;
	cornerRadius?: number;
	/** 框的包围盒（徽章布点/测试用） */
	left: number;
	top: number;
	right: number;
	bottom: number;
	/** 编号徽章 → 框边的连接小箭头（徽章布点后回填） */
	arrow: { x1: number; y1: number; x2: number; y2: number } | null;
}

export interface GuidePanelItemLayout {
	n: number;
	/** 面板内标题首行的顶边 y（绝对坐标） */
	top: number;
	titleLines: string[];
	descLines: string[];
	/** 面板内编号徽章的圆心 y */
	badgeCenterY: number;
	/** 标题首行基线 y */
	titleBaselineY: number;
	/** 说明首行基线 y（无说明时为 null） */
	descBaselineY: number | null;
}

export interface GuidePanelLayout {
	/** 面板左边缘 x（= 截图右边缘） */
	x: number;
	width: number;
	/** 面板实际渲染高度（≥ 截图高度） */
	height: number;
	textX: number;
	textMaxWidth: number;
	items: GuidePanelItemLayout[];
}

export interface GuideLayout {
	/** 截图宽高 */
	width: number;
	height: number;
	/** 整张图宽高 = 截图 + 右侧说明面板 */
	totalWidth: number;
	totalHeight: number;
	anchors: GuideAnchorLayout[];
	frames: GuideFrameLayout[];
	badges: GuideBadgeLayout[];
	panel: GuidePanelLayout;
}

/** 根据步骤参数生成标注框几何：默认红圈；传 w/h 时贴合控件（近方形圆、长方形椭圆、很宽/很高圆角矩形） */
export function buildFrame(anchor: GuideAnchorLayout, step: GuideStep): GuideFrameLayout {
	const w = positiveNumber(step.w);
	const h = positiveNumber(step.h);
	let shape: GuideFrameShape | null =
		step.shape === "circle" || step.shape === "ellipse" || step.shape === "rect" ? step.shape : null;
	if (!shape) {
		if (w !== null && h !== null) {
			const ratio = Math.max(w, h) / Math.min(w, h);
			shape = ratio <= 1.25 ? "circle" : ratio <= 2.2 ? "ellipse" : "rect";
		} else {
			shape = "circle";
		}
	}
	const dashed = step.dashed === true;
	const cx = anchor.x;
	const cy = anchor.y;
	if (shape === "circle") {
		const r = w !== null && h !== null ? Math.max(w, h) / 2 + GUIDE_FRAME_PADDING : GUIDE_ANCHOR_RADIUS;
		return { n: anchor.n, shape, dashed, cx, cy, r, left: cx - r, top: cy - r, right: cx + r, bottom: cy + r, arrow: null };
	}
	if (shape === "ellipse") {
		const rx = (w ?? 48) / 2 + GUIDE_FRAME_PADDING;
		const ry = (h ?? 28) / 2 + GUIDE_FRAME_PADDING;
		return { n: anchor.n, shape, dashed, cx, cy, rx, ry, left: cx - rx, top: cy - ry, right: cx + rx, bottom: cy + ry, arrow: null };
	}
	const width = w !== null ? w + 2 * GUIDE_FRAME_PADDING : 72;
	const height = h !== null ? h + 2 * GUIDE_FRAME_PADDING : 36;
	const cornerRadius = Math.min(12, Math.round(Math.min(width, height) * 0.28));
	return {
		n: anchor.n,
		shape,
		dashed,
		cx,
		cy,
		width,
		height,
		cornerRadius,
		left: cx - width / 2,
		top: cy - height / 2,
		right: cx + width / 2,
		bottom: cy + height / 2,
		arrow: null,
	};
}

/** 从框中心沿某方向（弧度）到框边的距离 */
function frameBoundaryDistance(frame: GuideFrameLayout, rad: number): number {
	const cos = Math.cos(rad);
	const sin = Math.sin(rad);
	if (frame.shape === "circle") return frame.r!;
	if (frame.shape === "ellipse") {
		return 1 / Math.sqrt((cos / frame.rx!) ** 2 + (sin / frame.ry!) ** 2);
	}
	// 圆角矩形按包围盒边计算（箭头/徽章落在边或角外侧）
	const rxB = frame.width! / 2;
	const ryB = frame.height! / 2;
	const tx = Math.abs(cos) > 1e-9 ? rxB / Math.abs(cos) : Infinity;
	const ty = Math.abs(sin) > 1e-9 ? ryB / Math.abs(sin) : Infinity;
	return Math.min(tx, ty);
}

/** 徽章默认方位：圆/椭圆取右上 45°；圆角矩形取右上角方向 */
function preferredBadgeAngleDeg(frame: GuideFrameLayout): number {
	if (frame.shape === "rect") {
		return (Math.atan2(-(frame.height! / 2), frame.width! / 2) * 180) / Math.PI;
	}
	return -45;
}

/**
 * 编号徽章布点：默认在标注框右上方外侧（与框留 GUIDE_BADGE_GAP 的间隙，用来画连接小箭头）；
 * 与其它徽章或画面边缘冲突时，沿框外圈由近到远换方位/扩圈，保证徽章之间绝不重叠、也不越出画面。
 */
function placeBadges(frames: GuideFrameLayout[], W: number, H: number): GuideBadgeLayout[] {
	const R = GUIDE_BADGE_RADIUS;
	const placed: GuideBadgeLayout[] = [];
	const inBounds = (x: number, y: number) =>
		x >= R + GUIDE_EDGE && x <= W - R - GUIDE_EDGE && y >= R + GUIDE_EDGE && y <= H - R - GUIDE_EDGE;
	const fits = (selfFrame: GuideFrameLayout, x: number, y: number): boolean => {
		if (!inBounds(x, y)) return false;
		// 不压其它步骤的标注框（自己的框由「框外沿法线外扩」的几何保证不会压）
		for (const other of frames) {
			if (other === selfFrame) continue;
			if (
				pointRectDistance(x, y, {
					x: other.left,
					y: other.top,
					width: other.right - other.left,
					height: other.bottom - other.top,
				}) < R + 4
			) {
				return false;
			}
		}
		// 不与其它编号徽章重叠
		for (const b of placed) {
			if (Math.hypot(x - b.x, y - b.y) < 2 * R + 4) return false;
		}
		return true;
	};
	const PREF_ANGLES = [-45, -90, 0, -135, 45, 180, 135, 90];
	const EXTRA_ANGLES = [22.5, 67.5, 112.5, 157.5, -157.5, -112.5, -67.5, -22.5];
	const maxExtra = Math.hypot(W, H) + 100;
	for (const frame of frames) {
		const prefDeg = preferredBadgeAngleDeg(frame);
		const angles = [prefDeg, ...PREF_ANGLES, ...EXTRA_ANGLES];
		const startGap = R + GUIDE_BADGE_GAP; // 框边到徽章中心的距离
		let chosen: { x: number; y: number } | null = null;
		outer: for (let extra = 0; extra <= maxExtra; extra += 18) {
			for (const deg of angles) {
				const rad = (deg * Math.PI) / 180;
				const d = frameBoundaryDistance(frame, rad) + startGap + extra;
				const bx = Math.round(frame.cx + Math.cos(rad) * d);
				const by = Math.round(frame.cy + Math.sin(rad) * d);
				if (fits(frame, bx, by)) {
					chosen = { x: bx, y: by };
					break outer;
				}
			}
		}
		// 极端兜底（图极小）：贴边夹进画面
		if (!chosen) {
			const rad = (prefDeg * Math.PI) / 180;
			const d = frameBoundaryDistance(frame, rad) + startGap;
			chosen = {
				x: clampNumber(Math.round(frame.cx + Math.cos(rad) * d), R + GUIDE_EDGE, Math.max(R + GUIDE_EDGE, W - R - GUIDE_EDGE)),
				y: clampNumber(Math.round(frame.cy + Math.sin(rad) * d), R + GUIDE_EDGE, Math.max(R + GUIDE_EDGE, H - R - GUIDE_EDGE)),
			};
		}
		placed.push({ n: frame.n, x: chosen.x, y: chosen.y });
	}
	return placed;
}

/** 徽章与框边之间的连接小箭头：从徽章边缘指向框边（端点落在框的轮廓上） */
function frameArrow(frame: GuideFrameLayout, badge: GuideBadgeLayout): { x1: number; y1: number; x2: number; y2: number } | null {
	const dx = badge.x - frame.cx;
	const dy = badge.y - frame.cy;
	const dist = Math.hypot(dx, dy);
	if (dist < 1) return null;
	const ux = dx / dist;
	const uy = dy / dist;
	const boundary = frameBoundaryDistance(frame, Math.atan2(dy, dx));
	const ex = frame.cx + ux * (boundary + 1.2);
	const ey = frame.cy + uy * (boundary + 1.2);
	// 起点放在徽章圆心（藏在徽章下面，徽章画在箭头之上）——视觉上一条线从数字底部连到框边箭头
	return { x1: badge.x, y1: badge.y, x2: Math.round(ex * 10) / 10, y2: Math.round(ey * 10) / 10 };
}

/**
 * 把一条说明拆成「短标题 + 说明」：在第一个冒号/分号/逗号/破折号处断开（标题过长或没有标点时整句当标题）。
 * 例：「点「新建」，选在线文档 / 表格 / 幻灯片 / 收集表等类型」→ 标题「点「新建」」+ 说明「选在线文档…」。
 */
export function splitNoteParts(note: string): { title: string; desc: string } {
	const text = note.trim();
	if (!text) return { title: "", desc: "" };
	const delimiters = ["：", ":", "；", ";", "，", ","];
	let cut = -1;
	for (const d of delimiters) {
		const idx = text.indexOf(d);
		if (idx > 0 && (cut < 0 || idx < cut)) cut = idx;
	}
	const dash = text.indexOf("——");
	if (dash > 0 && (cut < 0 || dash < cut)) cut = dash;
	if (cut > 0) {
		const rawTitle = text.slice(0, cut).trim();
		const title = rawTitle.replace(/[，,；;：:]+$/g, "").trim();
		const desc = text.slice(cut + (text.startsWith("——", cut) ? 2 : 1)).replace(/^[：:，,；;\s]+/g, "").trim();
		if (title && title.length <= 28 && desc) return { title, desc };
	}
	return { title: text, desc: "" };
}

/**
 * 计算标注图版式（纯函数）：锚点坐标 → 标注框（圆/椭圆/圆角矩形，可虚线）→ 编号徽章布点 + 连接箭头 → 右侧说明面板排版。
 */
export function layoutGuide(opts: {
	width: number;
	height: number;
	steps: GuideStep[];
}): GuideLayout {
	const W = Math.max(1, Math.round(opts.width));
	const H = Math.max(1, Math.round(opts.height));
	const steps = [...opts.steps].sort((a, b) => a.n - b.n);
	const anchors: GuideAnchorLayout[] = steps.map((s) => ({
		n: s.n,
		x: clampNumber(Number.isFinite(s.x) ? s.x : 0, 0, W),
		y: clampNumber(Number.isFinite(s.y) ? s.y : 0, 0, H),
	}));
	const frames: GuideFrameLayout[] = steps.map((s, i) => buildFrame(anchors[i]!, s));
	const badges = placeBadges(frames, W, H);
	for (let i = 0; i < frames.length; i++) {
		frames[i]!.arrow = frameArrow(frames[i]!, badges[i]!);
	}

	// 右侧说明面板宽度：约截图宽度的 32%（与参考图右侧栏比例接近），限制在 300–520px
	const panelWidth = Math.round(clampNumber(W * 0.32, 300, 520));
	const textX = W + GUIDE_PANEL_PADDING_X + GUIDE_PANEL_BADGE_COL;
	const textMaxWidth = Math.max(100, panelWidth - GUIDE_PANEL_PADDING_X * 2 - GUIDE_PANEL_BADGE_COL);

	const items: GuidePanelItemLayout[] = [];
	let cursor = GUIDE_PANEL_PADDING_TOP;
	for (const s of steps) {
		const note = typeof s.note === "string" ? s.note.trim() : "";
		if (!note) continue;
		const { title, desc } = splitNoteParts(note);
		const titleLines = title ? wrapGuideText(title, textMaxWidth, GUIDE_PANEL_TITLE_FONT_SIZE) : [];
		const descLines = desc ? wrapGuideText(desc, textMaxWidth, GUIDE_PANEL_DESC_FONT_SIZE) : [];
		if (titleLines.length === 0 && descLines.length === 0) continue;
		const top = cursor;
		const badgeCenterY = top + Math.round(GUIDE_PANEL_TITLE_LINE_HEIGHT / 2);
		const titleBaselineY = top + GUIDE_PANEL_TITLE_FONT_SIZE;
		const descTop = top + titleLines.length * GUIDE_PANEL_TITLE_LINE_HEIGHT;
		const descBaselineY = descLines.length > 0 ? descTop + GUIDE_PANEL_DESC_FONT_SIZE : null;
		items.push({ n: s.n, top, titleLines, descLines, badgeCenterY, titleBaselineY, descBaselineY });
		cursor +=
			titleLines.length * GUIDE_PANEL_TITLE_LINE_HEIGHT +
			descLines.length * GUIDE_PANEL_DESC_LINE_HEIGHT +
			GUIDE_PANEL_ITEM_GAP;
	}
	const contentHeight = items.length > 0 ? cursor - GUIDE_PANEL_ITEM_GAP + GUIDE_PANEL_PADDING_BOTTOM : 0;
	const totalHeight = Math.max(H, contentHeight);
	const totalWidth = W + panelWidth;
	return {
		width: W,
		height: H,
		totalWidth,
		totalHeight,
		anchors,
		frames,
		badges,
		panel: { x: W, width: panelWidth, height: totalHeight, textX, textMaxWidth, items },
	};
}

function badgeFontSize(n: number): number {
	return String(n).length <= 2 ? 18 : 12;
}

/**
 * 渲染指导标注图：左侧截图 + 标注框（圆/椭圆/圆角矩形，可虚线）+ 编号徽章 + 连接小箭头；
 * 右侧白底说明面板（红字标题 + 黑字说明）。输出 SVG（内嵌截图 base64），wapi 聊天里用 ![](路径) 直接渲染。
 */
export function renderGuideSvg(opts: {
	imageBase64: string;
	mimeType: string;
	steps: GuideStep[];
}): string {
	const size = pngSize(opts.imageBase64) ?? FALLBACK_SIZE;
	const layout = layoutGuide({ width: size.width, height: size.height, steps: opts.steps });
	const { width: W, height: H, totalWidth, totalHeight, frames, badges, panel } = layout;
	const parts: string[] = [];
	parts.push(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${totalHeight}" viewBox="0 0 ${totalWidth} ${totalHeight}">`,
	);
	parts.push(
		`<defs><marker id="waBadgeArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#ef4444"/></marker></defs>`,
	);
	// 白底（右侧面板/条目多时下方留白都用它）
	parts.push(`<rect x="0" y="0" width="${totalWidth}" height="${totalHeight}" fill="#ffffff"/>`);
	// 左侧原截图
	parts.push(
		`<image href="data:${opts.mimeType};base64,${opts.imageBase64}" width="${W}" height="${H}" preserveAspectRatio="none"/>`,
	);
	// 右侧说明面板背景 + 分隔线
	parts.push(`<rect class="wa-panel-bg" x="${panel.x}" y="0" width="${panel.width}" height="${panel.height}" fill="#ffffff"/>`);
	parts.push(`<line class="wa-panel-divider" x1="${panel.x}" y1="0" x2="${panel.x}" y2="${totalHeight}" stroke="#e5e7eb" stroke-width="1"/>`);

	// 截图上：标注框（圆 / 椭圆 / 圆角矩形，可虚线）
	const frameStyle = `fill="rgba(255,255,255,0.12)" stroke="#ef4444" stroke-width="${GUIDE_FRAME_STROKE}"`;
	for (const f of frames) {
		const dash = f.dashed ? ` stroke-dasharray="${GUIDE_FRAME_DASH}"` : "";
		const common = `class="wa-frame" data-step="${f.n}" data-shape="${f.shape}"${dash}`;
		if (f.shape === "circle") {
			parts.push(`<circle ${common} cx="${f.cx}" cy="${f.cy}" r="${f.r}" ${frameStyle}/>`);
		} else if (f.shape === "ellipse") {
			parts.push(`<ellipse ${common} cx="${f.cx}" cy="${f.cy}" rx="${f.rx}" ry="${f.ry}" ${frameStyle}/>`);
		} else {
			parts.push(
				`<rect ${common} x="${num(f.cx - f.width! / 2)}" y="${num(f.cy - f.height! / 2)}" width="${f.width}" height="${f.height}" rx="${f.cornerRadius}" ${frameStyle}/>`,
			);
		}
	}
	// 编号徽章 → 框边的连接小箭头
	for (const f of frames) {
		if (!f.arrow) continue;
		parts.push(
			`<line class="wa-arrow" data-step="${f.n}" x1="${f.arrow.x1}" y1="${f.arrow.y1}" x2="${f.arrow.x2}" y2="${f.arrow.y2}" stroke="#ef4444" stroke-width="2.5" stroke-linecap="round" marker-end="url(#waBadgeArrow)"/>`,
		);
	}
	// 截图上：红底白字编号徽章
	for (const b of badges) {
		const fs = badgeFontSize(b.n);
		parts.push(
			`<g class="wa-badge"><circle cx="${b.x}" cy="${b.y}" r="${GUIDE_BADGE_RADIUS}" fill="#ef4444" stroke="#ffffff" stroke-width="2"/><text x="${b.x}" y="${num(b.y + fs * 0.35)}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="${fs}" font-weight="700" fill="#ffffff">${escapeXml(String(b.n))}</text></g>`,
		);
	}

	// 右侧说明面板：每步一条（编号徽章 + 红字粗体标题 + 黑字说明）
	const badgeCx = panel.x + GUIDE_PANEL_PADDING_X + GUIDE_PANEL_BADGE_RADIUS;
	for (const it of panel.items) {
		const nfs = String(it.n).length <= 2 ? 17 : 11;
		parts.push(`<g class="wa-panel-item" data-step="${it.n}">`);
		parts.push(
			`<circle class="wa-panel-badge" cx="${badgeCx}" cy="${num(it.badgeCenterY)}" r="${GUIDE_PANEL_BADGE_RADIUS}" fill="#ef4444"/><text x="${badgeCx}" y="${num(it.badgeCenterY + nfs * 0.35)}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="${nfs}" font-weight="700" fill="#ffffff">${escapeXml(String(it.n))}</text>`,
		);
		for (let i = 0; i < it.titleLines.length; i++) {
			const line = it.titleLines[i]!;
			if (!line) continue;
			parts.push(
				`<text class="wa-panel-title" x="${panel.textX}" y="${num(it.titleBaselineY + i * GUIDE_PANEL_TITLE_LINE_HEIGHT)}" font-family="system-ui, sans-serif" font-size="${GUIDE_PANEL_TITLE_FONT_SIZE}" font-weight="700" fill="#ef4444">${escapeXml(line)}</text>`,
			);
		}
		if (it.descBaselineY !== null) {
			for (let i = 0; i < it.descLines.length; i++) {
				const line = it.descLines[i]!;
				if (!line) continue;
				parts.push(
					`<text class="wa-panel-desc" x="${panel.textX}" y="${num(it.descBaselineY + i * GUIDE_PANEL_DESC_LINE_HEIGHT)}" font-family="system-ui, sans-serif" font-size="${GUIDE_PANEL_DESC_FONT_SIZE}" font-weight="400" fill="#1f2937">${escapeXml(line)}</text>`,
				);
			}
		}
		parts.push(`</g>`);
	}
	parts.push("</svg>");
	return parts.join("\n");
}

/** 标注图目录：会话工作目录下 wapi 自己的隐藏目录 .wa-pi/wa-cua-guide/（wapi 只代理项目目录内的文件） */
export function guideDir(cwd: string): string {
	return join(cwd, ".wa-pi", "wa-cua-guide");
}

/** 写出标注图（SVG），返回正斜杠绝对路径（可直接放进 markdown） */
export function writeGuideFile(cwd: string, svg: string): string {
	const dir = guideDir(cwd);
	mkdirSync(dir, { recursive: true });
	const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
	const file = join(dir, `guide-${ts}-${Math.random().toString(36).slice(2, 6)}.svg`);
	writeFileSync(file, svg, "utf8");
	return file.replace(/\\/g, "/");
}

// ── 驱动自动安装（OSS 镜像 + 内置官方脚本） ──────────────
//
// 国内用户装不到 Cua Driver（cua.ai / GitHub 不可达）。缺驱动时从自家 OSS 拉 latest.json 钉死版本的资产，
// 已装但版本旧于 latest.json 时同样自动升级；用随扩展部署的官方安装脚本（镜像变量指向 OSS）后台安装。
// 进度文件兼作互斥锁与节流计数。

/** OSS 镜像根地址（末尾带斜杠），资产按 <base>/<tag>/<asset> 布局 */
export const CUA_DRIVER_MIRROR_URL = "https://oss.wapiagent.top/cua-driver/";
export const CUA_DRIVER_INSTALL_TIMEOUT_MS = 10 * 60_000;
/** 连续自动安装失败这么多次后就不再自动触发，只响应 /wa-cua install */
export const CUA_DRIVER_MAX_AUTO_FAILURES = 3;
export const CUA_DRIVER_SCRIPT_FILES = [
	"install.ps1",
	"_install-common.psm1",
	"install.sh",
	"_install-rust.sh",
	"_install-common.sh",
] as const;
/** 测试注入：覆盖镜像地址与脚本目录 */
export const DRIVER_MIRROR_ENV = "WA_CUA_DRIVER_MIRROR_URL";
export const DRIVER_SCRIPTS_DIR_ENV = "WA_CUA_DRIVER_SCRIPTS_DIR";
/** 测试注入（E2E）：置 1 时驱动查找恒为「未安装」，让后台安装流程在装了真驱动的机器上也能被走到 */
export const DRIVER_FORCE_MISSING_ENV = "WA_CUA_DRIVER_FORCE_MISSING";
export const INSTALL_PROGRESS_FILE = "cua-driver-install.json";

export interface DriverManifest {
	version: string;
	tag: string;
	assets: { win32: string; darwin: string };
}

export type InstallState = "installing" | "done" | "failed";

export interface InstallProgress {
	state: InstallState;
	startedAt: string;
	updatedAt: string;
	version?: string;
	message?: string;
	/** 本次是升级已有驱动（而非首装） */
	upgrading?: boolean;
	/** 升级前的驱动版本 */
	upgradedFrom?: string;
	/** 连续自动安装失败次数（done 归零） */
	failures: number;
}

export interface InstallCommand {
	file: string;
	args: string[];
	env: Record<string, string>;
}

/** 解析 OSS 的 latest.json；版本必须 x.y.z，两个资产名都必须含 -<版本>-，否则 null（不猜版本）。 */
export function parseManifest(json: unknown): DriverManifest | null {
	if (!json || typeof json !== "object") return null;
	const o = json as Record<string, unknown>;
	const { version, tag, assets } = o;
	if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return null;
	if (typeof tag !== "string" || !tag) return null;
	if (!assets || typeof assets !== "object") return null;
	const a = assets as Record<string, unknown>;
	if (typeof a.win32 !== "string" || typeof a.darwin !== "string") return null;
	const marker = `-${version}-`;
	if (!a.win32.includes(marker) || !a.darwin.includes(marker)) return null;
	return { version, tag, assets: { win32: a.win32, darwin: a.darwin } };
}

/** 从 `cua-driver --version` 输出解析 x.y.z 版本号。 */
export function parseDriverVersion(output: string): string | null {
	const m = /(\d+\.\d+\.\d+)/.exec(output);
	return m ? m[1]! : null;
}

/** 比较两个 x.y.z 版本：a 旧于 b 返回负数，相同返回 0，新于返回正数。 */
export function compareDriverVersions(a: string, b: string): number {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		const d = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (d !== 0) return d;
	}
	return 0;
}

/** 运行 `cua-driver --version` 读取已安装版本；启动失败或输出无法解析 → null。 */
export function readInstalledDriverVersion(driver: string): string | null {
	try {
		const r = spawnSync(driver, ["--version"], {
			encoding: "utf8",
			timeout: 5000,
			windowsHide: true,
		});
		if (r.error) return null;
		return parseDriverVersion(`${r.stdout ?? ""}${r.stderr ? `\n${r.stderr}` : ""}`);
	} catch {
		return null;
	}
}

/**
 * 官方安装脚本的调用方式：
 * - Windows 以文件方式运行才能吃 param() 块；-NoAutoStart 避免官方默认的 UAC 自提权；
 * - macOS --no-connect --no-test：不改写机器上其它 agent 的配置、不访问 GitHub。
 */
export function buildInstallCommand(
	platform: "win32" | "darwin",
	scriptsDir: string,
	m: DriverManifest,
	mirrorUrl: string,
): InstallCommand {
	if (platform === "win32") {
		return {
			file: "powershell",
			args: [
				"-NoProfile",
				"-ExecutionPolicy",
				"Bypass",
				"-File",
				join(scriptsDir, "install.ps1"),
				"-Release",
				m.version,
				"-NoTest",
				"-NoConnect",
				"-NoAutoStart",
			],
			env: { CUA_DRIVER_RS_DOWNLOAD_BASE_URL: mirrorUrl },
		};
	}
	return {
		file: "bash",
		args: [join(scriptsDir, "install.sh"), "--no-connect", "--no-test"],
		env: {
			CUA_DRIVER_RS_DOWNLOAD_BASE_URL: mirrorUrl,
			CUA_DRIVER_RS_VERSION: m.version,
		},
	};
}

/** 自动安装的五道门：平台 → 等级 → 显式驱动 → 进行中且未超时 → 连续失败次数。 */
export function shouldAutoInstall(o: {
	platform: NodeJS.Platform;
	level: Level;
	explicitDriverEnv: string | undefined;
	progress: InstallProgress | null;
	now: number;
}): { ok: true } | { ok: false; reason: string } {
	if (o.platform !== "win32" && o.platform !== "darwin") {
		return { ok: false, reason: "unsupported-platform" };
	}
	if (o.level === "off") return { ok: false, reason: "level-off" };
	if (o.explicitDriverEnv) return { ok: false, reason: "explicit-driver" };
	const p = o.progress;
	if (
		p?.state === "installing" &&
		o.now - (Date.parse(p.updatedAt) || 0) < CUA_DRIVER_INSTALL_TIMEOUT_MS
	) {
		return { ok: false, reason: "already-running" };
	}
	if (p && p.failures >= CUA_DRIVER_MAX_AUTO_FAILURES) {
		return { ok: false, reason: "too-many-failures" };
	}
	return { ok: true };
}

/** 校验过的版本号才允许拼 URL（防注入）在插件端是 parseManifest；这里校验镜像地址：https，或 loopback 的 http（仅测试假镜像） */
export function isAllowedMirrorUrl(url: string): boolean {
	return url.startsWith("https://") || /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//.test(url);
}

export function installProgressPath(rootDir: string): string {
	return join(rootDir, INSTALL_PROGRESS_FILE);
}

/** 跨进程互斥锁（O_EXCL 独占创建）；带 mtime，复用安装超时判 stale */
export function installLockPath(rootDir: string): string {
	return `${installProgressPath(rootDir)}.lock`;
}

/** 拿到锁返回 true；被其它进程持有（且未过期）返回 false。过期的残留锁会被清掉重试一次。 */
export function acquireInstallLock(rootDir: string, now: number): boolean {
	const path = installLockPath(rootDir);
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const fd = openSync(path, "wx");
			writeFileSync(fd, new Date(now).toISOString());
			closeSync(fd);
			return true;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
			try {
				// 以持锁者写入的时间戳判 stale（内容优先，兜底 mtime）
				const written = Date.parse(readFileSync(path, "utf8").trim());
				const age = now - (Number.isFinite(written) ? written : statSync(path).mtimeMs);
				if (age < CUA_DRIVER_INSTALL_TIMEOUT_MS) return false;
				rmSync(path, { force: true });
			} catch {
				return false;
			}
		}
	}
	return false;
}

export function releaseInstallLock(rootDir: string): void {
	try {
		rmSync(installLockPath(rootDir), { force: true });
	} catch {
		/* 忽略 */
	}
}

export function readInstallProgress(rootDir: string): InstallProgress | null {
	try {
		const parsed = JSON.parse(readFileSync(installProgressPath(rootDir), "utf8")) as InstallProgress;
		if (
			parsed &&
			typeof parsed === "object" &&
			["installing", "done", "failed"].includes(parsed.state) &&
			typeof parsed.failures === "number"
		) {
			return parsed;
		}
		return null;
	} catch {
		return null;
	}
}

export function writeInstallProgress(rootDir: string, p: InstallProgress): void {
	mkdirSync(rootDir, { recursive: true });
	const target = installProgressPath(rootDir);
	const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	writeFileSync(tmp, JSON.stringify(p), "utf8");
	renameSync(tmp, target);
}

/** 校验 5 份官方脚本齐全（随扩展部署在 ./cua-driver/），返回脚本目录。 */
export function extractInstallScripts(scriptsDir: string): string {
	for (const f of CUA_DRIVER_SCRIPT_FILES) {
		if (!existsSync(join(scriptsDir, f))) throw new Error(`安装脚本缺失: ${join(scriptsDir, f)}`);
	}
	return scriptsDir;
}

export interface InstallDeps {
	rootDir: string;
	platform: NodeJS.Platform;
	env: Env;
	mirrorUrl: string;
	fetchFn: (url: string, init?: RequestInit) => Promise<Response>;
	spawnFn: (cmd: InstallCommand, opts: { logPath: string }) => { exited: Promise<number>; kill(): void };
	/** 缺省：env 覆盖 → 扩展目录旁的 ./cua-driver/ */
	scriptsDir?: string;
	/** 缺省 Date.now */
	now?: () => number;
	/** 缺省 CUA_DRIVER_INSTALL_TIMEOUT_MS */
	timeoutMs?: number;
	/** 装完后复核驱动是否可见；缺省 locateDriver(env, platform) */
	locateDriver?: () => string | null;
	/** 日志目录；缺省 <rootDir>/logs */
	logDir?: string;
	/** macOS 权限是否已授（辅助功能 + 屏幕录制）；缺省调驱动的 permissions status */
	permissionsStatusFn?: (driver: string) => boolean;
	/** 读取已安装驱动版本；缺省跑 `driver --version` */
	driverVersionFn?: (driver: string) => string | null;
}

/** 扩展目录旁的脚本目录（部署在 pi-extensions/cua/，脚本在 pi-extensions/cua/cua-driver/）。 */
export function defaultScriptsDir(): string {
	return fileURLToPath(new URL("./cua-driver/", import.meta.url));
}

/** 读取 OSS latest.json；失败/非法 → null。 */
async function fetchLatestManifest(deps: InstallDeps): Promise<DriverManifest | null> {
	try {
		const res = await deps.fetchFn(`${deps.mirrorUrl}latest.json`, {
			signal: AbortSignal.timeout(10_000),
		});
		return parseManifest(await res.json());
	} catch {
		return null;
	}
}

/** 安装/升级选项：upgrading 表示已有旧驱动，本次是升级到 manifest 版本。 */
export interface InstallOptions {
	upgrading?: boolean;
	fromVersion?: string;
	manifest?: DriverManifest;
}

/**
 * 执行一次安装：进度 installing → 读 latest.json → 校验脚本 → 跑官方脚本 → 复核驱动 → done/failed。
 * 任何失败都落到进度文件（failures+1），绝不抛错。
 */
export async function installCuaDriverNow(
	deps: InstallDeps,
	opts: InstallOptions = {},
): Promise<InstallProgress> {
	const nowMs = deps.now ?? Date.now;
	const iso = () => new Date(nowMs()).toISOString();
	const prev = readInstallProgress(deps.rootDir);
	const startedAt = iso();
	let version: string | undefined;
	const upgradeMeta = opts.upgrading
		? { upgrading: true, ...(opts.fromVersion ? { upgradedFrom: opts.fromVersion } : {}) }
		: {};
	const write = (p: InstallProgress): InstallProgress => {
		writeInstallProgress(deps.rootDir, p);
		return p;
	};
	const fail = (message: string): InstallProgress =>
		write({
			state: "failed",
			startedAt,
			updatedAt: iso(),
			version,
			message,
			failures: (prev?.failures ?? 0) + 1,
			...upgradeMeta,
		});

	if (!isAllowedMirrorUrl(deps.mirrorUrl)) {
		return fail("镜像地址必须为 https://（或本机 loopback 的 http）");
	}
	// 跨进程互斥：另一个 pi 进程（子代理等）正在装就不重复装，也不计失败
	if (!acquireInstallLock(deps.rootDir, nowMs())) {
		return (
			readInstallProgress(deps.rootDir) ?? {
				state: "installing",
				startedAt,
				updatedAt: startedAt,
				failures: prev?.failures ?? 0,
				...upgradeMeta,
			}
		);
	}
	try {
	return await runInstall(deps, opts, { prev, startedAt, iso, write, fail, version: (v: string) => { version = v; }, getVersion: () => version });
	} finally {
		releaseInstallLock(deps.rootDir);
	}
}

/** 安装主体（已持锁）：读 latest.json → 校验脚本 → 跑官方脚本 → 复核驱动 → done/failed。 */
async function runInstall(
	deps: InstallDeps,
	opts: InstallOptions,
	h: {
		prev: InstallProgress | null;
		startedAt: string;
		iso: () => string;
		write: (p: InstallProgress) => InstallProgress;
		fail: (message: string) => InstallProgress;
		version: (v: string) => void;
		getVersion: () => string | undefined;
	},
): Promise<InstallProgress> {
	const { prev, startedAt, iso, write, fail } = h;
	const version = h.getVersion;
	const setVersion = h.version;
	const upgradeMeta = opts.upgrading
		? { upgrading: true, ...(opts.fromVersion ? { upgradedFrom: opts.fromVersion } : {}) }
		: {};
	write({
		state: "installing",
		startedAt,
		updatedAt: startedAt,
		failures: prev?.failures ?? 0,
		...upgradeMeta,
	});

	const manifest = opts.manifest ?? (await fetchLatestManifest(deps));
	if (!manifest) return fail("读取 latest.json 失败或内容非法");
	setVersion(manifest.version);

	let scriptsDir: string;
	try {
		scriptsDir = extractInstallScripts(
			deps.scriptsDir ?? deps.env[DRIVER_SCRIPTS_DIR_ENV] ?? defaultScriptsDir(),
		);
	} catch (err) {
		return fail(err instanceof Error ? err.message : String(err));
	}

	const cmd = buildInstallCommand(
		deps.platform === "darwin" ? "darwin" : "win32",
		scriptsDir,
		manifest,
		deps.mirrorUrl,
	);
	const logPath = join(deps.logDir ?? join(deps.rootDir, "logs"), "cua-driver-install.log");
	let exit: number | "timeout";
	try {
		const proc = deps.spawnFn(cmd, { logPath });
		const timeoutMs = deps.timeoutMs ?? CUA_DRIVER_INSTALL_TIMEOUT_MS;
		exit = await Promise.race([
			proc.exited,
			new Promise<"timeout">((r) => {
				const t = setTimeout(() => {
					try {
						proc.kill();
					} catch {
						/* 忽略 */
					}
					r("timeout");
				}, timeoutMs);
				t.unref?.();
			}),
		]);
	} catch (err) {
		return fail(`启动安装脚本失败: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (exit === "timeout") return fail("安装超时（已终止）");
	if (exit !== 0) return fail(`安装脚本退出码 ${exit}`);
	const found = deps.locateDriver
		? deps.locateDriver()
		: locateDriver(deps.env, deps.platform);
	if (!found) return fail("安装脚本成功退出但未找到驱动");
	if (opts.upgrading) {
		// 升级后驱动文件仍在旧路径：复核版本，避免脚本「成功」但没换掉旧驱动
		const nowVersion = (deps.driverVersionFn ?? readInstalledDriverVersion)(found);
		if (!nowVersion || compareDriverVersions(nowVersion, manifest.version) < 0) {
			return fail(
				`升级后驱动版本仍为 ${nowVersion ?? "未知"}（目标 ${manifest.version}）`,
			);
		}
	}
	if (deps.platform === "darwin") {
		// macOS 装完要用户在系统设置里授权辅助功能/屏幕录制：后台拉起官方引导窗，不等它
		try {
			const p = deps.spawnFn(
				{ file: found, args: ["permissions", "grant"], env: {} },
				{ logPath },
			);
			p.exited.catch(() => {});
		} catch {
			/* 引导弹窗失败不影响安装结果 */
		}
	}
	return write({
		state: "done",
		startedAt,
		updatedAt: iso(),
		version: version(),
		failures: 0,
		...upgradeMeta,
	});
}

/** 默认进程启动：输出追加写日志文件，Windows 隐藏控制台窗口。 */
export function defaultSpawnFn(
	cmd: InstallCommand,
	opts: { logPath: string },
): { exited: Promise<number>; kill(): void } {
	mkdirSync(join(opts.logPath, ".."), { recursive: true });
	const fd = openSync(opts.logPath, "a");
	const proc = spawn(cmd.file, cmd.args, {
		env: { ...process.env, ...cmd.env },
		stdio: ["ignore", fd, fd],
		windowsHide: true,
	});
	const exited = new Promise<number>((resolve) => {
		proc.on("error", () => resolve(1));
		proc.on("exit", (code) => {
			try {
				closeSync(fd);
			} catch {
				/* 忽略 */
			}
			resolve(code ?? 1);
		});
	});
	return { exited, kill: () => proc.kill() };
}

const permissionsCache = new Map<string, { at: number; ok: boolean }>();
const PERMISSIONS_CACHE_MS = 60_000;

/**
 * macOS：问驱动权限是否已授（`cua-driver permissions status --json`）。
 * 非 darwin 恒为 true；查询失败或输出不认识时不拦（返回 true），避免误报「需授权」。
 */
export function defaultPermissionsStatus(driver: string): boolean {
	if (process.platform !== "darwin") return true;
	const cached = permissionsCache.get(driver);
	if (cached && Date.now() - cached.at < PERMISSIONS_CACHE_MS) return cached.ok;
	let ok = true;
	try {
		const r = spawnSync(driver, ["permissions", "status", "--json"], {
			encoding: "utf8",
			timeout: 15_000,
			windowsHide: true,
		});
		const parsed = JSON.parse(r.stdout || "{}") as Record<string, unknown>;
		const pick = (v: unknown): boolean =>
			typeof v === "boolean" ? v : typeof v === "object" && v !== null ? Boolean((v as { granted?: boolean }).granted) : true;
		if ("accessibility" in parsed || "screenRecording" in parsed) {
			ok = pick(parsed.accessibility) && pick(parsed.screenRecording);
		}
	} catch {
		ok = true;
	}
	permissionsCache.set(driver, { at: Date.now(), ok });
	return ok;
}

/** installing 状态是否已过期（超过安装超时仍未更新）→ 视为死锁，允许重新触发 */
export function installStale(progress: InstallProgress, now: number): boolean {
	return now - (Date.parse(progress.updatedAt) || 0) >= CUA_DRIVER_INSTALL_TIMEOUT_MS;
}

/**
 * 安装门（同步）：force（/wa-cua install）绕过「等级 off」与「连续失败」两道门，其余门不绕。
 * 驱动已在不再阻止：是否要装/升级由调用方按已装版本与 latest.json 决定（手动 force 即重装）。
 */
export function cuaDriverGate(
	deps: InstallDeps,
	force = false,
): { ok: true } | { ok: false; reason: string } {
	const gate = shouldAutoInstall({
		platform: deps.platform,
		level: readLevel(deps.rootDir),
		explicitDriverEnv: deps.env[DRIVER_ENV],
		progress: readInstallProgress(deps.rootDir),
		now: (deps.now ?? Date.now)(),
	});
	if (!gate.ok) {
		const bypassable = gate.reason === "level-off" || gate.reason === "too-many-failures";
		if (!(force && bypassable)) return gate;
	}
	return { ok: true };
}

/**
 * 启动检查：缺驱动则安装；已装驱动但旧于 OSS latest.json 则自动升级（后台，不等待）。
 * 版本读不出（自定义/损坏）或查不到 latest.json 时保持现状，不擅自替换也不计失败。
 */
export async function ensureCuaDriver(deps: InstallDeps): Promise<InstallProgress | null> {
	if (!cuaDriverGate(deps).ok) return null;
	const locateNow = deps.locateDriver ?? (() => locateDriver(deps.env, deps.platform));
	const driver = locateNow();
	if (!driver) return installCuaDriverNow(deps);
	const installed = (deps.driverVersionFn ?? readInstalledDriverVersion)(driver);
	if (!installed) return null;
	const manifest = await fetchLatestManifest(deps);
	if (!manifest) return null;
	if (compareDriverVersions(installed, manifest.version) >= 0) return null;
	return installCuaDriverNow(deps, {
		upgrading: true,
		fromVersion: installed,
		manifest,
	});
}

// ── 扩展接线 ────────────────────────────────────────────

interface CuaCommandText {
	description: string;
	usage: string;
	switchNotice: Readonly<Record<Level, string>>;
	installing: string;
	notTriggered: (why: string) => string;
	installStarted: string;
	currentLevel: (label: string) => string;
	driverLabel: (driver: string, needsPermission: boolean) => string;
	driverInstalling: string;
	driverInstallFailed: (reason: string) => string;
	driverInstallDoneNotFound: (version: string) => string;
	driverMissing: (manual: string) => string;
	permissionHint: string;
	conflictHint: string;
	registerFailedHint: (err: string) => string;
	switchHint: string;
	unknownReason: string;
	unknownVersion: string;
	unknownError: string;
	gateReasons: Readonly<Record<string, string>>;
}

/** 自动化控制命令与通知文案（按界面语言）。 */
const CUA_COMMAND_TEXT: Readonly<Record<CuaLang, CuaCommandText>> = {
	zh: {
		description:
			"控制智能体操作本机桌面应用的等级：on/guide 只读+光标指位 / auto 自动操作 / off 关闭",
		usage:
			"用法：/wa-cua [on|guide|auto|off|install]（on 等同 guide，指导：只截图标注不点击；auto 自动操作，off 关闭，install 安装/重装驱动）",
		switchNotice: {
			auto: "自动化控制已切换为「自动」：智能体可自行点击、输入、操作桌面应用。",
			guide: "自动化控制已切换为「指导」：只读窗口 + 光标指位，不会点击或输入。",
			off: "自动化控制已关闭：不加载驱动，智能体当没有桌面操作能力。",
		},
		installing: "自动化控制：驱动正在安装中，请稍候（状态条会显示进度）。",
		notTriggered: (why) => `自动化控制：未触发驱动安装（${why}）`,
		installStarted:
			"自动化控制：已开始安装 Cua Driver（从 oss.wapiagent.top 拉取，约几十 MB），装完状态条会自动变绿。",
		currentLevel: (label) => `自动化控制：当前等级「${label}」`,
		driverLabel: (driver, needsPermission) =>
			`驱动：${driver}${needsPermission ? "（未授权）" : ""}`,
		driverInstalling: "驱动：安装中…",
		driverInstallFailed: (reason) =>
			`驱动：安装失败（${reason}），可 /wa-cua install 重试`,
		driverInstallDoneNotFound: (version) =>
			`驱动：安装完成但未找到（版本 ${version}），可 /wa-cua install 重试`,
		driverMissing: (manual) =>
			`驱动：未安装（启动时会自动安装，或 /wa-cua install；手动：${manual}）`,
		permissionHint:
			"驱动已安装，但 macOS 还没给它授权：请在「系统设置 → 隐私与安全性」里为 CuaDriver 开启「辅助功能」与「屏幕录制」（引导窗会自动弹出；或 /wa-cua install 重新拉起）。",
		conflictHint:
			"驱动已被其他扩展注册（cua-driver），请卸载 ta-computer-use 或移除 mcp.json 里的同名条目",
		registerFailedHint: (err) => `驱动注册/注销失败，下一轮对话会重试：${err}`,
		switchHint: "切换：/wa-cua [on|guide|auto|off|install]",
		unknownReason: "未知原因",
		unknownVersion: "未知版本",
		unknownError: "未知错误",
		gateReasons: {
			"explicit-driver": "已设置 WA_CUA_DRIVER，驱动由你自行管理",
			"unsupported-platform": "当前平台不支持自动安装",
			"already-running": "驱动正在安装中",
			"level-off": "自动化控制已关闭",
			"too-many-failures": "连续安装失败次数过多",
		},
	},
	en: {
		description:
			"Control how far the agent may use desktop apps on this computer: on/guide read-only + pointer guidance / auto full control / off",
		usage:
			"Usage: /wa-cua [on|guide|auto|off|install] (on = guide: annotates steps on a screenshot without clicking; auto: operates on its own; off: disabled; install: install/reinstall the driver)",
		switchNotice: {
			auto: 'Automation control switched to "Auto": the agent can click, type, and operate desktop apps on its own.',
			guide:
				'Automation control switched to "Guide": read-only windows + on-screen guidance; it will not click or type.',
			off: "Automation control is off: the driver is not loaded and the agent has no desktop control.",
		},
		installing:
			"Automation control: the driver is installing, please wait (progress is shown in the status bar).",
		notTriggered: (why) =>
			`Automation control: driver installation was not started (${why})`,
		installStarted:
			"Automation control: started installing Cua Driver (fetched from oss.wapiagent.top, tens of MB); the status bar turns green when it finishes.",
		currentLevel: (label) => `Automation control: current level "${label}"`,
		driverLabel: (driver, needsPermission) =>
			`Driver: ${driver}${needsPermission ? " (not authorized)" : ""}`,
		driverInstalling: "Driver: installing…",
		driverInstallFailed: (reason) =>
			`Driver: installation failed (${reason}); run /wa-cua install to retry`,
		driverInstallDoneNotFound: (version) =>
			`Driver: installed but not found (version ${version}); run /wa-cua install to retry`,
		driverMissing: (manual) =>
			`Driver: not installed (auto-installs on startup, or run /wa-cua install; manual: ${manual})`,
		permissionHint:
			'The driver is installed but macOS has not granted it permission yet: enable "Accessibility" and "Screen Recording" for CuaDriver in System Settings → Privacy & Security (a prompt appears automatically, or run /wa-cua install to trigger it again).',
		conflictHint:
			"The driver is already registered by another extension (cua-driver). Uninstall ta-computer-use or remove the conflicting entry from mcp.json.",
		registerFailedHint: (err) =>
			`Driver registration/unregistration failed; will retry on the next turn: ${err}`,
		switchHint: "Switch: /wa-cua [on|guide|auto|off|install]",
		unknownReason: "unknown reason",
		unknownVersion: "unknown",
		unknownError: "unknown error",
		gateReasons: {
			"explicit-driver": "WA_CUA_DRIVER is set; the driver is managed manually",
			"unsupported-platform":
				"Automatic installation is not supported on this platform",
			"already-running": "The driver is already installing",
			"level-off": "Automation control is off",
			"too-many-failures": "Too many consecutive installation failures",
		},
	},
};

/** 各平台的驱动安装命令（只用于提示，不自动安装） */
function installCommand(platform: NodeJS.Platform): string {
	return platform === "win32"
		? "irm https://cua.ai/driver/install.ps1 | iex"
		: "curl -fsSL https://cua.ai/driver/install.sh | sh";
}

/** 测试注入点：根目录 / 环境 / 平台，以及安装流程的可替换依赖 */
export interface CuaExtensionOverrides {
	rootDir?: string;
	env?: Env;
	platform?: NodeJS.Platform;
	/** 测试注入：最小化窗口的后台恢复/复原（缺省走 Windows PowerShell ShowWindow） */
	windowControl?: WindowControl;
	mirrorUrl?: string;
	fetchFn?: InstallDeps["fetchFn"];
	spawnFn?: InstallDeps["spawnFn"];
	scriptsDir?: string;
	now?: () => number;
	timeoutMs?: number;
	locateDriverFn?: () => string | null;
	permissionsStatusFn?: (driver: string) => boolean;
	driverVersionFn?: InstallDeps["driverVersionFn"];
}

interface ApplyHelpers {
	/** 定位驱动（测试可替换） */
	locate: () => string | null;
	/** macOS 权限是否已授（测试可替换） */
	permissionsStatus: (driver: string) => boolean;
}

interface ApplyDeps {
	pi: ExtensionAPI;
	rootDir: string;
	env: Env;
	platform: NodeJS.Platform;
	/** 本进程已注册服务时的等级；null = 未注册 */
	registeredLevel: { value: Level | null };
	/** 缺省 Date.now（测试可替换） */
	now?: () => number;
}

interface ApplyOutcome {
	level: Level;
	driver: string | null;
	conflict: boolean;
	/** 注册/注销抛错：本轮驱动不可用，提示词未注入，下一轮会重试 */
	registerFailed: boolean;
	error?: string;
	/** 驱动缺失时的安装进度（有则用于状态条与无参说明） */
	progress: InstallProgress | null;
	/** macOS 驱动在但系统授权未给（辅助功能/屏幕录制） */
	needsPermission: boolean;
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
	helpers?: ApplyHelpers,
): ApplyOutcome {
	const { pi, rootDir, env, platform, registeredLevel } = deps;
	const level = readLevel(rootDir);
	let driver: string | null = null;
	let conflict = false;
	let registerFailed = false;
	let needsPermission = false;
	let progress: InstallProgress | null = null;
	let error: string | undefined;
	let view: StatusView = { kind: "level", level };
	try {
		// off 档也定位一次驱动（只是几次 stat），供 /wa-cua 无参输出如实报告；不注册
		driver = helpers ? helpers.locate() : locateDriver(env, platform);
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
			if (!driver) {
				// 缺驱动：按安装进度区分「安装中 / 安装失败 / 未安装」
				progress = readInstallProgress(rootDir);
				if (progress?.state === "installing" && !installStale(progress, deps.now?.() ?? Date.now())) {
					view = { kind: "installing" };
				} else if (progress?.state === "failed") {
					view = { kind: "installFailed" };
				} else {
					view = { kind: "driverMissing" };
				}
			}
			else if (conflict) view = { kind: "conflict" };
			else {
				progress = readInstallProgress(rootDir);
				const updating =
					progress?.state === "installing" &&
					Boolean(progress.upgrading) &&
					!installStale(progress, deps.now?.() ?? Date.now());
				if (helpers && !helpers.permissionsStatus(driver)) {
					// macOS 未授辅助功能/屏幕录制：驱动在但用不了——不注入提示词；已注册的 MCP 注销，等用户授权
					view = { kind: "needsPermission" };
					needsPermission = true;
					if (registeredLevel.value !== null) {
						pi.unregisterMcpServer(MCP_SERVER_NAME);
						registeredLevel.value = null;
					}
				} else if (registeredLevel.value !== level) {
					// 同名重复注册会替换先前的；只在等级变化时重注册，避免每轮重启 MCP 进程
					pi.registerMcpServer(MCP_SERVER_NAME, {
						command: driver,
						args: mcpServerArgs(probeLegacyMcpFlag(driver)),
						description: SERVER_DESCRIPTION,
						...exposureFor(level),
					});
					registeredLevel.value = level;
				}
				// 已有旧驱动在后台升级：旧驱动仍可用（照常注册），状态条只提示升级中
				if (!needsPermission && updating) view = { kind: "updating" };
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
			level !== "off" && driver && !conflict && !registerFailed && !needsPermission
				? promptFor(level)
				: undefined;
		if (prompt) sections[PROMPT_SECTION] = prompt;
		else delete sections[PROMPT_SECTION];
	}
	try {
		ctx.ui.setStatus(STATUS_KEY, formatStatus(view, readLanguage(rootDir)));
	} catch {
		/* 忽略：无 UI 通道的上下文 */
	}
	return { level, driver, conflict, registerFailed, error, progress, needsPermission };
}

/**
 * 扩展入口。overrides 仅供单测注入根目录 / 环境 / 平台；生产不传。
 */
export default function cuaExtension(
	pi: ExtensionAPI,
	overrides: CuaExtensionOverrides = {},
): void {
	const env = overrides.env ?? process.env;
	const platform = overrides.platform ?? process.platform;
	const rootDir = overrides.rootDir ?? rootDirFromEnv(env);
	const deps: ApplyDeps = {
		pi,
		rootDir,
		env,
		platform,
		registeredLevel: { value: null },
		now: overrides.now,
	};
	const locate: () => string | null =
		overrides.locateDriverFn ?? (() => locateDriver(env, platform));
	const permissionsStatus = overrides.permissionsStatusFn ?? defaultPermissionsStatus;
	const helpers: ApplyHelpers = { locate, permissionsStatus };
	const installDeps: InstallDeps = {
		rootDir,
		platform,
		env,
		mirrorUrl: overrides.mirrorUrl ?? env[DRIVER_MIRROR_ENV] ?? CUA_DRIVER_MIRROR_URL,
		fetchFn: overrides.fetchFn ?? ((u, i) => fetch(u, i)),
		spawnFn: overrides.spawnFn ?? defaultSpawnFn,
		scriptsDir: overrides.scriptsDir ?? (env[DRIVER_SCRIPTS_DIR_ENV] || undefined),
		now: overrides.now,
		timeoutMs: overrides.timeoutMs,
		locateDriver: locate,
		permissionsStatusFn: permissionsStatus,
		driverVersionFn: overrides.driverVersionFn,
	};
	const windowControl = overrides.windowControl ?? createWindowControl(deps.platform);

	// 语言切换即时刷新：kernel 保存语言时会写 <rootDir>/settings.json；监听同目录下的该文件，
	// 变化后按新语言重刷状态条（不用等下一轮对话）。监听不可用时退回每轮 before_agent_start 刷新。
	let lastCtx: ExtensionContext | null = null;
	let stopSettingsWatch: (() => void) | null = null;
	const startSettingsWatch = (): void => {
		if (stopSettingsWatch) return;
		let currentLang = readLanguage(rootDir);
		try {
			const watcher = watch(rootDir, (_event, filename) => {
				if (filename && String(filename) !== SETTINGS_FILE_NAME) return;
				const next = readLanguage(rootDir);
				if (next === currentLang) return;
				currentLang = next;
				if (!lastCtx) return;
				try {
					applyLevel(deps, lastCtx, undefined, helpers);
				} catch {
					/* 忽略：刷新失败不影响主流程，下一轮会重试 */
				}
			});
			watcher.on("error", () => {});
			watcher.unref?.();
			stopSettingsWatch = () => {
				try {
					watcher.close();
				} catch {
					/* 忽略 */
				}
				stopSettingsWatch = null;
			};
		} catch {
			/* 忽略：目录不存在等，退回事件驱动刷新 */
		}
	};

	// 已被临时恢复（为了截最小化窗口）的 get_window_state 调用：拿到结果后要立即把窗口重新最小化
	const pendingRestores = new Map<string, { hwnd: number; timer: ReturnType<typeof setTimeout> }>();
	const finishRestore = (key: string): Promise<void> | undefined => {
		const pending = pendingRestores.get(key);
		if (!pending) return undefined;
		pendingRestores.delete(key);
		clearTimeout(pending.timer);
		return windowControl.minimizeInactive(pending.hwnd).catch(() => {});
	};
	/** 指导档 get_window_state 调用前：若窗口最小化，先临时恢复（不激活）；需要时异步等待完成 */
	const restoreForCapture = (event: {
		toolCallId?: string;
		input?: Record<string, unknown>;
	}): Promise<void> | undefined => {
		if (deps.platform !== "win32") return undefined;
		const input = event.input ?? {};
		// 只要控件树（不要截图）时不需要恢复窗口
		if (input.include_screenshot === false) return undefined;
		const hwnd = Number(input.window_id);
		if (!Number.isFinite(hwnd) || hwnd <= 0) return undefined;
		const pidNum = Number(input.pid);
		const pid = Number.isFinite(pidNum) && pidNum > 0 ? Math.trunc(pidNum) : undefined;
		return windowControl
			.restoreMinimized(Math.trunc(hwnd), pid)
			.then((res) => {
				if (!res.restored || res.stillMinimized) return;
				const key = event.toolCallId || `${Math.trunc(hwnd)}:${Date.now()}`;
				// 兵不测：万一结果事件没回来（调用被中断），15 秒后也把窗口恢复最小化
				const timer = setTimeout(() => {
					void finishRestore(key);
				}, 15000);
				timer.unref?.();
				pendingRestores.set(key, { hwnd: Math.trunc(hwnd), timer });
			})
			.catch(() => {});
	};

	let needsMcpRestart = false;

	pi.on("session_start", (_event, ctx) => {
		lastCtx = ctx;
		startSettingsWatch();
		applyLevel(deps, ctx, undefined, helpers);
		// 启动检查：缺驱动则安装、旧于 latest.json 则自动升级，不阻塞会话
		void ensureCuaDriver(installDeps)
			.then((progress) => {
				if (progress?.state === "done" && progress.upgrading) {
					// 驱动路径不变但二进制已换：清「--legacy-mcp」探测缓存，下个回合边界重连 MCP
					const driver = locate();
					if (driver) legacyMcpProbeCache.delete(driver);
					needsMcpRestart = true;
				}
			})
			.catch((err) => {
				console.error("[wa-cua] 自动安装/升级驱动失败:", err);
			});
	});

	pi.on("before_agent_start", (event, ctx) => {
		lastCtx = ctx;
		startSettingsWatch();
		// 自动升级完成后在回合边界断开旧 MCP 连接，applyLevel 随即用新驱动重新注册/连接
		if (needsMcpRestart) {
			needsMcpRestart = false;
			if (deps.registeredLevel.value !== null) {
				try {
					pi.unregisterMcpServer(MCP_SERVER_NAME);
				} catch (err) {
					console.error("[wa-cua] 断开旧驱动连接失败:", err);
				}
				deps.registeredLevel.value = null;
			}
		}
		applyLevel(
			deps,
			ctx,
			event.systemPromptOptions.sections as Record<string, string>,
			helpers,
		);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		stopSettingsWatch?.();
		lastCtx = null;
		// 万一还有被临时恢复的窗口，退出前还原为最小化
		for (const key of [...pendingRestores.keys()]) await finishRestore(key);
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
			if (short === "bring_to_front") {
				return {
					block: true,
					reason:
						"指导档不会把窗口切到前台：get_window_state 在后台就能读控件树和截图（最小化窗口也会自动临时恢复再截图），不需要 bring_to_front。直接继续读窗口并标注即可。",
				};
			}
			return {
				block: true,
				reason: `用户把自动化控制设为「指导」：只能读窗口和生成标注图，不能执行 ${short}。请用 wa_cua_guide 在截图上标出步骤并配编号清单。`,
			};
		}
		// 指导档：窗口最小化时，先在后台临时恢复再放行 get_window_state（不切前台、不抢焦点）
		if (level === "guide" && short === "get_window_state") {
			return restoreForCapture(
				_event as { toolCallId?: string; input?: Record<string, unknown> },
			);
		}
		// Windows 自动档：后台 type_text 缺 element_token 会静默丢字（WM_CHAR 投到 frame 被丢弃）。
		// element_token 不能跨进程，扩展无法替模型补参数，只能拦下来引导它先取 token。
		if (short === "type_text") {
			const reason = typeTextGuidanceFor({
				level,
				platform: deps.platform,
				toolName,
				input: (_event as { input?: Record<string, unknown> }).input ?? {},
			});
			if (reason) return { block: true, reason };
		}
		return undefined;
	});

	pi.registerCommand(COMMAND_NAME, {
		description: CUA_COMMAND_TEXT[readLanguage(rootDir)].description,
		getArgumentCompletions: () => [
			{ value: "on", label: "on" },
			...LEVELS.map((l) => ({ value: l, label: l })),
			{ value: "install", label: "install" },
		],
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const raw = (args ?? "").trim();
			const lang = readLanguage(deps.rootDir);
			const text = CUA_COMMAND_TEXT[lang] ?? CUA_COMMAND_TEXT.zh;
			const level = parseLevelArg(raw);
			if (level === null) {
				if (raw.toLowerCase() === "install") {
					// 手动安装/重装：进行中则提示；否则绕过 off 档与失败计数两道门，后台跑
					const progress = readInstallProgress(deps.rootDir);
					if (progress?.state === "installing" && !installStale(progress, deps.now?.() ?? Date.now())) {
						ctx.ui.notify(text.installing, "info");
						return;
					}
					const gate = cuaDriverGate(installDeps, true);
					if (!gate.ok) {
						const why = text.gateReasons[gate.reason] ?? gate.reason;
						ctx.ui.notify(text.notTriggered(why), "warning");
						return;
					}
					void installCuaDriverNow(installDeps).catch((err) => {
						console.error("[wa-cua] 手动安装驱动失败:", err);
					});
					ctx.ui.notify(text.installStarted, "info");
					return;
				}
				if (raw) {
					ctx.ui.notify(text.usage, "warning");
					return;
				}
				const {
					level: current,
					driver,
					conflict,
					registerFailed,
					error,
					progress,
					needsPermission,
				} = applyLevel(deps, ctx, undefined, helpers);
				const now = deps.now?.() ?? Date.now();
				let driverLine: string;
				if (driver) driverLine = text.driverLabel(driver, needsPermission);
				else if (progress?.state === "installing" && !installStale(progress, now)) driverLine = text.driverInstalling;
				else if (progress?.state === "failed") driverLine = text.driverInstallFailed(progress.message ?? text.unknownReason);
				else if (progress?.state === "done") driverLine = text.driverInstallDoneNotFound(progress.version ?? text.unknownVersion);
				else driverLine = text.driverMissing(installCommand(deps.platform));
				const lines = [
					text.currentLevel(LEVEL_LABEL[lang][current]),
					driverLine,
				];
				if (needsPermission) {
					lines.push(text.permissionHint);
				} else if (conflict) {
					lines.push(text.conflictHint);
				}
				if (registerFailed) {
					lines.push(text.registerFailedHint(error ?? text.unknownError));
				}
				lines.push(text.switchHint);
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			writeLevel(deps.rootDir, level);
			applyLevel(deps, ctx, undefined, helpers);
			ctx.ui.notify(text.switchNotice[level], "info");
		},
	});

	// 指导档：记住本进程最近一次 get_window_state 返回的截图，供 wa_cua_guide 画标注；
	// 同时把为截图临时恢复的窗口重新最小化
	let lastShot: { data: string; mimeType: string } | null = null;
	pi.on("tool_result", (event) => {
		const ev = event as {
			toolName?: string;
			toolCallId?: string;
			content?: unknown;
			isError?: boolean;
		};
		if (ev.toolName !== `${MCP_TOOL_PREFIX}get_window_state`) return undefined;
		if (!ev.isError) {
			const blocks = Array.isArray(ev.content)
				? (ev.content as Array<Record<string, unknown>>)
				: [];
			const img = blocks.find((b) => b && b.type === "image" && typeof b.data === "string");
			if (img) {
				lastShot = {
					data: img.data as string,
					mimeType: String(img.mimeType ?? "image/png"),
				};
			}
		}
		return ev.toolCallId ? finishRestore(ev.toolCallId) : undefined;
	});

	// 指导档专用工具：把每一步画在截图上（红圈 + 编号徽章），并在右侧白底面板生成编号说明（红标题 + 黑说明），返回图片路径供回复里嵌入
	pi.registerTool({
		name: "wa_cua_guide",
		label: "指导标注图",
		description:
			"指导档专用：在最近一次 get_window_state 的截图上按步骤画标注框（圆/椭圆/圆角矩形，可 dashed 虚线；传 w/h 贴合控件，不传默认红圈）+ 编号徽章 + 框与徽章之间的小箭头，并在右侧白底面板生成逐条说明（红字粗体标题 + 黑字说明，自动换行、纵向排开、绝不重叠）；note 推荐「短标题：说明」格式。返回标注图路径，在回复第一行用 ![](路径) 嵌入它，再给与编号一一对应的清单。",
		parameters: {
			type: "object",
			properties: {
				steps: {
					type: "array",
					items: {
						type: "object",
						properties: {
							n: { type: "number", description: "步骤编号" },
							x: { type: "number", description: "控件中心的截图像素 x" },
							y: { type: "number", description: "控件中心的截图像素 y" },
							note: { type: "string", description: "这一步要做什么，推荐「短标题：说明」格式（如「在线新建：选择在线文档 / 表格 / 幻灯片等」）；会显示在图右侧的编号说明面板里" },
							w: { type: "number", description: "可选：控件宽度（screenshot_frame.width，截图像素）；传了 w/h 红框会贴合控件并按宽高比自动选圆/椭圆/圆角矩形" },
							h: { type: "number", description: "可选：控件高度（screenshot_frame.height，截图像素）" },
							shape: { type: "string", enum: ["circle", "ellipse", "rect"], description: "可选：标注框形状（不传按 w/h 自动：近方形→circle、长方形→ellipse、很宽/很高→rect）" },
							dashed: { type: "boolean", description: "可选：true 画虚线框（适合标整块区域/说明，而不是可点按钮）" },
						},
						required: ["n", "x", "y"],
					},
					},
			},
			required: ["steps"],
		} as unknown as Parameters<typeof pi.registerTool>[0]["parameters"],
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });
			// 写到会话工作目录：wapi 的 /file 只代理项目目录内的文件，写到别处聊天里显示不出来
			const cwd = (ctx as { cwd?: string } | undefined)?.cwd || process.cwd();
			if (readLevel(deps.rootDir) !== "guide") {
				return text("当前不是指导档，无需标注图（用户可用 /wa-cua guide 切换）。");
			}
			if (!lastShot) {
				return text(
					'还没有窗口截图：先调 mcp__cua_driver__get_window_state（tree_format:"both"）再标注。',
				);
			}
			const steps = Array.isArray((params as { steps?: unknown }).steps)
				? (params as { steps: GuideStep[] }).steps
				: [];
			if (steps.length === 0) {
				return text("steps 为空：每一步给 { n, x, y, note }，一次把所有步骤都给全。");
			}
			const path = writeGuideFile(
				cwd,
				renderGuideSvg({
					imageBase64: lastShot.data,
					mimeType: lastShot.mimeType,
					steps,
				}),
			);
			return text(
				`标注图已生成：${path}\n在回复第一行用 ![](${path}) 嵌入标注图，然后给与编号一一对应的操作清单（每步一行）。`,
			);
		},
	});
}
