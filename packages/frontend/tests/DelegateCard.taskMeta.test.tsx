// DelegateCard taskMeta 契约（统一委派卡片显示）：
// - 任务行只显示「任务 N：委派【agent】任务文本」，智能体名后不再有模型/思考/附带/附件 pill；
// - 模型 + 思考强度合并为一个字符串「模型 / 思考强度」（跟随主代理的维度以「跟随主代理」占位，
//   全部跟随时只显示一个「跟随主代理」），置于统计行右端；无统计行时放在任务文本下方右对齐；
// - 「不附带 / 附带 N 轮」与附件（📎 N / 附件 chip）不在卡片上显示（转录弹窗保留）；
// - taskMeta 缺省（旧数据 / delegate 工具卡片）时无任何元信息。回归保障：
//   tests/FleetCard.test.tsx 断言「任务 N：委派【agent】task」纯文本格式，
//   元信息必须由 taskMeta 驱动，不得无条件渲染。
import { test, expect, beforeEach } from "bun:test";
import { render, screen, fireEvent } from "@testing-library/react";
import i18next from "i18next";
import type { AttachmentRef } from "@wa-pi/shared";
import { DelegateCard } from "../src/components/blocks/DelegateCard";
import { useSessionStore } from "../src/store/session";
import { useProjectsStore } from "../src/store/projects";
import { useComposerPrefsStore } from "../src/store/composer-prefs";
import { useToastStore } from "../src/store/toast";
import { useUiPrefsStore } from "../src/store/ui-prefs";

beforeEach(async () => {
	await i18next.changeLanguage("zh");
	useSessionStore.setState({ messagesBySession: {}, progressByToolCall: {} });
	useProjectsStore.setState({ sessions: [] });
	useComposerPrefsStore.setState({ bySession: {} });
	useToastStore.setState({ toasts: [] });
	// 完成态默认折叠：与 DelegateCard.test 基线一致
	useUiPrefsStore.setState({ collapseProcessByDefault: false });
});

const img: AttachmentRef = {
	kind: "image",
	name: "a.png",
	path: "/uploads/a.png",
	size: 10,
};

const call = {
	type: "toolCall" as const,
	id: "tmeta",
	name: "delegate",
	arguments: {
		tasks: [
			{ agent: "代码审查", task: "审查 #path:/tmp/a.ts" },
			{ agent: "数据分析师", task: "用 /skill:sql 分析数据" },
		],
	},
};

// 完成态 result：details.subagents 2 条（历史权威行）
const doneResult = {
	role: "toolResult" as const,
	toolCallId: "tmeta",
	toolName: "delegate",
	content: [{ type: "text" as const, text: "全部完成" }],
	isError: false,
	timestamp: 0,
	details: {
		subagents: [
			{ taskIndex: 0, agent: "代码审查", agentId: "a1", status: "completed", interrupted: false },
			{ taskIndex: 1, agent: "数据分析师", agentId: "a2", status: "completed", interrupted: false },
		],
		interrupted: false,
	},
} as unknown as Parameters<typeof DelegateCard>[0]["result"];

const taskMeta = [
	{
		model: "prov/d1",
		thinking: "high" as const,
		attachRounds: 2,
		attachments: [img],
	},
	{ model: null, thinking: null, attachRounds: 0, attachments: [] },
];

/** 取卡片 body 内文本恰为 text 的最内层元素（合并元信息文案节点） */
function metaNode(body: HTMLElement, text: string): Element | undefined {
	const hits = Array.from(body.querySelectorAll("*")).filter(
		(el) => el.textContent === text,
	);
	return hits.at(-1);
}

test("taskMeta 存在时任务行只显示「任务 N：委派【agent】任务文本」；合并元信息「模型 / 思考强度」右对齐；不显示附带与附件", () => {
	render(
		<DelegateCard sessionId="s1" toolCall={call} result={doneResult} taskMeta={taskMeta} />,
	);
	// 完成态默认折叠：点 header 展开 body 才能看到任务清单
	fireEvent.click(screen.getByTestId("delegate-tmeta-header"));
	const body = screen.getByTestId("delegate-tmeta-body");

	// ── 任务行：智能体名后紧跟任务文本，无 pill ──
	expect(body.textContent).toContain("【代码审查】审查");
	expect(body.textContent).toContain("【数据分析师】用");
	// 「不附带 / 附带 N 轮」与附件数一律不在卡片上出现
	expect(body.textContent).not.toContain("附带");
	expect(body.textContent).not.toContain("不附带");
	expect(body.textContent).not.toContain("📎");
	// 附件不在卡片上显示（附件 chip 移除；转录弹窗保留）
	expect(body.querySelector(".chip-attachment")).toBeNull();
	expect(body.textContent).not.toContain("a.png");

	// ── 合并元信息「模型 / 思考强度」：任务 1 = d1 / high，容器右对齐 ──
	expect(body.textContent).toContain("d1 / high");
	const metaEl = metaNode(body, "d1 / high");
	expect(metaEl).toBeTruthy();
	expect(
		metaEl!.closest(".ml-auto, .text-right, .justify-end"),
	).toBeTruthy();

	// ── 任务 2：model/thinking 全 null → 只显示一个「跟随主代理」 ──
	const followCount = body.textContent!.split("跟随主代理").length - 1;
	expect(followCount).toBe(1);

	// ── chip 化保留：#path 与 /skill 仍渲染为 chip ──
	expect(body.querySelector(".chip-file")?.textContent).toContain("/tmp/a.ts");
	expect(body.querySelector(".chip-skill")?.textContent).toContain("sql");
	// 纯文本形态不再出现（已被 chip 替代）
	expect(body.textContent).not.toContain("#path:");
	expect(body.textContent).not.toContain("/skill:");
});

test("合并元信息：仅 model 为 null → 「跟随主代理 / high」；仅 thinking 为 null → 「模型 / 跟随主代理」", () => {
	const metaPartial = [
		{ model: null, thinking: "high" as const, attachRounds: 0, attachments: [] },
		{ model: "prov/d1", thinking: null, attachRounds: 0, attachments: [] },
	];
	render(
		<DelegateCard sessionId="s1" toolCall={call} result={doneResult} taskMeta={metaPartial} />,
	);
	fireEvent.click(screen.getByTestId("delegate-tmeta-header"));
	const body = screen.getByTestId("delegate-tmeta-body");
	expect(body.textContent).toContain("跟随主代理 / high");
	expect(body.textContent).toContain("d1 / 跟随主代理");
});

test("无统计行时（旧数据完成态）合并元信息放在任务文本下方右对齐", () => {
	// result 无 details（老数据形状）：任务清单渲染但无统计行 → 元信息兜底在任务文本下方
	const legacyResult = {
		role: "toolResult" as const,
		toolCallId: "tmeta",
		toolName: "delegate",
		content: [{ type: "text" as const, text: "全部完成" }],
		isError: false,
		timestamp: 0,
	} as unknown as Parameters<typeof DelegateCard>[0]["result"];
	render(
		<DelegateCard sessionId="s1" toolCall={call} result={legacyResult} taskMeta={taskMeta} />,
	);
	fireEvent.click(screen.getByTestId("delegate-tmeta-header"));
	const body = screen.getByTestId("delegate-tmeta-body");
	// 无统计行区（visibleRows 全被过滤）
	expect(screen.queryByTestId("delegate-progress-tmeta")).toBeNull();
	expect(body.textContent).toContain("d1 / high");
	const metaEl = metaNode(body, "d1 / high");
	expect(metaEl).toBeTruthy();
	expect(metaEl!.closest(".text-right")).toBeTruthy();
});

test("taskMeta 缺省（旧数据 / delegate 工具卡片）：任务行无任何元信息，TaskChips 对纯文本任务仍渲染纯文本", () => {
	const callPlain = {
		type: "toolCall" as const,
		id: "tplain",
		name: "delegate",
		arguments: { tasks: [{ agent: "代码审查", task: "review diff" }] },
	};
	render(
		<DelegateCard
			sessionId="s1"
			toolCall={callPlain}
			result={{
				...doneResult,
				toolCallId: "tplain",
				details: {
					subagents: [{ taskIndex: 0, agent: "代码审查", agentId: "a1", status: "completed", interrupted: false }],
					interrupted: false,
				},
			} as unknown as Parameters<typeof DelegateCard>[0]["result"]}
		/>,
	);
	fireEvent.click(screen.getByTestId("delegate-tplain-header"));
	const body = screen.getByTestId("delegate-tplain-body");
	// 无元信息：模型短名/思考档位/附带文案/合并串都不出现
	expect(body.textContent).not.toContain("d1");
	expect(body.textContent).not.toContain("high");
	expect(body.textContent).not.toContain("附带");
	expect(body.textContent).not.toContain("跟随主代理");
	// TaskChips 无条件生效：纯文本任务（无展开标记）保持原样
	expect(body.textContent).toContain("review diff");
});
