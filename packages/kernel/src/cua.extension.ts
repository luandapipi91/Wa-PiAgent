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

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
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
/** 指导档允许的窗口可见性工具：打开应用、提到最前、调整窗口位置——不碰用户数据，只让用户看得见目标窗口 */
export const GUIDE_WINDOW_TOOLS: readonly string[] = [
	"launch_app",
	"bring_to_front",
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
	"1. 让用户看得见目标窗口：窗口被挡住就 bring_to_front；应用没开就 launch_app（可以打开应用，但不要在里面点任何东西）。\n" +
	"2. mcp__cua_driver__get_window_state（tree_format:\"both\"）读窗口，记住截图与每个控件的 screenshot_frame。若窗口已经处于用户要的结果，直接说明并结束，不要再教。\n" +
	"3. 调 wa_cua_guide，steps 里每一步给 { n, x, y, note }：x/y 取该步控件 screenshot_frame 的中心（截图像素坐标），note 写这一步要做什么（如「点这里」「输入 42」）。一次把所有步骤都给全，不要分多次。\n" +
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

// ── 指导标注图 ──────────────────────────────────────────

export interface GuideStep {
	/** 步骤编号（显示在圈上的数字） */
	n: number;
	/** 截图像素坐标（与 get_window_state 返回的截图同一坐标系） */
	x: number;
	y: number;
	/** 这一步要做什么 */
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

/**
 * 把指导步骤画在截图上：相邻步骤之间一条虚线箭头，每步一个红圈 + 右上角编号徽章 + 下方说明文字。
 * 输出 SVG（内嵌截图 base64），wapi 聊天里用 ![](路径) 直接渲染。
 */
export function renderGuideSvg(opts: {
	imageBase64: string;
	mimeType: string;
	steps: GuideStep[];
}): string {
	const { width: W, height: H } = pngSize(opts.imageBase64) ?? FALLBACK_SIZE;
	const steps = [...opts.steps].sort((a, b) => a.n - b.n);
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
	for (let i = 1; i < steps.length; i++) {
		const a = steps[i - 1]!;
		const b = steps[i]!;
		parts.push(
			`<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="#f59e0b" stroke-width="4" stroke-dasharray="12 8" opacity="0.85" marker-end="url(#waCuaArrow)"/>`,
		);
	}
	for (const s of steps) {
		parts.push(
			`<circle cx="${s.x}" cy="${s.y}" r="24" fill="rgba(255,255,255,0.25)" stroke="#ef4444" stroke-width="5"/>`,
		);
		parts.push(
			`<circle cx="${s.x + 24}" cy="${s.y - 24}" r="16" fill="#ef4444" stroke="#ffffff" stroke-width="2"/>`,
		);
		parts.push(
			`<text x="${s.x + 24}" y="${s.y - 17}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="18" font-weight="700" fill="#ffffff">${s.n}</text>`,
		);
		if (s.note) {
			parts.push(
				`<text x="${s.x}" y="${s.y + 52}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="20" font-weight="600" fill="#ffffff" stroke="#000000" stroke-width="4" paint-order="stroke" stroke-linejoin="round">${escapeXml(s.note)}</text>`,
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

	// 指导档：记住本进程最近一次 get_window_state 返回的截图，供 wa_cua_guide 画标注
	let lastShot: { data: string; mimeType: string } | null = null;
	pi.on("tool_result", (event) => {
		const ev = event as { toolName?: string; content?: unknown; isError?: boolean };
		if (ev.toolName !== `${MCP_TOOL_PREFIX}get_window_state` || ev.isError) return;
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
							note: { type: "string", description: "这一步要做什么" },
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
