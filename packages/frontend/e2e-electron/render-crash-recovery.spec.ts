import {
	test,
	expect,
	_electron as electron,
	type ElectronApplication,
} from "@playwright/test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	ELECTRON_E2E_DIR,
	ELECTRON_E2E_PORT,
} from "../playwright.electron.config";

// 2026-12-10 白屏事故回归：主窗口渲染进程 native 崩溃（SIGSEGV / exitCode=11）后，
// 原实现只记一行日志，窗口永久空白、只能退出重开。
// 新行为：60s 内首次崩溃自动重载回主界面；同窗口再次崩溃改展示本地崩溃提示页。
// 本用例用 Electron 官方 webContents.forcefullyCrashRenderer() 触发真实 renderer 崩溃
// （等价于本机 11:19 那次 SIGSEGV），走完整的主进程 → 渲染进程崩溃 → 自愈链路。

const APP_CWD = join(import.meta.dirname, "..", "..", "desktop");
const USER_DATA_DIR = join(ELECTRON_E2E_DIR, "userdata-rendercrash");
const LOG_PATH = join(ELECTRON_E2E_DIR, "logs", "desktop.log");

function e2eEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && !key.startsWith("WA_PI_")) env[key] = value;
	}
	return {
		...env,
		WA_PI_DIR: ELECTRON_E2E_DIR,
		WA_PI_WS_PORT: String(ELECTRON_E2E_PORT),
		WA_PI_SKIP_AGENT_SEED: "1",
		WA_PI_CHANNELS_MOCK: "1",
	};
}

let app: ElectronApplication;

/** app.evaluate 在 launch 刚返回时可能报 "Resulting promise was garbage collected"：短重试 */
async function evalWithRetry<T>(
	fn: (_electron: any) => T | Promise<T>,
	timeoutMs = 30_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			return await app.evaluate(fn);
		} catch (e) {
			if (Date.now() > deadline) throw e;
			await new Promise((r) => setTimeout(r, 200));
		}
	}
}

/**
 * 主窗口标识：排除启动页(data:)、宠物、通知卡片、预览/外链窗口、崩溃提示页。
 * 注意：evaluate 的回调在主进程沙箱里执行，拿不到本模块作用域——必须内联，
 * 所以这里只保留一份注释、每个回调自带同名内联判断（写法参考 window-state spec）。
 */

/** 主窗口当前 URL（崩溃态时可能为空串） */
async function mainWindowUrl(): Promise<string> {
	return evalWithRetry(({ BrowserWindow }) => {
		const isMain = (u: string) =>
			!!u &&
			!u.startsWith("data:") &&
			!u.includes("pet.html") &&
			!u.includes("notice-card") &&
			!u.includes("link-window") &&
			!u.includes("preview") &&
			!u.includes("render-crashed");
		const w = BrowserWindow.getAllWindows().find(
			(x) => !x.isDestroyed() && isMain(x.webContents.getURL() || ""),
		);
		return w ? w.webContents.getURL() : "";
	});
}

/** 主窗口页面正文长度（渲染进程已死时 executeJavaScript 会 reject → 0） */
async function mainWindowBodyLength(): Promise<number> {
	return evalWithRetry(async ({ BrowserWindow }) => {
		const isMain = (u: string) =>
			!!u &&
			!u.startsWith("data:") &&
			!u.includes("pet.html") &&
			!u.includes("notice-card") &&
			!u.includes("link-window") &&
			!u.includes("preview") &&
			!u.includes("render-crashed");
		const w = BrowserWindow.getAllWindows().find(
			(x) => !x.isDestroyed() && isMain(x.webContents.getURL() || ""),
		);
		if (!w) return 0;
		try {
			return await w.webContents.executeJavaScript(
				"document.body ? document.body.innerText.length : 0",
			);
		} catch {
			return 0;
		}
	});
}

/** 崩溃提示页是否在展示 */
async function crashPageShown(): Promise<boolean> {
	return evalWithRetry(({ BrowserWindow }) =>
		BrowserWindow.getAllWindows().some(
			(x) =>
				!x.isDestroyed() &&
				(x.webContents.getURL() || "").includes("render-crashed.html"),
		),
	);
}

/** 等 desktop.log 出现某段文本（日志是异步 flush 的，需要轮询） */
async function waitForLog(needle: string, timeoutMs = 30_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			if (readFileSync(LOG_PATH, "utf8").includes(needle)) return true;
		} catch {
			// 日志文件尚未创建
		}
		if (Date.now() > deadline) return false;
		await new Promise((r) => setTimeout(r, 300));
	}
}

/** 让主窗口渲染进程崩溃（Electron 官方 API，reason=crashed） */
async function crashMainRenderer(): Promise<void> {
	await evalWithRetry(({ BrowserWindow }) => {
		const isMain = (u: string) =>
			!!u &&
			!u.startsWith("data:") &&
			!u.includes("pet.html") &&
			!u.includes("notice-card") &&
			!u.includes("link-window") &&
			!u.includes("preview") &&
			!u.includes("render-crashed");
		const w = BrowserWindow.getAllWindows().find(
			(x) => !x.isDestroyed() && isMain(x.webContents.getURL() || ""),
		);
		if (!w) throw new Error("找不到主窗口");
		w.webContents.forcefullyCrashRenderer();
		return true;
	});
}

test.beforeAll(async () => {
	rmSync(ELECTRON_E2E_DIR, { recursive: true, force: true });
	mkdirSync(USER_DATA_DIR, { recursive: true });
	app = await electron.launch({
		args: [".", `--user-data-dir=${USER_DATA_DIR}`],
		cwd: APP_CWD,
		env: e2eEnv(),
	});
});

test.afterAll(async () => {
	await app?.close();
});

test.describe.serial("渲染进程崩溃后的自愈", () => {
	test("基线：主窗口已加载真实界面", async () => {
		await expect
			.poll(
				async () => {
					const url = await mainWindowUrl();
					const len = await mainWindowBodyLength();
					return url.startsWith("http") && len > 0;
				},
				{ timeout: 120_000 },
			)
			.toBe(true);
		// 崩溃现场采集必须真的启用（只靠系统 .ips 无法符号化，见 12-10 事故）
		expect(await waitForLog("[crash] crashpad 就绪", 15_000)).toBe(true);
	});

	test("首次崩溃：自动重载回主界面（不再是永久白屏）", async () => {
		await crashMainRenderer();
		// 主进程必须留痕（含崩溃时刻的 URL，定位白屏发生在哪个界面）
		await expect
			.poll(
				() =>
					waitForLog("主窗口渲染进程退出", 5_000).then((found) =>
						found
							? waitForLog("自动重载界面", 25_000)
							: false,
					),
				{ timeout: 40_000 },
			)
			.toBe(true);
		// 自愈完成：URL 回到 http，且页面真的有内容（不是空白壳）
		await expect
			.poll(
				async () => {
					const url = await mainWindowUrl();
					const len = await mainWindowBodyLength();
					return url.startsWith("http") && len > 0;
				},
				{ timeout: 90_000 },
			)
			.toBe(true);
		// 未出现崩溃提示页（首次崩溃应无感恢复）
		expect(await crashPageShown()).toBe(false);
	});

	test("同窗口再次崩溃：展示崩溃提示页，带「重新加载/退出应用」出口", async () => {
		await crashMainRenderer();
		await expect.poll(() => crashPageShown(), { timeout: 60_000 }).toBe(true);
		await expect
			.poll(() => waitForLog("改为展示崩溃提示页", 10_000), {
				timeout: 20_000,
			})
			.toBe(true);
		// 提示页自带出口：能读回主界面地址，按钮文案中英双语
		const html = await evalWithRetry(async ({ BrowserWindow }) => {
			const w = BrowserWindow.getAllWindows().find(
				(x) =>
					!x.isDestroyed() &&
					(x.webContents.getURL() || "").includes("render-crashed.html"),
			);
			if (!w) throw new Error("崩溃提示页未出现");
			return await w.webContents.executeJavaScript(
				`JSON.stringify({
					target: new URLSearchParams(location.search).get("target") || "",
					hasReload: !!document.getElementById("reload"),
					hasQuit: !!document.getElementById("quit"),
					detail: (document.getElementById("detail") || {}).textContent || "",
				})`,
			);
		});
		const parsed = JSON.parse(String(html));
		expect(parsed.target).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(parsed.hasReload).toBe(true);
		expect(parsed.hasQuit).toBe(true);
		// 详情里带 reason/exitCode 与跳回地址，方便截图反馈时定位。
		// 注意 reason 不一定是 crashed：程序化触发或系统回收时常见 killed（两者都在自愈白名单里）。
		expect(parsed.detail).toMatch(/crashed|killed|oom/);
		expect(parsed.detail).toContain("http://127.0.0.1");
	});
});
