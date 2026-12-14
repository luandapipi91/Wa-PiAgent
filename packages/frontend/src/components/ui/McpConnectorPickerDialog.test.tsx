// McpConnectorPickerDialog 组件测试：
// ① 列出全部已启用服务器（connected 可选；未探测/失败灰显禁选；enabled=false 不列）
// ② 行内容（名称/状态徽章/工具数/暴露档位） ③ 搜索过滤 ④ 多选确认只含可选项
// ⑤ 打开时 store 为空则触发一次 load（新会话场景），且除 store.load 外零网络请求
// ⑥ 取消/关闭回调 ⑦ 空态与加载态文案 ⑧ probe 到达后（state 变 connected）条目变为可选
// ⑤b 重开（重新挂载）即触发 load（重开重探，不沿用旧探测结论）
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";

// api-client spies：除 store.load 内部的清单请求外，组件树不应有其他网络调用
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

// store mock：4 台 —— yunxiao connected+缺省启用（可选）/ dbx enabled=false（不列）/
// broken failed（列但禁选）/ pending 未探测缺省启用（列但禁选，探测中）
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
	{
		// 无 enabled 键（盘上「无键=启用」）+ 无 state（清单骨架，探测未完成）——新会话场景最常见形态
		name: "pending-srv",
		exposure: "codemode",
	},
];

const loadSpy = mock(() => {});
const loadScopeSpy = mock((_scope: string | null) => {});
const GLOBAL_MCP_SCOPE_KEY = "__global__";
const mcpState = {
	servers: baseServers() as any[],
	serversByScope: {} as Record<string, any[]>,
	loadingScopes: {} as Record<string, boolean>,
	selectedProjectId: null as string | null,
	toolCounts: { yunxiao: 203 } as Record<string, number>,
	loading: false,
	load: loadSpy,
	loadScope: loadScopeSpy,
};
const useMcpStore = (selector: (s: typeof mcpState) => unknown) =>
	selector(mcpState);
(useMcpStore as any).getState = () => mcpState;
mock.module("../../store/mcp", () => ({ useMcpStore, GLOBAL_MCP_SCOPE_KEY }));

const { McpConnectorPickerDialog } = await import("./McpConnectorPickerDialog");

// 原生 fetch spy：抓绕过 api-client 直接 fetch 的请求（beforeEach 换上，afterEach 还原）
const nativeFetch = mock(async () => new Response("{}"));
const originalFetch = globalThis.fetch;

beforeEach(() => {
	mcpState.servers = baseServers() as any[];
	mcpState.serversByScope = {};
	mcpState.loadingScopes = {};
	mcpState.selectedProjectId = null;
	mcpState.toolCounts = { yunxiao: 203 };
	mcpState.loading = false;
	loadSpy.mockReset();
	loadScopeSpy.mockReset();
	globalThis.fetch = nativeFetch as unknown as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = originalFetch;
	cleanup();
});

/** 追加一台合格服务器（搜索/多选用例需要 ≥2 台可选） */
const withAgentBrowser = () => [
	{
		name: "agent-browser",
		state: "connected",
		exposure: "codemode",
		tools: Array.from({ length: 33 }, (_, i) => `t${i}`),
	},
	...baseServers(),
];

test("①列出全部已启用服务器：可选/禁选/不列三分", () => {
	render(<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />);
	// yunxiao（connected）可选；pending-srv / broken 列出但禁选；dbx（enabled=false）不列
	expect(screen.getByText("yunxiao")).toBeTruthy();
	expect(screen.getByText("pending-srv")).toBeTruthy();
	expect(screen.getByText("broken")).toBeTruthy();
	expect(screen.queryByText("dbx")).toBeNull();
	// 禁选项带状态文案：探测中 / 暂不可用
	expect(screen.getByText(/探测中/)).toBeTruthy();
	expect(screen.getByText(/暂不可用/)).toBeTruthy();
});

test("②行内容：名称 + 工具数 + 暴露档位", () => {
	render(<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />);
	expect(screen.getByText(/已连接 · 203 工具/)).toBeTruthy();
	// 多台 codemode 服务器都会带该档位徽章，断言存在即可
	expect(screen.getAllByText("脚本调用").length).toBeGreaterThan(0);
});

test("③搜索过滤（含禁选项）", () => {
	mcpState.servers = withAgentBrowser() as any[];
	render(<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />);
	const search = screen.getByTestId("mcp-picker-search");
	fireEvent.change(search, { target: { value: "agent" } });
	expect(screen.getByText("agent-browser")).toBeTruthy();
	expect(screen.queryByText("yunxiao")).toBeNull();
});

test("④多选确认只含可选项；禁选项点击不选中", () => {
	mcpState.servers = withAgentBrowser() as any[];
	const picked: Array<{ name: string }>[] = [];
	render(
		<McpConnectorPickerDialog
			onPick={(s) => picked.push(s)}
			onCancel={() => {}}
		/>,
	);
	// 勾选两台可选
	fireEvent.click(screen.getByTestId("mcp-picker-item-yunxiao"));
	fireEvent.click(screen.getByTestId("mcp-picker-item-agent-browser"));
	// 点禁选项（pending-srv 行）不应进入选中集
	fireEvent.click(screen.getByText("pending-srv").closest("button")!);
	fireEvent.click(screen.getByTestId("mcp-picker-ok"));
	expect(picked.length).toBe(1);
	expect(picked[0].map((s) => s.name)).toEqual(["agent-browser", "yunxiao"]);
});

test("⑤打开时 store 为空 → 触发一次 load；除 load 外零网络请求；loading 态文案", () => {
	// 场景 A：空 store + 未在加载 → 打开触发一次 load，展示空态（mock load 不改状态）
	mcpState.servers = [];
	mcpState.loading = false;
	const a = render(
		<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />,
	);
	expect(loadScopeSpy.mock.calls).toEqual([[null]]);
	// 除 store.loadScope（已 mock）外：api/fetch 均零调用
	expect(apiGet.mock.calls.length).toBe(0);
	expect(apiPost.mock.calls.length).toBe(0);
	expect(nativeFetch.mock.calls.length).toBe(0);
	a.unmount();
	// 场景 B：load 已发起（loading=true）→ 展示加载中文案而非空态误导
	mcpState.loading = true;
	render(<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />);
	expect(screen.getByText(/正在加载/)).toBeTruthy();
});

test("⑤b 重开（重新挂载）即触发 load：已有数据也重探，不沿用旧探测结论", () => {
	// 第一次打开：已有数据也 load（重开重探语义，2026-12-14）
	const first = render(
		<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />,
	);
	expect(loadScopeSpy.mock.calls).toEqual([[null]]);
	first.unmount();
	// 关闭后重新打开：再次 loadScope 重探（首次 failed/needs-auth 的台可被刷新）
	render(<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />);
	expect(loadScopeSpy.mock.calls).toEqual([[null], [null]]);
});

test("⑥取消回调", () => {
	let cancelled = false;
	render(
		<McpConnectorPickerDialog
			onPick={() => {}}
			onCancel={() => {
				cancelled = true;
			}}
		/>,
	);
	fireEvent.click(screen.getByTestId("mcp-picker-cancel"));
	expect(cancelled).toBe(true);
});

test("⑦空态：无服务器且非加载 → 引导文案", () => {
	mcpState.servers = [];
	mcpState.loading = false;
	render(<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />);
	expect(screen.getByTestId("mcp-picker-empty")).toBeTruthy();
});

test("⑧probe 到达后 state 变 connected → 条目变为可选", () => {
	mcpState.servers = [
		{ name: "pending-srv", exposure: "codemode" },
	] as any[];
	const view = render(
		<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />,
	);
	// 初始禁选
	expect(screen.getByText(/探测中/)).toBeTruthy();
	// probe 到达：applyProbe 更新 store（测试里直接改 state 模拟）
	act(() => {
		mcpState.servers = [
			{ name: "pending-srv", state: "connected", exposure: "codemode", tools: ["a"] },
		] as any[];
	});
	view.rerender(
		<McpConnectorPickerDialog onPick={() => {}} onCancel={() => {}} />,
	);
	expect(screen.queryByText(/探测中/)).toBeNull();
	// 现在可勾选并确认
	fireEvent.click(screen.getByTestId("mcp-picker-item-pending-srv"));
	const picked: Array<{ name: string }>[] = [];
	// 重新绑定 onPick 不便，直接用确认按钮断言选中态可用（按钮从禁用变可用）
	expect((screen.getByTestId("mcp-picker-ok") as HTMLButtonElement).disabled).toBe(
		false,
	);
});

test("⑨同时展示项目连接器与全局连接器：分别触发 loadScope、同名项目覆盖全局、跨组多选确认", () => {
	mcpState.serversByScope = {
		[GLOBAL_MCP_SCOPE_KEY]: [
			{ name: "agent-browser", state: "connected", exposure: "codemode", tools: ["t1"] },
			{ name: "shared-mcp", state: "connected", exposure: "direct", tools: ["g1"] },
		],
		"proj-hlk": [
			{ name: "hlk-erp", state: "connected", exposure: "direct", tools: ["p1", "p2"] },
			{ name: "shared-mcp", state: "connected", exposure: "codemode", tools: ["p3", "p4", "p5"] },
		],
	};
	const picked: Array<{ name: string }>[] = [];
	render(
		<McpConnectorPickerDialog
			projectId="proj-hlk"
			onPick={(s) => picked.push(s)}
			onCancel={() => {}}
		/>,
	);
	// 挂载时同时触发全局和项目的 loadScope
	expect(loadScopeSpy.mock.calls).toEqual([[null], ["proj-hlk"]]);
	// 分组存在且项目与全局均可见
	expect(screen.getByTestId("mcp-picker-group-project")).toBeTruthy();
	expect(screen.getByTestId("mcp-picker-group-global")).toBeTruthy();
	expect(screen.getByText("hlk-erp")).toBeTruthy();
	expect(screen.getByText("agent-browser")).toBeTruthy();
	// 同名 shared-mcp 只出现一次（项目级覆盖全局：3 工具）
	expect(screen.getAllByText("shared-mcp").length).toBe(1);
	expect(screen.getByText(/已连接 · 3 工具/)).toBeTruthy();
	// 跨组多选确认
	fireEvent.click(screen.getByTestId("mcp-picker-item-hlk-erp"));
	fireEvent.click(screen.getByTestId("mcp-picker-item-agent-browser"));
	fireEvent.click(screen.getByTestId("mcp-picker-ok"));
	expect(picked).toEqual([[{ name: "hlk-erp" }, { name: "agent-browser" }]]);
});
