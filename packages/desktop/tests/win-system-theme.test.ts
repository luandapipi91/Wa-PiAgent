// Windows「系统模式」主题读取 + main.cjs 接线断言。
//
// 背景（2026-12-29 查 Electron 源码/上游 issue 后确定）：
// Windows 的「跟随系统」要跟的是「系统模式」（SystemUsesLightTheme，任务栏/开始菜单），
// 而 prefers-color-scheme 默认跟「应用模式」（AppsUseLightTheme）。Electron 官方给的
// shouldUseDarkColorsForSystemIntegratedUI 不能可靠承担这件事：
// - 首次收到原生主题更新前，它回退为 shouldUseDarkColors（应用模式），启动就可能读错；
// - Electron 39–44 在 updated 之后它会返回错误/颠倒/过期的值（electron#52308，43.1.0 复现，open）；
// - Electron 45 起 themeSource 被设成 light/dark 时 OS 切换不再发 updated（PR #54595），
//   依赖 updated 的同步会失效。
// 故改为：主进程直接用系统自带 reg.exe 读 SystemUsesLightTheme（0=dark, 1=light），
// 启动时 + updated + 低频轮询 + 窗口获得焦点时同步，检测到变化才改 themeSource 驱动渲染层。
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	WM_SETTINGCHANGE,
	WM_THEMECHANGED,
	parseSystemThemeRegOutput,
	readWindowsSystemTheme,
} from "../src/util/win-system-theme.cjs";

const SAMPLE_DARK = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize
    SystemUsesLightTheme    REG_DWORD    0x0
`;
const SAMPLE_LIGHT = SAMPLE_DARK.replace("0x0", "0x1");

test("parseSystemThemeRegOutput：0x0 → dark，0x1 → light", () => {
	expect(parseSystemThemeRegOutput(SAMPLE_DARK)).toBe("dark");
	expect(parseSystemThemeRegOutput(SAMPLE_LIGHT)).toBe("light");
});

test("parseSystemThemeRegOutput：缺值/乱码/非 DWORD → null（不瞎猜，保持现状）", () => {
	expect(parseSystemThemeRegOutput("")).toBeNull();
	expect(parseSystemThemeRegOutput("ERROR: The system was unable to find the specified registry key or value.")).toBeNull();
	expect(parseSystemThemeRegOutput("    SystemUsesLightTheme    REG_DWORD    0x2")).toBeNull();
	expect(parseSystemThemeRegOutput(undefined)).toBeNull();
});

test("readWindowsSystemTheme：reg query 成功返回主题，失败返回 null，命令/键名正确", async () => {
	type ExecFileLike = typeof import("node:child_process").execFile;
	const calls: string[][] = [];
	const okMock = ((cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
		calls.push([cmd, ...args]);
		cb(null, SAMPLE_DARK, "");
	}) as unknown as ExecFileLike;
	const ok = await readWindowsSystemTheme(okMock);
	expect(ok).toBe("dark");
	expect(calls[0]).toEqual([
		"reg",
		"query",
		"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
		"/v",
		"SystemUsesLightTheme",
	]);
	const failMock = ((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
		cb(new Error("reg failed"), "", "");
	}) as unknown as ExecFileLike;
	const fail = await readWindowsSystemTheme(failMock);
	expect(fail).toBeNull();
});

test("main.cjs：Windows 主题同步直接读注册表，彻底不再用 shouldUseDarkColorsForSystemIntegratedUI", () => {
	const src = readFileSync(
		join(import.meta.dirname, "..", "src", "main.cjs"),
		"utf8",
	);
	expect(src).toContain('require("./util/win-system-theme.cjs")');
	expect(src).not.toContain("nativeTheme.shouldUseDarkColorsForSystemIntegratedUI");
	expect(src).not.toContain("themeSyncTargetFor");
	const i = src.indexOf("async function syncWindowsSystemTheme()");
	expect(i).toBeGreaterThan(0);
	const body = src.slice(i, src.indexOf("\n}", i));
	expect(body).toContain('if (process.platform !== "win32") return;');
	expect(body).toContain("await readWindowsSystemTheme()");
	expect(body).toContain("if (!theme || theme === winThemeTarget) return;");
	expect(body).toContain("nativeTheme.themeSource = theme");
});

test("窗口消息常量：WM_SETTINGCHANGE=0x001A，WM_THEMECHANGED=0x001D", () => {
	expect(WM_SETTINGCHANGE).toBe(0x001a);
	expect(WM_THEMECHANGED).toBe(0x001d);
});

test("main.cjs：Windows 主题同步纯事件驱动——窗口消息 hook + updated + 聚焦，无定时轮询", () => {
	const src = readFileSync(
		join(import.meta.dirname, "..", "src", "main.cjs"),
		"utf8",
	);
	expect(src).toContain("startWindowsSystemThemeSync();");
	const i = src.indexOf("function startWindowsSystemThemeSync()");
	expect(i).toBeGreaterThan(0);
	const body = src.slice(i, src.indexOf("\n}", i));
	expect(body).toContain('if (process.platform !== "win32") return;');
	expect(body).toContain("syncWindowsSystemTheme()");
	expect(body).toContain('nativeTheme.on("updated"');
	expect(body).toContain('app.on("browser-window-focus"');
	expect(body).toContain('app.on("browser-window-created"');
	expect(body).toContain("hookWindowMessage(");
	expect(body).toContain("WM_SETTINGCHANGE");
	expect(body).toContain("WM_THEMECHANGED");
	expect(body).not.toContain("setInterval(");
	expect(src).not.toContain("WIN_THEME_POLL_MS");
	// 同一次系统变更会送达多个窗口/多条消息：合并防抖后再读一次注册表
	const j = src.indexOf("function scheduleWindowsSystemThemeSync()");
	expect(j).toBeGreaterThan(0);
	const dbody = src.slice(j, src.indexOf("\n}", j));
	expect(dbody).toContain("clearTimeout(");
	expect(dbody).toContain("setTimeout(");
	expect(dbody).toContain("syncWindowsSystemTheme()");
});
