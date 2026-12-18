// 桌面宠物窗口：显示器信息转换与配置文件读写的单元测试。
import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	collectScreens,
	createConfigStore,
} from "../src/pet-window.cjs";

test("collectScreens：单屏 → virt 用 bounds、screens 用 workArea", () => {
	const displays = [
		{
			bounds: { x: 0, y: 0, width: 1920, height: 1080 },
			workArea: { x: 0, y: 25, width: 1920, height: 1055 },
		},
	];
	const { virt, screens } = collectScreens(displays);
	expect(virt).toEqual({ l: 0, t: 0, r: 1920, b: 1080 });
	expect(screens).toEqual([{ l: 0, t: 25, r: 1920, b: 1080 }]);
});

test("collectScreens：多屏含负坐标 → virt 取各屏 bounds 并集", () => {
	const displays = [
		{
			bounds: { x: -1280, y: 0, width: 1280, height: 1024 },
			workArea: { x: -1280, y: 0, width: 1280, height: 1000 },
		},
		{
			bounds: { x: 0, y: 0, width: 2560, height: 1440 },
			workArea: { x: 0, y: 0, width: 2560, height: 1410 },
		},
	];
	const { virt, screens } = collectScreens(displays);
	expect(virt).toEqual({ l: -1280, t: 0, r: 2560, b: 1440 });
	expect(screens).toHaveLength(2);
	expect(screens[0]).toEqual({ l: -1280, t: 0, r: 0, b: 1000 });
});

test("collectScreens：拿不到显示器列表 → 回落到固定虚拟屏，不抛异常", () => {
	const { virt, screens } = collectScreens(undefined);
	expect(virt.r).toBeGreaterThan(0);
	expect(screens).toEqual([virt]);
});

test("createConfigStore：文件不存在 → 空配置，不抛异常", () => {
	const dir = mkdtempSync(join(tmpdir(), "guagua-cfg-"));
	try {
		const store = createConfigStore(join(dir, "guagua_config.json"));
		expect(store.read()).toEqual({});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("createConfigStore：set 合并 scale/wander/pos 并落盘", () => {
	const dir = mkdtempSync(join(tmpdir(), "guagua-cfg-"));
	try {
		const file = join(dir, "guagua_config.json");
		const store = createConfigStore(file);
		store.set({ scale: 1.25, wander: false, pos: { x: 120, y: 340 } });
		store.flush();
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			scale: 1.25,
			wander: false,
			pos: { x: 120, y: 340 },
		});
		// 再写一次只改 wander，未提供的字段保留
		store.set({ wander: true });
		store.flush();
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			scale: 1.25,
			wander: true,
			pos: { x: 120, y: 340 },
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("createConfigStore：非法值忽略（不写坏配置），非对象入参不抛异常", () => {
	const dir = mkdtempSync(join(tmpdir(), "guagua-cfg-"));
	try {
		const file = join(dir, "guagua_config.json");
		const store = createConfigStore(file);
		store.set({ scale: 1.1 });
		store.set({ scale: "abc", wander: "yes", pos: { x: Number.NaN, y: 3 } });
		store.set(null);
		store.flush();
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ scale: 1.1 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("createConfigStore：节流写盘（delayMs 内多次 set 只写一次）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "guagua-cfg-"));
	try {
		const file = join(dir, "guagua_config.json");
		const store = createConfigStore(file, { delayMs: 50 });
		store.set({ scale: 1.1 });
		store.set({ scale: 1.2 });
		store.set({ scale: 1.3 });
		expect(() => readFileSync(file, "utf8")).toThrow();
		await new Promise((r) => setTimeout(r, 120));
		expect(JSON.parse(readFileSync(file, "utf8")).scale).toBe(1.3);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- 窗口生命周期与 IPC 契约（注入 mock electron） ----
import { setupPetWindow } from "../src/pet-window.cjs";

const PET_HTML_TAIL = join("assets", "pet.html");
const PET_PRELOAD_TAIL = "pet-preload.cjs";

type Throwing = "setPosition" | "setContentSize" | "setBounds";

function makeHarness(opts: { throws?: Throwing[] } = {}) {
	const throws = new Set<Throwing>(opts.throws ?? []);
	const handlers = new Map<string, (...args: any[]) => any>();
	const listeners = new Map<string, (...args: any[]) => any>();
	const calls: Array<[string, any]> = [];
	const dir = mkdtempSync(join(tmpdir(), "guagua-pet-"));
	const configFile = join(dir, "guagua_config.json");

	class FakeWindow {
		webContents = {
			send: (channel: string, payload: any) =>
				calls.push([`send:${channel}`, payload]),
			once: (_event: string, _cb: () => void) => {},
		};
		options: any;
		destroyed = false;
		shown = 0;
		on(_event: string, _cb: () => void) {}
		constructor(options: any) {
			this.options = options;
			calls.push(["newWindow", options]);
		}
		loadFile(p: string) {
			calls.push(["loadFile", p]);
		}
		show() {
			this.shown += 1;
			calls.push(["show", true]);
		}
		isVisible() {
			return true;
		}
		hide() {
			calls.push(["hide", true]);
		}
		destroy() {
			this.destroyed = true;
			calls.push(["destroy", true]);
		}
		close() {
			this.destroyed = true;
			calls.push(["close", true]);
		}
		setPosition(x: number, y: number) {
			if (throws.has("setPosition")) {
				// 与 Electron 原生绑定拒绝非法参数时的报错逐字一致（实测 electron 43）
				throw new TypeError(
					"Error processing argument at index 1, conversion failure from ",
				);
			}
			calls.push(["setPosition", { x, y }]);
		}
		setContentSize(w: number, h: number) {
			if (throws.has("setContentSize")) {
				throw new TypeError(
					"Error processing argument at index 1, conversion failure from ",
				);
			}
			calls.push(["setContentSize", { w, h }]);
		}
		setBounds(b: { x: number; y: number; width: number; height: number }) {
			if (throws.has("setBounds")) {
				throw new TypeError(
					"Error processing argument at index 0, conversion failure from ",
				);
			}
			calls.push(["setBounds", b]);
		}
		setIgnoreMouseEvents(flag: boolean, opts?: any) {
			calls.push(["setIgnoreMouseEvents", { flag, opts }]);
		}
		isDestroyed() {
			return this.destroyed;
		}
	}

	const created: FakeWindow[] = [];
	const BrowserWindow = function (options: any) {
		const w = new FakeWindow(options);
		created.push(w);
		return w;
	} as any;

	const ipcMain = {
		on: (name: string, fn: (...args: any[]) => any) => listeners.set(name, fn),
		handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn),
	};
	const screen = {
		getPrimaryDisplay: () => ({
			workArea: { x: 0, y: 0, width: 1920, height: 1080 },
		}),
		getAllDisplays: () => [
			{
				bounds: { x: 0, y: 0, width: 1920, height: 1080 },
				workArea: { x: 0, y: 25, width: 1920, height: 1055 },
			},
		],
		getCursorScreenPoint: () => ({ x: 777, y: 888 }),
	};

	const mainWindow = { webContents: { id: "main" }, isDestroyed: () => false, isVisible: () => true };
	const closed: any[] = [];
	const shown: any[] = [];
	// platform 固定非 win32：强制走 BrowserWindow fallback（本仓 CI/开发机多为 win32，
	// 若不固定，任务 12 构建出真 exe 后这些建窗参数断言会误入 native 分支）。
	const pet = setupPetWindow({
		BrowserWindow,
		ipcMain,
		screen,
		platform: "darwin",
		log: { info: () => {}, error: () => {} },
		configFile,
		getMainWindow: () => mainWindow,
		onPetClosed: () => closed.push("closed"),
		onShowMain: () => shown.push("showMain"),
	});
	return {
		pet,
		handlers,
		listeners,
		calls,
		created,
		closed,
		shown,
		configFile,
		dir,
		mainSender: { sender: mainWindow.webContents },
	};
}

const petSender = (harness: ReturnType<typeof makeHarness>) => ({
	sender: harness.pet.getWindow()?.webContents,
});

test("注册全部宠物 IPC 频道（on 与 handle 各就各位）", () => {
	const h = makeHarness();
	try {
		expect([...h.listeners.keys()].sort()).toEqual(
			[
				"pet:bounds",
				"pet:click-through",
				"pet:close",
				"pet:load-config",
				"pet:move",
				"pet:save-config",
				"pet:screens",
				"pet:show-main",
				"pet:size",
				"petwin:celebrate",
				"petwin:set-enabled",
			].sort(),
		);
		expect([...h.handlers.keys()]).toEqual(["pet:cursor"]);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("setEnabled(true)：按约定参数建窗并加载 pet.html、首帧后显示", () => {
	const h = makeHarness();
	try {
		h.pet.setEnabled(true);
		const options = h.created[0].options;
		expect(options.transparent).toBe(true);
		expect(options.frame).toBe(false);
		expect(options.resizable).toBe(false);
		expect(options.skipTaskbar).toBe(true);
		// 不出现在系统窗口列表 / 不抢焦点：panel 是 NSPanel，不参与普通窗口枚举
		expect(options.type).toBe("panel");
		// 不设 focusable:false —— 它在 macOS 上有让窗口不显示的风险；
		// 「不可关闭」改由 close 事件拦截实现（见 pet-window.cjs）。
		expect(options.focusable).toBeUndefined();
		expect(options.hasShadow).toBe(false);
		expect(options.useContentSize).toBe(true);
		// 窗口尺寸固定（按最大缩放 + 菜单需求预留）：缩放只改窗口内部，不再动窗口几何
		expect(options.width).toBe(560);
		expect(options.height).toBe(660);
		// 置顶（需求变更）：点击其它应用后不得被遮挡。
		// 交付说明原写的是「不设 alwaysOnTop、保持普通窗口层级」，现按用户要求改为浮在其它窗口之上。
		expect(options.alwaysOnTop).toBe(true);
		expect(options.webPreferences.preload).toContain(PET_PRELOAD_TAIL);
		expect(options.webPreferences.contextIsolation).toBe(true);
		expect(options.webPreferences.nodeIntegration).toBe(false);
		expect(options.webPreferences.sandbox).toBe(false);
		expect(String(h.calls.find((c) => c[0] === "loadFile")![1])).toContain(
			PET_HTML_TAIL,
		);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("setEnabled：true 建窗、false 销窗、重复 true 不重建", () => {
	const h = makeHarness();
	try {
		h.pet.setEnabled(true);
		h.pet.setEnabled(true);
		expect(h.created).toHaveLength(1);
		h.pet.setEnabled(false);
		expect(h.created[0].destroyed).toBe(true);
		expect(h.closed).toHaveLength(0); // 开关关闭不算「用户点关闭」，不回执
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("petwin:set-enabled 只接受主窗口请求（宠物窗口自身不得建窗）", () => {
	const h = makeHarness();
	try {
		h.listeners.get("petwin:set-enabled")!(petSender(h), true);
		h.listeners.get("petwin:set-enabled")!(petSender(h), false);
		expect(h.created).toHaveLength(0);
		h.listeners.get("petwin:set-enabled")!(h.mainSender, true);
		expect(h.created).toHaveLength(1);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("pet:move / pet:size 只接受宠物窗口，并透传为 setPosition / setContentSize", () => {
	const h = makeHarness();
	try {
		h.pet.setEnabled(true);
		const sender = petSender(h);
		h.listeners.get("pet:move")!(h.mainSender, 10, 20);
		expect(h.calls.some((c) => c[0] === "setPosition")).toBe(false);
		h.listeners.get("pet:move")!(sender, 10, 20);
		h.listeners.get("pet:size")!(sender, 390, 387);
		expect(h.calls.find((c) => c[0] === "setPosition")![1]).toEqual({
			x: 10,
			y: 20,
		});
		expect(h.calls.find((c) => c[0] === "setContentSize")![1]).toEqual({
			w: 390,
			h: 387,
		});
		// 非数字入参忽略
		h.listeners.get("pet:move")!(sender, "abc", null);
		expect(h.calls.filter((c) => c[0] === "setPosition")).toHaveLength(1);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("pet:move：只下发 int32 范围内的坐标（越界丢弃、边界内照常）", () => {
	const h = makeHarness();
	try {
		h.pet.setEnabled(true);
		const sender = petSender(h);
		// Number.isFinite(1e21) 与 Number.isFinite(2147483648) 都是 true，但原生
		// setPosition 只接受 int32，交给它就会抛
		// 「Error processing argument at index N, conversion failure from」并冒泡到
		// 顶层 uncaughtException → process.exit(1)（2026-09-23 的闪退现场）。
		h.listeners.get("pet:move")!(sender, 1e21, 100);
		h.listeners.get("pet:move")!(sender, 100, 2147483648);
		h.listeners.get("pet:move")!(sender, -1e21, -2147483649);
		expect(h.calls.filter((c) => c[0] === "setPosition")).toHaveLength(0);
		// int32 两端仍要照常下发，别把合法的大坐标一起拦掉
		h.listeners.get("pet:move")!(sender, 2147483647, -2147483648);
		expect(
			h.calls.filter((c) => c[0] === "setPosition").map((c) => c[1]),
		).toEqual([{ x: 2147483647, y: -2147483648 }]);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("pet:move：原生 setPosition 抛错时不冒泡（冒到顶层就是 process.exit(1) 闪退）", () => {
	const h = makeHarness({ throws: ["setPosition"] });
	try {
		h.pet.setEnabled(true);
		expect(() =>
			h.listeners.get("pet:move")!(petSender(h), 10, 20),
		).not.toThrow();
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("pet:size：尺寸超出 int32 范围时不下发（与 pet:move 同形的越界风险）", () => {
	const h = makeHarness();
	try {
		h.pet.setEnabled(true);
		const sender = petSender(h);
		h.listeners.get("pet:size")!(sender, 1e21, 100);
		h.listeners.get("pet:size")!(sender, 100, 2147483648);
		expect(h.calls.filter((c) => c[0] === "setContentSize")).toHaveLength(0);
		// 合法尺寸仍要照常下发
		h.listeners.get("pet:size")!(sender, 390, 387);
		expect(
			h.calls.filter((c) => c[0] === "setContentSize").map((c) => c[1]),
		).toEqual([{ w: 390, h: 387 }]);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("pet:size：原生 setContentSize 抛错时不冒泡", () => {
	const h = makeHarness({ throws: ["setContentSize"] });
	try {
		h.pet.setEnabled(true);
		expect(() =>
			h.listeners.get("pet:size")!(petSender(h), 390, 387),
		).not.toThrow();
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("pet:bounds：任一几何值超出 int32 范围时不下发", () => {
	const h = makeHarness();
	try {
		h.pet.setEnabled(true);
		const sender = petSender(h);
		h.listeners.get("pet:bounds")!(sender, 1e21, 340, 390, 387);
		h.listeners.get("pet:bounds")!(sender, 120, 340, 390, 2147483648);
		expect(h.calls.filter((c) => c[0] === "setBounds")).toHaveLength(0);
		// 合法几何仍要照常下发
		h.listeners.get("pet:bounds")!(sender, 120, 340, 390, 387);
		expect(h.calls.filter((c) => c[0] === "setBounds").map((c) => c[1])).toEqual([
			{ x: 120, y: 340, width: 390, height: 387 },
		]);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("pet:bounds：原生 setBounds 抛错时不冒泡", () => {
	const h = makeHarness({ throws: ["setBounds"] });
	try {
		h.pet.setEnabled(true);
		expect(() =>
			h.listeners.get("pet:bounds")!(petSender(h), 120, 340, 390, 387),
		).not.toThrow();
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("pet:screens / pet:load-config 同步回填 returnValue（页面用 sendSync 读取）", () => {
	const h = makeHarness();
	try {
		h.pet.setEnabled(true);
		const sender = petSender(h);
		const screensEvent: any = { ...sender };
		h.listeners.get("pet:screens")!(screensEvent);
		expect(screensEvent.returnValue).toEqual({
			virt: { l: 0, t: 0, r: 1920, b: 1080 },
			screens: [{ l: 0, t: 25, r: 1920, b: 1080 }],
		});
		const cfgEvent: any = { ...sender };
		h.listeners.get("pet:load-config")!(cfgEvent);
		expect(cfgEvent.returnValue).toEqual({});
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("pet:cursor 返回屏幕光标坐标 + 窗口实际位置（穿透判定不能靠本地估算）", () => {
	const h = makeHarness();
	try {
		const p = h.handlers.get("pet:cursor")!();
		expect(p).toMatchObject({ x: 777, y: 888 });
		// 必须带上窗口实际位置：窗口移动是异步的，页面自算的位置会短暂落后于实际，
		// 用它做穿透判定会误判成「光标不在青蛙上」→ 开启穿透 → 点不到
		//（用户报告：刚打开时点一会儿才点得到，从功能第一版就存在）。
		expect(p).toHaveProperty("winX");
		expect(p).toHaveProperty("winY");
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("pet:save-config 落盘（flush 后文件内容一致）", () => {
	const h = makeHarness();
	try {
		h.pet.setEnabled(true);
		h.listeners.get("pet:save-config")!(petSender(h), {
			scale: 1.5,
			wander: true,
			pos: { x: 300, y: 400 },
		});
		h.pet.flush();
		expect(JSON.parse(readFileSync(h.configFile, "utf8"))).toEqual({
			scale: 1.5,
			wander: true,
			pos: { x: 300, y: 400 },
		});
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("pet:show-main：主窗口可见但被遮挡时也要提到最前（不因 isVisible 直接跳过）", () => {
	const h = makeHarness();
	try {
		h.pet.setEnabled(true);
		// harness 的主窗口 isVisible() 为 true——旧实现会在这里 return，于是「被其它应用
		// 盖住」的情况下点击宠物完全没反应（用户报告的「没有用」）。
		h.listeners.get("pet:show-main")!(petSender(h), undefined);
		expect(h.shown).toContain("showMain");
	} finally {
		h.pet.dispose();
	}
});

test("pet:click-through 映射到 setIgnoreMouseEvents（macOS/Win 带 forward）", () => {
	const h = makeHarness();
	try {
		h.pet.setEnabled(true);
		const sender = petSender(h);
		h.listeners.get("pet:click-through")!(sender, true);
		expect(h.calls.find((c) => c[0] === "setIgnoreMouseEvents")![1]).toEqual({
			flag: true,
			opts: { forward: true },
		});
		h.listeners.get("pet:click-through")!(sender, false);
		expect(
			h.calls.filter((c) => c[0] === "setIgnoreMouseEvents").at(-1)![1],
		).toEqual({
			flag: false,
			opts: undefined,
		});
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("pet:bounds：位置与尺寸一次原子下发（避免缩放时「先动位置再改尺寸」的抖动）", () => {
	const h = makeHarness();
	try {
		h.pet.setEnabled(true);
		const sender = petSender(h);
		h.listeners.get("pet:bounds")!(sender, 120, 340, 390, 387);
		expect(h.calls.find((c) => c[0] === "setBounds")![1]).toEqual({
			x: 120,
			y: 340,
			width: 390,
			height: 387,
		});
		// 只接受宠物窗口的请求
		h.listeners.get("pet:bounds")!(h.mainSender, 1, 2, 3, 4);
		expect(h.calls.filter((c) => c[0] === "setBounds")).toHaveLength(1);
		// 非数字入参忽略
		h.listeners.get("pet:bounds")!(sender, "a", null, Number.NaN, 5);
		expect(h.calls.filter((c) => c[0] === "setBounds")).toHaveLength(1);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("Linux 下不传 forward（平台不支持该参数）", () => {
	const dir = mkdtempSync(join(tmpdir(), "guagua-pet-"));
	try {
		const calls: any[] = [];
		class W {
			webContents = {
				send: () => {},
				once: () => {},
			};
			on() {}
			loadFile() {}
			show() {}
			destroy() {}
			isDestroyed() {
				return false;
			}
			setIgnoreMouseEvents(flag: boolean, opts?: any) {
				calls.push({ flag, opts });
			}
		}
		const listeners = new Map<string, any>();
		const pet = setupPetWindow({
			BrowserWindow: function () {
				return new W() as any;
			} as any,
			ipcMain: {
				on: (n: string, fn: any) => listeners.set(n, fn),
				handle: () => {},
			},
			screen: {
				getPrimaryDisplay: () => ({
					workArea: { x: 0, y: 0, width: 800, height: 600 },
				}),
				getAllDisplays: () => [],
				getCursorScreenPoint: () => ({ x: 0, y: 0 }),
			},
			log: { info: () => {}, error: () => {} },
			configFile: join(dir, "guagua_config.json"),
			getMainWindow: () => ({ webContents: { id: 1 } }),
			onPetClosed: () => {},
			platform: "linux",
		});
		pet.setEnabled(true);
		listeners.get("pet:click-through")!(
			{ sender: pet.getWindow().webContents },
			true,
		);
		expect(calls).toEqual([{ flag: true, opts: undefined }]);
		// 关掉穿透不带 forward 参数
		listeners.get("pet:click-through")!(
			{ sender: pet.getWindow().webContents },
			false,
		);
		expect(calls[1]).toEqual({ flag: false, opts: undefined });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("销毁宠物窗口走正常关闭流程（close），不用强制 destroy", () => {
	// destroy() 的语义是「强制销毁、不触发关闭流程」，会让系统可见性变化事件在对象
	// 已释放后才被 Electron 内部钩子处理 → 主进程抛 "Object has been destroyed"（visibilityChanged）。
	const h = makeHarness();
	try {
		h.pet.setEnabled(true);
		h.pet.setEnabled(false);
		expect(h.calls.some((c) => c[0] === "close")).toBe(true);
		expect(h.calls.some((c) => c[0] === "destroy")).toBe(false);
		// 先 hide 再 close（降低与系统可见性/遮挡通知的竞态）
		const hideIdx = h.calls.findIndex((c) => c[0] === "hide");
		const closeIdx = h.calls.findIndex((c) => c[0] === "close");
		expect(hideIdx).toBeGreaterThanOrEqual(0);
		expect(hideIdx).toBeLessThan(closeIdx);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("右键「关闭桌面宠物」同样走 close，并回执主窗口", () => {
	const h = makeHarness();
	try {
		h.pet.setEnabled(true);
		h.listeners.get("pet:close")!(petSender(h));
		expect(h.calls.some((c) => c[0] === "close")).toBe(true);
		expect(h.calls.some((c) => c[0] === "destroy")).toBe(false);
		expect(h.closed).toHaveLength(1);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("退出清理同样走 close（不强制销毁）", () => {
	const h = makeHarness();
	try {
		h.pet.setEnabled(true);
		h.pet.dispose();
		expect(h.calls.some((c) => c[0] === "close")).toBe(true);
		expect(h.calls.some((c) => c[0] === "destroy")).toBe(false);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

// ---- native 模式（guagua.exe 主路径，win32 且 exe 存在时启用） ----
// 协议（账本 #10/#11）：宿主 net.createServer 监听 \\.\pipe\wapi-pet-<pid>-<rand>，
// spawn exe 带 ["--pipe", <管道名>, "--config", <配置路径>]；
// host→pet：{"cmd":"hello","config":<路径>} / {"cmd":"celebrate"} / {"cmd":"shutdown"}（均 \n 结尾行）；
// pet→host：{"evt":"ready"/"show-main"/"closed"}。
import { resolveNativeExe } from "../src/pet-window.cjs";

/** 推进一轮微任务（mock server listen 同步回调，spawn 在 listening 后发生） */
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** mock exe 连接的命名管道 socket：write 记录、on 记录全部监听器、可模拟 exe 发行/断线 */
function makeSocketMock() {
	const written: string[] = [];
	const handlers: Record<string, (arg: any) => void> = {};
	const socket: any = {
		handlers,
		on(ev: string, cb: any) {
			handlers[ev] = cb;
		},
		setEncoding() {},
		write(s: string) {
			written.push(s);
		},
		end() {},
		emitLine(msg: any) {
			handlers.data?.(Buffer.from(`${JSON.stringify(msg)}\n`, "utf8"));
		},
	};
	return { socket, written };
}

/** native 模式 harness：mock spawn/net，existsSync 视开发态 dist/guagua.exe 为存在 */
function makeNativeHarness() {
	const dir = mkdtempSync(join(tmpdir(), "guagua-native-"));
	const configFile = join(dir, "guagua_config.json");
	const spawnCalls: Array<{ exe: string; args: string[]; opts: any }> = [];
	const childs: any[] = [];
	const spawnFn = ((exe: string, args: string[], opts: any) => {
		const child: any = {
			exited: false,
			exitCbs: [] as Array<(code?: number) => void>,
			killCalls: 0,
			on(ev: string, cb: any) {
				if (ev === "exit") child.exitCbs.push(cb);
			},
			kill() {
				child.killCalls += 1;
			},
			emitExit(code = 0) {
				child.exited = true;
				for (const cb of child.exitCbs.splice(0)) cb(code);
			},
		};
		childs.push(child);
		spawnCalls.push({ exe, args, opts });
		return child;
	}) as any;
	const servers: any[] = [];
	const net = {
		createServer: (onConn: (sock: any) => void) => {
			const server: any = {
				pipeName: null as string | null,
				listen(name: string, cb?: () => void) {
					server.pipeName = name;
					cb?.();
				},
				on(_ev: string, _cb: any) {},
				close(cb?: () => void) {
					cb?.();
				},
			};
			// 测试辅助：模拟 exe 连上管道（onConn 由 createServer 闭包持有，存到 server 上）
			server.connectExe = () => {
				const { socket, written } = makeSocketMock();
				onConn(socket);
				return { socket, written };
			};
			servers.push(server);
			return server;
		},
	};
	const listeners = new Map<string, (...args: any[]) => any>();
	const closed: string[] = [];
	const shown: string[] = [];
	const pet = setupPetWindow({
		platform: "win32",
		existsSync: () => true, // 开发态 dist/guagua.exe 视为存在
		spawn: spawnFn,
		net,
		BrowserWindow: (() => {
			throw new Error("native 模式不得建 BrowserWindow");
		}) as any,
		ipcMain: {
			on: (n: string, fn: any) => listeners.set(n, fn),
			handle: () => {},
		},
		log: { info: () => {}, error: () => {} },
		configFile,
		getMainWindow: () => null,
		onPetClosed: () => closed.push("closed"),
		onShowMain: () => shown.push("showMain"),
	});
	return { pet, servers, spawnCalls, childs, closed, shown, listeners, configFile, dir };
}

// ① 探测：win32 且 exe 存在 → 路径；非 win32 / 不存在 → null
test("resolveNativeExe：win32+exe 存在 → 开发态/打包态路径；非 win32/不存在 → null", () => {
	// 开发态：<repo>/packages/desktop/native/pet/dist/guagua.exe
	const dev = resolveNativeExe({ platform: "win32", existsSync: () => true });
	expect(dev).toContain(join("native", "pet", "dist", "guagua.exe"));
	// 打包态：process.resourcesPath/pet/guagua.exe
	const resourcesPath = join("C:", "res");
	const packaged = resolveNativeExe({
		platform: "win32",
		isPackaged: true,
		resourcesPath,
		existsSync: () => true,
	});
	expect(packaged).toBe(join(resourcesPath, "pet", "guagua.exe"));
	// 非 win32 一票否决
	expect(resolveNativeExe({ platform: "darwin", existsSync: () => true })).toBeNull();
	expect(resolveNativeExe({ platform: "linux", existsSync: () => true })).toBeNull();
	// exe 缺失 → null（走 fallback）
	expect(resolveNativeExe({ platform: "win32", existsSync: () => false })).toBeNull();
});

// ② native setEnabled(true)：先监听管道再 spawn；参数/windowsHide/hello 两字段逐字对齐协议
test("② native setEnabled(true)：监听管道 wapi-pet-<pid>-<rand> 后 spawn（windowsHide，--pipe/--config）", async () => {
	const h = makeNativeHarness();
	try {
		h.pet.setEnabled(true);
		await tick();
		expect(h.servers).toHaveLength(1);
		expect(h.servers[0].pipeName).toMatch(/^\\\\\.\\pipe\\wapi-pet-\d+-[0-9a-z]+$/);
		// listening 之后才 spawn（exe 连接前提是管道服务端已就绪）
		expect(h.spawnCalls).toHaveLength(1);
		const { exe, args, opts } = h.spawnCalls[0];
		expect(exe).toContain(join("native", "pet", "dist", "guagua.exe"));
		expect(args).toEqual(["--pipe", h.servers[0].pipeName, "--config", h.configFile]);
		expect(opts.windowsHide).toBe(true);
		// ready 未到：isOpen=false；native 模式没有 BrowserWindow
		expect(h.pet.isOpen()).toBe(false);
		expect(h.pet.getWindow()).toBeNull();
		// exe 连上管道 → 宿主发 hello（两字段，无 pipe 字段）
		const { written } = h.servers[0].connectExe();
		expect(JSON.parse(written[0])).toEqual({ cmd: "hello", config: h.configFile });
	} finally {
		h.pet.dispose();
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("② evt:ready → isOpen=true（native 开态以管道握手为准）", () => {
	const h = makeNativeHarness();
	try {
		h.pet.setEnabled(true);
		const { socket } = h.servers[0].connectExe();
		expect(h.pet.isOpen()).toBe(false);
		socket.emitLine({ evt: "ready" });
		expect(h.pet.isOpen()).toBe(true);
	} finally {
		h.pet.dispose();
		rmSync(h.dir, { recursive: true, force: true });
	}
});

// 审查重点 5：开关竞态 —— spawn 前清理旧子进程句柄；shutdown 等待期不重复 spawn
test("审查重点5：true/false/true 快速切换 → 仅一个存活子进程，旧句柄清理后才 respawn", async () => {
	const h = makeNativeHarness();
	try {
		h.pet.setEnabled(true);
		await tick();
		const c1 = h.childs[0];
		const { written } = h.servers[0].connectExe();
		h.pet.setEnabled(false); // → 管道写 shutdown，等 exit
		expect(JSON.parse(written.at(-1)!)).toEqual({ cmd: "shutdown" });
		h.pet.setEnabled(true); // 旧进程尚未退出 → 不得立即 spawn（双进程）
		expect(h.spawnCalls).toHaveLength(1);
		c1.emitExit(); // 旧进程退出 → 句柄清理 → respawn
		await tick();
		expect(h.spawnCalls).toHaveLength(2);
		expect(h.childs[1]).not.toBe(c1);
		// 开关关闭不算「用户点关闭」，不回执 onPetClosed（与 Electron 模式一致）
		expect(h.closed).toHaveLength(0);
	} finally {
		h.pet.dispose();
		rmSync(h.dir, { recursive: true, force: true });
	}
});

// 审查 I-1：connection 必须挂 error 监听器（异步写失败不冒泡成 uncaughtException → process.exit(1) 闪退）
test("审查重点I-1：连接 socket 挂 error 监听器，断线 close 复位 isOpen（消陈旧）", () => {
	const h = makeNativeHarness();
	try {
		h.pet.setEnabled(true);
		const { socket } = h.servers[0].connectExe();
		// error 监听器必须挂上：writeLine 的 try/catch 防不住异步写失败
		expect(typeof socket.handlers.error).toBe("function");
		// 异步 error 不炸主进程（静默/日志，不能冒 uncaughtException）
		expect(() => socket.handlers.error(new Error("EPIPE"))).not.toThrow();
		// close 复位：ready 后断线 → isOpen 回 false（状态不再陈旧）
		socket.emitLine({ evt: "ready" });
		expect(h.pet.isOpen()).toBe(true);
		socket.handlers.close?.();
		expect(h.pet.isOpen()).toBe(false);
	} finally {
		h.pet.dispose();
		rmSync(h.dir, { recursive: true, force: true });
	}
});

// ③ 管道事件转发：evt:show-main → onShowMain；evt:closed → onPetClosed（同一回执链路）
test("③ evt:show-main → onShowMain；evt:closed → onPetClosed，回执后退出不重复", () => {
	const h = makeNativeHarness();
	try {
		h.pet.setEnabled(true);
		const { socket } = h.servers[0].connectExe();
		socket.emitLine({ evt: "show-main" });
		expect(h.shown).toEqual(["showMain"]);
		expect(h.closed).toHaveLength(0);
		socket.emitLine({ evt: "closed" });
		expect(h.closed).toEqual(["closed"]);
		// 已回执过的进程正常退出 → 不重复回执
		h.childs[0].emitExit();
		expect(h.closed).toHaveLength(1);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("③ celebrate() → 管道写 celebrate 命令行；未连接时返回 false", () => {
	const h = makeNativeHarness();
	try {
		expect(h.pet.celebrate()).toBe(false);
		h.pet.setEnabled(true);
		const { written } = h.servers[0].connectExe();
		expect(h.pet.celebrate()).toBe(true);
		expect(JSON.parse(written.at(-1)!)).toEqual({ cmd: "celebrate" });
	} finally {
		h.pet.dispose();
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("③ native 模式仍注册主窗口通道 petwin:set-enabled / petwin:celebrate", () => {
	const h = makeNativeHarness();
	try {
		expect([...h.listeners.keys()].sort()).toEqual(
			["petwin:celebrate", "petwin:set-enabled"].sort(),
		);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("③ 进程异常退出（未发 evt:closed）→ 补发 onPetClosed，前端开关同步置关", async () => {
	const h = makeNativeHarness();
	try {
		h.pet.setEnabled(true);
		await tick();
		h.childs[0].emitExit(); // 模拟 exe 崩溃
		expect(h.closed).toEqual(["closed"]);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

// ④ fallback：非 win32 或 exe 缺失 → 原 BrowserWindow 路径（建窗参数断言保留在上文 harness）
test("④ fallback：win32 但 exe 缺失 → 走原 BrowserWindow 路径", () => {
	const dir = mkdtempSync(join(tmpdir(), "guagua-fb-"));
	try {
		const created: any[] = [];
		const pet = setupPetWindow({
			platform: "win32",
			existsSync: () => false, // 打包/开发产物均缺失
			BrowserWindow: function (o: any) {
				const w: any = {
					options: o,
					on() {},
					loadFile() {},
					webContents: { send() {}, once() {} },
					isDestroyed: () => false,
				};
				created.push(w);
				return w;
			} as any,
			ipcMain: { on: () => {}, handle: () => {} },
			screen: {
				getPrimaryDisplay: () => ({
					workArea: { x: 0, y: 0, width: 1920, height: 1080 },
				}),
				getAllDisplays: () => [],
				getCursorScreenPoint: () => ({ x: 0, y: 0 }),
			},
			log: { info: () => {}, error: () => {} },
			configFile: join(dir, "guagua_config.json"),
			getMainWindow: () => null,
			onPetClosed: () => {},
			onShowMain: () => {},
		});
		pet.setEnabled(true);
		expect(created).toHaveLength(1);
		expect(created[0].options.type).toBe("panel"); // 原建窗参数抽样（细节断言在上文 harness 保留）
		expect(pet.getWindow()).toBe(created[0]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ⑤ dispose：先写 shutdown 再等 exit（1.5s 超时强杀兜底）
test("⑤ dispose：写 shutdown → 1.5s 未退 → kill 强杀兜底", async () => {
	const h = makeNativeHarness();
	try {
		h.pet.setEnabled(true);
		await tick();
		const c1 = h.childs[0];
		const { written } = h.servers[0].connectExe();
		h.pet.dispose();
		expect(JSON.parse(written.at(-1)!)).toEqual({ cmd: "shutdown" });
		expect(c1.killCalls).toBe(0); // 优雅等待期不强杀
		await new Promise((r) => setTimeout(r, 1700)); // 越过 1.5s 强杀线
		expect(c1.killCalls).toBe(1);
		c1.emitExit(); // 强杀后进程退出 → 句柄清理
		expect(h.pet.isOpen()).toBe(false);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});
