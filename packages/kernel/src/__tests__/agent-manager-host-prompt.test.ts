// agent-manager-host-prompt.test.ts — prompt 链路透传 @ 委派批次 + 请求校验（任务 4 透传 + 任务 5 接入执行）
//
// 验证 delegationId/delegations 在三条路径上不丢：
// 1. 空闲直发：prompt → _sendPromptNow 收到 host 参数（第 6 参），WAL ack 时机不变；
// 2. busy 排队：进 followUpList 的条目保留 delegationId/delegations，WAL 同步保留；
// 3. handle 缺失（冷启动）：只做结构校验后入 WAL，进程 ready 后 drain 读回委派批次重投。
// 以及名单校验 validateHostDelegations（与 delegate 工具 makeCanInvoke 同一谓词）：
// 不在名单的 agent 以中文文案拒绝（带「第 N 项」），结构错误/合法请求各归其位。
// 任务 5 起 _sendPromptNow 会真正执行委派批次：subagent-runner 用 mock.module 假 spawn
// （不真正 spawn 子进程；delegate-tool.test.ts 已用 cache-bust 防御此进程级 mock）。
//
// 构造方式与 tests/agent-manager-pending.test.ts 相同：ProjectStore 临时文件 +
// FakeSessionClient 注入 createClientFn。configStore=null → askTo 名单为空，
// 仅内置 subagent 类型（general-purpose/Explore/Plan）可调起，正好隔离名单校验。
import { test, expect, afterEach, mock } from "bun:test";
import { AgentManager } from "../agent-manager";
import { ProjectStore } from "../project-store";
import {
	FakeSessionClient,
	fakeClientFactory,
} from "../../tests/fixtures/fake-session-client";
import { WA_PI_DIR } from "@wa-pi/shared";
import type { DelegationSpec } from "@wa-pi/shared";
import type { RpcClient, RpcClientOpts } from "../rpc-client";
import { listAll, pendingFile } from "../pending-messages";
import { KernelError } from "../kernel-error";
import { makeFakeMcpAdmin } from "../../tests/helpers/fake-mcp-admin";
import { rmSync } from "node:fs";
import { join } from "node:path";

// 假 spawn：任务 5 起委派批次在 prompt 前预执行，不真正 spawn 子代理进程
mock.module("../subagent-runner", () => ({
	runSubagentAgent: async () => ({ text: "ok", isError: false }),
}));

const MODEL = "anthropic/test-model";

/** 内置类型 Explore 的合法委派批次（名单校验应通过） */
const EXPLORE: DelegationSpec[] = [
	{
		agent: "Explore",
		task: "探查代码结构",
		model: null,
		thinking: null,
		attachRounds: 0,
		attachments: [],
	},
];
/** 不在名单（非内置、askTo 为空）的委派批次 */
const GHOST: DelegationSpec[] = [
	{
		agent: "GhostAgent",
		task: "t",
		model: null,
		thinking: null,
		attachRounds: 0,
		attachments: [],
	},
];

const managers: AgentManager[] = [];
const tmpFiles: string[] = [];

afterEach(async () => {
	for (const am of managers.splice(0)) await am.disposeAll().catch(() => {});
	for (const f of tmpFiles.splice(0)) {
		try {
			rmSync(f, { force: true });
		} catch {
			// 尽力清理，失败不阻断
		}
	}
});

/** 轮询等待条件满足（drain/重投是异步链路，断言前需让出宏任务） */
async function until(
	fn: () => boolean | Promise<boolean>,
	timeoutMs = 2000,
): Promise<void> {
	const start = Date.now();
	while (!(await fn())) {
		if (Date.now() - start > timeoutMs) throw new Error("until 超时");
		await new Promise((r) => setTimeout(r, 5));
	}
}

/** 慢启动工厂：client.start 延迟 ms 毫秒（模拟冷启动进行中，handle 未就绪） */
function slowStartFactory(fakes: FakeSessionClient[], ms: number) {
	return (o: RpcClientOpts) => {
		const fake = new FakeSessionClient(o);
		fake.start = async () => {
			await new Promise((r) => setTimeout(r, ms));
		};
		fakes.push(fake);
		return fake as unknown as RpcClient;
	};
}

interface SetupOpts {
	/** client.start 延迟毫秒数：设置时不 await ensureStarted（冷启动进行中） */
	startDelayMs?: number;
}

/** 造测试项目 + 会话实体 + 注入 fake client 的 AgentManager（同 agent-manager-pending.test.ts） */
async function setup(opts: SetupOpts = {}) {
	const tmpFile = `/tmp/wa-pi-am-host-prompt-${Date.now()}-${Math.random()
		.toString(36)
		.slice(2)}.json`;
	tmpFiles.push(tmpFile);
	const projectStore = new ProjectStore(tmpFile);
	const project = await projectStore.createProject({
		name: "测试",
		cwd: "/tmp",
	});
	const session = await projectStore.createSession({
		projectId: project.id,
		primaryAgent: "dev",
		title: "测试",
	});
	tmpFiles.push(join(WA_PI_DIR, "tmp", "sysprompts", `${session.id}.md`));
	tmpFiles.push(pendingFile(session.id));

	const fakes: FakeSessionClient[] = [];
	const am = new AgentManager({
		projectStore,
		configStore: null,
		onEvent: () => {},
		// 假 McpAdmin：任务 5 起委派批次会预执行，内置只读类型 spawn 前枚举 MCP 工具
		//（真实实现会起 `pi mcp list` 子进程，不关心 MCP 的测试照 helper 注释注入假实现）
		mcpAdmin: makeFakeMcpAdmin(),
		createClientFn: opts.startDelayMs
			? slowStartFactory(fakes, opts.startDelayMs)
			: fakeClientFactory(fakes),
	});
	managers.push(am);
	if (opts.startDelayMs) {
		// 冷启动进行中（不等待，handle 尚未就绪）
		am.ensureStarted(project.id, "dev", session.id).catch(() => {});
		return { project, session, am, fakes, fake: undefined };
	}
	await am.ensureStarted(project.id, "dev", session.id);
	return { project, session, am, fakes, fake: fakes[0] };
}

test("prompt 携带 delegations：空闲时 _sendPromptNow 收到 host 参数，WAL 条目含 delegations", async () => {
	const { session, am, fake } = await setup();
	expect(fake).toBeTruthy();
	// 窥探 _sendPromptNow 的第 6 参（host）：记录后透传原实现，不改变真实链路
	const calls: unknown[][] = [];
	const original = (am as any)._sendPromptNow.bind(am);
	(am as any)._sendPromptNow = async (...args: unknown[]) => {
		calls.push(args);
		return original(...args);
	};
	await am.prompt(session.id, "已委派：Explore", {
		model: MODEL,
		delegationId: "host_1",
		delegations: EXPLORE,
	});
	// 空闲直发：_sendPromptNow 收到 host（delegationId + delegations 原样透传）
	expect(calls).toHaveLength(1);
	const host = calls[0]![5] as
		| { delegationId: string; delegations: DelegationSpec[] }
		| undefined;
	expect(host?.delegationId).toBe("host_1");
	expect(host?.delegations?.[0].agent).toBe("Explore");
	// 投递成功（client.prompt 返回后 ack），WAL 清空——ack 时机不变
	expect(fake!.prompted).toContain("已委派：Explore");
	expect(await listAll(session.id)).toHaveLength(0);
});

test("prompt 携带 delegations 且 busy：进 followUpList 的条目保留 delegationId/delegations", async () => {
	const { session, am, fake } = await setup();
	expect(fake).toBeTruthy();
	// 窥探 _sendPromptNow 第 6 参（host）：覆盖 busy → settle 触发 drain 的透传链路
	const calls: unknown[][] = [];
	const original = (am as any)._sendPromptNow.bind(am);
	(am as any)._sendPromptNow = async (...args: unknown[]) => {
		calls.push(args);
		return original(...args);
	};
	fake!.autoSettle = false; // 不 settle → 保持 busy，第二条消息走排队
	await am.prompt(session.id, "占用中的第一条", { model: MODEL });
	await am.prompt(session.id, "已委派：Explore", {
		model: MODEL,
		delegationId: "host_2",
		delegations: EXPLORE,
	});
	// busy → followUpList 条目保留委派字段（settled 后 drain 读回传 _sendPromptNow）
	const handle = (am as any).sessions.get(session.id);
	expect(handle.followUpList).toHaveLength(1);
	expect(handle.followUpList[0].delegationId).toBe("host_2");
	expect(handle.followUpList[0].delegations?.[0].agent).toBe("Explore");
	// WAL 同步保留委派字段（投递前的磁盘账本）
	const entry = (await listAll(session.id)).find(
		(e) => e.text === "已委派：Explore",
	);
	expect(entry?.delegationId).toBe("host_2");
	expect(entry?.delegations?.[0].agent).toBe("Explore");

	// settle 触发 drain：排队条目读回，第 6 参收到 host（委派批次随 drain 透传）
	fake!.emit({ type: "agent_settled" });
	await until(() => fake!.prompted.includes("已委派：Explore"));
	const drainCall = calls.find((c) => c[2] === "已委派：Explore")!;
	expect(drainCall[5]).toEqual({ delegationId: "host_2", delegations: EXPLORE });
	// 投递成功（RPC resolve 后 ack），WAL 清空
	await until(async () => (await listAll(session.id)).length === 0);
});

test("handle 缺失走 WAL：入队条目含 delegations（冷启动排队不丢卡片）", async () => {
	const { project, session, am, fakes } = await setup({ startDelayMs: 80 });
	// 窥探 _sendPromptNow 第 6 参（host）：覆盖进程 ready 后 pending 重投的透传链路。
	// handle 缺失分支本身不调 _sendPromptNow，先装不产生多余记录；
	// 冷启动仍在 startDelayMs 窗口内，spy 能捕获到后续 drain。
	const calls: unknown[][] = [];
	const original = (am as any)._sendPromptNow.bind(am);
	(am as any)._sendPromptNow = async (...args: unknown[]) => {
		calls.push(args);
		return original(...args);
	};
	await am.prompt(session.id, "已委派：Explore", {
		model: MODEL,
		delegationId: "host_3",
		delegations: EXPLORE,
	});
	const all = await listAll(session.id);
	expect(all).toHaveLength(1);
	expect(all[0].delegationId).toBe("host_3");
	expect(all[0].delegations?.[0].agent).toBe("Explore");

	// 进程 ready 后 drain 重投：委派批次随条目读回，第 6 参收到 host（任务 4 只透传）
	await am.ensureStarted(project.id, "dev", session.id);
	const fake = fakes[0]!;
	await until(() => fake.prompted.includes("已委派：Explore"));
	const redelivery = calls.find((c) => c[2] === "已委派：Explore")!;
	expect(redelivery[5]).toEqual({
		delegationId: "host_3",
		delegations: EXPLORE,
	});
	// 投递成功（RPC resolve 后 ack），WAL 清空
	await until(async () => (await listAll(session.id)).length === 0);
});

test("prompt 携带不在名单的 delegations → 抛 session.delegationsInvalid（detail 带「第 1 项」）", async () => {
	const { session, am, fake } = await setup();
	let err: any;
	try {
		await am.prompt(session.id, "已委派：GhostAgent", {
			model: MODEL,
			delegationId: "host_4",
			delegations: GHOST,
		});
	} catch (e) {
		err = e;
	}
	expect(err).toBeInstanceOf(KernelError);
	expect(err.code).toBe("session.delegationsInvalid");
	expect(err.detail).toContain("第 1 项");
	expect(err.detail).toContain("GhostAgent");
	// 未入 WAL、未投递
	expect(await listAll(session.id)).toHaveLength(0);
	expect(fake!.prompted).toHaveLength(0);
});

test("名单校验按项定位：第 1 项合法、第 2 项越权 → detail 带「第 2 项」", async () => {
	const { session, am } = await setup();
	let err: any;
	try {
		await am.prompt(session.id, "已委派：Explore + GhostAgent", {
			model: MODEL,
			delegationId: "host_5",
			delegations: [...EXPLORE, ...GHOST],
		});
	} catch (e) {
		err = e;
	}
	expect(err?.code).toBe("session.delegationsInvalid");
	expect(err?.detail).toContain("第 2 项");
});

test("handle 缺失（冷启动）只做结构校验：不在名单的 agent 照常入 WAL（名单校验留到执行时）", async () => {
	const { session, am } = await setup({ startDelayMs: 80 });
	await am.prompt(session.id, "已委派：GhostAgent", {
		model: MODEL,
		delegationId: "host_6",
		delegations: GHOST,
	});
	// 此刻无 handle.canInvokeAgent → 名单不拦，条目落 WAL
	const all = await listAll(session.id);
	expect(all).toHaveLength(1);
	expect(all[0].delegations?.[0].agent).toBe("GhostAgent");
});

test("validateHostDelegations：无委派/合法名单返回 null；结构错误返回文案；handle 缺失跳过名单", async () => {
	const { session, am } = await setup();
	// 无委派批次 = 普通消息，合法
	expect(am.validateHostDelegations(session.id, undefined, undefined)).toBeNull();
	// Explore 是内置 subagent 类型，空 askTo 下也可调起
	expect(am.validateHostDelegations(session.id, "h1", EXPLORE)).toBeNull();
	// 名单越权：带「第 N 项」的中文文案
	const bad = am.validateHostDelegations(session.id, "h2", GHOST);
	expect(bad).toContain("第 1 项");
	expect(bad).toContain("GhostAgent");
	// 结构错误（delegations 非数组）直接返回 shared 校验文案
	const structural = am.validateHostDelegations(session.id, "h3", "not-array");
	expect(structural).toContain("delegations 必须是数组");
	// handle 缺失（不存在的 sessionId）：跳过名单校验，仅结构校验
	expect(am.validateHostDelegations("no-such-session", "h4", GHOST)).toBeNull();
});
