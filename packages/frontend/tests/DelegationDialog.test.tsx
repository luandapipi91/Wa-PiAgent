// DelegationDialog 组件测试：断言行为（默认态/回填/附带轮数/无历史/展开确认/@ 忽略/键盘/拖入附件）。
// 面板文案 i18n 锁 zh（.env.test 的 WA_PI_LANG），文案断言直接锁 zh 措辞。
// happy-dom 无真实 DataTransfer.items：fireEvent.drop 传 { files: [File] }，
// hook 的 handleDrop 走 dt.files 兜底分支（同浏览器无 items 场景）。
import { test, expect, mock, afterEach } from "bun:test";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

// mock api-client：store（skills/projects）顶层 import api，避免 happy-dom 相对 URL 抛错
mock.module("../src/api-client", () => ({
	api: { get: mock(), post: mock(), put: mock(), del: mock() },
}));

// mock fs-client：附件上传链路（uploadFile/copyToUploads）与文件搜索（searchFilesStream）、
// FilePicker 静态依赖（getHome/getRoots/listDir）
mock.module("../src/fs-client", () => ({
	uploadFile: mock(async () => ({ path: "/uploads/pic.png" })),
	copyToUploads: mock(async () => ({ path: "/uploads/x" })),
	searchFilesStream: mock(() => () => {}),
	getHome: mock(async () => "/home"),
	getRoots: mock(async () => []),
	listDir: mock(async () => ({ entries: [] })),
}));

import { DelegationDialog } from "../src/components/delegation/DelegationDialog";
import { useSkillsStore } from "../src/store/skills";
import type { SessionMessage, ThinkingLevel } from "@wa-pi/shared";

const agent = { id: "Explore", name: "探索者", avatarColor: "#a32f27" };

const MODELS = [
	{ id: "prov/m1", label: "Provider m1" },
	{ id: "prov/m2", label: "Provider m2" },
];

const noop = () => {};

// 弹窗含 window 级 ESC 监听，显式 cleanup 触发 effect cleanup，避免跨文件泄漏
// （同 AgentGalleryModal.test 模式）
afterEach(() => cleanup());

function renderDialog(
	over: Partial<Parameters<typeof DelegationDialog>[0]> = {},
) {
	const onConfirm = mock();
	const onCancel = mock();
	const utils = render(
		<DelegationDialog
			agent={agent}
			draft={null}
			defaults={{ model: null, thinking: null }}
			models={MODELS}
			history={[]}
			isHistoryAvailable={true}
			sessionId="s1"
			onConfirm={onConfirm}
			onCancel={onCancel}
			{...over}
		/>,
	);
	return { onConfirm, onCancel, ...utils };
}

/** 往任务编辑区写入纯文本（contenteditable：先赋 textContent 再派发 input） */
function typeTask(text: string) {
	const el = screen.getByTestId("delegation-task-input");
	fireEvent.input(el, { target: { textContent: text } });
}

const msg = (role: string, content: string): SessionMessage =>
	({ message: { role, content } }) as unknown as SessionMessage;

test("默认：模型/思考显示跟随主代理，任务为空时确认禁用，附带开关关闭", () => {
	renderDialog();
	// 模型/思考两栏全缺省 → 合并单段「跟随」
	expect(screen.getByTestId("delegate-selector").textContent).toBe("跟随");
	// 任务为空 → 确认禁用
	expect(
		(screen.getByTestId("delegation-confirm") as HTMLButtonElement).disabled,
	).toBe(true);
	// 附带开关默认关闭
	expect(
		(screen.getByTestId("delegation-attach-toggle") as HTMLInputElement)
			.checked,
	).toBe(false);
});

test("编辑已有草稿：任务/模型/思考/附带轮数/附件回填", () => {
	const draft = {
		id: "d1",
		agent: "Explore",
		agentLabel: "探索者",
		task: "修复 bug",
		model: "prov/m1",
		thinking: "high" as ThinkingLevel,
		attachRounds: 5,
		attachments: [
			{ kind: "file" as const, name: "a.txt", path: "/uploads/a.txt", size: 10 },
		],
	};
	renderDialog({ draft });
	// 任务文本回填
	expect(screen.getByTestId("delegation-task-input").textContent).toContain(
		"修复 bug",
	);
	// 模型（短名）/思考（档位）回显
	const sel = screen.getByTestId("delegate-selector").textContent ?? "";
	expect(sel).toContain("m1");
	expect(sel).toContain("high");
	// 附带开关打开 + 步进器 5
	expect(
		(screen.getByTestId("delegation-attach-toggle") as HTMLInputElement)
			.checked,
	).toBe(true);
	expect(screen.getByTestId("delegation-attach-rounds").textContent).toBe("5");
	// 附件 chip 回填
	expect(screen.getByTestId("attachment-chip")).toBeTruthy();
});

test("打开附带开关：步进器默认 3，范围 1–10；显示「预计 ≈ N tokens」与只读预览行", () => {
	const history = [
		msg("user", "帮我看看构建报错"),
		msg("assistant", "好的，我来看一下日志。"),
	];
	renderDialog({ history });
	const toggle = screen.getByTestId(
		"delegation-attach-toggle",
	) as HTMLInputElement;
	fireEvent.click(toggle);
	// 默认 3
	expect(screen.getByTestId("delegation-attach-rounds").textContent).toBe("3");
	// 上限 10：连点 + 到 10 后不再增长
	const inc = screen.getByTestId("delegation-attach-inc");
	for (let i = 0; i < 10; i++) fireEvent.click(inc);
	expect(screen.getByTestId("delegation-attach-rounds").textContent).toBe("10");
	// 下限 1：连点 − 到 1 后不再下降
	const dec = screen.getByTestId("delegation-attach-dec");
	for (let i = 0; i < 12; i++) fireEvent.click(dec);
	expect(screen.getByTestId("delegation-attach-rounds").textContent).toBe("1");
	// 回到中间值，断言估算与预览
	fireEvent.click(inc);
	expect(screen.getByText(/预计 ≈ \d+ tokens/)).toBeTruthy();
	const preview = screen.getByTestId("delegation-attach-preview");
	expect(preview.textContent).toContain("用户");
	expect(preview.textContent).toContain("帮我看看构建报错");
	expect(preview.textContent).toContain("助手");
	expect(preview.textContent).toContain("好的，我来看一下日志。");
});

test("isHistoryAvailable=false：附带开关禁用并显示「新会话暂无历史记录」", () => {
	renderDialog({ isHistoryAvailable: false });
	const toggle = screen.getByTestId(
		"delegation-attach-toggle",
	) as HTMLInputElement;
	expect(toggle.disabled).toBe(true);
	expect(screen.getByText("新会话暂无历史记录")).toBeTruthy();
});

test("任务含 $技能 与 #文件 芯片时确认保持任务 token 原文（展开在发送链路）", () => {
	const onConfirm = mock();
	const draft = {
		id: "d1",
		agent: "Explore",
		agentLabel: "探索者",
		task: "做 $[brainstorming] 与 #[src/a.ts]",
		model: null,
		thinking: null,
		attachRounds: 0,
		attachments: [],
	};
	renderDialog({ draft, onConfirm });
	const btn = screen.getByTestId("delegation-confirm") as HTMLButtonElement;
	expect(btn.disabled).toBe(false);
	fireEvent.click(btn);
	expect(onConfirm).toHaveBeenCalledTimes(1);
	const passed = onConfirm.mock.calls[0][0];
	expect(passed.task).toBe("做 $[brainstorming] 与 #[src/a.ts]");
});

test("输入 @ 不触发智能体选择器（无 QuickInvokeMenu type=agent）", () => {
	renderDialog();
	typeTask("@");
	// agent 类型触发被忽略：不渲染 QuickInvokeMenu
	expect(screen.queryByTestId("quick-invoke-menu")).toBeNull();
});

test("输入含 / 路径文本不触发命令菜单（command 触发忽略）", () => {
	renderDialog();
	typeTask("看看 /src/a.ts");
	// / 是命令语法，与任务文本（如路径片段）冲突：不渲染 QuickInvokeMenu
	expect(screen.queryByTestId("quick-invoke-menu")).toBeNull();
});

test("Esc 关闭并触发 onCancel；Ctrl+Enter 触发 onConfirm（任务非空时）", () => {
	const { onConfirm, onCancel } = renderDialog();
	// 任务为空：Ctrl+Enter 不确认
	fireEvent.keyDown(screen.getByTestId("delegation-task-input"), {
		key: "Enter",
		ctrlKey: true,
	});
	expect(onConfirm).not.toHaveBeenCalled();
	// 任务非空：Ctrl+Enter 确认
	typeTask("写个测试");
	fireEvent.keyDown(screen.getByTestId("delegation-task-input"), {
		key: "Enter",
		ctrlKey: true,
	});
	expect(onConfirm).toHaveBeenCalledTimes(1);
	// Esc 关闭（Modal 的 window keydown）
	fireEvent.keyDown(window, { key: "Escape" });
	expect(onCancel).toHaveBeenCalledTimes(1);
});

test("弹窗技能菜单：宽度覆写为与任务框等宽（w-full 非 560px），描述两行换行不单行截断", () => {
	// 注入一个长描述技能：$ 触发后菜单条目描述应带 line-clamp-2（弹窗窄容器开启 wrap）
	useSkillsStore.setState({
		allSkills: [
			{
				name: "long-desc-skill",
				description: "一段非常长的技能描述文本用于验证换行显示不被单行截断",
				path: "/skills/long-desc-skill",
				source: { type: "builtin" },
			},
		],
	});
	try {
		renderDialog();
		typeTask("$");
		const menu = screen.getByTestId("quick-invoke-menu");
		// 宽度：覆写为 w-full（与任务框等宽、不超弹窗内容区），不再用默认 w-[560px]
		expect(menu.className).toContain("w-full");
		expect(menu.className).not.toContain("w-[560px]");
		// 描述：两行换行（line-clamp-2），不再单行 truncate
		const desc = screen.getByText(
			"一段非常长的技能描述文本用于验证换行显示不被单行截断",
		);
		expect(desc.className).toContain("line-clamp-2");
		expect(desc.className).not.toContain("truncate");
	} finally {
		// 恢复 store 初始态，避免污染同文件其他用例
		useSkillsStore.setState(useSkillsStore.getInitialState(), true);
	}
});

test("拖入图片到任务编辑区 → 附件 chip 出现，确认时 attachments 含该图片", async () => {
	const { onConfirm } = renderDialog({ projectId: "p1" });
	const file = new File(["x"], "pic.png", { type: "image/png" });
	fireEvent.drop(screen.getByTestId("delegation-task-box"), {
		dataTransfer: { files: [file] },
	});
	// 上传完成后 chip 出现
	await waitFor(() => expect(screen.getByTestId("attachment-chip")).toBeTruthy());
	typeTask("看下这张图");
	fireEvent.click(screen.getByTestId("delegation-confirm"));
	expect(onConfirm).toHaveBeenCalledTimes(1);
	const passed = onConfirm.mock.calls[0][0];
	expect(passed.attachments).toHaveLength(1);
	expect(passed.attachments[0]).toMatchObject({
		kind: "image",
		name: "pic.png",
		path: "/uploads/pic.png",
	});
});
