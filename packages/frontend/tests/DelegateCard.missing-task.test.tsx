// 回归：委派任务数据缺 task 字段（历史数据 / 模型漏字段）时，点开卡片不得整页崩。
// 现场（2026-12-10 用户反馈）：点击「并行派发 N 个任务」卡片 → ErrorBoundary
// "Cannot read properties of undefined (reading 'matchAll')"。
// 路径：ProcessCard 展开 → DelegateCard 任务行 → TaskChips task={tk.task} → parseExpandedTask。
import { test, expect, beforeEach } from "bun:test";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import i18next from "i18next";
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
	useUiPrefsStore.setState({ collapseProcessByDefault: false });
});

const call = {
	type: "toolCall" as const,
	id: "tmiss",
	name: "delegate",
	arguments: {
		tasks: [
			{ agent: "后端架构师" }, // 缺 task：历史/异常数据（schema 声明必填，运行时不保证）
			{ agent: "代码审查", task: "审查 #path:/tmp/a.ts" },
		],
	},
};

const failedResult = {
	role: "toolResult" as const,
	toolCallId: "tmiss",
	toolName: "delegate",
	content: [{ type: "text" as const, text: "部分失败" }],
	isError: true,
	timestamp: 0,
	details: {
		subagents: [
			{ taskIndex: 0, agent: "后端架构师", agentId: "a1", status: "failed", interrupted: false },
			{ taskIndex: 1, agent: "代码审查", agentId: "a2", status: "completed", interrupted: false },
		],
		interrupted: false,
	},
} as unknown as Parameters<typeof DelegateCard>[0]["result"];

test("任务项缺 task 字段：点开卡片不崩，缺文本的行仍显示 agent，其余任务正常 chip 化", () => {
	render(<DelegateCard sessionId="s1" toolCall={call} result={failedResult} />);
	fireEvent.click(screen.getByTestId("delegate-tmiss-header"));
	const body = screen.getByTestId("delegate-tmiss-body");
	// 缺 task 的行：agent 名照常显示（文本部分按空处理）
	expect(body.textContent).toContain("【后端架构师】");
	// 正常行：文本 + #path chip 照常
	expect(body.textContent).toContain("【代码审查】审查");
	expect(body.querySelector(".chip-file")?.textContent).toContain("/tmp/a.ts");
	cleanup();
});
