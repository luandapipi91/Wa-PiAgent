// cua-extension-wiring.test.ts —— 假 ExtensionAPI 驱动真实扩展，断言注册/注入/拦截/命令。
// 审查重点 1（损坏等级文件不抛错）、2（冲突不注册不抛错）、3（中途切等级即时拦截）在此钉住。
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import cuaExtension, { writeLevel, type WindowControl } from "../src/cua.extension";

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
}) {
	const root = mkdtempSync(join(tmpdir(), "wa-cua-wire-"));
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

test("auto + 驱动可用：注册全工具服务、注入自动段、状态条「自动」", () => {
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
			exposure: "direct",
		});
		expect(ev.systemPromptOptions.sections.wa_cua).toContain("「自动」");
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

test("/wa-cua 命令：三档切换写文件+刷新状态条+通知；非法给用法；参数可补全", async () => {
	const s = setup({ level: "auto", driver: DRIVER });
	try {
		const { ctx, statuses, notices } = fakeCtx();
		const h = s.calls.command;
		expect(
			h.getArgumentCompletions("").map((i: any) => i.value ?? i.label).sort(),
		).toEqual(["auto", "guide", "off"]);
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
		await h.handler("bogus", ctx);
		expect(notices.at(-1)).toContain("用法：/wa-cua [guide|auto|off]");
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
		expect(notices.at(-1)).toContain("未安装（irm https://cua.ai/driver/install.ps1 | iex）");
		expect(notices.at(-1)).toContain("切换：/wa-cua [guide|auto|off]");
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
