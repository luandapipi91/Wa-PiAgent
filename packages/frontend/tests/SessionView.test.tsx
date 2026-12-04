import "./mock-composer-db";
import { test, expect, beforeEach, mock, afterEach } from "bun:test";
import {
	render,
	screen,
	waitFor,
	act,
	fireEvent,
	cleanup,
} from "@testing-library/react";
import { SYSTEM_PROJECT_ID, type SessionMessage } from "@wa-pi/shared";
import { SessionView } from "../src/components/SessionView";
import { VirtuosoMockContext } from "react-virtuoso";
import { useProjectsStore } from "../src/store/projects";
import { useAgentsStore } from "../src/store/agents";
import { useSessionStore } from "../src/store/session";
import { useComposerPrefsStore } from "../src/store/composer-prefs";
import { useProvidersStore } from "../src/store/providers";
import { useSkillsStore } from "../src/store/skills";
import { useCommandsStore } from "../src/store/commands";
import { composerDbDefaults, composerDbSessions } from "./mock-composer-db";
import { disconnectEvents } from "../src/events";
import { DOCK_STORAGE_KEY } from "../src/lib/widget-dock-position";

// 记录所有 REST API 调用，替代原 WebSocket sentEvents。
const apiCalls: { method: string; path: string; body?: any }[] = [];

// 控制 /messages GET 的异步解析，用于验证加载指示的显隐。
let messagesDeferred: {
	promise: Promise<{
		messages: SessionMessage[];
		isActive?: boolean;
		thinkingSince?: number | null;
	}>;
	resolve: (value: {
		messages: SessionMessage[];
		isActive?: boolean;
		thinkingSince?: number | null;
	}) => void;
	reject: (reason?: any) => void;
} | null = null;

// 控制 /stats GET 的异步解析：冷启动时该请求要等 pi 进程就绪（实测 2.7~5s），
// 不能挡骨架——用例据此验证「stats 挂起时历史照常就绪」。
let statsDeferred: {
	promise: Promise<unknown>;
	resolve: (value: unknown) => void;
	reject: (reason?: any) => void;
} | null = null;

function deferStats() {
	let resolve!: (value: unknown) => void;
	let reject!: (reason?: any) => void;
	const promise = new Promise<unknown>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	statsDeferred = { promise, resolve, reject };
	return statsDeferred;
}

function deferMessages() {
	let resolve!: (value: {
		messages: SessionMessage[];
		isActive?: boolean;
		thinkingSince?: number | null;
	}) => void;
	let reject!: (reason?: any) => void;
	const promise = new Promise<{
		messages: SessionMessage[];
		isActive?: boolean;
		thinkingSince?: number | null;
	}>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	messagesDeferred = { promise, resolve, reject };
	return messagesDeferred;
}

mock.module("../src/api-client", () => ({
	api: {
		get: (path: string) => {
			apiCalls.push({ method: "get", path });
			if (path.includes("/messages")) {
				return messagesDeferred?.promise ?? Promise.resolve({ messages: [] });
			}
			if (path.includes("/stats")) {
				return statsDeferred?.promise ?? Promise.resolve({});
			}
			return Promise.resolve({});
		},
		post: (path: string, body?: any) => {
			apiCalls.push({ method: "post", path, body });
			return Promise.resolve({});
		},
		put: (path: string, body?: any) => {
			apiCalls.push({ method: "put", path, body });
			return Promise.resolve({});
		},
		del: (path: string) => {
			apiCalls.push({ method: "del", path });
			return Promise.resolve({});
		},
	},
	ApiError: class extends Error {
		status: number;
		constructor(m: string, s: number) {
			super(m);
			this.status = s;
			this.name = "ApiError";
		}
	},
}));

// 渲染后清理 DOM：happy-dom 全局 document 跨测试文件共享，不清理会污染后续文件
afterEach(() => cleanup());

beforeEach(() => {
	disconnectEvents();
	apiCalls.length = 0;
	messagesDeferred = null;
	statsDeferred = null;

	// composer-db 默认值重置，避免 Composer 异步加载覆盖测试状态。
	composerDbDefaults.model = "openai/gpt-4o";
	for (const k of Object.keys(composerDbSessions)) delete composerDbSessions[k];

	useProjectsStore.setState({
		projects: [{ id: "p1", name: "P", cwd: "/work/p1", createdAt: 0 }],
		sessions: [
			{
				id: "s1",
				projectId: "p1",
				primaryAgent: "dev",
				title: "测试",
				createdAt: 0,
				lastActivity: 0,
				piSessionFile: "",
			},
		],
		currentProjectId: "p1",
		currentSessionId: "s1",
	});
	useSessionStore.setState({
		messagesBySession: {},
		historyLoadingBySession: {},
		lastUsageBySession: {},
		tokenTotals: {},
		contextUsageBySession: {},
	});
	// 重置 composer-prefs 和 providers，防止测试间状态泄漏
	useComposerPrefsStore.setState({
		bySession: {},
		defaults: { model: null, thinkingByModel: {} },
	});
	useProvidersStore.setState({ providers: [] });
});

// 渲染并等待异步 effect（composer-prefs loadSession、api.get 等）落定，
// 减少 React act 警告。
async function renderSessionView(sessionId: string) {
	const result = render(
		<VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 60 }}>
			<SessionView sessionId={sessionId} />
		</VirtuosoMockContext.Provider>,
	);
	await act(async () => {});
	return result;
}

test("会话标题最多折叠两行（line-clamp-2），不再无限撑高顶部", async () => {
	await renderSessionView("s1");
	const title = screen.getByText("测试");
	expect(title.className).toContain("line-clamp-2");
});

test("会话角色入口保留但为只读：显示当前角色（dev），无切换下拉", async () => {
	useAgentsStore.setState({
		list: [
			{
				name: "dev",
				displayName: "dev",
				avatar: "🤖",
				avatarColor: "#06b6d4-#3b82f6",
				description: "",
				model: "m",
				thinking: "disabled",
				tools: [],
				skills: [],
				mcpServers: [],
				partners: { askTo: [] },
			} as any,
		],
	});
	await renderSessionView("s1");
	// 仍显示当前角色名
	expect(screen.getByText("dev")).toBeTruthy();
	// 无切换下拉（只读：不渲染可展开的搜索框）
	expect(screen.queryByTestId("switcher-search")).toBeNull();
});

test("渲染 header 标题 + 项目目录", async () => {
	await renderSessionView("s1");
	expect(screen.getByText("测试")).toBeTruthy();
	expect(screen.getByText(/\/work\/p1/)).toBeTruthy();
});

test("header 状态显示中文「空闲」，不暴露英文枚举", async () => {
	await renderSessionView("s1");
	// 状态文案在独立的 session-status-tag 里（路径另有 session-path，主题各染各的色）
	expect(screen.getByTestId("session-status-tag").textContent?.trim()).toBe(
		"空闲",
	);
	expect(screen.queryByText(/· idle/)).toBeNull();
	// 状态点：idle 成功绿
	expect(
		(
			screen.getByTestId("session-status-dot") as HTMLElement
		).style.background.toLowerCase(),
	).toBe("#34a853");
});

test("header 状态跟随会话运行态显示「思考中」", async () => {
	useSessionStore.setState({ statusBySession: { s1: "thinking" } });
	await renderSessionView("s1");
	expect(screen.getByTestId("session-status-tag").textContent?.trim()).toBe(
		"思考中",
	);
	expect(screen.queryByText(/· thinking/)).toBeNull();
	// 状态点：thinking 靛蓝
	expect(
		(
			screen.getByTestId("session-status-dot") as HTMLElement
		).style.background.toLowerCase(),
	).toBe("#5b5bd6");
});

test("有 pending ask 时 header 状态显示「等待回复」", async () => {
	const askCall = {
		type: "toolCall",
		id: "tc-ask-2",
		name: "ask_user_question",
		arguments: {
			questions: [
				{
					question: "Q?",
					header: "h",
					options: [
						{ label: "A", description: "x" },
						{ label: "B", description: "y" },
					],
				},
			],
		},
	};
	useSessionStore.getState().setMessages("s1", [
		{
			agentName: "dev",
			message: {
				role: "assistant",
				content: [askCall],
				model: "pi-test",
				stopReason: "tool_use",
				timestamp: 1,
			} as any,
		},
	]);
	await renderSessionView("s1");
	expect(screen.getByTestId("session-status-tag").textContent?.trim()).toBe(
		"等待回复",
	);
	expect(screen.queryByText(/· blocked/)).toBeNull();
	// 状态点：blocked 警告橙
	expect(
		(
			screen.getByTestId("session-status-dot") as HTMLElement
		).style.background.toLowerCase(),
	).toBe("#b45309");
});

test("收到 session:messages 响应后填充历史消息", () => {
	// 直接测 store 的 setMessages（SessionView 收到 GET /messages 响应后调它）
	// SessionMessage 形态：message 为 Pi 原生消息（带 role/timestamp），非旧 ChatMessage
	const history: SessionMessage[] = [
		{
			agentName: undefined,
			message: { role: "user", content: "历史问题", timestamp: 1 },
		},
		{
			agentName: "dev",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "历史回复" }],
				model: "pi-test",
				stopReason: "end_turn",
				timestamp: 2,
			},
		},
	];
	useSessionStore.getState().setMessages("s1", history);
	const msgs = useSessionStore.getState().messagesBySession["s1"];
	expect(msgs).toHaveLength(2);
	const first = msgs[0].message as any;
	expect(first.role).toBe("user");
	expect(first.content).toBe("历史问题");
});

// SKIP 原因：splash 模式骨架撤除依赖 Virtuoso rangeChanged 首帧回调，
// happy-dom 无真实布局不触发（并发方会话切换重构进行中，见 aee92ef2 起 MessageList 改动）。
// 真实行为由浏览器 E2E 覆盖；重构完成后恢复本用例。
test.skip("首次进入会话历史未到时显示加载指示，响应到达后消失", async () => {
	const deferred = deferMessages();
	await renderSessionView("s1");
	// 发出 GET /messages 后、历史未到 → 对话区显示 loading
	await screen.findByTestId("history-loading-s1");

	// 模拟 REST 响应：解析延迟的 messages promise
	const history: SessionMessage[] = [
		{
			agentName: undefined,
			message: { role: "user", content: "历史问题", timestamp: 1 },
		},
	];
	await act(async () => {
		deferred.resolve({ messages: history });
	});

	// 响应到达 → 加载消失、历史消息出现。骨架有 SKELETON_MIN_DISPLAY_MS=500ms 最短过渡，
	// 且列表为响应后首次挂载（挂载门控）+ 虚拟化测量，负载高时总耗时可能超过 1s，放宽等待窗
	await waitFor(
		() => {
			expect(screen.queryByTestId("history-loading-s1")).toBeNull();
			expect(screen.getByText("历史问题")).toBeTruthy();
		},
		{ timeout: 5000 },
	);
	// store 标志同步清掉
	expect(useSessionStore.getState().historyLoadingBySession["s1"]).toBe(false);
});

test.skip("会话已有消息时进入：骨架短暂显示后消失（缓存命中也走最短过渡，不闪断）", async () => {
	// 预置 s1 已有历史消息（模拟再次进入已访问过的会话）
	useSessionStore.getState().setMessages("s1", [
		{
			agentName: undefined,
			message: { role: "user", content: "已存在", timestamp: 1 },
		},
	]);
	await renderSessionView("s1");
	// 有消息则即便 loading 标志为 true 也不显示加载指示
	// 有消息也走骨架最短过渡（500ms）+ 列表首次挂载，负载高时超过 1s，放宽等待窗
	await waitFor(
		() => {
			expect(screen.queryByTestId("history-loading-s1")).toBeNull();
			expect(screen.getByText("已存在")).toBeTruthy();
		},
		{ timeout: 5000 },
	);
});

test("运行中时排队消息也显示「立即」按钮（可中断当前轮先跑这条）", async () => {
	useSessionStore.setState({
		statusBySession: { s1: "thinking" },
		queueBySession: { s1: { steering: [], followUp: ["排队消息"] } },
	});
	await renderSessionView("s1");
	expect(screen.getByTestId("btn-promote")).toBeTruthy();
	// 2026-11-18 修正：此前运行中隐藏「立即」+ 提示「先停止」，而停止会丢光队列，
	// 用户按提示操作后要执行的那条一起没了——现在运行中「立即」直接可用。
	const immediate = screen.getByTestId("btn-immediate");
	expect(immediate).toBeTruthy();
	expect((immediate as HTMLButtonElement).disabled).toBe(false);
});

test("运行中提示不得再说「停止当前后可点击立即」（停止已不丢队列）", async () => {
	useSessionStore.setState({
		statusBySession: { s1: "thinking" },
		queueBySession: { s1: { steering: [], followUp: ["排队消息"] } },
	});
	await renderSessionView("s1");
	expect(screen.queryByText(/停止当前后可点击/)).toBeNull();
});

test("空闲时排队消息显示「立即」按钮", async () => {
	useSessionStore.setState({
		statusBySession: { s1: "idle" },
		queueBySession: { s1: { steering: [], followUp: ["排队消息"] } },
	});
	await renderSessionView("s1");
	expect(screen.getByTestId("btn-immediate")).toBeTruthy();
	expect(screen.getByTestId("btn-promote")).toBeTruthy();
});

test("已有引导中时排队消息的「引导」按钮置灰", async () => {
	useSessionStore.setState({
		statusBySession: { s1: "idle" },
		queueBySession: { s1: { steering: ["已有引导"], followUp: ["排队消息"] } },
	});
	await renderSessionView("s1");
	const promote = screen.getByTestId("btn-promote");
	expect(promote).toBeTruthy();
	// 同一会话同时只允许一条引导 → 已有引导中时「引导」按钮置灰
	expect((promote as HTMLButtonElement).disabled).toBe(true);
});

test("已有引导中时排队消息的「立即」按钮保留可用", async () => {
	useSessionStore.setState({
		statusBySession: { s1: "idle" },
		queueBySession: { s1: { steering: ["已有引导"], followUp: ["排队消息"] } },
	});
	await renderSessionView("s1");
	const immediate = screen.getByTestId("btn-immediate");
	expect(immediate).toBeTruthy();
	// 「立即」不受“同时只能一条引导”限制，保持可用
	expect((immediate as HTMLButtonElement).disabled).toBe(false);
});

test("点击引导按钮发送 steer 请求 + 乐观更新", async () => {
	useSessionStore.setState({
		statusBySession: { s1: "idle" },
		queueBySession: { s1: { steering: [], followUp: ["消息A", "消息B"] } },
	});
	await renderSessionView("s1");

	const btn = screen.getAllByTestId("btn-promote")[0];
	await act(async () => {
		btn.click();
	});

	// API 调用：新版仅发 text，不含 remainingTexts
	const calls = apiCalls.filter(
		(c) => c.method === "post" && c.path === "/api/sessions/s1/steer",
	);
	expect(calls).toHaveLength(1);
	expect(calls[0].body).toEqual({ text: "消息A" });

	// 乐观更新：消息从排队区移到引导区
	const state = useSessionStore.getState();
	expect(state.queueBySession["s1"]!.steering).toContain("消息A");
	expect(state.queueBySession["s1"]!.followUp).toEqual(["消息B"]);
});

test("点击立即按钮发送 steer:immediate 请求，且不把该条当「引导」提入引导区", async () => {
	useSessionStore.setState({
		statusBySession: { s1: "thinking" },
		queueBySession: { s1: { steering: [], followUp: ["消息A", "消息B"] } },
	});
	await renderSessionView("s1");
	const btn = screen.getAllByTestId("btn-immediate")[0];
	await act(async () => {
		btn.click();
	});
	const calls = apiCalls.filter(
		(c) => c.method === "post" && c.path === "/api/sessions/s1/steer/immediate",
	);
	expect(calls).toHaveLength(1);
	expect(calls[0].body).toEqual({ text: "消息A" });

	// 乐观更新：该条已从排队区移出（要马上去跑了）
	const state = useSessionStore.getState();
	expect(state.queueBySession["s1"]!.followUp).toEqual(["消息B"]);
	// 且不得进引导区：引导区语义是「下回合生效」，与本按钮「现在就跑」相反，
	// 把要立即执行的消息留在引导区会让用户以为它还在等着下回合。
	expect(state.queueBySession["s1"]!.steering).toEqual([]);
});

test("点击清空排队按钮立即清空全部排队（steering + followUp）", async () => {
	useSessionStore.setState({
		statusBySession: { s1: "idle" },
		queueBySession: {
			s1: { steering: ["引导中消息"], followUp: ["排队1", "排队2"] },
		},
	});
	await renderSessionView("s1");

	// 清空前：排队消息可见
	expect(screen.getByText("排队 2 条")).toBeTruthy();

	const clearBtn = screen.getByTestId("btn-clear-queue");
	await act(async () => {
		clearBtn.click();
	});

	// 乐观更新：双队列立即清空（kernel clearQueue 调 pi 0.84.4 clear_queue 全清语义，
	// pi 侧 steering 队列此前无法通过清空操作移除，现由 RPC 一并清掉）
	const state = useSessionStore.getState();
	expect(state.queueBySession["s1"]!.followUp).toEqual([]);
	expect(state.queueBySession["s1"]!.steering).toEqual([]);
});
test("GET /messages 返回 isActive=false 时不清除本地乐观 thinking（核心回归测试）", async () => {
	// 场景：新建会话发送消息 → echo_user 已到 → optimisticSend 设 status=thinking。
	// 随后 SessionView mount 的 GET /messages 因冷启动竞态返回 isActive=false。
	// 旧逻辑 setActiveStatus(false) 会清除乐观 thinking → 「正在思考」闪退。
	// 正确行为：isActive=false 不干预 thinking（清除由 SDK 事件 agent_end/failTurn 驱动）。
	useSessionStore.setState({
		statusBySession: { s1: "thinking" },
		thinkingSinceBySession: { s1: 123 },
	});
	const deferred = deferMessages();
	await renderSessionView("s1");

	await act(async () => {
		deferred.resolve({ messages: [], isActive: false, thinkingSince: null });
	});

	const s = useSessionStore.getState();
	expect(s.statusBySession["s1"]).toBe("thinking");
	expect(s.thinkingSinceBySession["s1"]).toBe(123);
});

test("GET /messages 返回 isActive=true 时补设 thinking（打开正在跑的会话）", async () => {
	// 场景：打开一个 agent 正在处理的会话（用户之前发了消息在另一个会话页），
	// GET /messages 返回 isActive=true → 应设 thinking。
	useSessionStore.setState({}); // status 未设（idle）
	const deferred = deferMessages();
	await renderSessionView("s1");

	await act(async () => {
		deferred.resolve({
			messages: [],
			isActive: true,
			thinkingSince: 999,
		});
	});

	const s = useSessionStore.getState();
	expect(s.statusBySession["s1"]).toBe("thinking");
	expect(s.thinkingSinceBySession["s1"]).toBe(999);
});

test("GET /messages 返回 isActive=false 且本地无 thinking 时不新增状态（打开历史会话）", async () => {
	// 场景：打开历史会话（未发消息、无 thinking）→ isActive=false → 不干预
	useSessionStore.setState({ statusBySession: {} }); // 显式清除残留
	const deferred = deferMessages();
	await renderSessionView("s1");

	await act(async () => {
		deferred.resolve({ messages: [], isActive: false, thinkingSince: null });
	});

	// status 未被设（不新增 idle 键，也不设 thinking）
	expect(useSessionStore.getState().statusBySession["s1"]).toBeUndefined();
});

test("切换会话后思考计时显示对应会话的已思考时长（不重置、不沿用旧会话）", async () => {
	const now = Date.now();
	useProjectsStore.setState({
		projects: [{ id: "p1", name: "P", cwd: "/work/p1", createdAt: 0 }],
		sessions: [
			{
				id: "s1",
				projectId: "p1",
				primaryAgent: "dev",
				title: "t1",
				createdAt: 0,
				lastActivity: 0,
				piSessionFile: "",
			},
			{
				id: "s2",
				projectId: "p1",
				primaryAgent: "dev",
				title: "t2",
				createdAt: 0,
				lastActivity: 0,
				piSessionFile: "",
			},
		],
		currentProjectId: "p1",
		currentSessionId: "s1",
	});
	useSessionStore.setState({
		statusBySession: { s1: "thinking", s2: "thinking" },
		thinkingSinceBySession: { s1: now - 5000, s2: now - 10000 },
	});

	const { rerender } = await renderSessionView("s1");
	// s1 已思考约 5s
	expect(await screen.findByText(/思考中 · (5|6)s/)).toBeTruthy();

	// 切换到 s2：应显示 s2 的约 10s，而不是沿用 s1 的 5s 或重置成 0
	rerender(<SessionView sessionId="s2" />);
	expect(await screen.findByText(/思考中 · (10|11)s/)).toBeTruthy();
});

test("有 pending ask 时渲染 AskDock 且 composer 禁用", async () => {
	// 预置一条带 ask_user_question toolCall 的 assistant 消息（无 toolResult）
	const askCall = {
		type: "toolCall",
		id: "tc-ask-1",
		name: "ask_user_question",
		arguments: {
			questions: [
				{
					question: "Q?",
					header: "h",
					options: [
						{ label: "A", description: "x" },
						{ label: "B", description: "y" },
					],
				},
			],
		},
	};
	const history: SessionMessage[] = [
		{
			agentName: "dev",
			message: {
				role: "assistant",
				content: [askCall],
				model: "pi-test",
				stopReason: "tool_use",
				timestamp: 1,
			} as any,
		},
	];
	useSessionStore.getState().setMessages("s1", history);

	await renderSessionView("s1");
	// dock 渲染
	expect(screen.getByTestId("ask-dock-s1")).toBeTruthy();
	// 表单卡片渲染
	expect(screen.getByTestId("ask-card-tc-ask-1")).toBeTruthy();
	// composer contenteditable 禁用（ask 阻塞）
	const textbox = screen
		.getByTestId("composer-input")
		.querySelector('[role="textbox"]')! as HTMLElement;
	expect(textbox.isContentEditable).toBe(false);
});

test("无 pending ask 时不渲染 AskDock", async () => {
	// 预置普通消息（非 ask toolCall）
	const history: SessionMessage[] = [
		{
			agentName: undefined,
			message: { role: "user", content: "普通问题", timestamp: 1 },
		},
	];
	useSessionStore.getState().setMessages("s1", history);

	await renderSessionView("s1");
	// dock 不存在
	expect(screen.queryByTestId("ask-dock-s1")).toBeNull();
	// composer contenteditable 未禁用
	const textbox = screen
		.getByTestId("composer-input")
		.querySelector('[role="textbox"]')! as HTMLElement;
	expect(textbox.isContentEditable).toBe(true);
});

test("默认工作区会话 header 显示友好文案", async () => {
	// 默认工作区会话：不暴露内部 cwd，显示「默认工作区 · 工作目录」
	useProjectsStore.setState({
		projects: [
			{
				id: SYSTEM_PROJECT_ID,
				name: "默认工作区",
				cwd: "/tmp/workdir",
				createdAt: 0,
			},
		],
		sessions: [
			{
				id: "s1",
				projectId: SYSTEM_PROJECT_ID,
				primaryAgent: "dev",
				title: "设计海报",
				createdAt: 1721000000000,
				lastActivity: Date.now(),
				piSessionFile: "",
			},
		],
		currentProjectId: SYSTEM_PROJECT_ID,
		currentSessionId: "s1",
	});
	await renderSessionView("s1");
	// header 显示友好文案，不暴露 /tmp/workdir
	expect(screen.getByText(/默认工作区/)).toBeTruthy();
	expect(screen.getByText(/工作目录/)).toBeTruthy();
	expect(screen.queryByText(/\/tmp\/workdir/)).toBeNull();
});

test("IM 接入会话：sourceLabel 拼到状态行末尾，不再显示「仅显示最近」提示", async () => {
	await act(async () => {
		render(<SessionView sessionId="s1" sourceLabel={`经「小 co 助手」接入`} />);
	});
	// sourceLabel 跟在状态行末尾，与状态文案同处一段灰色小字（跨 JSX 表达式，断 textContent）
	const statusRow = screen.getByTestId("session-status-dot").parentElement;
	expect(statusRow?.textContent).toContain("经「小 co 助手」接入");
	// 不再有独立的来源徽标组和历史条数提示
	expect(screen.queryByTestId("im-source-badge")).toBeNull();
	expect(screen.queryByText(/仅显示最近/)).toBeNull();
});

// === 回归：React #300（Rendered fewer hooks than expected）===
// 触发链：发送/接收消息时 kernel 广播 projects:list 快照可能滞后（新会话乐观添加后
// placeholder 尚未转正），setAll 替换 sessions 数组但防御逻辑保留 currentSessionId。
// 于是 App 仍渲染 SessionView，而 session = sessions.find(...) 暂时找不到 → undefined。
// SessionView 的 useExplorerStore 曾位于 if (!session) return null 之后：
// session 在/不在两次渲染 hooks 数量 16→14，React 报 #300 崩溃白屏。
test("会话短暂消失（projects:list 快照滞后）不抛 React #300 崩溃", async () => {
	await renderSessionView("s1");
	expect(screen.getByText("测试")).toBeTruthy();

	// 模拟 kernel projects:list 快照滞后：sessions 数组被整体替换（不含 s1），
	// 但 currentSessionId 仍保留（setAll 防御逻辑只清 currentSessionId 不删列表引用）。
	let thrown: unknown = null;
	try {
		await act(async () => {
			useProjectsStore.setState({
				sessions: [],
				currentProjectId: "p1",
				currentSessionId: "s1",
			});
		});
	} catch (e) {
		thrown = e;
	}
	// 修复前：React 抛 "Rendered fewer hooks than expected"（生产构建 #300）
	expect(thrown).toBeNull();
});

test("会话恢复后 SessionView 正常渲染（不残留崩溃状态）", async () => {
	// 先让 session 消失一帧（快照滞后），再恢复
	await act(async () => {
		useProjectsStore.setState({ sessions: [], currentSessionId: "s1" });
	});
	await act(async () => {
		useProjectsStore.setState({
			projects: [{ id: "p1", name: "P", cwd: "/work/p1", createdAt: 0 }],
			sessions: [
				{
					id: "s1",
					projectId: "p1",
					primaryAgent: "dev",
					title: "测试",
					createdAt: 0,
					lastActivity: 0,
					piSessionFile: "",
				},
			],
			currentProjectId: "p1",
			currentSessionId: "s1",
		});
	});
	await renderSessionView("s1");
	expect(screen.getByText("测试")).toBeTruthy();
});

// === 文件树面板（ExplorerPanel）===
// explorer store 状态在测试间共享，需手动重置
const { useExplorerStore } = await import("../src/store/explorer");

test("header 右上角有浏览器预览按钮（btn-browser-preview）", async () => {
	await renderSessionView("s1");
	const btn = screen.getByTestId("btn-browser-preview");
	expect(btn).toBeTruthy();
	// 位于 header 内、btn-explorer 之后
	const header = screen.getByTestId("session-view").querySelector("header");
	expect(header).not.toBeNull();
	expect(header!.contains(btn)).toBe(true);
	expect(
		header!
			.querySelector("button[data-testid='btn-explorer']")!
			.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING,
	).toBeTruthy();
});

test("header 含文件树按钮，点击后展开右侧面板", async () => {
	useExplorerStore.getState().setOpen(false);
	await renderSessionView("s1");
	const btn = screen.getByTestId("btn-explorer");
	expect(btn).toBeTruthy();
	// 图标基础尺寸 18px 且跟随 --font-scale 缩放（与 SettingsButton/ProjectItem 同口径）：
	// Icon 组件 size=1em + className 挂 calc(18px*var(--font-scale))
	const svg = btn.querySelector("svg");
	expect(svg?.getAttribute("width")).toBe("1em");
	expect(svg?.getAttribute("height")).toBe("1em");
	expect(svg?.getAttribute("class")).toContain(
		"text-[calc(18px*var(--font-scale))]",
	);

	// 初始面板收起
	expect(screen.queryByTestId("explorer-aside")).toBeNull();

	// 点击展开
	await act(async () => {
		fireEvent.click(screen.getByTestId("btn-explorer"));
	});
	expect(screen.getByTestId("explorer-aside")).toBeTruthy();

	// 再次点击收起
	await act(async () => {
		fireEvent.click(screen.getByTestId("btn-explorer"));
	});
	expect(screen.queryByTestId("explorer-aside")).toBeNull();
});

test("普通项目会话 header 仍显示 project.cwd（不回归）", async () => {
	// 普通项目会话：header 显示真实 cwd，差异化逻辑不影响老行为
	useProjectsStore.setState({
		projects: [{ id: "p1", name: "WaPi", cwd: "/work/wa-pi", createdAt: 0 }],
		sessions: [
			{
				id: "s1",
				projectId: "p1",
				primaryAgent: "dev",
				title: "会话",
				createdAt: 0,
				lastActivity: Date.now(),
				piSessionFile: "",
			},
		],
		currentProjectId: "p1",
		currentSessionId: "s1",
	});
	await renderSessionView("s1");
	// 与现有「渲染 header 标题 + 项目目录」测试一致，用 regex 匹配 cwd 子串
	expect(screen.getByText(/\/work\/wa-pi/)).toBeTruthy();
});

test("token 胶囊：有 usage 时显示 ↑↓/累计/缓存", () => {
	useSessionStore.setState({
		lastUsageBySession: {
			s1: { input: 3200, output: 1100, cacheRead: 1500, cacheWrite: 200 },
		},
		tokenTotals: {
			s1: {
				input: 6400,
				output: 2100,
				cacheRead: 1500,
				cacheWrite: 200,
				total: 10200,
			},
		},
	});
	useProjectsStore.setState({
		sessions: [
			{
				id: "s1",
				projectId: "p1",
				primaryAgent: "dev",
				title: "测试",
				createdAt: 0,
				lastActivity: 0,
				piSessionFile: "/tmp/s1.jsonl",
			},
		],
		projects: [{ id: "p1", name: "test", cwd: "/work/wa-pi", createdAt: 0 }],
	});
	render(<SessionView sessionId="s1" />);
	expect(screen.getByTestId("token-capsules")).toBeTruthy();
	// 数值是独立元素（主题要把数字单独做成方块）
	expect(screen.getByTestId("token-value-input").textContent).toBe("3.2K");
	expect(screen.getByTestId("token-value-output").textContent).toBe("1.1K");
	// 累计 = total（含 cacheRead/cacheWrite）：6400+2100+1500+200 = 10200 → 10.2K
	expect(screen.getByTestId("token-value-total").textContent).toBe("10.2K");
	// 缓存 = 整会话累计口径：cacheRead/(input+cacheRead+cacheWrite) = 1500/(6400+1500+200) ≈ 18.52% → 18.5%
	expect(screen.getByTestId("token-value-cache").textContent).toBe("18.5%");
});

test("token 胶囊：缓存命中率 ≥99.95% 时向下取整显示 99.9%，不显示误导的 100%", () => {
	useSessionStore.setState({
		// 19990/(10+19990+0) = 99.95%——四舍五入会显示 100%，但实际并非 100%
		lastUsageBySession: {
			s1: { input: 10, output: 100, cacheRead: 19990, cacheWrite: 0 },
		},
		tokenTotals: {
			s1: { input: 10, output: 100, cacheRead: 19990, cacheWrite: 0, total: 20100 },
		},
	});
	useProjectsStore.setState({
		sessions: [
			{
				id: "s1",
				projectId: "p1",
				primaryAgent: "dev",
				title: "测试",
				createdAt: 0,
				lastActivity: 0,
				piSessionFile: "/tmp/s1.jsonl",
			},
		],
		projects: [{ id: "p1", name: "test", cwd: "/work/wa-pi", createdAt: 0 }],
	});
	render(<SessionView sessionId="s1" />);
	expect(screen.getByTestId("token-capsules")).toBeTruthy();
	expect(screen.getByTestId("token-value-cache").textContent).toBe("99.9%");
	expect(screen.queryByText(/100%/)).toBeNull();
});

test("token 胶囊：有 contextUsage 时累计胶囊显示进度条", () => {
	// 占用/进度条只认官方 contextUsage：3200 / 128000 = 2.5% → 宽度 3%
	useSessionStore.setState({
		lastUsageBySession: {
			s1: { input: 3200, output: 1100, cacheRead: 0, cacheWrite: 0 },
		},
		tokenTotals: {
			s1: {
				input: 6400,
				output: 2100,
				cacheRead: 0,
				cacheWrite: 0,
				total: 8500,
			},
		},
		contextUsageBySession: { s1: { used: 3200, total: 128000, ratio: 0.025 } },
	});
	useProjectsStore.setState({
		sessions: [
			{
				id: "s1",
				projectId: "p1",
				primaryAgent: "dev",
				title: "测试",
				createdAt: 0,
				lastActivity: 0,
				piSessionFile: "/tmp/s1.jsonl",
			},
		],
		projects: [{ id: "p1", name: "test", cwd: "/work/wa-pi", createdAt: 0 }],
	});

	render(<SessionView sessionId="s1" />);

	expect(screen.getByTestId("token-capsules")).toBeTruthy();
	// 进度条存在且宽度为 3%（当前窗口占用 3200/128000 四舍五入，与累计 8500 无关）
	const progress = screen.getByTestId("token-progress");
	expect(progress).toBeTruthy();
	const fill = progress.querySelector(".token-progress-fill") as HTMLElement;
	expect(fill.style.width).toBe("3%");
	// 进度条上方显示当前窗口占用 token 数
	expect(screen.getByTestId("token-occupied").textContent).toContain("占用");
	expect(screen.getByTestId("token-value-used").textContent).toBe("3.2K");
});

test("token 胶囊：无 contextUsage 时累计胶囊不显示进度条", () => {
	// 无官方占用数据 → 不显示进度条/占用，仅弱化累计（本地估算已移除）
	useSessionStore.setState({
		lastUsageBySession: {
			s1: { input: 3200, output: 1100, cacheRead: 0, cacheWrite: 0 },
		},
		tokenTotals: {
			s1: {
				input: 6400,
				output: 2100,
				cacheRead: 0,
				cacheWrite: 0,
				total: 8500,
			},
		},
	});
	useProjectsStore.setState({
		sessions: [
			{
				id: "s1",
				projectId: "p1",
				primaryAgent: "dev",
				title: "测试",
				createdAt: 0,
				lastActivity: 0,
				piSessionFile: "/tmp/s1.jsonl",
			},
		],
		projects: [{ id: "p1", name: "test", cwd: "/work/wa-pi", createdAt: 0 }],
	});

	render(<SessionView sessionId="s1" />);

	// 胶囊组仍显示（有 lastUsage），进度条与「占用」不应存在，仅显示弱化累计
	expect(screen.getByTestId("token-capsules")).toBeTruthy();
	expect(screen.getByTestId("token-value-input").textContent).toBe("3.2K");
	expect(screen.getByTestId("token-value-output").textContent).toBe("1.1K");
	expect(screen.getByTestId("token-value-total").textContent).toBe("8.5K");
	expect(screen.queryByTestId("token-progress")).toBeNull();
	expect(screen.queryByTestId("token-occupied")).toBeNull();
});

test("token 胶囊：进度条极小占比也有最小可见宽度", () => {
	// 当前占用 100 / 128000 ≈ 0.078%，round 后为 0%
	useSessionStore.setState({
		lastUsageBySession: {
			s1: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		tokenTotals: {
			s1: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, total: 100 },
		},
		contextUsageBySession: { s1: { used: 100, total: 128000, ratio: 0.00078 } },
	});
	useProjectsStore.setState({
		sessions: [
			{
				id: "s1",
				projectId: "p1",
				primaryAgent: "dev",
				title: "测试",
				createdAt: 0,
				lastActivity: 0,
				piSessionFile: "/tmp/s1.jsonl",
			},
		],
		projects: [{ id: "p1", name: "test", cwd: "/work/wa-pi", createdAt: 0 }],
	});

	render(<SessionView sessionId="s1" />);

	expect(screen.getByTestId("token-capsules")).toBeTruthy();
	// 进度条存在且宽度 > 0（有最小可见宽度兜底）
	const progress = screen.getByTestId("token-progress");
	const fill = progress.querySelector(".token-progress-fill") as HTMLElement;
	expect(parseFloat(fill.style.width)).toBeGreaterThan(0);
});

test("token 胶囊：有 contextUsage 时进度条与「占用」用官方口径（与累计分离）", () => {
	// 占用/累计完全由 stats 驱动：占用 64K / 窗口 128K，累计独立为 90K
	useSessionStore.setState({
		lastUsageBySession: {
			s1: { input: 3200, output: 1100, cacheRead: 0, cacheWrite: 0 },
		},
		// 累计 = 90K（含缓存、含压缩前历史），与窗口占用无关
		tokenTotals: {
			s1: {
				input: 20000,
				output: 8000,
				cacheRead: 60000,
				cacheWrite: 2000,
				total: 90000,
			},
		},
		contextUsageBySession: { s1: { used: 64000, total: 128000, ratio: 0.5 } },
	});
	useProjectsStore.setState({
		sessions: [
			{
				id: "s1",
				projectId: "p1",
				primaryAgent: "dev",
				title: "测试",
				createdAt: 0,
				lastActivity: 0,
				piSessionFile: "/tmp/s1.jsonl",
			},
		],
		projects: [{ id: "p1", name: "test", cwd: "/work/wa-pi", createdAt: 0 }],
	});

	render(<SessionView sessionId="s1" />);

	// 累计仍显示 total：90K
	expect(screen.getByTestId("token-value-total").textContent).toBe("90K");
	// 进度条 = 当前窗口占用 64000/128000 = 50%
	const progress = screen.getByTestId("token-progress");
	const fill = progress.querySelector(".token-progress-fill") as HTMLElement;
	expect(fill.style.width).toBe("50%");
	// 占用 = contextUsage.used = 64K
	expect(screen.getByTestId("token-occupied").textContent).toContain("占用");
	expect(screen.getByTestId("token-value-used").textContent).toBe("64K");
	// 布局：占用胶囊（加强）在前、累计胶囊（弱化，独立一列）在后
	const occupied = screen.getByTestId("token-occupied");
	const totalEl = screen.getByTestId("token-total");
	expect(totalEl.className).toContain("token-capsule--total");
	expect(
		occupied.compareDocumentPosition(progress) & Node.DOCUMENT_POSITION_FOLLOWING,
	).toBeTruthy();
	expect(
		progress.compareDocumentPosition(totalEl) & Node.DOCUMENT_POSITION_FOLLOWING,
	).toBeTruthy();
});

test("token 胶囊：有子代理消耗时累计拆分主/子显示", () => {
	useSessionStore.setState({
		lastUsageBySession: {
			s1: { input: 3200, output: 1100, cacheRead: 0, cacheWrite: 0 },
		},
		// 合计 90K = 主 60K + 子 30K
		tokenTotals: {
			s1: {
				input: 20000,
				output: 8000,
				cacheRead: 60000,
				cacheWrite: 2000,
				total: 90000,
				main: 60000,
				subagent: 30000,
			},
		},
	});
	useProjectsStore.setState({
		sessions: [
			{
				id: "s1",
				projectId: "p1",
				primaryAgent: "dev",
				title: "测试",
				createdAt: 0,
				lastActivity: 0,
				piSessionFile: "/tmp/s1.jsonl",
			},
		],
		projects: [{ id: "p1", name: "test", cwd: "/work/wa-pi", createdAt: 0 }],
	});
	render(<SessionView sessionId="s1" />);
	// 两行显示：第一行累计合计，第二行主/子拆分
	expect(screen.getByTestId("token-value-total").textContent).toBe("90K");
	expect(screen.getByTestId("token-split").textContent).toContain(
		"主 60K · 子 30K",
	);
});

test("token 胶囊：无子代理消耗时累计不显示拆分", () => {
	useSessionStore.setState({
		lastUsageBySession: {
			s1: { input: 3200, output: 1100, cacheRead: 0, cacheWrite: 0 },
		},
		tokenTotals: {
			s1: {
				input: 20000,
				output: 8000,
				cacheRead: 60000,
				cacheWrite: 2000,
				total: 90000,
				main: 90000,
				subagent: 0,
			},
		},
	});
	useProjectsStore.setState({
		sessions: [
			{
				id: "s1",
				projectId: "p1",
				primaryAgent: "dev",
				title: "测试",
				createdAt: 0,
				lastActivity: 0,
				piSessionFile: "/tmp/s1.jsonl",
			},
		],
		projects: [{ id: "p1", name: "test", cwd: "/work/wa-pi", createdAt: 0 }],
	});
	render(<SessionView sessionId="s1" />);
	expect(screen.getByTestId("token-value-total").textContent).toBe("90K");
	expect(screen.queryByText(/主 90K/)).toBeNull();
});

test("token 胶囊：无 usage 时不显示", () => {
	useSessionStore.setState({
		lastUsageBySession: {},
		tokenTotals: {},
	});
	useProjectsStore.setState({
		sessions: [
			{
				id: "s1",
				projectId: "p1",
				primaryAgent: "dev",
				title: "测试",
				createdAt: 0,
				lastActivity: 0,
				piSessionFile: "/tmp/s1.jsonl",
			},
		],
		projects: [{ id: "p1", name: "test", cwd: "/work/wa-pi", createdAt: 0 }],
	});
	render(<SessionView sessionId="s1" />);
	expect(screen.queryByTestId("token-capsules")).toBeNull();
});

test("扩展 setStatus：聊天列底部状态栏（右对齐），清空后消失", async () => {
	useSessionStore.setState({
		extStatusBySession: { s1: { "pi-lens": "分析中 (3/5 文件)" } },
	});
	await renderSessionView("s1");
	const bar = screen.getByTestId("ext-status-bar");
	expect(bar.textContent).toContain("分析中 (3/5 文件)");
	// 右对齐（只占中间聊天列，不跨侧栏/文件树）
	expect(bar.className).toContain("justify-end");

	act(() => {
		useSessionStore.setState({ extStatusBySession: {} });
	});
	expect(screen.queryByTestId("ext-status-bar")).toBeNull();
});

test("扩展 setWidget：aboveEditor 在 Composer 上方、belowEditor 在下方渲染", async () => {
	useSessionStore.setState({
		extWidgetBySession: {
			s1: {
				"pi-goal": {
					lines: ["── 目标 ──", "进度 4/6"],
					placement: "aboveEditor" as const,
				},
				"pi-lens": {
					lines: ["上次分析：3 个文件"],
					placement: "belowEditor" as const,
				},
			},
		},
	});
	await renderSessionView("s1");
	// 默认收起（悬浮窄条）：显示 key + 首行预览，多行内容（第二行）不可见
	const goal = screen.getByTestId("ext-widget-pi-goal");
	expect(goal.textContent).toContain("pi-goal");
	expect(goal.textContent).toContain("── 目标 ──");
	expect(goal.textContent).not.toContain("进度 4/6");
	// 单行 widget 收起时预览即全文
	expect(screen.getByTestId("ext-widget-pi-lens").textContent).toContain(
		"上次分析：3 个文件",
	);

	// 点击窄条展开后：testid 转移到展开块，可见全部内容
	fireEvent.click(goal);
	const goalExpanded = screen.getByTestId("ext-widget-pi-goal");
	expect(goalExpanded.textContent).toContain("进度 4/6");
	// 回归：展开态头部不得把内部位置标识（aboveEditor/belowEditor）当文本渲染出来
	expect(goalExpanded.textContent).not.toContain("aboveEditor");
	expect(goalExpanded.textContent).not.toContain("belowEditor");

	// 点击"收起 ✕"回到窄条，完整内容消失
	fireEvent.click(screen.getByTestId("ext-widget-collapse-pi-goal"));
	const goalChip = screen.getByTestId("ext-widget-pi-goal");
	expect(goalChip.textContent).not.toContain("进度 4/6");
});

test("setStatus/setWidget 的 ANSI 颜色解析为内联样式", async () => {
	useSessionStore.setState({
		extStatusBySession: { s1: { "pi-lens": "\x1b[31m错误 3 个\x1b[39m" } },
		extWidgetBySession: {
			s1: {
				"pi-goal": {
					lines: ["\x1b[32m进度 4/6\x1b[39m", "第二行"],
					placement: "aboveEditor" as const,
				},
			},
		},
	});
	await renderSessionView("s1");

	// setStatus：颜色段为带内联样式的 span，ANSI 码不外泄
	const statusColored = screen.getByText("错误 3 个");
	expect(statusColored.style.color).toBe("#dc2626");
	expect(screen.getByTestId("ext-status-bar").textContent).not.toContain("\x1b");

	// setWidget 收起摘要：首行颜色解析
	const widget = screen.getByTestId("ext-widget-pi-goal");
	const summaryColored = screen.getByText("进度 4/6");
	expect(summaryColored.style.color).toBe("#34a853");

	// setWidget 展开正文：颜色仍解析，纯文本行保留
	fireEvent.click(widget);
	const bodyColored = screen.getByText("进度 4/6");
	expect(bodyColored.style.color).toBe("#34a853");
	const widgetExpanded = screen.getByTestId("ext-widget-pi-goal");
	expect(widgetExpanded.textContent).toContain("第二行");
	expect(widgetExpanded.textContent).not.toContain("\x1b");
});

test("运行中 Ctrl+Enter 发引导：附件随 /steer 请求发出并清空输入框附件", async () => {
	// provider 提供可用模型（composerDbDefaults.model = openai/gpt-4o），否则发送守卫拦截
	useProvidersStore.setState({
		providers: [
			{
				id: "prov-1",
				name: "OpenAI",
				slug: "openai",
				baseUrl: "",
				apiKey: "",
				api: "openai-completions",
				models: [{ id: "gpt-4o" }],
			},
		] as any,
	});
	// 运行中 + 无活跃引导 → Ctrl+Enter 走 /steer 分支（bug 场景）。
	// 注意清 queueBySession：前置用例残留的 steering 会触发「已有引导 → 降级 doSend」
	useSessionStore.setState({
		statusBySession: { s1: "thinking" },
		queueBySession: { s1: { steering: [], followUp: [] } },
	});
	// 预置附件草稿（图片 + 大文本片段）
	useComposerPrefsStore.setState({
		bySession: {
			s1: {
				text: "",
				model: "openai/gpt-4o",
				thinking: "disabled",
				attachments: [
					{ kind: "image", name: "shot.png", path: "/tmp/shot.png", size: 8 },
					{ kind: "snippet", name: "长文本", content: "一大段上下文" },
				],
			},
		} as any,
	});
	await renderSessionView("s1");

	// 输入文本后按 Ctrl+Enter
	// composer 输入框是 contentEditable div：直接设 textContent 后派发 input 事件
	const textbox = document.querySelector('[role="textbox"]')! as HTMLElement;
	textbox.textContent = "看这张图继续";
	fireEvent.input(textbox);
	await act(async () => {});
	console.log(
		"DBG status:",
		JSON.stringify(useSessionStore.getState().statusBySession),
	);
	console.log(
		"DBG prefs:",
		JSON.stringify(useComposerPrefsStore.getState().bySession["s1"]),
	);
	console.log(
		"DBG providers:",
		JSON.stringify(useProvidersStore.getState().providers.length),
	);
	await act(async () => {
		fireEvent.keyDown(textbox, { key: "Enter", ctrlKey: true });
	});
	console.log("DBG apiCalls:", JSON.stringify(apiCalls));

	// 附件随 /steer 请求发出（大文本 snippet 与图片一并透传）
	const calls = apiCalls.filter(
		(c) => c.method === "post" && c.path === "/api/sessions/s1/steer",
	);
	expect(calls).toHaveLength(1);
	expect(calls[0].body.text).toContain("看这张图继续");
	expect(calls[0].body.attachments).toEqual([
		{ kind: "image", name: "shot.png", path: "/tmp/shot.png", size: 8 },
		{ kind: "snippet", name: "长文本", content: "一大段上下文" },
	]);

	// 发送后输入框附件清空（此前 steer 分支漏清导致附件残留）
	await waitFor(() => {
		const prefs = useComposerPrefsStore.getState().bySession["s1"];
		expect(prefs?.attachments ?? []).toEqual([]);
	});
	// 乐观更新：文本进入引导队列
	const state = useSessionStore.getState();
	expect(state.queueBySession["s1"]!.steering).toContain("看这张图继续");
});

test("排队队列渲染技能/文件 chip（expandedTextToHtml 接入）", async () => {
	// 运行中 + 队列里是 expandTokens 展开后的文本（与真实数据流一致：
	// 乐观入队与 kernel queue_update 回传的都是展开后形态）
	useSessionStore.setState({
		statusBySession: { s1: "thinking" },
		queueBySession: {
			s1: {
				steering: ["/skill:brainstorm 先梳理思路"],
				followUp: ["看 #path:packages/App.tsx 这个文件"],
			},
		},
	});
	// 已启用技能（/skill:x 还原的 knownSkills 过滤源）
	useSkillsStore.setState({
		skills: [
			{ name: "brainstorm", description: "", path: "/tmp/skills/brainstorm" },
		],
	} as any);
	await renderSessionView("s1");

	const panel = document.querySelector('[data-testid="queue-panel"]')!;
	// steering 区：技能 chip（闪电胶囊）
	expect(panel.querySelector(".chip-skill")).toBeTruthy();
	expect(panel.querySelector(".chip-skill")!.textContent).toContain(
		"brainstorm",
	);
	// followUp 区：文件 chip（data-token 保留完整路径原文）
	expect(panel.querySelector(".chip-file")).toBeTruthy();
	expect(panel.querySelector(".chip-file")!.getAttribute("data-token")).toBe(
		"#[path:packages/App.tsx]",
	);
});

test("排队队列渲染引导附件为附件 chip（Attachments 尾段）", async () => {
	// 引导带附件时 kernel buildPromptContent 拼的尾段（queue_update 回传原样）：
	// 排队区应把它渲染为「附件:文件名」chip 而非纯文本原文
	useSessionStore.setState({
		statusBySession: { s1: "thinking" },
		queueBySession: {
			s1: {
				steering: [
					"继续优化\n\nAttachments:\n[path:C:/Users/co/.pi/agent/workdir/1787968432299/.wa-pi/uploads/pasted-text.txt]",
				],
				followUp: [],
			},
		},
	});
	await renderSessionView("s1");

	const panel = document.querySelector('[data-testid="queue-panel"]')!;
	const chip = panel.querySelector(".chip-attachment");
	expect(chip).toBeTruthy();
	expect(chip!.textContent).toContain("附件:pasted-text.txt");
	expect(chip!.getAttribute("data-token")).toBe(
		"path:C:/Users/co/.pi/agent/workdir/1787968432299/.wa-pi/uploads/pasted-text.txt",
	);
	// 尾段原文不再出现
	expect(panel.textContent).not.toContain("Attachments:");
});

test("排队队列渲染图片附件为「缩略图 + 图片:文件名」chip", async () => {
	useSessionStore.setState({
		statusBySession: { s1: "thinking" },
		queueBySession: {
			s1: {
				steering: ["看图\n\nAttachments:\n[path:/tmp/uploads/shot.png]"],
				followUp: [],
			},
		},
	});
	await renderSessionView("s1");

	const chip = document.querySelector('[data-testid="queue-panel"] .chip-attachment')!;
	expect(chip.querySelector("img.chip-attachment-thumb")).toBeTruthy();
	expect(chip.textContent).toBe("图片:shot.png");
});

test("排队队列渲染已知命令 /cmd 为命令 chip（knownCommands 白名单）", async () => {
	// 命令 chip 发送后展开为 /cmd 纯文本；排队区按已知命令名单还原为 chip
	useSessionStore.setState({
		statusBySession: { s1: "thinking" },
		queueBySession: {
			s1: {
				steering: ["/goal 开始规划"],
				followUp: [],
			},
		},
	});
	useCommandsStore.setState({
		allCommands: [{ name: "goal", source: "extension" }],
		commands: [{ name: "goal", source: "extension" }],
	} as any);
	await renderSessionView("s1");
	// SessionView 挂载时 useCommandsStore.load() 会用 mock 空响应覆盖 store——
	// 渲染稳定后重新注入命令清单（模拟 load 成功后的真实状态），触发重渲染
	useCommandsStore.setState({
		allCommands: [{ name: "goal", source: "extension" }],
		commands: [{ name: "goal", source: "extension" }],
	} as any);

	const panel = document.querySelector('[data-testid="queue-panel"]')!;
	const chip = await waitFor(() => {
		const el = panel.querySelector(".chip-command");
		if (!el) throw new Error("chip not yet");
		return el;
	});
	expect(chip).toBeTruthy();
	expect(chip!.getAttribute("data-token")).toBe("/[goal]");
	// 白名单外不误渲染
	expect(panel.querySelector(".chip-file")).toBeNull();
});

test("排队队列：knownSkills 未命中的 /skill:x 不渲染 chip（防误判）", async () => {
	useSessionStore.setState({
		statusBySession: { s1: "thinking" },
		queueBySession: {
			s1: {
				steering: ["/skill:not-a-real-skill 参数"],
				followUp: [],
			},
		},
	});
	await renderSessionView("s1");

	const panel = document.querySelector('[data-testid="queue-panel"]')!;
	expect(panel.querySelector(".chip-skill")).toBeNull();
	// 原样文本保留（可见而非丢失）
	expect(panel.textContent).toContain("/skill:not-a-real-skill");
});

test("排队队列：引导文字超长时限高滚动（不占满会话视野）", async () => {
	// 回归：引导文字无限换行时面板无高度约束，会把 MessageList 挤没占满整个视野
	useSessionStore.setState({
		statusBySession: { s1: "thinking" },
		queueBySession: {
			s1: {
				steering: ["超长引导文字".repeat(500)],
				followUp: [],
			},
		},
	});
	await renderSessionView("s1");

	const panel = document.querySelector('[data-testid="queue-panel"]')!;
	// 内容区必须有独立滚动容器：限高 + 纵向滚动；状态栏（停止/清空）留在滚动区外
	const scroll = panel.querySelector('[data-testid="queue-panel-content"]')!;
	expect(scroll).toBeTruthy();
	expect(scroll.className).toContain("max-h-[30vh]");
	expect(scroll.className).toContain("overflow-y-auto");
	// 超长内容仍完整渲染在滚动容器内（可见而非丢失）
	expect(scroll.textContent).toContain("超长引导文字");
});

// === 扩展 TUI 面板（ctx.ui.custom）与聊天列的联动 ===
const { useTuiPanelStore } = await import("../src/store/tui-panel");

// happy-dom 无布局：getBoundingClientRect 全为 0，宽度上报需手工桩实测宽度
function stubDockWidth(width: number) {
	const original = HTMLElement.prototype.getBoundingClientRect;
	HTMLElement.prototype.getBoundingClientRect = () =>
		({
			left: 0,
			top: 0,
			width,
			height: 0,
			right: width,
			bottom: 0,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		}) as DOMRect;
	return () => {
		HTMLElement.prototype.getBoundingClientRect = original;
	};
}

test("TUI 面板展开态禁用 Composer，收起后恢复可用", async () => {
	await renderSessionView("s1");
	const textbox = () =>
		screen
			.getByTestId("composer-input")
			.querySelector('[role="textbox"]')! as HTMLElement;
	expect(textbox().isContentEditable).toBe(true);

	// 展开态：键盘锁给面板，输入框不可编辑
	act(() => {
		useTuiPanelStore.getState().open("s1", {
			panelId: "p1",
			kind: "custom",
			title: "pi-goal-x",
			cols: 85,
			rows: 24,
			pending: 1,
		});
	});
	await act(async () => {});
	expect(textbox().isContentEditable).toBe(false);

	// 收起态：恢复可用
	act(() => {
		useTuiPanelStore.getState().collapse("s1");
	});
	expect(textbox().isContentEditable).toBe(true);
	act(() => {
		useTuiPanelStore.getState().close("s1");
	});
});

test("widget 宽度按容器实测宽度换算成列数上报 resize（panelId=w:<key>）", async () => {
	const restore = stubDockWidth(720); // 720 / 7.2 = 100 列
	try {
		useSessionStore.setState({
			extWidgetBySession: {
				s1: { "pi-goal": { lines: ["目标"], placement: "aboveEditor" as const } },
			},
		});
		await renderSessionView("s1");
		await waitFor(() => {
			expect(
				apiCalls.some(
					(c) =>
						c.method === "post" &&
						c.path === "/api/extensions/tui-input" &&
						c.body?.panelId === "w:pi-goal" &&
						c.body?.type === "resize" &&
						c.body?.cols === 100 &&
						c.body?.sessionId === "s1",
				),
			).toBe(true);
		});
	} finally {
		restore();
		act(() => {
			useSessionStore.setState({ extWidgetBySession: {} });
		});
	}
});

// === 扩展 widget chip 队列：默认靠右 + 自由拖动 + 位置持久化 ===

type RectSpec = { left: number; top: number; width: number; height: number };

// happy-dom 无布局（矩形全 0）：按元素分别给矩形桩，供拖动边界计算使用。
function stubRectsFor(entries: Array<[Element, RectSpec]>) {
	const original = HTMLElement.prototype.getBoundingClientRect;
	const mk = (r: RectSpec) =>
		({
			left: r.left,
			top: r.top,
			right: r.left + r.width,
			bottom: r.top + r.height,
			width: r.width,
			height: r.height,
			x: r.left,
			y: r.top,
			toJSON: () => ({}),
		}) as DOMRect;
	HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
		const hit = entries.find(([el]) => el === this);
		return mk(hit ? hit[1] : { left: 0, top: 0, width: 0, height: 0 });
	};
	return () => {
		HTMLElement.prototype.getBoundingClientRect = original;
	};
}

function setDockWidget() {
	useSessionStore.setState({
		extWidgetBySession: {
			s1: {
				"pi-goal": {
					lines: ["── 目标 ──", "进度 4/6"],
					placement: "aboveEditor" as const,
				},
			},
		},
	});
}

test("扩展 widget chip 队列：默认靠右对齐（内容自适应宽度，仍可溢出滚动）", async () => {
	setDockWidget();
	await renderSessionView("s1");
	const queue = screen.getByTestId("ext-widget-dock");
	// 靠右：容器 justify-end
	expect(queue.className).toContain("justify-end");
	// 轨道改成内容自适应宽度（去掉 flex-1），但仍受 max-w-full 限制、保留横向溢出滚动
	const track = queue.querySelector(".overflow-x-auto") as HTMLElement;
	expect(track.className).toContain("max-w-full");
	expect(track.className).not.toContain("flex-1");
});

test("扩展 widget chip 队列：拖动后按位移 translate，松手写入 localStorage", async () => {
	localStorage.removeItem(DOCK_STORAGE_KEY);
	setDockWidget();
	await renderSessionView("s1");
	const queue = screen.getByTestId("ext-widget-dock");
	const track = queue.querySelector(".overflow-x-auto") as HTMLElement;
	const anchor = queue.parentElement as HTMLElement;
	const column = anchor.parentElement as HTMLElement;
	const restore = stubRectsFor([
		[track, { left: 600, top: 300, width: 400, height: 30 }],
		[anchor, { left: 600, top: 700, width: 400, height: 120 }],
		[column, { left: 0, top: 0, width: 1000, height: 800 }],
	]);
	try {
		// 阈值内（2px）不算拖动
		fireEvent.pointerDown(queue, {
			pointerId: 1,
			clientX: 100,
			clientY: 100,
			button: 0,
		});
		fireEvent.pointerMove(queue, { pointerId: 1, clientX: 102, clientY: 100 });
		expect(queue.style.transform).toBe("translate(0px, 0px)");
		// 越过阈值 → 进入拖动，应用夹紧后的位移
		fireEvent.pointerMove(queue, { pointerId: 1, clientX: 60, clientY: 120 });
		expect(queue.style.transform).toBe("translate(-40px, 20px)");
		// 松手保存
		fireEvent.pointerUp(queue, { pointerId: 1 });
		expect(JSON.parse(localStorage.getItem(DOCK_STORAGE_KEY) as string)).toEqual({
			x: -40,
			y: 20,
		});
	} finally {
		restore();
		localStorage.removeItem(DOCK_STORAGE_KEY);
	}
});

test("扩展 widget chip 队列：下沿放宽到聊天列底部（可向下拖过输入框上沿）", async () => {
	localStorage.removeItem(DOCK_STORAGE_KEY);
	setDockWidget();
	await renderSessionView("s1");
	const queue = screen.getByTestId("ext-widget-dock");
	const track = queue.querySelector(".overflow-x-auto") as HTMLElement;
	const anchor = queue.parentElement as HTMLElement;
	const column = anchor.parentElement as HTMLElement;
	const restore = stubRectsFor([
		[track, { left: 600, top: 300, width: 390, height: 30 }],
		[anchor, { left: 600, top: 700, width: 400, height: 120 }],
		[column, { left: 0, top: 0, width: 1000, height: 800 }],
	]);
	try {
		fireEvent.pointerDown(queue, {
			pointerId: 1,
			clientX: 100,
			clientY: 100,
			button: 0,
		});
		// 向下拖 600px：放宽后 maxY = 聊天列底(800) − margin(4) − track 底(330) = 466，故被夹到 466
		// （未放宽时下沿取输入框上沿 700 → maxY 只有 366）
		fireEvent.pointerMove(queue, {
			pointerId: 1,
			clientX: 100,
			clientY: 700,
		});
		expect(queue.style.transform).toBe("translate(0px, 466px)");
		fireEvent.pointerUp(queue, { pointerId: 1 });
	} finally {
		restore();
		localStorage.removeItem(DOCK_STORAGE_KEY);
	}
});

test("扩展 widget chip 队列：重新挂载后从 localStorage 恢复位移", async () => {
	localStorage.setItem(DOCK_STORAGE_KEY, JSON.stringify({ x: -40, y: 20 }));
	try {
		setDockWidget();
		await renderSessionView("s1");
		const queue = screen.getByTestId("ext-widget-dock");
		expect(queue.style.transform).toBe("translate(-40px, 20px)");
	} finally {
		localStorage.removeItem(DOCK_STORAGE_KEY);
	}
});

test("扩展 widget chip 队列：阈值内小位移不吞点击（仍能展开）", async () => {
	setDockWidget();
	await renderSessionView("s1");
	const queue = screen.getByTestId("ext-widget-dock");
	const chip = screen.getByTestId("ext-widget-pi-goal");
	fireEvent.pointerDown(queue, {
		pointerId: 2,
		clientX: 100,
		clientY: 100,
		button: 0,
	});
	fireEvent.pointerMove(queue, { pointerId: 2, clientX: 102, clientY: 100 });
	fireEvent.pointerUp(queue, { pointerId: 2 });
	fireEvent.click(chip);
	// 展开成功：第二行内容可见
	expect(screen.getByTestId("ext-widget-pi-goal").textContent).toContain(
		"进度 4/6",
	);
});

test("扩展 widget chip 队列：拖动松手后的 click 被吞掉（不误展开）", async () => {
	setDockWidget();
	await renderSessionView("s1");
	const queue = screen.getByTestId("ext-widget-dock");
	const chip = screen.getByTestId("ext-widget-pi-goal");
	fireEvent.pointerDown(queue, {
		pointerId: 3,
		clientX: 100,
		clientY: 100,
		button: 0,
	});
	fireEvent.pointerMove(queue, { pointerId: 3, clientX: 60, clientY: 100 });
	fireEvent.pointerUp(queue, { pointerId: 3 });
	// 拖动结束时浏览器会补一个 click：必须被吞掉，不能展开
	fireEvent.click(chip);
	expect(screen.getByTestId("ext-widget-pi-goal").textContent).not.toContain(
		"进度 4/6",
	);
});

test("stats 慢于阈值时胶囊区显示骨架占位，返回后替换为真实胶囊", async () => {
	const stats = deferStats();
	const messages = deferMessages();
	await renderSessionView("s1");
	// 历史先到（「本轮」胶囊由消息的 usage 推导，胶囊组常驻）
	await act(async () => {
		messages.resolve({
			messages: [
				{
					message: {
						role: "assistant",
						content: [{ type: "text", text: "回答" }],
						timestamp: 1,
						model: "m",
						stopReason: "stop",
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
						},
					},
				},
			],
		});
	});
	// 阈值窗口内不闪骨架（热会话 stats 通常 ~0.1s 返回）
	expect(screen.queryByTestId("token-capsules-skeleton")).toBeNull();
	// 超过阈值仍未返回 → 胶囊区出骨架占位
	await waitFor(
		() => expect(screen.getByTestId("token-capsules-skeleton")).toBeTruthy(),
		{ timeout: 2000 },
	);
	expect(screen.queryByTestId("token-total")).toBeNull();

	await act(async () => {
		stats.resolve({
			stats: {
				tokens: { input: 100, output: 20, total: 120 },
				contextUsage: { used: 64, total: 128, ratio: 0.5 },
			},
		});
	});
	// 骨架撤除，真实胶囊接管
	await waitFor(() => {
		expect(screen.queryByTestId("token-capsules-skeleton")).toBeNull();
		expect(screen.getByTestId("token-total")).toBeTruthy();
	});
});

test("stats 在阈值内返回时不显示胶囊骨架（不闪）", async () => {
	const stats = deferStats();
	await renderSessionView("s1");
	// 阈值窗口内（远小于 CAPSULE_SKELETON_DELAY_MS）不应出现骨架——
	// 这段等待本身就是变异验证的抓手：延迟被改成 0 时这里会真红
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 60));
	});
	expect(screen.queryByTestId("token-capsules-skeleton")).toBeNull();
	await act(async () => {
		stats.resolve({ stats: { tokens: { input: 1, output: 2, total: 3 } } });
	});
	expect(screen.queryByTestId("token-capsules-skeleton")).toBeNull();
	// 过了阈值时间窗也不应补闪
	await new Promise((resolve) => setTimeout(resolve, 400));
	expect(screen.queryByTestId("token-capsules-skeleton")).toBeNull();
});

test("stats 返回空响应时胶囊骨架撤除，不残留永久占位", async () => {
	const stats = deferStats();
	await renderSessionView("s1");
	await waitFor(
		() => expect(screen.getByTestId("token-capsules-skeleton")).toBeTruthy(),
		{ timeout: 2000 },
	);
	await act(async () => {
		stats.resolve({});
	});
	await waitFor(
		() => expect(screen.queryByTestId("token-capsules-skeleton")).toBeNull(),
		{ timeout: 2000 },
	);
});

test("stats 挂起不阻塞会话加载：messages 到达即撤 loading，stats 迟到后仍回填 token", async () => {
	// 冷会话场景：/stats 要等 pi 进程就绪（实测 2.7~5s），/messages 直读 jsonl 只 0.1s。
	// 骨架必须只等 messages。
	const stats = deferStats();
	const messages = deferMessages();
	await renderSessionView("s1");
	expect(useSessionStore.getState().historyLoadingBySession["s1"]).toBe(true);

	const history: SessionMessage[] = [
		{
			agentName: undefined,
			message: { role: "user", content: "历史问题", timestamp: 1 },
		},
	];
	await act(async () => {
		messages.resolve({ messages: history });
	});

	// stats 仍未返回，但历史已就绪：loading 必须已撤
	await waitFor(() => {
		expect(useSessionStore.getState().historyLoadingBySession["s1"]).toBe(false);
	});
	expect(useSessionStore.getState().messagesBySession["s1"]).toHaveLength(1);
	expect(useSessionStore.getState().tokenTotals["s1"]).toBeUndefined();

	// stats 迟到 → token 胶囊数据回填，不影响已就绪的历史
	await act(async () => {
		stats.resolve({ stats: { tokens: { input: 10, output: 20, total: 30 } } });
	});
	await waitFor(() => {
		expect(useSessionStore.getState().tokenTotals["s1"]?.total).toBe(30);
	});
	expect(useSessionStore.getState().messagesBySession["s1"]).toHaveLength(1);
	expect(useSessionStore.getState().historyLoadingBySession["s1"]).toBe(false);
});

test("stats 先到、messages 后到：token 数据不被覆盖，loading 随 messages 撤除", async () => {
	const stats = deferStats();
	const messages = deferMessages();
	await renderSessionView("s1");

	await act(async () => {
		stats.resolve({
			stats: {
				tokens: { input: 5, output: 7, total: 12 },
				contextUsage: { used: 64, total: 128, ratio: 0.5 },
			},
		});
	});
	await waitFor(() => {
		expect(useSessionStore.getState().tokenTotals["s1"]?.total).toBe(12);
	});
	expect(useSessionStore.getState().historyLoadingBySession["s1"]).toBe(true);

	await act(async () => {
		messages.resolve({ messages: [] });
	});
	await waitFor(() => {
		expect(useSessionStore.getState().historyLoadingBySession["s1"]).toBe(false);
	});
	expect(useSessionStore.getState().tokenTotals["s1"]?.total).toBe(12);
	expect(useSessionStore.getState().contextUsageBySession["s1"]?.used).toBe(64);
});

test("token 胶囊：缓存命中率按整会话累计（主+子）计算，而非最近一条 assistant 的 lastUsage", () => {
	useSessionStore.setState({
		// lastUsage 故意给不同值：旧实现按它算 = 10/60 ≈ 16.7%
		lastUsageBySession: {
			s1: { input: 50, output: 0, cacheRead: 10, cacheWrite: 0 },
		},
		// 官方 stats（含子代理+warming）：200/(100+200+0) ≈ 66.67% → 66.6%
		tokenTotals: {
			s1: { input: 100, output: 0, cacheRead: 200, cacheWrite: 0, total: 300 },
		},
	});
	useProjectsStore.setState({
		sessions: [
			{
				id: "s1",
				projectId: "p1",
				primaryAgent: "dev",
				title: "测试",
				createdAt: 0,
				lastActivity: 0,
				piSessionFile: "/tmp/s1.jsonl",
			},
		],
		projects: [{ id: "p1", name: "test", cwd: "/work/wa-pi", createdAt: 0 }],
	});
	render(<SessionView sessionId="s1" />);
	expect(screen.getByTestId("token-value-cache").textContent).toBe("66.6%");
	// 旧实现按 lastUsage 算会得 16.7%：数值必须来自整会话累计口径
	expect(screen.queryByText(/16\.7%/)).toBeNull();
});
