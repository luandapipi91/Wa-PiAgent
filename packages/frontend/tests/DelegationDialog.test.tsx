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
	// FilePill 模块依赖（DelegationDialog 经它解析附件绝对路径）：保持导入链完整
	statFilesBatched: mock(async () => ({ results: [] })),
	// 缩略图上传 URL（与真实实现同口径，供断言 src）
	pathToUploadUrl: (p: string, v?: number) =>
		"/file?path=" + encodeURIComponent(p) + (v ? "&v=" + v : ""),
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

test("附带预览与「复制」按钮同口径：助手行是正文首行，不显示「调用 … ×N」工具统计行", () => {
	// 一轮里有工具调用的 assistant（思考 + toolCall，无 text）与最终回复 assistant
	const history = [
		msg("user", "继续"),
		{
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "内部思考" },
					{ type: "toolCall", id: "c1", name: "bash", arguments: {} },
				],
			},
		} as unknown as SessionMessage,
		{
			message: {
				role: "assistant",
				content: [{ type: "text", text: "## 实现已完成\n验收证据齐全" }],
			},
		} as unknown as SessionMessage,
	];
	renderDialog({ history });
	fireEvent.click(
		screen.getByTestId("delegation-attach-toggle") as HTMLInputElement,
	);
	const preview = screen.getByTestId("delegation-attach-preview");
	expect(preview.textContent).toContain("## 实现已完成");
	expect(preview.textContent).not.toContain("调用");
});

test("附带预览：用户轮的图片附件在同行渲染为小缩略图，非图片附件渲染为回形针 + 文件名；附件尾段不当正文显示", () => {
	const PNG = "I:/proj/.wa-pi/uploads/{A11F6-DB}.png";
	const TXT = "I:/proj/notes.txt";
	const history = [
		// 只有图片、没有文字（首行为空）——正是用户反馈里显示成空「用户 ·」的形态
		msg("user", `\n\nAttachments:\n[path:${PNG}]`),
		msg("assistant", "截图里是个运行时报错。"),
		msg("user", `另外还有个文件\n\nAttachments:\n[path:${TXT}]`),
		msg("assistant", "收到。"),
	];
	renderDialog({ history });
	fireEvent.click(
		screen.getByTestId("delegation-attach-toggle") as HTMLInputElement,
	);
	const preview = screen.getByTestId("delegation-attach-preview");
	// 图片：行内小缩略图（src 经 pathToUploadUrl 编码），无气泡 chip 的「图片N」文字标签
	const imgs = preview.querySelectorAll("img");
	expect(imgs).toHaveLength(1);
	expect(imgs[0]!.getAttribute("src")).toContain(encodeURIComponent(PNG));
	expect(preview.textContent).not.toContain("图片1");
	// 缩略图与「用户 ·」标签同一行（同一个行容器），不单独占一行
	const userLine = imgs[0]!.parentElement!;
	expect(userLine.textContent).toContain("用户");
	expect(userLine.textContent).not.toContain("助手");
	// 尾段不作为正文显示（否则首行会是「Attachments:」）
	expect(preview.textContent).not.toContain("Attachments:");
	// 非图片附件：回形针 + 文件名
	expect(preview.textContent).toContain("notes.txt");
	expect(preview.querySelector('[data-testid="attach-preview-file"]')).toBeTruthy();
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

test("图片附件 chip 显示缩略图（/file 上传 URL），文件附件仍显示名称", () => {
	const draft = {
		id: "d1",
		agent: "Explore",
		agentLabel: "探索者",
		task: "",
		model: null,
		thinking: null,
		attachRounds: 0,
		attachments: [
			{ kind: "image" as const, name: "pic.png", path: "/uploads/pic.png", size: 1 },
			{ kind: "file" as const, name: "a.txt", path: "/uploads/a.txt", size: 10 },
		],
	};
	renderDialog({ draft });
	// 图片 chip：渲染 img 且 src 为上传 URL（同主输入框托盘，非占位图标）
	const thumb = screen.getByTestId("attachment-thumb") as HTMLImageElement;
	expect(thumb.getAttribute("src")).toBe("/file?path=%2Fuploads%2Fpic.png");
	// 文件 chip 仍显示名称
	expect(screen.getByText("a.txt")).toBeTruthy();
});

test("回形针按钮位于任务框右下角，textarea 底部留内边距避免文字被遮", () => {
	renderDialog();
	const box = screen.getByTestId("delegation-task-box");
	// 任务框容器提供绝对定位上下文
	expect(box.className).toContain("relative");
	const btn = screen.getByTestId("delegation-attach-btn");
	expect(btn.className).toContain("bottom-2");
	expect(btn.className).toContain("right-2");
	expect(btn.className).not.toContain("top-");
	// textarea 底部内边距
	const input = screen.getByTestId("delegation-task-input");
	expect(input.className).toContain("pb-");
});

test("$ / # 菜单 portal 到 body、按任务框屏幕坐标固定定位：靠顶向下弹、靠底向上弹、空间都不足则取更大一侧并压缩 max-h", () => {
	renderDialog();
	const box = screen.getByTestId("delegation-task-box") as HTMLElement;
	const wrap = () => screen.getByTestId("delegation-menu-portal") as HTMLElement;
	const menu = () => screen.getByTestId("quick-invoke-menu") as HTMLElement;
	// happy-dom 无布局：手动 mock 任务框矩形与视口高度
	const prevInnerHeight = window.innerHeight;
	Object.defineProperty(window, "innerHeight", {
		value: 768,
		configurable: true,
		writable: true,
	});
	try {
		// 场景 1：靠近视口顶部（上方 52 < 240，下方 560）→ 向下弹，贴任务框底边
		box.getBoundingClientRect = () =>
			({ top: 60, bottom: 200, left: 20, right: 540, width: 520, height: 140 }) as DOMRect;
		typeTask("$");
		// 脱离弹窗裁切：portal 挂在 document.body 下、fixed 定位、层级高于弹窗
		expect(wrap().parentElement).toBe(document.body);
		expect(wrap().className).toContain("fixed");
		expect(wrap().className).toContain("z-[60]");
		expect(wrap().style.left).toBe("20px");
		expect(wrap().style.width).toBe("520px");
		expect(wrap().style.top).toBe("208px");
		expect(wrap().style.bottom).toBe("");
		// 菜单自身不再用 absolute 定位（由外层 fixed 容器负责位置），仍可滚动
		expect(menu().className).not.toContain("absolute");
		expect(menu().className).toContain("overflow-y-auto");
		// max-h 取 min(320, 下方可用 560) = 320px
		expect(menu().style.maxHeight).toBe("320px");
		// 场景 2：靠近视口底部（上方 642 ≥ 240）→ 向上弹，贴任务框顶边
		box.getBoundingClientRect = () =>
			({ top: 650, bottom: 720, left: 20, right: 540, width: 520, height: 70 }) as DOMRect;
		typeTask("$x"); // query 变化触发重量
		expect(wrap().style.top).toBe("");
		expect(wrap().style.bottom).toBe("126px"); // 768 − 650 + 8
		expect(menu().style.maxHeight).toBe("320px");
		// 场景 3：上方 52、下方仅 30 → 两侧都不足，取更大的一侧（上方），max-h 压到 52px
		box.getBoundingClientRect = () =>
			({ top: 60, bottom: 730, left: 20, right: 540, width: 520, height: 670 }) as DOMRect;
		typeTask("$xy");
		expect(wrap().style.bottom).toBe("716px"); // 768 − 60 + 8
		expect(wrap().style.top).toBe("");
		expect(menu().style.maxHeight).toBe("52px");
	} finally {
		Object.defineProperty(window, "innerHeight", {
			value: prevInnerHeight,
			configurable: true,
			writable: true,
		});
	}
});
