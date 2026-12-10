// 渲染进程崩溃自愈 / console 转发的接线测试（源码结构断言）。
//
// main.cjs 顶层有 require("electron") 等副作用，无法直接 import（同 preview-blocked-fallback
// 的口径）；这里校验接线没被后续重构误删，行为细节由 util 单测与真实 Electron E2E 覆盖
// （e2e-electron/render-crash-recovery.spec.ts 用 webContents.forcefullyCrashRenderer 触发）。
import { test, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const src = readFileSync(join(ROOT, "src", "main.cjs"), "utf8");
const crashPagePath = join(ROOT, "src", "assets", "render-crashed.html");
const crashPage = readFileSync(crashPagePath, "utf8");

test("crashReporter 在 app.whenReady 之前启动（否则收不到 renderer 崩溃），且不上传", () => {
	const startAt = src.indexOf("crashReporter.start");
	const readyAt = src.indexOf("app.whenReady()");
	expect(startAt).toBeGreaterThan(0);
	expect(readyAt).toBeGreaterThan(0);
	expect(startAt).toBeLessThan(readyAt);
	expect(src).toMatch(/uploadToServer:\s*false/);
	// 失败不得打断启动
	expect(src).toMatch(/catch\s*\(e\)\s*\{\s*log\.error\("\[crash\]/);
	// 成功也要有痕：把 minidump 落盘目录记进日志（否则无法确认现场采集是否真生效）
	expect(src).toMatch(/crashReporter\.getLastCrashReport\(\)/);
	expect(src).toMatch(/\[crash\] crashpad 就绪 dumps=\$/);
});

test("主窗口 console-message 转发到 relayRendererConsole（只转发 error/warning）", () => {
	expect(src).toContain('on("console-message"');
	expect(src).toContain("relayRendererConsole");
	expect(src).toContain("createRateGate");
	// 'info' / 'debug' 必须被挡掉
	expect(src).toMatch(/level\s*!==\s*"error"\s*&&\s*level\s*!==\s*"warning"/);
});

test("render-process-gone 崩溃后进入自愈流程，而不是只记日志", () => {
	expect(src).toContain('on("render-process-gone"');
	expect(src).toContain("recoverRendererCrash(d)");
	// 日志里要带崩溃时刻的 URL（定位白屏发生在哪个界面）
	expect(src).toMatch(/主窗口渲染进程退出: \$\{JSON\.stringify\(d\)\} url=/);
});

test("退出中不自动重载（避免退出时被崩溃回调拉起窗口）", () => {
	expect(src).toMatch(/function recoverRendererCrash\(details\)\s*\{\s*if \(isQuitting\) return;/);
});

test("自愈判定走 util/renderer-recovery，重载前有让出一拍的延迟", () => {
	expect(src).toContain("decideRendererRecovery");
	expect(src).toMatch(/RENDER_CRASH_RELOAD_WINDOW_MS\s*=\s*60_000/);
	expect(src).toMatch(/RENDER_CRASH_MAX_AUTO_RELOADS\s*=\s*1/);
	// 崩溃回调里立刻 loadURL 偶发无效：必须 setTimeout 后再加载
	expect(src).toMatch(/setTimeout\(\(\) => \{[\s\S]{0,400}loadURL\(mainUrl\)/);
});

test("重载失败/连续崩溃：加载本地崩溃提示页并带上跳回地址", () => {
	expect(src).toContain("RENDER_CRASH_PAGE");
	expect(src).toMatch(/loadFile\(RENDER_CRASH_PAGE,\s*\{/);
	expect(src).toMatch(/target:\s*mainUrl/);
	expect(src).toMatch(/reason,\s*code:\s*String\(details\?\.exitCode/);
});

test("mainUrl 在 loadURL 之前赋值（提示页「重新加载」依赖它跳回）", () => {
	const assignAt = src.indexOf("mainUrl = `http://127.0.0.1:${actualPort}`");
	const loadAt = src.indexOf("mainWindow.loadURL(mainUrl)");
	expect(assignAt).toBeGreaterThan(0);
	expect(loadAt).toBeGreaterThan(assignAt);
});

test("崩溃提示页存在，且自带重载/退出两个出口", () => {
	expect(existsSync(crashPagePath)).toBe(true);
	expect(crashPage).toContain('id="reload"');
	expect(crashPage).toContain('id="quit"');
	// target 来自主进程注入的 query，点重载回主界面
	expect(crashPage).toMatch(/params\.get\("target"\)/);
	expect(crashPage).toMatch(/location\.href = target/);
	// 启动阶段就崩（mainUrl 空）时禁用重载按钮：不能 reload 提示页自己（等于另一种白屏）
	expect(crashPage).toMatch(/if \(!target\) \{[\s\S]{0,200}reloadBtn\.disabled = true/);
	// 退出走 preload 暴露的 waPiApp.quit
	expect(crashPage).toContain("waPiApp");
	// 中英双语（主进程 LOCALE 与前端语言都可能在非中文环境）
	expect(crashPage).toContain("data-zh=");
	expect(crashPage).toContain("data-en=");
});
