// host-delegation-run.test.ts — 宿主执行 runHostDelegations（任务 5）
//
// 验证 _sendPromptNow 接入的宿主预执行链路（am.prompt 带 delegations →
// runHostDelegations → delegateTool.execute → spawn）：
// - 多任务并行执行、进度事件（taskIndex 0/1）与结果消息（HostDelegationCustomMessage）形状；
// - 单任务失败不连坐、不抛错（details.subagents 状态 failed/completed，content 含两个块）；
// - attachRounds=1 时 spawn 收到的 promptText 以摘录开头、以任务原文结尾；
// - image 附件经 buildPromptContent 读取后随 spawn extra.images 发送；
// - 执行后 handle.pendingHostDelegations（FIFO 队列）追加结果，bridge ctx takeHostDelegation 从队首逐批取走；
// - subagentAborts 级联中止后 message.details.interrupted === true。
//
// 构造方式与 agent-manager-host-prompt.test.ts 相同：ProjectStore 临时文件 +
// FakeSessionClient 注入 createClientFn；subagent-runner 用 mock.module 假 spawn
// （bun 的 mock.module 进程级生效，delegate-tool.test.ts 已用 cache-bust 防御，互不干扰）。
import { test, expect, mock, beforeEach, afterEach } from "bun:test";
import { AgentManager } from "../agent-manager";
import { ProjectStore } from "../project-store";
import {
	FakeSessionClient,
	fakeClientFactory,
} from "../../tests/fixtures/fake-session-client";
import {
	WA_PI_DIR,
	HOST_DELEGATION_CUSTOM_TYPE,
} from "@wa-pi/shared";
import type { DelegationSpec } from "@wa-pi/shared";
import type { RpcClient, RpcClientOpts } from "../rpc-client";
import type { SubagentProgressEvent } from "@wa-pi/shared";
import { makeFakeMcpAdmin } from "../../tests/helpers/fake-mcp-admin";
import { pendingFile, listAll } from "../pending-messages";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MODEL = "anthropic/test-model";

// ─── 假 spawn：mock.module 替换 subagent-runner 的 runSubagentAgent ───
// 真实现经 cache-bust 动态 import 展开（保留 ABORT_TEXT 等其余导出，只换 runner）。
const REAL_RUNNER_SPEC = "../subagent-runner.ts?real=host-run";
type RunnerModule = typeof import("../subagent-runner");
const realRunnerModule = (await import(
	REAL_RUNNER_SPEC
)) as unknown as RunnerModule;

/** 捕获每次 runner 调用：config（模型等）、task（promptText）、opts（signal/images/onProgress） */
const runnerCalls: Array<{
	config: any;
	task: string;
	cwd: string;
	opts: any;
}> = [];
/** 每用例注入的 runner 行为：（调用序号, 调用记录）→ spawn 结果 */
let behaviorFor: (
	index: number,
	call: (typeof runnerCalls)[number],
) => Promise<{ text: string; isError: boolean; interrupted?: boolean }> =
	async () => ({ text: "ok", isError: false });

mock.module("../subagent-runner", () => ({
	...realRunnerModule,
	runSubagentAgent: async (
		config: any,
		task: string,
		cwd: string,
		opts: any,
	) => {
		const call = { config, task, cwd, opts };
		const index = runnerCalls.push(call) - 1;
		return behaviorFor(index, call);
	},
}));

const spec = (agent: string, task: string): DelegationSpec => ({
	agent,
	task,
	model: null,
	thinking: null,
	attachRounds: 0,
	attachments: [],
});

const managers: AgentManager[] = [];
const tmpFiles: string[] = [];

beforeEach(() => {
	runnerCalls.length = 0;
	behaviorFor = async () => ({ text: "ok", isError: false });
});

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

/** 轮询等待条件满足（委派执行在 prompt await 内，断言前需让出宏任务） */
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

/** 造测试项目 + 会话 + AgentManager（同 agent-manager-host-prompt.test.ts），
 *  另收集 onSubagentProgress 广播（进度断言用）并返回 handle。 */
async function setup() {
	const tmpFile = `/tmp/wa-pi-hd-run-${Date.now()}-${Math.random()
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
	const progress: Array<{
		sessionId: string;
		toolCallId: string;
		event: SubagentProgressEvent;
	}> = [];
	const am = new AgentManager({
		projectStore,
		configStore: null,
		onEvent: () => {},
		onSubagentProgress: (sessionId, toolCallId, event) => {
			progress.push({ sessionId, toolCallId, event });
		},
		// 假 McpAdmin：内置只读类型 spawn 前会枚举 MCP 工具（真实实现会起 `pi mcp list` 子进程）
		mcpAdmin: makeFakeMcpAdmin(),
		createClientFn: fakeClientFactory(fakes),
	});
	managers.push(am);
	await am.ensureStarted(project.id, "dev", session.id);
	const handle = (am as any).sessions.get(session.id);
	return { project, session, am, fake: fakes[0]!, handle, progress };
}

test("runHostDelegations：两任务并行执行，发 subagent:progress（taskIndex 0/1），返回 HostDelegationCustomMessage，details 与 delegations 对齐", async () => {
	const { session, am, fake, handle, progress } = await setup();
	// 屏障：两个 runner 都到齐才放行 → 证明并行（顺序执行时第 2 个到不了屏障前第 1 个已返回）
	let arrived = 0;
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	behaviorFor = async (_i, call) => {
		if (++arrived === 2) release();
		await gate;
		// runner 内部进度事件：验证 spawnFn onProgress → onSubagentProgress 转发
		call.opts.onProgress?.({
			agent: call.config.name,
			status: "running",
			output: "进行中",
			tools: [],
			elapsedMs: 3,
		});
		return { text: `${call.config.name} 结果`, isError: false };
	};
	const delegations = [spec("Explore", "任务一"), spec("Plan", "任务二")];
	await am.prompt(session.id, "已委派：Explore、Plan", {
		model: MODEL,
		delegationId: "host_par",
		delegations,
	});

	// 两任务都 spawn
	expect(runnerCalls).toHaveLength(2);
	// 初始进度：每任务一条 running（toolCallId=delegationId，taskIndex 0/1，elapsedMs=0）——
	// 修复 1 后单路发射：初始事件显式单发、runner 转发事件不再经槽位重复广播
	const initial = progress.filter(
		(p) => p.toolCallId === "host_par" && p.event.elapsedMs === 0,
	);
	expect(initial.map((p) => p.event.taskIndex).sort()).toEqual([0, 1]);
	// runner 转发的进度只到达一次（此前槽位+直发双发到 4 条）；taskIndex 由 spawnFn 注入
	const forwarded = progress.filter(
		(p) => p.toolCallId === "host_par" && p.event.output === "进行中",
	);
	expect(forwarded.map((p) => p.event.taskIndex).sort()).toEqual([0, 1]);

	// 结果消息形状：role=custom + 固定 customType + display + 时间戳
	const m = handle.pendingHostDelegations.at(-1);
	expect(m).toBeTruthy();
	expect(m.role).toBe("custom");
	expect(m.customType).toBe(HOST_DELEGATION_CUSTOM_TYPE);
	expect(m.display).toBe(true);
	expect(typeof m.timestamp).toBe("number");
	// 委派开始时刻（行头「委派时间」来源）：早于结果消息落盘时刻（子代理跑完才生成）
	expect(typeof m.details.startedAt).toBe("number");
	expect(m.details.startedAt!).toBeLessThanOrEqual(m.timestamp);
	// details 与 delegations 对齐
	expect(m.details.toolCallId).toBe("host_par");
	expect(m.details.delegations).toEqual(delegations);
	expect(m.details.interrupted).toBe(false);
	expect(m.details.subagents).toHaveLength(2);
	expect(m.details.subagents.every((s: any) => s.status === "completed")).toBe(
		true,
	);
	// content：结果文本构造（标题 + 每任务一行 + 结果块）
	expect(m.content).toContain("【委派结果】");
	expect(m.content).toContain("任务 1（Explore）：任务一");
	expect(m.content).toContain("任务 2（Plan）：任务二");
	expect(m.content).toContain("<subagent>");
	// 委派完成后主消息照发
	expect(fake.prompted).toContain("已委派：Explore、Plan");
});

test("一个任务失败一个成功：message.details.subagents 状态分别为 failed / completed，content 同时含两个 <subagent> 块，不抛错", async () => {
	const { session, am, handle } = await setup();
	// 按任务文本分配行为（并发下 spawn 到达顺序不确定，不能按序号）
	behaviorFor = async (_i, call) =>
		call.task.includes("会炸的")
			? { text: "炸了", isError: true }
			: { text: "成了", isError: false };
	// 不抛错：await 正常返回
	await am.prompt(session.id, "已委派：一好一坏", {
		model: MODEL,
		delegationId: "host_mix",
		delegations: [spec("Explore", "会炸的"), spec("Plan", "会成的")],
	});
	const m = handle.pendingHostDelegations.at(-1);
	expect(m).toBeTruthy();
	expect(m.details.subagents[0].status).toBe("failed");
	expect(m.details.subagents[1].status).toBe("completed");
	expect(m.details.interrupted).toBe(false);
	// content 同时含两个 <subagent> 块
	expect(m.content.match(/<subagent>/g)).toHaveLength(2);
	expect(m.content).toContain("炸了");
	expect(m.content).toContain("成了");
});

test("任务带 attachRounds=1：spawn 收到的 promptText 以 <父会话摘录 轮数=1> 开头且以任务原文结尾", async () => {
	const { session, am, handle } = await setup();
	// 种历史：handle.messages 是摘录来源（创建时全量拉取 + message_end 增量）
	handle.messages = [
		{ role: "user", content: "帮我看下登录页" },
		{
			role: "assistant",
			content: [{ type: "text", text: "好的，我看过了" }],
		},
	];
	behaviorFor = async () => ({ text: "ok", isError: false });
	await am.prompt(session.id, "已委派：Explore", {
		model: MODEL,
		delegationId: "host_excerpt",
		delegations: [{ ...spec("Explore", "探查登录问题"), attachRounds: 1 }],
	});
	expect(runnerCalls).toHaveLength(1);
	const promptText = runnerCalls[0]!.task;
	expect(promptText.startsWith("<父会话摘录 轮数=1>")).toBe(true);
	expect(promptText.endsWith("探查登录问题")).toBe(true);
	// 摘录内容包含历史轮
	expect(promptText).toContain("【用户】帮我看下登录页");
	expect(promptText).toContain("【助手】好的，我看过了");
});

test("任务带 attachRounds=1：摘录与前端复制按钮同口径——不含「调用 …」工具统计行、含轮末最终回复", async () => {
	const { session, am, handle } = await setup();
	// 种历史：一轮里两条 assistant（过程说明 + 工具调用 → 工具结果 → 最终回复），复现 2026-12-04 的实际会话形态
	handle.messages = [
		{ role: "user", content: "继续" },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "内部思考" },
				{ type: "text", text: "先看现场" },
				{ type: "toolCall", id: "c1", name: "bash", arguments: {} },
			],
		},
		{ role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "巨大输出".repeat(500) }], isError: false },
		{ role: "assistant", content: [{ type: "text", text: "## 实现已完成\n验收证据齐全" }] },
	];
	behaviorFor = async () => ({ text: "ok", isError: false });
	await am.prompt(session.id, "已委派：Explore", {
		model: MODEL,
		delegationId: "host_excerpt_same_as_copy",
		delegations: [{ ...spec("Explore", "探查登录问题"), attachRounds: 1 }],
	});
	expect(runnerCalls).toHaveLength(1);
	const promptText = runnerCalls[0]!.task;
	const excerpt = promptText.slice(0, promptText.indexOf("</父会话摘录>"));
	expect(excerpt).toContain("【用户】继续");
	expect(excerpt).toContain("【助手】先看现场\n\n## 实现已完成\n验收证据齐全");
	expect(excerpt).not.toContain("调用 bash");
	expect(excerpt).not.toContain("内部思考");
	expect(excerpt).not.toContain("巨大输出");
});

test("任务带 image 附件：spawn 收到 extra.images 长度为 1（经 buildPromptContent）", async () => {
	const { session, am } = await setup();
	// 真实小图：readImageContent 按扩展名识别 mime 后内联 base64
	const png = join(
		WA_PI_DIR,
		`tmp-hd-img-${Date.now()}-${Math.random().toString(36).slice(2)}.png`,
	);
	writeFileSync(png, Buffer.from("89504e470d0a1a0a", "hex"));
	tmpFiles.push(png);
	behaviorFor = async () => ({ text: "ok", isError: false });
	await am.prompt(session.id, "已委派：Explore", {
		model: MODEL,
		delegationId: "host_img",
		delegations: [
			{
				...spec("Explore", "看这张图"),
				attachments: [
					{ kind: "image", name: "截图", path: png, size: 8 },
				],
			},
		],
	});
	expect(runnerCalls).toHaveLength(1);
	expect(runnerCalls[0]!.opts.images).toHaveLength(1);
	expect(runnerCalls[0]!.opts.images[0].type).toBe("image");
	expect(runnerCalls[0]!.opts.images[0].mimeType).toBe("image/png");
});

test("执行后 handle.pendingHostDelegations 追加返回的消息；takeHostDelegation(toolCallId) 从队首取走后为空", async () => {
	const { session, am, handle } = await setup();
	const { getBridgeSession } = await import("../bridge-registry");
	behaviorFor = async () => ({ text: "ok", isError: false });
	await am.prompt(session.id, "已委派：Explore", {
		model: MODEL,
		delegationId: "host_take",
		delegations: [spec("Explore", "任务")],
	});
	const m = handle.pendingHostDelegations.at(-1);
	expect(m).toBeTruthy();
	expect(m.details.toolCallId).toBe("host_take");
	// bridge ctx 一次性取走（id 匹配）
	const ctx = getBridgeSession(session.id)!;
	expect(ctx.takeHostDelegation).toBeTypeOf("function");
	const taken = ctx.takeHostDelegation!("host_take");
	expect(taken).toBe(m);
	// 取走后置空；再取返回 null
	expect(handle.pendingHostDelegations).toHaveLength(0);
	expect(ctx.takeHostDelegation!("host_take")).toBeNull();
	// id 不匹配：不清空、返回 null
	behaviorFor = async () => ({ text: "ok", isError: false });
	await am.prompt(session.id, "再委派一次", {
		model: MODEL,
		delegationId: "host_take2",
		delegations: [spec("Explore", "任务二")],
	});
	expect(handle.pendingHostDelegations.at(-1)).toBeTruthy();
	expect(ctx.takeHostDelegation!("别的id")).toBeNull();
	expect(handle.pendingHostDelegations.at(-1)?.details.toolCallId).toBe("host_take2");
});

test("两条 pending 依序取尽（P-K1 FIFO）：上批未取走时下批 push 追加不覆盖；队首逐批取、id 不匹配队首不动队列", async () => {
	const { session, am, handle } = await setup();
	const { getBridgeSession } = await import("../bridge-registry");
	behaviorFor = async () => ({ text: "ok", isError: false });
	// 批次 1：扩展未取走（模拟 before_agent_start 的 fetch 失败），结果留在队列
	await am.prompt(session.id, "已委派：批次一", {
		model: MODEL,
		delegationId: "host_q1",
		delegations: [spec("Explore", "任务一")],
	});
	// 批次 2：仍未取走——push 追加，批次 1 不被覆盖丢失
	await am.prompt(session.id, "已委派：批次二", {
		model: MODEL,
		delegationId: "host_q2",
		delegations: [spec("Explore", "任务二")],
	});
	expect(handle.pendingHostDelegations.map((m: any) => m.details.toolCallId)).toEqual([
		"host_q1",
		"host_q2",
	]);
	const ctx = getBridgeSession(session.id)!;
	// FIFO：先取队首（批次 1）
	const first = ctx.takeHostDelegation!("host_q1");
	expect(first?.details.toolCallId).toBe("host_q1");
	expect(handle.pendingHostDelegations.map((m: any) => m.details.toolCallId)).toEqual([
		"host_q2",
	]);
	// 再取批次 2，取尽后返回 null
	const second = ctx.takeHostDelegation!("host_q2");
	expect(second?.details.toolCallId).toBe("host_q2");
	expect(handle.pendingHostDelegations).toHaveLength(0);
	expect(ctx.takeHostDelegation!()).toBeNull();
	// 新批次入队后：id 与队首不匹配 → 返回 null 且不动队列
	behaviorFor = async () => ({ text: "ok", isError: false });
	await am.prompt(session.id, "已委派：批次三", {
		model: MODEL,
		delegationId: "host_q3",
		delegations: [spec("Explore", "任务三")],
	});
	expect(ctx.takeHostDelegation!("不是队首id")).toBeNull();
	expect(handle.pendingHostDelegations.map((m: any) => m.details.toolCallId)).toEqual([
		"host_q3",
	]);
});

test("子代理进程异常退出（runner catch 兑底）不触发主回合中止：批次 interrupted 但用户未停止", async () => {
	const { session, am, fake, handle } = await setup();
	// 模拟 runner catch 兑底路径（探活/settle 超时、子代理进程提前退出）：
	// 返回 interrupted=true 但不是用户中止（controller 未触发，无 abort 级联）
	behaviorFor = async () => ({
		text: "子代理进程提前退出",
		isError: true,
		interrupted: true,
	});
	await am.prompt(session.id, "已委派：会崩的任务", {
		model: MODEL,
		delegationId: "host_crash",
		delegations: [spec("Explore", "会崩")],
	});
	// 批次 interrupted=true（消息形状不变，失败不连坐）
	expect(handle.pendingHostDelegations.at(-1)?.details.interrupted).toBe(true);
	// 用户未停止：不调 abort、主回合不被中止（LLM 照常基于结果继续）
	expect(fake.aborts).toBe(0);
});

test("委派预执行期间用户点停止：子代理 interrupted、主 prompt 仍发出、随后主回合被 abort", async () => {
	const { session, am, fake, handle } = await setup();
	// runner 挂起等中止信号（模拟长委派）
	let wake!: () => void;
	const hang = new Promise<void>((r) => (wake = r));
	behaviorFor = async (_i, call) => {
		await hang;
		return { text: "已中止", isError: false, interrupted: true };
	};
	const promptPromise = am
		.prompt(session.id, "已委派：慢任务", {
			model: MODEL,
			delegationId: "host_stop",
			delegations: [spec("Explore", "长任务")],
		})
		.catch((err) => err);
	// 等 runner 到位 → 用户点停止（走真实 abort()：全表 abort + 主 abort RPC + 结算清位）
	await until(() => runnerCalls.length === 1);
	await am.abort(session.id);
	wake();
	await promptPromise;
	// 子代理 interrupted、结果消息已挂（卡片可见）
	expect(handle.pendingHostDelegations.at(-1)?.details.interrupted).toBe(true);
	// 主 prompt 仍被调用（用户消息与结果落盘 + pi 扩展 before_agent_start 投递，任务 6 机制）
	expect(fake.prompted).toContain("已委派：慢任务");
	// 随后主回合被中止：委派窗口的 abort()（1 次）+ prompt 后的主回合 abort（第 2 次）
	expect(fake.aborts).toBeGreaterThanOrEqual(2);
});

test("中止：注册到 subagentAborts 的 AbortController 触发后，message.details.interrupted === true", async () => {
	const { session, am, handle } = await setup();
	// runner 挂起等中止信号
	let wake!: () => void;
	const hang = new Promise<void>((r) => (wake = r));
	behaviorFor = async (_i, call) => {
		await hang;
		// 收到中止后优雅返回（对齐 runSubagentAgent 中止路径的返回形状）
		expect(call.opts.signal.aborted).toBe(true);
		return { text: "已中止", isError: false, interrupted: true };
	};
	const promptPromise = am
		.prompt(session.id, "已委派：慢任务", {
			model: MODEL,
			delegationId: "host_abort",
			delegations: [spec("Explore", "长任务")],
		})
		.catch((err) => err);
	// 等 runner 到位 → 级联中止（照 abort() 的做法：对全表 abort）
	await until(() => runnerCalls.length === 1);
	for (const c of [...handle.subagentAborts]) c.abort();
	wake();
	await promptPromise;
	const m = handle.pendingHostDelegations.at(-1);
	expect(m).toBeTruthy();
	expect(m.details.interrupted).toBe(true);
	expect(m.details.subagents[0].status).toBe("interrupted");
	// 自己登记的 controller 已从表里移除
	expect([...handle.subagentAborts]).toHaveLength(0);
});

test("client.prompt 失败：本批结果从 FIFO 移除（不产孤儿卡片），WAL 条目保留待重投", async () => {
	const { session, am, fake, handle } = await setup();
	behaviorFor = async () => ({ text: "ok", isError: false });
	// 注入 prompt 失败：委派预执行成功（结果已 push FIFO）后 client.prompt 抛错
	fake.nextPromptError = new Error("rpc 写失败（模拟网络闪断）");
	let err: unknown;
	try {
		await am.prompt(session.id, "已委派：投递会失败的批次", {
			model: MODEL,
			delegationId: "host_promptfail",
			delegations: [spec("Explore", "任务")],
		});
	} catch (e) {
		err = e;
	}
	// 错误向上传播（前端回滚乐观行依赖该信号）
	expect(err).toBeInstanceOf(Error);
	// runner 已真实执行过（委派确实跑完了）
	expect(runnerCalls).toHaveLength(1);
	// 本批结果已被移除：队列空，下一次任意回合不会把它落盘成「孤儿卡片」
	expect(handle.pendingHostDelegations).toHaveLength(0);
	// busy 已复位（无孤儿思考态）
	expect(handle.busy).toBe(false);
	// WAL 条目保留：与崩溃恢复语义一致，重启后 drain 幂等重投重做委派
	const all = await listAll(session.id);
	expect(all).toHaveLength(1);
	expect(all[0].delegationId).toBe("host_promptfail");
});

test("client.prompt 失败只移除本批：更早批次因取值失败残留的不受影响，继续等后续投递", async () => {
	const { session, am, fake, handle } = await setup();
	const { getBridgeSession } = await import("../bridge-registry");
	// 批次 1：执行成功且未被扩展取走（模拟 before_agent_start 取值失败），结果留在队列
	behaviorFor = async () => ({ text: "ok", isError: false });
	await am.prompt(session.id, "已委派：批次一（残留）", {
		model: MODEL,
		delegationId: "host_res1",
		delegations: [spec("Explore", "任务一")],
	});
	// 不清队列，直接断言批次 1 在队
	expect(handle.pendingHostDelegations.map((m: any) => m.details.toolCallId)).toEqual(["host_res1"]);
	// 批次 2：push 后 client.prompt 失败
	fake.nextPromptError = new Error("rpc 写失败");
	await am
		.prompt(session.id, "已委派：批次二（失败）", {
			model: MODEL,
			delegationId: "host_res2",
			delegations: [spec("Explore", "任务二")],
		})
		.catch(() => {});
	// 只有本批（host_res2）被移除，批次 1 不被连坐
	expect(
		handle.pendingHostDelegations.map((m: any) => m.details.toolCallId),
	).toEqual(["host_res1"]);
	// 残留批次仍可被扩展按 id 正常取走
	const ctx = getBridgeSession(session.id)!;
	const taken = ctx.takeHostDelegation!("host_res1");
	expect(taken?.details.toolCallId).toBe("host_res1");
	expect(handle.pendingHostDelegations).toHaveLength(0);
});
