// SessionView 空闲时后台任务提示：对话已结束但仍有后台任务在跑 → 在消息流末尾提示
// 「完成后会自动唤醒本会话」；回合运行中或没有运行中任务时不显示。
// 写法照 SessionView-background-entry.test.tsx。
import "./mock-composer-db";
import { test, expect, mock, beforeEach, afterEach } from "bun:test";
import { render, screen, cleanup } from "@testing-library/react";
import { SessionView } from "../src/components/SessionView";
import { VirtuosoMockContext } from "react-virtuoso";
import type { SessionMessage } from "@wa-pi/shared";
import { useProjectsStore } from "../src/store/projects";
import { useSessionStore } from "../src/store/session";
import { useComposerPrefsStore } from "../src/store/composer-prefs";
import { useProvidersStore } from "../src/store/providers";
import { useSkillsStore } from "../src/store/skills";
import { useCommandsStore } from "../src/store/commands";
import { composerDbDefaults, composerDbSessions } from "./mock-composer-db";
import { disconnectEvents } from "../src/events";
import { useToastStore } from "../src/store/toast";
import { useBackgroundTasksStore } from "../src/store/background-tasks";

mock.module("../src/api-client", () => ({
	api: {
		get: (path: string) => {
			if (path.includes("/messages")) {
				return Promise.resolve({
					messages: [] as SessionMessage[],
					isActive: false,
				});
			}
			return Promise.resolve({ tasks: [] });
		},
		post: () => Promise.resolve({}),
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

afterEach(() => cleanup());

beforeEach(() => {
	disconnectEvents();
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
		statusBySession: {},
		streamingBySession: {},
		queueBySession: {},
		pendingBySession: {},
		optimisticEchoBySession: {},
	});
	useComposerPrefsStore.setState({
		bySession: {},
		defaults: { model: null, thinkingByModel: {} },
	});
	useProvidersStore.setState({ providers: [] });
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
	useToastStore.setState({ toasts: [] });
	useBackgroundTasksStore.setState({ tasksBySession: {} });
});

function renderSessionView(sessionId: string) {
	return render(
		<VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 60 }}>
			<SessionView sessionId={sessionId} />
		</VirtuosoMockContext.Provider>,
	);
}

const runningTask = {
	id: "bg-1",
	sessionId: "s1",
	command: "bun test",
	status: "running",
	startedAt: new Date().toISOString(),
	outputFilePath: "/tmp/bg-1.log",
} as any;

test("会话空闲 + 有后台任务运行中 → 消息流末尾显示「完成后自动唤醒」提示", async () => {
	useSessionStore.setState({ statusBySession: { s1: "idle" } });
	useBackgroundTasksStore.setState({
		tasksBySession: { s1: { "bg-1": runningTask } },
	});
	renderSessionView("s1");

	const hint = await screen.findByTestId("bg-idle-hint");
	expect(hint.textContent).toContain("后台任务");
	expect(hint.textContent).toContain("唤醒");
});

test("回合运行中 → 不显示该提示", async () => {
	useSessionStore.setState({ statusBySession: { s1: "thinking" } });
	useBackgroundTasksStore.setState({
		tasksBySession: { s1: { "bg-1": runningTask } },
	});
	renderSessionView("s1");
	await new Promise((r) => setTimeout(r, 50));
	expect(screen.queryByTestId("bg-idle-hint")).toBeNull();
});

test("没有运行中任务 → 不显示该提示", async () => {
	useSessionStore.setState({ statusBySession: { s1: "idle" } });
	renderSessionView("s1");
	await new Promise((r) => setTimeout(r, 50));
	expect(screen.queryByTestId("bg-idle-hint")).toBeNull();
});
