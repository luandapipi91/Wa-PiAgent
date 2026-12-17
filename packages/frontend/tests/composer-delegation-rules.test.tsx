// ComposerInput 委派直达规则的集成测试（任务 1 重构版）：
// 空框与有文字都弹 @ 列表（不选即非委派，无任何阻断提示）/ 锁定态 contenteditable=false /
// 「+ 添加委派」卡片入口 / 工具栏「派遣」按钮入口（委派图标）/ 满 5 张无任何文字提示 / 附件算内容 / 删卡片解锁。
// 面板文案 i18n 锁 zh（.env.test 的 WA_PI_LANG），文案断言直接锁 zh 措辞。
// 说明：锁定态改为编辑器 contenteditable=false（不可编辑），不再有 beforeinput 拦截，
// 相关 preventDefault 断言全部以「contenteditable 为 false」断言取代。
import "./mock-composer-db";
import { test, expect, mock, beforeEach, afterEach } from "bun:test";
import {
	render,
	screen,
	fireEvent,
	waitFor,
	cleanup,
	within,
} from "@testing-library/react";
import type { AttachmentDraft } from "@wa-pi/shared";
import { useState } from "react";
import { composerDbDefaults, composerDbSessions } from "./mock-composer-db";
import { disconnectEvents } from "../src/events";
import { useProvidersStore } from "../src/store/providers";
import { useProjectsStore } from "../src/store/projects";
import { useSkillsStore } from "../src/store/skills";
import { useCommandsStore } from "../src/store/commands";
import { useAgentsStore } from "../src/store/agents";
import { useImageRevisionStore } from "../src/store/image-revision";
import type { DelegationDraft } from "../src/store/composer-prefs";

const apiCalls: { method: string; path: string; body?: any }[] = [];

mock.module("../src/api-client", () => ({
	api: {
		get: (path: string) => {
			apiCalls.push({ method: "get", path });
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
}));

mock.module("../src/fs-client", () => ({
	uploadFile: mock(async () => ({ path: "/uploads/pic.png" })),
	copyToUploads: mock(async () => ({ path: "/uploads/x" })),
	searchFilesStream: mock(() => () => {}),
	getHome: mock(async () => "/home"),
	getRoots: mock(async () => []),
	listDir: mock(async () => ({ entries: [] })),
	pathToUploadUrl: (p: string) => p,
}));

import { ComposerInput } from "../src/components/ui/ComposerInput";

const originalFetch = globalThis.fetch;
const fetchMock = mock(() =>
	Promise.resolve({
		ok: true,
		json: () => Promise.resolve({ path: "/uploads/x" }),
	}),
) as any;

beforeEach(() => {
	composerDbDefaults.model = null;
	for (const k of Object.keys(composerDbSessions)) delete composerDbSessions[k];
	disconnectEvents();
	apiCalls.length = 0;
	globalThis.fetch = fetchMock;
	useProvidersStore.setState({
		providers: [
			{
				id: "p1",
				name: "openai",
				api: "openai-completions",
				baseUrl: "",
				apiKey: "",
				models: [{ id: "gpt-4o", contextWindow: 128000, maxTokens: 4096 }],
			},
		],
	});
	useProjectsStore.setState({
		projects: [{ id: "p1", name: "p1", cwd: "/proj/p1", createdAt: 0 }],
		sessions: [],
		currentProjectId: "p1",
		currentSessionId: null,
		dirPickerOpen: false,
	});
	useSkillsStore.setState({
		skills: [],
		allSkills: [],
		dirs: [],
		disabledSkills: [],
		builtinDir: "",
		loading: false,
		load: mock(),
		setAll: mock(),
		toggleSkill: mock(),
	});
	useAgentsStore.setState({ list: [], configs: {} });
	useCommandsStore.setState({ commands: [], loading: false });
	useImageRevisionStore.setState({ revisions: {} });
});

afterEach(() => {
	cleanup();
	globalThis.fetch = originalFetch;
	useSkillsStore.setState(useSkillsStore.getInitialState(), true);
	useCommandsStore.setState(useCommandsStore.getInitialState(), true);
});

/** 委派卡片草稿样例（agent 字段与 delegate 工具口径一致） */
const draft = (id: string): DelegationDraft => ({
	id,
	agent: "Explore",
	agentLabel: "探索者",
	task: "梳理代码",
	model: null,
	thinking: null,
	attachRounds: 0,
	attachments: [],
});

const fileAttachment = (): AttachmentDraft => ({
	kind: "file",
	name: "a.txt",
	path: "/uploads/a.txt",
	size: 1,
});

/**
 * 受控 harness：text 与 delegations 用本地 state 驱动，
 * 模拟 Composer（任务 13）传入 delegations / onDelegationsChange 的接线形态。
 */
function Harness(props: {
	initialDelegations?: DelegationDraft[];
	initialText?: string;
	onAgentMention?: (name: string) => void;
	attachments?: AttachmentDraft[];
}) {
	const [text, setText] = useState(props.initialText ?? "");
	const [delegations, setDelegations] = useState(
		props.initialDelegations ?? [],
	);
	return (
		<ComposerInput
			text={text}
			setText={setText}
			model="openai/gpt-4o"
			setModel={mock()}
			thinking="disabled"
			setThinking={mock()}
			attachments={props.attachments ?? []}
			setAttachments={mock() as any}
			projectId="p1"
			sessionId="s1"
			onSend={mock()}
			delegations={delegations}
			onDelegationsChange={setDelegations}
			onAgentMention={props.onAgentMention}
		/>
	);
}

/** 往 contenteditable 写入文本（半受控：input 事件 → extractText → setText） */
function typeText(el: Element, text: string) {
	fireEvent.input(el, { target: { textContent: text } });
}

test("空框输入 @ → 弹选择器；选中 → 调 onAgentMention(name)，文本保持为空，不插入 @[ ] 芯片", async () => {
	const onAgentMention = mock();
	render(<Harness onAgentMention={onAgentMention} />);
	const editor = screen.getByRole("textbox");
	typeText(editor, "@");
	// 选择器弹出（内置 subagent 候选可见）
	expect(screen.getByTestId("quick-invoke-menu")).toBeTruthy();
	fireEvent.click(screen.getByText("通用子智能体"));
	// 委派直达：回调带英文 name，文本清空、不插 token
	await waitFor(() =>
		expect(onAgentMention).toHaveBeenCalledWith("general-purpose"),
	);
	await waitFor(() => expect(editor.textContent).toBe(""));
	expect(editor.innerHTML).not.toContain("@[");
	expect(editor.innerHTML).not.toContain("chip-agent");
});

test("文字里的 @ 不再被阻断：@ 前无空格按纯文本处理、空格后 @ 照常弹列表，全程无阻断提示", () => {
	render(<Harness />);
	const editor = screen.getByRole("textbox");
	// ① "a@"（@ 前无空格）→ 不是触发符：不弹列表，也没有任何阻断提示
	typeText(editor, "a@");
	expect(screen.queryByTestId("quick-invoke-menu")).toBeNull();
	expect(screen.queryByTestId("delegate-blocked-hint")).toBeNull();
	// ② "a @"（空格后 @）→ 照常弹列表，同样无阻断提示
	typeText(editor, "a @");
	expect(screen.getByTestId("quick-invoke-menu")).toBeTruthy();
	expect(screen.queryByTestId("delegate-blocked-hint")).toBeNull();
	// 删掉 @ → 列表关闭（文本 "a" 不触发任何选择器）
	typeText(editor, "a");
	expect(screen.queryByTestId("quick-invoke-menu")).toBeNull();
});

test("有文字时 @ 选中智能体：草稿文字保留、末尾 @查询词 移除、无任何阻断提示", async () => {
	const onAgentMention = mock();
	render(<Harness onAgentMention={onAgentMention} />);
	const editor = screen.getByRole("textbox");
	typeText(editor, "帮我看看 @");
	expect(screen.getByTestId("quick-invoke-menu")).toBeTruthy();
	fireEvent.click(screen.getByText("通用子智能体"));
	await waitFor(() =>
		expect(onAgentMention).toHaveBeenCalledWith("general-purpose"),
	);
	// 文字保留，末尾的 @ 查询词被移除（不残留 @ 与半截查询词）
	await waitFor(() => expect(editor.textContent).toBe("帮我看看"));
	expect(screen.queryByTestId("delegate-blocked-hint")).toBeNull();
});

test("输入 @Ex 后再敲空格（文本变成非空）→ 选择器关闭且不显示任何提示", () => {
	render(<Harness />);
	const editor = screen.getByRole("textbox");
	typeText(editor, "@Ex");
	// 纯 @查询词 → 选择器打开（@Ex 无匹配，容器仍在）
	expect(screen.getByTestId("quick-invoke-menu")).toBeTruthy();
	// 敲空格 → 整框不再是纯 @词 → 选择器关闭、且末尾已无 @ → 不显示 blocked 提示
	typeText(editor, "@Ex ");
	expect(screen.queryByTestId("quick-invoke-menu")).toBeNull();
	expect(screen.queryByTestId("delegate-blocked-hint")).toBeNull();
});

test("delegations ≥ 1 锁定态：编辑器 contenteditable=false（不可编辑）、已有文字保留、显示锁定占位；粘贴文本被阻止；拖入文件被阻止并提示附件冲突", () => {
	render(
		<Harness initialText="已有文字" initialDelegations={[draft("d1")]} />,
	);
	const editor = screen.getByRole("textbox");
	// 锁定：contenteditable 为 false（真实浏览器下输入法/键盘输入一律进不来）
	expect(editor.getAttribute("contenteditable")).toBe("false");
	// 已有文字仍展示（可选中复制，不清空）
	expect(editor.textContent).toBe("已有文字");
	// 锁定占位文案（{{count}} = 卡片数）
	expect(editor.getAttribute("data-placeholder")).toBe(
		"已添加 1 张委派卡片 · 发送后并行执行 · 只能继续 @ 智能体",
	);
	// 粘贴文本被阻止（锁定语义：卡片存在时不允许文本进入）；
	// fireEvent.paste 返回 dispatchEvent 结果：false = 事件被 preventDefault 取消
	const pasteDispatched = fireEvent.paste(editor, {
		clipboardData: { getData: () => "粘贴文本", files: [] },
	});
	expect(pasteDispatched).toBe(false);
	// 拖入文件被阻止 + 附件冲突提示
	const file = new File(["x"], "a.png", { type: "image/png" });
	fireEvent.drop(screen.getByTestId("composer-input"), {
		dataTransfer: { files: [file], items: [] },
	});
	expect(
		screen.getByTestId("delegate-attachment-blocked-hint").textContent,
	).toBe("附件不能与委派卡片同时发送");
});

test("删除全部卡片后编辑器恢复可编辑：contenteditable 回到 true、锁定占位消失", async () => {
	render(<Harness initialDelegations={[draft("d1")]} />);
	const editor = screen.getByRole("textbox");
	expect(editor.getAttribute("contenteditable")).toBe("false");
	// 点 × 删除唯一卡片
	fireEvent.click(screen.getByTestId("delegation-card-remove"));
	// 卡片移除 → 解锁：contenteditable 恢复 true、锁定占位消失
	await waitFor(() =>
		expect(screen.queryByTestId("delegation-card")).toBeNull(),
	);
	expect(editor.getAttribute("contenteditable")).toBe("true");
	expect(editor.getAttribute("data-placeholder") ?? "").not.toContain(
		"委派卡片",
	);
});

test("「+ 添加委派」卡片：锁定态托盘下方渲染虚线入口；点击弹智能体列表；选中 → 调 onAgentMention 并关闭列表", async () => {
	const onAgentMention = mock();
	render(
		<Harness initialDelegations={[draft("d1")]} onAgentMention={onAgentMention} />,
	);
	// 虚线「+」卡片出现在托盘下方
	const addCard = screen.getByTestId("delegation-add-card");
	expect(addCard.textContent).toContain("+ 添加委派");
	// 点击 → 智能体列表弹出（内置 subagent 候选可见）
	fireEvent.click(addCard);
	expect(screen.getByTestId("delegate-agent-picker")).toBeTruthy();
	// 选中 → 委派直达回调 + 列表关闭
	fireEvent.click(screen.getByText("通用子智能体"));
	await waitFor(() =>
		expect(onAgentMention).toHaveBeenCalledWith("general-purpose"),
	);
	expect(screen.queryByTestId("delegate-agent-picker")).toBeNull();
});

test("delegations 达到 5 张（满额）：「+ 添加委派」卡片不渲染，且不显示任何文字提示（含「最多 5 个」与 blocked 提示）", () => {
	const five = Array.from({ length: 5 }, (_, i) => draft(`d${i}`));
	render(<Harness initialDelegations={five} />);
	expect(screen.queryByTestId("delegation-add-card")).toBeNull();
	// 满额不展示任何文字提示：max 提示与 blocked 提示均已删除，断言防回潮
	expect(screen.queryByTestId("delegate-max-hint")).toBeNull();
	expect(screen.queryByText(/最多 5 个/)).toBeNull();
	expect(screen.queryByTestId("delegate-blocked-hint")).toBeNull();
});

test("工具栏「派遣」按钮图标为剪贴板+人形两层配色：data-icon=delegate，剪贴板 data-part=clipboard、人形 data-part=person 且 stroke=var(--brand)", () => {
	render(<Harness />);
	const btn = screen.getByTestId("composer-delegate-btn");
	const icon = btn.querySelector("svg");
	expect(icon).toBeTruthy();
	expect(icon?.getAttribute("data-icon")).toBe("delegate");
	// 两层配色：剪贴板层（跟随工具栏文字色 currentColor）与人形层（主题印章红 var(--brand)）各自成组
	const clipboard = btn.querySelector('[data-part="clipboard"]');
	const person = btn.querySelector('[data-part="person"]');
	expect(clipboard).toBeTruthy();
	expect(person).toBeTruthy();
	expect(person?.getAttribute("stroke")).toBe("var(--brand)");
});

test("工具栏「派遣」按钮：title 为 delegateBtnTitle；无文字/有文字/有卡片三种状态点击都弹智能体列表；选中 → 调 onAgentMention", async () => {
	const onAgentMention = mock();
	// 无文字（空框）
	const { unmount } = render(
		<Harness onAgentMention={onAgentMention} />,
	);
	const btn = screen.getByTestId(
		"composer-delegate-btn",
	) as HTMLButtonElement;
	expect(btn.title).toBe("派遣给智能体");
	fireEvent.click(btn);
	expect(screen.getByTestId("delegate-agent-picker")).toBeTruthy();
	// 选中 → 委派直达回调 + 列表关闭
	fireEvent.click(screen.getByText("通用子智能体"));
	await waitFor(() =>
		expect(onAgentMention).toHaveBeenCalledWith("general-purpose"),
	);
	expect(screen.queryByTestId("delegate-agent-picker")).toBeNull();
	unmount();

	// 有文字（非空框）
	render(<Harness initialText="写一半的消息" onAgentMention={onAgentMention} />);
	fireEvent.click(screen.getByTestId("composer-delegate-btn"));
	expect(screen.getByTestId("delegate-agent-picker")).toBeTruthy();
	fireEvent.keyDown(document, { key: "Escape" });
	expect(screen.queryByTestId("delegate-agent-picker")).toBeNull();
	cleanup();

	// 有卡片（锁定态）
	render(
		<Harness
			initialDelegations={[draft("d1")]}
			onAgentMention={onAgentMention}
		/>,
	);
	fireEvent.click(screen.getByTestId("composer-delegate-btn"));
	expect(screen.getByTestId("delegate-agent-picker")).toBeTruthy();
	// 锁定态下选中 → onAgentMention 照常触发
	fireEvent.click(screen.getByText("通用子智能体"));
	await waitFor(() =>
		expect(onAgentMention).toHaveBeenCalledWith("general-purpose"),
	);
});

test("有文字时点派遣并选中：文字草稿保留不清空，onAgentMention 照常触发", async () => {
	const onAgentMention = mock();
	render(<Harness initialText="帮我总结" onAgentMention={onAgentMention} />);
	fireEvent.click(screen.getByTestId("composer-delegate-btn"));
	expect(screen.getByTestId("delegate-agent-picker")).toBeTruthy();
	// 选中 → 委派直达回调；用户草稿保留（不再被 setText("") 清空）
	fireEvent.click(screen.getByText("通用子智能体"));
	await waitFor(() =>
		expect(onAgentMention).toHaveBeenCalledWith("general-purpose"),
	);
	expect(screen.getByRole("textbox").textContent).toBe("帮我总结");
});

test("显式列表（派遣按钮）与 @ 触发列表互斥：显式列表打开时开始打 @，显式列表关闭、@ 列表打开，二者只存其一", () => {
	render(<Harness />);
	// 打开工具栏显式列表（带搜索框的选择面板）
	fireEvent.click(screen.getByTestId("composer-delegate-btn"));
	expect(screen.getByTestId("delegate-agent-picker")).toBeTruthy();
	expect(screen.queryByTestId("quick-invoke-menu")).toBeNull();
	// 此时开始打 @：显式列表关闭（用户转向输入），常规 @ 列表打开
	// （搜索框也是 textbox 角色，编辑器按 contenteditable 定位）
	const editor = screen
		.getAllByRole("textbox")
		.find((el) => el.getAttribute("contenteditable") !== null)!;
	typeText(editor, "@");
	expect(screen.queryByTestId("delegate-agent-picker")).toBeNull();
	expect(screen.getAllByTestId("quick-invoke-menu").length).toBe(1);
	// 关闭（Esc 派发到编辑器，@ 菜单由 handleKeyDown 处理）；清空重打 @ 后常规 @ 列表仍可用
	fireEvent.keyDown(editor, { key: "Escape" });
	expect(screen.queryByTestId("quick-invoke-menu")).toBeNull();
	typeText(editor, "");
	typeText(editor, "@");
	expect(screen.getByTestId("quick-invoke-menu")).toBeTruthy();
});

test("派遣列表带搜索框（与主智能体切换器共用面板）：输入查询词即时过滤；每次打开从空查询开始", () => {
	const onAgentMention = mock();
	render(<Harness onAgentMention={onAgentMention} />);
	fireEvent.click(screen.getByTestId("composer-delegate-btn"));
	const picker = screen.getByTestId("delegate-agent-picker");
	const search = within(picker).getByTestId("delegate-agent-search");
	expect(search).toBeTruthy();
	// 打开即为空查询：内置候选全部可见
	expect(within(picker).getByTestId("delegate-agent-item-通用子智能体")).toBeTruthy();
	expect(within(picker).getByTestId("delegate-agent-item-探索子智能体")).toBeTruthy();
	// 输入查询词 → 即时过滤
	fireEvent.change(search, { target: { value: "通用" } });
	expect(within(picker).getByTestId("delegate-agent-item-通用子智能体")).toBeTruthy();
	expect(within(picker).queryByTestId("delegate-agent-item-探索子智能体")).toBeNull();
	// 无匹配 → 空态提示，不崩
	fireEvent.change(search, { target: { value: "不存在的智能体" } });
	expect(within(picker).queryByTestId("delegate-agent-item-通用子智能体")).toBeNull();
	expect(picker.textContent).toContain("无智能体");
	// 关闭再打开 → 查询清空
	fireEvent.keyDown(document, { key: "Escape" });
	expect(screen.queryByTestId("delegate-agent-picker")).toBeNull();
	fireEvent.click(screen.getByTestId("composer-delegate-btn"));
	expect((screen.getByTestId("delegate-agent-search") as HTMLInputElement).value).toBe("");
	// 选中 → onAgentMention
	fireEvent.click(within(screen.getByTestId("delegate-agent-picker")).getByTestId("delegate-agent-item-通用子智能体"));
	expect(onAgentMention).toHaveBeenCalledWith("general-purpose");
});

test("附件存在时输入 @ 不弹选择器，也不显示任何提示", () => {
	render(<Harness attachments={[fileAttachment()]} />);
	const editor = screen.getByRole("textbox");
	typeText(editor, "@");
	// 附件算内容：不混入委派卡片，静默不弹、不提示
	expect(screen.queryByTestId("quick-invoke-menu")).toBeNull();
	expect(screen.queryByTestId("delegate-blocked-hint")).toBeNull();
});

test("锁定态回形针按钮禁用（附件与卡片互斥）；删卡片后恢复可用", async () => {
	render(<Harness initialDelegations={[draft("d1")]} />);
	const attachBtn = screen.getByTestId(
		"composer-attach-btn",
	) as HTMLButtonElement;
	expect(attachBtn.disabled).toBe(true);
	// 解锁后恢复可用（文件树选目录入口走同一按钮，一并解除禁用）
	fireEvent.click(screen.getByTestId("delegation-card-remove"));
	await waitFor(() =>
		expect(
			(screen.getByTestId("composer-attach-btn") as HTMLButtonElement)
				.disabled,
		).toBe(false),
	);
});
