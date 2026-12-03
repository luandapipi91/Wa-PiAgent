// MessageList host 委派卡片契约（任务 14）：
// - role=custom + customType=wa-pi-delegation 的消息渲染为并行委派卡片（HostDelegationCard → DelegateCard），
//   原位渲染在用户气泡之后、后续 assistant 消息之前（不落入通用居中提示行）；
// - 乐观行（details.subagents=[] 且未中断）按「执行中」卡片展示；
// - 「重新发送」请求体透传 delegationId / delegations（取自紧随用户消息的 custom details）；
// - custom 消息缺 details（压缩/损坏）时退化为纯文本重发，不抛错。
import { test, expect, beforeEach, mock } from "bun:test";
import { render, screen, fireEvent } from "@testing-library/react";
import type { SessionMessage } from "@wa-pi/shared";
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

// 重发会触发 api.post：记录调用供断言
const apiPostCalls: Array<{ url: string; body: any }> = [];
mock.module("../src/api-client", () => ({
	api: {
		get: () => Promise.resolve(null),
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
	});
	useProjectsStore.setState({
		sessions: [{ id: "s1", projectId: "p1", primaryAgent: "dev" }] as any,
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
): SessionMessage {
	return {
		sessionId: "s1",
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

const delegations = [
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

test("messages 含 user → custom(wa-pi-delegation) → assistant 时，卡片渲染在用户气泡之后、助手之前，标题为并行样式，任务行显示 chip 与 pill（模型/思考/附带）", () => {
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

	// 任务行 pill 与 chip：展开 body
	fireEvent.click(header);
	const body = screen.getByTestId("delegate-host_t1-body");
	expect(body.textContent).toContain("d1");
	expect(body.textContent).toContain("high");
	expect(body.textContent).toContain("附带 2 轮");
	expect(body.textContent).toContain("跟随主代理");
	expect(body.textContent).toContain("不附带");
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

test("重发：handleResend 的请求体含 delegationId 与 delegations（取自紧随的 custom 消息 details）", () => {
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
	expect(promptReq!.body.delegationId).toBe("host_rs1");
	expect(promptReq!.body.delegations).toEqual(delegations);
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
