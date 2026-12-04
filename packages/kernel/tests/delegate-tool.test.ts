// delegate 关系网调起工具单测：
// - makeDelegateTool：tasks 数组（1..6）、allowlist 逐任务校验（越权不 spawn）+ 并发派发与聚合
// - buildDelegateRoster：可用子智能体总览段（内置+命名统一列表）
// - makeSpawnFn：spawn 闭包工厂（resolveConfig → runSubagentAgent）
import { test, expect, mock } from "bun:test";
import {
	makeDelegateTool,
	buildDelegateRoster,
	makeSpawnFn,
	MAX_SUBAGENT_CONCURRENCY,
} from "../src/delegate-tool";
import type { SubagentDetails } from "@wa-pi/shared";
import type { SpawnTelemetryInput } from "../src/subagent-telemetry";
import { jsonlPath } from "../src/subagent-instance-store";
import { join } from "node:path";

const FAKE_PI = join(import.meta.dir, "fixtures", "fake-pi.ts");

// cache-bust：agent-manager-subagent-overrides.test.ts 用 mock.module 全局 mock 了
// "../src/subagent-runner"（bun 的 mock.module 进程级生效且无法撤销）。
// makeSpawnFn 内部 import 的 runSubagentAgent 会命中该 mock，导致真实跑通用例失效。
// 这里用查询串动态 import 拿真实实现，经 makeSpawnFn 的注入项传入以绕过污染。
const REAL_RUNNER_SPEC = "../src/subagent-runner.ts?real=1";
type RunnerModule = typeof import("../src/subagent-runner");
const { runSubagentAgent: realRunSubagentAgent } = (await import(
	REAL_RUNNER_SPEC
)) as RunnerModule;

const SID = "s-delegate-tool-test";

/** 从返回文本里取某个任务的 agentId（agentId 随机生成，逐块取避免多项串位） */
function agentIdAt(text: string, index: number): string {
	const m = new RegExp(
		`<index>${index}</index><agent_id>([^<]*)</agent_id>`,
	).exec(text);
	if (!m) throw new Error(`找不到 index=${index} 的 agent_id：${text}`);
	return m[1]!;
}

/** 从返回文本里取某个任务的 <subagent> 块（逐块断言 status / 正文，避免多项串位） */
function blockAt(text: string, index: number): string {
	const m = new RegExp(
		`<subagent><index>${index}</index>[\\s\\S]*?</subagent>`,
	).exec(text);
	if (!m) throw new Error(`找不到 index=${index} 的 subagent 块：${text}`);
	return m[0]!;
}

const askTo = [
	{ name: "代码审查", description: "评审改动" },
	{ name: "质量验收", description: "测试与验收" },
];

test("delegate: 越权调起返回错误且不 spawn", async () => {
	const spawn = mock(async () => ({ text: "ok", isError: false }));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc1", { tasks: [{ agent: "陌生人", task: "hi" }] });
	expect(res.isError).toBe(true);
	expect(res.content[0].text).toContain("不在可调起列表");
	expect(res.content[0].text).toContain("代码审查、质量验收");
	expect(spawn).not.toHaveBeenCalled();
});

test("delegate: 合法调起透传结果", async () => {
	const spawn = mock(async (agent: string, task: string) => ({
		text: `${agent}完成:${task}`,
		isError: false,
	}));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc2", {
		tasks: [{ agent: "代码审查", task: "review diff" }],
	});
	expect(res.isError).toBe(false);
	// XML 定稿形状（规格 §7）：agentId 随机，取回后逐字断言整块
	const agentId = agentIdAt(res.content[0].text, 0);
	expect(res.content[0].text).toBe(
		`<subagent><index>0</index><agent_id>${agentId}</agent_id><type>代码审查</type>` +
			"<status>completed</status><elapsed>0s</elapsed><tokens>?</tokens><resumed>false</resumed>" +
			`<transcript>${jsonlPath(SID, agentId)}</transcript><result>\n代码审查完成:review diff\n</result></subagent>`,
	);
	// details.subagents[]：前端唯一数据来源（单任务一条，无 toolStats 时为 undefined）
	expect(res.details).toMatchObject({
		subagents: [
			{
				taskIndex: 0,
				agentId,
				// 与返回块 <transcript> 同源：前端据此做入口门控，不解析文本
				jsonlPath: jsonlPath(SID, agentId),
				agent: "代码审查",
				subagentType: "代码审查",
				resumed: false,
				status: "completed",
				interrupted: false,
			},
		],
		interrupted: false,
	});
	// toolCallId（第三参）、taskIndex（第四参）、转录路径（第五参）都透传给 spawn
	expect(spawn).toHaveBeenCalledWith(
		"代码审查",
		"review diff",
		"tc2",
		0,
		jsonlPath(SID, agentId),
	);
});

test("delegate: tasks[].thinking 透传给 spawn 第 6 参（思考强度按次覆盖）", async () => {
	const spawn = mock(async () => ({ text: "ok", isError: false }));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-think", {
		tasks: [{ agent: "Explore", task: "search code", thinking: "max" }],
	});
	expect(res.isError).toBe(false);
	expect(spawn).toHaveBeenCalledWith(
		"Explore",
		"search code",
		"tc-think",
		0,
		expect.any(String),
		"max",
	);
});

test("delegate: 透传 spawn 的失败结果（isError 原样带出）", async () => {
	const spawn = mock(async () => ({ text: "子智能体执行失败", isError: true }));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc3", {
		tasks: [{ agent: "质量验收", task: "跑测试" }],
	});
	expect(res.isError).toBe(true);
	const text = res.content[0].text;
	expect(text).toContain("<type>质量验收</type><status>failed</status>");
	expect(text).toContain("<result>\n子智能体执行失败\n</result>");
});

test("buildDelegateRoster: 紧凑列表格式（一行一智能体，无 XML 标签）", () => {
	const r = buildDelegateRoster([], {}, "/agents");
	expect(r).toContain("## Available Subagents");
	expect(r).toContain("- Explore：");
	expect(r).toContain("- Plan：");
	expect(r).toContain("- general-purpose：");
	expect(r).not.toContain("<subagents>");
	expect(r).not.toContain("<agent>");
});

test("buildDelegateRoster: 不再输出定义文件路径（元数据瘦身）", () => {
	const r = buildDelegateRoster([], {}, "/agents");
	expect(r).not.toContain("<location>");
	expect(r).not.toContain("/agents/Explore.md");
});

test("buildDelegateRoster: 内置类型 hints 内联在行内", () => {
	const r = buildDelegateRoster(
		[],
		{
			Explore: {
				whenToDelegate: "跨多文件探索",
				whenNotTo: "needle query",
				benefit: "省上下文",
			},
		},
		"/agents",
	);
	expect(r).toContain("- Explore：");
	expect(r).toContain("何时派：跨多文件探索");
	expect(r).toContain("不派：needle query");
	expect(r).toContain("收益：省上下文");
	expect(r).not.toContain("<whenToDelegate>");
});

test("buildDelegateRoster: 命名智能体与内置类型统一列表（格式一致）", () => {
	const r = buildDelegateRoster(
		[
			{
				name: "代码审查",
				description: "评审改动",
				delegationHints: {
					whenToDelegate: "代码需评审",
					benefit: "结构化反馈",
				},
			},
		],
		{},
		"/agents",
	);
	expect(r).toContain("- 代码审查：评审改动；何时派：代码需评审；收益：结构化反馈");
	// 内置类型也在（统一列表，不分类）
	expect(r).toContain("- Explore：");
});

test("buildDelegateRoster: 无 hints 的命名智能体只给名称+简介", () => {
	const r = buildDelegateRoster(
		[{ name: "测试员", description: "写测试", delegationHints: undefined }],
		{},
		"/agents",
	);
	expect(r).toContain("- 测试员：写测试");
	// 无 hints 时不应出现委派提示字段
	expect(r).not.toContain("何时派：");
});

test("makeDelegateTool 描述为纯功能说明（不含智能体列表/hints）", () => {
	const spawn = mock(async () => ({ text: "ok", isError: false }));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	// 不含具体智能体信息（已移到系统提示词）
	expect(tool.description).not.toContain("Explore");
	expect(tool.description).not.toContain("代码审查");
	expect(tool.description).not.toContain("何时委派");
});

// ---- 内置 subagent 类型名（general-purpose / Explore / Plan）allowlist 放行 ----

test("delegate: 内置类型名 general-purpose 放行（绕过 askTo 名单）", async () => {
	const spawn = mock(async (agent: string, task: string) => ({
		text: `${agent}:${task}`,
		isError: false,
	}));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-gp", {
		tasks: [{ agent: "general-purpose", task: "do something" }],
	});
	expect(res.isError).toBe(false);
	expect(res.content[0].text).toContain(
		"<type>general-purpose</type><status>completed</status>",
	);
	expect(res.content[0].text).toContain(
		"<result>\ngeneral-purpose:do something\n</result>",
	);
	expect(spawn).toHaveBeenCalledWith(
		"general-purpose",
		"do something",
		"tc-gp",
		0,
		expect.any(String),
	);
});

test("delegate: 内置类型名 Explore 放行（大小写敏感）", async () => {
	const spawn = mock(async (agent: string, task: string) => ({
		text: `${agent}:${task}`,
		isError: false,
	}));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-ex", {
		tasks: [{ agent: "Explore", task: "search code" }],
	});
	expect(res.isError).toBe(false);
	expect(spawn).toHaveBeenCalledWith("Explore", "search code", "tc-ex", 0, expect.any(String));
});

test("delegate: 内置类型名 Plan 放行（绕过 askTo 名单）", async () => {
	const spawn = mock(async (agent: string, task: string) => ({
		text: `${agent}:${task}`,
		isError: false,
	}));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-plan", {
		tasks: [{ agent: "Plan", task: "design plan" }],
	});
	expect(res.isError).toBe(false);
	expect(spawn).toHaveBeenCalledWith("Plan", "design plan", "tc-plan", 0, expect.any(String));
});

test("delegate: 大小写错误（explore 而非 Explore）不放行", async () => {
	const spawn = mock(async () => ({ text: "ok", isError: false }));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-lower", {
		tasks: [{ agent: "explore", task: "x" }],
	});
	expect(res.isError).toBe(true);
	expect(res.content[0].text).toContain("不在可调起列表");
	expect(spawn).not.toHaveBeenCalled();
});

test("delegate: 错误信息列出可调起名单 + 内置类型", async () => {
	const spawn = mock(async () => ({ text: "ok", isError: false }));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-err", { tasks: [{ agent: "陌生人", task: "x" }] });
	expect(res.content[0].text).toContain("代码审查");
	expect(res.content[0].text).toContain("质量验收");
	expect(res.content[0].text).toContain("general-purpose");
	expect(res.content[0].text).toContain("Explore");
});

test("delegate: 中文别名（通用子智能体）放行并归一化为英文 name 传给 spawn", async () => {
	const spawn = mock(async (agent: string, task: string) => ({
		text: `${agent}:${task}`,
		isError: false,
	}));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-cn", {
		tasks: [{ agent: "通用子智能体", task: "做某事" }],
	});
	expect(res.isError).toBe(false);
	expect(spawn).toHaveBeenCalledWith(
		"general-purpose",
		"做某事",
		"tc-cn",
		0,
		expect.any(String),
	);
});

test("delegate: 中文别名（探索子智能体）归一化为 Explore", async () => {
	const spawn = mock(async (agent: string, task: string) => ({
		text: `${agent}:${task}`,
		isError: false,
	}));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-cn-ex", {
		tasks: [{ agent: "探索子智能体", task: "搜代码" }],
	});
	expect(res.isError).toBe(false);
	expect(spawn).toHaveBeenCalledWith("Explore", "搜代码", "tc-cn-ex", 0, expect.any(String));
});

test("delegate: 内置类型名也放行（每个 task 独立校验）", async () => {
	const spawn = mock(async (agent: string, task: string) => ({
		text: `${agent}:${task}`,
		isError: false,
	}));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-fleet", {
		tasks: [
			{ agent: "Explore", task: "search A" },
			{ agent: "代码审查", task: "review B" },
			{ agent: "general-purpose", task: "general task" },
		],
	});
	expect(res.isError).toBe(false);
	expect(res.content[0].text).toContain("Explore:search A");
	expect(res.content[0].text).toContain("代码审查:review B");
	expect(res.content[0].text).toContain("general-purpose:general task");
	expect(spawn).toHaveBeenCalledTimes(3);
});

test("delegate: 内置类型 + 越权 agent 混合时越权项报错但其它项正常", async () => {
	const spawn = mock(async (agent: string, _task: string) => ({
		text: `${agent}:ok`,
		isError: false,
	}));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-fleet-mix", {
		tasks: [
			{ agent: "Explore", task: "search" },
			{ agent: "陌生人", task: "x" },
		],
	});
	expect(res.isError).toBe(true);
	expect(res.content[0].text).toContain("Explore:ok");
	expect(res.content[0].text).toContain("陌生人");
	expect(res.content[0].text).toContain("不在可调起列表");
	expect(spawn).toHaveBeenCalledTimes(1);
});

test("delegate: 并发执行多个合法任务，结果按输入顺序聚合", async () => {
	const spawn = mock(async (agent: string, task: string) => ({
		text: `[${agent}] done: ${task}`,
		isError: false,
	}));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc4", {
		tasks: [
			{ agent: "代码审查", task: "review a" },
			{ agent: "质量验收", task: "test b" },
		],
	});
	expect(res.isError).toBe(false);
	expect(res.content[0].text).toContain("[代码审查] done: review a");
	expect(res.content[0].text).toContain("[质量验收] done: test b");
	expect(spawn).toHaveBeenCalledTimes(2);
});

test("delegate: 单个任务失败不影响其他任务，聚合标记 isError", async () => {
	const spawn = mock(async (agent: string, _task: string) => {
		if (agent === "代码审查") return { text: "评审通过", isError: false };
		return { text: "测试失败", isError: true };
	});
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc5", {
		tasks: [
			{ agent: "代码审查", task: "review" },
			{ agent: "质量验收", task: "test" },
		],
	});
	expect(res.isError).toBe(true);
	expect(res.content[0].text).toContain("评审通过");
	expect(res.content[0].text).toContain("测试失败");
});

test("delegate: 越权 agent 跳过 spawn，单项返回错误文本", async () => {
	const spawn = mock(async () => ({ text: "ok", isError: false }));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	// 两个越权任务：都不 spawn，各自返回错误文本
	const res = await tool.execute("tc6", {
		tasks: [
			{ agent: "陌生人", task: "x" },
			{ agent: "陌生人2", task: "y" },
		],
	});
	expect(res.isError).toBe(true);
	expect(res.content[0].text).toContain("不在可调起列表");
	expect(spawn).not.toHaveBeenCalled();
});

test("delegate: 空任务数组被拒（tasks 需 1..上限）", async () => {
	const spawn = mock(async () => ({ text: "ok", isError: false }));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc7", { tasks: [] });
	expect(res.isError).toBe(true);
	// 文案要点：给出合法区间与当前项数（拒绝而非排队）
	expect(res.content[0].text).toContain(
		`tasks 需要 1..${MAX_SUBAGENT_CONCURRENCY} 项（当前 0 项）`,
	);
	expect(res.details).toEqual({ error: "delegate_task_count_invalid" });
	// 拒绝在派发前发生：不得启动任何子智能体
	expect(spawn).not.toHaveBeenCalled();
});

test("delegate: tasks 缺失/非数组按 0 项拒绝（不抛 TypeError，错误经文本传达）", async () => {
	const spawn = mock(async () => ({ text: "ok", isError: false }));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	// 入参来自模型/外部：tasks 缺失时不得抛异常（否则经 bridge catch 变成不可读文本）
	const missing = await tool.execute("tc-missing", {} as { tasks: [] });
	expect(missing.isError).toBe(true);
	expect(missing.content[0].text).toContain(
		`tasks 需要 1..${MAX_SUBAGENT_CONCURRENCY} 项（当前 0 项）`,
	);
	expect(missing.details).toEqual({ error: "delegate_task_count_invalid" });
	// 非数组（如旧双工具形状的字符串入参）同样按 0 项拒绝
	const notArray = await tool.execute("tc-not-array", {
		tasks: "delegate",
	} as unknown as { tasks: [] });
	expect(notArray.isError).toBe(true);
	expect(notArray.details).toEqual({ error: "delegate_task_count_invalid" });
	// 拒绝在派发前发生：不得启动任何子智能体
	expect(spawn).not.toHaveBeenCalled();
});

test("delegate: 超过并发上限时拒绝执行（拒绝而非排队）", async () => {
	const spawn = mock(async () => ({ text: "ok", isError: false }));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-over", {
		tasks: Array.from({ length: MAX_SUBAGENT_CONCURRENCY + 1 }, (_, i) => ({
			agent: "质量验收",
			task: `task${i}`,
		})),
	});
	expect(res.isError).toBe(true);
	// 文案要点：给出合法区间与当前项数（拒绝而非排队，不排队等位）
	expect(res.content[0].text).toContain(
		`tasks 需要 1..${MAX_SUBAGENT_CONCURRENCY} 项（当前 ${MAX_SUBAGENT_CONCURRENCY + 1} 项）`,
	);
	expect(res.details).toEqual({ error: "delegate_task_count_invalid" });
	// 拒绝在派发前发生：不得启动任何子智能体
	expect(spawn).not.toHaveBeenCalled();
});

test("delegate: 任务数正好等于并发上限时正常执行（边界不误杀）", async () => {
	const spawn = mock(async (_agent: string, task: string) => ({
		text: `${task}完成`,
		isError: false,
	}));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-boundary", {
		tasks: Array.from({ length: MAX_SUBAGENT_CONCURRENCY }, (_, i) => ({
			agent: "质量验收",
			task: `task${i}`,
		})),
	});
	expect(res.isError).toBe(false);
	expect(spawn).toHaveBeenCalledTimes(MAX_SUBAGENT_CONCURRENCY);
	expect(res.content[0].text).toContain(`task${MAX_SUBAGENT_CONCURRENCY - 1}完成`);
});

test("delegate: 各子代理 toolStats 落在 details.subagents（完成态持久化统计）", async () => {
	const spawn = mock(async (agent: string) => ({
		text: `[${agent}] done`,
		isError: false,
		toolStats:
			agent === "代码审查"
				? { total: 3, done: 2, error: 1, running: 0 }
				: { total: 1, done: 1, error: 0, running: 0 },
	}));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-stats", {
		tasks: [
			{ agent: "代码审查", task: "review" },
			{ agent: "质量验收", task: "test" },
		],
	});
	expect(res.isError).toBe(false);
	// 新契约：details.subagents 逐条带 toolStats（前端按 taskIndex 取行统计）
	const details = res.details as SubagentDetails;
	expect(details.subagents.map((s) => s.taskIndex)).toEqual([0, 1]);
	expect(details.subagents.map((s) => s.toolStats)).toEqual([
		{ total: 3, done: 2, error: 1, running: 0 },
		{ total: 1, done: 1, error: 0, running: 0 },
	]);
	expect(details.interrupted).toBe(false);
});

// ---- makeSpawnFn 测试 ----

test("makeSpawnFn: resolveConfig 返回 null → 错误文本", async () => {
	const resolveConfig = mock(async () => null);
	const spawn = makeSpawnFn({ resolveConfig, cwd: "/tmp" });
	const result = await spawn("unknown-agent", "task", "tc-null");
	expect(result.isError).toBe(true);
	expect(result.text).toContain("配置未找到");
	expect(result.text).toContain("unknown-agent");
	// elapsedMs: 0 便于返回块渲染 <elapsed>0s</elapsed>（没跑过，不能缺省成随机值）
	expect(result.elapsedMs).toBe(0);
});

test("makeSpawnFn: resolveConfig 成功 → 经 fake-pi 确定性跑通并回传结果", async () => {
	const resolveConfig = mock(async () => ({
		name: "test-agent",
		description: "test desc",
		systemPrompt: "you are a test agent",
		model: null,
		thinking: null,
		tools: [],
		skills: [],
	}));
	const spawn = makeSpawnFn({
		resolveConfig,
		cwd: "/tmp",
		runnerOpts: { cliPath: FAKE_PI, runtime: process.execPath },
		runSubagentAgent: realRunSubagentAgent,
	});
	const result = await spawn("test-agent", "task", "tc-ok");
	// 走链契约：makeSpawnFn 把调用级覆盖作为 task 参数传给 resolveConfig（缺省 null=不覆盖）
	expect(resolveConfig).toHaveBeenCalledWith("test-agent", {
		model: null,
		thinking: null,
	});
	expect(result.isError).toBe(false);
	expect(result.text).toContain("回声:task");
	// fake-pi 支持 get_session_stats → usage 透传
	expect(result.usage?.tokens.output).toBe(250);
});

test("makeSpawnFn: onProgress 回调正确绑定", async () => {
	const progressEvents: any[] = [];
	const receivedToolCallIds: string[] = [];
	// onProgress 新签名：(toolCallId, event)
	const onProgress = mock((tcId: string, event: any) => {
		receivedToolCallIds.push(tcId);
		progressEvents.push(event);
	});
	const resolveConfig = mock(async () => ({
		name: "test-agent",
		description: "test desc",
		systemPrompt: "you are a test agent",
		model: null,
		thinking: null,
		tools: [],
		skills: [],
	}));
	const spawn = makeSpawnFn({
		resolveConfig,
		cwd: "/tmp",
		onProgress,
		runnerOpts: { cliPath: FAKE_PI, runtime: process.execPath },
		runSubagentAgent: realRunSubagentAgent,
	});
	await spawn("test-agent", "task", "tc-prog");
	// fake-pi 有 text_delta → 至少一个 running 事件，结尾一个 done
	expect(progressEvents.some((e) => e.status === "running")).toBe(true);
	expect(progressEvents.at(-1)?.status).toBe("done");
	// 所有进度帧都带上同一个 toolCallId
	expect(receivedToolCallIds.every((id) => id === "tc-prog")).toBe(true);
	expect(receivedToolCallIds.length).toBeGreaterThan(0);
});

test("MAX_SUBAGENT_CONCURRENCY 为 6（控制内存：6 子代理 × ~300MB 约 1.8GB，可接受）", () => {
	expect(MAX_SUBAGENT_CONCURRENCY).toBe(6);
});

test("delegate 的描述包含任务数区间与并发上限（防文案/数值脱节回归）", () => {
	const spawn = async () => ({ text: "", isError: false });
	const tool = makeDelegateTool({ askTo: [], spawn, sessionId: SID });
	expect(tool.description).toContain(`1..${MAX_SUBAGENT_CONCURRENCY}`);
	// 合并后文案以「1..6 项…超出拒绝不排队」表达上限语义（不再写作「上限 6」）
	expect(tool.description).toContain("超出拒绝不排队");
});

// ---- onSpawnComplete 遥测回调 ----

test("makeSpawnFn: resolveConfig 为 null 时 onSpawnComplete 记录失败派发", async () => {
	const resolveConfig = mock(async () => null);
	const onSpawnComplete = mock((_input: SpawnTelemetryInput) => {});
	const spawn = makeSpawnFn({ resolveConfig, cwd: "/tmp", onSpawnComplete });
	await spawn("unknown-agent", "任务X", "tc-telemetry");
	expect(onSpawnComplete).toHaveBeenCalledTimes(1);
	const input = onSpawnComplete.mock.calls[0]![0]!;
	expect(input.agent).toBe("unknown-agent");
	expect(input.task).toBe("任务X");
	expect(input.isError).toBe(true);
	expect(input.returnText).toContain("配置未找到");
});

// ---- provider-extension 自愈：派发前确保子智能体所需的 provider slug 已被 extension 覆盖 ----

test("makeSpawnFn: model 含 provider slug 时派发前调用 ensureExtension(slug) 自愈", async () => {
	const resolveConfig = mock(async () => ({
		name: "test-agent",
		description: "test desc",
		systemPrompt: "you are a test agent",
		// 形如 provider/model，/ 前为子智能体所需 provider slug
		model: "deepseek/deepseek-v4-pro",
		thinking: null,
		tools: [],
		skills: [],
	}));
	const ensureExtension = mock(async (_slug?: string) => {});
	const spawn = makeSpawnFn({
		resolveConfig,
		cwd: "/tmp",
		ensureExtension,
		runnerOpts: { cliPath: FAKE_PI, runtime: process.execPath },
		runSubagentAgent: realRunSubagentAgent,
	});
	await spawn("test-agent", "task", "tc-slug");
	expect(ensureExtension).toHaveBeenCalledTimes(1);
	// 传入的 slug 应从 model 解析出 deepseek
	expect(ensureExtension).toHaveBeenCalledWith("deepseek");
});

test("makeSpawnFn: model 为 null（跟随主模型）时 ensureExtension 以 undefined 调用", async () => {
	const resolveConfig = mock(async () => ({
		name: "test-agent",
		description: "test desc",
		systemPrompt: "you are a test agent",
		model: null,
		thinking: null,
		tools: [],
		skills: [],
	}));
	const ensureExtension = mock(async (_slug?: string) => {});
	const spawn = makeSpawnFn({
		resolveConfig,
		cwd: "/tmp",
		ensureExtension,
		runnerOpts: { cliPath: FAKE_PI, runtime: process.execPath },
		runSubagentAgent: realRunSubagentAgent,
	});
	await spawn("test-agent", "task", "tc-null-model");
	expect(ensureExtension).toHaveBeenCalledTimes(1);
	// 无具体 slug 时仍调用（让 agent-manager 决定是否重生），但参数为 undefined
	expect(ensureExtension).toHaveBeenCalledWith(undefined);
});

test("makeSpawnFn: 未注入 ensureExtension 时不报错（向后兼容）", async () => {
	const resolveConfig = mock(async () => ({
		name: "test-agent",
		description: "test desc",
		systemPrompt: "you are a test agent",
		model: "deepseek/deepseek-v4-pro",
		thinking: null,
		tools: [],
		skills: [],
	}));
	// 不传 ensureExtension：不应抛错，应正常派发
	const spawn = makeSpawnFn({
		resolveConfig,
		cwd: "/tmp",
		runnerOpts: { cliPath: FAKE_PI, runtime: process.execPath },
		runSubagentAgent: realRunSubagentAgent,
	});
	const result = await spawn("test-agent", "task", "tc-noext");
	expect(result.isError).toBe(false);
});

// ---- Task 3: toolCallId 透传到 spawn 与 onProgress（前端 DelegateCard 靠它定位卡片）----

test("makeSpawnFn 的 onProgress 回调能收到 toolCallId", async () => {
	const toolCallId = "tc-test-001";
	const received: Array<{ tcId: string; agent: string }> = [];
	const spawnFn = makeSpawnFn({
		resolveConfig: async () => ({
			name: "test-agent",
			description: "",
			systemPrompt: "",
			model: null,
			thinking: null,
			tools: [],
			skills: [],
		}),
		cwd: "/tmp",
		// 注入假的 runSubagentAgent：立即触发一次 onProgress 再返回
		runSubagentAgent: (async (
			_config: any,
			_task: string,
			_cwd: string,
			opts: any,
		) => {
			opts?.onProgress?.({
				agent: "test-agent",
				status: "running",
				output: "hi",
				tools: [],
				elapsedMs: 1,
			});
			return { text: "done", isError: false, elapsedMs: 1 };
		}) as any,
		onProgress: (tcId, event) => received.push({ tcId, agent: event.agent }),
	});
	// spawnFn 现在接受第三个参数 toolCallId
	await spawnFn("test-agent", "do something", toolCallId);
	expect(received).toEqual([{ tcId: toolCallId, agent: "test-agent" }]);
});

test("makeDelegateTool execute 把 toolCallId 透传给 spawn", async () => {
	let spawnCalledWith: string | undefined;
	const tool = makeDelegateTool({
		sessionId: SID,
		askTo: [],
		spawn: async (_agent, _task, toolCallId) => {
			spawnCalledWith = toolCallId;
			return { text: "ok", isError: false };
		},
	});
	await tool.execute("tc-xyz", {
		tasks: [{ agent: "general-purpose", task: "hi" }],
	});
	expect(spawnCalledWith).toBe("tc-xyz");
});

test("delegate: 子代理 usage 转为 pi appendUsage 记录（每子代理一条，kind=subagent）", async () => {
	const spawn = mock(async () => ({
		text: "完成",
		isError: false,
		usage: {
			tokens: {
				input: 300,
				output: 130,
				cacheRead: 1000,
				cacheWrite: 0,
				total: 1430,
			},
			costTotal: 0.01,
			provider: "deepseek",
			model: "deepseek-chat",
		},
	}));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-u1", {
		tasks: [{ agent: "代码审查", task: "t" }],
	});
	// 每子代理一条记录（pi 1.8.0 UsageRecord 形状），note 用子代理名；由 pi 侧薄壳逐条 appendUsage
	expect(res.usageRecords).toEqual([
		{
			kind: "subagent",
			provider: "deepseek",
			model: "deepseek-chat",
			note: "代码审查",
			usage: {
				input: 300,
				output: 130,
				cacheRead: 1000,
				cacheWrite: 0,
				totalTokens: 1430,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
			},
		},
	]);
	// 不再返回聚合 usage：pi 侧逐条 appendUsage 官方已计累计，返回会双计
	expect((res as { usage?: unknown }).usage).toBeUndefined();
});

test("delegate: 无 usage（采集失败降级）时不带 usageRecords 字段", async () => {
	const spawn = mock(async () => ({ text: "完成", isError: false }));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-u2", {
		tasks: [{ agent: "代码审查", task: "t" }],
	});
	expect(res.usageRecords).toBeUndefined();
	// 类型层已无 usage 字段（工具不再返回聚合用量），运行期同样不透出
	expect((res as { usage?: unknown }).usage).toBeUndefined();
});

test("delegate: 两个子代理各一条 usage 记录，不再聚合求和", async () => {
	const usageOf = (input: number) => ({
		tokens: {
			input,
			output: 10,
			cacheRead: 100,
			cacheWrite: 0,
			total: input + 110,
		},
		costTotal: 0.01,
		provider: "p",
		model: "m",
	});
	const spawn = mock(async (agent: string) => ({
		text: `${agent}完成`,
		isError: false,
		usage: usageOf(agent === "代码审查" ? 300 : 200),
	}));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-u3", {
		tasks: [
			{ agent: "代码审查", task: "a" },
			{ agent: "质量验收", task: "b" },
		],
	});
	// 各子代理各一条（不再求和成单条），note 分别为各自 agent 名，顺序与 tasks 一致
	expect(res.usageRecords).toHaveLength(2);
	expect(res.usageRecords?.[0]).toEqual({
		kind: "subagent",
		provider: "p",
		model: "m",
		note: "代码审查",
		usage: {
			input: 300,
			output: 10,
			cacheRead: 100,
			cacheWrite: 0,
			totalTokens: 410,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
		},
	});
	expect(res.usageRecords?.[1]).toEqual({
		kind: "subagent",
		provider: "p",
		model: "m",
		note: "质量验收",
		usage: {
			input: 200,
			output: 10,
			cacheRead: 100,
			cacheWrite: 0,
			totalTokens: 310,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
		},
	});
});

test("delegate: 混合场景——一个子代理有 usage、另一个采集失败无 usage → usageRecords 只含有 usage 的那条", async () => {
	const spawn = mock(async (agent: string) => ({
		text: `${agent}完成`,
		isError: false,
		// 只有「代码审查」采集到 usage；「质量验收」采集失败降级（无 usage 字段）
		...(agent === "代码审查"
			? {
					usage: {
						tokens: { input: 300, output: 10, cacheRead: 100, cacheWrite: 0, total: 410 },
						costTotal: 0.01,
						provider: "p",
						model: "m",
					},
				}
			: {}),
	}));
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-u4", {
		tasks: [
			{ agent: "代码审查", task: "a" },
			{ agent: "质量验收", task: "b" },
		],
	});
	// 采集失败的子代理不产生记录（也不抛错），成功的那条照常返回
	expect(res.usageRecords).toHaveLength(1);
	expect(res.usageRecords?.[0]).toEqual({
		kind: "subagent",
		provider: "p",
		model: "m",
		note: "代码审查",
		usage: {
			input: 300,
			output: 10,
			cacheRead: 100,
			cacheWrite: 0,
			totalTokens: 410,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
		},
	});
});

test("makeSpawnFn: 派发登记 AbortController 到 abortRegistry，中止信号级联到 runSubagent", async () => {
	const resolveConfig = mock(async () => ({
		name: "test-agent",
		description: "test desc",
		systemPrompt: "you are a test agent",
		model: null,
		thinking: null,
		tools: [],
		skills: [],
	}));
	let capturedSignal: AbortSignal | undefined;
	// 模拟 runSubagent：挂起直到 signal 触发（对齐 subagent-runner 的中止语义）
	const fakeRunner = mock(
		async (_config: any, _task: string, _cwd: string, runOpts: any) => {
			capturedSignal = runOpts?.signal;
			await new Promise<void>((resolve) => {
				if (runOpts?.signal?.aborted) return resolve();
				runOpts?.signal?.addEventListener("abort", () => resolve(), {
					once: true,
				});
			});
			return { text: "子智能体已被中止", isError: true, elapsedMs: 1 };
		},
	);
	const registry = new Set<AbortController>();
	const spawn = makeSpawnFn({
		resolveConfig,
		cwd: "/tmp",
		abortRegistry: registry,
		runSubagentAgent: fakeRunner as any,
	});

	const p = spawn("test-agent", "task", "tc-abort");
	// 等一拍让派发进入 runSubagent（controller 已登记）
	await new Promise((r) => setTimeout(r, 20));
	expect(registry.size).toBe(1);

	const [controller] = [...registry];
	controller.abort();
	const result = await p;

	expect(capturedSignal?.aborted).toBe(true);
	expect(result.isError).toBe(true);
	expect(result.text).toContain("已被中止");
	// 完成后从登记表移除（不泄漏）
	expect(registry.size).toBe(0);
});

// ---- 同名 agent 任务隔离（taskIndex）----
// 根因：同名 agent 的进度/统计按 agent 名做 key，互相覆盖，前端
// 显示「完成/进行中/失败一模一样」。修复：每个任务分配 taskIndex
// （原始数组序号），从 spawn → onProgress → details 全链路携带。

// A1：同名 agent 多任务各自收到不同 taskIndex（原始数组序号）
test("delegate: 同名 agent 多任务各自收到不同 taskIndex（原始数组序号）", async () => {
	const taskIndexs: number[] = [];
	const spawn = mock(
		async (_agent: string, _task: string, _tcId: string, taskIndex?: number) => {
			taskIndexs.push(taskIndex!);
			return { text: "done", isError: false };
		},
	);
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	await tool.execute("tc-dup-idx", {
		tasks: [
			{ agent: "Explore", task: "A" },
			{ agent: "Explore", task: "B" },
			{ agent: "Explore", task: "C" },
		],
	});
	// 并发派发下 spawn 调用顺序无保证（spawn 前要等 meta 落盘 I/O），断言 taskIndex 取值集合
	expect([...taskIndexs].sort((a, b) => a - b)).toEqual([0, 1, 2]);
});

// A2：同名 agent 的 details.subagents 按任务序号各自成条（不互相覆盖）
test("delegate: 同名 agent 的 details.subagents 按任务序号各自成条（不互相覆盖）", async () => {
	const spawn = mock(
		async (_agent: string, _task: string, _tcId: string, taskIndex?: number) => ({
			text: "done",
			isError: false,
			toolStats:
				taskIndex === 0
					? { total: 3, done: 2, error: 1, running: 0 }
					: { total: 5, done: 5, error: 0, running: 0 },
		}),
	);
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-dup-stats", {
		tasks: [
			{ agent: "Explore", task: "A" },
			{ agent: "Explore", task: "B" },
		],
	});
	// 同名 agent 各任务各自成条：按 taskIndex 区分统计，且各自独立实例（agentId 不同）
	const details = res.details as SubagentDetails;
	expect(details.subagents.map((s) => s.taskIndex)).toEqual([0, 1]);
	expect(details.subagents.map((s) => s.toolStats?.total)).toEqual([3, 5]);
	expect(details.subagents[0]!.agentId).not.toBe(details.subagents[1]!.agentId);
});

// A3：越权项不打乱 taskIndex 编号（按原始数组序号）
test("delegate: 越权项不打乱 taskIndex 编号（按原始数组序号）", async () => {
	const spawn = mock(
		async (_agent: string, _task: string, _tcId: string, taskIndex?: number) => ({
			text: `idx-${taskIndex}`,
			isError: false,
		}),
	);
	const tool = makeDelegateTool({ askTo: [], spawn, sessionId: SID });
	await tool.execute("tc-mix-idx", {
		tasks: [
			{ agent: "Explore", task: "A" }, // 0 → spawn
			{ agent: "陌生人", task: "X" }, // 1 → 越权跳过
			{ agent: "Explore", task: "B" }, // 2 → spawn
		],
	});
	// 第三个任务（原始序号 2）仍收到 taskIndex=2，未被越权项挤成 1（并发顺序不保证，按值断言）
	expect(spawn.mock.calls.map((c) => c[3]).sort()).toEqual([0, 2]);
});

// A4：makeSpawnFn 把 taskIndex 注入 onProgress 事件（同名 agent 各帧带正确 index）
test("makeSpawnFn: fleet 调用时把 taskIndex 注入 onProgress 事件", async () => {
	const events: Array<{ agent: string; taskIndex?: number }> = [];
	const onProgress = mock((_tcId: string, event: any) =>
		events.push({ agent: event.agent, taskIndex: event.taskIndex }),
	);
	const spawnFn = makeSpawnFn({
		resolveConfig: async () => ({
			name: "Explore",
			description: "",
			systemPrompt: "",
			model: null,
			thinking: null,
			tools: [],
			skills: [],
		}),
		cwd: "/tmp",
		onProgress,
		runSubagentAgent: (async (
			_config: any,
			_task: string,
			_cwd: string,
			opts: any,
		) => {
			opts?.onProgress?.({
				agent: "Explore",
				status: "running",
				output: "",
				tools: [],
				elapsedMs: 1,
			});
			return { text: "done", isError: false, elapsedMs: 1 };
		}) as any,
	});
	// spawnFn 接受第 4 个参数 taskIndex（多任务派发传入）
	await spawnFn("Explore", "task A", "tc-idx", 0);
	await spawnFn("Explore", "task B", "tc-idx", 1);
	expect(events.map((e) => e.taskIndex)).toEqual([0, 1]);
});

// A5：delegate 单任务路径不传 taskIndex（spawn 第 4 参为 undefined）
test("makeSpawnFn: 未传 taskIndex（delegate 单任务）时 onProgress 事件不带 taskIndex", async () => {
	const events: any[] = [];
	const onProgress = mock((_tcId: string, event: any) => events.push(event));
	const spawnFn = makeSpawnFn({
		resolveConfig: async () => ({
			name: "Explore",
			description: "",
			systemPrompt: "",
			model: null,
			thinking: null,
			tools: [],
			skills: [],
		}),
		cwd: "/tmp",
		onProgress,
		runSubagentAgent: (async (
			_config: any,
			_task: string,
			_cwd: string,
			opts: any,
		) => {
			opts?.onProgress?.({
				agent: "Explore",
				status: "running",
				output: "",
				tools: [],
				elapsedMs: 1,
			});
			return { text: "done", isError: false, elapsedMs: 1 };
		}) as any,
	});
	// delegate 路径只传 3 个参数，无 taskIndex
	await spawnFn("Explore", "task", "tc-single");
	expect(events[0].taskIndex).toBeUndefined();
});

test("makeSpawnFn getCallSignal：调用级信号 abort 时中止派发中的子代理", async () => {
	const callCtrl = new AbortController();
	let seenSignal: AbortSignal | undefined;
	const spawn = makeSpawnFn({
		resolveConfig: async () => ({
			name: "Explore",
			description: "探索",
			systemPrompt: "",
			model: null,
			thinking: null,
			tools: [],
			skills: [],
		}),
		cwd: "/tmp",
		getCallSignal: () => callCtrl.signal,
		// 注入桩实现绕过真实子进程：挂起直到信号中止（验证信号叠加传递）
		runSubagentAgent: async (_config, _task, _cwd, opts) => {
			seenSignal = opts?.signal;
			await new Promise<void>((r) =>
				opts?.signal?.addEventListener("abort", () => r(), { once: true }),
			);
			return { text: "子智能体已被中止", isError: true, elapsedMs: 1 };
		},
	});
	const p = spawn("Explore", "任务", "tc1");
	await new Promise((r) => setTimeout(r, 20));
	callCtrl.abort();
	const res = await p;
	expect(seenSignal?.aborted).toBe(true);
	expect(res.isError).toBe(true);
});

// A6：makeDelegateTool execute 调 spawn 必带第 4 参 taskIndex（单任务为 0）与第 5 参转录路径
test("delegate: execute 调 spawn 带 taskIndex（单任务为 0）", async () => {
	const spawn = mock(
		async (
			_agent: string,
			_task: string,
			_tcId: string,
			index?: number,
			_sessionFile?: string,
		) => ({
			text: "ok",
			isError: false,
		}),
	);
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	await tool.execute("tc-single-del", {
		tasks: [{ agent: "代码审查", task: "review" }],
	});
	expect(spawn.mock.calls[0]).toEqual([
		"代码审查",
		"review",
		"tc-single-del",
		0,
		expect.any(String),
	]);
});

// ---- 失败/中断结果保留 ----
// 需求：任一子任务失败/中断时，所有子任务结果都必须保留在聚合 text 里且中断者有明确标记；
// 整体中止（外部 signal）要等各子任务收尾完成再聚合；单任务失败/异常不连坐其他任务。

// B1：3 任务（1 成功 / 1 失败 / 1 中断）→ 三者结果都进聚合 text，status 各自准确
test("delegate: 成功/失败/中断混合——三者结果都保留，status 分别 completed/failed/interrupted", async () => {
	const spawn = mock(
		async (agent: string): Promise<any> => {
			if (agent === "代码审查")
				return { text: "评审通过，无问题", isError: false };
			if (agent === "质量验收")
				return { text: "断言失败：预期 3 实际 2", isError: true };
			// 中断：text 已含 subagent-runner 中止路径生成的部分进度段
			return {
				text: "子智能体已被中止\n\n部分进度：工具调用 3 个（成功 1 / 失败 1 / 中断 1）",
				isError: true,
				interrupted: true,
			};
		},
	);
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-fleet-keep", {
		tasks: [
			{ agent: "代码审查", task: "review" },
			{ agent: "质量验收", task: "test" },
			{ agent: "Explore", task: "explore" },
		],
	});
	expect(res.isError).toBe(true);
	const text = res.content[0].text;
	// 三者内容都在（含中断者的部分进度段）
	expect(text).toContain("评审通过，无问题");
	expect(text).toContain("断言失败：预期 3 实际 2");
	expect(text).toContain("子智能体已被中止");
	expect(text).toContain("部分进度：工具调用 3 个（成功 1 / 失败 1 / 中断 1）");
	// 状态标记：成功 completed、失败 failed、中断 interrupted（各自 <result> 带自己的正文）
	expect(blockAt(text, 0)).toContain("<status>completed</status>");
	expect(blockAt(text, 0)).toContain("<result>\n评审通过，无问题\n</result>");
	expect(blockAt(text, 1)).toContain("<type>质量验收</type><status>failed</status>");
	expect(blockAt(text, 2)).toContain("<type>Explore</type><status>interrupted</status>");
	// details：整体 interrupted 为 true，逐条只标中断者
	const details = res.details as SubagentDetails;
	expect(details.interrupted).toBe(true);
	expect(details.subagents.map((s) => s.status)).toEqual([
		"completed",
		"failed",
		"interrupted",
	]);
	expect(details.subagents.map((s) => s.interrupted)).toEqual([
		false,
		false,
		true,
	]);
});

// B2：整体中止（外部 signal 级联）——等所有子任务收尾完成再聚合，结果一个不丢。
// 桩 runner 对齐 subagent-runner 真实中止路径的返回形状（中止文案 + 部分进度段 + interrupted）；
// signal 级联走 makeSpawnFn 的真实 AbortController 逻辑（getCallSignal 注入）。
test("delegate: 整体中止——已完成子任务结果完整保留，被中止子任务带部分进度段", async () => {
	const ctrl = new AbortController();
	const fakeRunner = async (
		_config: any,
		task: string,
		_cwd: string,
		opts: any,
	) => {
		if (task === "快任务") {
			return { text: "快任务完成", isError: false, elapsedMs: 1 };
		}
		// 卡任务：挂起直到 signal 中止（模拟卡死子代理），随后走中止收尾路径
		await new Promise<void>((resolve) => {
			if (opts?.signal?.aborted) return resolve();
			opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
		});
		return {
			text: "子智能体已被中止\n\n部分进度：工具调用 1 个（成功 1 / 失败 0 / 中断 0）",
			isError: true,
			interrupted: true,
			elapsedMs: 1,
		};
	};
	const spawn = makeSpawnFn({
		resolveConfig: async () => ({
			name: "test-agent",
			description: "test desc",
			systemPrompt: "you are a test agent",
			model: null,
			thinking: null,
			tools: [],
			skills: [],
		}),
		cwd: "/tmp",
		getCallSignal: () => ctrl.signal,
		runSubagentAgent: fakeRunner as any,
	});
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const resultP = tool.execute("tc-fleet-abort", {
		tasks: [
			{ agent: "代码审查", task: "快任务" },
			{ agent: "质量验收", task: "卡任务" },
		],
	});
	// 等快任务完成、卡任务挂起，再模拟外部中止（bridge 断连/用户停止）
	await new Promise((r) => setTimeout(r, 50));
	ctrl.abort();
	const res = await resultP; // 不得 reject：必须等收尾完成后正常聚合返回
	const text = res.content[0].text;
	expect(text).toContain("快任务完成"); // 已完成子任务完整保留
	expect(text).toContain("子智能体已被中止"); // 被中止子任务收尾结果进聚合
	expect(text).toContain("部分进度：工具调用 1 个（成功 1 / 失败 0 / 中断 0）");
	const details = res.details as SubagentDetails;
	expect(details.interrupted).toBe(true);
	expect(details.subagents.map((s) => s.status)).toEqual([
		"completed",
		"interrupted",
	]);
}, 10_000);

// B3：先头任务失败不影响其余任务——6 个任务（= 并发上限）全部执行且结果全保留。
// （旧版用 8 个任务验证「超限排队」；上限改为派发前拒绝后不再有排队分支，
//  「超限拒绝」由上面的参数校验用例覆盖，此处只锁上限内的正常聚合）
test("delegate: 先头任务失败不影响其余任务——上限内任务全部执行且结果全保留", async () => {
	const executed: string[] = [];
	const spawn = mock(
		async (_agent: string, task: string): Promise<any> => {
			executed.push(task);
			if (task === "任务0") return { text: "任务0失败", isError: true };
			return { text: `${task}完成`, isError: false };
		},
	);
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-fleet-queue", {
		tasks: Array.from({ length: MAX_SUBAGENT_CONCURRENCY }, (_, i) => ({
			agent: i === 0 ? "代码审查" : "质量验收",
			task: `任务${i}`,
		})),
	});
	// 全部 6 个任务都被执行
	expect(executed).toHaveLength(MAX_SUBAGENT_CONCURRENCY);
	const text = res.content[0].text;
	// 失败者与其余 5 个成功者的结果全部保留
	expect(text).toContain("任务0失败");
	for (let i = 1; i < MAX_SUBAGENT_CONCURRENCY; i++)
		expect(text).toContain(`任务${i}完成`);
	expect(blockAt(text, 0)).toContain("<type>代码审查</type><status>failed</status>");
});

// B4：spawn 意外异常（reject）不连坐——异常转结构化失败，其余任务结果保留
test("delegate: 单任务 spawn 抛异常不连坐——其余任务结果保留，异常任务标 interrupted", async () => {
	const spawn = mock(
		async (_agent: string, task: string): Promise<any> => {
			if (task === "任务0") throw new Error("配置读取崩溃");
			return { text: `${task}完成`, isError: false };
		},
	);
	const tool = makeDelegateTool({ askTo, spawn, sessionId: SID });
	const res = await tool.execute("tc-fleet-throw", {
		tasks: [
			{ agent: "代码审查", task: "任务0" },
			{ agent: "质量验收", task: "任务1" },
		],
	});
	const text = res.content[0].text;
	expect(text).toContain("任务1完成"); // 其余任务不受影响
	expect(text).toContain("配置读取崩溃"); // 异常信息对主代理可见
	// 异常属非正常终态：status 标 interrupted，整条 interrupted 标记为 true
	expect(blockAt(text, 0)).toContain("<status>interrupted</status>");
	const details = res.details as SubagentDetails;
	expect(details.subagents.map((s) => s.status)).toEqual([
		"interrupted",
		"completed",
	]);
	expect(details.interrupted).toBe(true);
	expect(res.isError).toBe(true);
});
