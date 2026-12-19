// cua.extension.ts —— wa-pi 内置「自动化控制」扩展。
//
// 用途：让智能体通过 Cua Driver（MIT，用户自行安装）操作本机桌面应用，并用三档等级控制它能做到哪一步：
//   auto  全部工具可用，智能体自行点击、输入；
//   guide 只读窗口 + 在截图上标注每一步：用文字告诉用户点哪里，动作类工具不可达；
//   off   不注册驱动、不注入提示词。
// 默认等级 guide（最安全），用户按需切到 auto。
//
// 等级事实源：<rootDir>/wa-cua.json（全局、持久化）。切换入口是斜杠命令 /wa-cua [guide|auto|off]。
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
	| { kind: "installFailed" }
	| { kind: "needsPermission" };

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
		case "installing":
			return `🖥 ${colorize("自动化 · 驱动安装中…", STATUS_COLORS.guide)}`;
		case "installFailed":
			return `🖥 ${colorize("自动化 · 驱动安装失败", STATUS_COLORS.alert)}`;
		case "needsPermission":
			return `🖥 ${colorize("自动化 · 驱动需授权", STATUS_COLORS.guide)}`;
	}
}

const PROMPT_COMMON =
	'你可以通过 Cua Driver 操作这台电脑上的桌面应用。工具在 mcp__cua_driver__* 命名空间（首次使用先 describeNamespace("mcp__cua_driver")）。只在任务确实需要桌面应用时使用。对某个窗口动手前先调 get_window_state 读取控件树和截图，按名称/角色定位控件；每次动作后根据返回的 effect 与 escalation 决定是否重读窗口。';
const PROMPT_AUTO =
	"当前等级为「自动」：全部工具可用，你可以自行点击、输入、滚动。不可逆操作（删除、发送、提交、支付）先向用户确认再执行。";
const PROMPT_GUIDE =
	"当前等级为「指导」：你不能点击、输入、滚动、拖拽或运行脚本（这些工具未注册）。用户让你做的操作，由你把每一步标在一张窗口截图上、让用户自己点。每次指导严格按下面做：\n" +
	"1. 不需要把窗口切到前台，也不要让用户去操作窗口：get_window_state 直接读取窗口（含截图与控件树），窗口被遮挡、不在前台、甚至最小化（list_windows 显示 [off-screen] 时也照读）都能读——最小化的窗口会在后台自动临时恢复、截图后再恢复最小化，全程不切前台、不抢焦点。只有应用还没打开时才用 launch_app（可以打开应用，但不要在里面点任何东西）。\n" +
	"2. mcp__cua_driver__get_window_state（tree_format:\"both\"）读窗口，记住截图与每个控件的 screenshot_frame。若窗口已经处于用户要的结果，直接说明并结束，不要再教。\n" +
	"3. 调 wa_cua_guide，steps 里每一步给 { n, x, y, note }：x/y 取该步控件 screenshot_frame 的中心（截图像素坐标）；note 是图上紧贴控件显示的简短标签，必须不超过 12 个字（如「开始」「回到首页」「输入 42」），完整说明留给第 4 步的编号清单。一次把所有步骤都给全，不要分多次。\n" +
	"4. 回复：第一行用 ![](工具返回的路径) 嵌入标注图，然后给与编号一一对应的操作清单，每步一行、可以写得比图上标签更详细；不要解释你没有点击权限，不要复述窗口内容，不要问用户要不要继续。";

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
// 版式（原版视觉语言）：红色锚点圈（r=24） + 右上角红底白字编号徽章（r=16） + 相邻步骤间的琥珀色虚线箭头
// + 锚点旁的白字黑描边说明。说明文字不再死贴在圈下方：每个说明块按「离自己锚点最近」在周围环形找位
// （首选正下方，其次上下左右各个方向；需要时自动换行，并按 20→18→16→14 缩小字号），
// 与其它说明块、锚点圈、编号徽章、画面边缘做碰撞避让；挪得离锚点圈较远时画一条细引线连回自己的锚点。

export interface GuideStep {
	/** 步骤编号（显示在徽章上的数字） */
	n: number;
	/** 截图像素坐标（与 get_window_state 返回的截图同一坐标系） */
	x: number;
	y: number;
	/** 这一步要做什么（显示在锚点旁，自动避让） */
	note?: string;
}

/** 锚点圈半径（原版样式） */
export const GUIDE_ANCHOR_RADIUS = 24;
/** 编号徽章半径（原版样式） */
export const GUIDE_BADGE_RADIUS = 16;
/** 说明文字默认字号（原版样式），放不下时逐级缩小 */
export const GUIDE_NOTE_FONT_SIZE = 20;
/** 可用的说明字号（从大到小尝试） */
export const GUIDE_NOTE_FONT_SIZES: readonly number[] = [20, 18, 16, 14];

const GUIDE_ANCHOR_STROKE = 5;
/** 原版徽章位置：锚点右上 (x+24, y-24) */
const GUIDE_BADGE_OFFSET = 24;
/** 说明块与锚点圈之间的最小间隙 */
const GUIDE_NOTE_GAP = 8;
/** 说明块距锚点圈超过这个距离就画引线（紧贴着自己锚点的不用） */
const GUIDE_NOTE_LEADER_MIN_R = GUIDE_ANCHOR_RADIUS + 16;
/** 说明块/徽章距画面边缘的最小留白 */
const GUIDE_EDGE = 6;
/** 说明块之间的最小间隙 */
const GUIDE_NOTE_SPACING = 6;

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

/** 按最大宽度把说明换成多行：中文逐字可断，英文按词断，超长单词硬切；保留显式换行 */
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

function distanceToSegment(
	px: number,
	py: number,
	ax: number,
	ay: number,
	bx: number,
	by: number,
): number {
	const dx = bx - ax;
	const dy = by - ay;
	const len2 = dx * dx + dy * dy;
	if (len2 === 0) return Math.hypot(px - ax, py - ay);
	const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
	return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function clampNumber(v: number, lo: number, hi: number): number {
	return Math.min(Math.max(v, lo), hi);
}

function rectsOverlap(
	a: { x: number; y: number; width: number; height: number },
	b: { x: number; y: number; width: number; height: number },
	pad: number,
): boolean {
	return (
		a.x < b.x + b.width + pad &&
		b.x < a.x + a.width + pad &&
		a.y < b.y + b.height + pad &&
		b.y < a.y + a.height + pad
	);
}

/** 点（圆心）到矩形的最短距离 */
function pointRectDistance(px: number, py: number, r: { x: number; y: number; width: number; height: number }): number {
	const nx = clampNumber(px, r.x, r.x + r.width);
	const ny = clampNumber(py, r.y, r.y + r.height);
	return Math.hypot(px - nx, py - ny);
}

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

export interface GuideRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface GuideNoteLayout {
	n: number;
	fontSize: number;
	lines: string[];
	lineHeight: number;
	/** 说明文字块（含描边余量）；用于碰撞检查与引线端点 */
	box: GuideRect;
	/** 每行文字的水平居中位置 */
	centerX: number;
	/** 第一行的基线 y */
	firstBaselineY: number;
	/** 说明块离锚点圈较远时，从锚点连到说明块最近边的细引线；紧贴锚点时 null */
	leader: { x1: number; y1: number; x2: number; y2: number } | null;
}

export interface GuideLayout {
	width: number;
	height: number;
	anchors: GuideAnchorLayout[];
	badges: GuideBadgeLayout[];
	notes: GuideNoteLayout[];
}

/**
 * 编号徽章布点（原版样式优先）：
 * 1. 先试原版位置：锚点右上 (x+24, y-24)；
 * 2. 与其它徽章 / 已排好的说明块 / 画面边缘冲突时，围着自己锚点由近到远环形找第一个不冲突的位置。
 * 原版里徽章就是叠在红圈上的（密集工具栏里也会压到相邻的红圈，这是原版的样子）；这里保证的是
 * 徽章之间、徽章与说明文字之间绝不重叠。
 */
function placeBadges(anchors: GuideAnchorLayout[], W: number, H: number, notes: GuideNoteLayout[] = []): GuideBadgeLayout[] {
	const R = GUIDE_BADGE_RADIUS;
	const placed: GuideBadgeLayout[] = [];
	const inBounds = (x: number, y: number) =>
		x >= R + GUIDE_EDGE && x <= W - R - GUIDE_EDGE && y >= R + GUIDE_EDGE && y <= H - R - GUIDE_EDGE;
	const PREF_ANGLES = [-45, -90, 0, -135, 45, 180, 135, 90];
	const EXTRA_ANGLES = [22.5, 67.5, 112.5, 157.5, -157.5, -112.5, -67.5, -22.5];
	const rings: number[] = [Math.round(Math.hypot(GUIDE_BADGE_OFFSET, GUIDE_BADGE_OFFSET))]; // 34 ≈ 原版对角距离
	while (rings[rings.length - 1]! < Math.hypot(W, H) + 80) {
		rings.push(Math.ceil(rings[rings.length - 1]! * 1.2));
	}
	const fits = (selfIndex: number, x: number, y: number): boolean => {
		if (!inBounds(x, y)) return false;
		// 说明文字优先：徽章不能压到任何说明块上
		for (const note of notes) {
			if (pointRectDistance(x, y, note.box) < R + 4) return false;
		}
		for (const b of placed) {
			if (Math.hypot(x - b.x, y - b.y) < 2 * R + 4) return false;
		}
		return true;
	};
	for (let i = 0; i < anchors.length; i++) {
		const a = anchors[i]!;
		let chosen: { x: number; y: number } | null = null;
		// 1) 原版位置
		const px = a.x + GUIDE_BADGE_OFFSET;
		const py = a.y - GUIDE_BADGE_OFFSET;
		if (fits(i, px, py)) chosen = { x: px, y: py };
		// 2) 环形避让
		if (!chosen) {
			outer: for (const r of rings) {
				const angles = r === rings[0] ? PREF_ANGLES : [...PREF_ANGLES, ...EXTRA_ANGLES];
				for (const deg of angles) {
					const rad = (deg * Math.PI) / 180;
					const bx = Math.round(a.x + r * Math.cos(rad));
					const by = Math.round(a.y + r * Math.sin(rad));
					if (fits(i, bx, by)) {
						chosen = { x: bx, y: by };
						break outer;
					}
				}
			}
		}
		// 3) 极端兜底（图极小）：贴边放一个，宁可重叠也不越界
		const pos = chosen ?? {
			x: clampNumber(a.x + GUIDE_BADGE_OFFSET, R + GUIDE_EDGE, Math.max(R + GUIDE_EDGE, W - R - GUIDE_EDGE)),
			y: clampNumber(a.y - GUIDE_BADGE_OFFSET, R + GUIDE_EDGE, Math.max(R + GUIDE_EDGE, H - R - GUIDE_EDGE)),
		};
		placed.push({ n: a.n, x: Math.round(pos.x), y: Math.round(pos.y) });
	}
	return placed;
}

interface NoteVariant {
	fontSize: number;
	lines: string[];
	lineHeight: number;
	width: number;
	height: number;
	/** 选型代价：字号越小、换行越多代价越高（同等位置下优先原版大字号单行） */
	penalty: number;
}

/** 为一段说明生成候选排版：字号 20/18/16/14 × 几种换行宽度，去重 */
function buildNoteVariants(note: string, W: number): NoteVariant[] {
	const maxWidth = Math.max(80, W - 2 * GUIDE_EDGE);
	const out: NoteVariant[] = [];
	const seen = new Set<string>();
	for (const fs of GUIDE_NOTE_FONT_SIZES) {
		const lineHeight = Math.round(fs * 1.3);
		const fontPenalty = (GUIDE_NOTE_FONT_SIZE - fs) * 5;
		// 换行宽度候选：先窄后宽（窄块更容易贴近自己的锚点放得下）；不超过画面可用宽度
		const caps = [
			Math.min(maxWidth, 24 * fs),
			Math.min(maxWidth, 20 * fs),
			Math.min(maxWidth, 16 * fs),
		];
		for (const cap of caps) {
			if (cap <= 0) continue;
			const lines = wrapGuideText(note, cap, fs);
			if (lines.length === 0) continue;
			const key = `${fs}|${lines.join("\n")}`;
			if (seen.has(key)) continue;
			seen.add(key);
			const textWidth = Math.max(...lines.map((l) => estimateTextWidth(l, fs)));
			const width = Math.ceil(textWidth) + 4; // 描边余量
			const height = lines.length * lineHeight;
			out.push({
				fontSize: fs,
				lines,
				lineHeight,
				width,
				height,
				penalty: fontPenalty + (lines.length - 1) * 8,
			});
		}
	}
	return out;
}

/**
 * 为一条说明找一个离自己锚点最近、且不与任何东西重叠的位置。
 * 位置候选：以锚点为中心，沿 24 个方向、一圈圈向外（R 从 32px 起，每圈 +20px）；
 * 每个方向都让文字块「刚好贴着」半径 R 的避让圆（即离锚点圈至少 GUIDE_NOTE_GAP 的空隙）。
 * 选型代价 = R（挪得越远越差）+ 方向偏好（正下方最好，其次下方两侧/左右/上方）+ 字号/换行代价。
 */
function placeNote(opts: {
	a: GuideAnchorLayout;
	selfIndex: number;
	variants: NoteVariant[];
	anchors: GuideAnchorLayout[];
	badges: GuideBadgeLayout[];
	notes: GuideNoteLayout[];
	W: number;
	H: number;
}): GuideNoteLayout {
	const { a, selfIndex, variants, anchors, badges, notes, W, H } = opts;
	const A = GUIDE_ANCHOR_RADIUS;
	const B = GUIDE_BADGE_RADIUS;
	const R_MIN = A + GUIDE_NOTE_GAP;
	const maxR = Math.hypot(W, H) + 40;

	const fits = (x: number, y: number, w: number, h: number): boolean => {
		const rect = { x, y, width: w, height: h };
		// 所有锚点圈
		for (let j = 0; j < anchors.length; j++) {
			const an = anchors[j]!;
			const minGap = j === selfIndex ? GUIDE_NOTE_GAP : 4;
			if (pointRectDistance(an.x, an.y, rect) < A + minGap) return false;
		}
		// 所有编号徽章
		for (const b of badges) {
			if (pointRectDistance(b.x, b.y, rect) < B + 4) return false;
		}
		// 已放好的说明块
		for (const n of notes) {
			if (rectsOverlap(rect, n.box, GUIDE_NOTE_SPACING)) return false;
		}
		return true;
	};

	let best: { variant: NoteVariant; x: number; y: number; cost: number } | null = null;
	for (const v of variants) {
		const w = v.width;
		const h = v.height;
		if (w > W - 2 * GUIDE_EDGE || h > H - 2 * GUIDE_EDGE) continue;
		// 下界：距离至少 R_MIN、对齐偏差≥0、字号/换行代价固定
		if (best && R_MIN + v.penalty >= best.cost) continue;
		const maxX = W - GUIDE_EDGE - w;
		const maxY = H - GUIDE_EDGE - h;
		// 候选坐标网格：整张图按 16px 步进 + 贴着锚点的关键对齐位置（正下方/正上方/左右居中）
		const xs = new Set<number>();
		for (let x = GUIDE_EDGE; x <= maxX; x += 16) xs.add(Math.round(x));
		xs.add(Math.round(maxX));
		for (const x of [
			a.x - w / 2, // 以锚点居中
			a.x, // 左对齐锚点
			a.x - w, // 右对齐锚点
			a.x + R_MIN, // 贴在锚点右侧
			a.x - R_MIN - w, // 贴在锚点左侧
		]) {
			xs.add(Math.round(clampNumber(x, GUIDE_EDGE, maxX)));
		}
		const ys = new Set<number>();
		for (let y = GUIDE_EDGE; y <= maxY; y += 16) ys.add(Math.round(y));
		ys.add(Math.round(maxY));
		for (const y of [
			a.y + R_MIN, // 正下方（原版位置：圈下方留 8px）
			a.y - R_MIN - h, // 正上方
			a.y - h / 2, // 左右两侧时垂直居中
		]) {
			ys.add(Math.round(clampNumber(y, GUIDE_EDGE, maxY)));
		}
		for (const y of ys) {
			for (const x of xs) {
				const rect = { x, y, width: w, height: h };
				const d = pointRectDistance(a.x, a.y, rect);
				if (d < R_MIN - 0.01 || d > maxR) continue;
				const dx = Math.abs(x + w / 2 - a.x);
				// 偏好：正下方最好；左右侧次之；上方再次
				const vertical =
					y >= a.y ? 0 : y + h <= a.y ? 26 : 16;
				const cost = d + dx * 0.15 + vertical + v.penalty + w * 0.015;
				if (best && cost >= best.cost) continue;
				if (!fits(x, y, w, h)) continue;
				best = { variant: v, x, y, cost };
			}
		}
	}

	let chosen: { variant: NoteVariant; x: number; y: number };
	if (best) {
		chosen = { variant: best.variant, x: best.x, y: best.y };
	} else {
		// 极端兜底（图极小/文字超长）：取最紧凑的排版，硬放在锚点下方并夹进画面
		const v = [...variants].sort((p, q) => p.height - q.height || p.fontSize - q.fontSize)[0]!;
		chosen = {
			variant: v,
			x: Math.round(clampNumber(a.x - v.width / 2, GUIDE_EDGE, Math.max(GUIDE_EDGE, W - v.width - GUIDE_EDGE))),
			y: Math.round(clampNumber(a.y + R_MIN, GUIDE_EDGE, Math.max(GUIDE_EDGE, H - v.height - GUIDE_EDGE))),
		};
	}

	const v = chosen.variant;
	const box: GuideRect = { x: chosen.x, y: chosen.y, width: v.width, height: v.height };
	const centerX = chosen.x + v.width / 2;
	const firstBaselineY = chosen.y + v.fontSize;
	// 引线：最近点离锚点圆心超过阈值才画（紧贴锚点圈下方的文字不需要）
	const nx = clampNumber(a.x, box.x, box.x + box.width);
	const ny = clampNumber(a.y, box.y, box.y + box.height);
	const dist = Math.hypot(a.x - nx, a.y - ny);
	let leader: GuideNoteLayout["leader"] = null;
	if (dist > GUIDE_NOTE_LEADER_MIN_R) {
		const k = Math.max(0, 1 - 4 / Math.max(dist, 1e-6));
		leader = {
			x1: a.x,
			y1: a.y,
			x2: Math.round(a.x + (nx - a.x) * k),
			y2: Math.round(a.y + (ny - a.y) * k),
		};
	}
	return {
		n: a.n,
		fontSize: v.fontSize,
		lines: v.lines,
		lineHeight: v.lineHeight,
		box,
		centerX,
		firstBaselineY,
		leader,
	};
}

/**
 * 计算标注图版式（纯函数）：锚点坐标 → 说明文字避让排版（优先） → 编号徽章避让布点。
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
	// 先排说明文字（最占地方、最需要贴近锚点），再放编号徽章（避让说明块，允许压在自己的/相邻的锚点圈上——原版就是这样）
	const notes: GuideNoteLayout[] = [];
	for (let i = 0; i < steps.length; i++) {
		const raw = steps[i]!.note;
		const note = typeof raw === "string" ? raw.trim() : "";
		if (!note) continue;
		const variants = buildNoteVariants(note, W);
		if (variants.length === 0) continue;
		notes.push(
			placeNote({
				a: anchors[i]!,
				selfIndex: i,
				variants,
				anchors,
				badges: [],
				notes,
				W,
				H,
			}),
		);
	}
	const badges = placeBadges(anchors, W, H, notes);
	return { width: W, height: H, anchors, badges, notes };
}

function badgeFontSize(n: number): number {
	const len = String(n).length;
	return len <= 2 ? 18 : 12;
}

const num = (v: number) => String(Math.round(v * 10) / 10);

/**
 * 把指导步骤画在截图上（原版样式）：红圈 + 右上编号徽章 + 相邻步骤琥珀色虚线箭头 + 白字黑描边说明。
 * 说明文字按 layoutGuide 的避让结果排版（换行/缩字号/移位/必要时细引线），不再相互覆盖。
 * 输出 SVG（内嵌截图 base64），wapi 聊天里用 ![](路径) 直接渲染。
 */
export function renderGuideSvg(opts: {
	imageBase64: string;
	mimeType: string;
	steps: GuideStep[];
}): string {
	const size = pngSize(opts.imageBase64) ?? FALLBACK_SIZE;
	const layout = layoutGuide({ width: size.width, height: size.height, steps: opts.steps });
	const { width: W, height: H, anchors, badges, notes } = layout;
	const parts: string[] = [];
	parts.push(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
	);
	parts.push(
		'<defs><marker id="waCuaArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#f59e0b"/></marker></defs>',
	);
	parts.push(
		`<image href="data:${opts.mimeType};base64,${opts.imageBase64}" width="${W}" height="${H}" preserveAspectRatio="none"/>`,
	);
	// 1) 相邻步骤之间：琥珀色虚线箭头（原版样式）
	for (let i = 1; i < anchors.length; i++) {
		const a = anchors[i - 1]!;
		const b = anchors[i]!;
		parts.push(
			`<line class="wa-arrow" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="#f59e0b" stroke-width="4" stroke-dasharray="12 8" opacity="0.85" marker-end="url(#waCuaArrow)"/>`,
		);
	}
	// 2) 徽章/说明被挪离原版位置时的细引线（贴着自己锚点时被圈/徽章/文字盖住，看不见）
	for (let i = 0; i < badges.length; i++) {
		const a = anchors[i]!;
		const b = badges[i]!;
		parts.push(
			`<line class="wa-badge-leader" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="#ef4444" stroke-width="2.5" stroke-linecap="round" opacity="0.9"/>`,
		);
	}
	for (const note of notes) {
		if (!note.leader) continue;
		parts.push(
			`<line class="wa-note-leader" x1="${num(note.leader.x1)}" y1="${num(note.leader.y1)}" x2="${num(note.leader.x2)}" y2="${num(note.leader.y2)}" stroke="#ef4444" stroke-width="2.5" stroke-linecap="round" opacity="0.9"/>`,
		);
	}
	// 3) 红色锚点圈（原版样式）
	for (const a of anchors) {
		parts.push(
			`<circle class="wa-anchor" cx="${a.x}" cy="${a.y}" r="${GUIDE_ANCHOR_RADIUS}" fill="rgba(255,255,255,0.25)" stroke="#ef4444" stroke-width="${GUIDE_ANCHOR_STROKE}"/>`,
		);
	}
	// 4) 红底白字编号徽章（原版样式）
	for (const b of badges) {
		const fs = badgeFontSize(b.n);
		parts.push(
			`<g class="wa-badge"><circle cx="${b.x}" cy="${b.y}" r="${GUIDE_BADGE_RADIUS}" fill="#ef4444" stroke="#ffffff" stroke-width="2"/><text x="${b.x}" y="${num(b.y + fs * 0.35)}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="${fs}" font-weight="700" fill="#ffffff">${escapeXml(String(b.n))}</text></g>`,
		);
	}
	// 5) 白字黑描边说明（原版样式；位置/字号/换行来自避让排版）
	for (const note of notes) {
		const strokeW = note.fontSize >= 18 ? 4 : 3;
		for (let li = 0; li < note.lines.length; li++) {
			const line = note.lines[li]!;
			if (!line) continue;
			const y = note.firstBaselineY + li * note.lineHeight;
			parts.push(
				`<text class="wa-note" data-step="${note.n}" x="${num(note.centerX)}" y="${num(y)}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="${note.fontSize}" font-weight="600" fill="#ffffff" stroke="#000000" stroke-width="${strokeW}" paint-order="stroke" stroke-linejoin="round">${escapeXml(line)}</text>`,
			);
		}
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
// 用随扩展部署的官方安装脚本（镜像变量指向 OSS）后台安装。进度文件兼作互斥锁与节流计数。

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
}

/** 扩展目录旁的脚本目录（部署在 pi-extensions/cua/，脚本在 pi-extensions/cua/cua-driver/）。 */
export function defaultScriptsDir(): string {
	return fileURLToPath(new URL("./cua-driver/", import.meta.url));
}

/**
 * 执行一次安装：进度 installing → 读 latest.json → 校验脚本 → 跑官方脚本 → 复核驱动 → done/failed。
 * 任何失败都落到进度文件（failures+1），绝不抛错。
 */
export async function installCuaDriverNow(deps: InstallDeps): Promise<InstallProgress> {
	const nowMs = deps.now ?? Date.now;
	const iso = () => new Date(nowMs()).toISOString();
	const prev = readInstallProgress(deps.rootDir);
	const startedAt = iso();
	let version: string | undefined;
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
		});

	if (!isAllowedMirrorUrl(deps.mirrorUrl)) {
		return fail("镜像地址必须为 https://（或本机 loopback 的 http）");
	}
	// 跨进程互斥：另一个 pi 进程（子代理等）正在装就不重复装，也不计失败
	if (!acquireInstallLock(deps.rootDir, nowMs())) {
		return (
			readInstallProgress(deps.rootDir) ?? {
				state: "installing",
				startedAt: startedAt,
				updatedAt: startedAt,
				failures: prev?.failures ?? 0,
			}
		);
	}
	try {
	return await runInstall(deps, { prev, startedAt, iso, write, fail, version: (v: string) => { version = v; }, getVersion: () => version });
	} finally {
		releaseInstallLock(deps.rootDir);
	}
}

/** 安装主体（已持锁）：读 latest.json → 校验脚本 → 跑官方脚本 → 复核驱动 → done/failed。 */
async function runInstall(
	deps: InstallDeps,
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
	write({ state: "installing", startedAt, updatedAt: startedAt, failures: prev?.failures ?? 0 });

	let manifest: DriverManifest | null = null;
	try {
		const res = await deps.fetchFn(`${deps.mirrorUrl}latest.json`, {
			signal: AbortSignal.timeout(10_000),
		});
		manifest = parseManifest(await res.json());
	} catch {
		manifest = null;
	}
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
	return write({ state: "done", startedAt, updatedAt: iso(), version: version(), failures: 0 });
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
 * 驱动已在也返回 ok:false（无需安装）。
 */
export function cuaDriverGate(
	deps: InstallDeps,
	force = false,
): { ok: true } | { ok: false; reason: string } {
	const locateNow = deps.locateDriver ?? (() => locateDriver(deps.env, deps.platform));
	if (locateNow()) return { ok: false, reason: "driver-present" };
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

/** 启动检查：缺驱动且门通过时在后台跑一次安装（不等待）。 */
export async function ensureCuaDriver(deps: InstallDeps): Promise<InstallProgress | null> {
	if (!cuaDriverGate(deps).ok) return null;
	return installCuaDriverNow(deps);
}

// ── 扩展接线 ────────────────────────────────────────────

const USAGE =
	"用法：/wa-cua [guide|auto|off|install]（guide 指导：只截图标注不点击，auto 自动操作，off 关闭，install 安装/重装驱动）";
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
			else if (helpers && !helpers.permissionsStatus(driver)) {
				// macOS 未授辅助功能/屏幕录制：驱动在但用不了——不注入提示词；已注册的 MCP 注销，等用户授权
				view = { kind: "needsPermission" };
				needsPermission = true;
				if (registeredLevel.value !== null) {
					pi.unregisterMcpServer(MCP_SERVER_NAME);
					registeredLevel.value = null;
				}
			}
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
			level !== "off" && driver && !conflict && !registerFailed && !needsPermission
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
	};
	const windowControl = overrides.windowControl ?? createWindowControl(deps.platform);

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

	pi.on("session_start", (_event, ctx) => {
		applyLevel(deps, ctx, undefined, helpers);
		// 启动检查：缺驱动且允许时后台自动安装，不阻塞会话
		void ensureCuaDriver(installDeps).catch((err) => {
			console.error("[wa-cua] 自动安装驱动失败:", err);
		});
	});

	pi.on("before_agent_start", (event, ctx) => {
		applyLevel(
			deps,
			ctx,
			event.systemPromptOptions.sections as Record<string, string>,
			helpers,
		);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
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
		return undefined;
	});

	pi.registerCommand(COMMAND_NAME, {
		description:
			"控制智能体操作本机桌面应用的等级：guide 只读+光标指位 / auto 自动操作 / off 关闭",
		getArgumentCompletions: () => [
			...LEVELS.map((l) => ({ value: l, label: l })),
			{ value: "install", label: "install" },
		],
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			const level = parseLevelArg(raw);
			if (level === null) {
				if (raw.toLowerCase() === "install") {
					// 手动安装/重装：进行中则提示；否则绕过 off 档与失败计数两道门，后台跑
					const progress = readInstallProgress(deps.rootDir);
					if (progress?.state === "installing" && !installStale(progress, deps.now?.() ?? Date.now())) {
						ctx.ui.notify("自动化控制：驱动正在安装中，请稍候（状态条会显示进度）。", "info");
						return;
					}
					const gate = cuaDriverGate(installDeps, true);
					if (!gate.ok) {
						const why =
							gate.reason === "explicit-driver"
								? "已设置 WA_CUA_DRIVER，驱动由你自行管理"
								: gate.reason === "unsupported-platform"
									? "当前平台不支持自动安装"
									: gate.reason;
						ctx.ui.notify(`自动化控制：未触发驱动安装（${why}）`, "warning");
						return;
					}
					void installCuaDriverNow(installDeps).catch((err) => {
						console.error("[wa-cua] 手动安装驱动失败:", err);
					});
					ctx.ui.notify(
						"自动化控制：已开始安装 Cua Driver（从 oss.wapiagent.top 拉取，约几十 MB），装完状态条会自动变绿。",
						"info",
					);
					return;
				}
				if (raw) {
					ctx.ui.notify(USAGE, "warning");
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
				if (driver) driverLine = `驱动：${driver}${needsPermission ? "（未授权）" : ""}`;
				else if (progress?.state === "installing" && !installStale(progress, now)) driverLine = "驱动：安装中…";
				else if (progress?.state === "failed") driverLine = `驱动：安装失败（${progress.message ?? "未知原因"}），可 /wa-cua install 重试`;
				else if (progress?.state === "done") driverLine = `驱动：安装完成但未找到（版本 ${progress.version ?? "未知版本"}），可 /wa-cua install 重试`;
				else driverLine = `驱动：未安装（启动时会自动安装，或 /wa-cua install；手动：${installCommand(deps.platform)}）`;
				const lines = [`自动化控制：当前等级「${LEVEL_LABEL[current]}」`, driverLine];
				if (needsPermission) {
					lines.push(
						"驱动已安装，但 macOS 还没给它授权：请在「系统设置 → 隐私与安全性」里为 CuaDriver 开启「辅助功能」与「屏幕录制」（引导窗会自动弹出；或 /wa-cua install 重新拉起）。",
					);
				} else if (conflict) {
					lines.push(
						"驱动已被其他扩展注册（cua-driver），请卸载 ta-computer-use 或移除 mcp.json 里的同名条目",
					);
				}
				if (registerFailed) {
					lines.push(`驱动注册/注销失败，下一轮对话会重试：${error ?? "未知错误"}`);
				}
				lines.push("切换：/wa-cua [guide|auto|off|install]");
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			writeLevel(deps.rootDir, level);
			applyLevel(deps, ctx, undefined, helpers);
			ctx.ui.notify(SWITCH_NOTICE[level], "info");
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

	// 指导档专用工具：把每一步画在截图上（圈 + 编号 + 箭头 + 说明），返回图片路径供回复里嵌入
	pi.registerTool({
		name: "wa_cua_guide",
		label: "指导标注图",
		description:
			"指导档专用：在最近一次 get_window_state 的截图上恢复原版标注（红圈 + 编号徽章 + 相邻步骤虚线箭头 + 紧贴控件的白字黑描边说明）；说明文字自动换行/缩字号/移位避让、互不重叠，note 请传简短标签（≤12 字）。返回标注图路径，在回复第一行用 ![](路径) 嵌入它，再给与编号一一对应的清单。",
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
							note: { type: "string", description: "图上显示的简短标签（不超过 12 个字，如「开始」「输入 42」）；完整说明写在回复的编号清单里" },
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
				`标注图已生成：${path}\n在回复第一行用 ![](${path}) 嵌入标注图，然后给与编号一一对应的操作清单（每步一行，可以比图上标签更详细）。`,
			);
		},
	});
}
