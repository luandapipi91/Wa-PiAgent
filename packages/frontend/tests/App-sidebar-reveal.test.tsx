// App 级侧栏定位接线测试：打开会话（命令面板/侧栏共用 openSession 入口）时，
// 侧栏必须切回「任务页签 + 项目视图」、展开目标项目并把会话行滚动到可视区。
// 覆盖：折叠项目展开 + 选中样式、scrollIntoView 定位调用、IM/最近视图切回。
import "./mock-composer-db";
import { test, expect, mock, beforeEach, afterEach } from "bun:test";
import { render, screen, fireEvent, act, cleanup } from "@testing-library/react";

// /api/projects 返回值做成可变闭包：兜底路径用例先空后补数据，
// 模拟「会话不在本地列表 → load 拉到 → 再选中定位」
let projectsPayload: unknown = null;

// SessionView 挂载会拉 /api/sessions/:id/messages：返回空历史，其余路径返回 null
mock.module("../src/api-client", () => ({
	api: {
		get: (path: string) => {
			if (path.includes("/messages"))
				return Promise.resolve({
					messages: [],
					isActive: false,
					thinkingSince: null,
				});
			if (path.includes("/api/projects"))
				return Promise.resolve(projectsPayload);
			return Promise.resolve(null);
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

mock.module("../src/events", () => ({
	connectEvents: () => {},
	onMessage: () => () => {},
	onReconnect: () => () => {},
	onEventType: () => () => {},
	disconnectEvents: () => {},
	emitEventForTesting: () => {},
}));

import { App } from "../src/App";
import { useProjectsStore } from "../src/store/projects";
import { useAgentsStore } from "../src/store/agents";
import { useSessionStore } from "../src/store/session";
import { useProjectUiStore } from "../src/store/project-ui";
import { useSidebarRevealStore } from "../src/store/sidebar-reveal";

const P1 = { id: "p1", name: "P1", cwd: "/p1", createdAt: 0 };
const S1 = {
	id: "s1",
	projectId: "p1",
	primaryAgent: "dev",
	title: "会话一",
	createdAt: 0,
	lastActivity: 0,
	piSessionFile: "/tmp/s1.jsonl",
};

/** 新建会话页起步：有项目、无选中会话 */
function setup() {
	useProjectsStore.setState({
		projects: [P1],
		sessions: [S1],
		currentProjectId: null,
		currentSessionId: null,
	} as any);
}

/** 渲染 App 并冲干净挂载期异步拉取，避免 act 警告 */
async function renderApp() {
	await act(async () => {
		render(<App />);
		await new Promise((r) => setTimeout(r, 0));
	});
}

/** 与命令面板同入口：派发 wa-pi:open-session 打开会话 */
async function openSession(sessionId: string) {
	await act(async () => {
		window.dispatchEvent(
			new CustomEvent("wa-pi:open-session", { detail: { sessionId } }),
		);
		await new Promise((r) => setTimeout(r, 0));
	});
}

beforeEach(() => {
	useProjectsStore.setState({
		projects: [],
		sessions: [],
		currentProjectId: null,
		currentSessionId: null,
	} as any);
	useAgentsStore.setState({ list: [], configs: {} } as any);
	useSessionStore.setState({ filePreview: null } as any);
	useProjectUiStore.setState({ collapsedProjectIds: [] });
	useSidebarRevealStore.setState({ reveal: null });
	projectsPayload = null;
});

afterEach(() => cleanup());

test("(a) 项目处于折叠态：打开会话后项目展开且会话行带选中样式", async () => {
	setup();
	// 预先把目标项目放进折叠集合（模拟用户此前折叠过该项目）
	useProjectUiStore.setState({ collapsedProjectIds: ["p1"] });
	await renderApp();
	// 前置：项目确实处于折叠态
	expect(
		screen.getByTestId("project-sessions-p1").getAttribute("aria-expanded"),
	).toBe("false");

	await openSession("s1");

	// 项目被展开
	expect(
		screen.getByTestId("project-sessions-p1").getAttribute("aria-expanded"),
	).toBe("true");
	// 会话行带选中样式（selected 时 borderLeft 用 accent、底色用 accent-soft）
	const row = screen.getByTestId("session-s1") as HTMLElement;
	expect(row.style.borderLeft).toContain("var(--accent)");
	expect(row.style.background).toContain("var(--accent-soft)");
});

test("(b) 打开会话触发侧栏定位：scrollIntoView 以 block:nearest 调用且请求被消费", async () => {
	setup();
	useProjectUiStore.setState({ collapsedProjectIds: ["p1"] });
	// happy-dom 没有真实布局：装桩记录 scrollIntoView 调用参数
	const calls: Array<{ block?: string } | undefined> = [];
	const original = Element.prototype.scrollIntoView;
	Element.prototype.scrollIntoView = function (this: Element, arg?: any) {
		calls.push(arg);
	} as typeof Element.prototype.scrollIntoView;
	try {
		await renderApp();
		await openSession("s1");
		// 冲两段滚动：rAF（第一段）+ 300ms 复查（第二段，覆盖 250ms 展开动画）
		await act(async () => {
			await new Promise((r) => requestAnimationFrame(r));
			await new Promise((r) => setTimeout(r, 450));
		});
		expect(calls.length).toBeGreaterThanOrEqual(1);
		expect(calls[0]?.block).toBe("nearest");
		// 定位请求消费完成后清空
		expect(useSidebarRevealStore.getState().reveal).toBeNull();
	} finally {
		Element.prototype.scrollIntoView = original;
	}
});

test("(c1) IM 页签下打开会话：侧栏切回任务页签 + 项目视图", async () => {
	setup();
	await renderApp();
	// 先切到 IM 页签（任务视图内容不再渲染）
	fireEvent.click(screen.getByTestId("sidebar-tab-im"));
	expect(screen.queryByTestId("session-scope")).toBeNull();

	await openSession("s1");

	// 任务页签重新激活（选中态带 boxShadow var(--shadow-sm)）
	const tasksTab = screen.getByTestId("sidebar-tab-tasks") as HTMLElement;
	expect(tasksTab.style.boxShadow).toContain("var(--shadow-sm)");
	// 项目/最近分段控件回到渲染且「项目」选中（粗体）
	expect(screen.getByTestId("session-scope")).toBeTruthy();
	expect(
		(screen.getByTestId("session-scope-project") as HTMLElement).style
			.fontWeight,
	).toBe("bold");
});

test("(c2) 「最近」视图下打开会话：切回「项目」视图并展开目标项目", async () => {
	setup();
	await renderApp();
	// 任务页签内先切到「最近」时间线
	fireEvent.click(screen.getByTestId("session-scope-recent"));
	expect(screen.queryByTestId("project-sessions-p1")).toBeNull();

	await openSession("s1");

	// 「项目」选中（粗体）且目标项目被展开、会话行选中
	expect(
		(screen.getByTestId("session-scope-project") as HTMLElement).style
			.fontWeight,
	).toBe("bold");
	expect(
		screen.getByTestId("project-sessions-p1").getAttribute("aria-expanded"),
	).toBe("true");
	expect((screen.getByTestId("session-s1") as HTMLElement).style.borderLeft).toContain("var(--accent)");
});

test("(d) 兜底：会话不在本地列表时 load 完成后再定位（展开 + 选中）", async () => {
	// 本地列表为空，/api/projects 轮询稍后返回含该会话的数据
	useProjectsStore.setState({
		projects: [],
		sessions: [],
		currentProjectId: null,
		currentSessionId: null,
	} as any);
	useProjectUiStore.setState({ collapsedProjectIds: ["p1"] });
	projectsPayload = { projects: [P1], sessions: [S1] };
	await renderApp();
	await openSession("s1");
	// 等兜底 load().then(selectSession + reveal) 完成
	await act(async () => {
		await new Promise((r) => setTimeout(r, 20));
	});
	expect(
		screen.getByTestId("project-sessions-p1").getAttribute("aria-expanded"),
	).toBe("true");
	expect((screen.getByTestId("session-s1") as HTMLElement).style.borderLeft).toContain("var(--accent)");
});

test("(e) 侧栏「最近」视图点会话：不强行切回项目视图、不派发定位请求", async () => {
	// 会话最近活跃，保证「最近」时间线列表能渲染出这一行
	setup();
	useProjectsStore.setState({
		sessions: [{ ...S1, lastActivity: Date.now() }],
	} as any);
	useProjectUiStore.setState({ collapsedProjectIds: ["p1"] });
	await renderApp();
	fireEvent.click(screen.getByTestId("session-scope-recent"));
	expect(screen.queryByTestId("project-sessions-p1")).toBeNull();

	await act(async () => {
		fireEvent.click(screen.getByTestId("session-s1"));
		await new Promise((r) => setTimeout(r, 0));
	});

	// 仍在「最近」视图：项目分组未渲染，项目保持折叠，且没有派发定位请求
	expect(
		(screen.getByTestId("session-scope-recent") as HTMLElement).style.fontWeight,
	).toBe("bold");
	expect(screen.queryByTestId("project-sessions-p1")).toBeNull();
	expect(useProjectUiStore.getState().collapsedProjectIds).toContain("p1");
	expect(useSidebarRevealStore.getState().reveal).toBeNull();
});
