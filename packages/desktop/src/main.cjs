// Electron main：启动页(splash) + kernel sidecar + BrowserWindow + 生命周期 + 退出清理。
const {
	app,
	BrowserWindow,
	WebContentsView,
	Menu,
	session,
	desktopCapturer,
	ipcMain,
	nativeTheme,
	dialog,
	shell,
	screen,
	crashReporter,
} = require("electron");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { spawnSync, execFile } = require("node:child_process");
const { createLogger } = require("./util/log.cjs");
const { gpuSwitchesFor } = require("./util/gpu-switches.cjs");
const { summarizeGpuStatus } = require("./util/gpu-status.cjs");
const { wireModKeyRelay } = require("./modkey-relay.cjs");
const { createStartupTimeline } = require("./util/startup-timeline.cjs");
const {
	decideRendererRecovery,
} = require("./util/renderer-recovery.cjs");
const { createRateGate } = require("./util/renderer-log.cjs");

// 启动时间线：定位「进程启动 → 主窗口首帧」各阶段耗时。
// 以前这段（尤其是「内核就绪 → 首帧」）没有任何埋点，两个平台报的「启动页空白/
// 进度条卡住/很久才出界面」因此无法定位。日志里搜 [startup] 即可看到全量时间线。
const startup = createStartupTimeline();
// Electron 进程创建 → 主进程模块开始执行的间隔（拿不到时记 0）
const BOOT_OFFSET_MS =
	typeof process.getCreationTime === "function" && process.getCreationTime()
		? Date.now() - process.getCreationTime()
		: 0;
const {
	isPortInUse,
	killPortOccupants,
	waitPortReleased,
} = require("./util/port.cjs");
const {
	registerProcess,
	unregisterProcess,
	sweepRegistry,
	sweepRegistryAsync,
} = require("./util/process-registry.cjs");
const { attemptSelfHeal } = require("./util/startup-heal.cjs");
const { switchPortAndRelaunch } = require("./util/port-switch.cjs");

// 与 kernel 侧 WA_PI_DIR 一致（~/.pi/agent，env 可覆盖）：
const WA_PI_DIR =
	process.env.WA_PI_DIR || path.join(os.homedir(), ".pi", "agent");
const log = createLogger(path.join(WA_PI_DIR, "logs", "desktop.log"));

// ── 崩溃现场采集（2026-12-10 主窗口白屏事故后补）──────────────────────────────
// 事故复盘：渲染进程 native 崩溃（SIGSEGV / EXC_BAD_ACCESS at 0x8），主进程日志只有
// `render-process-gone` 一行，系统 .ips 里 Electron Framework 已 strip、符号不可用，
// 前端 JS 侧一行线索都没有，只能停在「知道崩了、不知道为什么」。
// 这里做两件事补现场：
// ① crashpad 本地收集 minidump（uploadToServer:false 不上传、compress:false 便于离线读取），
//    路径在 app.getPath("crashDumps")，可用 Electron 官方 symbols 符号化；
// ② 把渲染进程的 console.error / console.warn（含未捕获异常与未处理 Promise 拒绝，
//    Chromium 会把它们都打到 console）转发进 desktop.log，崩溃前最后几行因此可读。
// 启动失败一律不影响主流程（crashReporter 在部分环境不可用）。
try {
	crashReporter.start({
		productName: "WA PI Agent",
		companyName: "wa-pi",
		uploadToServer: false,
		compress: false,
	});
} catch (e) {
	log.error("[crash] crashReporter 启动失败（跳过）", e);
}

// 渲染进程 console 转发：只收 error/warning（info/debug 量大且无诊断价值，会打穿 10MB 轮转）。
// 限流闸门见 util/renderer-log.cjs（每秒 30 条，超出丢弃并在下一条补记丢弃数）。
const rendererLogGate = createRateGate({ maxPerSec: 30 });
function relayRendererConsole(detail) {
	try {
		const level = detail?.level;
		if (level !== "error" && level !== "warning") return;
		const ticket = rendererLogGate.take();
		if (ticket.flushedDropped > 0) {
			log.info(`[renderer] （上一秒限流丢弃 ${ticket.flushedDropped} 条）`);
		}
		if (!ticket.allowed) return;
		// sourceId 形如 http://127.0.0.1:9778/assets/index-xxx.js —— 去掉本机来源前缀留文件名
		const source = String(detail?.sourceId || "")
			.replace(/^https?:\/\/127\.0\.0\.1:\d+/, "")
			.replace(/^https?:\/\/localhost:\d+/, "");
		const where = source ? ` @${source}:${Number(detail?.lineNumber) || 0}` : "";
		const text = String(detail?.message || "").slice(0, 4000);
		if (level === "error") log.error(`[renderer] ERROR ${text}${where}`);
		else log.info(`[renderer] WARN ${text}${where}`);
	} catch {
		// 日志通道自身不能影响渲染进程
	}
}

// 语言来源：桌面主进程不经过 react-i18next（desktop 无它），且启动进度窗早于前端挂载，
// 不能依赖前端传语言。用 Electron app.getLocale() 定模块级 LOCALE，内联最简 zh/en 文案字典 + t()。
// ⚠️ app.getLocale() 必须在 app ready 之后调用才返回真实系统 locale——ready 前（模块顶层）
// 返回空串（Electron 43 实测：before=""，after="zh-CN"）。曾因在模块顶层求值得到空串 →
// LOCALE 恒为 "en" → 中文 mac 打包版首启 splash/进度文案显示英文。故此处仅以 zh 占位，
// whenReady 开头（任何 splash/t() 使用之前）重算真实值。
let LOCALE = "zh";
// 启动进度 / 面向用户文案字典（zh/en 各一份，key 覆盖 main.cjs 全部透过 setProgress 面向用户的文案）。
const MSG = {
	zh: {
		initializing: "正在初始化…",
		noPort: "未找到可用端口，请检查网络或重启电脑后再试。",
		portOccupiedAutoSwitch: "检测到端口占用，自动换端口启动…",
		portOccupiedAutoCleanup: "检测到端口占用，正在自动清理…",
		detectingNode: "正在检测 Node.js…",
		preparingDeps: "正在准备依赖…",
		downloadingDeps: "正在下载依赖…",
		startingKernel: "正在启动内核…",
		loadingInterface: "正在加载界面…",
		ready: "就绪",
		depsInstallFailed: "依赖安装失败，请检查网络后重启",
		kernelStartFailed: "内核启动失败",
		depsInstallFailedTitle: "内核依赖安装失败",
		depsInstallFailedDesc:
			"已自动重试多次。请检查网络连接后点击重试；若反复失败，可能是网络无法访问依赖源（npmmirror / npmjs），请切换网络后重试。",
		retry: "重试",
		quit: "退出",
		restarting: "重启中…",
	},
	en: {
		initializing: "Initializing…",
		noPort:
			"No available port found. Check your network or restart and try again.",
		portOccupiedAutoSwitch: "Port in use — switching to a free port…",
		portOccupiedAutoCleanup: "Port in use — cleaning up automatically…",
		detectingNode: "Checking for Node.js…",
		preparingDeps: "Preparing dependencies…",
		downloadingDeps: "Downloading dependencies…",
		startingKernel: "Starting kernel…",
		loadingInterface: "Loading interface…",
		ready: "Ready",
		depsInstallFailed:
			"Dependency installation failed. Check your network and restart",
		kernelStartFailed: "Kernel failed to start",
		depsInstallFailedTitle: "Kernel dependency installation failed",
		depsInstallFailedDesc:
			"Automatically retried multiple times. Check your network connection and click Retry; if it keeps failing, the network may be unable to reach the dependency sources (npmmirror / npmjs). Switch networks and try again.",
		retry: "Retry",
		quit: "Quit",
		restarting: "Restarting…",
	},
};
const t = (k) => MSG[LOCALE][k] ?? MSG.zh[k];

// 进程登记簿（G）：kernel 启动登记 / 退出自删 / 启动清扫，全程依赖注入便于测试
const registryOpts = {
	fs,
	spawnSync,
	// 启动路径的异步清扫用 execFile（Windows 上 powershell 冷启 + 杀软挂钩实测 ~1s/次，
	// spawnSync 会把主线程与启动页一起冻住）；退出/升级前的同步清扫仍用 spawnSync。
	execFile,
	now: () => Date.now(),
	waPiDir: WA_PI_DIR,
	log: (m) => log.info(m),
};

// 与前端 --canvas 对齐：主窗口/启动页用同色底，消除首帧白屏闪烁
const CANVAS_BG = "#F5F5F7";
const BRAND_GREEN = "#4BA26F";

// Windows「跟随系统」要跟的是「系统模式」（SystemUsesLightTheme，任务栏/开始菜单），
// 而 prefers-color-scheme 默认跟「应用模式」（AppsUseLightTheme）。不依赖 Electron 的
// shouldUseDarkColorsForSystemIntegratedUI（首次更新前回退成应用模式；Electron 39–44 在
// updated 后返回错误/过期值 electron#52308；45+ themeSource 被覆盖时不再发 updated PR #54595），
// 直接读注册表，并只在检测到变化时改 themeSource 驱动渲染层 prefers-color-scheme。
// macOS/Linux 无系统/应用之分，保持默认 themeSource='system' 原生跟随（不启动本同步）。
const {
	WM_SETTINGCHANGE,
	WM_THEMECHANGED,
	readWindowsSystemTheme,
} = require("./util/win-system-theme.cjs");
const WIN_THEME_DEBOUNCE_MS = 120;
let winThemeTarget = null;
let winThemeDebounceTimer = null;
async function syncWindowsSystemTheme() {
	if (process.platform !== "win32") return;
	const theme = await readWindowsSystemTheme();
	if (!theme || theme === winThemeTarget) return;
	winThemeTarget = theme;
	if (nativeTheme.themeSource !== theme) nativeTheme.themeSource = theme;
}
// 一次系统变更会广播给多个窗口、多条消息（SETTINGCHANGE + THEMECHANGED + updated）——
// 合并 120ms 后再读一次注册表，避免重复起 reg.exe。
function scheduleWindowsSystemThemeSync() {
	if (process.platform !== "win32") return;
	if (winThemeDebounceTimer) clearTimeout(winThemeDebounceTimer);
	winThemeDebounceTimer = setTimeout(() => {
		winThemeDebounceTimer = null;
		void syncWindowsSystemTheme();
	}, WIN_THEME_DEBOUNCE_MS);
	winThemeDebounceTimer.unref?.();
}
function startWindowsSystemThemeSync() {
	if (process.platform !== "win32") return;
	void syncWindowsSystemTheme();
	// 系统主题/任务栏模式变化时 Windows 向顶层窗口广播 WM_SETTINGCHANGE（ImmersiveColorSet）
	// 与 WM_THEMECHANGED：直接在窗口 WndProc 上接（Electron hookWindowMessage，Windows 专用），
	// 纯事件驱动、不轮询，也不依赖 themeSource 被覆盖后 Electron 45+ 不再发的 updated。
	// updated 与窗口重新获得焦点仅作零开销的补充兜底（窗口消息漏收时补读一次）。
	app.on("browser-window-created", (_event, win) => {
		for (const message of [WM_SETTINGCHANGE, WM_THEMECHANGED]) {
			try {
				win.hookWindowMessage(message, scheduleWindowsSystemThemeSync);
			} catch {}
		}
	});
	nativeTheme.on("updated", scheduleWindowsSystemThemeSync);
	app.on("browser-window-focus", scheduleWindowsSystemThemeSync);
}

let splashWindow = null;
let mainWindow = null;
// 预览独立窗口（浮动模式的承载窗口）：单例，主窗口收起时同步隐藏
let previewWindow = null;
// 浮动预览窗首帧 ready 时是否显示：正常开窗为 true；以最小化态重建（会话切回，
// store.minimized=true 随 open payload 下发）为 false——保持隐藏，气泡可点恢复。
// ready 消费一次后复位 true，之后的显示/隐藏由 previewwin:cmd 的 restore/hide 驱动。
let previewReadyShowPending = true;
// 文件预览独立窗口：单例，与 html 预览窗口（previewWindow）并存互不干扰；
// ready 后显示的 pending 门控同款口径（本期无最小化，开窗即待显示）。
let filePreviewWindow = null;
let filePreviewReadyShowPending = true;
// 文件窗口 ready 超时兕底：窗口显示唯一入口是渲染层首帧 ready，loadURL "成功"但
// 前端 JS 未跑到 ready（崩溃/白屏）时 did-fail-load 不触发；不兕底则单例变量已赋值，
// 之后每次双击都命中单例分支，重启前永久失效。timer 非 null = 尚未 ready；
// ready 消费后清除，closed 时也清（防泄漏）。
const FILE_PREVIEW_READY_TIMEOUT_MS = 15000;
let filePreviewReadyTimer = null;
// 桌面宠物窗口（呱呱）：透明无边框单例，由「外观 → 桌面宠物」开关控制；主窗口收起时不跟随隐藏
let petWindow = null;
let sidecar = null;
// 当前已登记进进程登记簿的 kernel pid（respawn 换 pid 时跟着换，退出时按它注销）
let registeredKernelPid = null;
let isQuitting = false;
let isUpdating = false;
let trayInstance = null;

/**
 * 预览 iframe 被站点拒绝嵌入（X-Frame-Options / CSP frame-ancestors）时，Chromium 在该子帧报
 * net::ERR_BLOCKED_BY_RESPONSE（-27）。渲染层拿不到任何可用信号：跨源读不到 iframe 内容，
 * 父文档也收不到 securitypolicyviolation（实测），故在主进程侧接管——转告主窗口，
 * 由渲染层自动改用应用内外链子窗口（真窗口、顶级导航，不受 frame-ancestors 约束）打开。
 * 定义在模块级：主窗口（分屏/全屏内嵌）与独立预览窗口（浮动）两处都要接线。
 */
const wirePreviewBlocked = (wc) => {
	wc.on(
		"did-fail-load",
		(_event, errorCode, _desc, validatedURL, isMainFrame) => {
			if (isMainFrame) return; // 主 frame 失败属导航问题，非「站点禁止被嵌入」
			if (errorCode !== -27) return; // -27 = ERR_BLOCKED_BY_RESPONSE
			if (!mainWindow || mainWindow.isDestroyed()) return;
			mainWindow.webContents.send("previewwin:event", {
				type: "blocked",
				url: String(validatedURL || ""),
			});
		},
	);
};
// kernel 固定端口：端口变化会导致前端 IndexedDB origin 改变（跨 origin 数据不可见）。
// 换端口启动时通过命令行参数 --wa-pi-port 传递新端口（Windows 上 app.relaunch 的 env 替换不可靠），
// 但 Windows packaged 应用 app.relaunch 的 args 也可能丢失（Electron #33686）——临时文件兑底。
// 不持久化：临时文件读取后即删除，下次启动回到默认端口。
// 优先级：临时文件(.switch-port，一次性) > --wa-pi-port 参数 > WA_PI_WS_PORT 环境变量 > 默认 9778。
// 前端无需适配：API/SSE 走相对路径，自动跟随 loadURL 的端口。
const SWITCH_PORT_FILE = path.join(WA_PI_DIR, ".switch-port");
function readSwitchPort() {
	try {
		const n = Number(fs.readFileSync(SWITCH_PORT_FILE, "utf8").trim());
		fs.unlinkSync(SWITCH_PORT_FILE); // 一次性：读取后删除，下次启动回到默认
		return Number.isFinite(n) && n > 0 ? n : null;
	} catch {
		return null;
	}
}
function writeSwitchPort(port) {
	try {
		fs.writeFileSync(SWITCH_PORT_FILE, String(port), "utf8");
	} catch (e) {
		console.error("[switch-port] 写入失败", e);
	}
}
const SWITCH_PORT = readSwitchPort();
const PORT_ARG = process.argv.find((a) => a.startsWith("--wa-pi-port="));
function resolveFixedPort() {
	if (SWITCH_PORT) return SWITCH_PORT;
	if (PORT_ARG) {
		const n = Number(PORT_ARG.split("=")[1]);
		if (n > 0) return n;
	}
	const envPort = Number(process.env.WA_PI_WS_PORT);
	if (envPort > 0) return envPort;
	return 9778;
}
const FIXED_PORT = resolveFixedPort();

// 自动换端口启动：自愈失败/清理失败时静默找下一个可用端口并 relaunch，不打扰用户。
// 找不到可用端口返回 false（调用方决定提示文案）。依赖注入见 switchPortAndRelaunch。
async function autoSwitchPortAndRelaunch() {
	const { findAvailablePort } = require("./util/port.cjs");
	return switchPortAndRelaunch(FIXED_PORT, {
		findAvailablePort,
		writeSwitchPort,
		relaunch: (opts) => app.relaunch(opts),
		exit: (code) => app.exit(code),
		argv: process.argv.slice(1),
		env: process.env,
		log: (m) => log.info(m),
	});
}
// 内核是否就绪（mainWindow 是否已加载真实页面）。未就绪时点托盘/Dock 应聚焦启动页，而非弹出空白主窗口。
let kernelReady = false;
// 上次关闭时是最大化 → 待 revealMainWindow 显窗时再 maximize（不得对隐藏窗口 maximize，见 createWindow）
let pendingMaximizedRestore = false;
// 主进程启动更新检查（setupUpdater 返回）：显窗时若上次检查失败则立即补查，见 revealMainWindow
let startupCheck = null;

// 启动页 HTML：logo 内联成 base64（规避 file:// 与 asar 路径差异），整页走 data: URL 即时渲染、不闪屏。
function buildSplashURL() {
	const logoPath = path.join(__dirname, "assets", "icon.png");
	const logoB64 = fs.existsSync(logoPath)
		? fs.readFileSync(logoPath).toString("base64")
		: "";
	const { buildSplashHTML } = require("./util/splash-html.cjs");
	const html = buildSplashHTML({
		logoB64,
		canvasBg: CANVAS_BG,
		brandGreen: BRAND_GREEN,
		locale: LOCALE,
	});
	return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
function createSplash() {
	splashWindow = new BrowserWindow({
		width: 360,
		height: 440,
		frame: false,
		resizable: false,
		minimizable: false,
		maximizable: false,
		fullscreenable: false,
		backgroundColor: CANVAS_BG,
		icon: path.join(__dirname, "assets", "icon.ico"),
		show: true, // 立即显示：内核首启被 Defender 扫描可能数分钟，这几分钟用户要看到进度而非白屏
		// sandbox:false：preload 需 require('electron').clipboard 注入 waPiClipboard（sandbox 下该模块不在白名单，会导致复制失效）
		webPreferences: {
			nodeIntegration: false,
			contextIsolation: true,
			sandbox: false,
			preload: path.join(__dirname, "preload.cjs"),
		},
	});
	splashWindow.loadURL(buildSplashURL());
	// 启动页自身的时间线：did-finish-load 只说明 HTML 解析完，用户真正看到的是首帧合成。
	// 两者分开打点，才能区分「启动页加载慢」与「加载完了却不出帧」（GPU 合成退化的特征）。
	splashWindow.webContents.once("did-finish-load", () => {
		startup.mark("splashLoaded");
		splashWindow?.webContents
			?.executeJavaScript(
				"new Promise(r=>requestAnimationFrame(()=>r(Math.round(performance.now()))))",
			)
			.then(() => startup.mark("splashFirstFrame"))
			.catch(() => {});
	});
	// 启动页自身的诊断：卡住/白屏时至少有痕迹（此前完全静默）
	splashWindow.webContents.on("unresponsive", () =>
		log.error("[startup] 启动页渲染进程无响应（窗口卡死）"),
	);
	splashWindow.webContents.on("render-process-gone", (_e, d) =>
		log.error(`[startup] 启动页渲染进程退出: ${JSON.stringify(d)}`),
	);
	splashWindow.on("closed", () => {
		splashWindow = null;
	});
}

// packaged 下运行时只有 WaPiKernel（bun --compile 编译产物，BUN_BE_BUN=1 时充当 bun CLI），
// PATH 上缺少 node/npm/bun/npx。动态插件可能需要 bun 来装 npm 包，装好的 bin 脚本 shebang
// 又需要 node。因此在 WA_PI_DIR/bin 下创建 bun / node 符号链接指向 WaPiKernel，
// findSystemNode + ensureRuntimeBinLinks 已提取到 ./util/runtime-bin.cjs（可独立测试）

// 更新启动页进度条与文案（p<0 表示错误态：文案红色）
function setProgress(pct, text, isError = false) {
	if (!splashWindow || splashWindow.isDestroyed()) return;
	const p = isError ? -1 : pct;
	splashWindow.webContents
		.executeJavaScript(
			`window.__setProgress&&window.__setProgress(${p},${JSON.stringify(text || "")})`,
		)
		.catch(() => {});
}

// ── 主窗口状态持久化（位置/大小/最大化）─────────────────────
// 更新重启（quitAndInstall → 安装器拉起新壳）与彻底退出再打开是进程真实退出的少数场景，
// 此前 createWindow 硬编码 1280x860，窗口位置每次都回默认（用户报告：更新后窗口状态丢失）。
// 平时关窗只是 hide 到托盘、进程常驻，缺口不易暴露。这里在 close 时把「正常态 bounds +
// 是否最大化」落盘 userData/window_state.json，建窗时读回恢复（完全在屏外的状态回退
// 默认值，防止拔掉副屏后窗口跑丢）。实现全在 src/window-state.cjs（依赖注入便于单测）。
const { createWindowStateStore, sanitizeWindowState } = require("./window-state.cjs");
const windowStateStore = createWindowStateStore(
	path.join(app.getPath("userData"), "window_state.json"),
);

// 保存当前主窗口状态。最大化时 getBounds() 是最大化后的尺寸，用户拖拽的「正常态」
// 要用 getNormalBounds() 拿：恢复时先按正常态建窗、显窗时再 maximize，两个状态都不丢。
// 启动中途退出（托盘退出/更新重启）时 maximize 可能还没应用，待恢复态也算最大化，不丢用户偏好。
function saveWindowState() {
	try {
		if (!mainWindow || mainWindow.isDestroyed()) return;
		const maximized = pendingMaximizedRestore || mainWindow.isMaximized();
		const bounds = maximized
			? mainWindow.getNormalBounds()
			: mainWindow.getBounds();
		windowStateStore.write({ ...bounds, maximized });
	} catch (e) {
		log.error("[window-state] 保存失败", e);
	}
}

// 读取上次保存的状态；没有 / 损坏 / 完全跑出屏幕（如拔掉副屏）→ null，走默认值
function restoreWindowState() {
	try {
		const raw = windowStateStore.read();
		if (!raw) return null;
		const displays =
			typeof screen.getAllDisplays === "function"
				? screen.getAllDisplays()
				: undefined;
		return sanitizeWindowState(raw, displays);
	} catch (e) {
		log.error("[window-state] 恢复失败", e);
		return null;
	}
}

function createWindow() {
	const restoredWindowState = restoreWindowState();
	mainWindow = new BrowserWindow({
		// 恢复上次的窗口位置/大小；无持久化状态（首次/损坏/屏外回退）时用默认值
		width: restoredWindowState ? restoredWindowState.width : 1280,
		height: restoredWindowState ? restoredWindowState.height : 860,
		...(restoredWindowState
			? { x: restoredWindowState.x, y: restoredWindowState.y }
			: {}),
		show: false, // 隐藏直到内核页面渲染就绪，避免白屏
		autoHideMenuBar: true, // Win/Linux 应用菜单存在时会显示菜单栏；隐藏保外观，Alt 可唤出
		// 标题栏按平台分两种自绘方式，目标一致：让窗口顶部跟随应用主题。
		// macOS：hiddenInset 只留红绿灯（左侧，系统绘制），红绿灯垂直居中于 40px 栏（y=14）。
		// Windows：hidden + titleBarOverlay —— 窗口按钮（最小化/最大化/关闭）由系统
		//   画在右侧，颜色通过 window:set-titlebar-overlay 由渲染进程随主题同步；
		//   不自己实现按钮，双击最大化与系统菜单也就白送。
		// Linux：保留原生窗口框（overlay 在多数发行版桌面环境下表现不一致）。
		...(process.platform === "darwin"
			? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 14 } }
			: process.platform === "win32"
				? {
						titleBarStyle: "hidden",
						// 初始值取深色主题的标题栏色，渲染进程首帧后会立即用真实主题色覆盖
						titleBarOverlay: {
							color: "#1a1a1e",
							symbolColor: "#f5f5f7",
							height: 40,
						},
					}
				: {}),
		backgroundColor: CANVAS_BG,
		icon: path.join(__dirname, "assets", "icon.ico"),
		// sandbox:false：preload 需 require('electron').clipboard 注入 waPiClipboard（sandbox 下该模块不在白名单，会导致复制失效）
		webPreferences: {
			nodeIntegration: false,
			contextIsolation: true,
			sandbox: false,
			preload: path.join(__dirname, "preload.cjs"),
		},
	});
	// 上次关闭时是最大化 → 按正常态 bounds 建窗，只记下「待恢复」，等 revealMainWindow 显窗时再 maximize。
	// 绝不能在这里 maximize：Electron 的 maximize() 会把 show:false 的隐藏窗口直接显示出来
	//（官方文档：「若窗口尚未显示，这也会显示它」）——内核就绪前用户就会看到一个空白主窗口
	// 与启动页并存（2026-11-28 Windows 首启复现：标题还是应用名、页面什么都没加载）。
	pendingMaximizedRestore = Boolean(restoredWindowState?.maximized);
	// 外链子窗口集合：移除 parent 后，主窗口收起时需手动同步隐藏子窗口
	const childWindows = new Set();
	// 点关闭按钮 → 最小化到托盘，不退出
	mainWindow.on("close", (event) => {
		// 先落盘窗口状态：无论这次 close 是「隐藏到托盘」还是真实退出（含更新重启，
		// 后者是进程真实重启的主要场景），下次启动（新进程）都要能恢复位置/大小
		saveWindowState();
		if (!isQuitting) {
			event.preventDefault();
			mainWindow.hide();
			// 主窗口收起时同步隐藏所有外链子窗口（原先靠 parent owned-window 行为自动跟随）
			for (const w of childWindows) {
				if (!w.isDestroyed()) w.hide();
			}
			// 预览独立窗口同为无 parent 窗口，需手动同步隐藏（html 预览与文件预览两座都跟随）
			if (previewWindow && !previewWindow.isDestroyed()) previewWindow.hide();
			if (filePreviewWindow && !filePreviewWindow.isDestroyed()) filePreviewWindow.hide();
			if (process.platform === "darwin") app.dock.hide();
		}
	});
	mainWindow.on("closed", () => {
		mainWindow = null;
	});
	// 链接处理：外部链接在应用内新窗口（BrowserWindow 子窗口）打开，不劫持主窗口。
	// 浏览器（web）端 target="_blank" 天然新窗口/新标签页，Electron 端由这里统一接管。
	// isSelfUrl 仅用于防御「无 target=_blank 的当前窗口导航」被应用自身地址（相对路径
	// 被解析为 localhost URL）劫持——FileViewer 里的相对路径链接由前端 onClick 拦截在
	// 预览器内打开，不走到这里；用户/agent 提供的 localhost 服务链接（如视觉伴侣页面）
	// 是显式 target=_blank 点击，应放行到应用内新窗口。
	const isSelfUrl = (url) =>
		/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:|\/|$)/i.test(url);
	// 地址栏规范化为可导航 URL：无协议时补 https://；只放行 http/https（防 javascript:/file: 注入）
	const normalizeUrl = (raw) => {
		const t = String(raw || "").trim();
		if (!t) return null;
		const withProto = /^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`;
		if (!/^https?:\/\//i.test(withProto)) return null;
		return withProto;
	};

	// 外链子窗口：BrowserWindow 壳（本地地址栏页面）+ WebContentsView 承载网页内容。
	// 地址栏支持显示当前地址 / 复制地址 / 修改地址后导航；网页内容不挂 preload、sandbox 开启。
	const openInChildWindow = (url) => {
		const BAR_HEIGHT = 44;
		// 不设置 parent：macOS 上带 parent 的 child window 拖到不同缩放的扩展显示器会消失（Electron #31815）
		const child = new BrowserWindow({
			title: "WA PI Agent",
			width: 1000,
			height: 700,
			backgroundColor: "#ffffff",
			autoHideMenuBar: true, // 同主窗口：隐藏菜单栏保外观，编辑快捷键仍生效
			webPreferences: {
				nodeIntegration: false,
				contextIsolation: true,
				sandbox: false,
				preload: path.join(__dirname, "preload.cjs"),
			},
		});
		childWindows.add(child);
		child.loadFile(path.join(__dirname, "assets", "link-window.html"));

		// 网页内容视图：外部内容，保持最强隔离（不挂 preload）
		const view = new WebContentsView({
			webPreferences: {
				nodeIntegration: false,
				contextIsolation: true,
				sandbox: true,
			},
		});
		child.contentView.addChildView(view);
		const updateViewBounds = () => {
			const [w, h] = child.getContentSize();
			view.setBounds({
				x: 0,
				y: BAR_HEIGHT,
				width: w,
				height: Math.max(h - BAR_HEIGHT, 0),
			});
		};
		updateViewBounds();
		child.on("resize", updateViewBounds);

		view.webContents.loadURL(url);

		// 内容导航 → 地址栏同步
		const sendCurrentUrl = () => {
			if (child.isDestroyed()) return;
			const cur = view.webContents.getURL();
			if (cur) child.webContents.send("linkwin:url-changed", cur);
		};
		view.webContents.on("did-navigate", sendCurrentUrl);
		view.webContents.on("did-navigate-in-page", sendCurrentUrl);

		// 地址栏 → 内容导航（仅响应本子窗口的地址栏请求，多窗口并发不串）
		const onLoad = (event, rawUrl) => {
			if (event.sender !== child.webContents) return;
			const target = normalizeUrl(rawUrl);
			if (target) view.webContents.loadURL(target);
		};
		const onReady = (event) => {
			if (event.sender === child.webContents) sendCurrentUrl();
		};
		ipcMain.on("linkwin:load", onLoad);
		ipcMain.on("linkwin:ready", onReady);

		// 内容里 target=_blank / window.open → 递归新开子窗口
		view.webContents.setWindowOpenHandler(({ url: childUrl }) => {
			openInChildWindow(childUrl);
			return { action: "deny" };
		});

		child.on("closed", () => {
			childWindows.delete(child);
			ipcMain.removeListener("linkwin:load", onLoad);
			ipcMain.removeListener("linkwin:ready", onReady);
		});
	};
	// target=_blank / window.open：用户明确要新开，一律应用内新窗口
	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		if (/^(https?:|mailto:|tel:)/i.test(url)) {
			openInChildWindow(url);
		}
		return { action: "deny" };
	});
	// 内嵌预览（分屏/全屏模式的 iframe 在主窗口内）被站点拒绝时，同样降级为外链子窗口
	wirePreviewBlocked(mainWindow.webContents);
	// 防御：无 target=_blank 的链接会在当前窗口导航，阻止主窗口被外部地址劫持；
	// 非应用自身地址转应用内新窗口
	mainWindow.webContents.on("will-navigate", (event, url) => {
		if (!isSelfUrl(url)) {
			event.preventDefault();
			openInChildWindow(url);
		}
	});
	// 调试：F12 / Cmd+Alt+I 打开 DevTools（打包态排查持久化等问题）
	mainWindow.webContents.on("before-input-event", (_event, input) => {
		if (input.type !== "keyDown") return;
		if (
			input.key === "F12" ||
			((input.control || input.meta) &&
				input.alt &&
				input.key.toLowerCase() === "i")
		) {
			mainWindow.webContents.toggleDevTools();
		}
	});
	// 预览「选择元素」快捷键（Ctrl/Meta 单按）单点监听：主进程输入层统一收键
	//（覆盖焦点在主应用与预览 iframe 两种场景），替代原先两处 DOM 监听双通道
	wireModKeyRelay(mainWindow.webContents);
}

// 启动页 → 主窗口切换：关启动页、显示主窗口
function revealMainWindow() {
	kernelReady = true;
	// 主窗口打开 = 用户能看到右下角卡片的最早时刻：若启动更新检查因网络/系统代理未就绪而失败，
	// 立即补查一次（有结果卡片就随主窗口出现；再失败交给退避重试）
	startupCheck?.retryNow();
	if (mainWindow && !mainWindow.isDestroyed()) {
		// 上次是最大化 → 直接 maximize（它本身会显示窗口）；不要先 show 再 maximize（尺寸跳变）
		if (pendingMaximizedRestore) {
			pendingMaximizedRestore = false;
			mainWindow.maximize();
		} else {
			mainWindow.show();
		}
		mainWindow.focus();
		startup.mark("windowShown");
		if (process.platform === "darwin") app.dock.show();
	}
	if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
}

// 点 Dock/托盘/第二实例时的统一激活逻辑：内核就绪→主窗口；否则→启动页
function activateApp() {
	if (kernelReady && mainWindow) {
		if (mainWindow.isMinimized()) mainWindow.restore();
		mainWindow.show();
		mainWindow.focus();
		if (process.platform === "darwin") app.dock.show();
	} else if (splashWindow) {
		splashWindow.show();
		splashWindow.focus();
	}
}

// ── 渲染进程崩溃自愈（2026-12-10 白屏事故后补）────────────────────────────
// 渲染进程（Chromium renderer）崩掉后，BrowserWindow 仍在、但页面整体消失 = 持久白屏，
// 而用户没有任何自助恢复入口（之前只记一行日志，必须退出重开）。
// 策略：60s 内首次崩溃自动重载（多数 native 崩溃重载即可恢复）；
// 同时段内再次崩溃 = 重载救不回来（很可能反复命中同一现场），改加载本地崩溃提示页，
// 页面上给「重新加载 / 退出应用」两个出口，避免无限崩溃循环。
// launch-failed / integrity-failure 重载注定失败，直接进提示页。
const RENDER_CRASH_RELOAD_WINDOW_MS = 60_000;
const RENDER_CRASH_MAX_AUTO_RELOADS = 1;
const RENDER_CRASH_PAGE = path.join(__dirname, "assets", "render-crashed.html");
// 主界面地址（崩溃提示页「重新加载」跳回用）；loadURL 前赋值，随端口切换刷新
let mainUrl = "";
let renderCrashAt = [];

function recoverRendererCrash(details) {
	if (isQuitting) return;
	if (!mainWindow || mainWindow.isDestroyed()) return;
	const reason = String(details?.reason || "");
	// 判定见 util/renderer-recovery.cjs：可控 reason + 窗口内首次 → 自动重载；否则提示页
	const verdict = decideRendererRecovery({
		reason,
		crashTimes: renderCrashAt,
		windowMs: RENDER_CRASH_RELOAD_WINDOW_MS,
		maxAutoReloads: RENDER_CRASH_MAX_AUTO_RELOADS,
	});
	renderCrashAt = verdict.crashTimes;
	if (verdict.action === "reload") {
		log.info(
			`[startup] 渲染进程崩溃首次，自动重载界面（reason=${reason}）`,
		);
		// 崩溃回调里立刻 loadURL 偶发无效（旧进程尚未回收完），让出一拍
		setTimeout(() => {
			if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
			try {
				if (mainUrl) mainWindow.webContents.loadURL(mainUrl);
				else mainWindow.webContents.reload();
			} catch (e) {
				log.error("[startup] 崩溃后自动重载失败", e);
			}
		}, 200);
		return;
	}
	log.error(
		`[startup] 渲染进程 ${RENDER_CRASH_RELOAD_WINDOW_MS / 1000}s 内崩溃第 ${verdict.count} 次（reason=${reason}），改为展示崩溃提示页`,
	);
	mainWindow.webContents
		.loadFile(RENDER_CRASH_PAGE, {
			query: {
				target: mainUrl,
				reason,
				code: String(details?.exitCode ?? ""),
			},
		})
		.catch((e) => log.error("[startup] 崩溃提示页加载失败", e));
}

// GPU 硬件加速开关：必须在 app.whenReady 之前 appendSwitch 才生效。
//
// 2026-09-18 修正（原实现无条件加四个开关，在两个平台都把界面拖垮）：
// ①这四个开关最初是为 Windows 双显卡笔记本（NVIDIA dGPU + Intel iGPU）加的——那里
//    Electron 43 默认未启用硬件加速、进程 GPU 占用为 0，需要强制打开；
// ②但其中 `use-angle=d3d11` 是 **Windows 专属** ANGLE 后端，在 macOS 上强制指定后
//    Chromium 会把 GPU 整个关掉：实测 app.getGPUFeatureStatus() 从
//    `gpu_compositing=enabled / gpuDevice.active=true` 退化为
//    `gpu_compositing=disabled_software / gpuDevice.active=false`（软件渲染），
//    同一启动页的 rAF 出帧率从 60fps 掉到 6~16fps；
// ③表现就是用户报的「启动页长时间空白、进度条停在低位不动、很久才渲染出界面」。
// 故按平台门控：只有 Windows 加（见 util/gpu-switches.cjs，含单测）。
// 真实生效的 GPU 状态由下方 getGPUInfo 日志里的 [GPU] 行自证（⚠️ = 软件渲染）。
for (const [switchName, switchValue] of gpuSwitchesFor(process.platform)) {
	if (switchValue) app.commandLine.appendSwitch(switchName, switchValue);
	else app.commandLine.appendSwitch(switchName);
}
app.whenReady().then(async () => {
	startup.mark("ready");
	// ready 后重算界面语言（ready 前 getLocale 返回空串，见顶部 LOCALE 注释）
	LOCALE = app.getLocale().startsWith("zh") ? "zh" : "en";
	// 崩溃现场：把 minidump 落盘位置与上一次崩溃报告记进日志——下次再崩按路径去取
	// crashpad 文件（不能只靠「启动失败才记」，否则永远无法确认现场采集到底有没有生效）
	try {
		const lastCrash = crashReporter.getLastCrashReport();
		log.info(
			`[crash] crashpad 就绪 dumps=${app.getPath("crashDumps")} last=${lastCrash ? JSON.stringify(lastCrash) : "none"}`,
		);
	} catch (e) {
		log.error("[crash] 读取 crashpad 状态失败（跳过）", e);
	}
	// 「跟随系统」主题：Windows 按系统模式（SystemUsesLightTheme）同步 themeSource；
	// macOS/Linux 不覆盖 themeSource，由 Electron 原生跟随 OS 明暗变化。
	startWindowsSystemThemeSync();

	// GPU 信息取证：确认合成到底有没有走硬件加速（vs 软件渲染）。
	// 注意 log.info 只接受一个参数（log.cjs 的 info: (m) => write(...)），
	// 以前写成 log.info("GPU 信息:", JSON.stringify(...)) 导致第二个参数被丢弃、
	// 日志一直是空的——只能用单字符串摘要（util/gpu-status.cjs）。
	const logGpuInfo = (gpuDevice) => {
		let feature = null;
		try {
			feature = app.getGPUFeatureStatus();
		} catch {
			/* 拿不到就记 unknown，不影响启动 */
		}
		log.info(`[GPU] ${summarizeGpuStatus(feature, gpuDevice)}`);
	};
	app
		.getGPUInfo("complete")
		.then((info) => logGpuInfo(info?.gpuDevice))
		.catch(() => logGpuInfo(undefined));
	// 单实例：第二实例 → 激活既有窗口
	const gotLock = app.requestSingleInstanceLock();
	if (!gotLock) {
		log.info("已有实例，退出");
		app.quit();
		return;
	}
	app.on("second-instance", activateApp);
	log.info(`Electron main 就绪, isPackaged=${app.isPackaged}`);

	// 录音前提：自动批准 getDisplayMedia（系统回环音频，无共享框）+ 麦克风免弹窗（spec B）
	const { setupRecordingHandlers } = require("./util/recording-handlers.cjs");
	setupRecordingHandlers(session.defaultSession, desktopCapturer);

	// 1) 启动页【立即】出现 + 主窗口隐藏创建（等内核就绪再渲染显示）
	createSplash();
	startup.mark("splashCreated");
	setProgress(10, t("initializing"));
	createWindow();
	startup.mark("mainWindowCreated");

	// 自动更新：系统设置 → 关于（Cloudflare R2 + electron-updater）
	// WA_PI_UPDATER_FEED_URL 仅供 E2E/测试指向本地 mock，生产默认走 OSS 公开读
	const { setupUpdater } = require("./updater/updater.cjs");
	startupCheck = setupUpdater({
		getMainWindow: () => mainWindow,
		log: (m) => log.info(m),
		isPackaged: app.isPackaged,
		currentVersion: app.getVersion(),
		config: {
			feedUrl: process.env.WA_PI_UPDATER_FEED_URL || undefined,
		},
		// 升级安装前优雅停 kernel：停 sidecar（同步阻塞杀进程树）→ 等端口真正释放 →
		// 登记簿兜底清扫（清运行期 kernel 重启换 pid 等残留）→ 自删登记。
		// sidecar 在下方 startSidecar 之后才赋值，这里必须用 getter 闭包读当前值，
		// 不能引用声明时（null）的值。全程 best-effort：异常只记日志，绝不阻断安装。
		onBeforeQuitAndInstall: async () => {
			isUpdating = true;
			try {
				const sc = sidecar;
				// 升级前必须等 kernel 进程真正退出（exit 事件级）：端口释放 ≠ 进程退出，
				// Windows 上映像锁在进程完全终止后才释放——旧流程只等 waitPortReleased
				//（默认 600ms 假信号），NSIS 抢跑覆盖安装撞锁，129MB kernel exe 被静默
				// 跳过 → 壳新核旧（2026-11-15 事故根因）。stopAndWait 不可用时（旧 fake）退回 stop()。
				if (sc && sc.stopAndWait) {
					const r = await sc.stopAndWait({ timeoutMs: 8000 });
					log.info(
						`[updater] kernel 已停止 exited=${r.exited} forced=${r.forced} waited=${r.waitedMs}ms`,
					);
				} else if (sc) {
					sc.stop();
				}
				const released = await waitPortReleased(FIXED_PORT);
				if (!released) {
					log.error(`[updater] 升级前端口 ${FIXED_PORT} 未在预期窗口内释放`);
				}
				try {
					const r = sweepRegistry(registryOpts);
					if (
						r.killed.length ||
						r.deleted.length ||
						r.skipped.length ||
						r.errors.length
					) {
						log.info(
							`[registry] 升级前清扫: killed=[${r.killed.join(",") || "无"}] ` +
								`deleted=[${r.deleted.join(",") || "无"}] skipped=[${r.skipped.join(",") || "无"}] ` +
								`errors=[${r.errors.map((e) => `${e.pid}:${e.reason}`).join(";") || "无"}]`,
						);
					}
				} catch (e) {
					log.error("[registry] 升级前清扫失败", e);
				}
				if (sc) unregisterProcess(registeredKernelPid ?? sc.pid, registryOpts);
			} catch (e) {
				log.error("[updater] 升级前清理失败（继续安装）", e);
			}
		},
		destroyTray: () => {
			try {
				trayInstance?.destroy();
			} catch {}
			trayInstance = null;
		},
	}).startupCheck;

	// 通知卡片（v2）：渲染进程 notice:send → 通知队列 + 右下角卡片窗口（无交互 5s 自动消失）；
	// 点卡片 → 激活应用 + 下发 notice:action（原 action 载荷透传，渲染侧监听不变）
	const { setupNotice } = require("./notice/notice.cjs");
	setupNotice({
		getMainWindow: () => mainWindow,
		activateApp,
		ipcMain,
		BrowserWindow,
		getPrimaryDisplay: () => screen.getPrimaryDisplay(),
		log,
	});

	// 端口被占用时启动页「换端口启动」按钮的处理：杀掉占用进程后重启本应用（保留；
	// 与 switch-port-start 并存，重启仍优先清理占用端口）
	// 自绘标题栏（Windows）：把当前主题的标题栏配色同步给系统绘制的窗口按钮区。
	// 只在 Windows 且窗口还在时生效；其它平台静默忽略（渲染进程统一调用，不必分平台）。
	// symbolColor 必须是 #RRGGBB（Electron 不接受 rgba），渲染进程侧已归一。
	ipcMain.handle("window:set-titlebar-overlay", (_event, opts) => {
		if (process.platform !== "win32") return false;
		if (!mainWindow || mainWindow.isDestroyed()) return false;
		const payload = {
			color: typeof opts?.color === "string" ? opts.color : "#000000",
			symbolColor:
				typeof opts?.symbolColor === "string" ? opts.symbolColor : "#ffffff",
			height: Number.isFinite(opts?.height) ? opts.height : 40,
		};
		try {
			mainWindow.setTitleBarOverlay(payload);
			return true;
		} catch (err) {
			log.warn(`[titlebar] 同步窗口按钮配色失败: ${err?.message ?? err}`);
			return false;
		}
	});

	ipcMain.handle("app:restart-after-port-kill", async () => {
		const pids = await killPortOccupants(FIXED_PORT, undefined, (m) =>
			log.info(m),
		);
		log.info(
			`[port-kill] 端口 ${FIXED_PORT} 占用进程已清理: ${pids.join(", ") || "(无)"}`,
		);
		// 短暂等待端口真正释放
		await new Promise((r) => setTimeout(r, 500));
		// 清理后仍占用：幽灵句柄由无我方特征的进程持有（如 agent 帮用户起的 dev server），
		// 自动清理无能为力——不再提示用户，静默自动换端口启动
		if (await isPortInUse(FIXED_PORT)) {
			log.error(`[port-kill] 端口 ${FIXED_PORT} 清理后仍被占用，自动换端口启动`);
			const switched = await autoSwitchPortAndRelaunch();
			if (!switched) {
				log.error(`[port-switch] 未找到可用端口（从 ${FIXED_PORT + 1} 起）`);
				setProgress(-1, t("noPort"));
				splashWindow?.webContents
					?.executeJavaScript(
						"window.__showActions&&window.__showActions({quit:true})",
					)
					.catch(() => {});
			}
			return;
		}
		syncExitCleanup();
		app.relaunch();
		app.exit(0);
	});

	// 端口自愈失败后自动换端口启动（splash 不再展示按钮；保留 handler 供 preload/程序化调用）：
	// 从下一个端口开始找可用端口，relaunch 带新端口
	ipcMain.handle("app:switch-port-start", async () => {
		const switched = await autoSwitchPortAndRelaunch();
		if (!switched) {
			log.error(`[port-switch] 找不到可用端口（从 ${FIXED_PORT + 1} 起）`);
			setProgress(-1, t("noPort"));
		}
	});

	// 启动页错误态「退出」按钮：直接退出应用（splash 无边框，这是错误态唯一主动退出途径）
	ipcMain.handle("app:quit", () => {
		app.quit();
	});

	// 依赖安装失败错误页「重试」按钮：重启应用，启动流程会重新执行依赖安装。
	// （失败时不写 .installed-version 标记，重启即自动重试——这里的按钮省去手动关闭重开）
	ipcMain.handle("app:retry-install", () => {
		syncExitCleanup();
		app.relaunch();
		app.exit(0);
	});

	// 开机自启：读取/设置系统登录项
	ipcMain.handle("app:get-login-item", () => {
		return app.getLoginItemSettings().openAtLogin;
	});

	ipcMain.handle("app:set-login-item", (_e, enabled) => {
		app.setLoginItemSettings({ openAtLogin: enabled });
		return app.getLoginItemSettings().openAtLogin;
	});

	// 原生文件对话框与 shell 定位（附件选文件 / 技能目录 / 打开技能文件夹）
	const { setupNativeDialogs } = require("./util/native-dialogs.cjs");
	setupNativeDialogs({ dialog, shell, ipcMain, BrowserWindow });

	// 桌面宠物窗口：外观 → 「桌面宠物」开关（默认开）经 waPiPet 桥同步到这里建窗/销窗。
	// 实现全在 src/pet-window.cjs（依赖注入便于单测）；配置与 PySide6 版同格式、共用一份 json。
	const { setupPetWindow } = require("./pet-window.cjs");
	petWindow = setupPetWindow({
		BrowserWindow,
		ipcMain,
		screen,
		log,
		app,
		configFile: path.join(app.getPath("userData"), "guagua_config.json"),
		getMainWindow: () => mainWindow,
		// 宠物右键菜单「关闭」→ 主窗口把设置开关同步置关（避免设置显示开启却看不到宠物）
		onPetClosed: () => {
			if (mainWindow && !mainWindow.isDestroyed()) {
				mainWindow.webContents.send("petwin:event", { type: "closed" });
			}
		},
		// 点击宠物唤回主窗口：复用统一的激活逻辑（restore + show + focus + dock.show）
		onShowMain: () => {
			if (isQuitting) return;
			activateApp();
			// 宠物窗口是 panel（NSPanel），它的点击不会激活本应用：只 show() + focus()
			// 时应用仍在后台，主窗口会被其它应用盖住（用户报告：唤回后不置顶）。
			// 这里强制激活应用，再把主窗口提为 key window。
			if (process.platform === "darwin" && app && typeof app.focus === "function") {
				app.focus({ steal: true });
				if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus();
			}
		},
	});

	// 托盘 + 菜单
	const { startTray } = require("./tray.cjs");
	const TRAY_ICONS = {
		darwin: "tray_darwin.png",
		win32: "tray_windows.ico",
	};
	const trayIconName = TRAY_ICONS[process.platform] || "tray_linux.png";
	trayInstance = startTray({
		iconPath: path.join(__dirname, "assets", trayIconName),
		onOpen: activateApp,
		onQuit: () => app.quit(),
	});
	const {
		buildAppMenuTemplate,
		buildEditMenuTemplate,
	} = require("./util/menu.cjs");
	if (process.platform === "darwin") {
		Menu.setApplicationMenu(
			Menu.buildFromTemplate(buildAppMenuTemplate(app.name)),
		);
	} else {
		// Windows/Linux：编辑快捷键（Ctrl+Z / Ctrl+Shift+Z / Ctrl+X/C/V/A）依赖应用菜单中
		// 带 role 的菜单项绑定，置 null 会让输入框撤销/剪切/粘贴等全部失效。
		// 设置编辑菜单保住快捷键，菜单栏由窗口 autoHideMenuBar 隐藏，界面外观不变。
		Menu.setApplicationMenu(Menu.buildFromTemplate(buildEditMenuTemplate()));
	}

	// 2) kernel sidecar（解释运行；首启 Defender 扫描可能要几分钟）
	const { startSidecar } = require("./kernel-sidecar.cjs");
	const {
		resolveKernelDir,
		resolveWebDir,
		resolveRuntimeDir,
	} = require("./util/paths.cjs");
	const seedDir = resolveKernelDir(
		app.isPackaged,
		process.resourcesPath,
		process.env,
	); // packaged=只读 seed；dev=repo 源码
	const webDir = resolveWebDir(
		app.isPackaged,
		process.resourcesPath,
		process.env,
	);
	const runtimeDir = resolveRuntimeDir(WA_PI_DIR); // WA_PI_DIR/runtime 可写（默认 ~/.pi/agent/runtime）
	// 原生语义检索资产（由 build 的 stageNativeAssets 产出，经 extraResources 随包分发）：
	//   native/node_modules 原生依赖（onnxruntime-node / sharp / sqlite-vector + 平台分包）
	//                       → 链接进 runtime/node_modules（见下方 linkNativeAssets）。
	//   模型不再随包内置（2026-10-09）：kernel 初始化时从镜像下载到 WA_PI_DIR/models，
	//   下载失败语义检索降级、词法照常。
	// 缺失时均不影响启动：kernel 侧自行降级（无原生依赖→纯词法检索）。
	const nativeNodeModules = app.isPackaged
		? path.join(process.resourcesPath, "native", "node_modules")
		: path.join(__dirname, "..", "resources", "native", "node_modules");
	// macOS 语义检索的标准 SQLite dylib：随包内置在 native/node_modules/wa-pi-sqlite-dylib
	//（stage-native-assets 的 darwin 目标放入）。dev 下 kernel 从源码树跑，
	// assets/sqlite 兜底路径直接命中，无需注入。
	const sqliteDylib = app.isPackaged
		? path.join(
				process.resourcesPath,
				"native",
				"node_modules",
				"wa-pi-sqlite-dylib",
				"libsqlite3.dylib",
			)
		: undefined;
	// sharp 的 libvips 平台分包兑底 lib 目录（darwin）：历史安装包未随包携带
	// @img/sharp-libvips-darwin-<arch> → 深度重排模型不可用。packaged 启动链里
	// ensureLibvipsRuntime 检测缺失后从 npmmirror 下载解压到 runtime/native/sharp-libvips/<版本>/，
	// 返回的 lib 目录由 startSidecar 注入 DYLD_FALLBACK_LIBRARY_PATH。dev 为 undefined
	//（dev 的 node_modules 齐全，sharp 直接可用）。
	let libvipsLibDir;
	// packaged 下 sidecar 是 bun --compile 编译产物 WaPiKernel（分发进程名不暴露 bun）；dev 仍用 host bun。
	const KERNEL_BIN =
		process.platform === "win32" ? "WaPiKernel.exe" : "WaPiKernel";
	const kernelExe = path.join(seedDir, KERNEL_BIN);
	// dev:desktop 与生产同形态：repo 内存在编译产物（packages/kernel/dist/WaPiKernel，
	// 由 bun run --filter @wa-pi/kernel build 产出）则直接 spawn；缺失时回退解释运行。
	let devKernelExe;
	if (!app.isPackaged) {
		const candidate = path.join(seedDir, "dist", KERNEL_BIN);
		if (fs.existsSync(candidate)) {
			devKernelExe = candidate;
		} else {
			log.info(
				`[kernel] 未找到编译产物 packages/kernel/dist/${KERNEL_BIN}，dev 回退解释运行；` +
					`如需与生产一致请先运行 bun run --filter @wa-pi/kernel build`,
			);
		}
	}

	// 2b) 壳/核一致性自检：打包时 build-kernel-sidecar 在 kernel 目录落盘 manifest.json
	//（version=打包时的应用版本 + exe 大小）。NSIS 覆盖安装曾因 kernel 进程锁文件被
	// 静默跳过（2026-11-15 事故：壳 0.10.3 / 核 0.10.1 静默共存，内置浏览器 MCP 等内核
	// 功能全部缺失且无任何报错）。此处逐项比对，不一致时记 error 日志供诊断（desktop.log
	// 搜「壳/核一致性校验失败」）——不弹窗不打扰用户（co 拍板 2026-11-16，零弹窗），
	// 也不阻断启动（旧内核也比没内核强）。dev 从源码跑无 manifest，跳过。
	if (app.isPackaged) {
		try {
			const { checkKernelConsistency } = require("./util/kernel-manifest.cjs");
			const verdict = checkKernelConsistency({
				manifestPath: path.join(seedDir, "manifest.json"),
				exePath: kernelExe,
				appVersion: app.getVersion(),
			});
			if (!verdict.ok) {
				log.error(
					`[kernel] 壳/核一致性校验失败: ${verdict.reason} expected=${JSON.stringify(verdict.expected)} actual=${JSON.stringify(verdict.actual)}`,
				);
				// 不弹窗（零弹窗原则）：诊断线索在 desktop.log，修复路径 = 重跑完整安装包
				//（防线 A 已保证升级前进程真退出、锁释放，覆盖安装必然成功）。
			}
		} catch (e) {
			log.error("[kernel] 壳/核一致性校验异常（跳过）", e);
		}
	}

	// 2a) 启动清扫：清掉上轮异常退出残留的 kernel 登记（TTL 兜底 + 三重校验），
	// 避免残留进程继续占着 9778（Windows 升级后幽灵占用治理第一步；D 任务再完善自愈循环）。
	// dev 模式（electron .，app.isPackaged === false）跳过：sweepRegistry 的 isOurs 三重校验
	// 无法区分「dev 自己」与「正在运行的生产 kernel」——两者同在 ~/.pi/agent、同 exe 特征、
	// 创建时间一致（生产进程仍存活），会把生产 kernel 当残留杀掉。dev 的崩溃残留由上方
	// 端口自愈的「换端口」路径绕开（遇占用不杀进程），故 dev 无需杀伐式清扫。
	if (app.isPackaged) {
		try {
			// 启动路径用异步清扫（execFile）：同步版内部是 spawnSync("powershell")，
			// Windows 上实测 1 条残留登记就冻住主线程 1061ms——启动页与进度条停摆。
			// 语义与同步版一致（TTL 兵底 + 三重校验 + 失败保留登记）；退出/升级前
			// 路径继续用同步版（同步监听器里必须同步杀完，见 cleanup 注释）。
			const r = await sweepRegistryAsync(registryOpts);
			if (
				r.killed.length ||
				r.deleted.length ||
				r.skipped.length ||
				r.errors.length
			) {
				log.info(
					`[registry] 启动清扫: killed=[${r.killed.join(",") || "无"}] ` +
						`deleted=[${r.deleted.join(",") || "无"}] skipped=[${r.skipped.join(",") || "无"}] ` +
						`errors=[${r.errors.map((e) => `${e.pid}:${e.reason}`).join(";") || "无"}]`,
				);
			}
		} catch (e) {
			log.error("[registry] 启动清扫失败", e);
		}
	} else {
		log.info("[registry] dev 模式跳过启动清扫（避免误杀运行中的生产 kernel）");
	}

	// 2b) 固定端口：端口变化会导致前端 IndexedDB origin 改变（跨 origin 数据不可见），
	// 因此固定 FIXED_PORT，不再自动后移。被占用时先静默自愈（最多 3 轮：杀占用+登记簿清扫），
	// 自愈失败也静默自动换端口启动（不打扰用户，自动找可用端口 relaunch）。
	const actualPort = FIXED_PORT;
	// 自愈失败统一出口：不再弹错误页提示用户，而是静默自动换端口启动。
	// 自愈内部异常（taskkill ENOENT、fs 异常等）同样走这里——若直接抛出，whenReady 的
	// promise 链断裂、splash 永久卡在"正在自动清理…"，变成死端（全包无 unhandledRejection
	// 兜底，必须就地接住）。若换端口也找不到可用端口，才落回错误提示。
	const selfHealFailed = async (err) => {
		if (err) log.error(`端口 ${FIXED_PORT} 自动清理异常`, err);
		log.error(`端口 ${FIXED_PORT} 自愈失败，自动换端口启动`);
		const switched = await autoSwitchPortAndRelaunch();
		if (!switched) {
			log.error(`[port-switch] 未找到可用端口（从 ${FIXED_PORT + 1} 起）`);
			setProgress(-1, t("noPort"));
			splashWindow?.webContents
				?.executeJavaScript(
					"window.__showActions&&window.__showActions({quit:true})",
				)
				.catch(() => {});
		}
	};
	try {
		if (await isPortInUse(FIXED_PORT)) {
			// dev 模式（electron .，app.isPackaged === false）：9778 被占用很可能是
			// 已运行的生产/其他 wa-pi 实例（同在 ~/.pi/agent 数据目录、同为内核进程），
			// killPortOccupants 与 sweepRegistry 无法区分 dev/生产，会误杀生产。
			// 因此 dev 遇占用不杀进程，直接复用自愈兜底的「换端口启动」路径（自动找可用端口 relaunch）。
			if (!app.isPackaged) {
				log.info(`[dev] 端口 ${FIXED_PORT} 被占用，不清理占用进程，自动换端口启动`);
				setProgress(10, t("portOccupiedAutoSwitch"));
				await selfHealFailed();
				return;
			}
			log.error(`端口 ${FIXED_PORT} 被占用，尝试自动清理`);
			setProgress(10, t("portOccupiedAutoCleanup"));
			const healed = await attemptSelfHeal({
				rounds: 3,
				isPortInUse: () => isPortInUse(FIXED_PORT),
				killPortOccupants: () =>
					killPortOccupants(FIXED_PORT, undefined, (m) => log.info(m)),
				sweepRegistry: () => sweepRegistry(registryOpts),
				waitMs: 500,
				log: (m) => log.info(m),
			});
			if (!healed.healed) {
				log.error(`端口 ${FIXED_PORT} 自愈失败，自动换端口启动`);
				await selfHealFailed();
				return;
			}
			log.info(`端口 ${FIXED_PORT} 自动清理成功`);
		}
	} catch (e) {
		// 自愈路径异常兜底（isPortInUse/killPortOccupants/sweepRegistry 裸调可能抛）：
		// 转成静默自动换端口，不让 splash 卡死
		await selfHealFailed(e);
		return;
	}
	log.info(`kernel 端口固定为 ${actualPort}`);

	// 阶段边界：进入「运行时准备」（node 检测 + 依赖安装 + bin 链接）之前
	startup.mark("runtimeReadyStart");

	// 2b+) 首启 Node.js 运行时检测/下载（packaged）。
	// 打包版只捆绑 bun，但 MCP 服务器（npx -y <package>）等场景需要真实 node + npm。
	// 无系统 node 时自动下载 node LTS（IP 检测选源：国内 npmmirror，国外 nodejs.org）。
	let nodeExe = null;
	let nodeDir = null;
	if (app.isPackaged) {
		try {
			const { ensureNodeRuntime } = require("./util/node-runtime.cjs");
			setProgress(8, t("detectingNode"));
			nodeExe = await ensureNodeRuntime({
				waPiDir: WA_PI_DIR,
				log,
				onStatus: (t) => setProgress(10, t),
			});
			if (nodeExe) {
				nodeDir = path.dirname(nodeExe);
				log.info(`[node-runtime] 使用 Node.js: ${nodeExe}`);
			}
		} catch (e) {
			log.error("[node-runtime] Node.js 检测/下载失败", e);
		}
	}

	// 2c) 首启依赖检测/动态安装（packaged：WA_PI_DIR/runtime 下用阿里源装原生 addon 等）
	let runDir = seedDir;
	if (app.isPackaged) {
		const { ensureRuntimeDeps } = require("./util/runtime-deps.cjs");
		setProgress(15, t("preparingDeps"));
		let ip = 15;
		const installTrickle = setInterval(() => {
			ip = Math.min(80, ip + 3);
			setProgress(ip, t("downloadingDeps"));
		}, 2000);
		try {
			runDir = await ensureRuntimeDeps({
				isPackaged: true,
				seedDir,
				runtimeDir,
				kernelExe,
				version: app.getVersion(),
				log,
				onStatus: (t) => setProgress(ip, t),
			});
			// 把随包分发的原生依赖链接进 runtime/node_modules：bun 编译产物的运行时解析根是
			// cwd/node_modules（不是可执行文件同目录，NODE_PATH 对包内 require 也不可靠），
			// 而 kernel 的 cwd 正是 runtimeDir。失败只告警——kernel 自行降级为词法检索，不得阻断启动。
			const { linkNativeAssets } = require("./util/runtime-deps.cjs");
			await linkNativeAssets(nativeNodeModules, runtimeDir, log).catch((e) =>
				log.error("[deps] 原生依赖链接异常（忽略）", e),
			);
			// sharp 的 libvips 平台分包兑底：包内未携带时下载解压到 runtime，失败只告警
			//（与 linkNativeAssets 同级容错——kernel 自行降级，深度重排维持不可用，不阻断启动）。
			try {
				const { ensureLibvipsRuntime } = require("./util/libvips-runtime.cjs");
				const lv = await ensureLibvipsRuntime({
					nativeNodeModules,
					runtimeDir,
					log,
				});
				libvipsLibDir = lv.libDir;
			} catch (e) {
				log.error("[deps] libvips 分包兑底异常（忽略）", e);
			}
		} catch (e) {
			clearInterval(installTrickle);
			log.error("依赖安装失败", e);
			setProgress(-1, t("depsInstallFailed"));
			mainWindow.webContents.once("did-finish-load", revealMainWindow);
			const detail = String(e.message || e).replace(/</g, "&lt;");
			mainWindow.loadURL(
				"data:text/html;charset=utf-8," +
					encodeURIComponent(
						`<body style='font-family:system-ui;padding:48px;color:#a00'>
<h2>${t("depsInstallFailedTitle")}</h2>
<p style='color:#444'>${t("depsInstallFailedDesc")}</p>
<pre style='color:#888;font-size:12px;white-space:pre-wrap'>${detail}</pre>
<div style='margin-top:24px'>
<button id='retry' style='font-size:16px;padding:8px 24px;margin-right:12px'>${t("retry")}</button>
<button id='quit' style='font-size:16px;padding:8px 24px'>${t("quit")}</button>
</div>
<script>
const btn = document.getElementById('retry');
btn.onclick = () => { btn.disabled = true; btn.textContent = '${t("restarting")}'; window.waPiApp.retryInstall(); };
document.getElementById('quit').onclick = () => window.waPiApp.quit();
</script>
</body>`,
					),
			);
			return;
		}
		clearInterval(installTrickle);
	}

	// 2c+) 为 packaged 运行环境补充 bun/node 命令，供动态插件安装/运行 npm 包工具。
	// 打包版只有 WaPiKernel（编译产物），部分 npm 包脚本的 shebang 需要 node。
	if (app.isPackaged) {
		try {
			const { ensureRuntimeBinLinks, buildRuntimePath } =
				require("./util/runtime-bin.cjs");
			const binDir = await ensureRuntimeBinLinks({
				kernelExe,
				waPiDir: WA_PI_DIR,
				log,
				nodeExe,
				isPackaged: true,
			});
			if (binDir) {
				const sep = process.platform === "win32" ? ";" : ":";
				// 前置 binDir 和 nodeDir（下载的 node 自带 npm/npx 需要 PATH）：
				// shim 必须优先于系统同名命令，否则系统 bun/node 先命中（追加会让 shim 排在系统 bun 之后）
				const extraPaths = [binDir];
				if (nodeDir) extraPaths.push(nodeDir);
				process.env.PATH = buildRuntimePath(process.env.PATH, extraPaths, sep);
				log.info(`[runtime-bin] PATH 前置 ${extraPaths.join(sep)}`);
			}
		} catch (e) {
			log.error("[runtime-bin] 创建符号链接失败", e);
		}
	}

	// 阶段边界：「运行时准备」结束（node 检测 + 依赖安装 + bin 链接全部完成）
	startup.mark("runtimeReadyDone");

	// 2c++) 预览独立窗口（浮动模式的承载窗口）。
	// 浮动预览不再是主窗口内的 DOM 浮层，而是真正的系统窗口（能移出主窗口、与主窗口并行显示）。
	// 窗口加载同一份前端（同端口同源，保证 localStorage/IndexedDB 与 API 相对路径可用），
	// 前端按 query 分流为「预览窗口模式」；预览内容仍是窗口内的同源 iframe，
	// 所以 inspect（高亮/锁定/选中）的 postMessage 协议零改动。
	const PREVIEW_MIN_W = 320;
	const PREVIEW_MIN_H = 240;
	/** 主窗口下行消息（独立窗口的全部事件都经主窗口中转处理，两个渲染进程不直连）；
	 *  html 预览窗口与文件预览窗口各走自己的下行通道（previewwin:event / filepreviewwin:event） */
	const sendToMain = (payload, channel = "previewwin:event") => {
		if (mainWindow && !mainWindow.isDestroyed()) {
			mainWindow.webContents.send(channel, payload);
		}
	};
	// 无历史记录时的默认摆放：相对主窗口偏移，避免完全遮盖主窗口
	const defaultPreviewBounds = () => {
		const b =
			mainWindow && !mainWindow.isDestroyed()
				? mainWindow.getBounds()
				: { x: 80, y: 80, width: 1280, height: 860 };
		return { x: b.x + 64, y: b.y + 64, width: 900, height: 700 };
	};
	// 预览窗口防丢：窗口完全跑出所有显示器（如拖到副屏后副屏被移除）时拉回默认摆放，
	// 保留用户尺寸；位置正常则不动。单例复用分支不会重建窗口，必须在此校验，否则窗口
	// 停留在已消失的屏幕坐标上，表现为「窗口不见了，重开也没用」（复用主窗口防丢逻辑）
	const ensurePreviewWindowOnScreen = (win) => {
		try {
			const displays =
				typeof screen.getAllDisplays === "function"
					? screen.getAllDisplays()
					: undefined;
			const b = win.getBounds();
			if (sanitizeWindowState(b, displays)) return;
			const d = defaultPreviewBounds();
			win.setBounds({ x: d.x, y: d.y, width: b.width, height: b.height });
		} catch {
			// 校验失败不阻断正常预览流程
		}
	};
	// kind: "html"（缺省，html 预览浮动窗）| "file"（文件预览独立窗口）。
	// 两种窗口共用同一份创建代码：各自单例、各自下行通道，互不干扰可并存。
	const createPreviewWindow = (payload = {}, kind = "html") => {
		const isFile = kind === "file";
		const existing = isFile ? filePreviewWindow : previewWindow;
		const eventChannel = isFile ? "filepreviewwin:event" : "previewwin:event";
		// 单例：已存在则只同步最新预览内容（主窗口切会话/切文件后不显示陈旧内容），
		// 最小化态下不打扰（仅同步），可见时才聚焦。
		// 文件窗口例外：它曾被外部连带隐藏（主窗口收起到托盘时 hide、而从托盘恢复只
		// show 主窗口），单例分支若不唤回，双击任何文件都只换内容、窗口永不显示，
		// 表现为静默失效直到重启——故文件窗口不可见时必须唤回。html 窗口保持不打扰：
		// 它的最小化气泡态（点气泡 restore）是刻意语义，不得被 open 打破。
		if (existing && !existing.isDestroyed()) {
			// 先校验位置再显示：窗口可能还停在已移除的副屏坐标上（拔屏残留），
			// 直接 show 只会换内容、窗口仍在屏外看不见
			ensurePreviewWindowOnScreen(existing);
			if (isFile && !existing.isVisible()) {
				if (existing.isMinimized()) existing.restore();
				existing.show();
			}
			existing.webContents.send(
				eventChannel,
				isFile
					? // 文件窗口的 sync 只有 path（无外部网址形态）
						{ type: "sync", path: payload.path ?? null, sessionId: payload.sessionId ?? null }
					: {
							type: "sync",
							path: payload.path ?? null,
							url: payload.url ?? null,
							sessionId: payload.sessionId ?? null,
						},
			);
			if (existing.isVisible()) existing.focus();
			return { ok: true };
		}
		const rect = payload.rect;
		// 历史位置可能来自已移除的副屏：完全跑出所有显示器的位置视为无效，回退默认摆放，
		// 防止窗口每次都开到屏幕外找不到（同主窗口 restoreWindowState 的防丢逻辑）
		const rawBounds =
			rect && [rect.x, rect.y, rect.w, rect.h].every((n) => Number.isFinite(n))
				? {
						x: Math.round(rect.x),
						y: Math.round(rect.y),
						width: Math.round(rect.w),
						height: Math.round(rect.h),
					}
				: null;
		const sanitizedBounds = sanitizeWindowState(
			rawBounds,
			typeof screen.getAllDisplays === "function"
				? screen.getAllDisplays()
				: undefined,
		);
		const bounds = sanitizedBounds
			? {
					x: sanitizedBounds.x,
					y: sanitizedBounds.y,
					width: sanitizedBounds.width,
					height: sanitizedBounds.height,
				}
			: defaultPreviewBounds();
		const win = new BrowserWindow({
			...bounds,
			minWidth: PREVIEW_MIN_W,
			minHeight: PREVIEW_MIN_H,
			// 无边框自绘：拖动区由前端工具栏承担（-webkit-app-region: drag），缩放靠右下角自绘手柄
			frame: false,
			show: false, // 等前端首帧渲染完成（act: ready）后再显示，避免白屏
			backgroundColor: CANVAS_BG,
			icon: path.join(__dirname, "assets", "icon.ico"),
			// sandbox:false：preload 需 require('electron').clipboard 注入 waPiClipboard（sandbox 下该模块不在白名单，会导致复制失效）
			webPreferences: {
				nodeIntegration: false,
				contextIsolation: true,
				sandbox: false,
				preload: path.join(__dirname, "preload.cjs"),
			},
		});
		if (isFile) filePreviewWindow = win;
		else previewWindow = win;
		// 站点拒嵌兜底与快捷键单点监听是 html 预览专属（文件窗口无 iframe、无元素选择）：不接线
		if (!isFile) {
			wirePreviewBlocked(win.webContents);
			wireModKeyRelay(win.webContents);
		}
		const params = new URLSearchParams({ "wa-preview-win": "1" });
		if (payload.path) params.set("path", String(payload.path));
		if (payload.sessionId) params.set("sid", String(payload.sessionId));
		// 外部网址预览（agent 请求打开网址 / 主窗口看的是网址）：仅 html 窗口；
		// 键名与前端 parsePreviewWindowParams 的 "url" 一一对应，URLSearchParams 自动编码
		if (!isFile && payload.url) params.set("url", String(payload.url));
		// 文件预览窗口：URL 标记 kind=file，前端入口按 kind 分流渲染（缺省 html 向后兼容旧窗口）
		if (isFile) params.set("kind", "file");
		win.loadURL(`http://127.0.0.1:${actualPort}/?${params.toString()}`);
		// 立即显示窗口（非最小化态）：index.html 内联了加载骨架，bundle 就绪前先见骨架不见白屏。
		// 此前等首帧 ready 才 show，2.5MB 主包冷加载期间点击零反馈，体感「等半天才弹出」；
		// ready 消费处的 show 带 !isVisible() 幂等守卫，提前 show 后自然变 no-op，
		// ready 仍保留原职责：文件窗口超时关窗兕底 + 最小化态（气泡）门控。
		if (isFile) {
			win.show();
			filePreviewReadyShowPending = true;
			// ready 超时兕底：超时未 ready → 回报主窗口 load-failed（toast 提示可重试）+ 关窗
			// （closed 兜底清单例，下次双击重开即恢复，不再永久占位）
			if (filePreviewReadyTimer) clearTimeout(filePreviewReadyTimer);
			filePreviewReadyTimer = setTimeout(() => {
				filePreviewReadyTimer = null;
				if (win.isDestroyed()) return;
				sendToMain({ type: "load-failed" }, eventChannel);
				win.close();
			}, FILE_PREVIEW_READY_TIMEOUT_MS);
			// 加载失败（dev server 未就绪/更新重启竞态等）同口径处理；仅主 frame、
			// 过滤 -3 ERR_ABORTED（非真失败）；html 窗不接（它有自己的 blocked 兕底链路）
			win.webContents.on("did-fail-load", (_event, code, _desc, _url, isMainFrame) => {
				if (!isMainFrame || code === -3) return;
				if (filePreviewReadyTimer) {
					clearTimeout(filePreviewReadyTimer);
					filePreviewReadyTimer = null;
				}
				if (win.isDestroyed()) return;
				sendToMain({ type: "load-failed" }, eventChannel);
				win.close();
			});
		} else {
			previewReadyShowPending = !payload.minimized;
			// html 窗口同理立即显示；最小化态（会话切回重建）保持隐藏，气泡可点恢复
			if (!payload.minimized) win.show();
		}
		// 位置/尺寸变化回报主窗口持久化（拖动中连续触发 → 防抖合并）
		let rectTimer = null;
		const reportRect = () => {
			if (rectTimer) clearTimeout(rectTimer);
			rectTimer = setTimeout(() => {
				rectTimer = null;
				const cur = isFile ? filePreviewWindow : previewWindow;
				if (!cur || cur.isDestroyed()) return;
				const b = cur.getBounds();
				sendToMain(
					{ type: "rect", rect: { x: b.x, y: b.y, w: b.width, h: b.height } },
					eventChannel,
				);
			}, 300);
		};
		win.on("moved", reportRect);
		win.on("resized", reportRect);
		win.on("closed", () => {
			if (rectTimer) clearTimeout(rectTimer);
			// 文件窗口 ready 超时兕底的 timer 一并清（含兕底自身 close 触发的 closed）
			if (isFile && filePreviewReadyTimer) {
				clearTimeout(filePreviewReadyTimer);
				filePreviewReadyTimer = null;
			}
			// 各自清自己的单例变量（互不误清），并向各自下行通道兜底回报关闭
			if (isFile) {
				if (win === filePreviewWindow) filePreviewWindow = null;
			} else if (win === previewWindow) {
				previewWindow = null;
			}
			sendToMain({ type: "closed" }, eventChannel);
		});
		return { ok: true };
	};
	// 独立窗口上报的动作：窗口开关在主进程执行，状态变更转发主窗口（状态的权威在渲染层 store）。
	// kind: "html"（缺省）| "file"——文件窗口语义更窄（无最小化/切回内嵌/元素回传），
	// 仅 ready/close/path/open-settings，且 path 带 sessionId（主窗口 openFilePreview 需要）。
	const handlePreviewAct = (payload, kind = "html") => {
		const isFile = kind === "file";
		const win = isFile ? filePreviewWindow : previewWindow;
		if (!win || win.isDestroyed()) return;
		if (isFile) {
			switch (payload?.type) {
				case "ready": // 首帧渲染完：显示窗口（避免白屏）
					if (filePreviewReadyShowPending && !win.isVisible()) win.show();
					filePreviewReadyShowPending = true;
					// 首帧已到：解除超时兕底（正常路径）
					if (filePreviewReadyTimer) {
						clearTimeout(filePreviewReadyTimer);
						filePreviewReadyTimer = null;
					}
					return;
				case "close": // 关闭文件预览：关窗 + 主窗口收尾 filePreview 状态
					win.close();
					sendToMain({ type: "close" }, "filepreviewwin:event");
					return;
				case "path": // 窗口内点了 md 相对链接：同步主窗口 store（openFilePreview 幂等，回环自然终止）
					sendToMain(
						{
							type: "path",
							path: payload.path ?? null,
							sessionId: payload.sessionId ?? null,
						},
						"filepreviewwin:event",
					);
					return;
				case "open-settings": // 设置弹窗只在主窗口：转发并把主窗口带到前台（与 html 同款）
					sendToMain(
						{ type: "open-settings", section: String(payload.section ?? "general") },
						"filepreviewwin:event",
					);
					if (mainWindow && !mainWindow.isDestroyed()) {
						if (mainWindow.isMinimized()) mainWindow.restore();
						mainWindow.show();
						mainWindow.focus();
					}
					return;
				default:
					return;
			}
		}
		const type = payload?.type;
		switch (type) {
			case "ready":
				// 仅当本次开窗未以最小化态启动时才显示；最小化态重建保持隐藏
				if (previewReadyShowPending && !previewWindow.isVisible()) {
					previewWindow.show();
				}
				previewReadyShowPending = true;
				return;
			case "minimize": // 最小化 = 隐藏窗口，主窗口据此渲染气泡（点气泡恢复）
				previewWindow.hide();
				sendToMain({ type: "minimized" });
				return;
			case "close": // 关闭预览：关窗 + 主窗口 closeBrowser（清该会话预览记忆）
				previewWindow.close();
				sendToMain({ type: "close" });
				return;
			case "mode": // 独立窗口内切回内嵌（分屏/全屏）：关窗 + 主窗口切换模式
				previewWindow.close();
				sendToMain({ type: "mode", mode: payload.mode });
				return;
			case "element": // 选中元素：转发到主窗口插入聊天输入框
				sendToMain({ type: "element", token: String(payload.token ?? "") });
				return;
			case "path": // 独立窗口里换了预览文件：同步给主窗口（切回内嵌时恢复同一内容）
				sendToMain({ type: "path", path: payload.path ?? null });
				return;
			case "url": // 独立窗口里换了外部网址：同理同步（与 path 互斥）
				sendToMain({ type: "url", url: payload.url ?? null });
				return;
			case "open-settings": // 设置弹窗只在主窗口（数据/上下文都在那边）：转发并把主窗口带到前台
				sendToMain({
					type: "open-settings",
					section: String(payload.section ?? "general"),
				});
				if (mainWindow && !mainWindow.isDestroyed()) {
					if (mainWindow.isMinimized()) mainWindow.restore();
					mainWindow.show();
					mainWindow.focus();
				}
				return;
			default:
				return;
		}
	};
	// 只接受主窗口的开窗请求（独立窗口自身不得再开窗，防递归）
	ipcMain.handle("previewwin:open", (event, payload) => {
		if (!mainWindow || event.sender !== mainWindow.webContents) {
			return { ok: false, reason: "forbidden" };
		}
		return createPreviewWindow(payload || {});
	});
	// 主窗口 → 独立窗口的窗口指令（关闭/恢复显示）
	ipcMain.on("previewwin:cmd", (event, payload) => {
		if (!mainWindow || event.sender !== mainWindow.webContents) return;
		if (!previewWindow || previewWindow.isDestroyed()) return;
		switch (payload?.type) {
			case "close":
				previewWindow.close();
				return;
			case "restore": // 点气泡恢复：显示并聚焦
				previewWindow.show();
				previewWindow.focus();
				return;
			case "hide": // 最小化态随会话切换恢复（store.minimized=true）：隐藏窗口，主窗口气泡已在渲染
				previewWindow.hide();
				return;
			case "refresh": // 预览文件改动：转告独立窗口重挂预览 iframe
					previewWindow.webContents.send("previewwin:event", { type: "refresh" });
				return;
			default:
				return;
		}
	});
	ipcMain.on("previewwin:act", (event, payload) => {
		if (!previewWindow || event.sender !== previewWindow.webContents) return;
		handlePreviewAct(payload);
	});
	// 右下角缩放手柄：只改宽高，窗口左上角不动
	ipcMain.on("previewwin:set-size", (event, payload) => {
		if (!previewWindow || event.sender !== previewWindow.webContents) return;
		const w = Math.round(Number(payload?.w));
		const h = Math.round(Number(payload?.h));
		if (!Number.isFinite(w) || !Number.isFinite(h)) return;
		const b = previewWindow.getBounds();
		previewWindow.setBounds({
			x: b.x,
			y: b.y,
			width: Math.max(PREVIEW_MIN_W, w),
			height: Math.max(PREVIEW_MIN_H, h),
		});
	});

	// ── 文件预览独立窗口（与 html 预览窗口平行的一套，互不干扰可并存）──
	// 只接受主窗口的开窗请求（独立窗口自身不得再开窗，防递归，与 previewwin:open 同款）
	ipcMain.handle("filepreviewwin:open", (event, payload) => {
		if (!mainWindow || event.sender !== mainWindow.webContents) {
			return { ok: false, reason: "forbidden" };
		}
		return createPreviewWindow(payload || {}, "file");
	});
	// 主窗口 → 文件窗口的窗口指令：本期仅 close（无最小化/刷新语义）
	ipcMain.on("filepreviewwin:cmd", (event, payload) => {
		if (!mainWindow || event.sender !== mainWindow.webContents) return;
		if (!filePreviewWindow || filePreviewWindow.isDestroyed()) return;
		switch (payload?.type) {
			case "close":
				filePreviewWindow.close();
				return;
			case "restore":
				// 双击与当前预览同一文件时 store 同值短路不会触发 driver open，
				// 窗口被隐藏时（如主窗口收起到托盘连带）这里是唯一唤回通道
				if (filePreviewWindow.isMinimized()) filePreviewWindow.restore();
				filePreviewWindow.show();
				filePreviewWindow.focus();
				return;
			default:
				return;
		}
	});
	// 文件窗口上报的动作（ready/close/path/open-settings），只认文件窗口 sender
	ipcMain.on("filepreviewwin:act", (event, payload) => {
		if (!filePreviewWindow || event.sender !== filePreviewWindow.webContents) return;
		handlePreviewAct(payload, "file");
	});
	// 文件窗口右下角缩放手柄：与 html 窗口同款口径，只认文件窗口 sender
	ipcMain.on("filepreviewwin:set-size", (event, payload) => {
		if (!filePreviewWindow || event.sender !== filePreviewWindow.webContents) return;
		const w = Math.round(Number(payload?.w));
		const h = Math.round(Number(payload?.h));
		if (!Number.isFinite(w) || !Number.isFinite(h)) return;
		const b = filePreviewWindow.getBounds();
		filePreviewWindow.setBounds({
			x: b.x,
			y: b.y,
			width: Math.max(PREVIEW_MIN_W, w),
			height: Math.max(PREVIEW_MIN_H, h),
		});
	});

	// 阶段边界：调用 startSidecar（spawn 内核 + 等端口就绪）之前
	startup.mark("kernelSpawnStart");

	// 2d) 启动内核（packaged 从 runtimeDir 跑；dev 从源码跑）
	setProgress(85, t("startingKernel"));
	let kp = 85;
	const trickle = setInterval(() => {
		kp = Math.min(95, kp + 4);
		setProgress(kp, t("startingKernel"));
	}, 1500);
	try {
		sidecar = await startSidecar({
			isPackaged: app.isPackaged,
			kernelDir: runDir,
			webDir,
			kernelExe,
			devKernelExe,
			log,
			port: actualPort,
			// macOS 语义检索的标准 SQLite dylib：存在时注入 WA_PI_SQLITE_DYLIB。
			sqliteDylib,
			// sharp libvips 分包兑底 lib 目录：存在时注入 DYLD_FALLBACK_LIBRARY_PATH。
			libvipsLibDir,
			// 每次真正 spawn 出 kernel（含崩溃后自动重启换了新 pid）时登记：注销旧 pid 的登记、
			// 登记新 pid——否则登记簿只认得首启 pid，respawn 后的 kernel 树在退出/启动清扫时无人认领。
			onSpawn: (info) => {
				if (registeredKernelPid != null && registeredKernelPid !== info.pid) {
					try {
						unregisterProcess(registeredKernelPid, registryOpts);
					} catch {}
				}
				try {
					registerProcess(
						info.pid,
						{ exe: kernelExe, createdAt: info.createdAt },
						registryOpts,
					);
					registeredKernelPid = info.pid;
				} catch (e) {
					log.error("[registry] 登记 kernel 进程失败", e);
				}
			},
		});
		startup.mark("kernelReady");
		// 进程登记已在 onSpawn 回调完成（首启 spawn 时即登记，respawn 换 pid 时重登）。
		clearInterval(trickle);
		setProgress(98, t("loadingInterface"));
		// 内核页面渲染完成 → 关启动页、显示主窗口
		mainWindow.webContents.once("did-finish-load", () => {
			startup.mark("didFinishLoad");
			setProgress(100, t("ready"));
			// 首次出帧探测：能从渲染进程拿到一帧 rAF 回值，说明合成器确实在出帧
			// （之前这一段完全无日志，是「启动很久才渲染出界面」的定位盲区）。
			mainWindow.webContents
				.executeJavaScript(
					"new Promise(r=>requestAnimationFrame(()=>r(Math.round(performance.now()))))",
				)
				.then(() => {
					startup.mark("firstFrame");
					// 先出帧再显窗：原实现在 did-finish-load 后立即 reveal，windowShown 早于
					// firstFrame，用户先看到一个白窗/半渲染页面（跳平台问题：macOS 同样存在）。
					// 显窗放在 summary 日志之前：否则 windowShown 落在日志之后，时间线里看不到它，
					// 「windowShown 是否晚于 firstFrame」就无法从 [startup] 行自证。
					revealMainWindow();
					log.info(
						`[startup] 主进程模块加载起点=+${BOOT_OFFSET_MS}ms ${startup.summary()}`,
					);
				})
				.catch(() => {
					log.info(
						`[startup] 首帧探测失败 主进程模块加载起点=+${BOOT_OFFSET_MS}ms ${startup.summary()}`,
					);
					// 探测失败也要显窗，不能把用户永远困在启动页
					revealMainWindow();
				});
		});
		// 主窗口渲染进程异常：卡死/崩溃/加载失败都要留痕（否则表现为「白窗口卡住」）
		mainWindow.webContents.on("unresponsive", () =>
			log.error("[startup] 主窗口渲染进程无响应（界面卡死）"),
		);
		// 渲染进程 console（含未捕获异常 / 未处理 Promise 拒绝）转发进日志：
		// 崩溃前最后几行错误只有 renderer 自己知道，以前完全拿不到
		mainWindow.webContents.on("console-message", (detail) =>
			relayRendererConsole(detail),
		);
		// 崩溃后自愈（重载 / 崩溃提示页），否则窗口永久白屏直到用户退出重开
		mainWindow.webContents.on("render-process-gone", (_e, d) => {
			log.error(
				`[startup] 主窗口渲染进程退出: ${JSON.stringify(d)} url=${mainUrl || "(未加载)"}`,
			);
			recoverRendererCrash(d);
		});
		mainWindow.webContents.on(
			"did-fail-load",
			(_e, code, desc, url) =>
				log.error(`[startup] 主窗口页面加载失败 code=${code} ${desc} ${url}`),
		);
		startup.mark("loadURL");
		mainUrl = `http://127.0.0.1:${actualPort}`;
		mainWindow.loadURL(mainUrl);
	} catch (e) {
		clearInterval(trickle);
		log.error("kernel 启动失败", e);
		// 错误：切到主窗口显示（主窗口带标题栏可关闭/重试），启动页退出
		setProgress(-1, t("kernelStartFailed"));
		mainWindow.webContents.once("did-finish-load", revealMainWindow);
		mainWindow.loadURL(
			"data:text/html;charset=utf-8,<body style='font-family:system-ui;padding:48px;color:#a00'>" +
				t("kernelStartFailed") +
				": " +
				String(e.message || e) +
				"</body>",
		);
	}
});

/** 立即退出（app.exit / process.exit）前的同步收尾：这些路径**不会**触发 before-quit，
 *  必须手动停 kernel 进程树并注销登记——否则整个 kernel 树成为无人回收的孤儿。 */
function syncExitCleanup() {
	try {
		if (sidecar) sidecar.stop();
	} catch {}
	try {
		const pid = registeredKernelPid ?? sidecar?.pid;
		if (pid != null) unregisterProcess(pid, registryOpts);
	} catch {}
}
async function cleanup() {
	log.info("退出清理");
	try {
		if (sidecar) sidecar.stop();
	} catch {}
	try {
		// 宠物窗口：先把位置/缩放落盘，再销毁窗口（透明窗口不随主窗口销毁自动回收）
		if (petWindow) petWindow.dispose();
	} catch (e) {
		log.error("[pet] 退出清理失败", e);
	}
	// best-effort 自删：进程退出时清掉登记，避免残留（即使自删失败，下次启动清扫也会兜底）
	try {
		const pid = registeredKernelPid ?? sidecar?.pid;
		if (pid != null) unregisterProcess(pid, registryOpts);
	} catch {}
	await log.flush();
}
app.on("before-quit", () => {
	isQuitting = true;
	cleanup();
	if (isUpdating) return;
	// 兜底清扫：清登记簿里我方残留（如运行期 kernel 重启换了 pid、或自删登记失败）。
	// sweepRegistry 全程同步（loadRegistry/三重校验/杀伐均为 sync + spawnSync），
	// 在同步监听器里直接调用即同步杀完——杀进程是 spawnSync 阻塞完成的，
	// 不存在“调了 async 不 await 就退出导致没杀到”的窗口（cleanup 里 sidecar.stop 同样同步阻塞）。
	try {
		const r = sweepRegistry(registryOpts);
		if (
			r.killed.length ||
			r.deleted.length ||
			r.skipped.length ||
			r.errors.length
		) {
			log.info(
				`[registry] 退出兜底清扫: killed=[${r.killed.join(",") || "无"}] ` +
					`deleted=[${r.deleted.join(",") || "无"}] skipped=[${r.skipped.join(",") || "无"}] ` +
					`errors=[${r.errors.map((e) => `${e.pid}:${e.reason}`).join(";") || "无"}]`,
			);
		}
	} catch (e) {
		log.error("[registry] 退出兜底清扫失败", e);
	}
});

// 窗口关闭 → 隐藏到托盘；保持后台运行（真正退出时不阻止）
app.on("window-all-closed", (event) => {
	if (!isQuitting) event.preventDefault();
});

// macOS 点 Dock 图标 / 重新激活时恢复窗口
app.on("activate", () => {
	if (kernelReady && mainWindow) activateApp();
	else if (splashWindow) activateApp();
	else createWindow();
});

process.on("SIGINT", () => app.quit());
process.on("SIGTERM", () => app.quit());

// 已销毁窗口的系统事件竞态兑底。
// Electron 内部在窗口对象释放之后才处理 macOS 的可见性/遮挡通知时，会抛
// “Object has been destroyed”（堆栈在 BrowserWindow.visibilityChanged / BrowserWindow.emit），
// 这是 Electron 自身的竞态，从窗口侧无法完全消除；而未捕获异常会让主进程弹原生错误框
// （“A JavaScript error occurred in the main process”）。这里只对这一类做窄兑底：记日志后忽略；
// 其余未捕获异常保留原有行为（记录堆栈后退出），不把真问题藏起来。
process.on("uncaughtException", (err) => {
	const msg = String((err && err.message) || err || "");
	if (msg.includes("Object has been destroyed")) {
		log.error(
			`[pet] 忽略已销毁窗口的系统事件竞态（Electron 内部，不影响功能）：${msg}`,
		);
		return;
	}
	log.error(`未捕获异常：${(err && err.stack) || msg}`);
	// 立即退出不触发 before-quit：先停 kernel 进程树、注销登记（否则整树孤儿化）
	syncExitCleanup();
	process.exit(1);
});
