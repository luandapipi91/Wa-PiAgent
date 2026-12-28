// pi-burst-tool-calls.test.ts —— 真实 pi 进程验证「单条 assistant 消息工具调用上限」。
//
// 背景（2026-12-28 整页崩溃事故）：模型异常复读 5200 个空参 ask_user_question 并撞上
// 输出 token 上限（stopReason=length）。pi 对截断消息会为每个 toolCall 逐条发
// tool_execution_start/end + toolResult 消息事件，前端承载不住整页崩溃。
//
// 本测试用本地假 OpenAI SSE 服务器 + 真 pi --mode rpc（与 pi-tool-contract.test.ts 同套路），
// 验证 wa-pi-bridge 扩展的 message_end 钩子确实在 pi 运行时生效：
// - finish_reason=length + 300 个 tool calls → 全部不执行（0 个 tool_execution_start），
//   消息被替换为文本提示（含数量），RPC 事件流不再有 300 条回执风暴；
// - finish_reason=tool_calls + 300 个 tool calls → 只保留前 256 个执行（256 对事件），
//   其余 44 个被拒绝并在消息文本里说明。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderStore } from "../src/provider-store";
import { ensureProviderExtensionRegistered } from "../src/provider-extension";
import { ensureBridgeExtension } from "../src/bridge-extension";
import {
	RpcClient,
	buildPiArgs,
	resolvePiCliPath,
	resolvePiRuntime,
} from "../src/rpc-client";

function sseChunk(delta: any, finish: string | null): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-burst",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "test-model",
		choices: [{ index: 0, delta, finish_reason: finish }],
	})}\n\n`;
}

/** 300 个 read 调用（合法内置工具，args 完整），id 依次 call_0..call_299。 */
function burstToolCalls(n: number): any[] {
	return Array.from({ length: n }, (_, i) => ({
		name: "read",
		args: { path: "data.txt" },
	}));
}

const BURST = 300;

async function runBurst(opts: {
	finishReason: "length" | "tool_calls";
	file: string;
}): Promise<{ events: any[] }> {
	const savedProxyEnv: Record<string, string | undefined> = {};
	const proxyKeys = [
		"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
		"http_proxy", "https_proxy", "all_proxy", "no_proxy",
	];
	for (const key of proxyKeys) {
		savedProxyEnv[key] = process.env[key];
		delete process.env[key];
	}
	const baseDir = await mkdtemp(join(tmpdir(), "pi-burst-"));
	let client: RpcClient | null = null;
	let server: ReturnType<typeof Bun.serve> | null = null;
	try {
		await writeFile(join(baseDir, "data.txt"), "burst fixture\n");
		const calls = burstToolCalls(BURST);
		let requests = 0;
		server = Bun.serve({
			port: 0,
			async fetch(req) {
				if (!new URL(req.url).pathname.endsWith("/chat/completions")) {
					return new Response("not found", { status: 404 });
				}
				const body = (await req.json()) as any;
				requests++;
				const hasToolResults = (body.messages ?? []).some(
					(m: any) => m.role === "tool",
				);
				if (!hasToolResults) {
					let out = "";
					for (let i = 0; i < calls.length; i++) {
						out += sseChunk(
							{
								tool_calls: [
									{
										index: i,
										id: `call_${i}`,
										type: "function",
										function: {
											name: calls[i].name,
											arguments: JSON.stringify(calls[i].args),
										},
									},
								],
							},
							null,
						);
					}
					out += sseChunk({}, opts.finishReason);
					out += "data: [DONE]\n\n";
					return new Response(out, {
						headers: { "content-type": "text/event-stream" },
					});
				}
				const out =
					sseChunk({ content: "burst done" }, null) +
					sseChunk({}, "stop") +
					"data: [DONE]\n\n";
				return new Response(out, {
					headers: { "content-type": "text/event-stream" },
				});
			},
		});

		const store = new ProviderStore(join(baseDir, "providers.json"));
		await store.save({
			id: "burst",
			name: "burst-provider",
			slug: "burst",
			baseUrl: `http://127.0.0.1:${server.port}/v1`,
			apiKey: "sk-burst",
			api: "openai-completions",
			models: [{ id: "test-model", contextWindow: 128000, maxTokens: 4096 }],
		});
		const generatedDir = join(baseDir, ".generated");
		await ensureProviderExtensionRegistered(store, generatedDir);
		const bridgePath = await ensureBridgeExtension();

		const events: any[] = [];
		client = new RpcClient({
			cliPath: resolvePiCliPath(),
			runtime: resolvePiRuntime(),
			args: buildPiArgs({
				noSession: true,
				noSkills: true,
				noContextFiles: true,
				tools: ["read"],
				extensionPaths: [
					join(generatedDir, "provider-extension.ts"),
					bridgePath,
				],
				model: "burst/test-model",
				thinking: "off",
			}),
			cwd: baseDir,
			env: {
				PI_CODING_AGENT_DIR: baseDir,
				WA_PI_BRIDGE_URL: "http://127.0.0.1:1",
				WA_PI_BRIDGE_TOKEN: "burst-token",
				WA_PI_SESSION_ID: "s-burst",
				// 代理中和（同 pi-tool-contract）：环回流量直连假 LLM
				HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "",
				http_proxy: "", https_proxy: "", all_proxy: "",
				NO_PROXY: "127.0.0.1,localhost",
				no_proxy: "127.0.0.1,localhost",
			},
			onEvent: (e) => events.push(e),
			commandTimeoutMs: 120_000,
		});
		await client.start();
		client.prompt("burst test").catch(() => {});
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error("90s 内未等到 agent_settled")),
				90_000,
			);
			const poll = setInterval(() => {
				if (events.some((e) => e.type === "agent_settled")) {
					clearTimeout(timer);
					clearInterval(poll);
					resolve();
				}
			}, 200);
		});
		return { events };
	} finally {
		await client?.dispose().catch(() => {});
		server?.stop(true);
		for (const [key, value] of Object.entries(savedProxyEnv)) {
			if (value !== undefined) process.env[key] = value;
			else delete process.env[key];
		}
		await rm(baseDir, { recursive: true, force: true }).catch(() => {});
	}
}

describe("真实 pi：单条 assistant 消息工具调用上限（message_end 替换生效）", () => {
	let lengthEvents: any[] = [];
	let toolEvents: any[] = [];

	beforeAll(async () => {
		lengthEvents = (
			await runBurst({ finishReason: "length", file: "data.txt" })
		).events;
		toolEvents = (
			await runBurst({ finishReason: "tool_calls", file: "data.txt" })
		).events;
	}, 180_000);

	test("finish_reason=length + 300 个 tool calls：一个都不执行，事件流无回执风暴，消息带截断提示", () => {
		const starts = lengthEvents.filter(
			(e) => e.type === "tool_execution_start",
		);
		const ends = lengthEvents.filter((e) => e.type === "tool_execution_end");
		expect(starts).toHaveLength(0);
		expect(ends).toHaveLength(0);
		const toolResults = lengthEvents.filter(
			(e) => e.type === "message_end" && e.message?.role === "toolResult",
		);
		expect(toolResults).toHaveLength(0);
		// assistant 消息已被替换：不含 toolCall 块，尾部追加截断说明
		const assistantEnd = lengthEvents.find(
			(e) =>
				e.type === "message_end" &&
				e.message?.role === "assistant" &&
				Array.isArray(e.message.content) &&
				e.message.content.some(
					(b: any) => typeof b?.text === "string" && b.text.includes("token 上限"),
				),
		);
		expect(assistantEnd).toBeTruthy();
		expect(
			assistantEnd.message.content.some((b: any) => b.type === "toolCall"),
		).toBe(false);
		expect(assistantEnd.message.content.at(-1).text).toContain("300");
	});

	test("finish_reason=tool_calls + 300 个 tool calls：只执行前 256 个，其余 44 个被拒绝", () => {
		const starts = toolEvents.filter((e) => e.type === "tool_execution_start");
		const ends = toolEvents.filter((e) => e.type === "tool_execution_end");
		expect(starts).toHaveLength(256);
		expect(ends).toHaveLength(256);
		const startedIds = starts.map((e) => e.toolCallId);
		expect(startedIds).toContain("call_0");
		expect(startedIds).toContain("call_255");
		expect(startedIds).not.toContain("call_256");
		expect(startedIds).not.toContain("call_299");
		// 第一条 assistant 消息保留 256 个 toolCall + 拒绝说明
		const firstAssistant = toolEvents.find(
			(e) =>
				e.type === "message_end" &&
				e.message?.role === "assistant" &&
				Array.isArray(e.message.content) &&
				e.message.content.some((b: any) => b.type === "toolCall"),
		);
		expect(firstAssistant).toBeTruthy();
		const toolCallBlocks = firstAssistant.message.content.filter(
			(b: any) => b.type === "toolCall",
		);
		expect(toolCallBlocks).toHaveLength(256);
		const notice = firstAssistant.message.content.at(-1);
		expect(notice.type).toBe("text");
		expect(notice.text).toContain("300");
		expect(notice.text).toContain("44");
	});
});
