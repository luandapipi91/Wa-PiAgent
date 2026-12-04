// 通用设置读写（系统设置 > 通用）：pi 自动重试配置 + HTTP 空闲超时。
//
// 背景：pi 子进程以 PI_CODING_AGENT_DIR=~/.pi/agent 启动，pi 的 settings-manager
// 从同一 settings.json 读取：
//   - retry 字段（maxRetries / baseDelayMs，指数退避 delay = baseDelayMs × 2^(n-1)）
//   - httpIdleTimeoutMs（pi-coding-agent 的 undici dispatcher 用作 headersTimeout /
//     bodyTimeout，控制 LLM 请求空闲超时）。物理断网（连接后挂死）时 pi-ai 的 fetch
//     本身无超时，全靠这个值兜底——超时后 undici 抛 HeadersTimeoutError → pi-ai 归为
//     retryable → auto_retry → agent_settled 终态链，前端才不会永远卡"对话中"。
//     pi 默认 300000ms（5min）偏长，wa-pi 默认 120000ms（2min）让断网后更快反馈。
// wa-pi 侧读写均为 read-modify-write，保留文件内其他字段。
//
// 运行中的 pi 进程在启动时已加载 settings，保存后需重建进程才生效——
// 由 ws-server 的 settings:save handler 调 agentManager.markAllDirty() 保证。

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { dirname, isAbsolute, join, win32 as pathWin32 } from "node:path";
import { WA_PI_DIR } from "@wa-pi/shared";
import { KernelError } from "./kernel-error";
import {
	ensureProxyRelay,
	getProxyUpstreamKey,
	normalizeUpstreamKey,
} from "./proxy-relay";
import { stripBom } from "./text-bom";
import { isBashAvailable } from "./shell-detect";
import type {
	RetrySettings,
	TrashSettings,
	ProxySettings,
	KernelLanguage,
	CodemodeLevel,
} from "@wa-pi/shared";

/** 与 pi settings-manager 的默认值对齐（未配置时的回退） */
export const RETRY_DEFAULTS: RetrySettings = {
	maxRetries: 3,
	baseDelayMs: 2000,
};
/** 产品上限：重试最多 10 次 */
export const MAX_RETRIES_LIMIT = 10;
/** 退避基数合法范围（ms）：0.5s - 60s */
export const BASE_DELAY_MIN_MS = 500;
export const BASE_DELAY_MAX_MS = 60_000;
/** HTTP 空闲超时默认值（ms）：pi 官方默认 300000（5min）偏长，
 *  wa-pi 收紧到 120000（2min）——物理断网（连接后挂死）后 2 分钟内 undici 超时
 *  → pi 走 auto_retry → agent_settled，前端不再无限"对话中"。 */
export const DEFAULT_HTTP_IDLE_TIMEOUT_MS = 120_000;
/** HTTP 空闲超时下限（ms）：0 会被 pi 翻译成 int32 上限（≈24.8 天）永不超时，禁止 */
export const HTTP_IDLE_TIMEOUT_MIN_MS = 10_000;

const SETTINGS_FILE = join(WA_PI_DIR, "settings.json");

/** settings.json 顶层结构：已知字段有类型，未知字段 unknown（JSON 读写的通用容器） */
interface SettingsJson {
	retry?: Partial<RetrySettings>;
	trash?: Partial<TrashSettings>;
	share?: Partial<ShareSettings>;
	webSearch?: Partial<WebSearchSettings>;
	language?: KernelLanguage;
	codemodeLevel?: CodemodeLevel;
	// pi 引擎键：codemode 扩展启动时自读（mode: "only" = 其他工具不再直接声明）
	codemode?: { mode?: "on" | "only"; inlineBudget?: number };
	httpIdleTimeoutMs?: number;
	useSystemProxy?: boolean;
	httpProxy?: string;
	sessionDir?: string;
	knowledgeRerank?: { enabled?: boolean };
	[key: string]: unknown;
}

async function readSettingsJson(file: string): Promise<SettingsJson> {
	try {
		return JSON.parse(await readFile(file, "utf8")) as SettingsJson;
	} catch {
		return {};
	}
}

/** settings.json 原子写：先写 pid 级临时文件再 rename，避免并发读者读到半截 JSON。
 *  背景（2026-10-18 事故）：非原子覆盖窗口内，另一进程读到不完整 JSON → 解析失败 →
 *  以「空对象」为基座保存 → packages 等字段整块丢失（插件全部消失）。参照 mcp-file.ts
 *  的 pid 级临时名（两个写者不会互踩同一个临时文件）。*/
async function writeSettingsJson(
	file: string,
	settings: SettingsJson,
): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	await writeFile(tmp, JSON.stringify(settings, null, 2), "utf8");
	await rename(tmp, file);
}

export async function loadRetrySettings(
	file: string = SETTINGS_FILE,
): Promise<RetrySettings> {
	const raw = (await readSettingsJson(file)).retry ?? {};
	return {
		maxRetries:
			typeof raw.maxRetries === "number"
				? raw.maxRetries
				: RETRY_DEFAULTS.maxRetries,
		baseDelayMs:
			typeof raw.baseDelayMs === "number"
				? raw.baseDelayMs
				: RETRY_DEFAULTS.baseDelayMs,
	};
}

/**
 * 校验并保存 retry 配置（read-modify-write，保留其他字段）。
 * @throws Error 校验失败（message 直接回给前端展示）
 */
export async function saveRetrySettings(
	retry: RetrySettings,
	file: string = SETTINGS_FILE,
): Promise<RetrySettings> {
	const { maxRetries, baseDelayMs } = retry ?? ({} as RetrySettings);
	if (
		!Number.isInteger(maxRetries) ||
		maxRetries < 0 ||
		maxRetries > MAX_RETRIES_LIMIT
	) {
		throw new KernelError("settings.invalidRetries", { max: MAX_RETRIES_LIMIT });
	}
	if (
		!Number.isInteger(baseDelayMs) ||
		baseDelayMs < BASE_DELAY_MIN_MS ||
		baseDelayMs > BASE_DELAY_MAX_MS
	) {
		throw new Error(
			`重试间隔需为 ${BASE_DELAY_MIN_MS}-${BASE_DELAY_MAX_MS}ms 的整数`,
		);
	}
	const settings = await readSettingsJson(file);
	// merge 而非覆盖：保留 retry.provider（timeoutMs/maxRetries/maxRetryDelayMs）、
	// retry.enabled 等 wa-pi 未管理但 pi 读取的子字段（见 pi 官方 settings 文档）。
	settings.retry = { ...settings.retry, maxRetries, baseDelayMs };
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, JSON.stringify(settings, null, 2), "utf8");
	return { maxRetries, baseDelayMs };
}

/** 回收站自动归档/清除默认设置（持久化在 settings.json.trash） */
export const TRASH_DEFAULTS: TrashSettings = {
	autoArchiveEnabled: true,
	autoArchiveDays: 15,
	autoPurgeEnabled: false,
	autoPurgeDays: 30,
};

/** 读取回收站设置；未配置或字段缺失时逐项回退默认值（read-modify-write 保留其他字段） */
export async function loadTrashSettings(
	file: string = SETTINGS_FILE,
): Promise<TrashSettings> {
	const trash = (await readSettingsJson(file)).trash;
	if (!trash || typeof trash !== "object") return { ...TRASH_DEFAULTS };
	return {
		autoArchiveEnabled:
			typeof trash.autoArchiveEnabled === "boolean"
				? trash.autoArchiveEnabled
				: TRASH_DEFAULTS.autoArchiveEnabled,
		autoArchiveDays:
			typeof trash.autoArchiveDays === "number"
				? trash.autoArchiveDays
				: TRASH_DEFAULTS.autoArchiveDays,
		autoPurgeEnabled:
			typeof trash.autoPurgeEnabled === "boolean"
				? trash.autoPurgeEnabled
				: TRASH_DEFAULTS.autoPurgeEnabled,
		autoPurgeDays:
			typeof trash.autoPurgeDays === "number"
				? trash.autoPurgeDays
				: TRASH_DEFAULTS.autoPurgeDays,
	};
}

/** 保存回收站设置（read-modify-write，保留 settings.json 内其他字段）。
 *  保存边界 clamp 到 [1, 365]：负数或 0 会导致全量归档/清除，保存即归一化。 */
export async function saveTrashSettings(
	trash: TrashSettings,
	file: string = SETTINGS_FILE,
): Promise<TrashSettings> {
	// clamp 到合理范围（保存边界是权威边界）
	const clamped: TrashSettings = {
		autoArchiveEnabled: trash.autoArchiveEnabled,
		autoArchiveDays: Math.max(
			1,
			Math.min(365, Math.floor(trash.autoArchiveDays)),
		),
		autoPurgeEnabled: trash.autoPurgeEnabled,
		autoPurgeDays: Math.max(1, Math.min(365, Math.floor(trash.autoPurgeDays))),
	};
	const settings = await readSettingsJson(file);
	settings.trash = clamped;
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, JSON.stringify(settings, null, 2), "utf8");
	return clamped;
}

/** 读取 HTTP 空闲超时（ms）；未配置或非数字返回 wa-pi 默认值（非 pi 的 300000） */
export async function loadHttpIdleTimeoutMs(
	file: string = SETTINGS_FILE,
): Promise<number> {
	const raw = (await readSettingsJson(file)).httpIdleTimeoutMs;
	return typeof raw === "number" ? raw : DEFAULT_HTTP_IDLE_TIMEOUT_MS;
}

/**
 * 保存 HTTP 空闲超时（read-modify-write，保留其他字段）。
 */
export async function saveHttpIdleTimeoutMs(
	timeoutMs: number,
	file: string = SETTINGS_FILE,
): Promise<number> {
	if (!Number.isInteger(timeoutMs) || timeoutMs < HTTP_IDLE_TIMEOUT_MIN_MS) {
		throw new KernelError("settings.invalidIdleTimeout", {
			min: HTTP_IDLE_TIMEOUT_MIN_MS,
		});
	}
	const settings = await readSettingsJson(file);
	settings.httpIdleTimeoutMs = timeoutMs;
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, JSON.stringify(settings, null, 2), "utf8");
	return timeoutMs;
}

/**
 * 启动时确保 settings.json 落盘 httpIdleTimeoutMs 默认值。
 * 背景：pi 子进程启动时从 settings.json 读该字段，缺省时回退 pi 官方默认 300000ms
 * （而非 wa-pi 宣称的 120000ms），物理断网后前端要多卡 3 分钟才有反馈。
 * 仅在字段缺失/非数字时写入，已有用户配置不动（read-modify-write 保留其他字段）。
 */
export async function ensureHttpIdleTimeout(
	file: string = SETTINGS_FILE,
): Promise<void> {
	const settings = await readSettingsJson(file);
	if (typeof settings.httpIdleTimeoutMs === "number") return;
	settings.httpIdleTimeoutMs = DEFAULT_HTTP_IDLE_TIMEOUT_MS;
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, JSON.stringify(settings, null, 2), "utf8");
}

// ===== 界面语言偏好（后端 i18n 基建）=====
/** 语言白名单：与前端 AppLanguage（zh/en）保持一致 */
export const LANGUAGE_WHITELIST = ["zh", "en"] as const;

/** 读取界面语言偏好；未配置/文件不存在/磁盘脏数据（白名单外）返回 undefined（跟随前端，不落默认值） */
export async function loadLanguage(
	file: string = SETTINGS_FILE,
): Promise<KernelLanguage | undefined> {
	const raw = (await readSettingsJson(file)).language;
	if (typeof raw !== "string") return undefined;
	return (LANGUAGE_WHITELIST as readonly string[]).includes(raw)
		? (raw as KernelLanguage)
		: undefined;
}

/** 保存界面语言偏好（read-modify-write，保留其他字段）。前端切换语言时经 REST 双写。
 *  @throws Error 白名单外的语言值 */
export async function saveLanguage(
	language: KernelLanguage,
	file: string = SETTINGS_FILE,
): Promise<KernelLanguage> {
	if (!(LANGUAGE_WHITELIST as readonly string[]).includes(language)) {
		throw new Error(
			`不支持的语言 "${String(language)}"（可选：${LANGUAGE_WHITELIST.join(" / ")}）`,
		);
	}
	const settings = await readSettingsJson(file);
	settings.language = language;
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, JSON.stringify(settings, null, 2), "utf8");
	return language;
}

// ===== Codemode 两档（系统设置 > 通用；only「完全」档已移除——pi 引擎无法按工具豁免第三方，语义不完整）=====
/** 档位白名单：off=关闭 / compat=兼容（默认） */
export const CODEMODE_LEVELS = ["off", "compat"] as const;

/** 全局 mcp.json（pi 引擎读它决定 MCP 服务器与 autoEnableCodemode） */
const GLOBAL_MCP_FILE = join(WA_PI_DIR, "mcp.json");

/**
 * 联动 mcp.json 顶层 autoEnableCodemode。
 * 背景（bug 修复）：pi 引擎对 codemode 曝光的 MCP 服务器会**无视 --tools** 自动
 * 激活 codemode 工具（extensions/mcp/index.js 的 setActiveTools）——用户 mcp.json
 * 里有默认曝光的服务器时，off 档即使不传 +codemode 也关不掉。pi 的官方开关就是
 * 该键：off → 写 false 压制自动激活（tool_search 兜底不受影响，它只看 deferred）；
 * compat/full → 删除该键恢复引擎默认 true。
 * read-modify-write 保留 mcpServers 等；文件不存在时创建最小结构。
 */
async function syncMcpAutoEnableCodemode(
	level: CodemodeLevel,
	mcpFile: string,
): Promise<void> {
	let cfg: Record<string, unknown> = {};
	try {
		cfg = JSON.parse(stripBom(await readFile(mcpFile, "utf8"))) as Record<
			string,
			unknown
		>;
	} catch {
		cfg = {};
	}
	if (level === "off") cfg.autoEnableCodemode = false;
	else delete cfg.autoEnableCodemode;
	await mkdir(dirname(mcpFile), { recursive: true });
	await writeFile(mcpFile, JSON.stringify(cfg, null, 2), "utf8");
}

/**
 * 读取 codemode 档位（settings.json.codemodeLevel）。
 * 未配置或磁盘脏值回落默认档 compat（兼容：codemode 可用，其他工具照常直接调用）。
 * 存量废弃值 "full"（only 档已移除）同样回落 compat；pi 引擎键残留由
 * {@link normalizeLegacyCodemode} 启动清理。
 */
export async function loadCodemodeLevel(
	file: string = SETTINGS_FILE,
): Promise<CodemodeLevel> {
	const raw = await readSettingsJson(file);
	return (CODEMODE_LEVELS as readonly string[]).includes(
		raw.codemodeLevel as string,
	)
		? (raw.codemodeLevel as CodemodeLevel)
		: "compat";
}

/**
 * 保存 codemode 档位（read-modify-write，保留其他字段）。
 * 始终删除 pi 引擎键 codemode（"on" 为引擎默认，only 档已移除不再写 mode）。
 * 另联动 mcp.json 顶层 autoEnableCodemode（见 syncMcpAutoEnableCodemode）。
 * @throws Error 白名单外档位（message 直接回给前端）
 */
export async function saveCodemodeLevel(
	level: CodemodeLevel,
	file: string = SETTINGS_FILE,
	mcpFile: string = GLOBAL_MCP_FILE,
): Promise<CodemodeLevel> {
	if (!(CODEMODE_LEVELS as readonly string[]).includes(level)) {
		throw new Error(
			`非法 codemode 档位 "${String(level)}"（可选：${CODEMODE_LEVELS.join(" / ")}）`,
		);
	}
	const settings = await readSettingsJson(file);
	settings.codemodeLevel = level;
	delete settings.codemode;
	await writeSettingsJson(file, settings);
	await syncMcpAutoEnableCodemode(level, mcpFile);
	return level;
}

/**
 * 启动守卫：清理 only 档移除后的存量遗留——codemodeLevel="full" 归位 compat、
 * 删除 pi 引擎键 codemode.mode（残留 only 会让引擎在 compat 档仍隐藏工具）。
 * 无遗留时不写盘。幂等。
 */
export async function normalizeLegacyCodemode(
	file: string = SETTINGS_FILE,
): Promise<void> {
	const settings = await readSettingsJson(file);
	// 磁盘值按原始字符串读（"full" 已不在 CodemodeLevel 类型内，属存量遗留）
	const legacyFull = (settings.codemodeLevel as string) === "full";
	const hasEngineKey = settings.codemode !== undefined;
	if (!legacyFull && !hasEngineKey) return;
	if (legacyFull) settings.codemodeLevel = "compat";
	delete settings.codemode;
	await writeSettingsJson(file, settings);
}

/** 系统代理默认值（未配置时：关闭 + 空代理 = 直连） */
export const PROXY_DEFAULTS: ProxySettings = {
	useSystemProxy: false,
	httpProxy: "",
};

/** 读取系统代理设置（useSystemProxy + httpProxy），字段缺失逐项回退默认 */
export async function loadProxySettings(
	file: string = SETTINGS_FILE,
): Promise<ProxySettings> {
	const raw = await readSettingsJson(file);
	return {
		useSystemProxy:
			typeof raw.useSystemProxy === "boolean"
				? raw.useSystemProxy
				: PROXY_DEFAULTS.useSystemProxy,
		httpProxy:
			typeof raw.httpProxy === "string" ? raw.httpProxy : PROXY_DEFAULTS.httpProxy,
	};
}

/** 保存系统代理设置（read-modify-write，保留其他字段） */
export async function saveProxySettings(
	proxy: ProxySettings,
	file: string = SETTINGS_FILE,
): Promise<ProxySettings> {
	const normalized: ProxySettings = {
		useSystemProxy: proxy.useSystemProxy === true,
		httpProxy: typeof proxy.httpProxy === "string" ? proxy.httpProxy : "",
	};
	const settings = await readSettingsJson(file);
	settings.useSystemProxy = normalized.useSystemProxy;
	settings.httpProxy = normalized.httpProxy;
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, JSON.stringify(settings, null, 2), "utf8");
	return normalized;
}

/** 新会话目录设置：trim 后空串 = 默认 WA_PI_DIR/sessions（只影响新建会话，不迁移已有会话） */
export function normalizeSessionDir(input: unknown): string {
	const dir = typeof input === "string" ? input.trim() : "";
	// 非空且不是绝对路径 → 拒绝：相对路径会落在 pi 子进程 cwd（每会话唯一目录）下，
	// 用户无法预期；~ 开头同理（shell 才展开，这里必须用户写全）。
	// posix 与 win32 规则取或：posix 认 /a/b，win32 在任意平台都认「X:\…」盘符路径。
	if (dir && !isAbsolute(dir) && !pathWin32.isAbsolute(dir)) {
		throw new KernelError("settings.sessionDir.relative", { value: dir });
	}
	return dir;
}

/** 读取新会话目录设置（缺省/非法类型 → 空串 = 默认目录；
 *  读路径宽容：settings.json 里的非法值只能来自手改/外部写入，抛错会阻断 kernel 启动、
 *  createSession 与主会话 spawn，故回退空串走默认目录——写路径 saveSessionDir 仍严格拒绝） */
export async function loadSessionDir(
	file: string = SETTINGS_FILE,
): Promise<string> {
	const raw = await readSettingsJson(file);
	try {
		return normalizeSessionDir(raw.sessionDir);
	} catch (e) {
		if (e instanceof KernelError) return "";
		throw e;
	}
}

/** 保存新会话目录设置（read-modify-write，保留其他字段；相对路径抛 settings.sessionDir.relative） */
export async function saveSessionDir(
	dir: unknown,
	file: string = SETTINGS_FILE,
): Promise<string> {
	const normalized = normalizeSessionDir(dir);
	const settings = await readSettingsJson(file);
	settings.sessionDir = normalized;
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, JSON.stringify(settings, null, 2), "utf8");
	return normalized;
}

/** 解析新建会话的落盘目录：自定义设置优先，空回退 WA_PI_DIR/sessions */
export async function resolveSessionsDir(
	file: string = SETTINGS_FILE,
): Promise<string> {
	return (await loadSessionDir(file)) || `${WA_PI_DIR}/sessions`;
}

/**
 * 从 env 代理变量提取上游代理。
 * 本地中继（applySystemProxy 写入的 http://127.0.0.1:随机端口）不能作为中继自己的上游：
 * 上一实例残留的旧中继地址会让新中继上游指向已死端口（日志里的「上游=旧中继 → 模型请求 404」），
 * 同实例自身地址则造成回环死循环。返回 null 表示忽略该 env 值（继续读系统代理）。
 */
export function systemProxyFromEnv(env: string | undefined): string | null {
	if (!env) return null;
	try {
		const u = new URL(env);
		// URL.hostname 对 IPv6 保留方括号（[::1]），去掉后统一比较
		const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
		if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
			return null;
		}
		return env;
	} catch {
		return null; // 非法 URL 不作为上游，交给系统代理读取兜底
	}
}

/**
 * 解析 Windows 注册表 ProxyServer 值，返回可用的 http/https 代理 URL（空串=无代理）。
 * 格式兼容 windows-system-proxy 的解析逻辑：
 *   http://host:port          → 原样
 *   host:port                 → http://host:port
 *   http=host:port;https=...  → 取 http（无则取 https）
 */
export function parseWindowsProxyServer(server: string | undefined): string {
	const s = (server ?? "").trim();
	if (!s) return "";
	if (s.startsWith("http://") || s.startsWith("https://")) return s;
	if (s.includes("=")) {
		const map: Record<string, string> = {};
		for (const pair of s.split(";")) {
			const idx = pair.indexOf("=");
			if (idx > 0) {
				map[pair.slice(0, idx).trim().toLowerCase()] = pair.slice(idx + 1).trim();
			}
		}
		const http = map["http"] || map["https"];
		if (!http) return "";
		return http.includes("://") ? http : `http://${http}`;
	}
	return s.includes("://") ? s : `http://${s}`;
}

/**
 * 解析 reg query 输出中指定键名的值。
 * 输出形如：
 *   HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Internet Settings
 *       ProxyServer    REG_SZ    http://127.0.0.1:7890
 *       ProxyEnable    REG_DWORD    0x1
 * 支持 REG_SZ / REG_EXPAND_SZ / REG_DWORD（0x 十六进制转十进制字符串）。
 */
export function parseRegQueryValue(output: string, valueName: string): string {
	for (const line of output.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed.startsWith(valueName)) continue;
		const parts = trimmed.split(/\s+/);
		if (parts.length < 3) continue;
		const type = parts[1];
		if (type === "REG_DWORD") {
			const hex = (parts[2] || "0").replace(/^0x/i, "");
			return String(parseInt(hex, 16) || 0);
		}
		if (type === "REG_SZ" || type === "REG_EXPAND_SZ") {
			return parts.slice(2).join(" ");
		}
	}
	return "";
}

/** 执行 reg query 读取注册表值（读不到返回空串） */
async function readRegValue(key: string, value: string): Promise<string> {
	return new Promise((resolve) => {
		// 兕底超时：同 readMacSystemProxy——mock/异常环境下 callback 可能永不调用。
		const guard = setTimeout(() => resolve(""), 5000);
		execFile(
			"reg",
			["query", key, "/v", value],
			{ windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 },
			(err, stdout) => {
				clearTimeout(guard);
				if (err) {
					console.log(`[proxy] reg query ${value} 失败: ${err.message}`);
					resolve("");
					return;
				}
				resolve(parseRegQueryValue(stdout, value));
			},
		);
	});
}

/**
 * Windows 读系统代理（注册表 HKCU Internet Settings）。
 * 用系统自带的 reg.exe，不依赖任何第三方/原生模块（彻底绕开 registry-js）。
 * 读不到或执行失败返回空串（直连兜底）。
 */
export async function readWindowsSystemProxy(): Promise<string> {
	const key =
		"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
	const [enable, server] = await Promise.all([
		readRegValue(key, "ProxyEnable"),
		readRegValue(key, "ProxyServer"),
	]);
	if (enable !== "1" || !server) return "";
	return parseWindowsProxyServer(server);
}

/**
 * 解析 scutil --proxy 输出（macOS），返回 http/https 代理 URL（空串=无代理）。
 * 输出形如：
 *   <dictionary> {
 *     HTTPEnable : 1
 *     HTTPProxy : 127.0.0.1
 *     HTTPPort : 7890
 *     HTTPSEnable : 0
 *     SOCKSEnable : 1
 *     SOCKSProxy : 127.0.0.1
 *     SOCKSPort : 1080
 *     ExceptionsList : <array> { ... }
 *   }
 * 优先 HTTP，其次 HTTPS，最后 SOCKS（SOCKS 统一按 http:// 返回由中继层转发）。
 */
export function parseScutilProxyOutput(output: string): string {
	const get = (key: string) => {
		const m = output.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "m"));
		return m ? m[1].trim() : "";
	};
	const candidates = [
		{ enable: "HTTPEnable", host: "HTTPProxy", port: "HTTPPort" },
		{ enable: "HTTPSEnable", host: "HTTPSProxy", port: "HTTPSPort" },
		{ enable: "SOCKSEnable", host: "SOCKSProxy", port: "SOCKSPort" },
	];
	for (const c of candidates) {
		if (get(c.enable) !== "1") continue;
		const host = get(c.host);
		const port = get(c.port);
		if (!host || !port) continue;
		return `http://${host}:${port}`;
	}
	return "";
}

/** macOS 读系统代理：scutil --proxy（系统自带命令，纯 JS 子进程） */
async function readMacSystemProxy(): Promise<string> {
	return new Promise((resolve) => {
		// 兕底超时：execFile 自身的 timeout 只对真实子进程生效；测试 mock（mock.module
		// 替换 child_process）或异常环境下 callback 可能永不调用，曾致 kernel 启动
		// 永久挂死（全量测试卡死根因之一）。5s 后强制按「无代理」继续启动。
		const guard = setTimeout(() => resolve(""), 5000);
		execFile(
			"scutil",
			["--proxy"],
			{ timeout: 5000, maxBuffer: 64 * 1024 },
			(err, stdout) => {
				clearTimeout(guard);
				if (err) {
					console.log(`[proxy] scutil 读系统代理失败: ${err.message}`);
					resolve("");
					return;
				}
				resolve(parseScutilProxyOutput(stdout));
			},
		);
	});
}

/** Linux 读系统代理：环境变量（无第三方依赖） */
function readLinuxSystemProxy(): string {
	const env =
		process.env.HTTPS_PROXY ||
		process.env.HTTP_PROXY ||
		process.env.https_proxy ||
		process.env.http_proxy ||
		"";
	return env.startsWith("http://") || env.startsWith("https://") ? env : "";
}

/**
 * 读系统代理地址（跨平台，自研实现，零第三方依赖/零原生模块）：
 *   Windows：reg.exe 读注册表（系统自带，绕开 registry-js）
 *   macOS：scutil --proxy（系统自带）
 *   Linux：环境变量
 * 只支持 http/https 代理（SOCKS/PAC 的 proxyUrl 不适合直接塞 HTTP_PROXY，暂视为直连）。
 * 读不到返回空串（表示直连）。
 */
export async function readSystemProxy(): Promise<string> {
	const fromEnv = systemProxyFromEnv(
		process.env.HTTP_PROXY || process.env.HTTPS_PROXY,
	);
	if (fromEnv) {
		console.log(`[proxy] 环境变量已有代理: ${fromEnv}`);
		return fromEnv;
	}
	try {
		let url = "";
		if (process.platform === "win32") {
			url = await readWindowsSystemProxy();
		} else if (process.platform === "darwin") {
			url = await readMacSystemProxy();
		} else {
			url = readLinuxSystemProxy();
		}
		console.log(`[proxy] 系统代理读到: proxyUrl=${url || "(无)"}`);
		return url;
	} catch (e) {
		console.log(
			`[proxy] 读系统代理失败: ${e instanceof Error ? e.message : String(e)}`,
		);
		return "";
	}
}

/**
 * 回环 + 本地域名必须绕过代理（本地 bridge/中继始终直连），与已有 NO_PROXY 合并去重。
 * 注意：pi 子进程的 HTTP 客户端是 undici EnvHttpProxyAgent，no_proxy 只认完全匹配 /
 * 子域通配（.local/.internal），**不认 CIDR 网段**——内网 IP 段（10/8、172.16/12、192.168/16
 * 等）由中继路由层 isDirectHost 兜底直连（proxy-relay.ts），NO_PROXY 不写无效网段。
 */
const DIRECT_NO_PROXY = [
	"127.0.0.1",
	"localhost",
	"::1",
	".local",
	".internal",
];
export function mergeNoProxy(existing: string | undefined): string {
	const items = new Set(
		(existing ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);
	for (const h of DIRECT_NO_PROXY) items.add(h);
	return [...items].join(",");
}

/**
 * 应用系统代理到进程环境变量（同时设置大小写，覆盖 undici/Bun fetch 与 curl/wget）。
 * 开启时优先用保存的 httpProxy；为空则从系统（readProxy）兜底读当前系统代理。
 * Bun 的 fetch 与 pi 子进程（继承 env）的 undici EnvHttpProxyAgent 读大写；
 * curl/wget 读小写 http_proxy/https_proxy。
 *
 * 无论开不开代理，env 始终写入本地中继地址（proxy-relay.ts），逻辑统一：
 * - 开代理：中继上游 = effective。上游连不上/超时时**直接失败并上报状态**（前端弹提示），
 *   不偷偷改走直连——开着代理的用户要的是代理，静默直连只会在超时后失败并掩盖真正原因。
 *   也不做冷却/熔断：每条请求都真的试一次上游，代理软件恢复后下一条立刻接上。
 * - 不开代理：中继上游 = 空，全部直连。
 * 开关代理只需改中继上游，存量/新建子进程 env 都不用变。
 * 中继启动失败时退化：开代理写上游地址（旧行为），不开代理删 env 直连。
 */
export async function applySystemProxy(
	file: string = SETTINGS_FILE,
	readProxy: () => string | Promise<string> = readSystemProxy,
): Promise<void> {
	const { useSystemProxy, httpProxy } = await loadProxySettings(file);
	const effective = useSystemProxy ? httpProxy || (await readProxy()) : "";
	let relayUrl: string | null = null;
	try {
		relayUrl = await ensureProxyRelay(effective);
	} catch (e) {
		console.warn(
			`[proxy] 中继启动失败，退化为旧行为: ${e instanceof Error ? e.message : String(e)}`,
		);
	}
	const envProxy = relayUrl ?? effective; // 中继不可用且 effective 为空 → "" → 删 env
	console.log(
		`[proxy] applySystemProxy: 上游=${effective || "(直连)"} → env 代理=${envProxy || "(清空)"}`,
	);
	if (envProxy) {
		process.env.HTTP_PROXY = envProxy;
		process.env.HTTPS_PROXY = envProxy;
		process.env.http_proxy = envProxy;
		process.env.https_proxy = envProxy;
		// 回环/内网地址绕过代理：env 代理指向本地中继，不设 NO_PROXY 时 pi 子进程连
		// 127.0.0.1 的 bridge 或内网服务的请求也走代理链路——上游代理异常时 agent_end 的
		// file-changes 上报会挂住，表现为对话回复完后仍长时间"思考中"。
		const noProxy = mergeNoProxy(process.env.NO_PROXY);
		process.env.NO_PROXY = noProxy;
		process.env.no_proxy = noProxy;
	} else {
		delete process.env.HTTP_PROXY;
		delete process.env.HTTPS_PROXY;
		delete process.env.http_proxy;
		delete process.env.https_proxy;
	}
}

/**
 * 计算当前实际生效的上游（空串 = 直连）。
 * 开代理时会读系统代理（macOS `scutil` / Windows 注册表 / Linux env）。
 */
export async function resolveEffectiveProxy(
	file: string = SETTINGS_FILE,
	readProxy: () => string | Promise<string> = readSystemProxy,
): Promise<string> {
	const { useSystemProxy, httpProxy } = await loadProxySettings(file);
	return useSystemProxy ? httpProxy || (await readProxy()) : "";
}

/**
 * 重读一次系统代理，变了才切换中继上游（未变不动：避免无谓地重置中继状态与告警去重）。
 * 读值变化做 1s 复读确认：确认时仍一致才真正切换——代理软件异常时常反复写/清系统
 * 代理注册项，不确认会让上游在「直连↔代理」间抖动，反复重置中继的告警去重防线，
 * 前端「连接失败」提示就会重复弹（报障根因之一）。用户显式保存设置走 applySystemProxy，
 * 不经过这里，立即生效不受影响。返回是否检测到了上游变化（进入确认流程）。
 */
const PROXY_REFRESH_CONFIRM_MS = 1000;
let refreshConfirmTimer: ReturnType<typeof setTimeout> | null = null;

/** 撤销挂起的复读确认（watcher 停止时；测试防跨测试触发也用） */
export function cancelProxyRefreshConfirm(): void {
	if (refreshConfirmTimer) {
		clearTimeout(refreshConfirmTimer);
		refreshConfirmTimer = null;
	}
}

export async function refreshSystemProxy(
	file: string = SETTINGS_FILE,
	readProxy: () => string | Promise<string> = readSystemProxy,
): Promise<boolean> {
	const next = await resolveEffectiveProxy(file, readProxy);
	if (normalizeUpstreamKey(next) === getProxyUpstreamKey()) return false;
	// 读值变了：1s 后复读确认，仍一致才切换；不一致说明还在抖，等下轮巡检
	if (refreshConfirmTimer) clearTimeout(refreshConfirmTimer);
	refreshConfirmTimer = setTimeout(() => {
		refreshConfirmTimer = null;
		void (async () => {
			const confirmed = await resolveEffectiveProxy(file, readProxy);
			if (normalizeUpstreamKey(confirmed) !== normalizeUpstreamKey(next)) return;
			const relayUrl = await ensureProxyRelay(confirmed);
			// env 始终指向中继，上游变了不用改 env；这里只记一行便于排障
			console.log(
				`[proxy] 检测到系统代理变化 → 上游=${confirmed || "(直连)"}（中继 ${relayUrl}）`,
			);
		})().catch((e) => {
			console.warn("[proxy] 确认系统代理变化失败:", e);
		});
	}, PROXY_REFRESH_CONFIRM_MS);
	return true;
}

/**
 * 上游连接失败时触发的重读（节流 minGapMs：失败可能每秒数十次，
 * 不节流会不停 spawn `scutil` / `reg query`）。
 */
let lastFailureRefreshAt = 0;
export async function refreshSystemProxyOnFailure(
	file: string = SETTINGS_FILE,
	readProxy: () => string | Promise<string> = readSystemProxy,
	minGapMs = 2000,
): Promise<void> {
	const now = Date.now();
	if (now - lastFailureRefreshAt < minGapMs) return;
	lastFailureRefreshAt = now;
	await refreshSystemProxy(file, readProxy).catch(() => {});
}

/** 只有测试需要重置节流窗口 */
export function resetProxyFailureThrottleForTest(): void {
	lastFailureRefreshAt = 0;
}

let proxyWatchTimer: ReturnType<typeof setInterval> | null = null;

/**
 * 定时重读系统代理（默认 5s）：用户在系统/代理软件里开关或换端口，
 * 内核能自己跟上，不用重启。返回停止函数（幂等）。
 */
export function startSystemProxyWatcher(
	intervalMs = 5000,
	readProxy: () => string | Promise<string> = readSystemProxy,
	file: string = SETTINGS_FILE,
): () => void {
	if (proxyWatchTimer) return () => {};
	proxyWatchTimer = setInterval(() => {
		void refreshSystemProxy(file, readProxy).catch((e) => {
			console.warn("[proxy] 定时刷新系统代理失败:", e);
		});
	}, intervalMs);
	// 不因这个定时器阻止进程退出
	(proxyWatchTimer as unknown as { unref?: () => void }).unref?.();
	return () => {
		if (!proxyWatchTimer) return;
		clearInterval(proxyWatchTimer);
		proxyWatchTimer = null;
		// 巡检停了，挂起的复读确认也一并撤销（否则停表后还会落地一次切换）
		cancelProxyRefreshConfirm();
	};
}

/** 产物分享默认配置（未配置时：无 token + 默认渠道 edgeone + 无自定义域名 + 无 accountId） */
export const SHARE_DEFAULTS = {
	token: "",
	channel: "edgeone" as "edgeone" | "cloudflare",
	customDomain: "",
	accountId: "",
	spaces: [] as ShareSpace[],
} as const;

/** 分享空间（仅 cloudflare 渠道语义）：一个空间 = 一个独立 Cloudflare Pages 项目。
 *  内置默认空间（id "default"、项目名 wapi-shares）代码内置不存列表，见 share/spaces.ts。 */
export interface ShareSpace {
	/** 短随机 id（8 位 hex）；内置默认空间固定 "default" */
	id: string;
	/** 显示名（设置页/分享弹窗展示） */
	name: string;
	/** 对应的 CF Pages 项目名（部署目标） */
	projectName: string;
	createdAt: number;
}

export interface ShareSettings {
	token: string;
	channel: "edgeone" | "cloudflare";
	/** 自定义加速域名（可选）；空 = 用项目预设域名。
	 *  TODO 空间级域名（每空间绑定独立域名）列为后续需求，当前保持渠道级全局。 */
	customDomain: string;
	/** Cloudflare Pages 账号 ID（channel=cloudflare 时使用）；空 = 未配置 */
	accountId?: string;
	/** 用户自定义分享空间列表（仅 cloudflare 渠道语义；默认空间不入列表） */
	spaces?: ShareSpace[];
}

/** 读取产物分享配置；字段缺失逐项回退默认值 */
export async function loadShareSettings(
	file: string = SETTINGS_FILE,
): Promise<ShareSettings> {
	const raw = (await readSettingsJson(file)).share ?? {};
	return {
		token: raw.token ?? SHARE_DEFAULTS.token,
		channel: raw.channel ?? SHARE_DEFAULTS.channel,
		customDomain: raw.customDomain ?? SHARE_DEFAULTS.customDomain,
		accountId: raw.accountId ?? SHARE_DEFAULTS.accountId,
		spaces: Array.isArray(raw.spaces) ? raw.spaces : [],
	};
}

/** 保存产物分享配置（read-modify-write）。token 传空串或缺省（undefined）时保留已保存值：
 * 前端编辑自定义域名等字段时不会把 token 冲掉。spaces 未传（undefined）时同样保留：
 * 前端保存设置不携带空间列表，避免冲掉空间 CRUD 维护的映射；显式传数组（含空）则覆盖。 */
export async function saveShareSettings(
	share: ShareSettings,
	file: string = SETTINGS_FILE,
): Promise<ShareSettings> {
	const settings = await readSettingsJson(file);
	const prevToken = settings.share?.token ?? "";
	const next: ShareSettings = {
		token: share.token ? share.token : prevToken,
		channel: share.channel ?? SHARE_DEFAULTS.channel,
		customDomain: share.customDomain ?? SHARE_DEFAULTS.customDomain,
		accountId: share.accountId ?? SHARE_DEFAULTS.accountId,
		spaces: share.spaces ?? settings.share?.spaces ?? [],
	};
	settings.share = next;
	await writeSettingsJson(file, settings);
	return next;
}

export interface WebSearchSettings {
	/** 网页搜索（wa_web_search 工具）开关 */
	searchEnabled: boolean;
	/** 网页抓取（wa_fetch_content 工具）开关 */
	fetchEnabled: boolean;
	/** 供应商：bing（默认，免 Key 免费，搜索/抓取均本地）/ deepseek / bigmodel */
	provider: WebSearchProvider;
	/** DeepSeek API Key（搜索/抓取共用，Bearer 鉴权） */
	apiKey: string;
	/** 智谱 BigModel API Key（搜索/抓取共用，Bearer 鉴权） */
	apiKeyBigmodel: string;
}

export type WebSearchProvider = "deepseek" | "bigmodel" | "bing";

/** 互联网搜索默认值：供应商 bing、双开关默认开启（与 pi-web-access 时代「工具一直可用」一致），
 *  未配 key 时工具调用返回引导配置的错误文案，不影响会话其余部分。 */
export const WEB_SEARCH_DEFAULTS: WebSearchSettings = {
	provider: "bing",
	searchEnabled: true,
	fetchEnabled: true,
	apiKey: "",
	apiKeyBigmodel: "",
};

const WEB_SEARCH_PROVIDERS: readonly WebSearchProvider[] = [
	"deepseek",
	"bigmodel",
	"bing",
];

/** 读取互联网搜索配置；字段缺失逐项回退默认值。
 *  供应商值非法时回退 bing；旧版本 apiKey 直接作为 deepseek key 沿用（字段同名无需迁移）。 */
export async function loadWebSearchSettings(
	file: string = SETTINGS_FILE,
): Promise<WebSearchSettings> {
	const raw = (await readSettingsJson(file)).webSearch ?? {};
	const provider = WEB_SEARCH_PROVIDERS.includes(raw.provider as WebSearchProvider)
		? (raw.provider as WebSearchProvider)
		: WEB_SEARCH_DEFAULTS.provider;
	return {
		provider,
		searchEnabled: raw.searchEnabled ?? WEB_SEARCH_DEFAULTS.searchEnabled,
		fetchEnabled: raw.fetchEnabled ?? WEB_SEARCH_DEFAULTS.fetchEnabled,
		apiKey: raw.apiKey ?? "",
		apiKeyBigmodel: raw.apiKeyBigmodel ?? "",
	};
}

/** 保存互联网搜索配置（read-modify-write）。apiKey/apiKeyBigmodel 传空串或缺省（undefined）时
 *  保留已保存值：前端编辑开关/切换供应商时不会把 key 冲掉（对齐 share token 语义）。 */
export async function saveWebSearchSettings(
	webSearch: Partial<WebSearchSettings>,
	file: string = SETTINGS_FILE,
): Promise<WebSearchSettings> {
	const settings = await readSettingsJson(file);
	const provider =
		webSearch.provider &&
		WEB_SEARCH_PROVIDERS.includes(webSearch.provider)
			? webSearch.provider
			: (settings.webSearch?.provider as WebSearchProvider | undefined) ??
				WEB_SEARCH_DEFAULTS.provider;
	const next: WebSearchSettings = {
		provider,
		searchEnabled: webSearch.searchEnabled ?? WEB_SEARCH_DEFAULTS.searchEnabled,
		fetchEnabled: webSearch.fetchEnabled ?? WEB_SEARCH_DEFAULTS.fetchEnabled,
		apiKey: webSearch.apiKey ? webSearch.apiKey : (settings.webSearch?.apiKey ?? ""),
		apiKeyBigmodel: webSearch.apiKeyBigmodel
			? webSearch.apiKeyBigmodel
			: (settings.webSearch?.apiKeyBigmodel ?? ""),
	};
	settings.webSearch = next;
	await writeSettingsJson(file, settings);
	return next;
}

/**
 * Windows **无 bash** 时的默认内置工具清单（settings.json.defaultTools）：
 * 回退 pi >= 0.84.3 的 powershell 工具（Windows 自带，零外部依赖）。
 * 装了 Git Bash / Cygwin / MSYS2 / WSL 的机器走 UNIX_DEFAULT_TOOLS（bash），
 * 判定见 shell-detect.ts（探测顺序与 pi 引擎一致）。
 */
export const WINDOWS_DEFAULT_TOOLS = [
	"read",
	"powershell",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
];

/**
 * macOS / Linux 会话的默认内置工具清单（settings.json.defaultTools）。
 * 背景：pi 引擎的默认激活集只有 read/bash/edit/write，grep/find/ls 虽在注册表
 * 但不激活——wa-pi 的产品语义是内置工具全放行，故用 defaultTools 替换默认
 * 激活集（pi 侧语义：--tools 未传时替换内置默认，不生成硬白名单，扩展/MCP
 * 工具仍全放行，与排除式放行设计兼容）。
 */
export const UNIX_DEFAULT_TOOLS = [
	"read",
	"bash",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
];

/**
 * 旧版（defaultTools 仅做 Windows powershell 平台适配时代）自动写入的清单。
 * 存量升级判断用：磁盘值恰等于此清单 → 视为旧版自动写入而非用户自定义，
 * 启动时升级到当前平台新清单；其他非空值一律视为用户自定义，不覆盖。
 */
export const LEGACY_WINDOWS_DEFAULT_TOOLS = [
	"read",
	"powershell",
	"edit",
	"write",
];

/** 平台对应的默认内置工具清单 */
export function defaultToolsForPlatform(
	platform: string = process.platform,
	bashAvailable?: boolean,
): string[] {
	if (platform !== "win32") return [...UNIX_DEFAULT_TOOLS];
	// 未显式传入时按本机探测：Windows 有 bash 就用 bash（与 macOS/Linux 同清单）
	const available = bashAvailable ?? isBashAvailable();
	return available ? [...UNIX_DEFAULT_TOOLS] : [...WINDOWS_DEFAULT_TOOLS];
}

/**
 * 读取 settings.json.defaultTools（pi 引擎内置工具的初始激活集）。
 * 未配置或格式非法返回 undefined。
 */
export async function loadDefaultTools(
	file: string = SETTINGS_FILE,
): Promise<string[] | undefined> {
	const raw = await readSettingsJson(file);
	const v = raw.defaultTools;
	return Array.isArray(v) && v.every((t) => typeof t === "string")
		? (v as string[])
		: undefined;
}

/** 写入 settings.json.defaultTools（read-modify-write 保留其他字段）。 */
export async function saveDefaultTools(
	tools: string[],
	file: string = SETTINGS_FILE,
): Promise<void> {
	const settings = await readSettingsJson(file);
	settings.defaultTools = tools;
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, JSON.stringify(settings, null, 2), "utf8");
}

const stringListEquals = (a: string[], b: string[]): boolean =>
	a.length === b.length && a.every((t, i) => t === b[i]);

/** 读取 settings.json.shellPath（pi 引擎的 bash 可执行文件覆盖项）。 */
export async function loadShellPath(
	file: string = SETTINGS_FILE,
): Promise<string | undefined> {
	const raw = await readSettingsJson(file);
	const v = raw.shellPath;
	return typeof v === "string" && v.trim() ? v : undefined;
}

/**
 * 写入 settings.json.shellPath（read-modify-write 保留其他字段）。
 * 为什么需要它：pi 引擎自己只认 ProgramFiles 两处 + PATH，而我们的探测还会看
 * 注册表 InstallPath、%LOCALAPPDATA%\Programs、C:\msys64 等位置——探测命中的
 * 路径必须通过 shellPath 告诉引擎，否则会出现「我们默认启用 bash、引擎找不到」。
 */
export async function saveShellPath(
	shellPath: string,
	file: string = SETTINGS_FILE,
): Promise<void> {
	const settings = await readSettingsJson(file);
	settings.shellPath = shellPath;
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, JSON.stringify(settings, null, 2), "utf8");
}

/**
 * 启动守卫：把探测到的 bash 路径写进 settings.json.shellPath。
 * - 非 Windows 不写：POSIX 的 shell 解析（/bin/bash → PATH → sh）由引擎负责。
 * - 未探测到 bash 不写：命令工具走 powershell，shellPath 无意义。
 * - 用户已手写 shellPath → 不覆盖（尊重显式配置）。
 * - 已是同值 → 幂等 kept。
 */
export async function ensureShellPath(
	detected: string | null = null,
	file: string = SETTINGS_FILE,
	platform: string = process.platform,
): Promise<"written" | "kept"> {
	if (platform !== "win32" || !detected) return "kept";
	const current = await loadShellPath(file);
	if (current !== undefined) return "kept";
	await saveShellPath(detected, file);
	return "written";
}

/**
 * 启动守卫：把 settings.json.defaultTools 对齐到当前「平台 + bash 探测」应得的清单。
 * - 未配置 → 写入（written）：新装/从未写过。
 * - 磁盘值恰为任一「自动写入过的清单」（旧版 4 项 / powershell 版 / bash 版）→
 *   按当前判定重算（upgraded，含 Windows 装上或卸掉 Git Bash 后清单翻转）。
 * - 其他非空值（用户自定义）→ 不动（kept）：尊重手工配置，幂等。
 */
export async function ensureDefaultTools(
	file: string = SETTINGS_FILE,
	platform: string = process.platform,
	bashAvailable?: boolean,
): Promise<"written" | "upgraded" | "kept"> {
	const desired = defaultToolsForPlatform(platform, bashAvailable);
	const current = await loadDefaultTools(file);
	if (current === undefined) {
		await saveDefaultTools(desired, file);
		return "written";
	}
	const autoWritten = [
		LEGACY_WINDOWS_DEFAULT_TOOLS,
		WINDOWS_DEFAULT_TOOLS,
		UNIX_DEFAULT_TOOLS,
	];
	if (autoWritten.some((list) => stringListEquals(current, list))) {
		if (stringListEquals(current, desired)) return "kept";
		await saveDefaultTools(desired, file);
		return "upgraded";
	}
	return "kept";
}

// ---------------------------------------------------------------------------
// 知识库深度重排（rerank）开关：默认关闭，开启后由设置页显式触发模型下载。
// ---------------------------------------------------------------------------

export interface KnowledgeRerankSettings {
	enabled: boolean;
}

/** 读取 rerank 开关（缺省关闭） */
export async function loadKnowledgeRerankSettings(
	file: string = SETTINGS_FILE,
): Promise<KnowledgeRerankSettings> {
	const raw = (await readSettingsJson(file)).knowledgeRerank as
		| { enabled?: unknown }
		| undefined;
	return { enabled: raw?.enabled === true };
}

/** 保存 rerank 开关（read-modify-write，保留其他字段） */
export async function saveKnowledgeRerankSettings(
	settings: KnowledgeRerankSettings,
	file: string = SETTINGS_FILE,
): Promise<KnowledgeRerankSettings> {
	const current = await readSettingsJson(file);
	current.knowledgeRerank = { enabled: settings.enabled === true };
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, JSON.stringify(current, null, 2), "utf8");
	return { enabled: current.knowledgeRerank.enabled === true };
}
