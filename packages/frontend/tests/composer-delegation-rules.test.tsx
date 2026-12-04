// ComposerInput 委派直达规则的集成测试：
// 空框 @ 触发 / 有内容 blocked 提示 / 锁定态 beforeinput·粘贴·拖入拦截 /
// 满额 max 提示 / 附件算内容 / 删卡片解锁。
// 面板文案 i18n 锁 zh（.env.test 的 WA_PI_LANG），文案断言直接锁 zh 措辞。
// happy-dom 无真实 DataTransfer.items / InputEvent 细节：beforeinput 用 Event +
// defineProperty 构造（React 合成事件读 nativeEvent.inputType/data），drop 传
// { files: [File], items: [] } 走 dt.files 兜底分支。
import "./mock-composer-db";
import { test, expect, mock, beforeEach, afterEach } from "bun:test";
import {
	render,
	screen,
	fireEvent,
	waitFor,
	cleanup,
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
	onAgentMention?: (name: string) => void;
	attachments?: AttachmentDraft[];
}) {
	const [text, setText] = useState("");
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

/**
 * 构造 beforeinput 事件并派发（happy-dom 的 InputEvent 不透传 inputType/data，
 * 用 Event + defineProperty 注入；React 合成事件读 nativeEvent 同名字段）。
 * delete 类 inputType 的 data 为 null。
 */
function fireBeforeInput(
	el: Element,
	inputType: string,
	data: string | null,
): Event {
	const ev = new Event("beforeinput", { bubbles: true, cancelable: true });
	Object.defineProperty(ev, "inputType", { value: inputType });
	Object.defineProperty(ev, "data", { value: data });
	fireEvent(el, ev);
	return ev;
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

test("有 1 个字符再输入 @ → 不弹选择器，显示 composer.delegateBlockedHint；删掉 @ 后提示消失", () => {
	render(<Harness />);
	const editor = screen.getByRole("textbox");
	typeText(editor, "a@");
	// 有内容 → 不弹选择器 + blocked 提示
	expect(screen.queryByTestId("quick-invoke-menu")).toBeNull();
	expect(screen.getByTestId("delegate-blocked-hint").textContent).toBe(
		"输入框有内容时不能 @ 智能体：清空后才能添加委派卡片",
	);
	// 删掉 @ → 提示消失（此时文本 "a" 不触发任何选择器）
	typeText(editor, "a");
	expect(screen.queryByTestId("delegate-blocked-hint")).toBeNull();
});

test("输入 @Ex 后再敲空格（文本变成非空）→ 选择器关闭且不显示 blocked 提示", () => {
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

test("delegations ≥ 1：文字区显示 composer.delegateLockedPlaceholder；beforeinput 非 @ 字符被阻止；粘贴文本被阻止；拖入文件被阻止并显示 composer.delegateAttachmentBlockedHint", () => {
	render(<Harness initialDelegations={[draft("d1")]} />);
	const editor = screen.getByRole("textbox");
	// 锁定占位文案（{{count}} = 卡片数）
	expect(editor.getAttribute("data-placeholder")).toBe(
		"已添加 1 张委派卡片 · 发送后并行执行 · 只能继续 @ 智能体",
	);
	// beforeinput：非 @ 字符被阻止
	expect(fireBeforeInput(editor, "insertText", "x").defaultPrevented).toBe(
		true,
	);
	// beforeinput：空框输入 @ 放行（选择器唯一入口）
	expect(fireBeforeInput(editor, "insertText", "@").defaultPrevented).toBe(
		false,
	);
	// 粘贴文本被阻止（锁定态不允许文本进入）；fireEvent.paste 返回 dispatchEvent 结果：
	// false = 事件被 preventDefault 取消
	const pasteDispatched = fireEvent.paste(editor, {
		clipboardData: { getData: () => "粘贴文本", files: [] },
	});
	expect(pasteDispatched).toBe(false);
	// 拖入文件被阻止 + 附件冲突提示
	const file = new File(["x"], "a.png", { type: "image/png" });
	fireEvent.drop(screen.getByTestId("composer-input"), {
		dataTransfer: { files: [file], items: [] },
	});
	expect(screen.getByTestId("delegate-attachment-blocked-hint").textContent).toBe(
		"附件不能与委派卡片同时发送",
	);
});

test("delegations ≥ 1 时空框输入 @ 仍弹选择器；达到 5 张时不弹并显示 composer.delegateMaxHint", () => {
	// 1 张卡片：空框 @ 仍弹选择器
	const { unmount } = render(<Harness initialDelegations={[draft("d1")]} />);
	const editor = screen.getByRole("textbox");
	typeText(editor, "@");
	expect(screen.getByTestId("quick-invoke-menu")).toBeTruthy();
	unmount();

	// 5 张（HOST_DELEGATION_MAX）：@ 不弹选择器 + max 提示
	const five = Array.from({ length: 5 }, (_, i) => draft(`d${i}`));
	render(<Harness initialDelegations={five} />);
	const editor2 = screen.getByRole("textbox");
	typeText(editor2, "@");
	expect(screen.queryByTestId("quick-invoke-menu")).toBeNull();
	expect(screen.getByTestId("delegate-max-hint").textContent).toBe(
		"最多 5 个委派",
	);
});

test("附件存在时输入 @ 不弹选择器（附件算内容）", () => {
	render(<Harness attachments={[fileAttachment()]} />);
	const editor = screen.getByRole("textbox");
	typeText(editor, "@");
	expect(screen.queryByTestId("quick-invoke-menu")).toBeNull();
	expect(screen.getByTestId("delegate-blocked-hint")).toBeTruthy();
});

test("删除最后一张卡片后文字区恢复可输入", async () => {
	render(<Harness initialDelegations={[draft("d1")]} />);
	const editor = screen.getByRole("textbox");
	// 锁定态确认：输入被阻止
	expect(fireBeforeInput(editor, "insertText", "x").defaultPrevented).toBe(
		true,
	);
	// 点 × 删除唯一卡片
	fireEvent.click(screen.getByTestId("delegation-card-remove"));
	// 卡片移除 → 解锁：beforeinput 放行、锁定占位消失
	await waitFor(() =>
		expect(screen.queryByTestId("delegation-card")).toBeNull(),
	);
	expect(fireBeforeInput(editor, "insertText", "x").defaultPrevented).toBe(
		false,
	);
	expect(editor.getAttribute("data-placeholder") ?? "").not.toContain(
		"委派卡片",
	);
});

test("锁定态删除类 beforeinput 放行：deleteContent/Word Backward·Forward 均不被阻止（删除不是输入，否则裸 @ 删不掉）", () => {
	render(<Harness initialDelegations={[draft("d1")]} />);
	const editor = screen.getByRole("textbox");
	expect(
		fireBeforeInput(editor, "deleteContentBackward", null).defaultPrevented,
	).toBe(false);
	expect(
		fireBeforeInput(editor, "deleteContentForward", null).defaultPrevented,
	).toBe(false);
	expect(
		fireBeforeInput(editor, "deleteWordBackward", null).defaultPrevented,
	).toBe(false);
	expect(
		fireBeforeInput(editor, "deleteWordForward", null).defaultPrevented,
	).toBe(false);
});

test("锁定态 @ 后续查询词输入放行：text=@（/^@\S*$/ 形态）insertText 不被阻止；含空格形态仍被拦截（P-F2）", () => {
	render(<Harness initialDelegations={[draft("d1")]} />);
	const editor = screen.getByRole("textbox");
	// 锁定态空框输入 @ 放行（选择器唯一入口），此时输入框承载 "@"
	expect(fireBeforeInput(editor, "insertText", "@").defaultPrevented).toBe(
		false,
	);
	typeText(editor, "@");
	// text="@" 后续 insertText（查询词字符）放行——第 2–5 张卡片可打字过滤
	expect(fireBeforeInput(editor, "insertText", "E").defaultPrevented).toBe(
		false,
	);
	// 含空格（"@E x"，形态已破坏、选择器已关）→ 仍被拦截
	typeText(editor, "@E x");
	expect(fireBeforeInput(editor, "insertText", "y").defaultPrevented).toBe(
		true,
	);
});

test("锁定态中文 IME 组词放行：/^@\S*$/ 形态下 insertCompositionText 不被阻止；含空格后仍被拦截（审查建议 3）", () => {
	render(<Harness initialDelegations={[draft("d1")]} />);
	const editor = screen.getByRole("textbox");
	typeText(editor, "@");
	// IME 组词期间（inputType=insertCompositionText，data 为拼音串）在 / 定形下放行——
	// 中文用户打拼音过滤智能体名（菜单项是中文 displayName）不被拦
	expect(
		fireBeforeInput(editor, "insertCompositionText", "zhw").defaultPrevented,
	).toBe(false);
	// text="@智能"（组词已上屏、仍无空格）继续组词同样放行
	typeText(editor, "@智能");
	expect(
		fireBeforeInput(editor, "insertCompositionText", "zhwenti").defaultPrevented,
	).toBe(false);
	// 敲过空格（"@智能 x"，形态已破坏）→ IME 组词也拦
	typeText(editor, "@智能 x");
	expect(
		fireBeforeInput(editor, "insertCompositionText", "y").defaultPrevented,
	).toBe(true);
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
