// ⌘K 统一搜索：会话标题组 / 项目文件组 / all·files 两种模式。
// fs-client 用可控桩替换：记录每次调用的 query 与 opts，并由测试手动驱动
// onProgress / onDone，以便断言防抖、去重、竞态与展示上限。
import { test, expect, beforeEach, afterEach, mock } from "bun:test";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";
import type { SessionEntity } from "@wa-pi/shared";

interface SearchCall {
	query: string;
	opts: any;
	handlers: {
		onProgress: (matches: Array<{ name: string; path: string; isDir: boolean }>) => void;
		onDone: (result: { durationMs: number; truncated: boolean }) => void;
	};
	cancelled: boolean;
}

const searchCalls: SearchCall[] = [];

mock.module("../src/fs-client", () => ({
	searchFilesStream: (query: string, opts: any, handlers: any) => {
		const call: SearchCall = { query, opts, handlers, cancelled: false };
		searchCalls.push(call);
		return () => {
			call.cancelled = true;
		};
	},
}));

import { CommandPalette } from "../src/components/CommandPalette";
import { useProjectsStore } from "../src/store/projects";
import { useSkillsStore } from "../src/store/skills";
import { useAgentsStore } from "../src/store/agents";

const PLACEHOLDER_ALL = "搜索会话、文件、命令、技能";

function makeSession(over: Partial<SessionEntity> & { id: string; title: string }): SessionEntity {
	return {
		projectId: "pA",
		primaryAgent: "pi",
		createdAt: 1,
		lastActivity: 1,
		piSessionFile: "",
		...over,
	};
}

/** 十个命中文件（用于验证 all 模式 8 条上限与 files 模式全量展示） */
function tenMatches() {
	return Array.from({ length: 10 }, (_, i) => ({
		name: `a${i + 1}.ts`,
		path: `/p/a${i + 1}.ts`,
		isDir: false,
	}));
}

function renderPalette(props: Record<string, unknown> = {}) {
	return render(<CommandPalette open={true} onClose={() => {}} {...props} />);
}

beforeEach(() => {
	searchCalls.length = 0;
	useProjectsStore.setState({
		sessions: [
			makeSession({ id: "s1", title: "讨论 mcp 接入", lastActivity: 100 }),
			makeSession({ id: "s2", title: "别的会话", lastActivity: 50 }),
		],
		projects: [{ id: "pA", name: "Wa-Pi", cwd: "/p", createdAt: 1 }],
		currentProjectId: null,
		currentSessionId: null,
	});
	useSkillsStore.setState({ allSkills: [], disabledSkills: [] });
	useAgentsStore.setState({ list: [] });
});

afterEach(() => {
	cleanup();
});

test("未输入：不显示会话组与文件组，底部有提示行", () => {
	renderPalette({ fileRoot: "/p" });

	expect(screen.queryByText("会话")).toBeNull();
	expect(screen.queryByText("文件")).toBeNull();
	expect(screen.getByText("输入关键字可搜索会话和项目文件")).toBeTruthy();
});

test("输入后显示标题命中的会话，hint 为所属项目名", async () => {
	renderPalette();

	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), { target: { value: "mcp" } });

	await waitFor(() => expect(screen.getByText("讨论 mcp 接入")).toBeTruthy());
	expect(screen.queryByText("别的会话")).toBeNull();
	// 会话行的 hint 是所属项目名
	expect(screen.getByText("Wa-Pi")).toBeTruthy();
});

test("files 模式：占位文案、范围标签、组标题带结果数", async () => {
	renderPalette({ mode: "files", fileRoot: "/p", fileScopeName: "Wa-Pi" });

	expect(screen.getByPlaceholderText("搜索项目文件")).toBeTruthy();
	expect(screen.getByText("范围：Wa-Pi")).toBeTruthy();

	fireEvent.change(screen.getByPlaceholderText("搜索项目文件"), { target: { value: "a" } });
	await waitFor(() => expect(searchCalls).toHaveLength(1));

	act(() => searchCalls[0].handlers.onProgress([{ name: "a.ts", path: "/p/a.ts", isDir: false }]));
	await waitFor(() => expect(screen.getByText("文件 · 1 个结果")).toBeTruthy());
});

test("all 模式文件超过 8 条时显示「还有 N 个」", async () => {
	renderPalette({ fileRoot: "/p" });

	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), { target: { value: "a" } });
	await waitFor(() => expect(searchCalls).toHaveLength(1));

	act(() => {
		searchCalls[0].handlers.onProgress(tenMatches());
		searchCalls[0].handlers.onDone({ durationMs: 1, truncated: false });
	});

	await waitFor(() => expect(screen.getByText(/还有 2 个/)).toBeTruthy());
});

test("files 模式列出全部结果（超过 8 条也在列表里）", async () => {
	renderPalette({ mode: "files", fileRoot: "/p", fileScopeName: "Wa-Pi" });

	fireEvent.change(screen.getByPlaceholderText("搜索项目文件"), { target: { value: "a" } });
	await waitFor(() => expect(searchCalls).toHaveLength(1));

	act(() => {
		searchCalls[0].handlers.onProgress(tenMatches());
		searchCalls[0].handlers.onDone({ durationMs: 1, truncated: false });
	});

	await waitFor(() => expect(screen.getByText("a9.ts")).toBeTruthy());
	expect(screen.getByText("a10.ts")).toBeTruthy();
});

test("面板按约定参数调用文件搜索", async () => {
	renderPalette({ fileRoot: "/p" });

	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), { target: { value: "a" } });
	await waitFor(() => expect(searchCalls).toHaveLength(1));

	expect(searchCalls[0].query).toBe("a");
	expect(searchCalls[0].opts).toEqual({
		roots: ["/p"],
		maxResults: 100,
		showHidden: true,
		skipDirs: ["node_modules", ".git"],
	});
});

test("目录结果回车派发 open-file，detail 带 isDir: true，hint 末尾标注「目录」", async () => {
	renderPalette({ mode: "files", fileRoot: "/p", fileScopeName: "Wa-Pi" });

	fireEvent.change(screen.getByPlaceholderText("搜索项目文件"), { target: { value: "src" } });
	await waitFor(() => expect(searchCalls).toHaveLength(1));
	act(() => searchCalls[0].handlers.onProgress([{ name: "src", path: "/p/src", isDir: true }]));

	// 目录行的 hint 末尾标注类型，避免用户以为会打开文件
	await waitFor(() => expect(screen.getByText("（项目根目录） · 目录")).toBeTruthy());

	const details: any[] = [];
	const onOpenFile = (e: Event) => details.push((e as CustomEvent).detail);
	window.addEventListener("wa-pi:open-file", onOpenFile);
	try {
		fireEvent.keyDown(document, { key: "Enter" });
	} finally {
		window.removeEventListener("wa-pi:open-file", onOpenFile);
	}
	expect(details).toEqual([{ path: "/p/src", isDir: true }]);
});

test("文件结果回车派发的 detail 标记 isDir: false", async () => {
	renderPalette({ mode: "files", fileRoot: "/p" });

	fireEvent.change(screen.getByPlaceholderText("搜索项目文件"), { target: { value: "a" } });
	await waitFor(() => expect(searchCalls).toHaveLength(1));
	act(() => searchCalls[0].handlers.onProgress([{ name: "a.ts", path: "/p/a.ts", isDir: false }]));

	await waitFor(() => expect(screen.getByText("a.ts")).toBeTruthy());
	const details: any[] = [];
	const onOpenFile = (e: Event) => details.push((e as CustomEvent).detail);
	window.addEventListener("wa-pi:open-file", onOpenFile);
	try {
		fireEvent.keyDown(document, { key: "Enter" });
	} finally {
		window.removeEventListener("wa-pi:open-file", onOpenFile);
	}
	expect(details).toEqual([{ path: "/p/a.ts", isDir: false }]);
});

test("all 模式文件搜索进行中显示「搜索中…」而不是「没有匹配」", async () => {
	renderPalette({ fileRoot: "/p" });

	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), { target: { value: "zzzzz" } });
	await waitFor(() => expect(searchCalls).toHaveLength(1));

	expect(screen.getByText("搜索中…")).toBeTruthy();
	expect(screen.queryByText(/没有匹配/)).toBeNull();

	// 终局回调后落回常规空态
	act(() => searchCalls[0].handlers.onDone({ durationMs: 1, truncated: false }));

	await waitFor(() => expect(screen.getByText("没有匹配「zzzzz」的结果")).toBeTruthy());
	expect(screen.queryByText("搜索中…")).toBeNull();
});

test("files 模式未输入时给出一行引导文案", () => {
	renderPalette({ mode: "files", fileRoot: "/p", fileScopeName: "Wa-Pi" });

	expect(screen.getByText("输入文件名，搜索当前项目的文件")).toBeTruthy();
});

test("异步结果到达不改变当前高亮（高亮跟随条目 id，不跟随序号）", async () => {
	renderPalette({ fileRoot: "/p" });

	const input = screen.getByPlaceholderText(PLACEHOLDER_ALL);
	fireEvent.change(input, { target: { value: "mcp" } });

	// 会话行排在最前：先 ↓ 把高亮移到命令行（不是第 0 行），
	// 这样「按序号」的实现一旦在中间插入文件行就会把高亮让给文件行。
	await screen.findByRole("option", { name: /讨论 mcp 接入/ });
	await screen.findByRole("option", { name: /系统设置/ });
	fireEvent.keyDown(document, { key: "ArrowDown" });
	await waitFor(() =>
		expect(screen.getByRole("option", { name: /系统设置/ }).getAttribute("aria-selected")).toBe("true"),
	);

	// 文件结果到达并插到会话行与命令行之间
	await waitFor(() => expect(searchCalls).toHaveLength(1));
	act(() =>
		searchCalls[0].handlers.onProgress([{ name: "mcp.ts", path: "/p/mcp.ts", isDir: false }]),
	);
	await waitFor(() => expect(screen.getByText("mcp.ts")).toBeTruthy());

	expect(screen.getByRole("option", { name: /系统设置/ }).getAttribute("aria-selected")).toBe("true");
	expect(
		screen.getByRole("option", { name: /讨论 mcp 接入/ }).getAttribute("aria-selected"),
	).toBe("false");
});

test("files 模式且 fileRoot 为空 → 显示没有可搜索的项目目录", () => {
	renderPalette({ mode: "files" });

	expect(screen.getByText("没有可搜索的项目目录")).toBeTruthy();
});

test("清空查询后晚到的文件结果不显示", async () => {
	renderPalette({ fileRoot: "/p" });

	const input = screen.getByPlaceholderText(PLACEHOLDER_ALL);
	fireEvent.change(input, { target: { value: "a" } });
	await waitFor(() => expect(searchCalls).toHaveLength(1));
	const lateHandlers = searchCalls[0].handlers;

	fireEvent.change(input, { target: { value: "" } });
	act(() => lateHandlers.onProgress([{ name: "late.ts", path: "/p/late.ts", isDir: false }]));

	expect(screen.queryByText("late.ts")).toBeNull();
	expect(searchCalls[0].cancelled).toBe(true);
});

test("连续输入：旧查询的结果不残留、旧调用的晚到结果被丢弃", async () => {
	renderPalette({ fileRoot: "/p" });

	const input = screen.getByPlaceholderText(PLACEHOLDER_ALL);
	fireEvent.change(input, { target: { value: "a" } });
	await waitFor(() => expect(searchCalls).toHaveLength(1));
	const firstCall = searchCalls[0];
	act(() => firstCall.handlers.onProgress([{ name: "first.ts", path: "/p/first.ts", isDir: false }]));
	await waitFor(() => expect(screen.getByText("first.ts")).toBeTruthy());

	fireEvent.change(input, { target: { value: "ab" } });
	// 旧调用被取消，旧 query 的结果立即从列表消失
	expect(firstCall.cancelled).toBe(true);
	expect(screen.queryByText("first.ts")).toBeNull();

	await waitFor(() => expect(searchCalls).toHaveLength(2));
	expect(searchCalls[1].query).toBe("ab");

	act(() => firstCall.handlers.onProgress([{ name: "stale.ts", path: "/p/stale.ts", isDir: false }]));
	act(() => searchCalls[1].handlers.onProgress([{ name: "fresh.ts", path: "/p/fresh.ts", isDir: false }]));

	await waitFor(() => expect(screen.getByText("fresh.ts")).toBeTruthy());
	expect(screen.queryByText("stale.ts")).toBeNull();
});

test("有查询但无任何结果时显示「没有匹配「q」的结果」", async () => {
	renderPalette();

	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), { target: { value: "zzzzz" } });

	await waitFor(() => expect(screen.getByText("没有匹配「zzzzz」的结果")).toBeTruthy());
});

test("打开时 sessions 为空会触发一次 load()", () => {
	const originalLoad = useProjectsStore.getState().load;
	const loadSpy = mock(() => Promise.resolve());
	useProjectsStore.setState({ sessions: [], load: loadSpy as any });

	try {
		renderPalette();
		expect(loadSpy).toHaveBeenCalledTimes(1);
	} finally {
		useProjectsStore.setState({ load: originalLoad });
	}
});
