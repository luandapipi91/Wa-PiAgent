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

import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
	"3. 调 wa_cua_guide，steps 里每一步给 { n, x, y, note }：x/y 取该步控件 screenshot_frame 的中心（截图像素坐标），note 写这一步要做什么（如「点这里」「输入 42」，尽量简短）。一次把所有步骤都给全，不要分多次。\n" +
	"4. 回复：第一行用 ![](工具返回的路径) 嵌入标注图，然后给与编号一一对应的清单，每步一行；不要解释你没有点击权限，不要复述窗口内容，不要问用户要不要继续。";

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

export interface GuideStep {
	/** 步骤编号（显示在徽章上的数字） */
	n: number;
	/** 截图像素坐标（与 get_window_state 返回的截图同一坐标系） */
	x: number;
	y: number;
	/** 这一步要做什么（统一排进图下方的说明区） */
	note?: string;
}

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

// 标注图版式：
// - 图上只有锚点圈 + 编号徽章（带引线）：徽章按偏好方位环形搜索不冲突的位置，绝不相互重叠/压别的锚点/越界；
// - 说明文字全部排进截图下方的白底说明区（按编号逐条、自动换行、纵向排开），不再浮在图面上相互覆盖；
// - 不画相邻步骤间的连线箭头（横跨整图的虚线只会添乱，顺序由编号表达）。

/** 图上锚点圈半径 */
export const GUIDE_ANCHOR_RADIUS = 16;
/** 编号徽章半径 */
export const GUIDE_BADGE_RADIUS = 15;
/** 说明区字号与行高（行高 = 基线到下一行基线的距离） */
export const GUIDE_LEGEND_FONT_SIZE = 20;
export const GUIDE_LEGEND_LINE_HEIGHT = 30;

/** 说明区版式常量 */
const LEGEND_PAD_X = 24;
const LEGEND_PAD_TOP = 20;
const LEGEND_PAD_BOTTOM = 20;
const LEGEND_ROW_GAP = 10;
const LEGEND_BADGE_RADIUS = 12;
const LEGEND_BADGE_TEXT_GAP = 14;
/** 徽章距截图边缘的最小留白 */
const GUIDE_EDGE = 4;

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

export interface GuideLegendItemLayout {
	n: number;
	/** 相对说明区顶部的纵坐标 */
	top: number;
	lines: string[];
}

export interface GuideLegendLayout {
	top: number;
	height: number;
	items: GuideLegendItemLayout[];
	textX: number;
	textMaxWidth: number;
}

export interface GuideLayout {
	width: number;
	height: number;
	totalHeight: number;
	anchors: GuideAnchorLayout[];
	badges: GuideBadgeLayout[];
	legend: GuideLegendLayout;
}

/**
 * 计算标注图版式（纯函数）：锚点（贴到图内）→ 编号徽章避让布点 → 底部说明区排版。
 */
export function layoutGuide(opts: {
	width: number;
	height: number;
	steps: GuideStep[];
}): GuideLayout {
	const W = Math.max(1, Math.round(opts.width));
	const H = Math.max(1, Math.round(opts.height));
	const steps = [...opts.steps].sort((a, b) => a.n - b.n);
	const R = GUIDE_BADGE_RADIUS;
	const A = GUIDE_ANCHOR_RADIUS;
	// 锚点圈整体留在图内：贴边/越界坐标向图内收（最多偏移一个圈半径）
	const clampX = (x: number) => {
		const lo = Math.min(A, W / 2);
		const hi = Math.max(W - A, W / 2);
		return Math.min(Math.max(Number.isFinite(x) ? x : lo, lo), hi);
	};
	const clampY = (y: number) => {
		const lo = Math.min(A, H / 2);
		const hi = Math.max(H - A, H / 2);
		return Math.min(Math.max(Number.isFinite(y) ? y : lo, lo), hi);
	};
	const anchors: GuideAnchorLayout[] = steps.map((s) => ({
		n: s.n,
		x: clampX(s.x),
		y: clampY(s.y),
	}));
	const badges: GuideBadgeLayout[] = [];
	// 候选方位（屏幕坐标 y 向下）：默认右上（-45°），其余按「上、右、左上、右下、左、左下、下」偏好
	const PREF_ANGLES = [-45, -90, 0, -135, 45, 180, 135, 90];
	const EXTRA_ANGLES = [22.5, 67.5, 112.5, 157.5, -157.5, -112.5, -67.5, -22.5];
	// 搜索半径环：首环恰与锚点圈相切；之后按 1.2 倍外扩直到覆盖整张图
	const rings: number[] = [A + R + 3];
	const maxDist = Math.hypot(W, H) + 100;
	while (rings[rings.length - 1]! < maxDist) {
		rings.push(Math.ceil(rings[rings.length - 1]! * 1.2));
	}
	const inImage = (x: number, y: number) =>
		x >= R + GUIDE_EDGE && x <= W - R - GUIDE_EDGE && y >= R + GUIDE_EDGE && y <= H - R - GUIDE_EDGE;

	// 冲突代价：0 = 该位置完全可用；Infinity = 出界不考虑
	const penalty = (ax: number, ay: number, bx: number, by: number, selfIndex: number): number => {
		if (!inImage(bx, by)) return Infinity;
		let p = 0;
		for (let j = 0; j < anchors.length; j++) {
			const a = anchors[j]!;
			const minD = j === selfIndex ? A + R + 1 : A + R + 3;
			const d = Math.hypot(bx - a.x, by - a.y);
			if (d < minD) p += (minD - d) * 100 + 100;
		}
		for (const b of badges) {
			const minD = 2 * R + 4;
			const d = Math.hypot(bx - b.x, by - b.y);
			if (d < minD) p += (minD - d) * 200 + 200;
			// 引线不穿过已放好的其它徽章
			const lineDist = distanceToSegment(b.x, b.y, ax, ay, bx, by);
			if (lineDist < R + 3) p += (R + 3 - lineDist) * 10 + 40;
		}
		return p;
	};

	for (let i = 0; i < anchors.length; i++) {
		const a = anchors[i]!;
		let chosen: { x: number; y: number } | null = null;
		let best: { x: number; y: number; pen: number } | null = null;
		for (let ri = 0; ri < rings.length && !chosen; ri++) {
			const r = rings[ri]!;
			const angles = ri === 0 ? PREF_ANGLES : [...PREF_ANGLES, ...EXTRA_ANGLES];
			for (const deg of angles) {
				const rad = (deg * Math.PI) / 180;
				const bx = Math.round(a.x + r * Math.cos(rad));
				const by = Math.round(a.y + r * Math.sin(rad));
				const pen = penalty(a.x, a.y, bx, by, i);
				if (!Number.isFinite(pen)) continue;
				if (pen === 0) {
					chosen = { x: bx, y: by };
					break;
				}
				if (!best || pen < best.pen) best = { x: bx, y: by, pen };
			}
		}
		// 极端情况（图极小/锚点全挤在角落）：取冲突最小的候选，仍落在图内
		const pos = chosen ?? best ?? {
			x: Math.min(Math.max(Math.round(a.x + 24), R), Math.max(R, W - R)),
			y: Math.min(Math.max(Math.round(a.y - 24), R), Math.max(R, H - R)),
		};
		badges.push({ n: a.n, x: pos.x, y: pos.y });
	}

	const textX = LEGEND_PAD_X + 2 * LEGEND_BADGE_RADIUS + LEGEND_BADGE_TEXT_GAP;
	const textMaxWidth = Math.max(60, W - textX - LEGEND_PAD_X);
	const items: GuideLegendItemLayout[] = [];
	let cursor = LEGEND_PAD_TOP;
	for (const s of steps) {
		const note = typeof s.note === "string" ? s.note.trim() : "";
		if (!note) continue;
		const lines = wrapGuideText(note, textMaxWidth, GUIDE_LEGEND_FONT_SIZE);
		if (lines.length === 0) continue;
		items.push({ n: s.n, top: cursor, lines });
		cursor += lines.length * GUIDE_LEGEND_LINE_HEIGHT + LEGEND_ROW_GAP;
	}
	const legendHeight = items.length === 0 ? 0 : cursor - LEGEND_ROW_GAP + LEGEND_PAD_BOTTOM;
	const legend: GuideLegendLayout = { top: H, height: legendHeight, items, textX, textMaxWidth };
	return { width: W, height: H, totalHeight: H + legendHeight, anchors, badges, legend };
}

function badgeFontSize(n: number): number {
	const len = String(n).length;
	return len <= 1 ? 17 : len === 2 ? 14 : 10;
}

function legendBadgeFontSize(n: number): number {
	const len = String(n).length;
	return len <= 1 ? 15 : len === 2 ? 12 : 9;
}

const num = (v: number) => String(Math.round(v * 10) / 10);

/**
 * 把指导步骤画在截图上：锚点圈 + 避让后的编号徽章（带引线），说明文字统一排在图下方的白底说明区。
 * 输出 SVG（内嵌截图 base64），wapi 聊天里用 ![](路径) 直接渲染。
 */
export function renderGuideSvg(opts: {
	imageBase64: string;
	mimeType: string;
	steps: GuideStep[];
}): string {
	const size = pngSize(opts.imageBase64) ?? FALLBACK_SIZE;
	const layout = layoutGuide({ width: size.width, height: size.height, steps: opts.steps });
	const { width: W, height: H, totalHeight, anchors, badges, legend } = layout;
	const parts: string[] = [];
	parts.push(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${totalHeight}" viewBox="0 0 ${W} ${totalHeight}">`,
	);
	parts.push(
		`<image href="data:${opts.mimeType};base64,${opts.imageBase64}" width="${W}" height="${H}" preserveAspectRatio="none"/>`,
	);
	// 引线先画（端点被锚点圈与徽章盖住，看起来是一条从徽章到目标的细线）
	for (let i = 0; i < badges.length; i++) {
		const a = anchors[i]!;
		const b = badges[i]!;
		parts.push(
			`<line class="wa-leader" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="#ef4444" stroke-width="2.5" stroke-linecap="round" opacity="0.9"/>`,
		);
	}
	for (const a of anchors) {
		parts.push(
			`<circle class="wa-anchor" cx="${a.x}" cy="${a.y}" r="${GUIDE_ANCHOR_RADIUS}" fill="rgba(255,255,255,0.18)" stroke="#ef4444" stroke-width="4"/>`,
		);
	}
	for (const b of badges) {
		const fs = badgeFontSize(b.n);
		parts.push(
			`<g class="wa-badge"><circle cx="${b.x}" cy="${b.y}" r="${GUIDE_BADGE_RADIUS}" fill="#ef4444" stroke="#ffffff" stroke-width="2"/><text x="${b.x}" y="${num(b.y + fs * 0.36)}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="${fs}" font-weight="700" fill="#ffffff">${escapeXml(String(b.n))}</text></g>`,
		);
	}
	if (legend.items.length > 0) {
		parts.push(
			`<rect class="wa-legend-bg" x="0" y="${H}" width="${W}" height="${legend.height}" fill="#ffffff"/>`,
		);
		parts.push(`<line x1="0" y1="${H}" x2="${W}" y2="${H}" stroke="#d4d4d8" stroke-width="1"/>`);
		const badgeX = legend.textX - LEGEND_BADGE_TEXT_GAP - LEGEND_BADGE_RADIUS;
		for (const it of legend.items) {
			const itemTop = H + it.top;
			const badgeCy = itemTop + GUIDE_LEGEND_LINE_HEIGHT / 2;
			const fs = legendBadgeFontSize(it.n);
			parts.push(`<g class="wa-legend-item">`);
			parts.push(
				`<circle cx="${badgeX}" cy="${num(badgeCy)}" r="${LEGEND_BADGE_RADIUS}" fill="#ef4444"/><text x="${badgeX}" y="${num(badgeCy + fs * 0.36)}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="${fs}" font-weight="700" fill="#ffffff">${escapeXml(String(it.n))}</text>`,
			);
			for (let li = 0; li < it.lines.length; li++) {
				const line = it.lines[li]!;
				if (!line) continue;
				const y =
					itemTop +
					li * GUIDE_LEGEND_LINE_HEIGHT +
					(GUIDE_LEGEND_LINE_HEIGHT - GUIDE_LEGEND_FONT_SIZE) / 2 +
					GUIDE_LEGEND_FONT_SIZE * 0.82;
				parts.push(
					`<text class="wa-legend-text" x="${legend.textX}" y="${num(y)}" font-family="system-ui, sans-serif" font-size="${GUIDE_LEGEND_FONT_SIZE}" fill="#111827">${escapeXml(line)}</text>`,
				);
			}
			parts.push(`</g>`);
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
	/** 测试注入：最小化窗口的后台恢复/复原（缺省走 Windows PowerShell ShowWindow） */
	windowControl?: WindowControl;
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
		applyLevel(deps, ctx);
	});

	pi.on("before_agent_start", (event, ctx) => {
		applyLevel(deps, ctx, event.systemPromptOptions.sections as Record<string, string>);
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
			"指导档专用：在最近一次 get_window_state 的截图上按步骤编号画圈、画箭头、写说明，生成一张标注图并返回文件路径；在回复第一行用 ![](路径) 嵌入它，再给与编号一一对应的清单。",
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
							note: { type: "string", description: "这一步要做什么（简短一句，会排进图下方的说明区）" },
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
				`标注图已生成：${path}\n在回复第一行用 ![](${path}) 嵌入这张图，然后给与编号一一对应的操作清单（每步一行）。`,
			);
		},
	});
}
