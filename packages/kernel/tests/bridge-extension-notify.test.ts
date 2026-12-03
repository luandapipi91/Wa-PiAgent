// bridge-extension-notify.test.ts —— wa-pi-bridge 扩展的后台任务回写注入测试。
//
// 复用 bridge-extension.test.ts 的套路（源扩展 + 依赖复制到临时文件动态 import），
// 额外收集 pi.on 注册的钩子与 pi.sendMessage / registerCommand 调用：
// - turn_end：取暂存回写 → sendMessage(display:false, deliverAs:"steer")；无结果不发
// - before_agent_start：日期提示 + 回写两条都在时 content 用 \n\n 合并成一条
// - __!wa_pi_bg_notify 命令：sendMessage 带 triggerTurn:true；空结果什么都不做
// - /bridge/background-results 请求形状：token+sessionId 在 body
import { test, expect, afterAll, beforeEach, afterEach } from "bun:test";
import {
	writeFileSync,
	copyFileSync,
	rmSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { generateBridgeExtension } from "../src/bridge-extension";

const tmpFiles: string[] = [];
afterAll(() => {
	for (const f of tmpFiles) rmSync(f, { force: true });
});

/** 收集到的 pi 调用 */
interface Captured {
	handlers: Map<string, Array<(...args: any[]) => any>>;
	commands: Map<string, { description: string; handler: (args: any, ctx: any) => Promise<void> }>;
	sent: Array<{ message: any; options: any }>;
}

/** 加载扩展（复制全部依赖 + 动态 import），返回收集器 */
async function loadExtension(): Promise<Captured> {
	const file = join(
		import.meta.dir,
		`.tmp-bridge-ext-notify-${Math.random().toString(36).slice(2)}.ts`,
	);
	// tool-schemas 来自 shared 包，其余依赖在 kernel/src（同 bridge-extension.test.ts 套路）
	const schemasFile = join(import.meta.dir, "tool-schemas.ts");
	copyFileSync(
		join(import.meta.dir, "..", "..", "shared", "src", "tool-schemas.ts"),
		schemasFile,
	);
	if (!tmpFiles.includes(schemasFile)) tmpFiles.push(schemasFile);
	for (const dep of ["file-snapshot", "date-context", "background-notify"]) {
		const depFile = join(import.meta.dir, `${dep}.ts`);
		copyFileSync(join(import.meta.dir, "..", "src", `${dep}.ts`), depFile);
		if (!tmpFiles.includes(depFile)) tmpFiles.push(depFile);
	}
	writeFileSync(file, generateBridgeExtension(), "utf8");
	tmpFiles.push(file);
	const mod = await import(pathToFileURL(file).href);
	const captured: Captured = {
		handlers: new Map(),
		commands: new Map(),
		sent: [],
	};
	mod.default({
		registerTool: () => {},
		registerCommand: (name: string, def: any) => captured.commands.set(name, def),
		on: (event: string, handler: any) => {
			const list = captured.handlers.get(event) ?? [];
			list.push(handler);
			captured.handlers.set(event, list);
		},
		sendMessage: (message: any, options: any) => {
			captured.sent.push({ message, options });
		},
		getAllTools: () => [],
		getToolDefinition: () => undefined,
	});
	return captured;
}

/** mock fetch 返回 /bridge/background-results 的 JSON 响应；记录请求 */
function mockResultsFetch(results: string[]) {
	const orig = globalThis.fetch;
	const requests: Array<{ url: string; body: any }> = [];
	globalThis.fetch = (async (url: any, init: any) => {
		requests.push({ url: String(url), body: JSON.parse(String(init.body)) });
		return {
			ok: true,
			status: 200,
			headers: new Headers({ "content-type": "application/json" }),
			json: async () => ({ results }),
			text: async () => "",
			body: null,
		};
	}) as any;
	return {
		requests,
		restore: () => {
			globalThis.fetch = orig;
		},
	};
}

/** 注入 bridge env */
function injectBridgeEnv() {
	process.env.WA_PI_BRIDGE_URL = "http://kernel-test:1234";
	process.env.WA_PI_BRIDGE_TOKEN = "tok";
	process.env.WA_PI_SESSION_ID = "sess-1";
}

function clearBridgeEnv() {
	delete process.env.WA_PI_BRIDGE_URL;
	delete process.env.WA_PI_BRIDGE_TOKEN;
	delete process.env.WA_PI_SESSION_ID;
}

let captured: Captured;
afterEach(() => {
	clearBridgeEnv();
});

test("turn_end：有暂存回写 → sendMessage 定制消息（display:false、deliverAs steer）", async () => {
	injectBridgeEnv();
	captured = await loadExtension();
	const { requests, restore } = mockResultsFetch(["[后台任务结束] bg-1\n全文"]);
	try {
		const handlers = captured.handlers.get("turn_end");
		expect(handlers?.length).toBeGreaterThan(0);
		await handlers![0]({});

		expect(captured.sent).toHaveLength(1);
		const { message, options } = captured.sent[0];
		expect(message.customType).toBe("wa-pi-background-result");
		expect(message.display).toBe(false);
		expect(message.content).toContain("bg-1");
		expect(options).toEqual({ deliverAs: "steer" });
		// 请求形状：token+sessionId 在 body（照 callBridge 的鉴权写法）
		expect(requests[0].url).toBe("http://kernel-test:1234/bridge/background-results");
		expect(requests[0].body).toEqual({ token: "tok", sessionId: "sess-1" });
	} finally {
		restore();
	}
});

test("turn_end：无暂存回写 → 不 sendMessage", async () => {
	injectBridgeEnv();
	captured = await loadExtension();
	const { restore } = mockResultsFetch([]);
	try {
		const handlers = captured.handlers.get("turn_end");
		await handlers![0]({});
		expect(captured.sent).toHaveLength(0);
	} finally {
		restore();
	}
});

test("before_agent_start：日期提示 + 回写两条都注入时 content 用 \\n\\n 合并成一条", async () => {
	injectBridgeEnv();
	captured = await loadExtension();
	const { restore } = mockResultsFetch(["回写文本A"]);
	try {
		const handlers = captured.handlers.get("before_agent_start");
		expect(handlers?.length).toBe(1); // 日期提示与回写合并在同一个处理器
		// 日期提示按 shouldInjectDateContext：首次必注入
		const result = await handlers![0]({});
		expect(result?.message?.display).toBe(false);
		expect(result?.message?.content).toContain("当前日期");
		expect(result?.message?.content).toContain("回写文本A");
		// 两条内容用空行拼接
		expect(result.message.content).toMatch(/当前日期[^\n]*\n\n回写文本A/);
	} finally {
		restore();
	}
});

test("before_agent_start：只有回写（日期已注入过）→ 只注入回写", async () => {
	injectBridgeEnv();
	captured = await loadExtension();
	const { restore } = mockResultsFetch(["回写文本B"]);
	try {
		const handlers = captured.handlers.get("before_agent_start");
		// 第一轮注入日期（去重起点），第二轮日期去重生效只剩回写
		await handlers![0]({});
		const second = await handlers![0]({});
		expect(second?.message?.content).toBe("回写文本B");
		expect(second?.message?.content).not.toContain("当前日期");
	} finally {
		restore();
	}
});

test("__!wa_pi_bg_notify 命令已注册，触发 → sendMessage 带 triggerTurn:true", async () => {
	injectBridgeEnv();
	captured = await loadExtension();
	const { restore } = mockResultsFetch(["[后台任务结束] bg-9\n全文"]);
	try {
		const cmd = captured.commands.get("__!wa_pi_bg_notify");
		expect(cmd).toBeDefined();
		expect(cmd!.description.length).toBeGreaterThan(0);
		await cmd!.handler("", {} as any);
		expect(captured.sent).toHaveLength(1);
		expect(captured.sent[0].options).toEqual({ deliverAs: "steer", triggerTurn: true });
		expect(captured.sent[0].message.display).toBe(false);
	} finally {
		restore();
	}
});

test("__!wa_pi_bg_notify：空结果 → 什么都不做", async () => {
	injectBridgeEnv();
	captured = await loadExtension();
	const { restore } = mockResultsFetch([]);
	try {
		const cmd = captured.commands.get("__!wa_pi_bg_notify");
		await cmd!.handler("", {} as any);
		expect(captured.sent).toHaveLength(0);
	} finally {
		restore();
	}
});
