// App 级命令面板接线测试：⌘K 开合、自定义事件入口（open-palette / open-session / open-file）、
// 以及 files 模式传给面板的文件根是否与会话页 / 新建页文件树同源。
import "./mock-composer-db";
import { test, expect, mock, beforeEach, afterEach } from "bun:test";
import { render, screen, fireEvent, waitFor, act, cleanup } from "@testing-library/react";

// SessionView 挂载会拉 /api/sessions/:id/messages：返回空历史，其余路径返回 null
mock.module("../src/api-client", () => ({
	api: {
		get: (path: string) =>
			path.includes("/messages")
				? Promise.resolve({ messages: [], isActive: false, thinkingSince: null })
				: Promise.resolve(null),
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
import { useExplorerStore } from "../src/store/explorer";
import { useExplorerRevealStore } from "../src/store/explorer-reveal";

const P1 = { id: "p1", name: "P1", cwd: "/p1", createdAt: 0 };
const SYSTEM = { id: "__system__", name: "默认工作区", cwd: "/workdir", createdAt: 0 };
const S1 = {
	id: "s1",
	projectId: "p1",
	primaryAgent: "dev",
	title: "会话一",
	createdAt: 0,
	lastActivity: 0,
	piSessionFile: "/tmp/s1.jsonl",
};

/** 会话页：当前会话 s1 属于项目 p1 */
function setupSessionView(project = P1, session = S1) {
	useProjectsStore.setState({
		projects: [project],
		sessions: [session],
		currentProjectId: project.id,
		currentSessionId: session.id,
	} as any);
}

/** 新建会话页：无选中会话 */
function setupNewSessionView(project = P1) {
	useProjectsStore.setState({
		projects: [project],
		sessions: [],
		currentProjectId: project.id,
		currentSessionId: null,
	} as any);
}

/** 渲染 App 并把挂载期的异步拉取（消息历史、项目/技能清单等）冲干净，避免 act 警告 */
async function renderApp() {
	await act(async () => {
		render(<App />);
		await new Promise(r => setTimeout(r, 0));
	});
}

/** 冲干净一次挂载/事件触发的异步回调（文件读取、目录列取等），避免 act 警告 */
async function flush() {
	await act(async () => {
		await new Promise(r => setTimeout(r, 0));
	});
}

async function firePalette(mode?: "all" | "files") {
	await act(async () => {
		window.dispatchEvent(
			new CustomEvent("wa-pi:open-palette", { detail: mode ? { mode } : undefined }),
		);
		await new Promise(r => setTimeout(r, 0));
	});
}

const ALL_PLACEHOLDER = "搜索会话、文件、命令、技能";
const FILES_PLACEHOLDER = "搜索项目文件";

beforeEach(() => {
	useProjectsStore.setState({
		projects: [],
		sessions: [],
		currentProjectId: null,
		currentSessionId: null,
	} as any);
	useAgentsStore.setState({ list: [], configs: {} } as any);
	useSessionStore.setState({ filePreview: null } as any);
	useExplorerStore.setState({ open: false });
	useExplorerRevealStore.setState({ reveal: null });
});

afterEach(() => cleanup());

test("⌘K：打开命令面板（all 模式），再按一次关闭", async () => {
	setupSessionView();
	await renderApp();

	fireEvent.keyDown(window, { key: "k", metaKey: true });
	expect(await screen.findByPlaceholderText(ALL_PLACEHOLDER)).toBeTruthy();

	fireEvent.keyDown(window, { key: "k", metaKey: true });
	expect(screen.queryByPlaceholderText(ALL_PLACEHOLDER)).toBeNull();
});

test("wa-pi:open-palette 按 detail.mode 开面板；Esc 关闭后再 ⌘K 复位为 all 模式", async () => {
	setupSessionView();
	await renderApp();

	await firePalette("files");
	expect(await screen.findByPlaceholderText(FILES_PLACEHOLDER)).toBeTruthy();

	fireEvent.keyDown(document, { key: "Escape" });
	expect(screen.queryByPlaceholderText(FILES_PLACEHOLDER)).toBeNull();

	// 复位：⌘K 不继承上一次的 files 模式
	fireEvent.keyDown(window, { key: "k", metaKey: true });
	expect(await screen.findByPlaceholderText(ALL_PLACEHOLDER)).toBeTruthy();
});

test("wa-pi:open-palette 不带 detail 时回落 all 模式", async () => {
	setupSessionView();
	await renderApp();

	await firePalette();
	expect(await screen.findByPlaceholderText(ALL_PLACEHOLDER)).toBeTruthy();
});

test("wa-pi:open-session：切到事件携带的会话", async () => {
	// 起始在新建会话页，事件应把视图切到 s1
	setupNewSessionView();
	await renderApp();
	expect(screen.getByTestId("new-session-pane")).toBeTruthy();

	act(() => {
		window.dispatchEvent(
			new CustomEvent("wa-pi:open-session", { detail: { sessionId: "s1" } }),
		);
	});

	await waitFor(() =>
		expect(useProjectsStore.getState().currentSessionId).toBe("s1"),
	);
});

test("wa-pi:open-file：打开文件预览，文件面板打开时定位文件树", async () => {
	setupSessionView();
	useExplorerStore.setState({ open: true });
	await renderApp();

	// 已挂载的文件树会立刻消费定位请求并清空 reveal，改观测「是否请求了定位」
	const revealPaths: string[] = [];
	const realReveal = useExplorerRevealStore.getState().revealPath;
	await act(async () => {
		useExplorerRevealStore.setState({
			revealPath: (p: string) => {
				revealPaths.push(p);
				realReveal(p);
			},
		});
	});
	try {
		await act(async () => {
			window.dispatchEvent(
				new CustomEvent("wa-pi:open-file", { detail: { path: "/p1/README.md" } }),
			);
		});

		// 与文件树双击同一入口：sessionId 取当前会话
		expect(useSessionStore.getState().filePreview).toEqual({
			path: "/p1/README.md",
			sessionId: "s1",
		});
		expect(revealPaths).toEqual(["/p1/README.md"]);

		// 预览窗与文件树的异步拉取收尾
		await flush();
		await flush();
	} finally {
		useExplorerRevealStore.setState({ revealPath: realReveal });
	}
});

test("wa-pi:open-file：detail.isDir 为 true 时只在文件树定位，不打开文件预览", async () => {
	setupSessionView();
	useExplorerStore.setState({ open: true });
	await renderApp();

	const revealPaths: string[] = [];
	const realReveal = useExplorerRevealStore.getState().revealPath;
	await act(async () => {
		useExplorerRevealStore.setState({
			revealPath: (p: string) => {
				revealPaths.push(p);
				realReveal(p);
			},
		});
	});
	try {
		await act(async () => {
			window.dispatchEvent(
				new CustomEvent("wa-pi:open-file", {
					detail: { path: "/p1/src", isDir: true },
				}),
			);
		});
		await flush();

		// 目录当成文件预览会弹「二进制文件不支持预览」：这里只定位
		expect(useSessionStore.getState().filePreview).toBeNull();
		expect(revealPaths).toEqual(["/p1/src"]);
	} finally {
		useExplorerRevealStore.setState({ revealPath: realReveal });
	}
});

test("wa-pi:open-file：文件面板收起时不留下定位请求", async () => {
	setupSessionView();
	useExplorerStore.setState({ open: false });
	await renderApp();

	await act(async () => {
		window.dispatchEvent(
			new CustomEvent("wa-pi:open-file", { detail: { path: "/p1/README.md" } }),
		);
	});
	// 预览窗与文件树的异步拉取收尾
	await flush();
	await flush();

	expect(useSessionStore.getState().filePreview?.path).toBe("/p1/README.md");
	// 收起时不留滞留请求：否则很久之后打开面板会突然展开到旧文件
	expect(useExplorerRevealStore.getState().reveal).toBeNull();
});

test("files 模式：会话页文件根取会话 cwd（默认工作区会话取自己的会话目录）", async () => {
	// 默认工作区根是 workdir 父目录：会话页仍能用 resolveSessionCwd 派生出的会话专属目录搜索
	setupSessionView(SYSTEM, { ...S1, projectId: SYSTEM.id, createdAt: 123 });
	await renderApp();

	await firePalette("files");
	expect(await screen.findByPlaceholderText(FILES_PLACEHOLDER)).toBeTruthy();
	expect(screen.getByText("范围：默认工作区")).toBeTruthy();
	expect(screen.queryByText("没有可搜索的项目目录")).toBeNull();
});

test("files 模式：新建页默认工作区没有可搜索目录（与会话页口径不同）", async () => {
	setupNewSessionView(SYSTEM);
	await renderApp();

	await firePalette("files");
	expect(await screen.findByPlaceholderText(FILES_PLACEHOLDER)).toBeTruthy();
	expect(screen.getByText("范围：默认工作区")).toBeTruthy();
	// 新建页对默认工作区返回空串（workdir 父目录不可浏览），面板据此提示无目录
	expect(screen.getByText("没有可搜索的项目目录")).toBeTruthy();
});

test("files 模式：新建页文件根取所选项目 cwd", async () => {
	setupNewSessionView(P1);
	await renderApp();

	await firePalette("files");
	expect(await screen.findByPlaceholderText(FILES_PLACEHOLDER)).toBeTruthy();
	expect(screen.getByText("范围：P1")).toBeTruthy();
	expect(screen.queryByText("没有可搜索的项目目录")).toBeNull();
});
