/**
 * 打开系统默认浏览器。
 * 桌面端由 preload 注入的 waPiApp.openExternal 走主进程 shell.openExternal；
 * Web/开发模式下回退 window.open（可能被浏览器拦截，界面仍保留可点的链接）。
 */
export function openExternal(url: string): void {
	if (!/^https?:\/\//i.test(url)) return;
	const bridge = (window as { waPiApp?: { openExternal?: (url: string) => unknown } })
		.waPiApp;
	if (bridge?.openExternal) {
		void bridge.openExternal(url);
		return;
	}
	window.open(url, "_blank", "noopener");
}
