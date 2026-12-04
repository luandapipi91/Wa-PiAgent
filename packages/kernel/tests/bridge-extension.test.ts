// bridge-extension.test.ts —— wa-pi-bridge.extension callBridge 流式 NDJSON 读取测试
//
// 该文件测源扩展的 callBridge（经 delegate 工具 execute 间接调用）：
// - mock globalThis.fetch 返回 NDJSON ReadableStream
// - 注入 bridge 环境变量
// - 复用 bridge.test.ts 的成熟套路：把源扩展写到临时 .ts 文件 + 复制 tool-schemas
//   到同目录（源扩展的 `import "./tool-schemas.ts"` 才能解析），再动态 import 临时文件。
//
// 复制 generateBridgeExtension 源码而不是直接 import 源文件的原因：源文件在
// packages/kernel/src 下，同目录没有 tool-schemas.ts（该文件运行期才复制到 GENERATED_DIR）。

import { test, expect, afterAll, describe } from "bun:test";
import {
	writeFileSync,
	copyFileSync,
	rmSync,
	mkdirSync,
	mkdtempSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { generateBridgeExtension } from "../src/bridge-extension";

// 临时文件清单，测试结束统一清理
const tmpFiles: string[] = [];
afterAll(() => {
	for (const f of tmpFiles) rmSync(f, { force: true });
});

/** 加载扩展（复制 schema + 源码到临时文件，再动态 import），返回注册的工具数组。 */
async function loadTools(transform?: (src: string) => string): Promise<any[]> {
	const file = join(
		import.meta.dir,
		`.tmp-bridge-ext-${Math.random().toString(36).slice(2)}.ts`,
	);
	const schemasFile = join(import.meta.dir, "tool-schemas.ts");
	const schemasSrc = join(
		import.meta.dir,
		"..",
		"..",
		"shared",
		"src",
		"tool-schemas.ts",
	);
	copyFileSync(schemasSrc, schemasFile);
	tmpFiles.push(schemasFile);
	const snapshotFile = join(import.meta.dir, "file-snapshot.ts");
	const snapshotSrc = join(import.meta.dir, "..", "src", "file-snapshot.ts");
	copyFileSync(snapshotSrc, snapshotFile);
	tmpFiles.push(snapshotFile);
	const dateContextFile = join(import.meta.dir, "date-context.ts");
	const dateContextSrc = join(import.meta.dir, "..", "src", "date-context.ts");
	copyFileSync(dateContextSrc, dateContextFile);
	tmpFiles.push(dateContextFile);
	const bgNotifyFile = join(import.meta.dir, "background-notify.ts");
	const bgNotifySrc = join(import.meta.dir, "..", "src", "background-notify.ts");
	copyFileSync(bgNotifySrc, bgNotifyFile);
	tmpFiles.push(bgNotifyFile);
	let src = generateBridgeExtension();
	if (transform) src = transform(src);
	writeFileSync(file, src, "utf8");
	tmpFiles.push(file);
	const mod = await import(pathToFileURL(file).href);
	const tools: any[] = [];
	mod.default({
		registerTool: (def: any) => tools.push(def),
		registerCommand: () => {},
		on: () => {},
		getAllTools: () => [],
		getToolDefinition: () => undefined,
	});
	return tools;
}


/** 构造一个 NDJSON ReadableStream。 */
function ndjsonStream(lines: string[]): ReadableStream<Uint8Array> {
	const enc = new TextEncoder();
	const payload = enc.encode(lines.join("\n") + "\n");
	return new ReadableStream({
		start(c) {
			c.enqueue(payload);
			c.close();
		},
	});
}

/** 注入 bridge env。 */
function injectBridgeEnv() {
	process.env.WA_PI_BRIDGE_URL = "http://test";
	process.env.WA_PI_BRIDGE_TOKEN = "t";
	process.env.WA_PI_SESSION_ID = "s";
}

/** mock fetch 返回给定 NDJSON 行流。返回恢复函数。 */
function mockNdjsonFetch(lines: string[]): () => void {
	const orig = globalThis.fetch;
	globalThis.fetch = (async () => ({
		ok: true,
		status: 200,
		// 流式协议标识：content-type 含 x-ndjson
		headers: new Headers({ "content-type": "application/x-ndjson" }),
		body: ndjsonStream(lines),
		json: async () => ({}),
	})) as any;
	return () => {
		globalThis.fetch = orig;
	};
}

test("delegate execute 读取 NDJSON 流并组装最终结果", async () => {
	const restore = mockNdjsonFetch([
		JSON.stringify({
			type: "started",
			protocol: 1,
			tool: "delegate",
			toolCallId: "tc1",
		}),
		JSON.stringify({
			type: "progress",
			tool: "delegate",
			toolCallId: "tc1",
			progress: {
				agent: "a",
				status: "running",
				output: "x",
				tools: [],
				elapsedMs: 1,
			},
		}),
		JSON.stringify({
			type: "final",
			tool: "delegate",
			toolCallId: "tc1",
			ok: true,
			result: { content: [{ type: "text", text: "子代理结果" }] },
		}),
	]);
	injectBridgeEnv();

	try {
		const tools = await loadTools();
		const delegateTool = tools.find((t) => t.name === "delegate");
		const res = await delegateTool.execute(
			"tc1",
			{ tasks: [{ agent: "general-purpose", task: "hi" }] },
			new AbortController().signal,
		);
		expect(res.content[0].text).toBe("子代理结果");
	} finally {
		restore();
	}
});

test("流中断（无 final）退化为错误结果", async () => {
	const restore = mockNdjsonFetch([
		JSON.stringify({
			type: "started",
			protocol: 1,
			tool: "delegate",
			toolCallId: "tc2",
		}),
	]);
	injectBridgeEnv();

	try {
		const tools = await loadTools();
		const delegateTool = tools.find((t) => t.name === "delegate");
		const res = await delegateTool.execute(
			"tc2",
			{ tasks: [{ agent: "general-purpose", task: "hi" }] },
			new AbortController().signal,
		);
		expect(res.details?.error).toBe("stream_interrupted");
		expect(res.content[0].text).toContain("连接中断");
	} finally {
		restore();
	}
}, 10_000);

test("fetch init 携带 timeout:false（禁用 Bun 原生 300s 硬超时）", async () => {
	let capturedInit: any = null;
	const orig = globalThis.fetch;
	globalThis.fetch = (async (_url: any, init: any) => {
		capturedInit = init;
		return {
			ok: true,
			status: 200,
			headers: new Headers({ "content-type": "application/x-ndjson" }),
			body: ndjsonStream([
				JSON.stringify({
					type: "final",
					tool: "delegate",
					toolCallId: "tc3",
					ok: true,
					result: { content: [{ type: "text", text: "ok" }] },
				}),
			]),
			json: async () => ({}),
		};
	}) as any;
	injectBridgeEnv();

	try {
		const tools = await loadTools();
		const delegateTool = tools.find((t) => t.name === "delegate");
		await delegateTool.execute(
			"tc3",
			{ tasks: [{ agent: "general-purpose", task: "hi" }] },
			new AbortController().signal,
		);
		// Bun 专属选项：false = 关闭原生 300s 硬超时（否则 delegate 超 5 分钟必死）
		expect(capturedInit?.timeout).toBe(false);
	} finally {
		globalThis.fetch = orig;
	}
});

// 空闲超时语义验证：把 DELEGATE_TIMEOUT_MS 缩到 300ms 再测，避免真实等待 10 分钟
const shrinkTimeout = (src: string) =>
	src.replace(
		"const DELEGATE_TIMEOUT_MS = 600_000;",
		"const DELEGATE_TIMEOUT_MS = 300;",
	);

test("持续有帧超过空闲阈值仍成功（收到帧即刷新空闲超时）", async () => {
	// 每 100ms 推一帧，500ms 后才给 final：总时长 > 300ms 阈值，但从不空闲超阈值
	const enc = new TextEncoder();
	const orig = globalThis.fetch;
	globalThis.fetch = (async () => ({
		ok: true,
		status: 200,
		headers: new Headers({ "content-type": "application/x-ndjson" }),
		body: new ReadableStream<Uint8Array>({
			start(c) {
				const started = JSON.stringify({
					type: "started",
					protocol: 1,
					tool: "delegate",
					toolCallId: "tc4",
				});
				const progress = JSON.stringify({
					type: "progress",
					tool: "delegate",
					toolCallId: "tc4",
					progress: {
						agent: "a",
						status: "running",
						output: "x",
						tools: [],
						elapsedMs: 1,
					},
				});
				const final = JSON.stringify({
					type: "final",
					tool: "delegate",
					toolCallId: "tc4",
					ok: true,
					result: { content: [{ type: "text", text: "长跑完成" }] },
				});
				c.enqueue(enc.encode(started + "\n"));
				let n = 0;
				const iv = setInterval(() => {
					n++;
					if (n < 5) c.enqueue(enc.encode(progress + "\n"));
					else {
						clearInterval(iv);
						c.enqueue(enc.encode(final + "\n"));
						c.close();
					}
				}, 100);
			},
		}),
		json: async () => ({}),
	})) as any;
	injectBridgeEnv();

	try {
		const tools = await loadTools(shrinkTimeout);
		const delegateTool = tools.find((t) => t.name === "delegate");
		const res = await delegateTool.execute(
			"tc4",
			{ tasks: [{ agent: "general-purpose", task: "hi" }] },
			new AbortController().signal,
		);
		expect(res.content[0].text).toBe("长跑完成");
	} finally {
		globalThis.fetch = orig;
	}
});

test("无任何帧超过空闲阈值 → 报空闲超时", async () => {
	// started 帧之后永久停滞；abort 时让挂起的 read() 以 abort reason 拒绝（模拟真实 fetch）
	const enc = new TextEncoder();
	const orig = globalThis.fetch;
	globalThis.fetch = (async (_url: any, init: any) => ({
		ok: true,
		status: 200,
		headers: new Headers({ "content-type": "application/x-ndjson" }),
		body: new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(
					enc.encode(
						JSON.stringify({
							type: "started",
							protocol: 1,
							tool: "delegate",
							toolCallId: "tc5",
						}) + "\n",
					),
				);
			},
			pull() {
				return new Promise((_resolve, reject) => {
					init.signal.addEventListener("abort", () => reject(init.signal.reason), {
						once: true,
					});
				});
			},
		}),
		json: async () => ({}),
	})) as any;
	injectBridgeEnv();

	try {
		const tools = await loadTools(shrinkTimeout);
		const delegateTool = tools.find((t) => t.name === "delegate");
		const res = await delegateTool.execute(
			"tc5",
			{ tasks: [{ agent: "general-purpose", task: "hi" }] },
			new AbortController().signal,
		);
		expect(res.content[0].text).toContain("空闲超时");
	} finally {
		globalThis.fetch = orig;
	}
});

test("工具忘传 timeoutMs 时默认 60s 空闲兜底（timeout:false 后不再永久挂起）", async () => {
	// 模拟未来新增工具忘传第 5 实参：变换源码去掉 memory_add 的显式 timeoutMs，
	// 并把 DEFAULT_TIMEOUT_MS 缩到 300ms 避免真实等待 60s
	const dropExplicitTimeout = (src: string) =>
		src
			.replace(
				"const DEFAULT_TIMEOUT_MS = 60_000;",
				"const DEFAULT_TIMEOUT_MS = 300;",
			)
			.replace(
				'callBridge("memory_add", toolCallId, params, signal, DEFAULT_TIMEOUT_MS)',
				'callBridge("memory_add", toolCallId, params, signal)',
			);
	// fetch 永久挂起，仅响应 abort（模拟 kernel 无响应）
	const orig = globalThis.fetch;
	globalThis.fetch = (async (_url: any, init: any) =>
		new Promise((_resolve, reject) => {
			init.signal.addEventListener("abort", () => reject(init.signal.reason), {
				once: true,
			});
		})) as any;
	injectBridgeEnv();

	try {
		const tools = await loadTools(dropExplicitTimeout);
		const memAdd = tools.find((t) => t.name === "memory_add");
		const res = await memAdd.execute(
			"tc6",
			{ target: "memory", content: "x" },
			new AbortController().signal,
		);
		// 默认兜底生效：无响应时按 DEFAULT_TIMEOUT_MS 判死，而非永久挂起
		expect(res.content[0].text).toContain("空闲超时");
	} finally {
		globalThis.fetch = orig;
	}
});

test("session_start 不再注册 custom() 兜底补丁（内置命令已由 pi 内置扩展/tui-host 接管）", async () => {
	const file = join(
		import.meta.dir,
		`.tmp-bridge-session-${Math.random().toString(36).slice(2)}.ts`,
	);
	const schemasFile = join(import.meta.dir, "tool-schemas.ts");
	const schemasSrc = join(
		import.meta.dir,
		"..",
		"..",
		"shared",
		"src",
		"tool-schemas.ts",
	);
	copyFileSync(schemasSrc, schemasFile);
	tmpFiles.push(schemasFile);
	const snapshotFile = join(import.meta.dir, "file-snapshot.ts");
	const snapshotSrc = join(import.meta.dir, "..", "src", "file-snapshot.ts");
	copyFileSync(snapshotSrc, snapshotFile);
	tmpFiles.push(snapshotFile);
	const dateContextFile = join(import.meta.dir, "date-context.ts");
	const dateContextSrc = join(import.meta.dir, "..", "src", "date-context.ts");
	copyFileSync(dateContextSrc, dateContextFile);
	tmpFiles.push(dateContextFile);
	const bgNotifyFile = join(import.meta.dir, "background-notify.ts");
	const bgNotifySrc = join(import.meta.dir, "..", "src", "background-notify.ts");
	copyFileSync(bgNotifySrc, bgNotifyFile);
	tmpFiles.push(bgNotifyFile);
	const src = generateBridgeExtension();
	writeFileSync(file, src, "utf8");
	tmpFiles.push(file);
	const mod = await import(pathToFileURL(file).href);

	// 捕获事件注册
	const handlers: Record<string, ((...args: any[]) => any)[]> = {};
	mod.default({
		registerTool: () => {},
		registerCommand: () => {},
		on: (event: string, handler: (...args: any[]) => any) => {
			(handlers[event] ??= []).push(handler);
		},
		getAllTools: () => [],
		getToolDefinition: () => undefined,
	});

	// session_start 钩子现状：旧版 pi-mcp-adapter 的 custom() 兜底补丁已整段移除
	// （内置 /mcp 在 RPC 下只发 notify；custom() 面板由 wa-pi-tui-host 接管，
	// 见 tui-host-patch.test.ts）；现在注册的是 Codemode only 档的全局豁免兜底
	// （晚加载的 packages 工具在会话启动时补 model-only），由豁免用例组锁定。

	// 其余事件钩子现状：文件快照采集链路（tool_call/tool_execution_end/agent_end 各 1 个）
	// + 日期上下文注入（before_agent_start 1 个 + tool_call 第 2 个监听，见 date-context.ts）
	expect(handlers["tool_call"]?.length).toBe(2);
	expect(handlers["tool_execution_end"]?.length).toBe(1);
	expect(handlers["agent_end"]?.length).toBe(1);
	expect(handlers["before_agent_start"]?.length).toBe(1);

	// pi 1.2.0：before_agent_start 对 custom run（扩展 triggerTurn 触发）同样触发，
	// 返回的 message 两类 run 都会注入——日期注入与触发方式无关，故意不判 messageType。
	// 处理器为 async：先循环拉取宿主委派结果走 steer 投递（bridge env 指向不可达地址时
	// 快速失败返回 null），再合并日期消息与后台任务回写（env 未注入时 takeBackgroundResults
	// 短路返回 undefined，这里只剩日期消息）；await 后只断言日期注入。
	const dateMsg = await handlers["before_agent_start"]![0]({
		messageType: "custom",
		message: {},
	});
	expect(dateMsg?.message?.customType).toBe("wa-pi-date-context");
	expect(dateMsg?.message?.display).toBe(false);
});

test("ask execute：bridge socket 断开后自动重试并成功", async () => {
	injectBridgeEnv();
	let calls = 0;
	const orig = globalThis.fetch;
	globalThis.fetch = (async () => {
		calls++;
		if (calls === 1) {
			// 模拟偶发断开：Bun fetch 在 socket 被对端关闭时的报错
			throw new Error("The socket connection was closed unexpectedly.");
		}
		return {
			ok: true,
			status: 200,
			headers: new Headers({ "content-type": "application/x-ndjson" }),
			body: ndjsonStream([
				JSON.stringify({
					type: "started",
					protocol: 1,
					tool: "ask_user_question",
					toolCallId: "tc_ask",
				}),
				JSON.stringify({
					type: "final",
					tool: "ask_user_question",
					toolCallId: "tc_ask",
					ok: true,
					result: {
						content: [{ type: "text", text: "用户回答了" }],
						details: {},
					},
				}),
			]),
			json: async () => ({}),
		};
	}) as any;

	try {
		const tools = await loadTools();
		const askTool = tools.find((t) => t.name === "ask_user_question");
		const res = await askTool.execute(
			"tc_ask",
			{
				questions: [
					{
						question: "Q?",
						header: "h",
						options: [
							{ label: "A", description: "a" },
							{ label: "B", description: "b" },
						],
					},
				],
			},
			new AbortController().signal,
		);
		expect(calls).toBe(2);
		expect(res.content[0].text).toBe("用户回答了");
	} finally {
		globalThis.fetch = orig;
	}
}, 10_000);

const askRetryParams = {
	questions: [
		{
			question: "Q?",
			header: "h",
			options: [
				{ label: "A", description: "a" },
				{ label: "B", description: "b" },
			],
		},
	],
};

test("ask execute：断开重试最多 5 次后放弃", async () => {
	injectBridgeEnv();
	let calls = 0;
	const orig = globalThis.fetch;
	globalThis.fetch = (async () => {
		calls++;
		throw new Error("The socket connection was closed unexpectedly.");
	}) as any;

	try {
		const tools = await loadTools();
		const askTool = tools.find((t) => t.name === "ask_user_question");
		const res = await askTool.execute(
			"tc_ask",
			askRetryParams,
			new AbortController().signal,
		);
		expect(calls).toBe(6); // 首次 + 5 次重试
		expect(res.details?.error).toContain("socket connection was closed");
	} finally {
		globalThis.fetch = orig;
	}
}, 15_000);

test("ask execute：signal 已 abort 时不重试（ask 已失效）", async () => {
	injectBridgeEnv();
	let calls = 0;
	const orig = globalThis.fetch;
	globalThis.fetch = (async () => {
		calls++;
		throw new Error("The socket connection was closed unexpectedly.");
	}) as any;

	try {
		const tools = await loadTools();
		const askTool = tools.find((t) => t.name === "ask_user_question");
		const ctrl = new AbortController();
		ctrl.abort(); // ask 已失效
		await askTool.execute("tc_ask", askRetryParams, ctrl.signal);
		expect(calls).toBe(1); // 不重试
	} finally {
		globalThis.fetch = orig;
	}
}, 10_000);

// ── 自研 browser_* 工具已移除（改由内置 agent-browser MCP 提供）──
describe("generateBridgeExtension 不再包含 browser_* 工具", () => {
	const src = generateBridgeExtension();

	test("源码不含 browser_* registerTool 与超时常量", () => {
		for (const name of ["browser_navigate", "browser_evaluate", "browser_screenshot", "browser_snapshot", "browser_read", "browser_wait", "browser_close"]) {
			expect(src).not.toContain(`name: "${name}"`);
		}
		expect(src).not.toContain("BROWSER_NAVIGATE_TIMEOUT_MS");
		expect(src).not.toContain("BROWSER_OPERATION_TIMEOUT_MS");
	});

	test("loadTools 不再注册任何 browser_* 工具", async () => {
		const tools = await loadTools();
		expect(tools.filter((t) => t.name.startsWith("browser_"))).toEqual([]);
	});
});

// ── preview_open 工具注册（源码级 + loadTools 实际注册）──
describe("generateBridgeExtension 含 preview_open registerTool", () => {
	const src = generateBridgeExtension();

	test("含 preview_open registerTool（PreviewOpenParamsSchema + DEFAULT_TIMEOUT_MS）", () => {
		expect(src).toContain('name: "preview_open"');
		expect(src).toContain("parameters: PreviewOpenParamsSchema");
		const compact = src.replace(/\s+/g, "");
		expect(compact).toContain(
			`callBridge("preview_open",toolCallId,params,signal,DEFAULT_TIMEOUT_MS`,
		);
	});

	test("从 ./tool-schemas.ts import PREVIEW_OPEN_DESCRIPTION 与 PreviewOpenParamsSchema", () => {
		expect(src).toContain("PREVIEW_OPEN_DESCRIPTION");
		expect(src).toContain("PreviewOpenParamsSchema");
	});

	test("preview_open 经 loadTools 实际注册（label/description/parameters/execute）", async () => {
		const tools = await loadTools();
		const tool = tools.find((t) => t.name === "preview_open");
		expect(tool, "应注册 preview_open").toBeDefined();
		expect(typeof tool.label).toBe("string");
		expect(typeof tool.description).toBe("string");
		// description 用 shared 的 PREVIEW_OPEN_DESCRIPTION（含「内置预览面板」引导，文案限 50 token 内）
		expect(tool.description).toContain("内置预览面板");
		expect(tool.parameters).toBeDefined();
		expect(Object.keys(tool.parameters.properties ?? {})).toEqual(
			expect.arrayContaining(["url", "path"]),
		);
		expect(typeof tool.execute).toBe("function");
	});
});

// ── 用户主动停止 / bridge 空闲超时（修法 B）：abort 后经 kernel 快照文件中转部分结果 ──
//
// 用户点停止 → 本进程内 delegate/fleet 的 fetch 流被 cancel、final 帧永远到不了。
// kernel 侧（修法 A）在 abort 瞬间写占位快照、子任务 settle 后写完整快照到
// WA_PI_DIR/subagent-results/<toolCallId>.json；callBridge catch 分支轮询读取中转。
// bridge 空闲超时（600s 无帧判死，链路假死/双看门狗叠加）同走快照回收通道：
// pi 断连会被 kernel 感知并级联中止子代理、abort 瞬间落盘快照，不回收则
// 部分进度全部丢失（2026-09-21 生产事故：98 分钟任务、347 次工具调用
// 的部分进度躺在快照里无人读取）。文案区分「已停止」与「空闲超时」。
// 其余非 abort 错误（token 错误、http 4xx 等）完全走原逻辑，不碰快照。

// 缩短快照轮询间隔（500ms × 10 次 = 5s → 10ms × 10 次 ≈ 100ms），避免真实等待
const shrinkSnapshotPoll = (src: string) =>
	src.replace(
		"const SNAPSHOT_POLL_INTERVAL_MS = 500;",
		"const SNAPSHOT_POLL_INTERVAL_MS = 10;",
	);

/** 临时 WA_PI_DIR 沙箱：快照读写与真实用户目录隔离（try/finally 中 dispose） */
function makeSnapshotSandbox(): { dir: string; dispose: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "wa-pi-piabort-"));
	const saved = process.env.WA_PI_DIR;
	process.env.WA_PI_DIR = dir;
	return {
		dir,
		dispose: () => {
			if (saved === undefined) delete process.env.WA_PI_DIR;
			else process.env.WA_PI_DIR = saved;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** 预写 kernel 侧中止快照（模拟修法 A 的 delegate/fleet execute 落盘） */
function writeKernelSnapshot(
	dir: string,
	toolCallId: string,
	payload: unknown,
): void {
	mkdirSync(join(dir, "subagent-results"), { recursive: true });
	writeFileSync(
		join(dir, "subagent-results", `${toolCallId}.json`),
		JSON.stringify(payload),
		"utf8",
	);
}

/** 挂起的 NDJSON fetch mock：started 帧后停滞，abort 时以 abort reason 拒绝挂起的
 * read()（模拟 bridge 流被 cancel，与真实 fetch 行为一致） */
function mockHangingFetch(): () => void {
	const orig = globalThis.fetch;
	globalThis.fetch = (async (_url: any, init: any) => ({
		ok: true,
		status: 200,
		headers: new Headers({ "content-type": "application/x-ndjson" }),
		body: new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(
					new TextEncoder().encode(
						JSON.stringify({
							type: "started",
							protocol: 1,
							tool: "delegate",
							toolCallId: "x",
						}) + "\n",
					),
				);
			},
			pull() {
				return new Promise((_resolve, reject) => {
					init.signal.addEventListener(
						"abort",
						() => reject(init.signal.reason),
						{ once: true },
					);
				});
			},
		}),
		json: async () => ({}),
	})) as any;
	return () => {
		globalThis.fetch = orig;
	};
}

test("用户停止：abort 读到 final 快照 → 返回「已停止。」+ 部分进度文本与 interrupted details", async () => {
	const sandbox = makeSnapshotSandbox();
	writeKernelSnapshot(sandbox.dir, "tc_stop1", {
		toolCallId: "tc_stop1",
		tool: "delegate",
		phase: "final",
		text: "子智能体已被中止\n\n部分进度：工具调用 2 个（成功 1 / 失败 0 / 中断 1）。",
		details: { interrupted: true },
		savedAt: new Date().toISOString(),
	});
	const restore = mockHangingFetch();
	injectBridgeEnv();

	try {
		const tools = await loadTools();
		const delegateTool = tools.find((t) => t.name === "delegate");
		const ctrl = new AbortController();
		const exec = delegateTool.execute(
			"tc_stop1",
			{ tasks: [{ agent: "general-purpose", task: "hi" }] },
			ctrl.signal,
		);
		setTimeout(() => ctrl.abort(), 30); // 模拟用户点停止
		const res = await exec;
		expect(res.content[0].text).toContain("已停止。");
		expect(res.content[0].text).toContain("部分进度");
		expect(res.details).toEqual({ interrupted: true });
	} finally {
		restore();
		sandbox.dispose();
	}
});

test("用户停止：只读到 partial 占位 → 返回「已停止。部分进度」+ 任务摘要一行式", async () => {
	const sandbox = makeSnapshotSandbox();
	writeKernelSnapshot(sandbox.dir, "tc_stop2", {
		toolCallId: "tc_stop2",
		tool: "delegate",
		phase: "partial",
		tasks: [
			{ index: 0, agent: "general-purpose" },
			{ index: 1, agent: "Explore" },
		],
		savedAt: new Date().toISOString(),
	});
	const restore = mockHangingFetch();
	injectBridgeEnv();

	try {
		const tools = await loadTools(shrinkSnapshotPoll);
		const delegateTool = tools.find((t) => t.name === "delegate");
		const ctrl = new AbortController();
		const exec = delegateTool.execute(
			"tc_stop2",
			{ tasks: [{ agent: "general-purpose", task: "a" }] },
			ctrl.signal,
		);
		setTimeout(() => ctrl.abort(), 30);
		const res = await exec;
		expect(res.content[0].text).toContain("已停止。部分进度");
		expect(res.content[0].text).toContain("#0 general-purpose");
		expect(res.content[0].text).toContain("#1 Explore");
		expect(res.details).toEqual({ interrupted: true });
	} finally {
		restore();
		sandbox.dispose();
	}
});

test("用户停止：轮询窗口内无快照 → 维持 abort 错误文案", async () => {
	const sandbox = makeSnapshotSandbox(); // 空沙箱：不预写任何快照
	const restore = mockHangingFetch();
	injectBridgeEnv();

	try {
		const tools = await loadTools(shrinkSnapshotPoll);
		const delegateTool = tools.find((t) => t.name === "delegate");
		const ctrl = new AbortController();
		const exec = delegateTool.execute(
			"tc_stop3",
			{ tasks: [{ agent: "general-purpose", task: "hi" }] },
			ctrl.signal,
		);
		setTimeout(() => ctrl.abort(), 30);
		const res = await exec;
		expect(res.content[0].text).toContain("bridge 调用失败");
		expect(res.content[0].text).not.toContain("已停止");
	} finally {
		restore();
		sandbox.dispose();
	}
}, 10_000);

test("空闲超时（非用户停止）：读快照回收部分进度，文案区分「空闲超时」与「已停止」", async () => {
	const sandbox = makeSnapshotSandbox();
	writeKernelSnapshot(sandbox.dir, "tc_idle1", {
		toolCallId: "tc_idle1",
		tool: "delegate",
		phase: "final",
		text: "子智能体执行失败: 子智能体无进展超时 (600000ms)\n\n部分进度：工具调用 347 个（成功 313 / 失败 34 / 中断 0）。",
		details: { interrupted: true },
		savedAt: new Date().toISOString(),
	});
	const restore = mockHangingFetch();
	injectBridgeEnv();

	try {
		// 缩空闲阈值到 300ms：模拟 bridge 空闲超时（600s 无帧判死）
		const tools = await loadTools((src) =>
			shrinkTimeout(shrinkSnapshotPoll(src)),
		);
		const delegateTool = tools.find((t) => t.name === "delegate");
		const res = await delegateTool.execute(
			"tc_idle1",
			{ tasks: [{ agent: "general-purpose", task: "hi" }] },
			new AbortController().signal,
		);
		// kernel liveness 判死先于 pi 空闲超时（快照已落盘）→ 回收部分进度而非丢弃
		expect(res.content[0].text).toContain("bridge 空闲超时，已回收部分进度");
		expect(res.content[0].text).toContain("部分进度：工具调用 347 个");
		expect(res.content[0].text).not.toContain("已停止");
		expect(res.details).toEqual({ interrupted: true });
	} finally {
		restore();
		sandbox.dispose();
	}
}, 10_000);

test("空闲超时：窗口内无快照（kernel 侧子代理仍在跑）→ 维持原错误文案", async () => {
	const sandbox = makeSnapshotSandbox(); // 空沙箱：不预写任何快照
	const restore = mockHangingFetch();
	injectBridgeEnv();

	try {
		const tools = await loadTools((src) =>
			shrinkTimeout(shrinkSnapshotPoll(src)),
		);
		const delegateTool = tools.find((t) => t.name === "delegate");
		const res = await delegateTool.execute(
			"tc_idle2",
			{ tasks: [{ agent: "general-purpose", task: "hi" }] },
			new AbortController().signal,
		);
		expect(res.content[0].text).toContain("bridge 调用失败");
		expect(res.content[0].text).toContain("空闲超时");
	} finally {
		restore();
		sandbox.dispose();
	}
}, 10_000);

// ── agent_end 文件修改上报：每轮必报 + 失效标记（missing/movedTo）──
describe("agent_end 文件修改上报", () => {
	/** 加载扩展并捕获事件钩子（同上方模式）。 */
	async function loadAgentEndHandlers() {
	injectBridgeEnv();
	const copy = (srcRel: string, targetRel: string) => {
		const target = join(import.meta.dir, targetRel);
		copyFileSync(join(import.meta.dir, srcRel), target);
		tmpFiles.push(target);
	};
		copy(join("..", "..", "shared", "src", "tool-schemas.ts"), "tool-schemas.ts");
		copy(join("..", "src", "file-snapshot.ts"), "file-snapshot.ts");
		copy(join("..", "src", "date-context.ts"), "date-context.ts");
	const file = join(
		import.meta.dir,
		`.tmp-bridge-end-${Math.random().toString(36).slice(2)}.ts`,
	);
	writeFileSync(file, generateBridgeExtension(), "utf8");
	tmpFiles.push(file);
	const mod = await import(pathToFileURL(file).href);
	const handlers: Record<string, ((...args: any[]) => any)[]> = {};
	mod.default({
		registerTool: () => {},
		registerCommand: () => {},
		on: (event: string, handler: (...args: any[]) => any) => {
			(handlers[event] ??= []).push(handler);
		},
		getAllTools: () => [],
		getToolDefinition: () => undefined,
	});
	return handlers;
}

	function captureFetch(): { calls: { url: string; body: any }[]; restore: () => void } {
		const calls: { url: string; body: any }[] = [];
		const orig = globalThis.fetch;
		globalThis.fetch = (async (url: any, init: any) => {
			calls.push({ url: String(url), body: JSON.parse(init?.body ?? "{}") });
			return { ok: true, status: 200 };
		}) as any;
		return { calls, restore: () => { globalThis.fetch = orig; } };
	}

	test("无快照的轮次也上报空清单（每轮必报，前端按轮覆盖）", async () => {
		const { restore, calls } = captureFetch();
		try {
			const handlers = await loadAgentEndHandlers();
			await handlers["agent_end"][0]();
			const fc = calls.filter((c) => c.url.includes("/bridge/file-changes"));
			expect(fc.length).toBe(1);
			expect(fc[0].body.files).toEqual([]);
		} finally {
			restore();
		}
	});

	test("失效路径上报 missing 标记（会话外被移动/改名）", async () => {
		const { restore, calls } = captureFetch();
		try {
			const handlers = await loadAgentEndHandlers();
			await handlers["tool_call"][0]({
				toolName: "write",
				toolCallId: "c1",
				input: { path: "/nonexistent-dir-xyz/old.html" },
			});
			await handlers["tool_execution_end"][0]({ toolName: "write", toolCallId: "c1" });
			await handlers["agent_end"][0]();
			const fc = calls.filter((c) => c.url.includes("/bridge/file-changes"));
			expect(fc.length).toBe(1);
			expect(fc[0].body.files[0].path).toBe(
				resolve("/nonexistent-dir-xyz/old.html").replace(/\\/g, "/"),
			);
			expect(fc[0].body.files[0].missing).toBe(true);
		} finally {
			restore();
		}
	});
});

// ── 交互类工具 model-only 豁免（防 codemode 脚本调用挂死）──
// codemode 沙箱会把 direct 且活跃的工具注入脚本 tools 对象；ask_user_question
// 调用后需用户在 UI 作答才返回，而嵌套调用不进 transcript → 前端无卡片可答 →
// 脚本 await 永久 pending。model-only（模型可直调、脚本不可调）是 pi 对交互式
// 工具的官方语义。仅豁免真正等待用户交互的工具，其余工具保持默认 direct。

describe("交互类工具 exposure", () => {
	test("ask_user_question 注册为 exposure: 'model-only'（脚本不可调、模型直调不受影响）", async () => {
		const tools = await loadTools();
		const ask = tools.find((t) => t.name === "ask_user_question");
		expect(ask).toBeDefined();
		expect(ask.exposure).toBe("model-only");
	});

	test("非交互工具不被误伤（保持默认曝光，可被脚本调用）", async () => {
		const tools = await loadTools();
		const directNames = [
			"memory_add",
			"memory_search",
			"delegate",
			"preview_open",
			"im_push_to",
			"list_contacts",
		];
		for (const name of directNames) {
			const tool = tools.find((t) => t.name === name);
			expect(tool).toBeDefined();
			expect(tool.exposure).toBeUndefined();
		}
	});
});

// ─── before_agent_start 宿主委派投递循环：sendMessage 抛错不卡死 agent 启动 ───

/** 加载扩展并返回 before_agent_start handler（pi stub 收集 handler + 记录 sendMessage）。 */
async function loadExtensionHandler(): Promise<{
	beforeAgentStart: (...args: any[]) => Promise<any>;
	sent: any[];
	/** 设置后指定批次 id 的 sendMessage 抛错（先设后调） */
	setNextSendError: (id: string | null) => void;
}> {
	const file = join(
		import.meta.dir,
		`.tmp-bridge-ext-handler-${Math.random().toString(36).slice(2)}.ts`,
	);
	const schemasFile = join(import.meta.dir, "tool-schemas.ts");
	copyFileSync(
		join(import.meta.dir, "..", "..", "shared", "src", "tool-schemas.ts"),
		schemasFile,
	);
	tmpFiles.push(schemasFile);
	const snapshotFile = join(import.meta.dir, "file-snapshot.ts");
	copyFileSync(join(import.meta.dir, "..", "src", "file-snapshot.ts"), snapshotFile);
	tmpFiles.push(snapshotFile);
	const dateContextFile = join(import.meta.dir, "date-context.ts");
	copyFileSync(join(import.meta.dir, "..", "src", "date-context.ts"), dateContextFile);
	tmpFiles.push(dateContextFile);
	writeFileSync(file, generateBridgeExtension(), "utf8");
	tmpFiles.push(file);
	const mod = await import(pathToFileURL(file).href);
	let beforeAgentStart!: (...args: any[]) => Promise<any>;
	const sent: any[] = [];
	/** 指定批次 id 的 sendMessage 抛错（模拟 pi 内部 API 异常） */
	let failOnToolCallId: string | null = null;
	mod.default({
		registerTool: () => {},
		registerCommand: () => {},
		on: (event: string, handler: (...args: any[]) => any) => {
			if (event === "before_agent_start") beforeAgentStart = handler;
		},
		getAllTools: () => [],
		getToolDefinition: () => undefined,
		sendMessage: async (msg: any, _opts: any) => {
			sent.push(msg);
			if (failOnToolCallId !== null && msg.details?.toolCallId === failOnToolCallId) {
				failOnToolCallId = null;
				throw new Error("pi 内部 API 异常");
			}
		},
	});
	return {
		beforeAgentStart,
		sent,
		/** 设置后指定批次 id 的 sendMessage 抛错（先设后调） */
		setNextSendError: (id: string | null) => {
			failOnToolCallId = id;
		},
	};
}

/** 构造一条宿主委派结果消息（形状与 kernel runHostDelegations 返回一致）。 */
function hostMsg(id: string) {
	return {
		customType: "wa-pi-delegation",
		content: `【委派结果】${id}`,
		display: true,
		details: {
			toolCallId: id,
			delegations: [],
			subagents: [],
			interrupted: false,
		},
	};
}

/** mock fetch 只接管 /bridge/host-delegation（按序返回队列里的响应），其余走原 fetch。 */
function mockHostDelegationFetch(queue: Array<{ ok: boolean; message: any }>): {
	calls: string[];
	restore: () => void;
} {
	const orig = globalThis.fetch;
	const calls: string[] = [];
	globalThis.fetch = (async (input: any) => {
		const url = String(input);
		if (url.includes("/bridge/host-delegation")) {
			calls.push(url);
			const next = queue.shift() ?? { ok: true, message: null };
			return { ok: next.ok, status: next.ok ? 200 : 500, json: async () => next };
		}
		return orig(input as any);
	}) as any;
	return { calls, restore: () => (globalThis.fetch = orig) };
}

function injectBridgeEnvForDelegation() {
	process.env.WA_PI_BRIDGE_URL = "http://kernel.test";
	process.env.WA_PI_BRIDGE_TOKEN = "tok";
	process.env.WA_PI_SESSION_ID = "s-del";
}

test("before_agent_start：sendMessage 成功时多批次逐条 steer 投尽（FIFO 队首到队尾）", async () => {
	injectBridgeEnvForDelegation();
	const { beforeAgentStart, sent } = await loadExtensionHandler();
	const { calls, restore } = mockHostDelegationFetch([
		{ ok: true, message: hostMsg("del-a") },
		{ ok: true, message: hostMsg("del-b") },
		{ ok: true, message: null },
	]);
	try {
		await beforeAgentStart({ messageType: "custom", message: {} });
		// 两批都投出，顺序与 FIFO 一致；取空后停止拉取
		expect(sent.map((m) => m.details.toolCallId)).toEqual(["del-a", "del-b"]);
		expect(calls).toHaveLength(3);
	} finally {
		restore();
	}
});

test("before_agent_start：sendMessage 抛错时 handler 不 reject、console.warn 后 break（剩余批次留下轮）", async () => {
	injectBridgeEnvForDelegation();
	const { beforeAgentStart, sent, setNextSendError } = await loadExtensionHandler();
	// 批次 a 投出后批次 b 抛错；队列里还押着批次 c（break 后不得再取走）
	const { calls, restore } = mockHostDelegationFetch([
		{ ok: true, message: hostMsg("del-a") },
		{ ok: true, message: hostMsg("del-b") },
		{ ok: true, message: hostMsg("del-c") },
		{ ok: true, message: null },
	]);
	try {
		setNextSendError("del-b");
		// 不抛错：agent 启动不被 handler 异常中断（错误的那条已取走无法归还，属可接受窗口）。
		// 返回值是日期注入消息（模块实例首次调用必注入），与 break 行为无关，不在此断言。
		const ret = await beforeAgentStart({ messageType: "custom", message: {} });
		expect(ret?.message?.customType).not.toBe("wa-pi-delegation");
		// a 成功、b 失败后 break：c 不再被取走（fetch 只调了 2 次）
		expect(sent.map((m) => m.details.toolCallId)).toEqual(["del-a", "del-b"]);
		expect(calls).toHaveLength(2);
	} finally {
		restore();
	}
});
