// Composer / NewSessionPane 发送链路 × @ 智能体直达委派（任务 13）：
// 有卡片发送的请求体契约（delegationId host_ 前缀 / delegations 附件原样 / text=构造文本）、
// 运行中绕过 /steer 直发 prompt、仅卡片可发送（锁定态文字不可共存）、
// optimisticSend 的乐观卡片行与 rollbackHostDelegation、NewSessionPane 标题与请求体、
// error(session.delegationsInvalid) 校验失败回滚。
// 文案断言锁 zh（.env.test 的 WA_PI_LANG）。
import "./mock-composer-db";
import { test, expect, mock, beforeEach, afterEach } from "bun:test";
import {
	render,
	screen,
	fireEvent,
	waitFor,
	act,
	cleanup,
} from "@testing-library/react";
import { composerDbDefaults, composerDbSessions, composerDbNewSessionIds } from "./mock-composer-db";
import { disconnectEvents } from "../src/events";
import { useProvidersStore } from "../src/store/providers";
import { useProjectsStore } from "../src/store/projects";
import { useSkillsStore } from "../src/store/skills";
import { useCommandsStore } from "../src/store/commands";
import { useAgentsStore } from "../src/store/agents";
import { useImageRevisionStore } from "../src/store/image-revision";
import { useSessionStore } from "../src/store/session";
import { useComposerPrefsStore } from "../src/store/composer-prefs";
import type { DelegationDraft } from "../src/store/composer-prefs";
import type { AgentConfig, DelegationSpec } from "@wa-pi/shared";
import { buildHostDelegationUserText } from "@wa-pi/shared";
import type { SDKEventEnvelope } from "@wa-pi/shared";
import { expandTokens } from "../src/quick-invoke/tokens";

const sent: { path: string; body?: any }[] = [];
// P-F5：置位后下一次 api.post 返回 reject（HTTP 请求本身失败，如网络错误）
let failNextPost = false;

// App mount 的 projects load 会用响应覆盖本地 projects/sessions：
// 一体化渲染用例把预置数据放进 holder，mock 的 /api/projects 据此返回
const projectsFixture: { projects?: unknown[]; sessions?: unknown[] } = {};
const providersFixture: unknown[] = [];

mock.module("../src/api-client", () => ({
	api: {
		// App 一体化渲染（SessionView/新建页）时各 store mount load 会把响应字段整块写入：
		// 按路径返回安全空结构，避免 {} 把 skills/providers 等数组字段覆盖成 undefined 渲染崩溃
		get: (path: string) =>
			Promise.resolve(
				path.includes("/messages")
					? { messages: [] }
					: path.includes("/api/providers")
						? { providers: providersFixture }
						: path.includes("/api/projects")
						? {
								projects: projectsFixture.projects ?? [],
								sessions: projectsFixture.sessions ?? [],
							}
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
		post: (path: string, body?: any) => {
			sent.push({ path, body });
			// P-F5：failNextPost 置位时模拟 HTTP 请求本身失败（网络错误），测试回滚
			if (failNextPost) {
				failNextPost = false;
				return Promise.reject(new Error("网络错误"));
			}
			return Promise.resolve({});
		},
		put: () => Promise.resolve({}),
		del: () => Promise.resolve({}),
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

import { Composer } from "../src/components/Composer";
import { NewSessionPane } from "../src/components/NewSessionPane";
import { App } from "../src/App";
import { emitEventForTesting } from "../src/events";

/** 委派附件样例（AttachmentDraft 与 AttachmentRef 同构，发送时原样透传） */
const delegationFile = {
	kind: "file" as const,
	name: "a.txt",
	path: "/uploads/a.txt",
	size: 1,
};

/** 委派卡片草稿样例：agent 用内置类型 Explore，task 带 chip token 验证发送链路展开 */
const makeDraft = (): DelegationDraft => ({
	id: "d1",
	agent: "Explore",
	agentLabel: "探索子智能体",
	task: "梳理 $[x] 代码",
	model: null,
	thinking: null,
	attachRounds: 0,
	attachments: [delegationFile],
});

/** 草稿 → 发送期 DelegationSpec 的期望值（契约：task 经 expandTokens，其余直拷/透传） */
const expectedSpec = (d: DelegationDraft): DelegationSpec => ({
	agent: d.agent,
	task: expandTokens(d.task),
	model: d.model,
	thinking: d.thinking,
	attachRounds: d.attachRounds,
	attachments: d.attachments,
});

/** 把文本写入 contenteditable textbox 并触发 input 事件 */
function typeIntoComposer(value: string) {
	const textbox = screen
		.getByTestId("composer-input")
		.querySelector('[role="textbox"]') as HTMLElement;
	textbox.textContent = value;
	fireEvent.input(textbox);
	return textbox;
}

/**
 * 构造 beforeinput 事件并派发（happy-dom 的 InputEvent 不透传 inputType/data，
 * 用 Event + defineProperty 注入；React 合成事件读 nativeEvent 同名字段）。
 */
/** 把文本写进委派弹窗的任务编辑器（delegation-task-box 内部的 contenteditable） */
function typeIntoTaskBox(value: string) {
	const editor = screen
		.getByTestId("delegation-task-box")
		.querySelector('[role="textbox"]') as HTMLElement;
	editor.textContent = value;
	fireEvent.input(editor);
}

// 锁定态改为编辑器 contenteditable=false（不可编辑），不再有 beforeinput 拦截（任务 1）

const agentCfg = (displayName: string, askTo: string[] = []): AgentConfig => ({
	displayName,
	avatar: "",
	avatarColor: "",
	description: "",
	model: "m",
	thinking: "default",
	tools: [],
	skills: [],
	mcpServers: [],
	partners: { askTo },
});

function pushProvidersFixture() {
	providersFixture.push({
		id: "prov-openai",
		name: "openai",
		api: "openai-completions",
		baseUrl: "",
		apiKey: "",
		models: [{ id: "gpt-4o", contextWindow: 128000, maxTokens: 4096 }],
	});
}

beforeEach(() => {
	sent.length = 0;
	failNextPost = false;
	delete projectsFixture.projects;
	delete projectsFixture.sessions;
	providersFixture.length = 0;
	pushProvidersFixture();
	disconnectEvents();
	composerDbDefaults.model = null;
	for (const k of Object.keys(composerDbSessions)) delete composerDbSessions[k];
	for (const k of Object.keys(composerDbNewSessionIds))
		delete composerDbNewSessionIds[k];
	useProjectsStore.setState({
		projects: [{ id: "p1", name: "p1", cwd: "/proj/p1", createdAt: 0 }],
		sessions: [
			{
				id: "s1",
				projectId: "p1",
				primaryAgent: "dev",
				title: "t",
				createdAt: 0,
				lastActivity: 0,
				piSessionFile: "",
			},
		],
		currentProjectId: "p1",
		currentSessionId: "s1",
	});
	useProvidersStore.setState({
		providers: [
			{
				id: "prov-openai",
				name: "openai",
				api: "openai-completions",
				baseUrl: "",
				apiKey: "",
				models: [{ id: "gpt-4o", contextWindow: 128000, maxTokens: 4096 }],
			},
		],
	});
	useComposerPrefsStore.setState({
		defaults: { model: null, thinkingByModel: {} },
		bySession: {},
		loadedBySession: {},
		newSessionIds: {},
	});
	useSessionStore.setState({
		messagesBySession: {},
		streamingBySession: {},
		statusBySession: {},
		optimisticEchoBySession: {},
		queueBySession: {},
		// 多槽凭据跨用例清空：单槽时同会话新写入会覆盖旧键，多槽后残留会污染断言
		hostEchoBySession: {},
	});
	useCommandsStore.setState({ commands: [], allCommands: [], loading: false });
	useSkillsStore.setState({
		skills: [],
		allSkills: [],
		dirs: [],
		disabledSkills: [],
		builtinDir: "",
		loading: false,
		load: () => {},
		setAll: () => {},
		toggleSkill: () => {},
	});
	useAgentsStore.setState({
		// askTo 只配内置 general-purpose：避免 named agent 与内置类型同名产生重复候选（既有菜单行为，与本任务无关）
		list: [agentCfg("dev", ["general-purpose"]), agentCfg("Scout")],
		configs: {},
	});
	useImageRevisionStore.setState({ revisions: {} });
});

afterEach(() => {
	cleanup();
	useSkillsStore.setState(useSkillsStore.getInitialState(), true);
});

function lastPromptBody() {
	return sent.filter((s) => s.path.includes("/prompt")).at(-1)?.body;
}

test("有卡片时发送：请求体含 delegationId(host_ 前缀) 与 delegations（附件 Draft 原样），text 为空串或已有文字；发送后 prefs.text/attachments/delegations 清空", async () => {
	const d = makeDraft();
	composerDbSessions["s1"] = {
		model: "openai/gpt-4o",
		attachments: [],
		text: "",
		delegations: [d],
	};
	render(<Composer sessionId="s1" agentName="dev" />);
	await waitFor(() =>
		expect(
			useComposerPrefsStore.getState().bySession["s1"]?.delegations?.length,
		).toBe(1),
	);
	fireEvent.click(screen.getByTestId("composer-send"));
	await waitFor(() => expect(lastPromptBody()).toBeTruthy());
	const body = lastPromptBody()!;
	const spec = expectedSpec(d);
	const expectedText = buildHostDelegationUserText([spec]);
	// text 一律为构造文本（卡片存在时输入框文本视为空）
	expect(body.text).toBe(expectedText);
	// delegationId 带 host_ 前缀
	expect(body.delegationId).toMatch(/^host_/);
	// delegations：task 已展开、附件 Draft 原样透传
	expect(body.delegations).toEqual([spec]);
	// 发送后清空
	const prefs = useComposerPrefsStore.getState().bySession["s1"]!;
	expect(prefs.text).toBe("");
	expect(prefs.attachments).toEqual([]);
	expect(prefs.delegations).toEqual([]);

	// 变体：输入框残留裸「@」（锁定态可能遗留）→ 一律视为空，仍发构造文本
	sent.length = 0;
	composerDbSessions["s1"] = {
		model: "openai/gpt-4o",
		attachments: [],
		text: "@",
		delegations: [d],
	};
	cleanup();
	render(<Composer sessionId="s1" agentName="dev" />);
	await waitFor(() =>
		expect(
			useComposerPrefsStore.getState().bySession["s1"]?.delegations?.length,
		).toBe(1),
	);
	fireEvent.click(screen.getByTestId("composer-send"));
	await waitFor(() => expect(lastPromptBody()).toBeTruthy());
	expect(lastPromptBody()!.text).toBe(expectedText);
	expect(lastPromptBody()!.text).not.toBe("@");
});

// B 轮规则（2026-12-04）：有文字时也可插入卡片（文字置灰锁定），点发送只触发委托——
// 请求体 text 仍是委派摘要（用户文字不发出），发送后卡片移除、用户文字保留并恢复可编辑。
test("带文字+卡片发送：请求体 text 仍为委派摘要（不含用户文字）；发送后用户文字保留、卡片与附件清空、输入框恢复可编辑", async () => {
	const d = makeDraft();
	composerDbSessions["s1"] = {
		model: "openai/gpt-4o",
		attachments: [],
		text: "帮我分析这段代码",
		delegations: [d],
	};
	render(<Composer sessionId="s1" agentName="dev" />);
	await waitFor(() =>
		expect(
			useComposerPrefsStore.getState().bySession["s1"]?.delegations?.length,
		).toBe(1),
	);
	const editor = screen
		.getByTestId("composer-input")
		.querySelector('[role="textbox"]') as HTMLElement;
	// 有卡片：文字置灰不可编辑（锁定态），文字仍在输入框
	await waitFor(() =>
		expect(editor.getAttribute("contenteditable")).toBe("false"),
	);
	await waitFor(() => expect(editor.textContent).toBe("帮我分析这段代码"));
	fireEvent.click(screen.getByTestId("composer-send"));
	await waitFor(() => expect(lastPromptBody()).toBeTruthy());
	const spec = expectedSpec(d);
	const expectedText = buildHostDelegationUserText([spec]);
	// 请求体 text 仍是委派摘要（用户文字不发出）
	expect(lastPromptBody()!.text).toBe(expectedText);
	expect(lastPromptBody()!.text).not.toContain("帮我分析这段代码");
	expect(lastPromptBody()!.delegationId).toMatch(/^host_/);
	expect(lastPromptBody()!.delegations).toEqual([spec]);
	// 发送后：卡片与附件清空，用户文字保留
	const prefs = useComposerPrefsStore.getState().bySession["s1"]!;
	expect(prefs.delegations).toEqual([]);
	expect(prefs.attachments).toEqual([]);
	expect(prefs.text).toBe("帮我分析这段代码");
	// 输入框恢复可编辑（卡片清空后 delegationLocked=false），文字仍在输入框
	await waitFor(() =>
		expect(editor.getAttribute("contenteditable")).toBe("true"),
	);
	expect(editor.textContent).toBe("帮我分析这段代码");
});

test("有卡片且会话运行中：走 prompt 端点而不是 /steer（不调用 steer 的 api.post）", async () => {
	const d = makeDraft();
	composerDbSessions["s1"] = {
		model: "openai/gpt-4o",
		attachments: [],
		delegations: [d],
	};
	render(<Composer sessionId="s1" agentName="dev" isRunning />);
	await waitFor(() =>
		expect(
			useComposerPrefsStore.getState().bySession["s1"]?.delegations?.length,
		).toBe(1),
	);
	// Ctrl+Enter 触发 handleSendSteer：有卡片时必须直发 prompt，不走 /steer
	const textbox = screen
		.getByTestId("composer-input")
		.querySelector('[role="textbox"]') as HTMLElement;
	fireEvent.keyDown(textbox, { key: "Enter", ctrlKey: true });
	await waitFor(() => expect(lastPromptBody()).toBeTruthy());
	// 无 /steer 调用
	expect(sent.some((s) => s.path.includes("/steer"))).toBe(false);
	const body = lastPromptBody()!;
	expect(body.delegationId).toMatch(/^host_/);
	expect(body.delegations).toEqual([expectedSpec(d)]);
	// 运行中：乐观排队文本与请求体一致（构造文本）
	expect(useSessionStore.getState().queueBySession["s1"]?.followUp).toEqual([
		buildHostDelegationUserText([expectedSpec(d)]),
	]);
	// 发送后清空
	expect(useComposerPrefsStore.getState().bySession["s1"]?.delegations).toEqual([]);
});

test("hasContent：仅卡片 → 可发送；文字与卡片同时存在不可能（卡片存在时文字被锁定）", async () => {
	const d = makeDraft();
	composerDbSessions["s1"] = {
		model: "openai/gpt-4o",
		attachments: [],
		delegations: [d],
	};
	render(<Composer sessionId="s1" agentName="dev" />);
	await waitFor(() =>
		expect(
			useComposerPrefsStore.getState().bySession["s1"]?.delegations?.length,
		).toBe(1),
	);
	// 仅卡片（无文字无附件）：发送按钮可用
	const sendBtn = screen.getByTestId("composer-send") as HTMLButtonElement;
	expect(sendBtn.disabled).toBe(false);
	// 锁定：编辑器 contenteditable=false（文字与卡片不可能共存）
	const editor = screen
		.getByTestId("composer-input")
		.querySelector('[role="textbox"]') as HTMLElement;
	expect(editor.getAttribute("contenteditable")).toBe("false");
});

test("optimisticSend 带 host：store 立即出现 user 消息与 role=custom(wa-pi-delegation) 消息（details.toolCallId = delegationId，subagents=[]）", () => {
	const d = makeDraft();
	const delegationId = "host_x1";
	const delegations = [expectedSpec(d)];
	act(() => {
		useSessionStore.getState().optimisticSend("s1", "已委派：探索子智能体", "dev", undefined, {
			delegationId,
			delegations,
			drafts: [d],
		});
	});
	const msgs = useSessionStore.getState().messagesBySession["s1"]!;
	expect(msgs.length).toBe(2);
	const user = msgs[0]!.message;
	expect(user.role).toBe("user");
	expect((user as any).content).toBe("已委派：探索子智能体");
	expect((user as any).optimistic).toBe(true);
	const custom = msgs[1]!.message as any;
	// 行头显示用：委派卡片行带主代理名（与历史装载的 {message, agentName} 同形）
	expect(msgs[1]!.agentName).toBe("dev");
	expect(custom.role).toBe("custom");
	expect(custom.customType).toBe("wa-pi-delegation");
	expect(custom.content).toBe("");
	expect(custom.display).toBe(true);
	expect(custom.details.toolCallId).toBe("host_x1");
	expect(custom.details.delegations).toEqual(delegations);
	expect(custom.details.subagents).toEqual([]);
	expect(custom.details.interrupted).toBe(false);
	// 回滚凭据已记录
	// 多槽：按批次 id 分键
	expect(useSessionStore.getState().hostEchoBySession["s1"]).toEqual({
		host_x1: [d],
	});
});

test("rollbackHostDelegation：删除末尾匹配的乐观 user+custom 行、返回 drafts 并清除记录；无记录返回 null；user 已被回声替换时只删 custom 行", () => {
	const d = makeDraft();
	act(() => {
		useSessionStore.getState().optimisticSend("s1", "已委派：探索子智能体", "dev", undefined, {
			delegationId: "host_x1",
			delegations: [expectedSpec(d)],
			drafts: [d],
		});
	});
	const drafts = useSessionStore.getState().rollbackHostDelegation("s1");
	// 返回卡片草稿供还回输入框
	expect(drafts).toEqual([d]);
	// 两条乐观行都被删掉
	expect(useSessionStore.getState().messagesBySession["s1"]).toEqual([]);
	// 记录清除：重复回滚返回 null
	expect(useSessionStore.getState().hostEchoBySession["s1"]).toBeUndefined();
	expect(useSessionStore.getState().rollbackHostDelegation("s1")).toBeNull();

	// 防御边界：SDK 回声已替换乐观 user 行（optimistic 标记消失）→ 只删 custom，user 保留
	act(() => {
		useSessionStore.setState({
			messagesBySession: {
				s1: [
					{
						message: {
							role: "user",
							content: "已委派：探索子智能体",
							timestamp: 1,
						},
						sessionId: "s1",
					},
					{
						message: {
							role: "custom",
							customType: "wa-pi-delegation",
							content: "",
							display: true,
							timestamp: 2,
							details: {
								toolCallId: "host_x2",
								delegations: [],
								subagents: [],
								interrupted: false,
							},
						},
						sessionId: "s1",
					},
				],
			},
			hostEchoBySession: { s1: { host_x2: [d] } },
		});
	});
	const drafts2 = useSessionStore.getState().rollbackHostDelegation("s1");
	expect(drafts2).toEqual([d]);
	const remain = useSessionStore.getState().messagesBySession["s1"]!;
	expect(remain.length).toBe(1);
	expect(remain[0]!.message.role).toBe("user");
});

test("NewSessionPane：仅卡片发送时标题取 buildHostDelegationUserText 前 20 字；请求体同样带 delegations", async () => {
	composerDbNewSessionIds["p1"] = "draft-s1";
	const d = makeDraft();
	composerDbSessions["draft-s1"] = {
		model: "openai/gpt-4o",
		attachments: [],
		delegations: [d],
	};
	render(<NewSessionPane />);
	await waitFor(() =>
		expect(
			useComposerPrefsStore.getState().bySession["draft-s1"]?.delegations
				?.length,
		).toBe(1),
	);
	fireEvent.click(screen.getByTestId("composer-send"));
	await waitFor(() => expect(lastPromptBody()).toBeTruthy());
	const spec = expectedSpec(d);
	const expectedText = buildHostDelegationUserText([spec]);
	const body = lastPromptBody()!;
	expect(body.text).toBe(expectedText);
	expect(body.delegationId).toMatch(/^host_/);
	expect(body.delegations).toEqual([spec]);
	// 标题取构造文本前 20 字
	const session = useProjectsStore.getState().sessions.at(-1)!;
	expect(session.title).toBe(expectedText.slice(0, 20));
	// 草稿 prefs 清空
	expect(
		useComposerPrefsStore.getState().bySession["draft-s1"]?.delegations,
	).toEqual([]);
});

// B 轮规则：NewSessionPane 带文字+卡片发送同样只发委托、文字保留、标题取摘要前 20 字
test("NewSessionPane 带文字+卡片发送：只发委派摘要、用户文字保留、标题取摘要前 20 字", async () => {
	composerDbNewSessionIds["p1"] = "draft-s1";
	const d = makeDraft();
	composerDbSessions["draft-s1"] = {
		model: "openai/gpt-4o",
		attachments: [],
		text: "帮我分析这段代码",
		delegations: [d],
	};
	render(<NewSessionPane />);
	await waitFor(() =>
		expect(
			useComposerPrefsStore.getState().bySession["draft-s1"]?.delegations
				?.length,
		).toBe(1),
	);
	fireEvent.click(screen.getByTestId("composer-send"));
	await waitFor(() => expect(lastPromptBody()).toBeTruthy());
	const spec = expectedSpec(d);
	const expectedText = buildHostDelegationUserText([spec]);
	const body = lastPromptBody()!;
	// 请求体 text 仍是委派摘要（用户文字不发出）
	expect(body.text).toBe(expectedText);
	expect(body.text).not.toContain("帮我分析这段代码");
	expect(body.delegationId).toMatch(/^host_/);
	expect(body.delegations).toEqual([spec]);
	// 标题仍取摘要前 20 字（不以用户文字为题）
	const session = useProjectsStore.getState().sessions.at(-1)!;
	expect(session.title).toBe(expectedText.slice(0, 20));
	// 发送后：卡片清空、用户文字保留
	const prefs = useComposerPrefsStore.getState().bySession["draft-s1"]!;
	expect(prefs.delegations).toEqual([]);
	expect(prefs.text).toBe("帮我分析这段代码");
});

test("弹窗接线：空框 @ 选中内置类型 → 打开 DelegationDialog；确认新建卡片（新 id）；点卡片编辑确认后保留原 id", async () => {
	composerDbSessions["s1"] = { model: "openai/gpt-4o", attachments: [] };
	render(<Composer sessionId="s1" agentName="dev" />);
	// 空框输入 @ → 弹候选 → 选中「探索子智能体」
	const editor = typeIntoComposer("@");
	expect(screen.getByTestId("quick-invoke-menu")).toBeTruthy();
	fireEvent.click(screen.getByText("探索子智能体"));
	// onAgentMention → 打开委派弹窗
	await waitFor(() =>
		expect(screen.getByTestId("delegation-dialog")).toBeTruthy(),
	);
	// task 必填：填入后才能确认
	// 文本要写进 task-box 内部的 ComposerTextarea（fireEvent 不向下传播）
	typeIntoTaskBox("梳理代码");
	fireEvent.click(screen.getByTestId("delegation-confirm"));
	await waitFor(() =>
		expect(
			useComposerPrefsStore.getState().bySession["s1"]?.delegations?.length,
		).toBe(1),
	);
	const created = useComposerPrefsStore.getState().bySession["s1"]!
		.delegations![0]!;
	expect(created.agent).toBe("Explore");
	expect(created.agentLabel).toBe("探索子智能体");
	expect(created.task).toBe("梳理代码");
	// 新建：id 不应复用任何草稿 id（非固定值）
	expect(created.id.length).toBeGreaterThan(10);
	// 编辑：点卡片主体 → 弹窗回填 → 确认后 id 保留
	fireEvent.click(screen.getByTestId("delegation-card"));
	await waitFor(() =>
		expect(screen.getByTestId("delegation-dialog")).toBeTruthy(),
	);
	typeIntoTaskBox("梳理架构");
	fireEvent.click(screen.getByTestId("delegation-confirm"));
	await waitFor(() => {
		const list = useComposerPrefsStore.getState().bySession["s1"]!.delegations!;
		expect(list.length).toBe(1);
		expect(list[0]!.task).toBe("梳理架构");
	});
	const edited = useComposerPrefsStore.getState().bySession["s1"]!.delegations![0]!;
	expect(edited.id).toBe(created.id);
});

test("弹窗 isHistoryAvailable 接线（P-F4）：会话无消息 → 附带开关禁用；有历史 → 可用", async () => {
	composerDbSessions["s1"] = { model: "openai/gpt-4o", attachments: [] };
	render(<Composer sessionId="s1" agentName="dev" />);
	// 空框 @ → 打开委派弹窗
	typeIntoComposer("@");
	fireEvent.click(screen.getByText("探索子智能体"));
	await waitFor(() =>
		expect(screen.getByTestId("delegation-dialog")).toBeTruthy(),
	);
	// 会话无消息（messagesBySession 为空）→ 附带开关禁用 + 「暂无历史记录」提示
	const toggle = screen.getByTestId(
		"delegation-attach-toggle",
	) as HTMLInputElement;
	expect(toggle.disabled).toBe(true);
	expect(screen.getByText("新会话暂无历史记录")).toBeTruthy();
	// 写入一条历史消息 → 开关立即可用（history.length > 0）
	act(() => {
		useSessionStore.setState({
			messagesBySession: {
				s1: [
					{
						message: { role: "user", content: "你好", timestamp: 1 },
						agentName: undefined,
						sessionId: "s1",
					},
				],
			},
		});
	});
	await waitFor(() =>
		expect(
			(screen.getByTestId("delegation-attach-toggle") as HTMLInputElement)
				.disabled,
		).toBe(false),
	);
	expect(screen.queryByText("新会话暂无历史记录")).toBeNull();
});

test("校验失败回滚：error(session.delegationsInvalid) → 乐观卡片行移除、卡片草稿还回输入框、错误消息照常 append", async () => {
	const d = makeDraft();
	// 空项目态渲染 App：仅注册事件监听，不渲染 SessionView（避免历史拉取干扰）；
	// 事件自带 sessionId 精确路由到 s1，无需 currentSessionId
	useProjectsStore.setState({
		projects: [],
		sessions: [],
		currentProjectId: null,
		currentSessionId: null,
	});
	useSessionStore.getState().clear();
	await act(async () => {
		render(<App />);
		await new Promise((r) => setTimeout(r, 0));
	});
	// 模拟发送：乐观置入 user + custom 两行（卡片暂不在输入框）
	act(() => {
		useSessionStore.getState().optimisticSend("s1", "已委派：探索子智能体", "dev", undefined, {
			delegationId: "host_x1",
			delegations: [expectedSpec(d)],
			drafts: [d],
		});
	});
	expect(useSessionStore.getState().messagesBySession["s1"]!.length).toBe(2);
	// kernel 校验失败广播
	act(() => {
		emitEventForTesting({
			type: "error",
			code: "session.delegationsInvalid",
			message: "delegations invalid",
			sessionId: "s1",
			agentName: "dev",
		} as any);
	});
	const s = useSessionStore.getState();
	const msgs = s.messagesBySession["s1"]!;
	// 只剩错误 assistant 消息（乐观 user + custom 都被回滚）
	expect(msgs.length).toBe(1);
	expect((msgs[0]!.message as any).role).toBe("assistant");
	expect((msgs[0]!.message as any).stopReason).toBe("error");
	// 状态复位 + 记录清除
	expect(s.statusBySession["s1"]).toBe("idle");
	expect(s.hostEchoBySession["s1"]).toBeUndefined();
	// 卡片草稿还回输入框（可直接修正后重发）
	expect(useComposerPrefsStore.getState().bySession["s1"]?.delegations).toEqual([d]);
});

// B 轮规则：带文字发送后文字保留；校验失败回滚后卡片回到输入框、文字仍在（重新置灰锁定）
test("校验失败回滚（带文字）：卡片回到输入框、用户文字仍在且重新锁定置灰", async () => {
	const d = makeDraft();
	composerDbSessions["s1"] = {
		model: "openai/gpt-4o",
		attachments: [],
		text: "帮我分析这段代码",
		delegations: [d],
	};
	// App 一体化渲染：projects 带 s1 + currentSessionId=s1 → SessionView 内含真实 Composer，
	// error 事件监听也随之注册（/messages mock 返回空历史，SessionView 不崩）
	projectsFixture.projects = [{ id: "p1", name: "p1", cwd: "/proj/p1", createdAt: 0 }];
	projectsFixture.sessions = [{ id: "s1", projectId: "p1", primaryAgent: "dev", title: "t", createdAt: 0, lastActivity: 0, piSessionFile: "" }];
	useProjectsStore.setState({
		projects: [{ id: "p1", name: "p1", cwd: "/proj/p1", createdAt: 0 }],
		sessions: [{ id: "s1", projectId: "p1", primaryAgent: "dev", title: "t", createdAt: 0, lastActivity: 0, piSessionFile: "" }],
		currentProjectId: "p1",
		currentSessionId: "s1",
	});
	await act(async () => {
		render(<App />);
		await new Promise((r) => setTimeout(r, 0));
	});
	await waitFor(() =>
		expect(
			useComposerPrefsStore.getState().bySession["s1"]?.delegations?.length,
		).toBe(1),
	);
	// 排空 mount 期的异步加载（同排队用例：避免飞行中 loadSession 合并回预置值）
	await act(async () => {
		await new Promise((r) => setTimeout(r, 80));
	});
	fireEvent.click(screen.getByTestId("composer-send"));
	await waitFor(() => expect(lastPromptBody()).toBeTruthy());
	const delegationId = lastPromptBody()!.delegationId as string;
	// 发送后：卡片清空、文字保留（B 轮规则）
	expect(useComposerPrefsStore.getState().bySession["s1"]?.delegations).toEqual([]);
	expect(useComposerPrefsStore.getState().bySession["s1"]?.text).toBe("帮我分析这段代码");
	// kernel 校验失败广播（带 delegationId）
	act(() => {
		emitEventForTesting({
			type: "error",
			code: "session.delegationsInvalid",
			message: "delegations invalid",
			delegationId,
			sessionId: "s1",
			agentName: "dev",
		} as any);
	});
	// 卡片还回输入框（凭据记录被消费）
	expect(useComposerPrefsStore.getState().bySession["s1"]?.delegations).toEqual([d]);
	// 用户文字仍在
	expect(useComposerPrefsStore.getState().bySession["s1"]?.text).toBe("帮我分析这段代码");
	// 有卡片 → 锁定恢复（文字重新置灰不可编辑）
	const editor = screen
		.getByTestId("composer-input")
		.querySelector('[role="textbox"]') as HTMLElement;
	expect(editor.getAttribute("contenteditable")).toBe("false");
	expect(useSessionStore.getState().hostEchoBySession["s1"]).toBeUndefined();
});

test("HTTP 发送失败（网络错误）：带卡片时乐观卡片行回滚、卡片草稿还回输入框（P-F5）", async () => {
	const d = makeDraft();
	composerDbSessions["s1"] = {
		model: "openai/gpt-4o",
		attachments: [],
		text: "",
		delegations: [d],
	};
	render(<Composer sessionId="s1" agentName="dev" />);
	await waitFor(() =>
		expect(
			useComposerPrefsStore.getState().bySession["s1"]?.delegations?.length,
		).toBe(1),
	);
	failNextPost = true;
	fireEvent.click(screen.getByTestId("composer-send"));
	// 发送先乐观置入 user + custom 两行；HTTP 失败 catch 后全部回滚（卡片行
	// 不悬挂恒「执行中」）。rollback 没执行时列表停在 2，此处 waitFor 超时告红。
	await waitFor(() => {
		const list = useSessionStore.getState().messagesBySession["s1"] ?? [];
		expect(list.length).toBe(0);
	});
	// 卡片草稿还回输入框
	expect(
		useComposerPrefsStore.getState().bySession["s1"]?.delegations,
	).toEqual([d]);
	// 回滚凭据已清除
	expect(useSessionStore.getState().hostEchoBySession["s1"]).toBeUndefined();
	// failTurn 照常复位状态
	expect(useSessionStore.getState().statusBySession["s1"]).toBe("idle");
});

// B 轮规则：带文字发送 HTTP 失败回滚后，卡片回到输入框、用户文字仍在且重新锁定置灰
test("带文字+卡片 HTTP 失败回滚：卡片回到输入框、用户文字仍在且重新锁定置灰", async () => {
	const d = makeDraft();
	composerDbSessions["s1"] = {
		model: "openai/gpt-4o",
		attachments: [],
		text: "帮我分析这段代码",
		delegations: [d],
	};
	render(<Composer sessionId="s1" agentName="dev" />);
	await waitFor(() =>
		expect(
			useComposerPrefsStore.getState().bySession["s1"]?.delegations?.length,
		).toBe(1),
	);
	// 等草稿恢复到输入框（用户看到文字才点发送；否则 textRef 尚未同步，
	// 发送会走「视为空」分支把草稿清掉，与真实操作序列不符）
	const editor0 = screen
		.getByTestId("composer-input")
		.querySelector('[role="textbox"]') as HTMLElement;
	await waitFor(() => expect(editor0.textContent).toBe("帮我分析这段代码"));
	failNextPost = true;
	fireEvent.click(screen.getByTestId("composer-send"));
	// 发送先乐观置入 user + custom 两行；HTTP 失败 catch 后全部回滚。
	await waitFor(() => {
		const list = useSessionStore.getState().messagesBySession["s1"] ?? [];
		expect(list.length).toBe(0);
	});
	// 卡片草稿还回输入框
	expect(
		useComposerPrefsStore.getState().bySession["s1"]?.delegations,
	).toEqual([d]);
	// 用户文字仍在
	expect(useComposerPrefsStore.getState().bySession["s1"]?.text).toBe(
		"帮我分析这段代码",
	);
	// 有卡片 → 锁定恢复（文字重新置灰不可编辑）
	const editor = screen
		.getByTestId("composer-input")
		.querySelector('[role="textbox"]') as HTMLElement;
	expect(editor.getAttribute("contenteditable")).toBe("false");
});

test("排队分支补写凭据：运行中带卡片发送 → error(带 delegationId) → 卡片回到 prefs 且无乐观卡片行", async () => {
	const d = makeDraft();
	composerDbSessions["s1"] = {
		model: "openai/gpt-4o",
		attachments: [],
		delegations: [d],
	};
	// App 一体化渲染：projects 带 s1 + currentSessionId=s1 → SessionView 内含真实 Composer，
	// error 事件监听也随之注册（/messages mock 返回空历史，SessionView 不崩）
	projectsFixture.projects = [{ id: "p1", name: "p1", cwd: "/proj/p1", createdAt: 0 }];
	projectsFixture.sessions = [{ id: "s1", projectId: "p1", primaryAgent: "dev", title: "t", createdAt: 0, lastActivity: 0, piSessionFile: "" }];
	useProjectsStore.setState({
		projects: [{ id: "p1", name: "p1", cwd: "/proj/p1", createdAt: 0 }],
		sessions: [{ id: "s1", projectId: "p1", primaryAgent: "dev", title: "t", createdAt: 0, lastActivity: 0, piSessionFile: "" }],
		currentProjectId: "p1",
		currentSessionId: "s1",
	});
	await act(async () => {
		render(<App />);
		await new Promise((r) => setTimeout(r, 0));
	});
	await waitFor(() =>
		expect(
			useComposerPrefsStore.getState().bySession["s1"]?.delegations?.length,
		).toBe(1),
	);
	// 会话置运行中（SessionView 的 isRunning = status thinking → Composer 走排队路径）
	act(() => {
		useSessionStore.setState({ statusBySession: { s1: "thinking" } });
	});
	// 排空 mount 期的异步加载（两次 loadSession 链全部完成）：
	// 否则飞行中的 loadSession 会把 composerDbSessions 预置值合并回 bySession，覆盖发送前的清空
	await act(async () => {
		await new Promise((r) => setTimeout(r, 80));
	});
	const textbox = screen
		.getByTestId("composer-input")
		.querySelector('[role="textbox"]') as HTMLElement;
	fireEvent.keyDown(textbox, { key: "Enter", ctrlKey: true });
	await waitFor(() => expect(lastPromptBody()).toBeTruthy());
	// 排队路径不追加乐观消息行（凭据仅记录）；发送后 prefs 已清空
	expect(useSessionStore.getState().messagesBySession["s1"] ?? []).toEqual([]);
	expect(useComposerPrefsStore.getState().bySession["s1"]?.delegations).toEqual([]);
	const delegationId = lastPromptBody()!.delegationId as string;
	// kernel 校验失败广播（带 delegationId）
	act(() => {
		emitEventForTesting({
			type: "error",
			code: "session.delegationsInvalid",
			message: "delegations invalid",
			delegationId,
			sessionId: "s1",
			agentName: "dev",
		} as any);
	});
	// 卡片还回输入框（凭据记录被消费）
	expect(useComposerPrefsStore.getState().bySession["s1"]?.delegations).toEqual([d]);
	expect(useSessionStore.getState().hostEchoBySession["s1"]).toBeUndefined();
});

test("NewSessionPane 补写凭据：仅卡片发送 → error(带 delegationId) → 卡片回到新会话 prefs", async () => {
	composerDbNewSessionIds["p1"] = "draft-s1";
	const d = makeDraft();
	composerDbSessions["draft-s1"] = {
		model: "openai/gpt-4o",
		attachments: [],
		delegations: [d],
	};
	// App 一体化渲染：无会话 → 新建页（NewSessionPane），error 事件监听随之注册
	projectsFixture.projects = [{ id: "p1", name: "p1", cwd: "/proj/p1", createdAt: 0 }];
	useProjectsStore.setState({
		projects: [{ id: "p1", name: "p1", cwd: "/proj/p1", createdAt: 0 }],
		sessions: [],
		currentProjectId: "p1",
		currentSessionId: null,
	});
	useSessionStore.getState().clear();
	await act(async () => {
		render(<App />);
		await new Promise((r) => setTimeout(r, 0));
	});
	await waitFor(() =>
		expect(
			useComposerPrefsStore.getState().bySession["draft-s1"]?.delegations
				?.length,
		).toBe(1),
	);
	// 排空 mount 期的异步加载（同排队用例：避免飞行中 loadSession 合并回预置值）
	await act(async () => {
		await new Promise((r) => setTimeout(r, 80));
	});
	fireEvent.click(screen.getByTestId("composer-send"));
	await waitFor(() => expect(lastPromptBody()).toBeTruthy());
	// 实际发送的会话 id（凭据按它记录，error 事件也路由到它）
	const promptPath = sent.filter((s) => s.path.includes("/prompt")).at(-1)!.path;
	const sid = decodeURIComponent(promptPath.split("/api/agents/p1/")[1]!.split("/")[0]!);
	const delegationId = lastPromptBody()!.delegationId as string;
	// 「发送后草稿清空」的中间态不做时序敏感断言：App 一体化渲染下 mount 期的
	// loadSession 链可能晚于点击完成并把 composerDbSessions 预置值合并回来
	//（真实 IDB 无此现象：写入先落盘，后续 load 读到的就是清空后的值）。
	// 行为契约以回滚后的最终态为准（见下方断言）。
	act(() => {
		emitEventForTesting({
			type: "error",
			code: "session.delegationsInvalid",
			message: "delegations invalid",
			delegationId,
			sessionId: sid,
			agentName: "dev",
		} as any);
	});
	// 卡片回到新会话的 prefs（可直接修正后重发）
	expect(useComposerPrefsStore.getState().bySession[sid]?.delegations).toEqual([d]);
	expect(useSessionStore.getState().hostEchoBySession[sid]).toBeUndefined();
});

test("rollbackHostDelegation：expectedDelegationId 与凭据不等 → 返回 null 且不动消息行不清记录", () => {
	const d = makeDraft();
	act(() => {
		useSessionStore.getState().optimisticSend("s1", "已委派：探索子智能体", "dev", undefined, {
			delegationId: "host_A",
			delegations: [expectedSpec(d)],
			drafts: [d],
		});
	});
	// 传入不匹配的 delegationId：不删行、不清记录
	expect(
		useSessionStore.getState().rollbackHostDelegation("s1", "host_B"),
	).toBeNull();
	expect(useSessionStore.getState().messagesBySession["s1"]!.length).toBe(2);
	expect(useSessionStore.getState().hostEchoBySession["s1"]).toEqual({
		host_A: [d],
	});
	// 匹配（或未传）→ 正常回滚
	expect(
		useSessionStore.getState().rollbackHostDelegation("s1", "host_A"),
	).toEqual([d]);
	expect(useSessionStore.getState().messagesBySession["s1"]).toEqual([]);
});

/** 构造 sdk:event 信封的便捷工厂（多槽 settle 用例用，同 store-session.test.ts） */
function envelope(
	event: SDKEventEnvelope["event"],
	sessionId = "s1",
): SDKEventEnvelope {
	return {
		type: "sdk:event",
		projectId: "p1",
		sessionId,
		agentName: "dev",
		event,
	};
}

// ── 回滚凭据多槽（审查建议修改 4）：busy 排队连发不覆盖、按批次精确回滚、settle 只清已结束批次 ──

test("回滚凭据多槽：忙时连发两条 host（排队）→ 两条凭据都在，互不覆盖", () => {
	useSessionStore.setState({ hostEchoBySession: {} });
	const dA = { ...makeDraft(), id: "dA" };
	const dB = { ...makeDraft(), id: "dB" };
	act(() => {
		useSessionStore.getState().optimisticSend("s1", "已委派：批次 A", "dev", undefined, {
			delegationId: "host_A",
			delegations: [expectedSpec(dA)],
			drafts: [dA],
		});
	});
	// 第二批排队发送（不追加乐观行，只补写凭据——Composer 排队分支同形状）
	act(() => {
		useSessionStore.getState().recordHostDelegationEcho("s1", "host_B", [dB]);
	});
	const byId = useSessionStore.getState().hostEchoBySession["s1"]!;
	expect(Object.keys(byId).sort()).toEqual(["host_A", "host_B"]);
	expect(byId["host_A"]).toEqual([dA]);
	expect(byId["host_B"]).toEqual([dB]);
	useSessionStore.setState({ hostEchoBySession: {} });
});

test("回滚凭据多槽：带批次 A 的 delegationId 的错误 → 只还 A 的卡片，B 的凭据保留", () => {
	const dA = { ...makeDraft(), id: "dA" };
	const dB = { ...makeDraft(), id: "dB" };
	act(() => {
		useSessionStore.getState().optimisticSend("s1", "已委派：批次 A", "dev", undefined, {
			delegationId: "host_A",
			delegations: [expectedSpec(dA)],
			drafts: [dA],
		});
		act(() => {
			useSessionStore.getState().recordHostDelegationEcho("s1", "host_B", [dB]);
		});
	});
	// 批次 A 校验失败（错误带 delegationId=host_A）
	const drafts = useSessionStore.getState().rollbackHostDelegation("s1", "host_A");
	expect(drafts).toEqual([dA]);
	// A 的乐观 user + custom 两行被删（B 排队无行）
	expect(useSessionStore.getState().messagesBySession["s1"]).toEqual([]);
	// A 的键被消费、B 的凭据保留（B 后续失败仍可还卡片）
	expect(useSessionStore.getState().hostEchoBySession["s1"]).toEqual({
		host_B: [dB],
	});
	useSessionStore.setState({ hostEchoBySession: {} });
});

test("agent_settled 重拉后只清已结束批次：A 权威行（subagents 非空）清除，B 乐观行（subagents=[]）保留", async () => {
	const dA = { ...makeDraft(), id: "dA" };
	const dB = { ...makeDraft(), id: "dB" };
	// A 已结束（权威行 subagents=[...] 已落盘）；B 仍是乐观行（subagents=[]）
	useSessionStore.setState({
		statusBySession: { s1: "thinking" },
		thinkingSinceBySession: { s1: 333 },
		hostEchoBySession: {
			s1: { host_A: [dA], host_B: [dB] },
		},
		messagesBySession: {
			s1: [
				{
					message: {
						role: "custom",
						customType: "wa-pi-delegation",
						content: "【委派结果】",
						display: true,
						timestamp: 100,
						details: {
							toolCallId: "host_A",
							delegations: [],
							subagents: [{ status: "completed" }],
							interrupted: false,
						},
					},
					sessionId: "s1",
				},
				{
					message: {
						role: "custom",
						customType: "wa-pi-delegation",
						content: "",
						display: true,
						timestamp: 200,
						details: {
							toolCallId: "host_B",
							delegations: [],
							subagents: [],
							interrupted: false,
						},
					},
					sessionId: "s1",
				},
			],
		},
	});
	useSessionStore
		.getState()
		.handleSDKEvent("s1", envelope({ type: "agent_settled" }));
	await new Promise((r) => setTimeout(r, 0));
	// 只清已结束批次：A 的键清除、B 的键保留
	expect(useSessionStore.getState().hostEchoBySession["s1"]).toEqual({
		host_B: [dB],
	});
	useSessionStore.setState({ hostEchoBySession: {} });
});

// 发送锁不能依赖定时器复位：无头/后台页里 setTimeout 会被延迟，复位前再点发送会被静默吞掉
// （E2E 实测：紧接着的第二次 UI 发送没有发出任何请求）。锁按时间戳判断：距上次发送不足 500ms 拦，
// 超过即可再发——不依赖任何定时器跑过。
test("发送锁按时间戳判定：发送后 100ms 内再点被拦；600ms 后即使复位定时器一次都没跑也能再次发送", async () => {
	composerDbSessions["s1"] = {
		model: "openai/gpt-4o",
		attachments: [],
		text: "",
		delegations: [makeDraft()],
	};
	render(<Composer sessionId="s1" agentName="dev" />);
	await waitFor(() =>
		expect(
			useComposerPrefsStore.getState().bySession["s1"]?.delegations?.length,
		).toBe(1),
	);
	// 接管 Date.now：时间只按测试推进，真实定时器在这里一个都不会触发
	const realNow = Date.now;
	let now = 1_000_000;
	Date.now = () => now;
	try {
		fireEvent.click(screen.getByTestId("composer-send"));
		expect(lastPromptBody()).toBeTruthy();
		// 再放一张卡片，模拟紧接着的下一次发送
		sent.length = 0;
		act(() => {
			useComposerPrefsStore.getState().setSessionPrefs("s1", {
				delegations: [makeDraft()],
			});
		});
		now += 100;
		fireEvent.click(screen.getByTestId("composer-send"));
		expect(sent.length).toBe(0);
		now += 600;
		fireEvent.click(screen.getByTestId("composer-send"));
		expect(lastPromptBody()).toBeTruthy();
	} finally {
		Date.now = realNow;
	}
});
