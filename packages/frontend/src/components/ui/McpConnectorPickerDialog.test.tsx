// McpConnectorPickerDialog 组件测试：
// ① 只列「已启用且已连接」的服务器 ② 行内容（名称/连接徽章/工具数/暴露档位）
// ③ 搜索过滤 ④ 多选 toggle + 确认回调带全选中项 ⑤ 组件内不发任何网络请求
// ⑥ 取消/关闭回调 ⑦ 无已连接服务器时的空态引导文案
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";

// api-client spies：组件树任何地方走 api 请求都会打到这里（用例⑤断言零调用）
const apiGet = mock(async () => {
	throw new Error("弹窗内不应发起网络请求");
});
const apiPost = mock(async () => {
	throw new Error("弹窗内不应发起网络请求");
});
mock.module("../../api-client", () => ({
	api: { get: apiGet, post: apiPost, put: mock(), del: mock() },
	MCP_RPC_TIMEOUT_MS: 30_000,
	formatApiError: (e: unknown) => String(e),
	formatKernelError: (e: unknown) => String(e),
}));

// store mock：3 台 —— connected+缺省启用（无 enabled 键，盘上「无键=启用」形态）/
// connected+enabled=false / failed（只有第 1 台合格）
const baseServers = () => [
	{
		name: "yunxiao",
		state: "connected",
		exposure: "codemode",
		tools: ["t1", "t2", "t3"],
	},
	{
		name: "dbx",
		enabled: false,
		state: "connected",
		exposure: "direct",
		tools: ["x1"],
	},
	{
		name: "broken",
		enabled: true,
		state: "failed",
		exposure: "direct",
	},
];

const mcpState = {
	servers: baseServers() as any[],
	toolCounts: { yunxiao: 203 } as Record<string, number>,
};
const useMcpStore = (selector: (s: typeof mcpState) => unknown) =>
	selector(mcpState);
(useMcpStore as any).getState = () => mcpState;
mock.module("../../store/mcp", () => ({ useMcpStore }));

const { McpConnectorPickerDialog } = await import("./McpConnectorPickerDialog");

// 原生 fetch spy：抓绕过 api-client 直接 fetch 的请求（beforeEach 换上，afterEach 还原）
const nativeFetch = mock(async () => new Response("{}"));
const originalFetch = globalThis.fetch;

beforeEach(() => {
	mcpState.servers = baseServers() as any[];
	mcpState.toolCounts = { yunxiao: 203 };
	apiGet.mockReset();
	apiPost.mockReset();
	globalThis.fetch = nativeFetch as unknown as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = originalFetch;
	cleanup();
});

/** 在 3 台之外追加一台合格服务器（搜索/多选用例需要 ≥2 台合格） */
const withAgentBrowser = () => [
	...baseServers(),
	{
		name: "agent-browser",
		enabled: true,
		state: "connected",
		exposure: "direct",
		tools: Array.from({ length: 33 }, (_, i) => `t${i}`),
	},
];

test("① 只列已启用且已连接的服务器（无 enabled 键视为启用）", () => {
	render(<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />);
	// 无 enabled 键（缺省启用）+ connected：必须列出（E2E 曾因此漏列 API 直建的服务器）
	expect(screen.getByTestId("mcp-picker-item-yunxiao")).toBeTruthy();
	// connected 但 enabled=false：不列
	expect(screen.queryByTestId("mcp-picker-item-dbx")).toBeNull();
	// enabled 但 state=failed：不列
	expect(screen.queryByTestId("mcp-picker-item-broken")).toBeNull();
});

test("② 行内容：名称 / 已连接徽章 / 工具数 / 暴露档位", () => {
	const { unmount } = render(
		<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />,
	);
	const row = screen.getByTestId("mcp-picker-item-yunxiao");
	expect(row.textContent).toContain("yunxiao");
	expect(row.textContent).toContain("已连接");
	// toolCounts 缓存优先于 tools?.length（203 而不是 3）
	expect(row.textContent).toContain("203");
	// codemode → 复用现成档位文案「脚本调用」
	expect(row.textContent).toContain("脚本调用");
	unmount();

	// toolCounts 缺失时回退 tools?.length
	mcpState.toolCounts = {};
	render(<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />);
	expect(screen.getByTestId("mcp-picker-item-yunxiao").textContent).toContain(
		"3",
	);
});

test("③ 搜索过滤（输入即时本地过滤）", () => {
	mcpState.servers = withAgentBrowser() as any[];
	render(<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />);
	expect(screen.getByTestId("mcp-picker-item-yunxiao")).toBeTruthy();
	expect(screen.getByTestId("mcp-picker-item-agent-browser")).toBeTruthy();

	fireEvent.change(screen.getByTestId("mcp-picker-search"), {
		target: { value: "agent" },
	});
	expect(screen.getByTestId("mcp-picker-item-agent-browser")).toBeTruthy();
	expect(screen.queryByTestId("mcp-picker-item-yunxiao")).toBeNull();
});

test("④ 多选 toggle + 确认回调带全选中项（按列表顺序）", async () => {
	mcpState.servers = withAgentBrowser() as any[];
	const picks: any[] = [];
	render(
		<McpConnectorPickerDialog
			onPick={(s) => picks.push(...s)}
			onCancel={() => {}}
		/>,
	);
	const ok = screen.getByTestId("mcp-picker-ok") as HTMLButtonElement;
	// 未选中时确认禁用
	expect(ok.disabled).toBe(true);
	// 乱序点选：先 agent-browser 再 yunxiao，确认仍按列表顺序返回
	fireEvent.click(screen.getByTestId("mcp-picker-item-agent-browser"));
	fireEvent.click(screen.getByTestId("mcp-picker-item-yunxiao"));
	await act(async () => {});
	expect(ok.disabled).toBe(false);
	fireEvent.click(ok);
	expect(picks).toEqual([{ name: "yunxiao" }, { name: "agent-browser" }]);
});

test("⑤ 组件内不发任何网络请求（api-client 与原生 fetch 均零调用）", () => {
	render(<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />);
	// 打开后做一轮搜索 + 选中操作，期间不允许任何请求
	fireEvent.change(screen.getByTestId("mcp-picker-search"), {
		target: { value: "yun" },
	});
	fireEvent.click(screen.getByTestId("mcp-picker-item-yunxiao"));
	expect(apiGet.mock.calls.length).toBe(0);
	expect(apiPost.mock.calls.length).toBe(0);
	expect(nativeFetch.mock.calls.length).toBe(0);
});

test("⑥ 取消按钮与关闭按钮触发 onCancel", () => {
	let cancelled = 0;
	render(
		<McpConnectorPickerDialog onPick={() => {}} onCancel={() => cancelled++} />,
	);
	fireEvent.click(screen.getByTestId("mcp-picker-cancel"));
	fireEvent.click(screen.getByTestId("mcp-picker-close"));
	expect(cancelled).toBe(2);
});

test("⑦ 无已连接服务器时显示空态引导文案", () => {
	mcpState.servers = [];
	render(<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />);
	expect(screen.getByTestId("mcp-picker-empty").textContent).toContain(
		"暂无已连接的连接器",
	);
});
