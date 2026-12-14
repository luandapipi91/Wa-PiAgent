import {
	test,
	expect,
	_electron as electron,
	type ElectronApplication,
	type Page,
} from "@playwright/test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ELECTRON_E2E_DIR, ELECTRON_E2E_PORT } from "../playwright.electron.config";

// 点击穿透卡死复现（用户报告：宠物周围很大一片区域看得见但点不到）。
// 假设：st.grab 残留（pointerdown 后 pointerup/pointercancel 丢失）→
// checkClickThrough 的 grab 守卫永久 return → clickThrough 永久 false →
// 整个 560×660 透明窗口持续拦截鼠标 →「看得见点不到」。
// 本 spec 先证明因果链成立（复现），修复后再锁定为回归契约。

const APP_CWD = join(import.meta.dirname, "..", "..", "desktop");
const USER_DATA_DIR = join(ELECTRON_E2E_DIR, "userdata-click-through-stuck");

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

async function findPetWindow(timeoutMs = 60_000): Promise<Page> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		for (const w of app.windows()) if (w.url().includes("pet.html")) return w;
		await new Promise((r) => setTimeout(r, 300));
	}
	throw new Error("未在超时内找到宠物窗口");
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

test.describe.serial("点击穿透卡死", () => {
	test("复现：grab 残留时，光标移到透明区穿透不会开启（整窗持续拦截）", async () => {
		const pet = await findPetWindow();
		const result = (await pet.evaluate(`
			(() => {
				const isShape = (el) => el && el.namespaceURI === "http://www.w3.org/2000/svg" && el.tagName.toLowerCase() !== "svg";
				let shapePt = null, blankPt = null;
				for (let y = 4; y < innerHeight && !(shapePt && blankPt); y += 6)
					for (let x = 4; x < innerWidth && !(shapePt && blankPt); x += 6) {
						if (isShape(document.elementFromPoint(x, y))) { if (!shapePt) shapePt = { x, y }; }
						else if (!blankPt) blankPt = { x, y };
					}
				if (!shapePt || !blankPt) return { error: "probe failed" };
				// 与 checkClickThrough 同款的窗口位置基准（realWin 优先，否则 winX）：
				// 窗口可能被系统顶回，realWin ≠ win，用 win 换算会坐标错位
				const bx = realWinX === null ? winX : realWinX;
				const by = realWinY === null ? winY : realWinY;

				// 真实拖动起点：光标在青蛙本体上（穿透关、窗口可点）
				st.grab = null;
				hostGp = { x: bx + shapePt.x, y: by + shapePt.y };
				checkClickThrough();
				const onFrog = clickThrough;   // false：青蛙上不穿透

				// pointerdown → grab 设置；此后 pointerup/pointercancel 丢失，grab 残留
				st.grab = [gp.x, gp.y, winX, winY];

				// 光标移到透明区：后续每一帧（40ms tick）都跑 checkClickThrough，
				// 但 grab 守卫全部 return → 穿透永远切不回来 → 整窗拦截
				hostGp = { x: bx + blankPt.x, y: by + blankPt.y };
				checkClickThrough();
				checkClickThrough();
				checkClickThrough();
				const stuckWithGrab = clickThrough;
				const grabStillSet = st.grab !== null;

				// 对照组（同一光标位置）：无 grab 时透明区应穿透
				st.grab = null;
				checkClickThrough();
				const recovered = clickThrough;

				// 清理：光标归还宿主轮询
				hostGp = null;
				checkClickThrough();
				return { onFrog, stuckWithGrab, grabStillSet, recovered };
			})()
		`)) as { onFrog: boolean; stuckWithGrab: boolean; grabStillSet: boolean; recovered: boolean };

		// 起点：光标在青蛙上，穿透关闭（窗口可点）
		expect(result.onFrog).toBe(false);
		// 复现：grab 残留 → 光标已到透明区但多帧判定全部停摆 → 穿透保持关闭（整窗拦截）
		expect(result.grabStillSet).toBe(true);
		expect(result.stuckWithGrab).toBe(false);
		// 对照：同一位置清掉 grab 后穿透立即恢复（机制本身正常，卡死仅由 grab 残留引起）
		expect(result.recovered).toBe(true);
	});

	test("真实事件流：pointerdown 后系统打断（pointercancel）→ grab 释放、穿透自动恢复", async () => {
		const pet = await findPetWindow();
		const probe = (await pet.evaluate(`
			(() => {
				const isShape = (el) => el && el.namespaceURI === "http://www.w3.org/2000/svg" && el.tagName.toLowerCase() !== "svg";
				let shapePt = null, blankPt = null;
				for (let y = 4; y < innerHeight && !(shapePt && blankPt); y += 6)
					for (let x = 4; x < innerWidth && !(shapePt && blankPt); x += 6) {
						if (isShape(document.elementFromPoint(x, y))) { if (!shapePt) shapePt = { x, y }; }
						else if (!blankPt) blankPt = { x, y };
					}
				return { shapePt, blankPt };
			})()
		`)) as { shapePt: { x: number; y: number } | null; blankPt: { x: number; y: number } | null };
		expect(probe.shapePt).toBeTruthy();
		expect(probe.blankPt).toBeTruthy();

		// 真实鼠标事件流：按下蛙体（grab 设置）后不抬起，改派 pointercancel
		// 模拟系统手势打断（Mission Control / 应用切换 / 触控板手势）
		await pet.mouse.move(probe.shapePt!.x, probe.shapePt!.y);
		await pet.mouse.down();
		const grabAfterDown = await pet.evaluate(`(() => st.grab !== null)()`);
		expect(grabAfterDown).toBe(true);

		// 系统打断：真实 Chromium 会向窗口发 pointercancel（修复前无人监听，grab 残留）
		await pet.evaluate(
			`(() => { winEl.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, bubbles: true })); })()`,
		);

		// grab 必须已释放（修复后行为；修复前此断言失败 = 卡死复现）
		const grabAfterCancel = await pet.evaluate(`(() => st.grab === null)()`);
		expect(grabAfterCancel).toBe(true);

		// 光标回到透明区（hostGp 轮询恢复）→ 穿透自动恢复
		const recovered = (await pet.evaluate(`
			(() => {
				const bx = realWinX === null ? winX : realWinX;
				const by = realWinY === null ? winY : realWinY;
				hostGp = { x: bx + ${probe.blankPt!.x}, y: by + ${probe.blankPt!.y} };
				checkClickThrough();
				const v = clickThrough;
				hostGp = null;
				checkClickThrough();
				return v;
			})()
		`)) as boolean;
		expect(recovered).toBe(true);
	});
});
