// steer-cold-start-busy-race.test.ts — 冷启动期间发引导消息导致首条消息被拒丢（2026-12-16 事故）
//
// 现场（desktop.log 2026-12-16T02:13:30Z，会话 s-d8bb8113）：
//   新会话首条消息走 agent:prompt 路由，被 await ensureStarted() 挡住 8.2s；期间用户 Ctrl+Enter
//   发「html 格式」走 steer:message → steerMessage 拿到提前注册的 handle（busy=false）→ 空闲直发
//   _sendPromptNow，卡在 await _autoCompactIfNeeded（pi 刚起、RPC 未回）。进程 ready 后
//   prompt(首条) 查 handle.busy 仍为 false → 也走直发且不带 streamingBehavior → pi 按 FIFO
//   先接受引导、再拒首条「Agent is already processing」→ 路由只广播「agent 启动失败」，首条的
//   WAL 条目保留却无人重试；前端轮次结束整表覆盖服务端历史 → 首条消息无声消失。
//
// 契约（方案 A）：_sendPromptNow 一进入就同步置 busy=true，不等 auto-compact 的 RPC。
//   引导直发在途时，同会话再来的 prompt() 必须判忙排队（进 followUpList），轮次结束后按序投递。
import { test, expect, afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { AgentManager } from "../src/agent-manager";
import { ProjectStore } from "../src/project-store";
import { WSServer } from "../src/ws-server";
import type { RpcClient, RpcClientOpts } from "../src/rpc-client";
import { listAll as listPending, pendingFile } from "../src/pending-messages";
import {
	FakeSessionClient,
	fakeClientFactory,
} from "./fixtures/fake-session-client";

// provider/modelId 带斜杠：_resolveModel 直接拆分，不查模型目录
const MODEL = "race/test-model";
const FIRST = "帮我按照 #path:./x 出一份分析报告";
const STEER = "html 格式";

const managers: AgentManager[] = [];
const tmpFiles: string[] = [];

afterEach(async () => {
	for (const am of managers.splice(0)) await am.disposeAll().catch(() => {});
	for (const f of tmpFiles.splice(0)) {
		try {
			rmSync(f, { force: true });
		} catch {
			/* 尽力清理 */
		}
	}
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 轮询等待条件成立（投递/drain 是异步链路，断言前需让出宏任务） */
async function until(
	fn: () => boolean,
	what: string,
	timeoutMs = 3000,
): Promise<void> {
	const start = Date.now();
	while (!fn()) {
		if (Date.now() - start > timeoutMs) throw new Error(`until 超时：${what}`);
		await sleep(5);
	}
}

/** 断言 promise 在时限内 settle，否则抛错（防回归把测试挂死） */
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

function deferred<T = void>() {
	let resolve!: (v: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

function newProjectStore() {
	const f = `/tmp/wa-pi-steer-race-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
	tmpFiles.push(f);
	return new ProjectStore(f);
}

test("[状态机] 引导空闲直发在途（auto-compact 前置 RPC 未回）时，同会话 prompt() 判忙排队而非直发", async () => {
	const projectStore = newProjectStore();
	const project = await projectStore.createProject({ name: "P", cwd: "/tmp" });
	const session = await projectStore.createSession({
		projectId: project.id,
		primaryAgent: "dev",
		title: "测试",
	});
	tmpFiles.push(pendingFile(session.id));
	const fakes: FakeSessionClient[] = [];
	const am = new AgentManager({
		projectStore,
		configStore: null,
		onEvent: () => {},
		createClientFn: fakeClientFactory(fakes),
	});
	managers.push(am);
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0]!;
	// 轮次起止由测试显式注入事件驱动
	fake.autoSettle = false;
	// 模拟 pi 刚起、get_session_stats 迟迟不回：_sendPromptNow 卡在 await _autoCompactIfNeeded
	const statsGate = deferred();
	let statsCalls = 0;
	fake.getSessionStats = async () => {
		statsCalls++;
		await statsGate.promise;
		return { contextUsage: undefined };
	};
	const handle = (am as any).sessions.get(session.id);

	// 引导：空闲直发，停在 auto-compact 的 RPC 上
	const steerP = am.steerMessage(session.id, STEER);
	await until(() => statsCalls === 1, "引导进入 auto-compact 等待");

	// 首条消息此刻到达：必须判忙排队，不能也去直发
	let promptSettled = false;
	const promptP = am.prompt(session.id, FIRST, { model: MODEL }).then(() => {
		promptSettled = true;
	});
	await until(() => statsCalls >= 2 || promptSettled, "prompt() 做出排队/直发决定");
	expect(handle.followUpList.map((e: any) => e.text)).toEqual([FIRST]);
	expect(promptSettled).toBe(true);

	// RPC 放行：只有引导真正发出
	statsGate.resolve();
	await settlesWithin(steerP, 2000, "引导直发");
	await promptP;
	expect(fake.prompted).toEqual([STEER]);
	expect(fake.promptStreamingBehaviors).toEqual(["steer"]);

	// 引导轮次结束 → 首条按序投递，不丢
	fake.emit({ type: "agent_start" });
	fake.emit({ type: "agent_settled" });
	await until(() => fake.prompted.length === 2, "首条消息 drain 投递");
	expect(fake.prompted).toEqual([STEER, FIRST]);
	// 账本在 RPC 应答后异步 ack（读→写几次磁盘 I/O），不能在 prompted 刚变 2 时就断言为空
	// （与下一用例的轮询写法一致；磁盘慢/负载高时一次性断言必输——本用例曾被记为时序抖动）
	const ledgerDeadline = Date.now() + 2000;
	while ((await listPending(session.id)).length > 0) {
		if (Date.now() > ledgerDeadline) throw new Error("首条投递后账本未清空");
		await sleep(5);
	}
});

/**
 * 冷启动中的 pi：start 门闸未开前所有 RPC 挂起（命令已写 stdin、进程未就绪）；
 * 门闸开后按 FIFO 应答。prompt 语义同真 pi：空闲即接受并进入 processing；
 * 处理中且不带 streamingBehavior 时拒 "Agent is already processing"。
 */
class ColdStartPi extends FakeSessionClient {
	processing = false;
	startGate = deferred();
	statsGate = deferred();
	statsCalls = 0;

	async start(): Promise<void> {
		await this.startGate.promise;
		this.started = true;
	}

	async getSessionStats(): Promise<any> {
		this.statsCalls++;
		await this.statsGate.promise;
		return { contextUsage: undefined };
	}

	async prompt(
		text: string,
		opts?: { images?: any[]; streamingBehavior?: "steer" | "followUp" },
	): Promise<void> {
		await this.startGate.promise;
		this.promptAttempts++;
		if (this.processing && !opts?.streamingBehavior) {
			throw new Error(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
		}
		this.prompted.push(text);
		this.promptImages.push(opts?.images ?? []);
		this.promptStreamingBehaviors.push(opts?.streamingBehavior);
		this.processing = true;
		// 轮次结束（agent_settled）由测试显式注入
		this.emit({ type: "agent_start" });
	}
}

test("[路由链路] 冷启动中发首条后立刻发引导：首条先交给 pi，引导以 steer 排队，均不丢", async () => {
	const projectStore = newProjectStore();
	const project = await projectStore.createProject({ name: "P", cwd: "/tmp" });
	const session = await projectStore.createSession({
		projectId: project.id,
		primaryAgent: "dev",
		title: "测试",
	});
	tmpFiles.push(pendingFile(session.id));
	const fakes: ColdStartPi[] = [];
	const broadcasts: any[] = [];
	let server: WSServer;
	const am = new AgentManager({
		projectStore,
		configStore: null,
		onEvent: (sessionId, projectId, agentName, event) =>
			server.broadcast({
				type: "sdk:event",
				projectId,
				sessionId,
				agentName,
				event: event as any,
			}),
		createClientFn: (o: RpcClientOpts) => {
			const fake = new ColdStartPi(o);
			fakes.push(fake);
			return fake as unknown as RpcClient;
		},
	});
	managers.push(am);
	server = new WSServer({
		projectStore,
		configStore: { getAgent: async () => ({ displayName: "dev" }) },
		agentManager: am,
	} as any);
	(server as any).broadcast = (e: any) => broadcasts.push(e);

	const ev = (e: Record<string, unknown>) =>
		({ sessionId: session.id, projectId: project.id, ...e }) as any;

	// ① 首条消息：路由只等会话登记，立刻进入 prompt()，停在 auto-compact 的 RPC 上（busy 已置位）
	const promptHttp = server.callApi(ev({ type: "agent:prompt", agentName: "dev", text: FIRST, model: MODEL }));
	await until(() => fakes.length === 1 && fakes[0]!.statsCalls === 1, "首条进入发送前检查");
	const fake = fakes[0]!;
	expect(fake.started).toBe(false);

	// ② 立刻 Ctrl+Enter 发引导：必须走 pi steer 排队（而非空闲直发反超）
	const steerHttp = server.callApi(ev({ type: "steer:message", text: STEER }));
	await until(() => fake.steered.length === 1, "引导交给 pi（steer 排队）");
	expect(fake.prompted).toEqual([]);

	// ③ 进程就绪 + RPC 放行：首条是唯一的 prompt，引导不作为独立消息发出
	fake.startGate.resolve();
	fake.statsGate.resolve();
	await settlesWithin(promptHttp, 2000, "首条路由返回");
	await settlesWithin(steerHttp, 2000, "引导路由返回");
	await until(() => fake.prompted.length === 1, "首条被 pi 接受");
	expect(fake.prompted).toEqual([FIRST]);
	expect(fake.promptAttempts).toBe(1);
	expect(fake.steered).toEqual([STEER]);
	const startFailed = broadcasts.filter(
		(e) => e.type === "error" && e.code === "session.agentStartFailed",
	);
	expect(startFailed).toEqual([]);
	// 账本两条（首条 + 引导）在 RPC 应答后异步 ack，等其清空
	const deadline = Date.now() + 2000;
	while ((await listPending(session.id)).length > 0) {
		if (Date.now() > deadline) throw new Error("账本未清空");
		await new Promise((r) => setTimeout(r, 5));
	}
});
