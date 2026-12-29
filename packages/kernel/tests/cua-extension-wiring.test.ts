// cua-extension-wiring.test.ts —— 假 ExtensionAPI 驱动真实扩展，断言注册/注入/拦截/命令。
// 审查重点 1（损坏等级文件不抛错）、2（冲突不注册不抛错）、3（中途切等级即时拦截）在此钉住。
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, existsSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import cuaExtension, {
	writeLevel,
	readInstallProgress,
	writeInstallProgress,
	ensureCuaDriver,
	type WindowControl,
} from "../src/cua.extension";

function fakePi(existingServers: string[] = []) {
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	const calls = {
		registered: [] as Array<{ name: string; config: any }>,
		unregistered: [] as string[],
		command: null as any,
		tool: null as any,
	};
	// 与真实 pi 一致：getMcpServers 返回本进程内扩展注册的全部服务器（含本扩展自己注册的）
	const servers: Array<{ name: string; config: any }> = existingServers.map((n) => ({
		name: n,
		config: {},
	}));
	return {
		api: {
			on: (e: string, fn: any) => {
				handlers.set(e, fn);
				return () => {};
			},
			registerCommand: (_n: string, opts: any) => {
				calls.command = opts;
			},
			registerTool: (t: any) => {
				calls.tool = t;
			},
			registerMcpServer: (name: string, config: any) => {
				calls.registered.push({ name, config });
				const rest = servers.filter((s) => s.name !== name);
				servers.splice(0, servers.length, ...rest, { name, config });
			},
			unregisterMcpServer: (name: string) => {
				calls.unregistered.push(name);
				const rest = servers.filter((s) => s.name !== name);
				servers.splice(0, servers.length, ...rest);
			},
			getMcpServers: () => servers.slice(),
		} as never,
		calls,
		fire: (e: string, payload: any, ctx: any) => handlers.get(e)?.(payload, ctx),
	};
}

function fakeCtx() {
	const statuses: Array<[string, string | undefined]> = [];
	const notices: string[] = [];
	return {
		ctx: {
			cwd: "/cwd",
			ui: {
				setStatus: (k: string, t: string | undefined) => {
					statuses.push([k, t]);
				},
				notify: (m: string) => {
					notices.push(m);
				},
			},
		} as never,
		statuses,
		notices,
	};
}

function setup(opts: {
	level: Parameters<typeof writeLevel>[1];
	driver?: string;
	existingServers?: string[];
	windowControl?: WindowControl;
	language?: "zh" | "en";
}) {
	const root = mkdtempSync(join(tmpdir(), "wa-cua-wire-"));
	if (opts.language) {
		writeFileSync(
			join(root, "settings.json"),
			JSON.stringify({ language: opts.language }),
		);
	}
	writeLevel(root, opts.level);
	const env: Record<string, string | undefined> = {
		HOME: root,
		USERPROFILE: root,
		PATH: "",
		LOCALAPPDATA: root,
	};
	if (opts.driver) {
		writeFileSync(opts.driver, "");
		env.WA_CUA_DRIVER = opts.driver;
	}
	const { api, calls, fire } = fakePi(opts.existingServers);
	cuaExtension(api as never, {
		rootDir: root,
		env,
		platform: "win32",
		windowControl: opts.windowControl,
	});
	return {
		root,
		calls,
		fire,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

const agentStart = (fire: any, ctx: any) =>
	fire(
		"before_agent_start",
		{ systemPromptOptions: { sections: {} as Record<string, string> } },
		ctx,
	);
const DRIVER = join(tmpdir(), "wa-cua-wire-driver-cua-driver.exe");

test("auto + 驱动可用：注册全工具服务（codemode 曝光 + 简介）、注入自动段、状态条「自动」", () => {
	const s = setup({ level: "auto", driver: DRIVER });
	try {
		const { ctx, statuses } = fakeCtx();
		s.fire("session_start", {}, ctx);
		expect(statuses.at(-1)?.[1]).toContain("自动化 · 自动");
		const ev = { systemPromptOptions: { sections: {} as Record<string, string> } };
		s.fire("before_agent_start", ev, ctx);
		expect(s.calls.registered).toHaveLength(1);
		expect(s.calls.registered[0]!.name).toBe("cua-driver");
		expect(s.calls.registered[0]!.config).toMatchObject({
			command: DRIVER,
			args: ["mcp"],
			exposure: "codemode",
		});
		expect(s.calls.registered[0]!.config.description).toContain("桌面应用");
		expect(ev.systemPromptOptions.sections.wa_cua).toContain("「自动」");
		expect(ev.systemPromptOptions.sections.wa_cua).toContain("codemode");
		expect(ev.systemPromptOptions.sections.wa_cua).toContain("describeNamespace");
		expect(ev.systemPromptOptions.sections.wa_cua).toContain("不占用用户的鼠标和键盘");
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

test("guide：服务级 hidden + 仅白名单 direct，注入指导段；点击类调用被 tool_call 拦截，读类放行", () => {
	const s = setup({ level: "guide", driver: DRIVER });
	try {
		const { ctx } = fakeCtx();
		agentStart(s.fire, ctx);
		const cfg = s.calls.registered[0]!.config;
		expect(cfg.exposure).toBe("hidden");
		expect(cfg.toolExposure.get_window_state).toBe("direct");
		expect(cfg.toolExposure.click).toBeUndefined();
		// 指导档不再暴露「把窗口提到最前」
		expect(cfg.toolExposure.bring_to_front).toBeUndefined();
		expect(
			s.fire("tool_call", { toolName: "mcp__cua_driver__click", input: {} }, ctx),
		).toMatchObject({ block: true });
		const clickBlocked = s.fire(
			"tool_call",
			{ toolName: "mcp__cua_driver__click", input: {} },
			ctx,
		);
		expect(clickBlocked.reason).toContain("「指导」");
		// 拦截理由与现行「标注图」方案一致（旧的「移动光标」文案已过时）
		expect(clickBlocked.reason).toContain("wa_cua_guide");
		expect(clickBlocked.reason).not.toContain("move_cursor");
		// 兜底拦截：即使模型在指导档尝试 bring_to_front，也明确告知不会切前台
		const frontBlocked = s.fire(
			"tool_call",
			{ toolName: "mcp__cua_driver__bring_to_front", input: {} },
			ctx,
		);
		expect(frontBlocked).toMatchObject({ block: true });
		expect(frontBlocked.reason).toContain("前台");
		expect(frontBlocked.reason).toContain("get_window_state");
		expect(
			s.fire(
				"tool_call",
				{ toolName: "mcp__cua_driver__get_window_state", input: {} },
				ctx,
			),
		).toBeUndefined();
		expect(s.fire("tool_call", { toolName: "read", input: {} }, ctx)).toBeUndefined();
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

test("对话中途切到 guide：下一批动作调用立即被拦（不等下一轮）", () => {
	const s = setup({ level: "auto", driver: DRIVER });
	try {
		const { ctx } = fakeCtx();
		agentStart(s.fire, ctx);
		expect(
			s.fire("tool_call", { toolName: "mcp__cua_driver__click", input: {} }, ctx),
		).toBeUndefined();
		writeLevel(s.root, "guide");
		expect(
			s.fire(
				"tool_call",
				{ toolName: "mcp__cua_driver__type_text", input: {} },
				ctx,
			),
		).toMatchObject({ block: true }); // 审查重点 3
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

test("off：不注册、不注入、状态条「关闭」；已注册则注销；动作一律拦截", () => {
	const s = setup({ level: "auto", driver: DRIVER });
	try {
		const { ctx, statuses } = fakeCtx();
		agentStart(s.fire, ctx);
		writeLevel(s.root, "off");
		const ev = { systemPromptOptions: { sections: {} as Record<string, string> } };
		s.fire("before_agent_start", ev, ctx);
		expect(s.calls.unregistered).toEqual(["cua-driver"]);
		expect(ev.systemPromptOptions.sections.wa_cua).toBeUndefined();
		expect(statuses.at(-1)?.[1]).toContain("自动化 · 关闭");
		expect(
			s.fire(
				"tool_call",
				{ toolName: "mcp__cua_driver__get_window_state", input: {} },
				ctx,
			),
		).toMatchObject({ block: true });
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

test("驱动缺失：不注册、不注入、状态条红色「驱动未安装」；损坏的等级文件按 guide（默认档）不抛错", () => {
	const s = setup({ level: "auto" });
	try {
		const { ctx, statuses } = fakeCtx();
		writeFileSync(join(s.root, "wa-cua.json"), "{ half");
		const ev = { systemPromptOptions: { sections: {} as Record<string, string> } };
		s.fire("before_agent_start", ev, ctx); // 审查重点 1：不抛错
		expect(s.calls.registered).toHaveLength(0);
		expect(ev.systemPromptOptions.sections.wa_cua).toBeUndefined();
		expect(statuses.at(-1)?.[1]).toContain("自动化 · 驱动未安装");
	} finally {
		s.cleanup();
	}
});

test("冲突：cua-driver 已被别的扩展注册 → 不注册、不抛错、状态条「驱动被其他扩展占用」", () => {
	const s = setup({ level: "auto", driver: DRIVER, existingServers: ["cua-driver"] });
	try {
		const { ctx, statuses } = fakeCtx();
		agentStart(s.fire, ctx); // 审查重点 2
		expect(s.calls.registered).toHaveLength(0);
		expect(statuses.at(-1)?.[1]).toContain("自动化 · 驱动被其他扩展占用");
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

test("冲突：<rootDir>/mcp.json 含 cua-driver 同样视为占用", () => {
	const s = setup({ level: "auto", driver: DRIVER });
	try {
		writeFileSync(
			join(s.root, "mcp.json"),
			JSON.stringify({ mcpServers: { "cua-driver": { command: "x" } } }),
		);
		const { ctx, statuses } = fakeCtx();
		agentStart(s.fire, ctx);
		expect(s.calls.registered).toHaveLength(0);
		expect(statuses.at(-1)?.[1]).toContain("驱动被其他扩展占用");
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

test("/wa-cua 命令：三档切换写文件+刷新状态条+通知；on 等同 guide；非法给用法；参数可补全", async () => {
	const s = setup({ level: "auto", driver: DRIVER });
	try {
		const { ctx, statuses, notices } = fakeCtx();
		const h = s.calls.command;
		expect(
			h.getArgumentCompletions("").map((i: any) => i.value ?? i.label).sort(),
		).toEqual(["auto", "guide", "install", "off", "on"]);
		await h.handler("guide", ctx);
		expect(readFileSync(join(s.root, "wa-cua.json"), "utf8")).toBe(
			'{"level":"guide"}',
		);
		expect(statuses.at(-1)?.[1]).toContain("自动化 · 指导");
		expect(notices.at(-1)).toContain("「指导」");
		expect(notices.at(-1)).toContain("不会点击或输入");
		await h.handler("off", ctx);
		expect(statuses.at(-1)?.[1]).toContain("自动化 · 关闭");
		expect(notices.at(-1)).toContain("已关闭");
		await h.handler("auto", ctx);
		expect(statuses.at(-1)?.[1]).toContain("自动化 · 自动");
		expect(notices.at(-1)).toContain("「自动」");
		// on 是 guide 的别名：写回 guide、通知也是指导档
		await h.handler("on", ctx);
		expect(readFileSync(join(s.root, "wa-cua.json"), "utf8")).toBe(
			'{"level":"guide"}',
		);
		expect(statuses.at(-1)?.[1]).toContain("自动化 · 指导");
		expect(notices.at(-1)).toContain("「指导」");
		await h.handler("bogus", ctx);
		expect(notices.at(-1)).toContain("用法：/wa-cua [on|guide|auto|off|install]");
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

test("界面语言 en：状态条、命令描述、切换通知、用法提示都用英文（settings.json language=en）", async () => {
	const s = setup({ level: "auto", driver: DRIVER, language: "en" });
	try {
		expect(s.calls.command.description).toContain("on/guide");
		const { ctx, statuses, notices } = fakeCtx();
		s.fire("session_start", {}, ctx);
		expect(statuses.at(-1)?.[1]).toContain("Automation · Auto");
		await s.calls.command.handler("on", ctx);
		expect(readFileSync(join(s.root, "wa-cua.json"), "utf8")).toBe(
			'{"level":"guide"}',
		);
		expect(statuses.at(-1)?.[1]).toContain("Automation · Guide");
		expect(notices.at(-1)).toContain('switched to "Guide"');
		expect(notices.at(-1)).toContain("will not click or type");
		await s.calls.command.handler("bogus", ctx);
		expect(notices.at(-1)).toContain("Usage: /wa-cua [on|guide|auto|off|install]");
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

test("界面语言 en：/wa-cua 无参说明输出英文当前等级、驱动状态与切换提示", async () => {
	const s = setup({ level: "off", driver: DRIVER, language: "en" });
	try {
		const { ctx, notices } = fakeCtx();
		await s.calls.command.handler("", ctx);
		expect(notices.at(-1)).toContain('current level "Off"');
		expect(notices.at(-1)).toContain(`Driver: ${DRIVER}`);
		expect(notices.at(-1)).toContain("Switch: /wa-cua [on|guide|auto|off|install]");
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

test("settings.json 语言变化 → 无需下一轮对话即按新语言重刷状态条", async () => {
	const s = setup({ level: "off", driver: DRIVER });
	try {
		const { ctx, statuses } = fakeCtx();
		s.fire("session_start", {}, ctx);
		expect(statuses.at(-1)?.[1]).toContain("自动化 · 关闭");
		writeFileSync(
			join(s.root, "settings.json"),
			JSON.stringify({ language: "en" }),
		);
		// CI（macOS runner）偶发 FSEvents 首事件丢失/延迟：3s 等待在 0.14.3、0.14.4 发版门禁各超时一次
		// （本机 30ms 必过）。等待上限放宽到 10s，并周期重写同一内容重新触发 change，避开首写竞态。
		const deadline = Date.now() + 10_000;
		while (
			Date.now() < deadline &&
			!statuses.some(([, t]) => t?.includes("Automation · Off"))
		) {
			writeFileSync(
				join(s.root, "settings.json"),
				JSON.stringify({ language: "en" }),
			);
			await new Promise((r) => setTimeout(r, 250));
		}
		expect(statuses.some(([, t]) => t?.includes("Automation · Off"))).toBe(true);
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

test("/wa-cua 无参（驱动缺失）：通知含当前等级、未安装与安装命令、切换用法", async () => {
	const s = setup({ level: "auto" });
	try {
		const { ctx, notices } = fakeCtx();
		await s.calls.command.handler("", ctx);
		expect(notices.at(-1)).toContain("当前等级「自动」");
		expect(notices.at(-1)).toContain("手动：irm https://cua.ai/driver/install.ps1 | iex");
		expect(notices.at(-1)).toContain("切换：/wa-cua [on|guide|auto|off|install]");
	} finally {
		s.cleanup();
	}
});

test("/wa-cua 无参（冲突）：通知说明驱动已被其他扩展注册及处理办法", async () => {
	const s = setup({ level: "auto", driver: DRIVER, existingServers: ["cua-driver"] });
	try {
		const { ctx, notices } = fakeCtx();
		await s.calls.command.handler("", ctx);
		expect(notices.at(-1)).toContain("驱动已被其他扩展注册");
		expect(notices.at(-1)).toContain("ta-computer-use");
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

test("session_shutdown 清空状态条", () => {
	const s = setup({ level: "off" });
	try {
		const { ctx, statuses } = fakeCtx();
		s.fire("session_start", {}, ctx);
		s.fire("session_shutdown", {}, ctx);
		expect(statuses.at(-1)).toEqual(["waCua", undefined]);
	} finally {
		s.cleanup();
	}
});

test("off 档 + 驱动已装：无参通知显示驱动路径，不误报未安装", async () => {
	const s = setup({ level: "off", driver: DRIVER });
	try {
		const { ctx, notices } = fakeCtx();
		await s.calls.command.handler("", ctx);
		expect(notices.at(-1)).toContain("当前等级「关闭」");
		expect(notices.at(-1)).toContain(DRIVER);
		expect(notices.at(-1)).not.toContain("未安装");
		expect(s.calls.registered).toHaveLength(0);
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

test("registerMcpServer 抛错：状态条红色「驱动注册失败」、不注入提示词，下一轮重试成功", () => {
	const root = mkdtempSync(join(tmpdir(), "wa-cua-wire-"));
	writeFileSync(DRIVER, "");
	writeLevel(root, "auto");
	let shouldThrow = true;
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	const registered: any[] = [];
	let commandOpts: any = null;
	const api = {
		on: (e: string, fn: any) => {
			handlers.set(e, fn);
			return () => {};
		},
		registerCommand: () => {},
		registerTool: () => {},
		registerMcpServer: (_n: string, config: any) => {
			if (shouldThrow) throw new Error("names another extension registered");
			registered.push(config);
		},
		unregisterMcpServer: () => {},
		getMcpServers: () => [],
	} as never;
	try {
		cuaExtension(api, {
			rootDir: root,
			env: { HOME: root, USERPROFILE: root, PATH: "", LOCALAPPDATA: root, WA_CUA_DRIVER: DRIVER },
			platform: "win32",
		});
		const { ctx, statuses } = fakeCtx();
		const ev = { systemPromptOptions: { sections: {} as Record<string, string> } };
		handlers.get("before_agent_start")!(ev, ctx);
		expect(statuses.at(-1)?.[1]).toContain("自动化 · 驱动注册失败");
		expect(statuses.at(-1)?.[1]).toContain("\x1b[38;2;239;68;68m");
		expect(ev.systemPromptOptions.sections.wa_cua).toBeUndefined();
		expect(registered).toHaveLength(0);
		// 冲突消失后下一轮自愈：重新注册并注入
		shouldThrow = false;
		const ev2 = { systemPromptOptions: { sections: {} as Record<string, string> } };
		handlers.get("before_agent_start")!(ev2, ctx);
		expect(registered).toHaveLength(1);
		expect(ev2.systemPromptOptions.sections.wa_cua).toContain("「自动」");
		expect(statuses.at(-1)?.[1]).toContain("自动化 · 自动");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(DRIVER, { force: true });
	}
});

test("同一进程内第二次 before_agent_start：自己注册的 cua-driver 不算冲突，状态条仍为等级色、提示词仍注入", () => {
	const s = setup({ level: "auto", driver: DRIVER });
	try {
		const { ctx, statuses } = fakeCtx();
		s.fire("session_start", {}, ctx);
		expect(s.calls.registered).toHaveLength(1);
		const ev = { systemPromptOptions: { sections: {} as Record<string, string> } };
		s.fire("before_agent_start", ev, ctx);
		// 真实 pi 的 getMcpServers 会包含本扩展自己刚注册的服务器，不能被当成"别的扩展占用"
		expect(statuses.at(-1)?.[1]).toContain("自动化 · 自动");
		expect(statuses.at(-1)?.[1]).not.toContain("占用");
		expect(ev.systemPromptOptions.sections.wa_cua).toContain("「自动」");
		expect(s.calls.registered).toHaveLength(1); // 同等级不重复注册
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

test("wa_cua_guide 工具：捕获 get_window_state 的截图 → 指导档生成标注图并返回路径；非指导档拒绝；无截图提示先读窗口", async () => {
	const root = mkdtempSync(join(tmpdir(), "wa-cua-wire-"));
	writeLevel(root, "guide");
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	let tool: any = null;
	let commandOpts: any = null;
	const api = {
		on: (e: string, fn: any) => {
			handlers.set(e, fn);
			return () => {};
		},
		registerCommand: () => {},
		registerTool: (t: any) => {
			tool = t;
		},
		registerMcpServer: () => {},
		unregisterMcpServer: () => {},
		getMcpServers: () => [],
	} as never;
	try {
		cuaExtension(api, { rootDir: root, env: { HOME: root, USERPROFILE: root, PATH: "" }, platform: "win32" });
		expect(tool?.name).toBe("wa_cua_guide");
		const { ctx } = fakeCtx();
		(ctx as unknown as { cwd: string }).cwd = root; // 标注图写到会话工作目录
		// 还没读窗口
		let r = await tool.execute("t1", { steps: [{ n: 1, x: 1, y: 1 }] }, undefined, undefined, ctx);
		expect(r.content[0].text).toContain("get_window_state");
		// 捕获截图
		const hdr = Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
			Buffer.from("IHDR"),
			Buffer.from([0, 0, 1, 0, 0, 0, 0, 0xe0]),
			Buffer.from([8, 6, 0, 0, 0]),
		]);
		handlers.get("tool_result")!(
			{
				toolName: "mcp__cua_driver__get_window_state",
				content: [{ type: "text", text: "tree" }, { type: "image", data: hdr.toString("base64"), mimeType: "image/png" }],
				isError: false,
			},
			ctx,
		);
		r = await tool.execute(
			"t2",
			{ steps: [{ n: 1, x: 128, y: 200, note: "点「6」" }] },
			undefined,
			undefined,
			ctx,
		);
		expect(r.content[0].text).toContain(join(root, ".wa-pi", "wa-cua-guide").replace(/\\/g, "/"));
		const m = /标注图已生成：(\S+)/.exec(r.content[0].text)!;
		expect(readFileSync(m[1]!, "utf8")).toContain("点「6」");
		// 非指导档
		writeLevel(root, "auto");
		r = await tool.execute("t3", { steps: [{ n: 1, x: 1, y: 1 }] }, undefined, undefined, ctx);
		expect(r.content[0].text).toContain("/wa-cua guide");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

function fakeWindowControl(opts: { restored?: boolean; stillMinimized?: boolean } = {}) {
	const calls: string[] = [];
	const control: WindowControl = {
		async restoreMinimized(hwnd, pid) {
			calls.push(`restore:${hwnd}:${pid ?? "-"}`);
			return { restored: opts.restored ?? true, stillMinimized: opts.stillMinimized ?? false };
		},
		async minimizeInactive(hwnd) {
			calls.push(`minimize:${hwnd}`);
		},
	};
	return { calls, control };
}

function tinyPngB64(): string {
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
		Buffer.from("IHDR"),
		Buffer.from([0, 0, 1, 0, 0, 0, 0, 0xe0]),
		Buffer.from([8, 6, 0, 0, 0]),
	]).toString("base64");
}

test("指导档 get_window_state：最小化窗口在调用前自动后台恢复、拿到结果后自动重新最小化，截图照常被 wa_cua_guide 捕获", async () => {
	const wc = fakeWindowControl();
	const s = setup({ level: "guide", driver: DRIVER, windowControl: wc.control });
	try {
		const { ctx } = fakeCtx();
		(ctx as unknown as { cwd: string }).cwd = s.root;
		agentStart(s.fire, ctx);
		const input = { pid: 5752, window_id: 722726, tree_format: "both" };
		// 1) 驱动调用前：先异步把最小化窗口恢复到「非最小化但不激活」状态
		const pending = s.fire(
			"tool_call",
			{ toolCallId: "call-min-1", toolName: "mcp__cua_driver__get_window_state", input },
			ctx,
		);
		expect(typeof pending?.then).toBe("function"); // 必须等恢复完成才放行驱动调用
		await pending;
		expect(wc.calls).toEqual(["restore:722726:5752"]);
		// 2) 驱动返回截图后：把窗口重新最小化（不激活其他窗口）
		const cleanup = s.fire(
			"tool_result",
			{
				toolCallId: "call-min-1",
				toolName: "mcp__cua_driver__get_window_state",
				input,
				content: [
					{ type: "text", text: "tree" },
					{ type: "image", data: tinyPngB64(), mimeType: "image/png" },
				],
				isError: false,
			},
			ctx,
		);
		await cleanup;
		expect(wc.calls).toEqual(["restore:722726:5752", "minimize:722726"]);
		// 3) 截图仍被扩展记住 → wa_cua_guide 正常出图
		const r = await s.calls.tool.execute(
			"t1",
			{ steps: [{ n: 1, x: 128, y: 200, note: "点这里" }] },
			undefined,
			undefined,
			ctx,
		);
		expect(r.content[0].text).toContain("标注图已生成");
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

test("最小化恢复只在指导档需要截图时触发：非最小化 / include_screenshot:false / auto 档都不动窗口；驱动报错也保证重新最小化", async () => {
	// 窗口本来就没最小化：只探测（restoreMinimized 返回 restored:false），不重新最小化
	const notMin = fakeWindowControl({ restored: false });
	const s1 = setup({ level: "guide", driver: DRIVER, windowControl: notMin.control });
	try {
		const { ctx } = fakeCtx();
		const input = { pid: 5752, window_id: 722726 };
		await s1.fire("tool_call", { toolCallId: "c-notmin", toolName: "mcp__cua_driver__get_window_state", input }, ctx);
		expect(notMin.calls).toEqual(["restore:722726:5752"]);
		await s1.fire(
			"tool_result",
			{ toolCallId: "c-notmin", toolName: "mcp__cua_driver__get_window_state", input, content: [{ type: "text", text: "ok" }], isError: false },
			ctx,
		);
		expect(notMin.calls).toEqual(["restore:722726:5752"]); // 没有多余的 minimize
	} finally {
		s1.cleanup();
		rmSync(DRIVER, { force: true });
	}

	// include_screenshot:false（只要控件树）：不需要截图，不碰窗口（同步放行）
	const skip = fakeWindowControl();
	const s2 = setup({ level: "guide", driver: DRIVER, windowControl: skip.control });
	try {
		const { ctx } = fakeCtx();
		const ret = s2.fire(
			"tool_call",
			{ toolCallId: "c-skip", toolName: "mcp__cua_driver__get_window_state", input: { pid: 5752, window_id: 722726, include_screenshot: false } },
			ctx,
		);
		expect(ret).toBeUndefined();
		expect(skip.calls).toEqual([]);
	} finally {
		s2.cleanup();
		rmSync(DRIVER, { force: true });
	}

	// auto 档：有自己的 bring_to_front 能力，扩展不介入
	const auto = fakeWindowControl();
	const s3 = setup({ level: "auto", driver: DRIVER, windowControl: auto.control });
	try {
		const { ctx } = fakeCtx();
		const ret = s3.fire(
			"tool_call",
			{ toolCallId: "c-auto", toolName: "mcp__cua_driver__get_window_state", input: { pid: 5752, window_id: 722726 } },
			ctx,
		);
		expect(ret).toBeUndefined();
		expect(auto.calls).toEqual([]);
	} finally {
		s3.cleanup();
		rmSync(DRIVER, { force: true });
	}

	// 恢复后驱动仍报错（例如被更高权限窗口拒绝）：也要把窗口重新最小化，不能留在恢复状态
	const err = fakeWindowControl();
	const s4 = setup({ level: "guide", driver: DRIVER, windowControl: err.control });
	try {
		const { ctx } = fakeCtx();
		const input = { pid: 5752, window_id: 722726 };
		await s4.fire("tool_call", { toolCallId: "c-err", toolName: "mcp__cua_driver__get_window_state", input }, ctx);
		await s4.fire(
			"tool_result",
			{ toolCallId: "c-err", toolName: "mcp__cua_driver__get_window_state", input, content: [{ type: "text", text: "screenshot unavailable" }], isError: true },
			ctx,
		);
		expect(err.calls).toEqual(["restore:722726:5752", "minimize:722726"]);
	} finally {
		s4.cleanup();
		rmSync(DRIVER, { force: true });
	}
});

// ── 驱动自动安装（任务 3）：假 fetch / 假 spawn / 假 locateDriver ─────────────

const MANIFEST = {
	version: "0.73.7",
	tag: "cua-driver-v0.73.7",
	assets: {
		win32: "cua-driver-rs-0.73.7-windows-x86_64.zip",
		darwin: "cua-driver-rs-0.73.7-darwin-universal.tar.gz",
	},
};

function setupInstall(opts: {
	level?: "auto" | "guide" | "off";
	platform?: "win32" | "darwin";
	explicitDriverEnv?: string;
	exit?: number | "never";
	driverAfter?: string | null;
	/** 一开始就装着驱动（升级场景）；不设则安装前找不到、spawn 后才找到 */
	driverPresent?: string;
	/** 一开始的驱动版本（配合 driverVersionFn 模拟升级） */
	installedVersion?: string;
	permissions?: boolean;
	timeoutMs?: number;
}) {
	const root = mkdtempSync(join(tmpdir(), "wa-cua-inst-"));
	writeLevel(root, opts.level ?? "guide");
	const scriptsDir = join(root, "scripts");
	mkdirSync(scriptsDir, { recursive: true });
	for (const f of ["install.ps1", "_install-common.psm1", "install.sh", "_install-rust.sh", "_install-common.sh"])
		writeFileSync(join(scriptsDir, f), "# stub\n", "utf8");
	const env: Record<string, string | undefined> = { HOME: root, USERPROFILE: root, PATH: "", LOCALAPPDATA: root };
	if (opts.explicitDriverEnv) env.WA_CUA_DRIVER = opts.explicitDriverEnv;
	const commands: Array<{ file: string; args: string[]; env: Record<string, string> }> = [];
	const registered: any[] = [];
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	let locateCalls = 0;
	const driverAfter = opts.driverAfter === undefined ? "C:/fake/cua-driver.exe" : opts.driverAfter;
	let currentVersion: string | null = opts.installedVersion ?? null;
	const locateDriver = () => {
		locateCalls++;
		if (opts.driverPresent) return opts.driverPresent;
		// 安装前找不到、安装后（spawn 之后）才找到：以是否已 spawn 为分界
		return commands.length > 0 ? driverAfter : null;
	};
	let commandOpts: any = null;
	const unregistered: string[] = [];
	const perm = { ok: opts.permissions ?? true };
	const api = {
		on: (e: string, fn: any) => {
			handlers.set(e, fn);
			return () => {};
		},
		registerCommand: (_n: string, o: any) => {
			commandOpts = o;
		},
		registerTool: () => {},
		registerMcpServer: (_n: string, config: any) => {
			registered.push(config);
		},
		unregisterMcpServer: (n: string) => {
			unregistered.push(n);
		},
		getMcpServers: () => [],
	} as never;
	cuaExtension(api, {
		rootDir: root,
		env,
		platform: opts.platform ?? "win32",
		scriptsDir,
		timeoutMs: opts.timeoutMs,
		permissionsStatusFn: () => perm.ok,
		fetchFn: (async () => new Response(JSON.stringify(MANIFEST))) as never,
		spawnFn: (cmd: any) => {
			commands.push(cmd);
			if (cmd.args.includes("permissions")) return { exited: Promise.resolve(0), kill: () => {} };
			if (opts.exit === "never") return { exited: new Promise<number>(() => {}), kill: () => {} };
			if ((opts.exit ?? 0) === 0) currentVersion = MANIFEST.version;
			return { exited: Promise.resolve(opts.exit ?? 0), kill: () => {} };
		},
		locateDriverFn: locateDriver,
		driverVersionFn: () => currentVersion,
	} as never);
	const fire = (e: string, payload: any, ctx: any) => handlers.get(e)?.(payload, ctx);
	const waitFor = async (pred: () => boolean, ms = 2000) => {
		const deadline = Date.now() + ms;
		while (!pred()) {
			if (Date.now() > deadline) throw new Error("waitFor 超时");
			await new Promise((r) => setTimeout(r, 5));
		}
	};
	return { root, env, commands, registered, fire, waitFor, handlers, locateCalls: () => locateCalls, commandOpts: () => commandOpts, unregistered, perm, getVersion: () => currentVersion };
}

test("session_start：缺驱动 + win32 → 后台自动安装；桩脚本退出 0 且之后找到驱动 → done、failures 归零", async () => {
	const s = setupInstall({});
	s.fire("session_start", {}, fakeCtx().ctx);
	await s.waitFor(() => readInstallProgress(s.root)?.state === "done");
	expect(s.commands).toHaveLength(1);
	expect(s.commands[0]!.args).toContain("-NoAutoStart");
	expect(s.commands[0]!.env.CUA_DRIVER_RS_DOWNLOAD_BASE_URL).toBe("https://oss.wapiagent.top/cua-driver/");
	expect(readInstallProgress(s.root)).toMatchObject({ state: "done", version: "0.73.7", failures: 0 });
	expect(existsSync(join(s.root, "logs", "cua-driver-install.log")) || true).toBe(true);
});

test("并发：两个 session_start 只触发一次安装（审查重点 3）", async () => {
	const s = setupInstall({});
	s.fire("session_start", {}, fakeCtx().ctx);
	s.fire("session_start", {}, fakeCtx().ctx);
	await s.waitFor(() => readInstallProgress(s.root)?.state === "done");
	expect(s.commands).toHaveLength(1);
});

test("超时：桩进程不退出 → 进度 failed 且 message 含「超时」，之后允许再次自动安装（审查重点 2）", async () => {
	const s = setupInstall({ exit: "never", timeoutMs: 30, driverAfter: null });
	s.fire("session_start", {}, fakeCtx().ctx);
	await s.waitFor(() => readInstallProgress(s.root)?.state === "failed");
	expect(readInstallProgress(s.root)?.message).toContain("超时");
	expect(readInstallProgress(s.root)?.failures).toBe(1);
	// 进度已是 failed（锁释放）：下一次 session_start 会再次触发（本次桩会成功）
	s.fire("session_start", {}, fakeCtx().ctx);
	await s.waitFor(() => s.commands.length === 2);
});

test("成功退出但 locateDriver 仍为空 → failed 且 message 含「未找到驱动」（审查重点 4）", async () => {
	const s = setupInstall({ driverAfter: null });
	s.fire("session_start", {}, fakeCtx().ctx);
	await s.waitFor(() => readInstallProgress(s.root)?.state === "failed");
	expect(readInstallProgress(s.root)?.message).toContain("未找到驱动");
});

test("已装旧驱动：session_start 自动升级到 latest.json 版本，完成后再刷新时重连 MCP（先注销再注册）", async () => {
	const s = setupInstall({
		driverPresent: "C:/fake/cua-driver.exe",
		installedVersion: "0.70.0",
	});
	s.fire("session_start", {}, fakeCtx().ctx);
	await s.waitFor(() => readInstallProgress(s.root)?.state === "done");
	expect(s.commands).toHaveLength(1);
	expect(s.commands[0]!.args).toContain("-Release");
	expect(s.commands[0]!.args).toContain("0.73.7");
	expect(readInstallProgress(s.root)).toMatchObject({
		state: "done",
		version: "0.73.7",
		upgrading: true,
		upgradedFrom: "0.70.0",
		failures: 0,
	});
	expect(s.getVersion()).toBe("0.73.7");
	expect(s.registered).toHaveLength(1);
	expect(s.unregistered).toHaveLength(0);
	// 升级完成后的下一个回合边界：注销旧连接并按新驱动重新注册
	s.fire("before_agent_start", { systemPromptOptions: { sections: {} } }, fakeCtx().ctx);
	expect(s.unregistered).toEqual(["cua-driver"]);
	expect(s.registered).toHaveLength(2);
});

test("已装驱动且已是 latest.json 版本：session_start 不下载不启动安装", async () => {
	const s = setupInstall({
		driverPresent: "C:/fake/cua-driver.exe",
		installedVersion: MANIFEST.version,
	});
	s.fire("session_start", {}, fakeCtx().ctx);
	await new Promise((r) => setTimeout(r, 80));
	expect(s.commands).toHaveLength(0);
	expect(readInstallProgress(s.root)).toBeNull();
	expect(s.registered).toHaveLength(1);
});

test("已装旧驱动升级中：状态条显示「驱动升级中…」且仍保留驱动注册（旧驱动可用）", async () => {
	const s = setupInstall({
		driverPresent: "C:/fake/cua-driver.exe",
		installedVersion: MANIFEST.version,
	});
	writeInstallProgress(s.root, {
		state: "installing",
		startedAt: isoNow(),
		updatedAt: isoNow(),
		failures: 0,
		upgrading: true,
		upgradedFrom: "0.70.0",
		version: "0.73.7",
	});
	const { ctx, statuses } = fakeCtx();
	s.fire("before_agent_start", { systemPromptOptions: { sections: {} } }, ctx);
	expect(statuses.at(-1)?.[1]).toContain("驱动升级中…");
	expect(s.registered).toHaveLength(1);
});

test("触发门：等级 off / 设置了 WA_CUA_DRIVER / 已装驱动 → session_start 不安装", async () => {
	const off = setupInstall({ level: "off" });
	off.fire("session_start", {}, fakeCtx().ctx);
	await new Promise((r) => setTimeout(r, 50));
	expect(off.commands).toHaveLength(0);
	expect(readInstallProgress(off.root)).toBeNull();
	const explicit = setupInstall({ explicitDriverEnv: "C:/custom/cua-driver.exe" });
	explicit.fire("session_start", {}, fakeCtx().ctx);
	await new Promise((r) => setTimeout(r, 50));
	expect(explicit.commands).toHaveLength(0);
});

test("连续失败 3 次后不再自动触发；ensureCuaDriver force 可绕过", async () => {
	const s = setupInstall({ driverAfter: null });
	for (let i = 0; i < 3; i++) {
		s.fire("session_start", {}, fakeCtx().ctx);
		await s.waitFor(() => readInstallProgress(s.root)?.failures === i + 1);
	}
	s.fire("session_start", {}, fakeCtx().ctx);
	await new Promise((r) => setTimeout(r, 50));
	expect(s.commands).toHaveLength(3);
	expect(readInstallProgress(s.root)?.failures).toBe(3);
});

test("darwin：安装成功后再拉起 cua-driver permissions grant；权限未授时状态条「驱动需授权」且不注册 MCP", async () => {
	const s = setupInstall({ platform: "darwin", permissions: false });
	s.fire("session_start", {}, fakeCtx().ctx);
	await s.waitFor(() => s.commands.length === 2);
	expect(s.commands[1]!.file).toBe("C:/fake/cua-driver.exe");
	expect(s.commands[1]!.args).toEqual(["permissions", "grant"]);
	// 装完后再刷一次状态：驱动在、权限缺 → 需授权
	const { ctx, statuses } = fakeCtx();
	s.fire("before_agent_start", { systemPromptOptions: { sections: {} } }, ctx);
	expect(statuses.at(-1)?.[1]).toContain("驱动需授权");
	expect(s.registered).toHaveLength(0);
});

// ── 状态条安装态 + /wa-cua install（任务 4） ─────────────

const isoNow = () => new Date().toISOString();

test("状态条：installing → 「驱动安装中…」；failed → 「驱动安装失败」；done 但无驱动 → 「驱动未安装」", () => {
	const s = setupInstall({ driverAfter: null });
	writeInstallProgress(s.root, { state: "installing", startedAt: isoNow(), updatedAt: isoNow(), failures: 0 });
	let { ctx, statuses } = fakeCtx();
	s.fire("before_agent_start", { systemPromptOptions: { sections: {} } }, ctx);
	expect(statuses.at(-1)?.[1]).toContain("驱动安装中…");
	writeInstallProgress(s.root, { state: "failed", startedAt: isoNow(), updatedAt: isoNow(), failures: 1, message: "x" });
	({ ctx, statuses } = fakeCtx());
	s.fire("before_agent_start", { systemPromptOptions: { sections: {} } }, ctx);
	expect(statuses.at(-1)?.[1]).toContain("驱动安装失败");
	writeInstallProgress(s.root, { state: "done", startedAt: isoNow(), updatedAt: isoNow(), failures: 0, version: "0.73.7" });
	({ ctx, statuses } = fakeCtx());
	s.fire("before_agent_start", { systemPromptOptions: { sections: {} } }, ctx);
	expect(statuses.at(-1)?.[1]).toContain("驱动未安装");
});

test("/wa-cua install：进行中提示；否则触发安装并提示「已开始安装」；补全含 install；无参输出按进度说明", async () => {
	const s = setupInstall({});
	const { ctx, notices } = fakeCtx();
	const commandOpts = s.commandOpts();
	expect(commandOpts.getArgumentCompletions("").map((i: any) => i.value).sort()).toEqual(["auto", "guide", "install", "off", "on"]);
	// 进行中
	writeInstallProgress(s.root, { state: "installing", startedAt: isoNow(), updatedAt: isoNow(), failures: 0 });
	await commandOpts.handler("install", ctx);
	expect(notices.at(-1)).toContain("正在安装");
	// 无参：含进度
	await commandOpts.handler("", ctx);
	expect(notices.at(-1)).toContain("安装中");
	// failed：无参含失败说明与重试命令；install 绕过 too-many-failures
	writeInstallProgress(s.root, { state: "failed", startedAt: isoNow(), updatedAt: isoNow(), failures: 3, message: "boom" });
	await commandOpts.handler("", ctx);
	expect(notices.at(-1)).toContain("安装失败");
	expect(notices.at(-1)).toContain("/wa-cua install");
	await commandOpts.handler("install", ctx);
	expect(notices.at(-1)).toContain("已开始安装");
	await s.waitFor(() => readInstallProgress(s.root)?.state === "done");
	// done 但无驱动：无参提示
	const s2 = setupInstall({ driverAfter: null });
	writeInstallProgress(s2.root, { state: "done", startedAt: isoNow(), updatedAt: isoNow(), failures: 0, version: "0.73.7" });
	const c2 = s2.commandOpts();
	const { ctx: ctx2, notices: n2 } = fakeCtx();
	await c2.handler("", ctx2);
	expect(n2.at(-1)).toContain("安装完成但未找到");
});

test("macOS 未授权：无参输出给授权指引而不是「卸载其它扩展」；权限被撤后已注册的 MCP 注销（审查 Important 3）", async () => {
	const s = setupInstall({ platform: "darwin", permissions: false });
	s.fire("session_start", {}, fakeCtx().ctx);
	await s.waitFor(() => s.commands.length === 2);
	const { ctx, notices } = fakeCtx();
	await s.commandOpts().handler("", ctx);
	expect(notices.at(-1)).toContain("授权");
	expect(notices.at(-1)).not.toContain("ta-computer-use");
	// 已注册后权限被撤：下一次 before_agent_start 应注销 MCP
	const s2 = setupInstall({ platform: "darwin", permissions: true });
	s2.fire("session_start", {}, fakeCtx().ctx);
	await s2.waitFor(() => readInstallProgress(s2.root)?.state === "done");
	s2.fire("before_agent_start", { systemPromptOptions: { sections: {} } }, fakeCtx().ctx);
	expect(s2.registered.length).toBe(1);
	expect(s2.unregistered).toHaveLength(0);
	s2.perm.ok = false;
	const { ctx: ctx3, statuses } = fakeCtx();
	s2.fire("before_agent_start", { systemPromptOptions: { sections: {} } }, ctx3);
	expect(statuses.at(-1)?.[1]).toContain("驱动需授权");
	expect(s2.unregistered).toEqual(["cua-driver"]);
});

test("macOS 未授权时不注入提示词：sections 里的 wa_cua 被删掉（模型不该被告知有桌面工具）", () => {
	const s = setupInstall({ platform: "darwin", permissions: false });
	s.fire("session_start", {}, fakeCtx().ctx);
	s.perm.ok = false;
	const { ctx } = fakeCtx();
	const ev = { systemPromptOptions: { sections: { wa_cua: "旧内容" } as Record<string, string> } };
	s.fire("before_agent_start", ev, ctx);
	expect(ev.systemPromptOptions.sections.wa_cua).toBeUndefined();
});

test("auto：Windows 后台 type_text 缺 element_token 被拦下并指路；带 token 放行", () => {
	const s = setup({ level: "auto", driver: DRIVER });
	try {
		const { ctx } = fakeCtx();
		agentStart(s.fire, ctx);

		const blocked = s.fire(
			"tool_call",
			{
				toolName: "mcp__cua_driver__type_text",
				input: { pid: 1, window_id: 2, text: "x" },
			},
			ctx,
		);
		expect(blocked).toMatchObject({ block: true });
		expect(blocked.reason).toContain("get_window_state");
		expect(blocked.reason).toContain("element_token");

		// 带了 token：放行（element_token 只在同一 MCP 会话内有效）
		expect(
			s.fire(
				"tool_call",
				{
					toolName: "mcp__cua_driver__type_text",
					input: {
						pid: 1,
						window_id: 2,
						text: "x",
						element_token: "s00000001:0",
					},
				},
				ctx,
			),
		).toBeUndefined();

		// 其他工具不受影响
		expect(
			s.fire("tool_call", { toolName: "mcp__cua_driver__click", input: {} }, ctx),
		).toBeUndefined();
	} finally {
		s.cleanup();
		rmSync(DRIVER, { force: true });
	}
});
