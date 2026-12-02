// SessionView-background-entry.test.tsx — 会话顶栏后台任务入口（任务 8）：
// 1. 顶栏始终有后台任务按钮；运行中为 0 时无角标，有 1 个运行中时角标显示 1
// 2. 打开会话即拉取后台任务列表（GET /api/sessions/:id/background-tasks）
// 3. 点按钮打开后台任务面板
// 写法照 SessionView-queue-tri-state.test.tsx（mock api-client、注入 store）。
import "./mock-composer-db";
import { test, expect, mock, beforeEach, afterEach } from "bun:test";
import { render, screen, act, cleanup, fireEvent } from "@testing-library/react";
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

const apiCalls: { method: string; path: string }[] = [];

mock.module("../src/api-client", () => ({
	api: {
		get: (path: string) => {
			apiCalls.push({ method: "get", path });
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
	apiCalls.length = 0;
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

async function renderSessionView(sessionId: string) {
	const result = render(
		<VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 60 }}>
			<SessionView sessionId={sessionId} />
		</VirtuosoMockContext.Provider>,
	);
	await act(async () => {});
	return result;
}

test("顶栏有后台任务按钮；无运行中任务时无角标，有 1 个运行中时角标显示 1", async () => {
	await renderSessionView("s1");
	expect(screen.getByTestId("btn-background-tasks")).toBeTruthy();
	expect(screen.queryByTestId("bg-badge")).toBeNull();
	// SSE / fetch 对账：upsert 一条 running → 角标出现且文本为运行中数量
	await act(async () => {
		useBackgroundTasksStore.getState().upsert({
			id: "bg-r1",
			sessionId: "s1",
			projectId: "p1",
			kind: "shell",
			command: "sleep 30",
			cwd: "/tmp",
			status: "running",
			startedAt: new Date().toISOString(),
			outputFilePath: "/tmp/bg-r1.log",
		});
	});
	expect(screen.getByTestId("bg-badge").textContent).toBe("1");
});

test("打开会话时调用 GET /api/sessions/:id/background-tasks", async () => {
	await renderSessionView("s1");
	expect(
		apiCalls.some(
			(c) =>
				c.method === "get" &&
				c.path === "/api/sessions/s1/background-tasks",
		),
	).toBe(true);
});

test("点按钮打开面板", async () => {
	await renderSessionView("s1");
	expect(screen.queryByTestId("bg-panel")).toBeNull();
	fireEvent.click(screen.getByTestId("btn-background-tasks"));
	expect(screen.getByTestId("bg-panel")).toBeTruthy();
});
