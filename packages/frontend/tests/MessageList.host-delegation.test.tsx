// MessageList host 委派卡片契约（任务 14）+ 审查修复：
// - role=custom + customType=wa-pi-delegation 的消息渲染为并行委派卡片（HostDelegationCard → DelegateCard），
//   原位渲染在用户气泡之后、后续 assistant 消息之前（不落入通用居中提示行）；
// - 乐观行（details.subagents=[] 且未中断）按「执行中」卡片展示；
// - 「重新发送」生成新批次 delegationId（host_ 前缀，不透传历史 toolCallId）+ delegations，
//   走乐观 host 卡片行并记录回滚凭据（校验失败可整行回滚、卡片还回输入框）；
// - custom 消息 details 不完整（缺 details/subagents）时退化为纯文本重发 / 通用提示行，不抛错。
import { test, expect, beforeEach, afterEach, mock } from "bun:test";
import {
	render,
	screen,
	fireEvent,
	act,
	cleanup,
} from "@testing-library/react";
import type { SessionMessage, DelegationSpec } from "@wa-pi/shared";
import { HOST_DELEGATION_CUSTOM_TYPE } from "@wa-pi/shared";
import { createElement, Fragment } from "react";

// 全量渲染的简化 Virtuoso：所有行参与断言（与 MessageList.test 同款）
mock.module("react-virtuoso", () => ({
	Virtuoso: (props: any) => {
		const { data, itemContent, computeItemKey } = props;
		return createElement(
			"div",
			{ "data-testid": "message-list" },
			data.map((vr: any, i: number) =>
				createElement(
					Fragment,
					{ key: computeItemKey ? computeItemKey(i, vr) : i },
					itemContent(i, vr),
				),
			),
		);
	},
	VirtuosoMockContext: { Provider: ({ children }: any) => children },
}));
import { MessageList } from "../src/components/MessageList";
import { VirtuosoMockContext } from "react-virtuoso";
import { useSessionStore } from "../src/store/session";
import { useProjectsStore } from "../src/store/projects";
import { useProvidersStore } from "../src/store/providers";
import { useComposerPrefsStore } from "../src/store/composer-prefs";
import { useToastStore } from "../src/store/toast";
import { useUiPrefsStore } from "../src/store/ui-prefs";
import { App } from "../src/App";
import { emitEventForTesting } from "../src/events";

// App mount 的 providers load 会用响应覆盖本地 store：
// 渲染 App（error 事件监听）用例把预置供应商放进 holder，mock 按路径返回
const providersFixture: unknown[] = [];

// 重发会触发 api.post：记录调用供断言。App mount 时各 store load 会把响应字段整块
// 写入：按路径返回安全结构，避免 null/{} 把数组字段覆盖成 undefined 渲染崩溃
const apiPostCalls: Array<{ url: string; body: any }> = [];
mock.module("../src/api-client", () => ({
	api: {
		get: (path: string) =>
			Promise.resolve(
				path.includes("/messages")
					? { messages: [] }
					: path.includes("/api/providers")
						? { providers: providersFixture }
						: path.includes("/api/projects")
							? { projects: [], sessions: [] }
							: {
									skills: [],
									allSkills: [],
									dirs: [],
									disabledSkills: [],
									builtinDir: "",
									providers: [],
									extensions: [],
									subagents: [],
									commands: [],
									list: [],
									agents: [],
								},
		),
		post: (url: string, body?: any) => {
			apiPostCalls.push({ url, body });
			return Promise.resolve({});
		},
		put: () => Promise.resolve({}),
		del: () => Promise.resolve({}),
	},
}));

beforeEach(() => {
	useSessionStore.setState({
		messagesBySession: {},
		streamingBySession: {},
		statusBySession: {},
		progressByToolCall: {},
		progressSessionByToolCall: {},
		netStatusBySession: {},
		// 回滚凭据 / 乐观标记：残留会让回滚用例读到上个用例的记录
		hostEchoBySession: {},
		optimisticEchoBySession: {},
	});
	useProjectsStore.setState({
		// 空项目态（App view=empty）：不渲染 SessionView/Composer，仅注册事件监听
		projects: [],
		sessions: [{ id: "s1", projectId: "p1", primaryAgent: "dev" }] as any,
		currentProjectId: null,
		currentSessionId: null,
	});
	providersFixture.length = 0;
	providersFixture.push({
		id: "prov-ds",
		name: "deepseek",
		api: "openai-completions",
		baseUrl: "",
		apiKey: "",
		models: [{ id: "deepseek-chat", contextWindow: 128000, maxTokens: 4096 }],
	});
	useProvidersStore.setState({
		providers: [
			{
				id: "prov-ds",
				name: "deepseek",
				api: "openai-completions",
				baseUrl: "",
				apiKey: "",
				models: [{ id: "deepseek-chat", contextWindow: 128000, maxTokens: 4096 }],
			},
		],
	});
	useComposerPrefsStore.setState({
		bySession: {
			s1: {
				model: "deepseek/deepseek-chat",
				thinking: "high",
				attachments: [],
				delegateModel: null,
				delegateThinking: null,
			},
		},
		defaults: { model: null, thinkingByModel: {} },
	});
	useToastStore.setState({ toasts: [] });
	useUiPrefsStore.setState({ collapseProcessByDefault: false });
	apiPostCalls.length = 0;
});

afterEach(() => {
	cleanup();
});

function assistantMsg(
	timestamp: number,
	content: any[],
	agentName: SessionMessage["agentName"] = "dev",
): SessionMessage {
	return {
		agentName,
		message: {
			role: "assistant",
			content,
			model: "pi-test",
			stopReason: "end_turn",
			timestamp,
		},
	};
}

function delegationCustom(
	timestamp: number,
	details: Record<string, unknown>,
	content = "任务全部完成",
	agentName: SessionMessage["agentName"] = "dev",
): SessionMessage {
	return {
		sessionId: "s1",
		// 与历史装载同形：/messages 给每条消息包上会话主代理名
		agentName,
		message: {
			role: "custom",
			customType: HOST_DELEGATION_CUSTOM_TYPE,
			content,
			display: true,
			details,
			timestamp,
		} as any,
	};
}

// 显式标注 DelegationSpec[]：避免对象字面量 kind 字段拓宽为 string（与 DelegationDraft
// 的判别联合不兼容，expect(echo.drafts).toEqual 断言需要类型一致）
const delegations: DelegationSpec[] = [
	{
		agent: "代码审查",
		task: "审查 #path:/tmp/a.ts",
		model: "prov/d1",
		thinking: "high" as const,
		attachRounds: 2,
		attachments: [{ kind: "image", name: "a.png", path: "/uploads/a.png", size: 10 }],
	},
	{
		agent: "数据分析师",
		task: "用 /skill:sql 分析",
		model: null,
		thinking: null,
		attachRounds: 0,
		attachments: [],
	},
];

function setup(messages: SessionMessage[]) {
	useSessionStore.setState({ messagesBySession: { s1: messages } });
	return render(
		<VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 60 }}>
			<MessageList sessionId="s1" />
		</VirtuosoMockContext.Provider>,
	);
}

test("messages 含 user → custom(wa-pi-delegation) → assistant 时，卡片渲染在用户气泡之后、助手之前，标题为并行样式，任务行显示 chip 与合并元信息（模型 / 思考）", () => {
	setup([
		{ agentName: undefined, message: { role: "user", content: "已委派：代码审查、数据分析师", timestamp: 1 } },
		delegationCustom(2, {
			toolCallId: "host_t1",
			delegations,
			subagents: [
				{ taskIndex: 0, agent: "代码审查", agentId: "a1", status: "completed", interrupted: false },
				{ taskIndex: 1, agent: "数据分析师", agentId: "a2", status: "completed", interrupted: false },
			],
			interrupted: false,
		}),
		assistantMsg(3, [{ type: "text", text: "汇总完毕" }]),
	]);
	const card = screen.getByTestId("delegate-host_t1");
	const userBubble = screen.getByTestId("msg-s1-1");
	const assistantBubble = screen.getByTestId("msg-s1-3");
	// 原位：卡片在用户气泡之后、助手气泡之前
	expect(
		userBubble.compareDocumentPosition(card) &
			(Node.DOCUMENT_POSITION_FOLLOWING as number),
	).toBeTruthy();
	expect(
		card.compareDocumentPosition(assistantBubble) &
			(Node.DOCUMENT_POSITION_FOLLOWING as number),
	).toBeTruthy();

	// 并行样式标题：两个不同 agent →「代码审查等 2 名智能体执行 2 个任务」
	const header = screen.getByTestId("delegate-host_t1-header");
	expect(header.textContent).toContain("代码审查等 2 名智能体");
	expect(header.textContent).toContain("2 个任务");

	// 任务行 chip 与合并元信息：展开 body
	fireEvent.click(header);
	const body = screen.getByTestId("delegate-host_t1-body");
	// 合并元信息：模型/思考合成一个字符串；跟随主代理的维度以占位文案显示
	expect(body.textContent).toContain("d1 / high");
	expect(body.textContent).toContain("跟随主代理");
	// 不再显示附带文案与附件
	expect(body.textContent).not.toContain("附带 2 轮");
	expect(body.textContent).not.toContain("不附带");
	expect(body.textContent).not.toContain("📎");
	expect(body.querySelector(".chip-attachment")).toBeNull();
	expect(body.textContent).not.toContain("a.png");
	// 技能/路径 chip 化保留
	expect(body.querySelector(".chip-file")?.textContent).toContain("/tmp/a.ts");
	expect(body.querySelector(".chip-skill")?.textContent).toContain("sql");
	// 不落入通用居中提示行
	expect(screen.queryByTestId("custom-s1-2")).toBeNull();
});

test("乐观行（subagents 空、未中断、content 空）渲染为执行中卡片：默认展开、含「执行中」、无已完成标记", () => {
	setup([
		{ agentName: undefined, message: { role: "user", content: "已委派：代码审查", timestamp: 1 } },
		delegationCustom(2, { toolCallId: "host_t2", delegations: [delegations[0]], subagents: [], interrupted: false }, ""),
	]);
	const header = screen.getByTestId("delegate-host_t2-header");
	expect(header.textContent).toContain("执行中");
	// 执行中默认展开
	expect(screen.getByTestId("delegate-host_t2-body")).toBeTruthy();
});

test("重发：请求体带新批次 delegationId（host_ 前缀，不等于历史 toolCallId）与 delegations；乐观追加执行中卡片行并记录回滚凭据", () => {
	// 结构：user(ts=1) → custom(ts=2) → assistant 失败(ts=3) → 触发末条 user 行的「重新发送」
	setup([
		{ agentName: undefined, message: { role: "user", content: "已委派：代码审查、数据分析师", timestamp: 1 } },
		delegationCustom(2, { toolCallId: "host_rs1", delegations, subagents: [], interrupted: false }),
		{
			agentName: "dev",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "⚠️ 模型调用失败" }],
				model: "system",
				stopReason: "error",
				timestamp: 3,
			},
		},
	]);
	fireEvent.click(screen.getByTestId("resend-s1-1"));
	const promptReq = apiPostCalls
		.filter((r) => r.url && r.url.includes("/prompt"))
		.at(-1);
	expect(promptReq).toBeTruthy();
	const newId = promptReq!.body.delegationId as string;
	// 新批次 id：host_ 前缀、不透传历史 toolCallId —— 否则新批次进度
	// （按 delegationId 键写入 progressByToolCall）会写到旧卡片上
	expect(newId).toMatch(/^host_/);
	expect(newId).not.toBe("host_rs1");
	expect(promptReq!.body.delegations).toEqual(delegations);

	// 乐观 host 卡片行（与首发一致）：user 行后追加执行中卡片行
	// （streaming 占位 assistant 写在 streamingBySession，不进 messagesBySession）
	const msgs = useSessionStore.getState().messagesBySession["s1"]!;
	expect(msgs.length).toBe(2); // 乐观 user + custom 卡片
	expect((msgs[0]!.message as any).role).toBe("user");
	const card = msgs[1]!.message as any;
	expect(card.role).toBe("custom");
	expect(card.customType).toBe(HOST_DELEGATION_CUSTOM_TYPE);
	expect(card.details.toolCallId).toBe(newId); // 卡片行 id 与请求体一致
	expect(card.details.delegations).toEqual(delegations);
	expect(card.details.subagents).toEqual([]);
	// 回滚凭据：按批次 id 分键（多槽），值 = 卡片草稿（由 specs 还原，展示名还原不出 → agentLabel 用标识兑底）
	const echo = useSessionStore.getState().hostEchoBySession["s1"]!;
	expect(Object.keys(echo)).toEqual([newId]);
	expect(echo[newId]).toEqual([
		{
			id: expect.any(String),
			agent: "代码审查",
			agentLabel: "代码审查",
			task: "审查 #path:/tmp/a.ts",
			model: "prov/d1",
			thinking: "high",
			attachRounds: 2,
			attachments: delegations[0]!.attachments,
		},
		{
			id: expect.any(String),
			agent: "数据分析师",
			agentLabel: "数据分析师",
			task: "用 /skill:sql 分析",
			model: null,
			thinking: null,
			attachRounds: 0,
			attachments: [],
		},
	]);
});

test("重发但 custom 消息缺少 details → 请求体不带 delegations，不抛错", () => {
	setup([
		{ agentName: undefined, message: { role: "user", content: "已委派：代码审查", timestamp: 1 } },
		{ sessionId: "s1", message: { role: "custom", customType: HOST_DELEGATION_CUSTOM_TYPE, content: "", display: true, timestamp: 2 } as any },
		{
			agentName: "dev",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "⚠️ 模型调用失败" }],
				model: "system",
				stopReason: "error",
				timestamp: 3,
			},
		},
	]);
	expect(() => fireEvent.click(screen.getByTestId("resend-s1-1"))).not.toThrow();
	const promptReq = apiPostCalls
		.filter((r) => r.url && r.url.includes("/prompt"))
		.at(-1);
	expect(promptReq).toBeTruthy();
	expect(promptReq!.body.delegationId).toBeUndefined();
	expect(promptReq!.body.delegations).toBeUndefined();
	// 纯文本重发：text 仍是原始用户消息
	expect(promptReq!.body.text).toContain("已委派：代码审查");
});

test("重发校验失败：error(带 delegationId) → 乐观卡片行与 user 行回滚、卡片草稿还回输入框", async () => {
	// 渲染 App（空项目态：仅注册 SSE error 监听，不渲染 SessionView/Composer），
	// 等 mount 的异步 load 落地后再预置消息与会话，避免 load 响应覆盖本地预置数据
	await act(async () => {
		render(<App />);
		await new Promise((r) => setTimeout(r, 0));
	});
	// App mount 的 projects load 会把 sessions 覆盖为空：恢复供 MessageList/handleResend 取 session
	useProjectsStore.setState({
		projects: [],
		sessions: [{ id: "s1", projectId: "p1", primaryAgent: "dev" }] as any,
		currentProjectId: null,
		currentSessionId: null,
	});
	setup([
		{ agentName: undefined, message: { role: "user", content: "已委派：代码审查", timestamp: 1 } },
		delegationCustom(2, { toolCallId: "host_rv1", delegations: [delegations[0]], subagents: [], interrupted: false }),
		{
			agentName: "dev",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "⚠️ 模型调用失败" }],
				model: "system",
				stopReason: "error",
				timestamp: 3,
			},
		},
	]);
	fireEvent.click(screen.getByTestId("resend-s1-1"));
	const promptReq = apiPostCalls
		.filter((r) => r.url && r.url.includes("/prompt"))
		.at(-1)!;
	const newId = promptReq.body.delegationId as string;
	expect(newId).toMatch(/^host_/);
	// 回滚前：乐观 user + custom 卡片 两行（streaming 占位在 streamingBySession），凭据已记录
	expect(useSessionStore.getState().messagesBySession["s1"]!.length).toBe(2);
	// kernel 校验失败广播（带 delegationId，App 按凭据精确匹配回滚）
	await act(async () => {
		emitEventForTesting({
			type: "error",
			code: "session.delegationsInvalid",
			message: "delegations invalid",
			delegationId: newId,
			sessionId: "s1",
			agentName: "dev",
		} as any);
	});
	const s = useSessionStore.getState();
	const msgs = s.messagesBySession["s1"]!;
	// 乐观 user + custom 卡片行都被回滚，只剩错误 assistant 消息（streaming 占位被 failTurn 清掉）
	expect(msgs.length).toBe(1);
	expect((msgs[0]!.message as any).role).toBe("assistant");
	expect((msgs[0]!.message as any).stopReason).toBe("error");
	// 状态复位 + 凭据记录清除
	expect(s.statusBySession["s1"]).toBe("idle");
	expect(s.hostEchoBySession["s1"]).toBeUndefined();
	// 卡片草稿还回输入框（可直接修正后重发）
	const prefs = useComposerPrefsStore.getState().bySession["s1"];
	expect(prefs?.delegations?.length).toBe(1);
	expect(prefs?.delegations?.[0]!.agent).toBe("代码审查");
});

import { buildHostDelegationUserText } from "@wa-pi/shared";

// 隐藏自动生成的「已委派：…」用户气泡：紧随其后的 host 委派卡片与该摘要内容重复，
// user 行精确等于 buildHostDelegationUserText(next.details.delegations) 时不渲染。
test("摘要 + 紧随的 host 卡片 → user 气泡不渲染（含时间头部），卡片仍渲染", () => {
	setup([
		{ agentName: undefined, message: { role: "user", content: buildHostDelegationUserText(delegations), timestamp: 1 } },
		delegationCustom(2, {
			toolCallId: "host_h1",
			delegations,
			subagents: [
				{ taskIndex: 0, agent: "代码审查", agentId: "a1", status: "completed", interrupted: false },
				{ taskIndex: 1, agent: "数据分析师", agentId: "a2", status: "completed", interrupted: false },
			],
			interrupted: false,
		}),
	]);
	expect(screen.queryByTestId("msg-s1-1")).toBeNull();
	expect(screen.getByTestId("delegate-host_h1")).toBeTruthy();
});

test("普通文字 + 紧随的 host 卡片 → user 气泡照常渲染", () => {
	setup([
		{ agentName: undefined, message: { role: "user", content: "帮我看看这段代码", timestamp: 1 } },
		delegationCustom(2, {
			toolCallId: "host_h2",
			delegations,
			subagents: [
				{ taskIndex: 0, agent: "代码审查", agentId: "a1", status: "completed", interrupted: false },
				{ taskIndex: 1, agent: "数据分析师", agentId: "a2", status: "completed", interrupted: false },
			],
			interrupted: false,
		}),
	]);
	expect(screen.getByTestId("msg-s1-1")).toBeTruthy();
	expect(screen.getByTestId("delegate-host_h2")).toBeTruthy();
});

test("只有摘要文本、后面没有 host 卡片 → user 气泡照常渲染", () => {
	setup([
		{ agentName: undefined, message: { role: "user", content: buildHostDelegationUserText(delegations), timestamp: 1 } },
		assistantMsg(3, [{ type: "text", text: "汇总完毕" }]),
	]);
	expect(screen.getByTestId("msg-s1-1")).toBeTruthy();
});

test("摘要文本与 host 卡片 delegations 不一致（手动改过）→ user 气泡照常渲染", () => {
	const text = buildHostDelegationUserText(delegations);
	setup([
		{ agentName: undefined, message: { role: "user", content: `${text}\n（附注：请优先看第一个）`, timestamp: 1 } },
		delegationCustom(2, {
			toolCallId: "host_h4",
			delegations,
			subagents: [
				{ taskIndex: 0, agent: "代码审查", agentId: "a1", status: "completed", interrupted: false },
				{ taskIndex: 1, agent: "数据分析师", agentId: "a2", status: "completed", interrupted: false },
			],
			interrupted: false,
		}),
	]);
	expect(screen.getByTestId("msg-s1-1")).toBeTruthy();
	expect(screen.getByTestId("delegate-host_h4")).toBeTruthy();
});

// 重发与隐藏交互（审查第 1 轮）：
// - 委派轮以 fatal error 结束时，被隐藏的摘要行仍是重试锚点（隐藏前序列搜索），
//   按钮落在该轮末尾可见行（委派卡片下方），点击后请求体带 delegations 与摘要原文；
// - 透传仅认紧邻：messages[srcIndex+1] 就是卡片行才带 delegations，
//   错误轮锚点是上一轮普通消息（其后不相邻委派卡片）时纯文本重发。
test("委派错误轮：摘要被隐藏时重试按钮锚到卡片下方（隐藏前 user 行），点击后请求体带 delegations 与摘要原文", () => {
	setup([
		{ agentName: undefined, message: { role: "user", content: buildHostDelegationUserText(delegations), timestamp: 1 } },
		delegationCustom(2, {
			toolCallId: "host_r1",
			delegations,
			subagents: [
				{ taskIndex: 0, agent: "代码审查", agentId: "a1", status: "completed", interrupted: false },
				{ taskIndex: 1, agent: "数据分析师", agentId: "a2", status: "completed", interrupted: false },
			],
			interrupted: false,
		}),
		{
			agentName: "dev",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "⚠️ 模型调用失败" }],
				model: "system",
				stopReason: "error",
				timestamp: 3,
			},
		},
	]);
	// 摘要行被隐藏：重试按钮不出现在任何 user 气泡，落在委派卡片下方
	expect(screen.queryByTestId("resend-s1-1")).toBeNull();
	fireEvent.click(screen.getByTestId("resend-s1-2"));
	const promptReq = apiPostCalls
		.filter((r) => r.url && r.url.includes("/prompt"))
		.at(-1)!;
	expect(promptReq.body.delegationId).toMatch(/^host_/);
	expect(promptReq.body.delegations).toEqual(delegations);
	// 重发文本 = 被隐藏摘要行原文（按钮挂在卡片行，不能取渲染行文本）
	expect(promptReq.body.text).toBe(buildHostDelegationUserText(delegations));
	// 截断重建：只剩乐观 user 行 + 乐观 custom 卡片行
	const msgs = useSessionStore.getState().messagesBySession["s1"]!;
	expect(msgs.length).toBe(2);
	expect((msgs[0]!.message as any).role).toBe("user");
});

test("错误轮锚点是上一轮普通消息（其后不相邻委派卡片）→ 重试为纯文本，不带 delegations", () => {
	// 结构：user1普通 → assistant1(ok) → 委派卡片（其摘要行不在，不相邻）→ assistant2(error)。
	// 锚点 = 隐藏前序列最后一条 user（srcIndex=0），msgs[srcIndex+1] 是 assistant；
	// 旧透传逻辑向后扫第一条卡片会误命中 → 断言纯文本重发（红）。
	setup([
		{ agentName: undefined, message: { role: "user", content: "上一轮普通文字", timestamp: 1 } },
		assistantMsg(2, [{ type: "text", text: "上一轮回复" }]),
		delegationCustom(3, {
			toolCallId: "host_r2",
			delegations,
			subagents: [
				{ taskIndex: 0, agent: "代码审查", agentId: "a1", status: "completed", interrupted: false },
				{ taskIndex: 1, agent: "数据分析师", agentId: "a2", status: "completed", interrupted: false },
			],
			interrupted: false,
		}),
		{
			agentName: "dev",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "⚠️ 模型调用失败" }],
				model: "system",
				stopReason: "error",
				timestamp: 4,
			},
		},
	]);
	fireEvent.click(screen.getByTestId("resend-s1-1"));
	const promptReq = apiPostCalls
		.filter((r) => r.url && r.url.includes("/prompt"))
		.at(-1)!;
	// msgs[srcIndex+1] 是 assistant 而非卡片行：即使向后存在委派卡片也不透传
	expect(promptReq.body.delegationId).toBeUndefined();
	expect(promptReq.body.delegations).toBeUndefined();
	expect(promptReq.body.text).toBe("上一轮普通文字");
	// 截断重建：无委派透传 → 只重建乐观 user 行，不追加卡片行
	const msgs = useSessionStore.getState().messagesBySession["s1"]!;
	expect(msgs.length).toBe(1);
	expect((msgs[0]!.message as any).role).toBe("user");
	expect((msgs[0]!.message as any).content).toBe("上一轮普通文字");
});

test("custom 行 delegations 完整但 subagents 缺失 → 不渲染卡片、不崩，走通用居中提示行", () => {
	// details 缺 subagents（旧版本落盘/损坏）：放行会让 HostDelegationCard 读
	// d.subagents.length 抛 TypeError 崩掉整列消息，必须降级为提示行
	expect(() =>
		setup([
			{ agentName: undefined, message: { role: "user", content: "已委派：代码审查", timestamp: 1 } },
			delegationCustom(2, { toolCallId: "host_t3", delegations, interrupted: false }),
			assistantMsg(3, [{ type: "text", text: "汇总完毕" }]),
		]),
	).not.toThrow();
	// 不渲染卡片
	expect(screen.queryByTestId("delegate-host_t3")).toBeNull();
	// 降级为通用居中提示行，文本可见性保留
	expect(screen.getByTestId("custom-s1-2")).toBeTruthy();
});

test("host 委派卡片行自带行头「代理名 · 时间」，位于卡片上方（自成一轮）", () => {
	const ts = Date.now();
	const d = new Date(ts);
	const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	setup([
		{ agentName: undefined, message: { role: "user", content: "帮我看看这段代码", timestamp: ts - 5000 } },
		delegationCustom(
			ts,
			{ toolCallId: "host_hd1", delegations: [delegations[0]], subagents: [], interrupted: false },
			"",
			"许书瑶",
		),
	]);
	const card = screen.getByTestId("delegate-host_hd1");
	const row = screen.getByTestId(`msg-s1-${ts}`);
	// 行头文案：代理名 · 委派时间（与 assistant 行同款）
	const header = screen.getByText(new RegExp(`^许书瑶 · ${hhmm}$`));
	// 行头在卡片上方（文档序在前），且与卡片同一行容器
	expect(
		header.compareDocumentPosition(card) &
			(Node.DOCUMENT_POSITION_FOLLOWING as number),
	).toBeTruthy();
	expect(row.contains(card)).toBe(true);
	expect(row.textContent).toContain(`许书瑶 · ${hhmm}`);
});

test("行头时间取 details.startedAt（委派开始时刻），不是结果消息 timestamp（与续写回复同分钟）", () => {
	// 固定当天中午，避开跨日与当前时刻无关
	const noon = new Date();
	noon.setHours(12, 0, 0, 0);
	const endTs = noon.getTime() + 30 * 60_000;
	const startTs = endTs - 7 * 60_000; // 委派跑了 7 分钟
	const fmt = (t: number) => {
		const d = new Date(t);
		return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	};
	setup([
		{ agentName: undefined, message: { role: "user", content: "帮我复核这份 PRD", timestamp: startTs - 1000 } },
		delegationCustom(
			endTs,
			{
				toolCallId: "host_hd2",
				delegations: [delegations[0]],
				subagents: [],
				interrupted: false,
				startedAt: startTs,
			},
			"",
			"许书瑶",
		),
		assistantMsg(endTs + 1000, [{ type: "text", text: "复核结论" }], "许书瑶"),
	]);
	screen.getByTestId("delegate-host_hd2");
	const cardRow = screen.getByTestId(`msg-s1-${endTs}`);
	// 行头 = 委派开始时刻（15:23），而非结果回注时刻（15:30）
	expect(cardRow.textContent).toContain(`许书瑶 · ${fmt(startTs)}`);
	expect(cardRow.textContent).not.toContain(`许书瑶 · ${fmt(endTs)}`);
	// 下方续写回复仍用自己的时间（与委派时间相差 7 分钟）
	const replyRow = screen.getByTestId(`msg-s1-${endTs + 1000}`);
	expect(replyRow.textContent).toContain(`许书瑶 · ${fmt(endTs + 1000)}`);
	expect(fmt(endTs + 1000)).not.toBe(fmt(startTs));
});

// 列宽对齐契约：host 委派卡片必须套在与 assistant 行同构的列包裹里
// （flex gap-2.5 > w-[90%] min-w-0，过程卡片固定 90% 列宽），左右边缘才与上下正文对齐。
// 回归背景：custom 分支曾裸 return 卡片，铺满整行，手动委派卡片比上方正文宽出一截。
// DOM 链：ProcessCard 根（delegate-<id>）→ delegate-card 包裹 → 列 div → flex gap-2.5。
test("host 委派卡片渲染在 w-[90%] 列内（与 assistant 行同构），不铺满整行", () => {
	setup([
		{ agentName: undefined, message: { role: "user", content: "帮我看看这段代码", timestamp: 1 } },
		delegationCustom(2, { toolCallId: "host_w1", delegations: [delegations[0]], subagents: [], interrupted: false }, ""),
		assistantMsg(3, [{ type: "text", text: "汇总完毕" }]),
	]);
	const card = screen.getByTestId("delegate-host_w1");
	const column = card.parentElement!.parentElement!;
	expect(column.className).toContain("w-[90%]");
	expect(column.className).toContain("min-w-0");
	expect(column.parentElement!.className).toContain("flex");
	expect(column.parentElement!.className).toContain("gap-2.5");
});

test("委派错误轮：卡片下挂重发按钮时，整组同样在 w-[90%] 列内", () => {
	// 摘要行被隐藏 → 重发按钮锚到卡片行（按钮渲染在卡片下方），整组仍须在列内
	setup([
		{ agentName: undefined, message: { role: "user", content: buildHostDelegationUserText(delegations), timestamp: 1 } },
		delegationCustom(2, {
			toolCallId: "host_w2",
			delegations,
			subagents: [
				{ taskIndex: 0, agent: "代码审查", agentId: "a1", status: "completed", interrupted: false },
				{ taskIndex: 1, agent: "数据分析师", agentId: "a2", status: "completed", interrupted: false },
			],
			interrupted: false,
		}),
		{
			agentName: "dev",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "⚠️ 模型调用失败" }],
				model: "system",
				stopReason: "error",
				timestamp: 3,
			},
		},
	]);
	const resend = screen.getByTestId("resend-s1-2");
	// 按钮 → flex-col 组 → 列 div
	const column = resend.parentElement!.parentElement!;
	expect(column.className).toContain("w-[90%]");
	expect(column.className).toContain("min-w-0");
});
