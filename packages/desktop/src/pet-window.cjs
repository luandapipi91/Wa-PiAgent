// 桌面宠物窗口（呱呱）的 Electron 侧实现：显示器信息转换、配置持久化、建窗/销窗与 IPC。
// 画面本体是 src/assets/pet.html（单文件零依赖，由交付件移植而来）。
// 依赖全部经参数注入（BrowserWindow/ipcMain/screen/log/...），便于单测——风格同 util/native-dialogs.cjs。
const path = require("node:path");
const fs = require("node:fs");

/** 宠物窗口基准尺寸（页面的 #win 在 100% 缩放下的尺寸） */
const PET_BASE_W = 260;
const PET_BASE_H = 258;
/** 宠物窗口的固定尺寸：取「最大缩放下的宠物」与「两级菜单所需」的较大者。
 *  窗口几何恒定后，缩放只改窗口内部，菜单 / 锚点 / 穿透都不再受缩放影响。 */
const PET_WIN_W = 560;
const PET_WIN_H = 660;
/** 配置写盘节流：页面溜达时会持续移动窗口，按调用频率直写会高频落盘 */
const CONFIG_WRITE_MS = 1000;

/** Electron 矩形（{x,y,width,height}）→ 页面用的 {l,t,r,b}（等价 Qt 的虚拟屏矩形） */
function rectOf(src) {
	const x = Math.round(Number(src && src.x) || 0);
	const y = Math.round(Number(src && src.y) || 0);
	const w = Math.round(Number(src && src.width) || 0);
	const h = Math.round(Number(src && src.height) || 0);
	return { l: x, t: y, r: x + w, b: y + h };
}

/**
 * 显示器列表 → 页面需要的 { virt, screens }
 *  - virt：各屏 bounds 的并集，作为拖拽/溜达的边界（等价 Qt virtualGeometry）
 *  - screens：各屏 workArea 转 {l,t,r,b}（避开任务栏/Dock）
 * 拿不到显示器时回落到固定虚拟屏，页面照常工作（只在浏览器预览模式下才会走到）。
 */
function collectScreens(displays) {
	const list = Array.isArray(displays) ? displays : [];
	if (!list.length) {
		const fallback = { l: 0, t: 0, r: 1920, b: 1040 };
		return { virt: fallback, screens: [fallback] };
	}
	const bounds = list.map((d) => rectOf(d && d.bounds));
	const works = list.map((d) => rectOf(d && d.workArea));
	const virt = {
		l: Math.min(...bounds.map((r) => r.l)),
		t: Math.min(...bounds.map((r) => r.t)),
		r: Math.max(...bounds.map((r) => r.r)),
		b: Math.max(...bounds.map((r) => r.b)),
	};
	return { virt, screens: works };
}

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

/**
 * 窗口坐标只接受 int32 范围内的整数。
 * Number.isFinite 挡不住 1e21 / 2147483648 这类「有限但越界」的值，把它们交给原生
 * setPosition 会抛「Error processing argument at index N, conversion failure from」，
 * 该异常冒泡到主进程顶层 uncaughtException 就是 process.exit(1)（2026-09-23 桌宠移动
 * 时主进程闪退的现场）。越界返回 null，由调用方丢弃这一帧坐标。
 */
const toInt32Coord = (v) => {
	const n = Math.round(Number(v));
	if (!Number.isFinite(n) || n < INT32_MIN || n > INT32_MAX) return null;
	return n;
};

/**
 * 宠物配置存储（guagua_config.json，格式 { scale, wander, pos:{x,y} }，与 PySide6 版共用格式）。
 * set 合并白名单字段后按 delayMs 节流落盘；flush 立即落盘（退出前调用）。
 */
function createConfigStore(filePath, options = {}) {
	const delayMs = Number.isFinite(options.delayMs)
		? options.delayMs
		: CONFIG_WRITE_MS;
	let cache = null;
	let timer = null;

	const read = () => {
		if (cache) return cache;
		try {
			const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
			cache = parsed && typeof parsed === "object" ? parsed : {};
		} catch {
			cache = {};
		}
		return cache;
	};

	const flush = () => {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		if (!cache) return;
		try {
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, JSON.stringify(cache), "utf8");
		} catch {
			/* 写盘失败只影响位置/缩放记忆，不影响宠物运行 */
		}
	};

	const set = (patch) => {
		const next = patch && typeof patch === "object" ? patch : {};
		const merged = { ...read() };
		if (Number.isFinite(Number(next.scale))) merged.scale = Number(next.scale);
		if (typeof next.wander === "boolean") merged.wander = next.wander;
		const p = next.pos;
		if (p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))) {
			merged.pos = { x: Math.round(Number(p.x)), y: Math.round(Number(p.y)) };
		}
		cache = merged;
		if (timer) clearTimeout(timer);
		timer = setTimeout(flush, delayMs);
	};

	return { read, set, flush };
}

/**
 * 探测原生宠物 exe（win32 专属，呱呱 C++ 版）：
 *  - 打包态：<resourcesPath>/pet/guagua.exe
 *  - 开发态：<repo>/packages/desktop/native/pet/dist/guagua.exe（build:native 产物，任务 12 生成）
 * 非 win32 或文件缺失 → null（走 BrowserWindow fallback）。
 * opts 可注入 platform/isPackaged/resourcesPath/existsSync 便于单测（风格同本文件其余注入点）。
 */
function resolveNativeExe(opts = {}) {
	const platform = opts.platform || process.platform;
	if (platform !== "win32") return null;
	const exists =
		opts.existsSync ||
		((p) => {
			try {
				return fs.existsSync(p);
			} catch {
				return false;
			}
		});
	const candidates = opts.isPackaged
		? [path.join(String(opts.resourcesPath || process.resourcesPath || ""), "pet", "guagua.exe")]
		: [path.join(__dirname, "..", "native", "pet", "dist", "guagua.exe")];
	for (const p of candidates) {
		try {
			if (exists(p)) return p;
		} catch {
			/* 探测失败视同缺失 */
		}
	}
	return null;
}

/** native 模式 shutdown 后等待 exit 的时限，超时强杀兜底（审查重点 5） */
const NATIVE_KILL_MS = 1500;

/**
 * 原生宠物控制器：spawn guagua.exe + 命名管道接线（win32 主路径，任务 11）。
 * 协议（账本 #10/#11，与 native/pet/src/pipe_client.cpp 逐字对齐）：
 *  - 宿主 net.createServer 监听 \\.\pipe\wapi-pet-<pid>-<rand>，管道名经 spawn 参数 --pipe 下发；
 *  - host→pet（\n 结尾行）：{"cmd":"hello","config":<路径>} / {"cmd":"celebrate"} / {"cmd":"shutdown"}
 *  - pet→host：{"evt":"ready"/"show-main"/"closed"}
 * 配置由 exe 自读写（exitGracefully 落盘，格式兼容），宿主不再做 pet:save-config 节流。
 * 返回与 browser 版同形的 { setEnabled, celebrate, flush, dispose, getWindow, isOpen }。
 */
function createNativePetController(deps, exePath) {
	const { ipcMain, log, configFile } = deps;
	const onPetClosed = typeof deps.onPetClosed === "function" ? deps.onPetClosed : null;
	const onShowMain = typeof deps.onShowMain === "function" ? deps.onShowMain : null;
	const spawnFn = deps.spawn || require("node:child_process").spawn;
	const net = deps.net || require("node:net");

	// 命名管道：pid 隔离多实例，rand 防同进程重启用名冲突
	const pipeName = `\\\\.\\pipe\\wapi-pet-${process.pid}-${Math.random()
		.toString(36)
		.slice(2, 10)}`;

	let server = null; // 管道服务端（随子进程生命周期开/关）
	let socket = null; // exe 连入的连接
	let child = null; // 当前子进程句柄（含退出中的）
	let ready = false; // 已收到 evt:ready（isOpen 的依据）
	let stopping = false; // shutdown 等待 exit 中
	let pendingSpawn = false; // shutdown 等待期来了 setEnabled(true) → exit 后 respawn
	let enabledTarget = false; // 开关目标态（判定「意外退出补回执」用）
	let answeredClosed = false; // exe 已发 evt:closed（防重复回执）
	let buffer = "";

	const closeServer = () => {
		if (!server) return;
		try {
			server.close();
		} catch {
			/* 关闭失败不影响后续 */
		}
		server = null;
	};

	const writeLine = (obj) => {
		if (!socket) return false;
		try {
			socket.write(`${JSON.stringify(obj)}\n`);
			return true;
		} catch (e) {
			log?.error?.("[pet] 管道写入失败", e);
			return false;
		}
	};

	const handleLine = (line) => {
		let msg;
		try {
			msg = JSON.parse(line);
		} catch {
			return; // 非 JSON 行忽略（向前兼容）
		}
		if (!msg || typeof msg !== "object") return;
		if (msg.evt === "ready") {
			ready = true;
		} else if (msg.evt === "show-main") {
			// 点击宠物唤回主窗口：与 Electron 模式同一条 onShowMain 链路（main.cjs 强制激活应用）
			if (onShowMain) onShowMain();
		} else if (msg.evt === "closed") {
			// exe 优雅退出回执：与 Electron 模式同一回执链路，App.tsx 把设置开关同步置关
			answeredClosed = true;
			if (onPetClosed) onPetClosed();
		}
		// hello/未知消息忽略（cmd 均为 host→pet 方向，这里只消费 evt）
	};

	const spawnExe = () => {
		const c = spawnFn(exePath, ["--pipe", pipeName, "--config", configFile], {
			windowsHide: true,
		});
		c.on?.("exit", () => {
			if (child !== c) return;
			const wantRespawn = pendingSpawn;
			const wasAnswered = answeredClosed;
			// 先清句柄再谈 respawn（审查重点 5：仅一个存活子进程）
			child = null;
			socket = null;
			ready = false;
			stopping = false;
			pendingSpawn = false;
			answeredClosed = false;
			closeServer();
			if (wantRespawn) {
				start();
				return;
			}
			// 意外退出（开着却死了、exe 没来得及发 closed）→ 补发回执同步开关；
			// 用户主动关闭（enabledTarget=false）或已回执过则不补。
			if (!wasAnswered && enabledTarget && onPetClosed) onPetClosed();
		});
		// spawn 失败/进程错误不冒泡到顶层 uncaughtException
		c.on?.("error", (e) => log?.error?.("[pet] guagua.exe 进程错误", e));
		child = c;
	};

	const start = () => {
		const srv = net.createServer((conn) => {
			socket = conn;
			buffer = "";
			// hello 两字段（无 pipe）：exe 收到后校验/更新 config 路径（与 --config 一致时幂等）
			writeLine({ cmd: "hello", config: configFile });
			conn.on?.("data", (chunk) => {
				buffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
				let idx;
				while ((idx = buffer.indexOf("\n")) >= 0) {
					const line = buffer.slice(0, idx).trim();
					buffer = buffer.slice(idx + 1);
					if (line) handleLine(line);
				}
			});
			// 审查 I-1：异步写失败（exe 已退、管道已断但 exit 未送达的窗口期写 shutdown/celebrate）
			// 走 error 事件而非 writeLine 的同步 try/catch——不挂监听器就是 uncaughtException →
			// main.cjs 顶层兜底 process.exit(1) 整应用闪退（2026-09-23 同类事故）。断线场景本就
			// 由 exe 断线自杀 / child exit 清理兜底，这里只记日志。
			conn.on?.("error", (e) => log?.error?.("[pet] 管道连接错误", e));
			// 断线即复位连接态：isOpen 不再陈旧（exe 若仍存活会因断线自杀，exit 走统一清理）
			conn.on?.("close", () => {
				if (socket === conn) {
					socket = null;
					ready = false;
				}
			});
		});
		srv.on?.("error", (e) => log?.error?.("[pet] 管道监听失败", e));
		server = srv;
		// 先监听、后 spawn：exe 启动即 connect，服务端必须先就绪
		srv.listen(pipeName, () => {
			if (server === srv) spawnExe();
		});
	};

	const stop = () => {
		pendingSpawn = false;
		const c = child;
		if (!c) {
			closeServer();
			return;
		}
		stopping = true;
		// shutdown：写管道（exe 落盘 + 发 closed + ExitProcess(0)）；等 exit，超时强杀兜底
		writeLine({ cmd: "shutdown" });
		const killer = setTimeout(() => {
			try {
				c.kill();
			} catch (e) {
				log?.error?.("[pet] 强杀 guagua.exe 失败", e);
			}
		}, NATIVE_KILL_MS);
		// 不挂住进程退出：Node 侧真退出时管道断开，exe 检测断线自杀（app.cpp exitGracefully）
		killer.unref?.();
	};

	const setEnabled = (enabled) => {
		if (enabled) {
			enabledTarget = true;
			if (child) {
				// 已有存活句柄（正常开态）不重复 spawn；旧进程退出中 → 排队 respawn
				if (stopping) pendingSpawn = true;
				return;
			}
			start();
		} else {
			enabledTarget = false;
			stop();
		}
	};

	// 主窗口 → 主进程的两个通道在 native 模式同样生效（sender 校验与 Electron 模式一致）
	const getMainWindow = typeof deps.getMainWindow === "function" ? deps.getMainWindow : null;
	const isMainSender = (event) => {
		const main = getMainWindow ? getMainWindow() : null;
		return (
			Boolean(main) && !main.isDestroyed?.() && event.sender === main.webContents
		);
	};
	ipcMain?.on?.("petwin:set-enabled", (event, enabled) => {
		if (!isMainSender(event)) return;
		setEnabled(Boolean(enabled));
	});
	ipcMain?.on?.("petwin:celebrate", (event) => {
		if (!isMainSender(event)) return;
		writeLine({ cmd: "celebrate" });
	});

	return {
		setEnabled,
		celebrate: () => writeLine({ cmd: "celebrate" }),
		flush: () => {}, // native 模式配置由 exe 自读写（exitGracefully 落盘），宿主无节流写盘
		dispose: () => {
			enabledTarget = false;
			stop();
		},
		getWindow: () => null, // native 模式无 BrowserWindow
		isOpen: () => ready,
	};
}

/**
 * BrowserWindow fallback 控制器（原实现整体，非 win32 / exe 缺失时的兜底路径，E2E 13 个 spec 不改的保证）。
 * 依赖注入便于单测；所有 IPC 均校验 event.sender（主窗口请求与宠物窗口请求分开校验）。
 */
function createBrowserPetController(deps = {}) {
	// 解构放在函数体内而不是参数表：参数表里带默认值（platform = ...）会让 tsc 推断出参数对象类型，
	// 测试里传 mock 依赖会被多余属性检查拦下（报 “不存在于类型 { platform?: Platform }”）。
	const {
		BrowserWindow,
		ipcMain,
		screen,
		log,
		app,
		configFile,
		getMainWindow,
		onPetClosed,
		onShowMain,
	} = deps;
	const platform = deps.platform || process.platform;
	let petWin = null;
	const config = createConfigStore(configFile);
	const petPreload = path.join(__dirname, "pet-preload.cjs");
	const petHtml = path.join(__dirname, "assets", "pet.html");

	const isPetSender = (event) =>
		Boolean(petWin) &&
		!petWin.isDestroyed() &&
		event.sender === petWin.webContents;

	const isMainSender = (event) => {
		const main = typeof getMainWindow === "function" ? getMainWindow() : null;
		return (
			Boolean(main) && !main.isDestroyed?.() && event.sender === main.webContents
		);
	};

	/** 无历史位置时的默认摆放：主屏右下角（宠物页面 boot 后会按记忆位置自行校正） */
	const defaultBounds = () => {
		let area = { x: 0, y: 0, width: 1920, height: 1080 };
		try {
			area = screen.getPrimaryDisplay().workArea;
		} catch {
			/* 拿不到就用兜底矩形 */
		}
		return {
			x: Math.round(area.x + area.width - PET_WIN_W - 20),
			y: Math.round(area.y + area.height - PET_WIN_H - 60),
			width: PET_WIN_W,
			height: PET_WIN_H,
		};
	};

	// 只有内部通道（菜单「关闭桌面宠物」/ 设置开关）才允许真正关闭，
	// 其它任何关闭请求（cmd+w、窗口菜单、系统）一律拦下。
	let allowClose = false;
	// 应用退出必须放行：否则退出流程会被 close 拦截卡住，整个应用退不掉。
	if (app && typeof app.on === "function") {
		app.on("before-quit", () => { allowClose = true; });
	}
	const create = () => {
		if (petWin && !petWin.isDestroyed()) return petWin;
		allowClose = false;
		const bounds = defaultBounds();
		petWin = new BrowserWindow({
			...bounds,
			transparent: true, // 逐像素透明（配合页面 body.transparent-host）
			frame: false, // 无边框
			resizable: false,
			// 不出现在系统的窗口列表里（macOS 的「窗口」菜单 / Dock 右键列表）：
			// panel 是 NSPanel，不参与系统的普通窗口枚举，顺带也不抢焦点、不进 Cmd+Tab。
			type: "panel",
			skipTaskbar: true, // 不占任务栏（Windows / Linux）
			hasShadow: false, // 透明窗口必须去掉窗口投影
			useContentSize: true, // 尺寸=内容尺寸，配合页面的缩放换算
			show: false, // 等页面加载完再显示，避免空白帧
			// 置顶（需求变更）：点击其它应用后不被遮挡。macOS 默认 floating 层级，
			// 高于普通应用窗口、不抢焦点；交付说明原写的「普通窗口层级」已按用户要求改掉。
			alwaysOnTop: true,
			webPreferences: {
				nodeIntegration: false,
				contextIsolation: true,
				sandbox: false, // preload 需要 require('electron')
				preload: petPreload,
			},
		});
		const win = petWin;
		// 双保险：显式声明不从「窗口」菜单里列出（panel 已不参与枚举，这里再声明一次）。
		win.excludedFromShownWindowsMenu = true;
		win.webContents.once("did-finish-load", () => {
			if (win && !win.isDestroyed()) win.show();
		});
		// 拦下系统关闭（cmd+w / 窗口菜单 / 系统）：只有内部 destroy() 设置的
		// allowClose 才放行，否则宠物会被意外关掉且难以恢复。
		win.on("close", (e) => {
			if (!allowClose) e.preventDefault();
		});
		win.on("closed", () => {
			if (petWin === win) petWin = null;
		});
		win.loadFile(petHtml);
		return petWin;
	};

	const destroy = () => {
		if (!petWin || petWin.isDestroyed()) {
			petWin = null;
			return;
		}
		const win = petWin;
		petWin = null;
		allowClose = true; // 内部销毁：放行随后的 close
		try {
			// 先 hide 再 close：hide 让「窗口可见性变化」在对象仍存活时先处理完，
			// 降低销毁瞬间与系统可见性/遮挡通知（macOS 异步到达）的竞态。
			if (typeof win.isVisible === "function" && win.isVisible()) win.hide();
		} catch {
			/* hide 失败不影响后续 close */
		}
		try {
			// 走正常关闭流程（close），不用 destroy：destroy 是强制销毁、不触发关闭流程，
			// 系统可见性变化事件会在对象已释放之后才被 Electron 内部钩子处理 → 主进程抛
			// “Object has been destroyed”（BrowserWindow.visibilityChanged）。
			// 仓库既有窗口（预览窗口）同样只用 hide / close。
			win.close();
		} catch (e) {
			log?.error?.("[pet] 关闭宠物窗口失败", e);
		}
	};

	/** 透明区域穿透：forward 让穿透态仍能收到 mousemove（macOS/Windows 支持，Linux 忽略） */
	const applyClickThrough = (flag) => {
		if (!petWin || petWin.isDestroyed()) return;
		try {
			if (flag) {
				if (platform === "linux") petWin.setIgnoreMouseEvents(true);
				else petWin.setIgnoreMouseEvents(true, { forward: true });
			} else {
				petWin.setIgnoreMouseEvents(false);
			}
		} catch (e) {
			log?.error?.("[pet] 切换点击穿透失败", e);
		}
	};

	// ---- IPC：主窗口 → 主进程 ----
	// 点击宠物 → 把主窗口提到最前：主窗口收起时连 Dock 图标都被隐藏，那时宠物是
	// 唯一入口；而窗口开着但被其它应用盖住时，同样需要置顶——所以不能以
	// 「窗口已可见」作为跳过条件（用户报告：那样点了完全没反应）。
	ipcMain.on("pet:show-main", (event) => {
		if (!isPetSender(event)) return;
		const main = typeof getMainWindow === "function" ? getMainWindow() : null;
		if (!main || main.isDestroyed()) return;
		if (typeof onShowMain === "function") onShowMain();
	});

	ipcMain.on("petwin:set-enabled", (event, enabled) => {
		if (!isMainSender(event)) return;
		if (enabled === true) create();
		else destroy();
	});

	ipcMain.on("petwin:celebrate", (event) => {
		if (!isMainSender(event)) return;
		if (!petWin || petWin.isDestroyed()) return;
		petWin.webContents.send("petwin:celebrate");
	});

	// ---- IPC：宠物窗口 → 主进程 ----
	ipcMain.on("pet:move", (event, x, y) => {
		if (!isPetSender(event)) return;
		const nx = toInt32Coord(x);
		const ny = toInt32Coord(y);
		if (nx === null || ny === null) return;
		// 原生调用兜底：窗口可能刚被销毁、或参数被底层拒绝——异常一旦冒到顶层
		// uncaughtException 就是整个应用 process.exit(1)，不能让它出去。
		try {
			petWin.setPosition(nx, ny);
		} catch (e) {
			log?.error?.("[pet] 移动宠物窗口失败", e);
		}
	});

	ipcMain.on("pet:size", (event, w, h) => {
		if (!isPetSender(event)) return;
		const nw = toInt32Coord(w);
		const nh = toInt32Coord(h);
		if (nw === null || nh === null) return;
		try {
			petWin.setContentSize(Math.max(1, nw), Math.max(1, nh));
		} catch (e) {
			log?.error?.("[pet] 缩放宠物窗口失败", e);
		}
	});

	// 位置与尺寸一次下发（原子）：拆成 pet:move + pet:size 两次 IPC 时，窗口会出现
	// 「位置已变、尺寸未变」的中间态，拖动缩放滑条时表现为宠物在屏幕上乱跳。
	ipcMain.on("pet:bounds", (event, x, y, w, h) => {
		if (!isPetSender(event)) return;
		const nx = toInt32Coord(x);
		const ny = toInt32Coord(y);
		const nw = toInt32Coord(w);
		const nh = toInt32Coord(h);
		if (nx === null || ny === null || nw === null || nh === null) return;
		try {
			petWin.setBounds({
				x: nx,
				y: ny,
				width: Math.max(1, nw),
				height: Math.max(1, nh),
			});
		} catch (e) {
			log?.error?.("[pet] 设置宠物窗口几何失败", e);
		}
	});

	ipcMain.on("pet:click-through", (event, flag) => {
		if (!isPetSender(event)) return;
		applyClickThrough(flag === true);
	});

	ipcMain.handle("pet:cursor", () => {
		const p = screen.getCursorScreenPoint();
		// 顺带回报窗口的「实际」位置：窗口移动是异步的（setBounds 生效有延迟），
		// 页面自算的位置会短暂落后于实际，穿透判定用它就会误判成「光标不在青蛙上」
		// → 开启穿透 → 点不到（用户报告：刚打开时点一会儿才点得到，从功能第一版就存在）。
		let bounds = null;
		if (petWin && !petWin.isDestroyed()) {
			try {
				bounds = petWin.getBounds();
			} catch {
				bounds = null;
			}
		}
		return {
			x: Math.round(p.x),
			y: Math.round(p.y),
			winX: bounds ? Math.round(bounds.x) : null,
			winY: bounds ? Math.round(bounds.y) : null,
		};
	});

	// 页面用 sendSync 同步读取：必须用 ipcMain.on + event.returnValue
	ipcMain.on("pet:screens", (event) => {
		if (!isPetSender(event)) return;
		event.returnValue = collectScreens(screen.getAllDisplays());
	});

	ipcMain.on("pet:save-config", (event, cfg) => {
		if (!isPetSender(event)) return;
		config.set(cfg);
	});

	ipcMain.on("pet:load-config", (event) => {
		if (!isPetSender(event)) return;
		event.returnValue = config.read();
	});

	ipcMain.on("pet:close", (event) => {
		if (!isPetSender(event)) return;
		destroy();
		// 用户主动关闭 → 回执主窗口把设置开关置关（避免「设置了开、宠物却不在」的不一致）
		if (typeof onPetClosed === "function") onPetClosed();
	});

	return {
		setEnabled: (enabled) => {
			if (enabled) create();
			else destroy();
		},
		celebrate: () => {
			if (!petWin || petWin.isDestroyed()) return false;
			petWin.webContents.send("petwin:celebrate");
			return true;
		},
		flush: () => config.flush(),
		dispose: () => {
			config.flush();
			destroy();
		},
		getWindow: () => petWin,
		isOpen: () => Boolean(petWin) && !petWin.isDestroyed(),
	};
}

/**
 * 装配宠物窗口（对外唯一入口，main.cjs 装配点零变化）：
 * win32 且原生 exe 存在 → native 主路径（spawn guagua.exe + 命名管道）；
 * 否则 → BrowserWindow fallback（原路径，对外接口同形 { setEnabled, celebrate, flush, dispose, getWindow, isOpen }）。
 */
function setupPetWindow(deps = {}) {
	const platform = deps.platform || process.platform;
	const exePath = resolveNativeExe({
		platform,
		isPackaged: deps.isPackaged ?? deps.app?.isPackaged ?? false,
		resourcesPath: deps.resourcesPath || process.resourcesPath,
		existsSync: deps.existsSync,
	});
	if (exePath) {
		deps.log?.info?.(`[pet] 原生宠物 exe 就绪，走 native 主路径: ${exePath}`);
		return createNativePetController(deps, exePath);
	}
	return createBrowserPetController(deps);
}

module.exports = {
	collectScreens,
	createConfigStore,
	resolveNativeExe,
	setupPetWindow,
	PET_BASE_W,
	PET_BASE_H,
	PET_WIN_W,
	PET_WIN_H,
};
