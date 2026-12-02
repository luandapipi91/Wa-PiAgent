// host-delegation-delivery.integration.test.ts — 宿主委派结果投递时序（任务 6，真实运行时）
//
// 验证完整链路（不经任何 mock pi / mock runner）：
//   POST /api/agents/:p/:s/prompt（带 delegations）
//   → kernel runHostDelegations（真实 spawn Explore 子代理 → 假 LLM）
//   → handle.pendingHostDelegation
//   → 主 pi 进程 before_agent_start → 扩展 GET /bridge/host-delegation
//   → pi.sendMessage(..., { deliverAs: "steer" }) → 落盘 custom_message → 进 LLM 上下文。
//
// 断言：
//   (a) 会话 jsonl 中用户消息之后、首条 assistant 之前存在
//       type === "custom_message" && customType === "wa-pi-delegation" 条目；
//   (b) 主 LLM 的首个请求输入已含委派结果文本（假服务记录每个请求的 messages
//       请求体，确定性断言，比真模型回复更准——真模型回复由固定文本代替）；
//   (c) readSessionHistory 返回里含 role:"custom" 且 customType:"wa-pi-delegation" 的消息。
//
// 时序决策点：若 (a) 通过而 (b) 失败（steer 落在首个 LLM 请求之后）→
// _sendPromptNow 兜底内联（结果文本追加到 prompt text 末尾）。
//
// 基础设施（与 pi-tool-contract.test.ts / pi-disconnect-experiment.test.ts 同路）：
//   进程内真实 WSServer（端口 0）+ 真实 AgentManager（默认 createClientFn = 真 RpcClient）
//   + 真 pi 子进程（主会话 + Explore 子代理各一）；provider 经 providers.json 生成
//   provider-extension.ts 到隔离 GENERATED_DIR；bridge 扩展经 ensureBridgeExtension()
//   复制到 GENERATED_DIR（走真实复制路径，不直接 import 扩展文件）。
//   WA_PI_DIR 由 tests/setup.ts（preload）指向隔离临时目录。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WSServer } from "../ws-server";
import { AgentManager } from "../agent-manager";
import { ConfigStore } from "../config-store";
import { ProjectStore } from "../project-store";
import { ProviderStore } from "../provider-store";
import { SkillManager } from "../skill-manager";
import { ExtensionManager } from "../extension-manager";
import { ensureBridgeExtension } from "../bridge-extension";
import { ensureProviderExtensionRegistered } from "../provider-extension";
import { readSessionHistory } from "../session-history";
import { HOST_DELEGATION_CUSTOM_TYPE, PROVIDERS_FILE, WA_PI_DIR } from "@wa-pi/shared";
import {
	registerBridgeSession,
	unregisterBridgeSession,
	getBridgeToken,
	type BridgeSessionContext,
} from "../bridge-registry";
import { makeFakeMcpAdmin } from "../../tests/helpers/fake-mcp-admin";

const MODEL = "hosttest/test-model";
const USER_TEXT = "已委派：Explore";
// 结果文本独特标记（buildHostDelegationResultText 固定标题）：任务原文只含
// PINEAPPLE-42，不会出现「【委派结果】」，用它区分「结果文本已进上下文」。
const RESULT_MARKER = "【委派结果】";

// ---- 假 OpenAI 兼容服务：记录每个请求的 messages，返回固定文本 ----

type RecordedRequest = { messages: unknown[]; body: unknown };
const llmRequests: RecordedRequest[] = [];

function sseText(text: string): string {
	const chunk = (delta: unknown, finish: string | null) =>
		`data: ${JSON.stringify({
			id: "chatcmpl-hd",
			object: "chat.completion.chunk",
			created: 1700000000,
			model: "test-model",
			choices: [{ index: 0, delta, finish_reason: finish }],
		})}\n\n`;
	return (
		chunk({ content: text }, null) +
		chunk({}, "stop") +
		"data: [DONE]\n\n"
	);
}

let llmServer: ReturnType<typeof Bun.serve> | null = null;

// ---- kernel 侧 ----

let server: WSServer | null = null;
let agentManager: AgentManager | null = null;
let base = "";
let projectId = "";
let sessionId = "";
let piSessionFile = "";
let workDir = "";

/** 轮询直到条件满足（默认 55s——给双 pi 进程 spawn + 子代理整轮留足余量） */
async function until(
	fn: () => boolean | Promise<boolean>,
	timeoutMs = 55_000,
	intervalMs = 300,
): Promise<void> {
	const start = Date.now();
	for (;;) {
		if (await fn()) return;
		if (Date.now() - start > timeoutMs) throw new Error("until 超时");
		await new Promise((r) => setTimeout(r, intervalMs));
	}
}

interface JsonlEntry {
	type?: string;
	customType?: string;
	message?: { role?: string; content?: unknown };
}

/** 读会话 jsonl 全部有效行（坏行跳过） */
function readJsonl(): JsonlEntry[] {
	if (!existsSync(piSessionFile)) return [];
	const out: JsonlEntry[] = [];
	for (const line of readFileSync(piSessionFile, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as JsonlEntry);
		} catch {
			/* 坏行跳过 */
		}
	}
	return out;
}

beforeAll(async () => {
	// 假 LLM：openai-completions 流式协议，固定回复 PINEAPPLE-42
	llmServer = Bun.serve({
		port: 0,
		async fetch(req) {
			if (!new URL(req.url).pathname.endsWith("/chat/completions")) {
				return new Response("not found", { status: 404 });
			}
			const body = (await req.json()) as { messages?: unknown[] };
			llmRequests.push({ messages: body.messages ?? [], body });
			return new Response(sseText("PINEAPPLE-42"), {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});

	// 注册 provider（providers.json → provider-extension.ts 到隔离 GENERATED_DIR）
	const providerStore = new ProviderStore(PROVIDERS_FILE);
	await providerStore.save({
		id: "host-test",
		name: "host-test-provider",
		slug: "hosttest",
		baseUrl: `http://127.0.0.1:${llmServer.port}/v1`,
		apiKey: "sk-host-test",
		api: "openai-completions",
		models: [{ id: "test-model", contextWindow: 128000, maxTokens: 4096 }],
	});
	await ensureProviderExtensionRegistered(providerStore);
	// bridge 扩展复制到 GENERATED_DIR（主 pi 进程经 buildAdditionalExtensionPaths 加载）
	await ensureBridgeExtension();

	// kernel 存储（隔离 WA_PI_DIR 下的临时文件）
	// 会话不预创建：由 prompt 请求首发自动建（isNew 路径不查 agent 配置清单）
	workDir = mkdtempSync(join(tmpdir(), "wa-pi-hd-delivery-"));
	const projectStore = new ProjectStore(join(workDir, "projects.json"));
	const project = await projectStore.createProject({
		name: "投递时序测试",
		cwd: join(workDir, "repo"),
	});
	projectId = project.id;
	sessionId = randomUUID();
	// ProjectStore 建会话时的固定公式（src/project-store.ts）
	piSessionFile = `${WA_PI_DIR}/sessions/${sessionId}.jsonl`;

	agentManager = new AgentManager({
		projectStore,
		configStore: null,
		providerStore,
		onEvent: () => {},
		onSubagentProgress: () => {},
		mcpAdmin: makeFakeMcpAdmin(),
		// 惰性取 bridge 回调地址（与生产 index.ts 同模式）
		bridgeBaseUrl: () => base,
	});

	server = new WSServer({
		configStore: new ConfigStore(join(workDir, "config")),
		projectStore,
		providerStore,
		skillManager: new SkillManager(join(workDir, "skills")),
		extensionManager: new ExtensionManager(join(workDir, "extensions")),
		memoryStore: null as any,
		agentManager,
		channelManager: null,
		port: 0,
	});
	await server.start();
	base = `http://127.0.0.1:${server.actualPort}`;
}, 120_000);

afterAll(async () => {
	try {
		await agentManager?.disposeAll();
	} catch {
		/* 进程可能已退出 */
	}
	try {
		void server?.stop();
	} catch {
		/* 已停 */
	}
	try {
		llmServer?.stop(true);
	} catch {
		/* 已停 */
	}
	try {
		rmSync(workDir, { recursive: true, force: true });
	} catch {
		/* 尽力清理 */
	}
}, 30_000);

test("GET /bridge/host-delegation：bad_token 401 / unknown_session 404 / 成功取走即清", async () => {
	// 注册假 bridge ctx（takeHostDelegation 一次性消费语义与生产同源）
	let pending: any = {
		role: "custom",
		customType: HOST_DELEGATION_CUSTOM_TYPE,
		content: "【委派结果】测试",
		display: true,
		details: { toolCallId: "tc_1", delegations: [], subagents: [], interrupted: false },
		timestamp: Date.now(),
	};
	const ctx: BridgeSessionContext = {
		cwd: workDir,
		handleTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
		// 与生产 agent-manager.ts 同语义：缺省 id 无条件取走、传 id 必须相等、取走即清
		takeHostDelegation: (id?: string) => {
			if (!pending) return null;
			if (id && pending.details.toolCallId !== id) return null;
			const m = pending;
			pending = null;
			return m;
		},
	};
	const sid = "hd-endpoint-fake-session";
	registerBridgeSession(sid, ctx);
	try {
		const token = getBridgeToken();
		// 坏 token → 401 bad_token
		const bad = await fetch(`${base}/bridge/host-delegation?sessionId=${sid}`, {
			headers: { "x-bridge-token": "wrong" },
		});
		expect(bad.status).toBe(401);
		expect((await bad.json()).error).toBe("bad_token");
		// 未注册会话 → 404 unknown_session
		const unknown = await fetch(`${base}/bridge/host-delegation?sessionId=no-such`, {
			headers: { "x-bridge-token": token },
		});
		expect(unknown.status).toBe(404);
		expect((await unknown.json()).error).toBe("unknown_session");
		// toolCallId 不匹配 → message null（不取走）
		const mismatch = await fetch(
			`${base}/bridge/host-delegation?sessionId=${sid}&toolCallId=other`,
			{ headers: { "x-bridge-token": token } },
		);
		expect(mismatch.status).toBe(200);
		expect((await mismatch.json()).message).toBeNull();
		// 成功：返回 message 且取走即清（第二次为 null）
		const ok = await fetch(`${base}/bridge/host-delegation?sessionId=${sid}`, {
			headers: { "x-bridge-token": token },
		});
		const okBody = (await ok.json()) as { ok: boolean; message: any };
		expect(okBody.ok).toBe(true);
		expect(okBody.message?.customType).toBe(HOST_DELEGATION_CUSTOM_TYPE);
		const again = await fetch(`${base}/bridge/host-delegation?sessionId=${sid}`, {
			headers: { "x-bridge-token": token },
		});
		expect((await again.json()).message).toBeNull();
	} finally {
		unregisterBridgeSession(sid);
	}
});

test("宿主委派结果：custom_message 落盘在首条 assistant 之前，且进主 LLM 首个请求", async () => {
	// 1. 发 prompt（委派批次随请求）
	const res = await fetch(`${base}/api/agents/${projectId}/${sessionId}/prompt`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			agentName: "dev",
			text: USER_TEXT,
			model: MODEL,
			thinking: "disabled",
			delegateModel: null,
			delegateThinking: null,
			delegationId: "host_e2e_1",
			delegations: [
				{
					agent: "Explore",
					task: "只回复字符串 PINEAPPLE-42，不要做任何别的事",
					model: null,
					thinking: "disabled",
					attachRounds: 0,
					attachments: [],
				},
			],
		}),
	});
	expect(res.status).toBe(200);

	// 2. 轮询会话 jsonl 直到首条 assistant 消息落盘（整轮跑完的确定性信号）
	await until(() =>
		readJsonl().some(
			(e) => e.type === "message" && e.message?.role === "assistant",
		),
	);
	const entries = readJsonl();
	const dump = () =>
		`jsonl 类型序列: ${entries
			.map(
				(e) =>
					`${e.type}${e.type === "custom_message" ? `(${e.customType})` : e.type === "message" ? `(${e.message?.role})` : ""}`,
			)
			.join(" → ")}；LLM 请求 ${llmRequests.length} 个`;

	// (a) 用户消息之后、首条 assistant 之前存在 wa-pi-delegation custom_message 条目
	const userIdx = entries.findIndex(
		(e) =>
			e.type === "message" &&
			e.message?.role === "user" &&
			JSON.stringify(e.message).includes(USER_TEXT),
	);
	const asstIdx = entries.findIndex(
		(e) => e.type === "message" && e.message?.role === "assistant",
	);
	const customIdx = entries.findIndex(
		(e) =>
			e.type === "custom_message" &&
			e.customType === HOST_DELEGATION_CUSTOM_TYPE,
	);
	// (a)(b)(c) 断言包在 try/catch：成功路径零输出（全局约束「测试输出应当干净」），
	// 失败时打印一次完整诊断（jsonl 序列 + 请求分布）再 rethrow
	//（bun:test 的 expect 无第二参 message，失败定位靠这里的 dump）。
	try {
		// (a) 用户消息之后、首条 assistant 之前存在 wa-pi-delegation custom_message 条目
		expect(userIdx >= 0).toBe(true);
		expect(customIdx).toBeGreaterThan(userIdx);
		expect(asstIdx).toBeGreaterThan(customIdx);

		// (b) 主 LLM 首个请求的输入已含委派结果文本（「已委派：Explore」唯一出现在
		// 主进程请求；子代理请求只有任务原文）
		const mainReqIdx = llmRequests.findIndex((r) =>
			JSON.stringify(r.messages).includes(USER_TEXT),
		);
		expect(mainReqIdx >= 0).toBe(true);
		expect(
			JSON.stringify(llmRequests[mainReqIdx].messages).includes(RESULT_MARKER),
		).toBe(true);

		// (c) readSessionHistory 返回里含 role:"custom" 且 customType:"wa-pi-delegation" 的消息
		const history = await readSessionHistory(piSessionFile);
		const customMsg = history.find(
			(m: any) =>
				m.role === "custom" && m.customType === HOST_DELEGATION_CUSTOM_TYPE,
		);
		expect(customMsg).toBeTruthy();
		expect((customMsg as any)?.content).toContain("PINEAPPLE-42");
	} catch (err) {
		const mainReqIdx = llmRequests.findIndex((r) =>
			JSON.stringify(r.messages).includes(USER_TEXT),
		);
		console.log(
			`[delivery] 断言失败：${dump()}；主 LLM 首个请求 = 第 ${mainReqIdx} 个（共 ${llmRequests.length} 个）`,
		);
		throw err;
	}
}, 90_000);
