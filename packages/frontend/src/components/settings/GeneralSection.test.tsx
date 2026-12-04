// GeneralSection 设置面板测试：
// 1. 图片导出选项 tab（仅导出 agent 回复 / 对话双方）渲染与选中态，默认=仅 agent 回复
// 2. 通用设置项顺序（自动重试 → 提示音 → 回收站 → 对话导出 → 语言 → 开机自启）
// 3. 图片导出选项草稿态：点保存后才写入 store
// 4. 分组标题「对话导出」+ 分组间横线分隔
import { test, expect, beforeEach, afterEach, mock } from "bun:test";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { GeneralSection } from "./GeneralSection";
import { useUiPrefsStore } from "../../store/ui-prefs";
import { _setFsTransport } from "../../fs-client";

const getMock = mock();
const putMock = mock();
mock.module("../../api-client", () => ({
	api: {
		get: getMock,
		post: () => Promise.resolve({}),
		put: putMock,
		del: () => Promise.resolve({}),
	},
}));

beforeEach(() => {
	getMock.mockReset();
	putMock.mockReset();
	getMock.mockImplementation(async () => ({ retry: {}, trash: {} }));
	putMock.mockImplementation(async () => ({}));
	useUiPrefsStore.setState({
		exportTurns: 1,
		exportIncludeUser: false,
	});
});

afterEach(() => {
	_setFsTransport(null);
});

test("渲染图片导出选项 tab：默认选中「仅导出 agent 回复」（exportIncludeUser=false）", async () => {
	render(<GeneralSection />);
	const agentOnly = await screen.findByTestId("export-include-user-agent-only");
	const both = screen.getByTestId("export-include-user-both");
	expect(agentOnly).toBeTruthy();
	expect(both).toBeTruthy();
	expect(agentOnly.getAttribute("data-active")).toBe("true");
	expect(both.getAttribute("data-active")).toBe("false");
});

test("点击「对话双方」切换选中态，保存后写入 store", async () => {
	render(<GeneralSection />);
	const agentOnly = await screen.findByTestId("export-include-user-agent-only");
	const both = screen.getByTestId("export-include-user-both");
	expect(both.getAttribute("data-active")).toBe("false");

	fireEvent.click(both);
	expect(both.getAttribute("data-active")).toBe("true");
	expect(agentOnly.getAttribute("data-active")).toBe("false");
	// 草稿态：未保存时 store 不变
	expect(useUiPrefsStore.getState().exportIncludeUser).toBe(false);

	fireEvent.click(screen.getByTestId("retry-save-btn"));
	await new Promise((r) => setTimeout(r, 10));
	expect(useUiPrefsStore.getState().exportIncludeUser).toBe(true);
});

test("分组标题「对话导出」存在，且导出轮数/图片导出选项都在其分组内", async () => {
	render(<GeneralSection />);
	const sectionTitle = await screen.findByText("对话导出");
	expect(sectionTitle).toBeTruthy();
	const slider = screen.getByTestId("export-turns-slider");
	const agentOnly = screen.getByTestId("export-include-user-agent-only");
	// 标题在前，两个子项在后
	expect(
		sectionTitle.compareDocumentPosition(slider) &
			Node.DOCUMENT_POSITION_FOLLOWING,
	).toBeTruthy();
	expect(
		sectionTitle.compareDocumentPosition(agentOnly) &
			Node.DOCUMENT_POSITION_FOLLOWING,
	).toBeTruthy();
});

test("分组间横线分隔：自动重试/提示音/回收站/对话导出 各组间均有 border-t 分隔容器", async () => {
	// mock 开机自启 IPC，确保 autoLaunch 行渲染
	(window as any).waPiApp = { setLoginItem: () => {} };
	render(<GeneralSection />);
	await screen.findByTestId("retry-max-input");

	// 四组之间应有分隔线：每组相邻 testid 之间至少存在一个带 border-t 的分隔容器
	// （testid 元素嵌套层级不同，不能用 nextElementSibling 遍历，改用 compareDocumentPosition
	//   判定分隔容器在 groups[i] 之后、groups[i+1] 之前）
	const groups = [
		screen.getByTestId("retry-max-input"),
		screen.getByTestId("sound-task-done-toggle"),
		screen.getByTestId("trash-auto-archive-toggle"),
		screen.getByTestId("export-turns-slider"),
		screen.getByTestId("auto-launch-toggle"),
	];
	const separators = Array.from(document.querySelectorAll(".border-t"));
	expect(separators.length).toBeGreaterThanOrEqual(4);
	const inRange = (el: Element, a: Element, b: Element) =>
		a.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING &&
		el.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING;
	for (let i = 0; i < groups.length - 1; i++) {
		const found = separators.some((sep) =>
			inRange(sep, groups[i], groups[i + 1]),
		);
		expect(found).toBe(true);
	}
});

test("设置项顺序：Codemode → 自动重试 → 提示音 → 回收站 → 导出轮数 → 图片导出 → 开机自启", async () => {
	// mock 开机自启 IPC，确保 autoLaunch 行渲染
	(window as any).waPiApp = { setLoginItem: () => {} };
	render(<GeneralSection />);
	await screen.findByTestId("retry-max-input");

	const order = [
		screen.getByTestId("codemode-level-compat"),
		screen.getByTestId("retry-max-input"),
		screen.getByTestId("sound-task-done-toggle"),
		screen.getByTestId("trash-auto-archive-toggle"),
		screen.getByTestId("export-turns-slider"),
		screen.getByTestId("export-include-user-agent-only"),
		screen.getByTestId("auto-launch-toggle"),
	];
	for (let i = 0; i < order.length - 1; i++) {
		const a = order[i];
		const b = order[i + 1];
		expect(
			a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	}
});

test("系统代理开关渲染，默认关闭", async () => {
	render(<GeneralSection />);
	await screen.findByTestId("retry-max-input");
	const toggle = screen.getByTestId("use-system-proxy-toggle");
	expect(toggle.getAttribute("data-on")).toBe("false");
});

test("开启系统代理并保存 → PUT /api/settings/proxy（httpProxy 由 kernel 兜底）", async () => {
	render(<GeneralSection />);
	await screen.findByTestId("retry-max-input");
	fireEvent.click(screen.getByTestId("use-system-proxy-toggle"));
	fireEvent.click(screen.getByTestId("retry-save-btn"));
	await new Promise((r) => setTimeout(r, 10));
	expect(putMock).toHaveBeenCalledWith("/api/settings/proxy", {
		proxy: { useSystemProxy: true, httpProxy: "" },
	});
});

test("定时任务完成提示音开关：默认关闭，点击切换写 store", async () => {
	render(<GeneralSection />);
	// 面板初始为「加载中」态，等提示音分组渲染完成再断言
	await screen.findByTestId("sound-task-done-toggle");
	const toggle = screen.getByTestId("sound-sched-task-done-toggle");
	// 需求：定时任务完成提示音默认关
	expect(toggle.getAttribute("data-on")).toBe("false");
	fireEvent.click(toggle);
	expect(useUiPrefsStore.getState().soundSchedTaskDone).toBe(true);
});


test("Codemode 三档区块渲染在设置页最前（自动重试之前），默认选中「兼容」", async () => {
	render(<GeneralSection />);
	const compat = await screen.findByTestId("codemode-level-compat");
	expect(compat.getAttribute("data-active")).toBe("true");
	expect(
		screen.getByTestId("codemode-level-off").getAttribute("data-active"),
	).toBe("false");
	expect(
		screen.getByTestId("codemode-level-off").getAttribute("data-active"),
	).toBe("false");
	const retry = screen.getByTestId("retry-max-input");
	expect(
		compat.compareDocumentPosition(retry) & Node.DOCUMENT_POSITION_FOLLOWING,
	).toBeTruthy();
});

test("Codemode 草稿态：点「关闭」只改草稿，点保存后 PUT { level: 'off' }", async () => {
	render(<GeneralSection />);
	const off = await screen.findByTestId("codemode-level-off");
	fireEvent.click(off);
	expect(off.getAttribute("data-active")).toBe("true");
	// 草稿态：未保存时未发 PUT
	expect(
		putMock.mock.calls.filter(([url]) => url === "/api/settings/codemode"),
	).toHaveLength(0);
	fireEvent.click(screen.getByTestId("retry-save-btn"));
	await new Promise((r) => setTimeout(r, 10));
	const calls = putMock.mock.calls.filter(
		([url]) => url === "/api/settings/codemode",
	);
	expect(calls).toHaveLength(1);
	expect(calls[0][1]).toEqual({ level: "off" });
});

// ---------- 新会话目录（只影响新建会话；空串 = 默认目录） ----------

test("新会话目录输入框：GET /api/settings/session-dir 返回 /tmp/sess 时初值为其值", async () => {
	getMock.mockImplementation(async (path: string) =>
		path === "/api/settings/session-dir"
			? { sessionDir: "/tmp/sess" }
			: { retry: {}, trash: {} },
	);
	render(<GeneralSection />);
	const input = (await screen.findByTestId(
		"session-dir-input",
	)) as HTMLInputElement;
	expect(input.value).toBe("/tmp/sess");
	// 只读：路径只能靠选择器给，不允许手改
	expect(input.readOnly).toBe(true);
});

test("点内嵌「×」清空后保存 → PUT /api/settings/session-dir 收到空串（恢复默认目录）", async () => {
	getMock.mockImplementation(async (path: string) =>
		path === "/api/settings/session-dir"
			? { sessionDir: "/tmp/sess" }
			: { retry: {}, trash: {} },
	);
	const g = window as unknown as { waPiApp?: { showOpenDirectoryDialog?: unknown } };
	if (g.waPiApp) delete g.waPiApp.showOpenDirectoryDialog;

	render(<GeneralSection />);
	const input = (await screen.findByTestId(
		"session-dir-input",
	)) as HTMLInputElement;
	expect(input.value).toBe("/tmp/sess");
	fireEvent.click(screen.getByTestId("session-dir-clear"));
	await waitFor(() => expect(input.value).toBe(""));
	// 清空不冒泡开选择器
	expect(screen.queryByTestId("dir-picker")).toBeNull();
	fireEvent.click(screen.getByTestId("retry-save-btn"));
	await new Promise((r) => setTimeout(r, 10));
	expect(putMock).toHaveBeenCalledWith("/api/settings/session-dir", {
		sessionDir: "",
	});
});

// ---------- 新会话目录「浏览」按钮（Electron 原生对话框优先 / 浏览器回退目录树） ----------

/** 伪 fs transport：目录树选择器挂载时拉根目录/home；直接失败也能关掉，这里给最小可用回包 */
function mockFsTransport() {
	_setFsTransport({
		get: async (path: string) => {
			if (path === "/api/fs/home") return { home: "/Users/co" };
			if (path === "/api/fs/roots") return { roots: ["/"] };
			return {};
		},
		post: async (path: string) => {
			if (path === "/api/fs/list-dir")
				return { entries: [{ name: "tmp", isDir: true }] };
			return {};
		},
		del: async () => ({}),
	});
}

test("无 Electron 原生目录对话框时点「浏览」→ 打开目录树选择器，取消后关闭", async () => {
	mockFsTransport();
	// 确保当前环境无 Electron 目录对话框 IPC
	const g = window as unknown as {
		waPiApp?: { showOpenDirectoryDialog?: unknown };
	};
	if (g.waPiApp) delete g.waPiApp.showOpenDirectoryDialog;

	render(<GeneralSection />);
	const browse = await screen.findByTestId("session-dir-browse");
	expect(screen.queryByTestId("dir-picker")).toBeNull();

	fireEvent.click(browse);
	const picker = await screen.findByTestId("dir-picker");
	expect(picker).toBeTruthy();

	fireEvent.click(screen.getByTestId("dir-cancel"));
	await waitFor(() => expect(screen.queryByTestId("dir-picker")).toBeNull());
});

test("点只读输入框本身也能打开目录树选择器（不用非点「浏览」）", async () => {
	mockFsTransport();
	const g = window as unknown as {
		waPiApp?: { showOpenDirectoryDialog?: unknown };
	};
	if (g.waPiApp) delete g.waPiApp.showOpenDirectoryDialog;

	render(<GeneralSection />);
	const input = await screen.findByTestId("session-dir-input");
	fireEvent.click(input);
	expect(await screen.findByTestId("dir-picker")).toBeTruthy();
	fireEvent.click(screen.getByTestId("dir-cancel"));
	await waitFor(() => expect(screen.queryByTestId("dir-picker")).toBeNull());
});

test("有 Electron 原生目录对话框时点「浏览」→ 调一次 IPC 并回填输入框", async () => {
	const show = mock(async () => "/tmp/picked");
	(window as unknown as { waPiApp?: { showOpenDirectoryDialog?: unknown } }).waPiApp =
		{ showOpenDirectoryDialog: show };

	render(<GeneralSection />);
	const browse = await screen.findByTestId("session-dir-browse");
	fireEvent.click(browse);

	await waitFor(() => {
		const input = screen.getByTestId("session-dir-input") as HTMLInputElement;
		expect(input.value).toBe("/tmp/picked");
	});
	expect(show).toHaveBeenCalledTimes(1);
	// 原生对话框已回填，不再弹目录树
	expect(screen.queryByTestId("dir-picker")).toBeNull();
});
