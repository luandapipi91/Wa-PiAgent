// 强行停止场景端到端模拟：真实 WSServer + 真实 AgentManager + 真实 RpcClient 起真子进程
// （tests/fixtures/hang-abort-pi.ts，说 pi RPC 协议、吞掉 abort）。
//
// 锁定的用户可见行为（2026-12-05 事故复盘）：
//   ① abort 不应答时内核不再自动强杀：进程存活、会话仍 streaming、无合成终态
//   ② 显式 forceStop 立即杀进程，合成「已强行停止」message_end + agent_end 恰好一次
//   ③ 强杀导致在途 prompt RPC 以「进程已退出」失败，不广播「agent 启动失败」（审查 M2）
//   ④ 挂起的 abort 在进程退出后收尾（续跑守卫），不双发 agent_end
//   ⑤ 会话可复用：下次 ensureStarted 重建新进程、强停标记复位
//   ⑥ 对照：非收尾的真实启动失败（pi 立即回错）仍照常广播「agent 启动失败」
//
// 与 agent-manager.test.ts 的 fake client 用例互补：那里验证状态机，这里验证真实进程
// 管理（spawn / stdio RPC / kill / onProcExit 让挂起命令 reject）与 ws-server 接线。
import { test, expect, afterEach } from "bun:test";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { WSServer } from "../src/ws-server";
import { AgentManager } from "../src/agent-manager";
import { RpcClient, type RpcClientOpts } from "../src/rpc-client";
import { ProjectStore } from "../src/project-store";
import { pendingFile } from "../src/pending-messages";
import { makeFakeMcpAdmin } from "./helpers/fake-mcp-admin";

const HANG_ABORT_PI = join(import.meta.dir, "fixtures", "hang-abort-pi.ts");
const RUNTIME = process.execPath; // bun 直接跑 .ts 夹具（与 subagent-runner.test.ts 同法）
const MODEL = "e2e/test-model"; // provider/modelId 带斜杠：_resolveModel 直接拆分，不查模型目录
const { WA_PI_DIR } = process.env;

const managers: AgentManager[] = [];
const tmpPaths: string[] = [];
afterEach(async () => {
	for (const am of managers.splice(0)) await am.disposeAll().catch(() => {});
	for (const f of tmpPaths.splice(0)) rmSync(f, { force: true, recursive: true });
});

function newProjectStore() {
	const f = `/tmp/wa-pi-force-stop-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
	tmpPaths.push(f);
	return new ProjectStore(f);
}

type Mode = "abort" | "prompt" | "reject";

/** 真实 AgentManager（真 RpcClient 起夹具子进程）+ 真实 WSServer；onEvent → broadcast(sdk:event) 与 index.ts 生产接线同形 */
async function startHarness(mode: Mode) {
	const projectStore = newProjectStore();
	const project = await projectStore.createProject({ name: "强停", cwd: "/tmp" });
	const session = await projectStore.createSession({
		projectId: project.id,
		primaryAgent: "dev",
		title: "强停",
	});
	tmpPaths.push(pendingFile(session.id));
	tmpPaths.push(join(WA_PI_DIR!, "tmp", "sysprompts", `${session.id}.md`));
	const broadcasts: any[] = [];
	let server: WSServer;
	const am = new AgentManager({
		projectStore,
		configStore: null,
		mcpAdmin: makeFakeMcpAdmin(),
		// 只影响 disposeSession（afterEach disposeAll）的内部清理超时：夹具吞掉 abort，
		// 不设小值每个用例收尾都要等默认 5s 撞上 bun:test 钩子超时；用户停止路径的 abort() 不受限
		abortTimeoutMs: 300,
		onEvent: (sessionId, projectId, agentName, event) =>
			server.broadcast({
				type: "sdk:event",
				projectId,
				sessionId,
				agentName,
				event: event as any,
			}),
		createClientFn: (o: RpcClientOpts) =>
			new RpcClient({
				...o,
				cliPath: HANG_ABORT_PI,
				runtime: RUNTIME,
				env: { ...(o.env ?? {}), HANG_PI_MODE: mode },
			}),
	});
	managers.push(am);
	server = new WSServer({
		projectStore,
		configStore: { getAgent: async () => ({ displayName: "dev" }) },
		agentManager: am,
	} as any);
	(server as any).broadcast = (e: any) => broadcasts.push(e);
	return { project, session, am, server, broadcasts };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, what: string, timeoutMs = 8000) {
	const start = Date.now();
	while (!fn()) {
		if (Date.now() - start > timeoutMs) throw new Error(`waitFor 超时：${what}`);
		await sleep(10);
	}
}
/** 断言 promise 在时限内 settle，否则抛出带说明的错误（防"挂起的 abort 永不收尾"类回归把测试挂死） */
async function settlesWithin(p: Promise<unknown>, ms: number, what: string) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`超时未结束：${what}`)), ms);
	});
	try {
		await Promise.race([p, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

const sdkEvents = (b: any[]) => b.filter((e) => e.type === "sdk:event").map((e) => e.event as any);
const agentEnds = (b: any[]) => sdkEvents(b).filter((e) => e.type === "agent_end").length;
const forcedEnds = (b: any[]) =>
	sdkEvents(b).filter(
		(e) => e.type === "message_end" && String(e.message?.errorMessage ?? "").includes("已强行停止"),
	).length;
const errorBroadcasts = (b: any[]) => b.filter((e) => e.type === "error");

const promptEv = (h: Awaited<ReturnType<typeof startHarness>>) =>	({
		type: "agent:prompt",
		sessionId: h.session.id,
		projectId: h.project.id,
		agentName: "dev",
		text: "你好",
		model: MODEL,
	}) as any;
const abortEv = (h: Awaited<ReturnType<typeof startHarness>>) =>
	({ type: "agent:abort", sessionId: h.session.id, projectId: h.project.id, agentName: "dev" }) as any;
const forceStopEv = (h: Awaited<ReturnType<typeof startHarness>>) =>
	({ type: "agent:forceStop", sessionId: h.session.id, projectId: h.project.id, agentName: "dev" }) as any;

// 显式超时：默认 5s 会被真子进程 spawn + kill 链路撞到（gate 用 --timeout=60000，直跑不带）
const T = 30_000;

test("运行中 abort 不应答 → 不自动强杀；强行停止 → 立即杀、终态恰好一次、不误报、挂起的 abort 收尾、会话可复用", async () => {
	const h = await startHarness("abort");
	const { session, am, server, broadcasts } = h;

	// 发消息：夹具回 prompt 响应 + agent_start，会话进入运行中（LLM 挂住、永不结算）
	const res = await server.callApi(promptEv(h));
	expect(res.status).toBe(200);
	await waitFor(() => am.isSessionStreaming(session.id), "子进程发出 agent_start");
	const handle = (am as any).sessions.get(session.id);
	expect(handle.client.isAlive()).toBe(true);

	// ① 用户点「停止」：abort RPC 被夹具吞掉 → abort() 挂起；内核不再自动超时强杀
	//   （“不设任何自动超时”由 agent-manager 单测以 abortTimeoutMs:50 精确锁定；此处锁真实进程链上
	//   abort 挂起期间进程存活、无合成终态）
	const abortApi = server.callApi(abortEv(h));
	await sleep(400);
	expect(am.isSessionStreaming(session.id)).toBe(true);
	expect(handle.client.isAlive()).toBe(true);
	expect(forcedEnds(broadcasts)).toBe(0);
	expect(agentEnds(broadcasts)).toBe(0);

	// ② 3 秒后用户点「强行停止」：不等 abort，立即杀进程
	const endsBefore = agentEnds(broadcasts);
	await server.callApi(forceStopEv(h));
	expect(am.isSessionStreaming(session.id)).toBe(false);
	expect((am as any).sessions.has(session.id)).toBe(false);
	await waitFor(() => !handle.client.isAlive(), "子进程被杀");
	expect(forcedEnds(broadcasts)).toBe(1);
	expect(agentEnds(broadcasts)).toBe(endsBefore + 1);
	expect(am.isUserForceStopped(session.id)).toBe(true);

	// ③ 强杀让在途 RPC 以「进程已退出」失败，但不得广播「agent 启动失败」
	// ④ 挂起的 abort 随进程退出收尾（守卫：不双发 agent_end），abort 的 callApi 也要能返回
	await settlesWithin(abortApi, 5000, "挂起的 agent:abort 应在强杀后收尾返回");
	await sleep(100);
	expect(errorBroadcasts(broadcasts)).toHaveLength(0);
	expect(agentEnds(broadcasts)).toBe(endsBefore + 1);

	// ⑤ 会话可复用：重建新进程、强停标记复位
	const h2 = await am.ensureStarted(h.project.id, "dev", session.id);
	expect(h2.client.isAlive()).toBe(true);
	expect(h2).not.toBe(handle);
	expect(am.isUserForceStopped(session.id)).toBe(false);
}, T);

test("prompt 本身不应答（冷启动 preflight 卡住）→ 强行停止 → 在途 prompt 失败但不误报「启动失败」", async () => {
	const h = await startHarness("prompt");
	const { session, am, server, broadcasts } = h;

	// prompt 不 await：callApi 在 ensureStarted 后即返回；夹具连 prompt 都吞。
	// 冷启动 preflight 卡住时内核的真实状态：进程活着、会话在、零事件、**不 streaming**
	// （busy 只在 agent_start 置 true；prompt() 的 50ms「未启动」兑底要等 RPC resolve 后才调度，
	// 此处永远不会跑）。用户此时点停止/强行停止都是对活进程操作。
	const res = await server.callApi(promptEv(h));
	expect(res.status).toBe(200);
	expect(am.isSessionStreaming(session.id)).toBe(false);
	expect(sdkEvents(broadcasts)).toHaveLength(0);
	const handle = (am as any).sessions.get(session.id);
	expect(handle?.client.isAlive()).toBe(true);

	// 用户点「停止」：abort 被吞 → 挂起，不自动强杀
	const abortApi = server.callApi(abortEv(h));
	await sleep(300);
	expect(handle.client.isAlive()).toBe(true);
	expect((am as any).sessions.has(session.id)).toBe(true);
	expect(forcedEnds(broadcasts)).toBe(0);

	// 用户点「强行停止」
	const endsBefore = agentEnds(broadcasts);
	await server.callApi(forceStopEv(h));
	await waitFor(() => !handle.client.isAlive(), "子进程被杀");

	// ★ 在途 prompt RPC 以「进程已退出」reject —— 正是审查 M2 的误报路径，必须被静默
	await settlesWithin(abortApi, 5000, "挂起的 agent:abort 应在强杀后收尾返回");
	await sleep(200); // 给 prompt 的 .catch 一个 tick 落地
	expect(errorBroadcasts(broadcasts)).toHaveLength(0);
	expect(forcedEnds(broadcasts)).toBe(1);
	expect(agentEnds(broadcasts)).toBe(endsBefore + 1);
	expect(am.isUserForceStopped(session.id)).toBe(true);
}, T);

test("对照：非收尾的真实启动失败（夹具 prompt 立即回错）仍照常广播「agent 启动失败」", async () => {
	const h = await startHarness("reject");
	const { session, am, server, broadcasts } = h;

	const res = await server.callApi(promptEv(h));
	expect(res.status).toBe(200);
	await waitFor(() => errorBroadcasts(broadcasts).length > 0, "启动失败错误广播");

	// 静默只针对"内核自己收尾"的失败：真实失败必须照常告知用户
	const errs = errorBroadcasts(broadcasts);
	expect(errs).toHaveLength(1);
	expect(errs[0].code).toBe("session.agentStartFailed");
	expect(String(errs[0].detail)).toContain("No API key");
	expect(am.isUserForceStopped(session.id)).toBe(false);
	// 进程仍在（没被强杀），用户可换模型/补 key 后重发
	expect((am as any).sessions.get(session.id)?.client.isAlive()).toBe(true);
}, T);
