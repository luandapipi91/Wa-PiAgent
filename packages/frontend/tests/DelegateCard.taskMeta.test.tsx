// DelegateCard taskMeta 契约（任务 14）：
// - taskMeta 存在时，任务清单每行在【agent】后显示模型/思考/附带小 pill；
// - 任务文本改用 TaskChips 渲染（#path 与 /skill 变 chip）；
// - taskMeta 缺省（旧数据 / delegate 工具卡片）时行为与现状完全一致（无 pill）。
//   回归保障：tests/FleetCard.test.tsx 断言「任务 N：委派【agent】task」纯文本格式，
//   pill 必须由 taskMeta 驱动，不得无条件渲染。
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

test("taskMeta 存在时每个任务行在智能体名后显示模型/思考/附带 pill；任务文本用 TaskChips 渲染（#path 与 /skill 变 chip）", () => {
	render(
		<DelegateCard sessionId="s1" toolCall={call} result={doneResult} taskMeta={taskMeta} />,
	);
	// 完成态默认折叠：点 header 展开 body 才能看到任务清单
	fireEvent.click(screen.getByTestId("delegate-tmeta-header"));
	const body = screen.getByTestId("delegate-tmeta-body");

	// ── 任务 1：模型短名（prov/d1 → d1）/ 思考 high / 附带 2 轮 ──
	expect(body.textContent).toContain("【代码审查】");
	expect(body.textContent).toContain("d1");
	expect(body.textContent).toContain("high");
	expect(body.textContent).toContain("附带 2 轮");
	// 任务 1 附件随 TaskChips 渲染为附件 chip（图片名称可见）
	expect(body.textContent).toContain("a.png");

	// ── 任务 2：null → 跟随主代理 / 0 → 不附带 ──
	expect(body.textContent).toContain("【数据分析师】");
	// 「跟随主代理」出现 ≥2 次（任务 2 的模型 pill + 思考 pill）
	const followCount = body.textContent!.split("跟随主代理").length - 1;
	expect(followCount).toBeGreaterThanOrEqual(2);
	expect(body.textContent).toContain("不附带");
	expect(body.textContent).toContain("sql");

	// ── chip 化：#path:/tmp/a.ts → chip-file（#/tmp/a.ts），/skill:sql → chip-skill ──
	expect(body.querySelector(".chip-file")?.textContent).toContain("/tmp/a.ts");
	expect(body.querySelector(".chip-skill")?.textContent).toContain("sql");
	// 纯文本形态不再出现（已被 chip 替代）
	expect(body.textContent).not.toContain("#path:");
	expect(body.textContent).not.toContain("/skill:");

	// pill 在智能体名之后：取任务 1 行，断言【代码审查】位于 d1 pill 之前
	const idxAgent = body.textContent!.indexOf("【代码审查】");
	const idxModel = body.textContent!.indexOf("d1");
	expect(idxAgent).toBeGreaterThanOrEqual(0);
	expect(idxModel).toBeGreaterThan(idxAgent);
});

test("taskMeta 缺省（旧数据 / delegate 工具卡片）：任务行无 pill，TaskChips 对纯文本任务仍渲染纯文本", () => {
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
	// 无 pill：模型短名/思考档位/附带文案都不出现
	expect(body.textContent).not.toContain("d1");
	expect(body.textContent).not.toContain("high");
	expect(body.textContent).not.toContain("附带 2 轮");
	expect(body.textContent).not.toContain("跟随主代理");
	// TaskChips 无条件生效：纯文本任务（无展开标记）保持原样
	expect(body.textContent).toContain("review diff");
});
