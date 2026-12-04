// wa-pi-bridge-usage.test.ts —— wa-pi-bridge 扩展 delegate 工具的 usageRecords → pi.appendUsage 透传测试
//
// 复用 bridge-extension.test.ts 的成熟套路（源扩展 + 依赖复制到临时文件动态 import，
// mock fetch 回 NDJSON 帧流——不占端口的假桥）：kernel final 帧带 usageRecords（每子代理
// 一条）→ pi 侧薄壳逐条 pi.appendUsage()，且不再透出聚合 usage（防 pi 官方 stats 双计）。

import { test, expect, afterAll, mock } from "bun:test";
import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { generateBridgeExtension } from "../src/bridge-extension";

// 临时文件清单，测试结束统一清理
const tmpFiles: string[] = [];
afterAll(() => {
	for (const f of tmpFiles) rmSync(f, { force: true });
});

/** 加载 delegate 工具（复制依赖 + 源扩展到临时文件，再动态 import；假 pi 捕获 registerTool）。 */
async function loadDelegateTool(
	fakePi: { __tools: any[] } & Record<string, unknown>,
): Promise<any> {
	const file = join(
		import.meta.dir,
		`.tmp-bridge-usage-${Math.random().toString(36).slice(2)}.ts`,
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
	writeFileSync(file, generateBridgeExtension(), "utf8");
	tmpFiles.push(file);
	const mod = await import(pathToFileURL(file).href);
	mod.default({
		registerTool: (def: any) => fakePi.__tools.push(def),
		registerCommand: () => {},
		on: () => {},
		getAllTools: () => [],
		getToolDefinition: () => undefined,
		...fakePi,
	});
	return fakePi.__tools.find((t: any) => t.name === "delegate");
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

/** mock fetch 返回一帧 final（ok + result.usageRecords）。返回恢复函数。 */
function mockFinalFetch(result: Record<string, unknown>): () => void {
	const orig = globalThis.fetch;
	globalThis.fetch = (async () => ({
		ok: true,
		status: 200,
		headers: new Headers({ "content-type": "application/x-ndjson" }),
		body: ndjsonStream([
			JSON.stringify({
				type: "started",
				protocol: 1,
				tool: "delegate",
				toolCallId: "t1",
			}),
			JSON.stringify({
				type: "final",
				tool: "delegate",
				toolCallId: "t1",
				ok: true,
				result,
			}),
		]),
		json: async () => ({}),
	})) as any;
	return () => {
		globalThis.fetch = orig;
	};
}

test("delegate execute：final 帧 usageRecords 逐条 pi.appendUsage()，不再透出 usage", async () => {
	const records = [
		{
			kind: "subagent",
			provider: "deepseek",
			model: "deepseek-chat",
			note: "Explore",
			usage: {
				input: 10,
				output: 250,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 260,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
			},
		},
		{
			kind: "subagent",
			provider: "kimi",
			model: "kimi-k3",
			note: "Coder",
			usage: {
				input: 5,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 105,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.002 },
			},
		},
	];
	const fakePi = {
		__tools: [] as any[],
		appendUsage: mock((_record: unknown) => {}),
	};
	// 注入 bridge env（缺失环境变量会直接降级为 missing_env 错误结果）
	process.env.WA_PI_BRIDGE_URL = "http://test";
	process.env.WA_PI_BRIDGE_TOKEN = "t";
	process.env.WA_PI_SESSION_ID = "s";
	const restore = mockFinalFetch({
		content: [{ type: "text", text: "ok" }],
		usageRecords: records,
	});

	try {
		const delegateTool = await loadDelegateTool(fakePi);
		const res = await delegateTool.execute(
			"t1",
			{ tasks: [{ agent: "general-purpose", task: "hi" }] },
			new AbortController().signal,
		);
		// 每子代理一条，逐条写入 pi 官方 stats（appendUsage）
		expect(fakePi.appendUsage).toHaveBeenCalledTimes(2);
		expect(fakePi.appendUsage.mock.calls[0][0]).toEqual(records[0]);
		expect(fakePi.appendUsage.mock.calls[1][0]).toEqual(records[1]);
		// 不再返回聚合 usage（否则 pi 双计）
		expect((res as any).usage).toBeUndefined();
		expect(res.content).toEqual([{ type: "text", text: "ok" }]);
	} finally {
		restore();
	}
});
