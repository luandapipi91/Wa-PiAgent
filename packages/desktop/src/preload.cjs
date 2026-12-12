// Preload 脚本：通过 contextBridge 暴露安全的 Electron 原生 API 给渲染进程。
// 解决 navigator.clipboard.writeText 在 Electron 中的兼容性问题。
const {
	contextBridge,
	clipboard,
	nativeImage,
	ipcRenderer,
	webUtils,
} = require("electron");

contextBridge.exposeInMainWorld("waPiClipboard", {
	writeText: (text) => clipboard.writeText(text),
	writeImage: (base64Png) => {
		const img = nativeImage.createFromDataURL(
			`data:image/png;base64,${base64Png}`,
		);
		clipboard.writeImage(img);
	},
});

// 端口占用时启动页「换端口启动」/「退出」按钮调用：
// - switchPortStart：主进程找可用端口后 relaunch 带新端口
// - quit：直接退出应用（splash 无边框，错误态下的主动退出途径）
contextBridge.exposeInMainWorld("waPiApp", {
	/** 宿主平台（同步值，不走 IPC）：前端据此决定标题栏形态——
	 *  macOS 自绘（左侧红绿灯）、Windows 自绘（右侧系统按钮 + titleBarOverlay）、
	 *  Linux 保留原生窗口框。 */
	platform: process.platform,
	/** 自绘标题栏同步配色（Windows 专用；其它平台主进程静默忽略） */
	setTitleBarOverlay: (opts) =>
		ipcRenderer.invoke("window:set-titlebar-overlay", opts),
	restartAfterPortKill: () => ipcRenderer.invoke("app:restart-after-port-kill"),
	switchPortStart: () => ipcRenderer.invoke("app:switch-port-start"),
	quit: () => ipcRenderer.invoke("app:quit"),
	// 依赖安装失败错误页「重试」：重启应用重新执行依赖安装
	retryInstall: () => ipcRenderer.invoke("app:retry-install"),
	// 大文件附件降级用：从渲染进程的 File 对象取真实文件系统路径
	// （contextIsolation:true 下渲染进程无法直接访问 webUtils）。
	// Electron 32+ 废弃了 File.path，必须经此 API 获取。
	getPathForFile: (file) => webUtils.getPathForFile(file),
	// 开机自启：读取/设置系统登录项
	getLoginItem: () => ipcRenderer.invoke("app:get-login-item"),
	setLoginItem: (enabled) => ipcRenderer.invoke("app:set-login-item", enabled),
	// 原生系统文件选择对话框：附件「选择要发送的文件」（多选，返回路径数组，取消返回 []）
	showOpenFileDialog: () => ipcRenderer.invoke("dialog:open-files"),
	// 原生系统目录选择对话框：技能「添加目录」（返回目录路径，取消返回 null）
	showOpenDirectoryDialog: () => ipcRenderer.invoke("dialog:open-directory"),
	// 在系统文件管理器定位路径：技能「打开技能文件夹」
	showItemInFolder: (filePath) =>
		ipcRenderer.invoke("shell:show-item-in-folder", filePath),
	// 用系统默认浏览器打开链接：OAuth 授权链接/设备码验证页
	openExternal: (url) => ipcRenderer.invoke("shell:open-external", url),
});

// 外链子窗口地址栏（link-window.html）专用：加载/同步地址。
// 仅子窗口壳页面调用；主窗口/splash 页面不会触发这些 IPC。
contextBridge.exposeInMainWorld("waPiLinkWin", {
	load: (url) => ipcRenderer.send("linkwin:load", String(url)),
	ready: () => ipcRenderer.send("linkwin:ready"),
	onUrlChanged: (callback) => {
		const listener = (_event, url) => callback(url);
		ipcRenderer.on("linkwin:url-changed", listener);
		return () => ipcRenderer.removeListener("linkwin:url-changed", listener);
	},
});

// 预览独立窗口（浮动模式的承载窗口）桥：
// 浮动预览不再是主窗口内的 DOM 浮层，而是真正的系统窗口。
// - 主窗口侧：open 开窗（带初始 path/sessionId/屏幕坐标）、cmd 下发窗口指令、onEvent 接独立窗口上报
// - 独立窗口侧：act 上报动作（最小化/关闭/切回内嵌/元素回传）、setSize 缩放手柄、onEvent 收主窗口指令
// 两侧共用 onEvent（主进程统一用 previewwin:event 下行），按消息 type 自行分发。
contextBridge.exposeInMainWorld("waPiModKey", {
	/** Ctrl/Meta 单按松开（主进程 before-input-event 单点判定后转发，预览「选择元素」切换用） */
	onTapModKey: (cb) => {
		const listener = () => cb();
		ipcRenderer.on("wa-pi:modkey-tap", listener);
		return () => ipcRenderer.removeListener("wa-pi:modkey-tap", listener);
	},
});
/**
 * 独立窗口 IPC 桥工厂：主窗口与各独立窗口（html 预览 / 文件预览）同构的五方法桥。
 * 通道前缀按窗口类型区分（previewwin / filepreviewwin），主进程侧同名通道各自独立接线。
 */
const exposePreviewBridge = (name, prefix) => {
	contextBridge.exposeInMainWorld(name, {
		open: (payload) => ipcRenderer.invoke(`${prefix}:open`, payload),
		cmd: (payload) => ipcRenderer.send(`${prefix}:cmd`, payload),
		act: (payload) => ipcRenderer.send(`${prefix}:act`, payload),
		setSize: (size) => ipcRenderer.send(`${prefix}:set-size`, size),
		onEvent: (callback) => {
			const listener = (_event, payload) => callback(payload);
			ipcRenderer.on(`${prefix}:event`, listener);
			return () => ipcRenderer.removeListener(`${prefix}:event`, listener);
		},
	});
};
exposePreviewBridge("waPiPreviewWin", "previewwin");
exposePreviewBridge("waPiFilePreviewWin", "filepreviewwin");

// 自动更新桥接：暴露给渲染进程（系统设置 → 关于 页签）
// IPC 通道由 updater/updater.cjs 的 setupUpdater 注册。
contextBridge.exposeInMainWorld("waPiUpdater", {
	getInfo: () => ipcRenderer.invoke("updater:get-info"),
	check: () => ipcRenderer.invoke("updater:check"),
	download: () => ipcRenderer.invoke("updater:download"),
	quitAndInstall: () => ipcRenderer.invoke("updater:quit-and-install"),
	onEvent: (callback) => {
		const listener = (_event, payload) => callback(payload);
		ipcRenderer.on("updater:event", listener);
		return () => ipcRenderer.removeListener("updater:event", listener);
	},
});

// 系统通知桥接：send 触发主进程发系统通知（payload 透传，主进程负责前台拦截）；
// onAction 接通知点击下发的 action 载荷，返回解绑函数。
// IPC 通道由 notice/notice.cjs 的 setupNotice 注册。
contextBridge.exposeInMainWorld("waPiNotice", {
	send: (payload) => ipcRenderer.invoke("notice:send", payload),
	onAction: (callback) => {
		const listener = (_event, action) => callback(action);
		ipcRenderer.on("notice:action", listener);
		return () => ipcRenderer.removeListener("notice:action", listener);
	},
});

// 通知卡片窗口桥（notice-card.html 专用）：上行卡片事件 / 下行队列同步。
// notice-card 窗口加载本 preload（同 link-window 复用模式），仅卡片页面会触发这些 IPC。
// IPC 通道由 notice/notice-card-window.cjs 的 createNoticeCardController 注册。
contextBridge.exposeInMainWorld("waPiNoticeCard", {
	sendNoticeEvent: (evt) => ipcRenderer.send("notice-card:event", evt),
	onCardUpdate: (callback) => {
		const listener = (_event, payload) => callback(payload);
		ipcRenderer.on("notice-card:update", listener);
		return () => ipcRenderer.removeListener("notice-card:update", listener);
	},
});

// 桌面宠物桥（主窗口侧）：开关同步 + 任务完成庆祝转发 + 宠物窗口关闭回执。
// 宠物窗口自身用 src/pet-preload.cjs（暴露页面约定的 window.guaguaHost）。
contextBridge.exposeInMainWorld("waPiPet", {
	setEnabled: (enabled) => ipcRenderer.send("petwin:set-enabled", enabled === true),
	celebrate: () => ipcRenderer.send("petwin:celebrate"),
	onEvent: (callback) => {
		const listener = (_event, payload) => callback(payload);
		ipcRenderer.on("petwin:event", listener);
		return () => ipcRenderer.removeListener("petwin:event", listener);
	},
});
