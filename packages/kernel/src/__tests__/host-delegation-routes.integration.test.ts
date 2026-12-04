// host-delegation-routes.integration.test.ts — 宿主委派 HTTP 端点集成（任务 8，真实运行时）
//
// 验收任务 4–7 的内核侧 HTTP 面（不经任何 mock pi / mock runner，真实 WSServer +
// AgentManager + 真 pi 子进程，provider 指向本地假 OpenAI 服务）：
//
//   A. POST /api/agents/:p/:s/prompt 携带 delegations
//      - 结构/名单校验失败（5 例）→ SSE 广播 error 帧 code=session.delegationsInvalid，
//        且无委派执行痕迹（pending WAL 无 delegations 条目、subagents/<sid>/ 目录为空）。
//        校验发生在 agent:prompt 分支的 prompt() 调用之前，错误帧只走 /api/events
//        总线、HTTP 回包恒为 {ok:true}——与前端消费路径一致，断言以 SSE 帧为准。
//      - 合法请求（Explore 单任务，thinking disabled）→ 轮询 GET /api/sessions/:id/messages
//        直到 custom(wa-pi-delegation) 之后出现 assistant；断言 details.subagents[0].status
//        === "completed"、details.toolCallId === delegationId（假 provider 对子代理请求
//        同样返回固定文本，子代理正常结束）。
//   B. GET /bridge/host-delegation：坏 token → 401；未知会话 → 404；无 pending 合法
//      token → {ok:true, message:null}。
//
// harness 拷贝自 host-delegation-delivery.integration.test.ts（任务 6）：进程内真实
// WSServer（端口 0）+ 真实 AgentManager（默认 createClientFn = 真 RpcClient）+ 真 pi
// 子进程（主会话 + Explore 子代理各一）；provider 经 providers.json 生成
// provider-extension.ts 到隔离 GENERATED_DIR；bridge 扩展经 ensureBridgeExtension()
// 复制到 GENERATED_DIR（走真实复制路径）；WA_PI_DIR 由 tests/setup.ts（preload）
// 指向隔离临时目录。
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WSServer } from "../ws-server";
import { AgentManager } from "../agent-manager";
import { ConfigStore } from "../config-store";
// 种子 agent 配置：预置 dev（否则首个用例建会话后，后续用例的 existing 路径
// 会因 getAgent("dev") 为 null 被 agent_missing 拦截，根本到不了委派校验分支）
import { makeSeedAgentConfig } from "../default-agent-seeds";
import { ProjectStore } from "../project-store";
import { ProviderStore } from "../provider-store";
import { SkillManager } from "../skill-manager";
import { ExtensionManager } from "../extension-manager";
import { ensureBridgeExtension } from "../bridge-extension";
import { ensureProviderExtensionRegistered } from "../provider-extension";
import { HOST_DELEGATION_CUSTOM_TYPE, PROVIDERS_FILE, WA_PI_DIR } from "@wa-pi/shared";
import {
	registerBridgeSession,
	unregisterBridgeSession,
	getBridgeToken,
	type BridgeSessionContext,
} from "../bridge-registry";
import { makeFakeMcpAdmin } from "../../tests/helpers/fake-mcp-admin";

const MODEL = "hostroutes/test-model";
const DELEGATION_TASK = "只回复 DIRECT-OK";

// ---- 假 OpenAI 兼容服务：主 pi 与 Explore 子代理的请求都返回固定文本 ----

function sseText(text: string): string {
	const chunk = (delta: unknown, finish: string | null) =>
		`data: ${JSON.stringify({
			id: "chatcmpl-hdr",
			object: "chat.completion.chunk",
			created: 1700000000,
			model: "test-model",
			choices: [{ index: 0, delta, finish_reason: finish }],
		})}\n\n`;
	return chunk({ content: text }, null) + chunk({}, "stop") + "data: [DONE]\n\n";
}

let llmServer: ReturnType<typeof Bun.serve> | null = null;

// ---- SSE 总线收集器：校验失败的错误帧经 broadcast → /api/events 广播 ----

const sseChunks: string[] = [];
let sseAbort: AbortController | null = null;

function sseJoined(): string {
	return sseChunks.join("");
}

async function startSseCollector(httpBase: string): Promise<void> {
	sseAbort = new AbortController();
	const res = await fetch(`${httpBase}/api/events`, { signal: sseAbort.signal });
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	// 后台泵：帧到即收集；afterAll abort 时 reader 抛错退出（预期路径）
	void (async () => {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				sseChunks.push(dec.decode(value, { stream: true }));
			}
		} catch {
			/* abort 中断，预期 */
		}
	})();
	// 等首帧注释（": connected"）确认订阅已注册，避免 POST 错误帧早于订阅被漏收
	await until(() => sseJoined().includes(": connected"));
}

// ---- kernel 侧 ----

let server: WSServer | null = null;
let agentManager: AgentManager | null = null;
let httpBase = "";
let workDir = "";
let projectId = "";
/** 校验失败用例共用会话 id：第一个用例触发 ensureStarted（spawn 一次主 pi），后续复用 */
let invalidSessionId = "";
/** happy path 独立会话 id（会产生真实委派执行，与校验失败会话隔离） */
let okSessionId = "";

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

/** 委派规格工厂：默认与 happy path 同形（Explore / thinking disabled），用例逐字段覆盖 */
function spec(
	over: Partial<{
		agent: string;
		task: string;
		model: string | null;
		thinking: string | null;
		attachRounds: number;
		attachments: unknown[];
	}> = {},
) {
	return {
		agent: "Explore",
		task: DELEGATION_TASK,
		model: null,
		thinking: "disabled",
		attachRounds: 0,
		attachments: [],
		...over,
	};
}

/** 校验失败用例的请求体公共字段（模型/委派覆盖与任务 6 harness 同款） */
const promptBase = () => ({
	agentName: "dev",
	text: "校验失败用例：不应产生委派执行",
	model: MODEL,
	thinking: "disabled",
	delegateModel: null,
	delegateThinking: null,
});

/**
 * POST prompt 到校验失败共用会话，并等待本用例起点之后的 SSE 错误帧。
 * 返回 {status, body, broadcast} 三段视图——JSON.stringify 后用 toContain 断言
 * code（HTTP 回包恒 {ok:true}，code 只出现在 broadcast 帧文本里）。
 */
async function postPrompt(body: Record<string, unknown>): Promise<Record<string, unknown>> {
	const start = sseJoined().length;
	const res = await fetch(
		`${httpBase}/api/agents/${projectId}/${invalidSessionId}/prompt`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		},
	);
	const json = (await res.json()) as Record<string, unknown>;
	// 错误帧在 ensureStarted（首个用例含真 pi spawn，数秒）之后广播，轮询等待
	await until(() =>
		sseJoined().slice(start).includes("session.delegationsInvalid"),
	);
	return { status: res.status, body: json, broadcast: sseJoined().slice(start) };
}

/** 校验失败后的「无执行痕迹」断言：pending WAL 无 delegations 条目、subagents 目录为空 */
function expectNoExecutionTrace(): void {
	// pending WAL：校验失败发生在 prompt() 之前（handle 在场，不落 WAL）——
	// 文件不存在即最直接证据；若存在（竞态兜底）也绝不能有带 delegations 的条目
	const wal = join(WA_PI_DIR, "pending", `${invalidSessionId}.jsonl`);
	if (existsSync(wal)) {
		const entries = readFileSync(wal, "utf8")
			.split("\n")
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l) as { delegations?: unknown });
		expect(entries.some((e) => e.delegations !== undefined)).toBe(false);
	}
	// 子代理转录目录：无委派执行 → 目录不存在，或存在但为空
	const dir = join(WA_PI_DIR, "subagents", invalidSessionId);
	expect(!existsSync(dir) || readdirSync(dir).length === 0).toBe(true);
}

/** GET /api/sessions/:id/messages 的 messages 数组（每项 {message, agentName}） */
async function getMessages(sessionId: string): Promise<{ message: any }[]> {
	const r = await fetch(`${httpBase}/api/sessions/${sessionId}/messages`);
	const j = (await r.json()) as { messages?: { message: any }[] };
	return j.messages ?? [];
}

beforeAll(async () => {
	// 假 LLM：openai-completions 流式协议，固定回复 DIRECT-OK（主 pi 与子代理同源）
	llmServer = Bun.serve({
		port: 0,
		async fetch(req) {
			if (!new URL(req.url).pathname.endsWith("/chat/completions")) {
				return new Response("not found", { status: 404 });
			}
			return new Response(sseText("DIRECT-OK"), {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});

	// 注册 provider（providers.json → provider-extension.ts 到隔离 GENERATED_DIR）
	const providerStore = new ProviderStore(PROVIDERS_FILE);
	await providerStore.save({
		id: "host-routes-test",
		name: "host-routes-provider",
		slug: "hostroutes",
		baseUrl: `http://127.0.0.1:${llmServer.port}/v1`,
		apiKey: "sk-host-routes-test",
		api: "openai-completions",
		models: [{ id: "test-model", contextWindow: 128000, maxTokens: 4096 }],
	});
	await ensureProviderExtensionRegistered(providerStore);
	// bridge 扩展复制到 GENERATED_DIR（主 pi 进程经 buildAdditionalExtensionPaths 加载）
	await ensureBridgeExtension();

	// kernel 存储（隔离 WA_PI_DIR 下的临时文件）
	// 会话不预创建：由 prompt 请求首发自动建（isNew 路径不查 agent 配置清单）
	workDir = mkdtempSync(join(tmpdir(), "wa-pi-hd-routes-"));
	// 预置 dev agent 配置：校验失败用例共用会话，第 2+ 例走 existing 路径
	//（ws-server 对 existing 会话先查 configStore.getAgent(primaryAgent)，查不到拦截）
	const configStore = new ConfigStore(join(workDir, "config"));
	await configStore.saveAgent(makeSeedAgentConfig("dev"));
	const projectStore = new ProjectStore(join(workDir, "projects.json"));
	const project = await projectStore.createProject({
		name: "路由集成测试",
		cwd: join(workDir, "repo"),
	});
	projectId = project.id;
	// ProjectStore 建会话时的固定公式（src/project-store.ts）：sessions/<id>.jsonl
	invalidSessionId = randomUUID();
	okSessionId = randomUUID();

	agentManager = new AgentManager({
		projectStore,
		configStore: null,
		providerStore,
		onEvent: () => {},
		onSubagentProgress: () => {},
		mcpAdmin: makeFakeMcpAdmin(),
		// 惰性取 bridge 回调地址（与生产 index.ts 同模式）
		bridgeBaseUrl: () => httpBase,
	});

	server = new WSServer({
		configStore,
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
	httpBase = `http://127.0.0.1:${server.actualPort}`;
	// SSE 订阅先行：校验失败错误帧只经 /api/events 广播
	await startSseCollector(httpBase);
}, 120_000);

afterAll(async () => {
	try {
		sseAbort?.abort();
	} catch {
		/* 已断 */
	}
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

describe("POST /api/agents/:projectId/:sessionId/prompt 携带 delegations", () => {
	it.each([
		["超过 5 个", { delegationId: "h", delegations: Array.from({ length: 6 }, () => spec()) }],
		["缺 delegationId", { delegations: [spec()] }],
		["空 task", { delegationId: "h", delegations: [spec({ task: " " })] }],
		["attachRounds 11", { delegationId: "h", delegations: [spec({ attachRounds: 11 })] }],
		["智能体不在名单", { delegationId: "h", delegations: [spec({ agent: "不存在的智能体" })] }],
	])("%s → 错误回包 code session.delegationsInvalid", async (_n, body) => {
		const res = await postPrompt({ ...promptBase(), ...body });
		expect(JSON.stringify(res)).toContain("session.delegationsInvalid");
		// HTTP 面：校验失败只广播不 reply，回包恒为 200 {ok:true}
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ ok: true });
		// 校验失败拦截在 prompt() 之前：无委派执行痕迹
		expectNoExecutionTrace();
	}, 90_000);

	it(
		"合法请求：messages 里出现 custom(wa-pi-delegation)，subagents[0].status === 'completed'，其后有 assistant",
		async () => {
			const delegationId = "host_routes_ok_1";
			const res = await fetch(
				`${httpBase}/api/agents/${projectId}/${okSessionId}/prompt`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						agentName: "dev",
						text: "已委派：Explore",
						model: MODEL,
						thinking: "disabled",
						delegateModel: null,
						delegateThinking: null,
						delegationId,
						delegations: [spec()],
					}),
				},
			);
			expect(res.status).toBe(200);

			// 轮询直到 custom(wa-pi-delegation) 之后出现 assistant（整轮跑完的确定性信号）
			const hasCustomThenAssistant = (msgs: { message: any }[]): boolean => {
				const cIdx = msgs.findIndex(
					(m) =>
						m.message?.role === "custom" &&
						m.message?.customType === HOST_DELEGATION_CUSTOM_TYPE,
				);
				return (
					cIdx >= 0 &&
					msgs.slice(cIdx + 1).some((m) => m.message?.role === "assistant")
				);
			};
			await until(async () => hasCustomThenAssistant(await getMessages(okSessionId)));

			// 断言包在 try/catch：成功路径零输出，失败时打印一次完整诊断再 rethrow
			const msgs = await getMessages(okSessionId);
			const cIdx = msgs.findIndex(
				(m) =>
					m.message?.role === "custom" &&
					m.message?.customType === HOST_DELEGATION_CUSTOM_TYPE,
			);
			const custom = msgs[cIdx]?.message;
			try {
				expect(cIdx).toBeGreaterThanOrEqual(0);
				expect(custom.details.toolCallId).toBe(delegationId);
				expect(custom.details.subagents).toHaveLength(1);
				expect(custom.details.subagents[0].status).toBe("completed");
				expect(custom.details.subagents[0].agent).toBe("Explore");
				expect(hasCustomThenAssistant(msgs)).toBe(true);
			} catch (err) {
				console.log(
					`[routes] 断言失败：messages 序列 = ${msgs
						.map((m) => m.message?.role)
						.join(" → ")}；custom details = ${JSON.stringify(custom?.details)}`,
				);
				throw err;
			}
		},
		90_000,
	);
});

describe("GET /bridge/host-delegation", () => {
	const sid = "hd-routes-bridge-fake-session";

	beforeAll(() => {
		// 注册无 pending 的假 bridge ctx（与生产 takeHostDelegation 同语义：pending 为 null → null）
		registerBridgeSession(sid, {
			cwd: workDir,
			handleTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
			takeHostDelegation: () => null,
		} as BridgeSessionContext);
	});

	afterAll(() => {
		unregisterBridgeSession(sid);
	});

	it("坏 token → { ok:false, status:401 }", async () => {
		const r = await fetch(`${httpBase}/bridge/host-delegation?sessionId=${sid}`, {
			headers: { "x-bridge-token": "wrong" },
		});
		expect(r.status).toBe(401);
		expect(await r.json()).toEqual({ ok: false, error: "bad_token" });
	});

	it("未知会话 → { ok:false, status:404 }", async () => {
		const r = await fetch(
			`${httpBase}/bridge/host-delegation?sessionId=no-such-session`,
			{ headers: { "x-bridge-token": getBridgeToken() } },
		);
		expect(r.status).toBe(404);
		expect(await r.json()).toEqual({ ok: false, error: "unknown_session" });
	});

	it("无 pending 时合法 token → {ok:true, message:null}", async () => {
		const r = await fetch(`${httpBase}/bridge/host-delegation?sessionId=${sid}`, {
			headers: { "x-bridge-token": getBridgeToken() },
		});
		expect(r.status).toBe(200);
		expect(await r.json()).toEqual({ ok: true, message: null });
	});
});
