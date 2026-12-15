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

interface ContentCall {
	query: string;
	resolve: (v: any) => void;
	reject: (e: any) => void;
}
const contentCalls: ContentCall[] = [];

mock.module("../src/session-search-client", () => ({
	searchSessionContent: (q: string) =>
		new Promise((resolve, reject) => {
			contentCalls.push({ query: q, resolve, reject });
		}),
}));

/** 复制到剪贴板的调用记录（复制按钮不得直接碰真实剪贴板） */
const copiedTexts: string[] = [];
/** 置 true 模拟剪贴板写入被拒（浏览器拒授权等） */
let copyShouldFail = false;

mock.module("../src/util/clipboard", () => ({
	copyToClipboard: async (text: string) => {
		if (copyShouldFail) throw new Error("clipboard denied");
		copiedTexts.push(text);
	},
}));

import { CommandPalette } from "../src/components/CommandPalette";
import { useProjectsStore } from "../src/store/projects";
import { useSessionStore } from "../src/store/session";
import { useSettingsStore } from "../src/store/settings";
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
	contentCalls.length = 0;
	copiedTexts.length = 0;
	copyShouldFail = false;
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

	// 组标题用 testid 定位：tab 栏里也有同名的「会话」「文件」
	expect(screen.queryByTestId("palette-group-sessions")).toBeNull();
	expect(screen.queryByTestId("palette-group-files")).toBeNull();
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
	// 搜 "mcp" 时命令组第一条是「连接器」（keywords 命中且置顶，用户裁决 2026-12-14），
	// 「系统设置」靠 hint「…MCP 连接器」命中、排在其后；^ 锚定避免 hint 含
	// 「连接器」的「系统设置」行被一起匹配（found multiple elements）。
	await screen.findByRole("option", { name: /讨论 mcp 接入/ });
	await screen.findByRole("option", { name: /^连接器/ });
	fireEvent.keyDown(document, { key: "ArrowDown" });
	await waitFor(() =>
		expect(screen.getByRole("option", { name: /^连接器/ }).getAttribute("aria-selected")).toBe("true"),
	);

	// 文件结果到达并插到会话行与命令行之间
	await waitFor(() => expect(searchCalls).toHaveLength(1));
	act(() =>
		searchCalls[0].handlers.onProgress([{ name: "mcp.ts", path: "/p/mcp.ts", isDir: false }]),
	);
	await waitFor(() => expect(screen.getByText("mcp.ts")).toBeTruthy());

	expect(screen.getByRole("option", { name: /^连接器/ }).getAttribute("aria-selected")).toBe("true");
	expect(
		screen.getByRole("option", { name: /讨论 mcp 接入/ }).getAttribute("aria-selected"),
	).toBe("false");
});

test("当前会话运行中：连接器/发送给 IM 联系人禁用（与 / 菜单同规则），回车不执行、面板不关", () => {
	// 面板按当前会话的 statusBySession 判运行态（同 SessionView 的 isRunning 口径）
	useProjectsStore.setState({ currentSessionId: "s1" } as any);
	useSessionStore.setState({ statusBySession: { s1: "thinking" } });
	renderPalette();

	const mcp = screen.getByRole("option", { name: /^连接器/ }) as HTMLButtonElement;
	expect(mcp.disabled).toBe(true);
	const sendIm = screen.getByRole("option", { name: /^发送给 IM 联系人/ }) as HTMLButtonElement;
	expect(sendIm.disabled).toBe(true);
	// 系统设置不受运行态影响（/ 菜单同规则）
	expect((screen.getByRole("option", { name: /^系统设置/ }) as HTMLButtonElement).disabled).toBe(false);

	// 空查询时 flat[0] 即命令组第一条（连接器，disabled）→ 回车被拦截，面板不关
	fireEvent.keyDown(document, { key: "Enter" });
	expect(screen.getByRole("option", { name: /^连接器/ })).toBeTruthy();
});

test("运行中默认高亮落在第一个非 disabled 项，回车执行生效", () => {
	useProjectsStore.setState({ currentSessionId: "s1" } as any);
	useSessionStore.setState({ statusBySession: { s1: "thinking" } });
	renderPalette();

	// 空查询 flat = [连接器(dis), 发送IM(dis), 系统设置, 智能体]：兜底不再落 flat[0]
	// （被禁用的连接器），而是跳到第一个非 disabled 项「系统设置」；aria 与视觉一致
	expect(
		screen.getByRole("option", { name: /^系统设置/ }).getAttribute("aria-selected"),
	).toBe("true");
	expect(
		screen.getByRole("option", { name: /^连接器/ }).getAttribute("aria-selected"),
	).toBe("false");

	// 直接回车：执行的是高亮的「系统设置」（打开设置面板），不再无反应
	fireEvent.keyDown(document, { key: "Enter" });
	expect(useSettingsStore.getState().showSettings).toBe(true);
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

// ===== 会话正文命中（任务 6）=====

test("正文命中：标题行之后出现带片段的会话行，关键字高亮", async () => {
	renderPalette();

	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), {
		target: { value: "打包" },
	});
	await waitFor(() => expect(contentCalls).toHaveLength(1), { timeout: 3000 });

	act(() =>
		contentCalls[0].resolve({
			ready: true,
			results: [
				{ sessionId: "s2", entryId: "b1", snippet: "…帮我打包发版…", ts: 1 },
			],
		}),
	);

	await waitFor(() => expect(screen.getByText("正文")).toBeTruthy());
	const mark = document.querySelector("mark");
	expect(mark?.textContent).toBe("打包");
	// 片段文本（mark 前后）来自正文
	expect(mark?.parentElement?.textContent).toContain("帮我打包发版");
});

test("标题与正文都命中的会话只显示一行，且带片段", async () => {
	renderPalette();

	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), {
		target: { value: "mcp" },
	});
	await waitFor(() => expect(contentCalls).toHaveLength(1), { timeout: 3000 });

	act(() =>
		contentCalls[0].resolve({
			ready: true,
			results: [
				{ sessionId: "s1", entryId: "e9", snippet: "…讨论 mcp 接入…", ts: 1 },
			],
		}),
	);

	await waitFor(() => expect(screen.getByText("正文")).toBeTruthy());
	expect(screen.getAllByText("讨论 mcp 接入")).toHaveLength(1);
});

test("索引未就绪时会话组标题显示「整理中…」", async () => {
	renderPalette();

	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), {
		target: { value: "打包" },
	});
	await waitFor(() => expect(contentCalls).toHaveLength(1), { timeout: 3000 });

	act(() => contentCalls[0].resolve({ ready: false, results: [] }));

	await waitFor(() => expect(screen.getByText("整理中…")).toBeTruthy());
});

test("正文结果到达不改变当前高亮", async () => {
	renderPalette();

	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), {
		target: { value: "mcp" },
	});
	const titleRow = await screen.findByRole("option", { name: /讨论 mcp 接入/ });
	await waitFor(() =>
		expect(titleRow.getAttribute("aria-selected")).toBe("true"),
	);

	await waitFor(() => expect(contentCalls).toHaveLength(1), { timeout: 3000 });
	act(() =>
		contentCalls[0].resolve({
			ready: true,
			results: [
				{ sessionId: "s1", entryId: "e9", snippet: "…mcp…", ts: 1 },
				{ sessionId: "s2", entryId: "b1", snippet: "…mcp…", ts: 2 },
			],
		}),
	);

	await waitFor(() =>
		expect(screen.getAllByRole("option").length).toBeGreaterThan(1),
	);
	expect(
		screen.getByRole("option", { name: /讨论 mcp 接入/ }).getAttribute("aria-selected"),
	).toBe("true");
});

test("清空查询后晚到的正文结果不显示", async () => {
	renderPalette();

	const input = screen.getByPlaceholderText(PLACEHOLDER_ALL);
	fireEvent.change(input, { target: { value: "打包" } });
	await waitFor(() => expect(contentCalls).toHaveLength(1), { timeout: 3000 });

	fireEvent.change(input, { target: { value: "" } });
	act(() =>
		contentCalls[0].resolve({
			ready: true,
			results: [
				{ sessionId: "s2", entryId: "b1", snippet: "…打包…", ts: 1 },
			],
		}),
	);

	expect(screen.queryByText("正文")).toBeNull();
	expect(document.querySelector("mark")).toBeNull();
});

test("回车正文命中行派发 wa-pi:open-session 并带 entryId", async () => {
	renderPalette();

	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), {
		target: { value: "打包" },
	});
	await waitFor(() => expect(contentCalls).toHaveLength(1), { timeout: 3000 });

	act(() =>
		contentCalls[0].resolve({
			ready: true,
			results: [
				{ sessionId: "s2", entryId: "b1", snippet: "…帮我打包发版…", ts: 1 },
			],
		}),
	);
	await waitFor(() => expect(screen.getByText("正文")).toBeTruthy());
	// 等高亮落到正文命中行（默认第一条），再按回车
	const contentRow = screen.getByRole("option", { name: /别的会话/ });
	await waitFor(() => expect(contentRow.getAttribute("aria-selected")).toBe("true"));

	const details: any[] = [];
	const onOpen = (e: Event) => details.push((e as CustomEvent).detail);
	window.addEventListener("wa-pi:open-session", onOpen);
	try {
		fireEvent.keyDown(document, { key: "Enter" });
	} finally {
		window.removeEventListener("wa-pi:open-session", onOpen);
	}
	expect(details).toEqual([{ sessionId: "s2", entryId: "b1" }]);
});

// ---- 分类型 tab 筛选 ----

test("面板默认「全部」并渲染五条 tab", () => {
	renderPalette({ fileRoot: "/p" });

	const tabs = screen.getAllByRole("tab");
	// tab 顺序与列表分组顺序一致：会话→文件→命令→技能
	expect(tabs.map(t => t.textContent)).toEqual(["全部", "会话", "文件", "命令", "技能"]);
	expect(tabs[0].getAttribute("aria-selected")).toBe("true");
});

test("切到文件 tab 只显示文件组", async () => {
	renderPalette({ fileRoot: "/p" });
	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), { target: { value: "a" } });
	await waitFor(() => expect(searchCalls).toHaveLength(1));
	act(() =>
		searchCalls[0].handlers.onProgress([{ name: "a.ts", path: "/p/a.ts", isDir: false }]),
	);
	await screen.findByTestId("palette-group-files");

	fireEvent.click(screen.getByTestId("palette-tab-files"));

	expect(screen.getByTestId("palette-group-files")).toBeTruthy();
	expect(screen.queryByTestId("palette-group-commands")).toBeNull();
	expect(screen.queryByTestId("palette-group-skills")).toBeNull();
	expect(screen.queryByTestId("palette-group-sessions")).toBeNull();
});

test("切到命令 tab 后键盘只在命令组内移动", () => {
	renderPalette();

	fireEvent.click(screen.getByTestId("palette-tab-commands"));

	expect(screen.getByRole("option", { name: /^连接器/ }).getAttribute("aria-selected")).toBe(
		"true",
	);
	fireEvent.keyDown(document, { key: "ArrowDown" });
	expect(
		screen.getByRole("option", { name: /^发送给 IM 联系人/ }).getAttribute("aria-selected"),
	).toBe("true");
	expect(screen.queryByTestId("palette-group-skills")).toBeNull();
});

test("切到无结果的技能 tab 显示空态而不是空白", () => {
	renderPalette();

	fireEvent.click(screen.getByTestId("palette-tab-skills"));

	expect(screen.getByText("没有匹配的结果")).toBeTruthy();
});

test("面板重新打开时 tab 回到「全部」", () => {
	const { rerender } = renderPalette({ fileRoot: "/p" });
	fireEvent.click(screen.getByTestId("palette-tab-files"));
	expect(screen.getByTestId("palette-tab-files").getAttribute("aria-selected")).toBe("true");

	rerender(<CommandPalette open={false} onClose={() => {}} fileRoot="/p" />);
	rerender(<CommandPalette open={true} onClose={() => {}} fileRoot="/p" />);

	expect(screen.getByTestId("palette-tab-all").getAttribute("aria-selected")).toBe("true");
});

test("files 模式不渲染 tab 栏", () => {
	renderPalette({ mode: "files", fileRoot: "/p", fileScopeName: "Wa-Pi" });

	expect(screen.queryAllByRole("tab")).toHaveLength(0);
});

test("切到文件 tab 不改变 8 条上限与「还有 N 个」提示", async () => {
	renderPalette({ fileRoot: "/p" });
	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), { target: { value: "a" } });
	await waitFor(() => expect(searchCalls).toHaveLength(1));
	act(() => {
		searchCalls[0].handlers.onProgress(tenMatches());
		searchCalls[0].handlers.onDone({ durationMs: 1, truncated: false });
	});

	fireEvent.click(screen.getByTestId("palette-tab-files"));

	expect(screen.getAllByRole("option")).toHaveLength(8);
	expect(screen.getByText(/还有 2 个/)).toBeTruthy();
});

// ---- 文件结果复制路径 ----

/** 输入 "a" 并让文件搜索返回一个命中，返回该文件行之后的 DOM */
async function searchOneFile() {
	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), { target: { value: "a" } });
	await waitFor(() => expect(searchCalls).toHaveLength(1));
	act(() =>
		searchCalls[0].handlers.onProgress([{ name: "a.ts", path: "/p/a.ts", isDir: false }]),
	);
	await screen.findByTestId("palette-copy-path");
}

test("文件行复制按钮：复制绝对路径并短暂显示「已复制」", async () => {
	renderPalette({ fileRoot: "/p" });
	await searchOneFile();

	const copyBtn = screen.getByTestId("palette-copy-path");
	expect(copyBtn.getAttribute("aria-label")).toBe("复制路径");
	// 纯 icon：未复制是剪贴板图标
	expect(copyBtn.querySelector('[data-icon="clipboard"]')).toBeTruthy();

	await act(async () => {
		fireEvent.click(copyBtn);
	});

	expect(copiedTexts).toEqual(["/p/a.ts"]);
	// 复制后图标换对钩
	await waitFor(() =>
		expect(screen.getByTestId("palette-copy-path").querySelector('[data-icon="check"]')).toBeTruthy(),
	);
	// 1.5s 后复原为剪贴板图标
	await waitFor(
		() =>
			expect(
				screen.getByTestId("palette-copy-path").querySelector('[data-icon="clipboard"]'),
			).toBeTruthy(),
		{ timeout: 2500 },
	);
});

test("点复制按钮不打开文件、不关闭面板", async () => {
	const opened: string[] = [];
	const onOpenFile = (e: Event) => opened.push((e as CustomEvent).detail.path);
	window.addEventListener("wa-pi:open-file", onOpenFile);

	renderPalette({ fileRoot: "/p" });
	await searchOneFile();

	act(() => {
		fireEvent.click(screen.getByTestId("palette-copy-path"));
	});

	expect(opened).toEqual([]);
	expect(screen.getByPlaceholderText(PLACEHOLDER_ALL)).toBeTruthy();
	window.removeEventListener("wa-pi:open-file", onOpenFile);
});

test("多条文件结果只有被点的那行显示「已复制」", async () => {
	renderPalette({ fileRoot: "/p" });
	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), { target: { value: "a" } });
	await waitFor(() => expect(searchCalls).toHaveLength(1));
	act(() =>
		searchCalls[0].handlers.onProgress([
			{ name: "a1.ts", path: "/p/a1.ts", isDir: false },
			{ name: "a2.ts", path: "/p/a2.ts", isDir: false },
		]),
	);

	const buttons = await screen.findAllByTestId("palette-copy-path");
	await act(async () => {
		fireEvent.click(buttons[1]);
	});

	await waitFor(() =>
		expect(
			screen.getAllByTestId("palette-copy-path")[1].querySelector('[data-icon="check"]'),
		).toBeTruthy(),
	);
	expect(
		screen.getAllByTestId("palette-copy-path")[0].querySelector('[data-icon="clipboard"]'),
	).toBeTruthy();
});

// ---- 审查补强：键盘路径、可见项回车、失败路径、目录条目 ----

test("焦点在复制按钮上按 Enter 不打开文件（全局回车被局部拦截）", async () => {
	const opened: string[] = [];
	const onOpenFile = (e: Event) => opened.push((e as CustomEvent).detail.path);
	window.addEventListener("wa-pi:open-file", onOpenFile);

	renderPalette({ fileRoot: "/p" });
	await searchOneFile();

	// 对照组：切到「文件」tab 后 flat 只剩文件行，全局回车必然执行它
	// （证明后面的「不打开」断言不是恒真）
	fireEvent.click(screen.getByTestId("palette-tab-files"));
	fireEvent.keyDown(document, { key: "Enter" });
	expect(opened).toEqual(["/p/a.ts"]);
	opened.length = 0;

	// 焦点在复制按钮上时按 Enter：必须被局部拦截，不得打开文件
	const copyBtn = screen.getByTestId("palette-copy-path");
	copyBtn.focus();
	fireEvent.keyDown(copyBtn, { key: "Enter" });

	expect(opened).toEqual([]);
	expect(screen.getByPlaceholderText(PLACEHOLDER_ALL)).toBeTruthy();
	window.removeEventListener("wa-pi:open-file", onOpenFile);
});

test("切到命令 tab 后回车执行的是当前高亮命令", () => {
	renderPalette();
	fireEvent.click(screen.getByTestId("palette-tab-commands"));

	// 命令顺序：连接器、发送给 IM、系统设置、智能体管理
	fireEvent.keyDown(document, { key: "ArrowDown" });
	fireEvent.keyDown(document, { key: "ArrowDown" });
	fireEvent.keyDown(document, { key: "ArrowDown" });
	expect(
		screen.getByRole("option", { name: /^智能体管理/ }).getAttribute("aria-selected"),
	).toBe("true");

	const opened: unknown[] = [];
	const onOpenGallery = (e: Event) => opened.push(e);
	window.addEventListener("wa-pi:open-gallery", onOpenGallery);
	try {
		fireEvent.keyDown(document, { key: "Enter" });
	} finally {
		window.removeEventListener("wa-pi:open-gallery", onOpenGallery);
	}
	expect(opened).toHaveLength(1);
});

test("复制失败时不显示「已复制」且外观不变", async () => {
	copyShouldFail = true;
	renderPalette({ fileRoot: "/p" });
	await searchOneFile();

	const warn = console.warn;
	console.warn = () => {};
	try {
		await act(async () => {
			fireEvent.click(screen.getByTestId("palette-copy-path"));
		});
	} finally {
		console.warn = warn;
	}

	// 失败时外观不变：仍是剪贴板图标，不出现对钩
	expect(screen.getByTestId("palette-copy-path").querySelector('[data-icon="clipboard"]')).toBeTruthy();
	expect(screen.getByTestId("palette-copy-path").querySelector('[data-icon="check"]')).toBeNull();
	expect(copiedTexts).toEqual([]);
});

test("目录条目也能复制路径", async () => {
	renderPalette({ fileRoot: "/p" });
	fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER_ALL), { target: { value: "d" } });
	await waitFor(() => expect(searchCalls).toHaveLength(1));
	act(() =>
		searchCalls[0].handlers.onProgress([{ name: "docs", path: "/p/docs", isDir: true }]),
	);

	const copyBtn = await screen.findByTestId("palette-copy-path");
	await act(async () => {
		fireEvent.click(copyBtn);
	});

	expect(copiedTexts).toEqual(["/p/docs"]);
});

test("tab 栏 ←→ 在 tab 间切换", () => {
	renderPalette({ fileRoot: "/p" });
	const tablist = screen.getByRole("tablist");

	fireEvent.keyDown(tablist, { key: "ArrowRight" });
	expect(screen.getByTestId("palette-tab-sessions").getAttribute("aria-selected")).toBe("true");

	fireEvent.keyDown(tablist, { key: "ArrowLeft" });
	expect(screen.getByTestId("palette-tab-all").getAttribute("aria-selected")).toBe("true");
});
