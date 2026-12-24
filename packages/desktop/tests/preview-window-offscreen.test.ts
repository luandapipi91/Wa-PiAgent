// 预览窗口（html/文件两种）防副屏残留坐标的 main.cjs 接线断言（main.cjs 依赖 electron
// 无法直接实例化，按仓库既有范式做源码断言，同 window-state-wiring.test.ts）：
// 场景：预览窗口拖到副屏后副屏被移除，历史 rect 指向已消失的屏幕坐标，窗口每次
// 打开都落在屏外，表现为「窗口不见了，重开也没用」。修复口径同主窗口：
// 完全跑出所有显示器的位置一律无效，回退默认摆放。
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..", "src");
const mainSrc = () => readFileSync(join(SRC, "main.cjs"), "utf8");

test("main.cjs：预览窗口新建时历史 rect 必须经 sanitizeWindowState 屏内校验", () => {
	const src = mainSrc();
	const i = src.indexOf("const createPreviewWindow = (payload = {}, kind = \"html\") => {");
	expect(i).toBeGreaterThan(0);
	const body = src.slice(i, i + 3600);
	// 历史位置必须先校验再使用（复用主窗口防丢逻辑）
	expect(body).toContain("sanitizeWindowState(");
	expect(body).toContain("screen.getAllDisplays()");
	// 校验不通过（屏外残留坐标）→ 回退默认摆放
	expect(body).toContain(": defaultPreviewBounds();");
});

test("main.cjs：预览窗口单例复用时必须先做屏内校验再显示（防停在已移除副屏坐标）", () => {
	const src = mainSrc();
	const i = src.indexOf("const ensurePreviewWindowOnScreen = (win) => {");
	expect(i).toBeGreaterThan(0);
	const body = src.slice(i, src.indexOf("\n\t};", i));
	// 完全屏外 → setBounds 拉回默认摆放，保留用户尺寸
	expect(body).toContain("sanitizeWindowState(b, displays)");
	expect(body).toContain("defaultPreviewBounds()");
	expect(body).toContain("win.setBounds(");

	// 单例分支必须先校验位置，再走显示/聚焦逻辑
	const j = src.indexOf("if (existing && !existing.isDestroyed()) {", i);
	expect(j).toBeGreaterThan(0);
	const singleton = src.slice(j, j + 400);
	const callAt = singleton.indexOf("ensurePreviewWindowOnScreen(existing);");
	const showAt = singleton.indexOf("existing.show();");
	expect(callAt).toBeGreaterThan(0);
	expect(showAt).toBeGreaterThan(callAt);
});

test("main.cjs：预览窗口防丢复用 sanitizeWindowState（同一套口径，不另造校验）", () => {
	const src = mainSrc();
	// main.cjs 从 window-state.cjs 引入 sanitizeWindowState（主窗口已在用）
	expect(src).toContain('const { createWindowStateStore, sanitizeWindowState } = require("./window-state.cjs");');
	// 预览窗口路径上的两处校验都指向同一函数（新建分支 + 单例拉回）
	expect(src.match(/sanitizeWindowState\(/g)?.length).toBeGreaterThanOrEqual(3);
});

test("main.cjs：预览窗口创建后立即 show（不等 ready；点击即有反馈，骨架兜白屏）", () => {
	const src = mainSrc();
	const i = src.indexOf("win.loadURL(`http://127.0.0.1:${actualPort}");
	expect(i).toBeGreaterThan(0);
	const body = src.slice(i, i + 2200);
	// 文件窗口恒立即显示（它无最小化气泡态）
	const fileBranch = body.slice(body.indexOf("if (isFile) {"), body.indexOf("} else {"));
	expect(fileBranch).toContain("win.show();");
	// html 窗口：非最小化立即显示；最小化态（会话切回重建）保持隐藏等气泡恢复
	const htmlBranch = body.slice(body.indexOf("} else {"));
	expect(htmlBranch).toContain("previewReadyShowPending = !payload.minimized;");
	expect(htmlBranch).toContain("if (!payload.minimized) win.show();");
});

test("main.cjs：ready 消费仍带 isVisible 幂等守卫（提前 show 后 ready 变 no-op）", () => {
	const src = mainSrc();
	expect(src).toContain("if (filePreviewReadyShowPending && !win.isVisible()) win.show()");
	expect(src).toContain("if (previewReadyShowPending && !previewWindow.isVisible())");
});
