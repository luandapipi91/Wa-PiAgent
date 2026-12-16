// prompt-cold-start-order.test.ts — 冷启动期间发消息的顺序根治（2026-12-16 事故后续）
//
// 事故：新会话首条消息走 agent:prompt 路由，被 await ensureStarted() 挡住 8.2s；期间 Ctrl+Enter
// 发的引导拿到提前登记的 handle 走空闲直发，命令先写进 pi，pi 按写入顺序处理 → 引导反超、
// 首条被拒。方案 A 已让首条不丢（排队到引导轮之后），本文件锁定根治后的契约：
//   ① 路由只等"会话登记"（毫秒级）就把消息交给会话，不再等完整启动；
//   ② prompt() 一进入即占"准备中"，引导/立即入口视其为忙 → 走 pi steer 排队（pi 在下一轮
//      开头注入），不空闲直发；
//   ③ 启动补发只接管"无主"的账本条目，已在 steerList/followUpList/投递中的不重投；
//   ④ 准备期间用户停止/清空 → 放弃发送（与旧路由"版本不符即跳过"语义一致）。
import { test, expect, afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { AgentManager } from "../src/agent-manager";
import { ProjectStore } from "../src/project-store";
import { WSServer } from "../src/ws-server";
import type { RpcClient, RpcClientOpts } from "../src/rpc-client";
import { listAll as listPending, pendingFile } from "../src/pending-messages";
import { makeFakeMcpAdmin } from "./helpers/fake-mcp-admin";
import { FakeSessionClient } from "./fixtures/fake-session-client";

const MODEL = "order/test-model";
const FIRST = "帮我按照 #path:./x 出一份分析报告";
const STEER = "html 格式";

const managers: AgentManager[] = [];
const tmpFiles: string[] = [];
afterEach(async () => {
	for (const am of managers.splice(0)) await am.disposeAll().catch(() => {});
	for (const f of tmpFiles.splice(0)) rmSync(f, { force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
	const start = Date.now();
	while (!fn()) {
		if (Date.now() - start > timeoutMs) throw new Error(`until 超时：${what}`);
		await sleep(5);
	}
}
/** 轮询等待异步条件成立（如账本清空） */
async function untilAsync(fn: () => Promise<boolean>, what: string, timeoutMs = 3000): Promise<void> {
	const start = Date.now();
	while (!(await fn())) {
		if (Date.now() - start > timeoutMs) throw new Error(`untilAsync 超时：${what}`);
		await sleep(5);
	}
}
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

/** 门闸式假 pi：start/setModel/getSessionStats 各自门闸，未开前 RPC 挂起（模拟 pi 初始化中）。
 *  prompt 语义同真 pi：处理中且无 streamingBehavior 即拒；接受后若 pi 侧有排队引导，
 *  像真 pi 一样发 queue_update{steering:[]}（引导已在本轮开头注入）。轮次结束由测试注入 agent_settled。 */
class GatedPi extends FakeSessionClient {
	processing = false;
	startGate = deferred();
	modelGate = deferred();
	statsGate = deferred();
	steeringConsumed = false;
	/** setModel 调用次数（门闸前同步计数：用例据此确认 prompt() 已停在 set_model RPC 上） */
	setModelCalls = 0;

	async start(): Promise<void> {
		await this.startGate.promise;
		this.started = true;
	}
	async setModel(provider: string, modelId: string): Promise<any> {
		this.setModelCalls++;
		await this.modelGate.promise;
		this.models.push({ provider, modelId });
		return this.modelToReturn;
	}
	async setThinkingLevel(level: string): Promise<void> {
		await this.modelGate.promise;
		this.thinkingLevels.push(level);
	}
	async getSessionStats(): Promise<any> {
		await this.statsGate.promise;
		return { contextUsage: undefined };
	}
	async prompt(
		text: string,
		opts?: { images?: any[]; streamingBehavior?: "steer" | "followUp" },
	): Promise<void> {
		await this.modelGate.promise;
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
		this.emit({ type: "agent_start" });
		if (this.steered.length > 0 && !this.steeringConsumed) {
			this.steeringConsumed = true;
			this.emit({ type: "queue_update", steering: [], followUp: [] });
		}
	}
	/** 命令写入即记录（真 pi 的 stdin 写入是立即的，应答才等初始化） */
	async steer(text: string): Promise<void> {
		this.steered.push(text);
		await this.startGate.promise;
	}
	/** 结束当前轮次（真 pi 的 agent_end + agent_settled） */
	settle() {
		this.processing = false;
		this.emit({ type: "agent_end" });
		this.emit({ type: "agent_settled" });
	}
}

function newProjectStore() {
	const f = `/tmp/wa-pi-prompt-order-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
	tmpFiles.push(f);
	return new ProjectStore(f);
}

/** 热会话：进程已就绪、各门闸已开；用例按需用 modelGate/statsGate 重新制造"RPC 未回"窗口 */
async function setupWarm() {
	const projectStore = newProjectStore();
	const project = await projectStore.createProject({ name: "P", cwd: "/tmp" });
	const session = await projectStore.createSession({ projectId: project.id, primaryAgent: "dev", title: "测试" });
	tmpFiles.push(pendingFile(session.id));
	const fakes: GatedPi[] = [];
	const am = new AgentManager({
		projectStore,
		configStore: null,
		onEvent: () => {},
		createClientFn: (o: RpcClientOpts) => {
			const fake = new GatedPi(o);
			fakes.push(fake);
			return fake as unknown as RpcClient;
		},
	});
	managers.push(am);
	// 门闸在 createClientFn 之后才存在：先触发启动、等到假 pi 创建再开闸
	const ready = am.ensureStarted(project.id, "dev", session.id);
	await until(() => fakes.length === 1, "假 pi 创建");
	fakes[0]!.startGate.resolve();
	await ready;
	const f = fakes[0]!;
	f.autoSettle = false;
	f.modelGate.resolve();
	f.statsGate.resolve();
	return { project, session, am, fake: f, handle: (am as any).sessions.get(session.id) };
}

/** 冷启动：进程门闸未开，由路由触发 ensureStarted */
async function setupCold() {
	const projectStore = newProjectStore();
	const project = await projectStore.createProject({ name: "P", cwd: "/tmp" });
	const session = await projectStore.createSession({ projectId: project.id, primaryAgent: "dev", title: "测试" });
	tmpFiles.push(pendingFile(session.id));
	const fakes: GatedPi[] = [];
	const broadcasts: any[] = [];
	let server: WSServer;
	const am = new AgentManager({
		projectStore,
		configStore: null,
		mcpAdmin: makeFakeMcpAdmin(),
		onEvent: (sessionId, projectId, agentName, event) =>
			server.broadcast({ type: "sdk:event", projectId, sessionId, agentName, event: event as any }),
		createClientFn: (o: RpcClientOpts) => {
			const fake = new GatedPi(o);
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
	// 保留真实 broadcast（agent_start 拦截器「启动即中止」在其中），同时收集帧供断言
	const realBroadcast = server.broadcast.bind(server);
	(server as any).broadcast = (e: any) => {
		broadcasts.push(e);
		realBroadcast(e);
	};
	const ev = (e: Record<string, unknown>) =>
		({ sessionId: session.id, projectId: project.id, agentName: "dev", ...e }) as any;
	/** 模拟 pi 初始化完成：所有门闸放行 */
	const initDone = () => {
		const f = fakes[0]!;
		f.startGate.resolve();
		f.modelGate.resolve();
		f.statsGate.resolve();
	};
	return { project, session, am, server, broadcasts, ev, initDone, fakes };
}

const errorFrames = (b: any[]) => b.filter((e) => e.type === "error");

test("[状态机] prompt() 准备中（卡在 set_model RPC）：引导走 pi steer 排队，不空闲直发", async () => {
	const { session, am, fake, handle } = await setupWarm();
	// 重新关上 modelGate：prompt() 会停在 await setModel
	const gate = deferred();
	fake.modelGate = gate;
	const promptP = am.prompt(session.id, FIRST, { model: MODEL });
	await until(() => fake.setModelCalls === 1, "prompt() 停在 set_model RPC");

	await settlesWithin(am.steerMessage(session.id, STEER), 1000, "引导入队");

	expect(fake.prompted).toEqual([]);
	expect(fake.steered).toEqual([STEER]);
	expect(handle.steerList.map((e: any) => e.text)).toEqual([STEER]);

	gate.resolve();
	await promptP;
	expect(fake.prompted).toEqual([FIRST]);
});

test("[状态机] prompt() 准备中点「立即」：按引导排队，不中止、不直发", async () => {
	const { session, am, fake, handle } = await setupWarm();
	const gate = deferred();
	fake.modelGate = gate;
	const promptP = am.prompt(session.id, FIRST, { model: MODEL });
	await until(() => fake.setModelCalls === 1, "prompt() 停在 set_model RPC");

	await settlesWithin(am.steerImmediate(session.id, STEER), 1000, "立即");

	expect(fake.aborts).toBe(0);
	expect(fake.prompted).toEqual([]);
	expect(fake.steered).toEqual([STEER]);

	gate.resolve();
	await promptP;
	expect(fake.prompted).toEqual([FIRST]);
});

test("[状态机] 准备期间用户停止：放弃发送、账本清空；进入时已有轮次在跑则不受影响", async () => {
	const { session, am, fake, handle } = await setupWarm();

	// 场景 A：空闲时发消息，准备期间点停止 → 不发送
	const gateA = deferred();
	fake.modelGate = gateA;
	const pA = am.prompt(session.id, FIRST, { model: MODEL });
	await until(() => fake.setModelCalls === 1, "A 停在 set_model RPC");
	await am.abort(session.id);
	gateA.resolve();
	await pA;
	expect(fake.prompted).toEqual([]);
	expect(await listPending(session.id)).toEqual([]);
	expect(handle.busy).toBe(false);

	// 场景 B（对照）：已有轮次在跑时发消息，准备期间点停止 → 维持旧行为（停止后照常发出）
	fake.modelGate = deferred();
	const gateB = fake.modelGate;
	fake.emit({ type: "agent_start" }); // 上一轮在跑（busy=true）
	expect(handle.busy).toBe(true);
	const pB = am.prompt(session.id, "第二条", { model: MODEL });
	await until(() => fake.setModelCalls === 2, "B 停在 set_model RPC");
	await am.abort(session.id);
	gateB.resolve();
	await pB;
	expect(fake.prompted).toEqual(["第二条"]);
});

test("[路由链路] 冷启动中发首条后立刻引导：pi 收到的唯一 prompt 是首条，引导只以 steer 排队，无重复、账本清空", async () => {
	const { session, am, server, broadcasts, ev, initDone, fakes } = await setupCold();
	const promptHttp = server.callApi(ev({ type: "agent:prompt", text: FIRST, model: MODEL }));
	await until(() => fakes.length === 1 && !!(am as any).sessions.get(session.id), "会话登记（进程未就绪）");
	const fake = fakes[0]!;
	expect(fake.started).toBe(false);

	const steerHttp = server.callApi(ev({ type: "steer:message", text: STEER }));
	// 引导必须在 pi 初始化完成前就已交给 pi（命令写入顺序 = 发送顺序）
	await until(() => fake.steered.length === 1 || fake.promptAttempts > 0, "引导交给 pi");
	expect(fake.steered).toEqual([STEER]);

	initDone();
	await settlesWithin(promptHttp, 3000, "首条路由返回");
	await settlesWithin(steerHttp, 3000, "引导路由返回");
	await until(() => fake.prompted.length >= 1, "首条被 pi 接受");

	expect(fake.prompted).toEqual([FIRST]);
	expect(fake.promptAttempts).toBe(1);
	expect(fake.steered).toEqual([STEER]);
	expect(errorFrames(broadcasts)).toEqual([]);

	// 引导已被注入本轮、账本两条均已确认；轮次结束不得再补发任何消息
	await until(() => fake.steeringConsumed, "引导在本轮开头注入");
	await untilAsync(async () => (await listPending(session.id)).length === 0, "账本清空");
	fake.settle();
	await sleep(200);
	expect(fake.prompted).toEqual([FIRST]);
	expect(fake.promptAttempts).toBe(1);
});

test("[路由链路] 冷启动中点停止：首条不发出、不报错、账本为空", async () => {
	const { session, am, server, broadcasts, ev, initDone, fakes } = await setupCold();
	const promptHttp = server.callApi(ev({ type: "agent:prompt", text: FIRST, model: MODEL }));
	await until(() => fakes.length === 1 && !!(am as any).sessions.get(session.id), "会话登记");
	const abortHttp = server.callApi(ev({ type: "agent:abort" }));
	initDone();
	await settlesWithin(promptHttp, 3000, "首条路由返回");
	await settlesWithin(abortHttp, 3000, "停止路由返回");
	await sleep(300);
	expect(fakes[0]!.prompted).toEqual([]);
	expect(errorFrames(broadcasts)).toEqual([]);
	expect(await listPending(session.id)).toEqual([]);
});

test("[路由链路] 冷启动中点停止后再发一条：新消息的轮次不被上一条的「启动即中止」误停", async () => {
	const { session, am, server, broadcasts, ev, initDone, fakes } = await setupCold();
	const promptHttp1 = server.callApi(ev({ type: "agent:prompt", text: FIRST, model: MODEL }));
	await until(() => fakes.length === 1 && !!(am as any).sessions.get(session.id), "会话登记");
	const abortHttp = server.callApi(ev({ type: "agent:abort" }));
	initDone();
	await settlesWithin(promptHttp1, 3000, "首条路由返回");
	await settlesWithin(abortHttp, 3000, "停止路由返回");
	const fake = fakes[0]!;
	await sleep(200);
	expect(fake.prompted).toEqual([]); // 首条在准备期被停止：未发出
	const abortsAfterStop = fake.aborts;

	// 用户接着发第二条：这一轮必须正常跑起来
	const promptHttp2 = server.callApi(ev({ type: "agent:prompt", text: "第二条", model: MODEL }));
	await settlesWithin(promptHttp2, 3000, "第二条路由返回");
	await until(() => fake.prompted.length === 1, "第二条被 pi 接受");
	await sleep(200);
	expect(fake.prompted).toEqual(["第二条"]);
	expect(fake.aborts).toBe(abortsAfterStop); // 没有多出一次「启动即中止」
	expect(errorFrames(broadcasts)).toEqual([]);
});

test("[状态机] 准备中/发送中的会话 isActive=true，空闲 false（前端据此保留思考态）", async () => {
	const { session, am, fake } = await setupWarm();
	expect(am.isSessionActive(session.id, false)).toBe(false);
	const gate = deferred();
	fake.modelGate = gate;
	const promptP = am.prompt(session.id, FIRST, { model: MODEL });
	await until(() => fake.setModelCalls === 1, "prompt() 停在 set_model RPC");
	expect(am.isSessionActive(session.id, false)).toBe(true);
	gate.resolve();
	await promptP;
	expect(am.isSessionActive(session.id, false)).toBe(true); // 已发出、轮次进行中
	fake.settle();
	expect(am.isSessionActive(session.id, false)).toBe(false);
});

test("[状态机] 会话已登记但创建流程未结束：ensureRegistered 立即返回 handle，不被创建流程的收尾误拒", async () => {
	const { project, session, am, fakes } = await setupCold();
	const starting = am.ensureStarted(project.id, "dev", session.id).catch(() => {});
	await until(() => fakes.length === 1 && !!(am as any).sessions.get(session.id), "会话登记");
	expect(fakes[0]!.started).toBe(false); // 创建流程仍挂在 client.start()
	let handle: unknown;
	await settlesWithin(
		am.ensureRegistered(session.id).then((h) => {
			handle = h;
		}),
		200,
		"ensureRegistered",
	);
	expect(handle).toBe((am as any).sessions.get(session.id));
	fakes[0]!.startGate.resolve();
	await starting;
});
