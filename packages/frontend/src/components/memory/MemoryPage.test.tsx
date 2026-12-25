// MemoryPage 徽标计数测试（分页架构版）：
// 回归用例：tab 徽标应反映「当前作用域下的记录数」。分页架构下 scope/tab 一并下推服务端，
// 徽标直接消费 memory:list:page 响应里的 counts（服务端徽标口径：scope+tab 全量，
// 不随 kind/日期筛选收窄），列表与徽标天然同口径。
import { test, expect, beforeEach, jest, mock } from "bun:test";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryPage } from "./MemoryPage";
import { useMemoryStore } from "../../store/memory";
import { useProjectsStore } from "../../store/projects";
import { useToastStore } from "../../store/toast";
import type { ArchivedMemory, MemoryEntry } from "@wa-pi/shared";

// 锁定界面语言为中文，让 tab testid（tab-已保存 等）稳定可断言
process.env.WA_PI_LANG = "zh";

const getMock = mock();
const putMock = mock();
const postMock = mock();
mock.module("../../api-client", () => ({
	api: {
		get: getMock,
		post: postMock,
		put: putMock,
		del: () => Promise.resolve({}),
	},
}));

// 新数据模型（SQLite）：id 为 uuid，条目自带 kind；sourceFile/rawIndex 已废弃
const makeEntry = (
	id: string,
	scope: "global" | "project",
	text: string,
	kind: "profile" | "knowledge" | "execution" = "knowledge",
): MemoryEntry => ({
	id,
	text,
	scope,
	kind,
	createdAt: "2026-07-01T00:00:00.000Z",
	updatedAt: "2026-08-01T00:00:00.000Z",
});

// 模拟服务端数据：全局 4 条 + 项目 5 条（与用户实测 9 vs 4 场景同源）
const globalMemories = [1, 2, 3, 4].map((i) =>
	makeEntry(
		`1f0a0000-0000-4000-8000-00000000000${i}`,
		"global",
		`全局记忆 ${i}`,
	),
);
const projectMemories = [1, 2, 3, 4, 5].map((i) =>
	makeEntry(
		`2f0a0000-0000-4000-8000-00000000000${i}`,
		"project",
		`项目记忆 ${i}`,
	),
);
// 层分布：全局 g1=画像、g2=执行，其余知识；项目 p1=执行，其余知识
const globalKindMemories = globalMemories.map((m, i) =>
	i === 0
		? { ...m, kind: "profile" as const }
		: i === 1
			? { ...m, kind: "execution" as const }
			: m,
);
const projectKindMemories = projectMemories.map((m, i) =>
	i === 0 ? { ...m, kind: "execution" as const } : m,
);
const allActive = [...globalKindMemories, ...projectKindMemories];

// 归档数据集：默认空，归档相关用例注入
let archivedEntries: ArchivedMemory[] = [];

// 指令文件：全局 2 个 + 项目 1 个（同类计数问题的复现场景）
const makeInstruction = (scope: "global" | "project", path: string) => ({
	path,
	scope,
	content: `# ${path}`,
});

// 分页路由：按查询参数（scope/tab/kind）过滤返回 memory:list:page。
// counts 为徽标口径（scope+tab 全量总数，不随 kind 收窄）——与 kernel listPage 语义一致
const pageResponseFor = (url: string) => {
	const qs = new URLSearchParams(url.split("?")[1] ?? "");
	const scope = qs.get("scope");
	const kind = qs.get("kind");
	const source =
		qs.get("tab") === "archived" ? archivedEntries : allActive;
	const inScope = source.filter((e) => !scope || e.scope === scope);
	return {
		type: "memory:list:page",
		entries: inScope.filter((e) => !kind || e.kind === kind),
		hasMore: false,
		counts: {
			active: allActive.filter((e) => !scope || e.scope === scope).length,
			archived: archivedEntries.filter((e) => !scope || e.scope === scope)
				.length,
		},
	};
};

beforeEach(() => {
	getMock.mockReset();
	postMock.mockReset();
	postMock.mockImplementation(async () => ({ ok: true }));
	useToastStore.setState({ toasts: [] });
	archivedEntries = [];
	getMock.mockImplementation(async (url: string) => {
		if (url.includes("/config")) {
			return { config: { reviewEnabled: true, memoryPolicyStyle: "full" } };
		}
		if (url.includes("/instructions")) {
			return {
				instructions: [
					makeInstruction("global", "/g/AGENTS.md"),
					makeInstruction("global", "/g/CLAUDE.md"),
					makeInstruction("project", "/p/AGENTS.md"),
				],
			};
		}
		// 任务 10：摘要文档 / 时间线 / 整理任务状态（面板数据源）
		if (url.includes("/curation/status")) {
			return { type: "memory:curation:status:get", status: { paused: false } };
		}
		if (url.includes("/docs")) {
			return {
				type: "memory:docs:get",
				docs: {
					global: { profile: "", notes: "", profileCreatedAt: null, profileUpdatedAt: null },
					project: null,
				},
			};
		}
		if (url.includes("/timeline")) {
			return { type: "memory:timeline:list", items: [], hasMore: false };
		}
		if (url.includes("/api/memories?")) return pageResponseFor(url);
		return null;
	});
	useProjectsStore.setState({
		currentProjectId: "proj-1",
		projects: [{ id: "proj-1", name: "测试项目", cwd: "/tmp/x", createdAt: 0 }],
	});
	useMemoryStore.setState({
		memoryScope: "global",
		activeTab: "saved",
		scopeFilter: "all",
		kindFilter: null,
		searchQuery: "",
		dateFrom: null,
		dateTo: null,
		pageEntries: [],
		pageHasMore: false,
		pageCounts: { active: 0, archived: 0 },
		pageLoading: false,
		loadingMore: false,
	});
});

test("已保存 tab 徽标显示当前作用域（全局）下的记忆数 4，而非混合总数 9", async () => {
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	await waitFor(() => {
		// 分页链路只把当前 scope（global）的条目写进 store
		expect(useMemoryStore.getState().pageEntries.length).toBe(4);
	});

	const savedTab = screen.getByTestId("tab-已保存");
	expect(savedTab.textContent).toContain("4");
	// 徽标口径来自服务端 counts（4），不再出现旧全量混合总数 9
	expect(savedTab.textContent).not.toContain("9");

	// 列表与徽标同口径：全局作用域下实际渲染 4 张记忆卡片
	await waitFor(() => {
		expect(
			document.querySelectorAll('[data-testid^="memory-card-"]').length,
		).toBe(4);
	});
});

test("切换到项目作用域后，徽标与列表同步变为 5（项目记忆数）", async () => {
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	await waitFor(() => {
		expect(useMemoryStore.getState().pageEntries.length).toBe(4);
	});

	// 打开作用域下拉，选择项目 proj-1
	fireEvent.click(screen.getByTestId("memory-scope-select"));
	fireEvent.click(screen.getByTestId("memory-scope-option-project-proj-1"));

	const savedTab = screen.getByTestId("tab-已保存");
	await waitFor(() => {
		expect(savedTab.textContent).toContain("5");
	});
	expect(savedTab.textContent).not.toContain("4");
	await waitFor(() => {
		expect(
			document.querySelectorAll('[data-testid^="memory-card-"]').length,
		).toBe(5);
	});
});

test("项目备注草稿不跨项目串写：切换项目后草稿被重置", async () => {
	useProjectsStore.setState({
		currentProjectId: "proj-1",
		projects: [
			{ id: "proj-1", name: "测试项目", cwd: "/tmp/x", createdAt: 0 },
			{ id: "proj-2", name: "另一个项目", cwd: "/tmp/y", createdAt: 0 },
		],
	});
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");

	// 切到项目 proj-1，进入编辑态输入未保存的备注草稿
	fireEvent.click(screen.getByTestId("memory-scope-select"));
	fireEvent.click(screen.getByTestId("memory-scope-option-project-proj-1"));
	fireEvent.click(await screen.findByTestId("project-notes-edit"));
	const input1 = screen.getByTestId("project-notes-input") as HTMLTextAreaElement;
	fireEvent.change(input1, { target: { value: "A 项目未保存的草稿" } });
	expect((screen.getByTestId("project-notes-input") as HTMLTextAreaElement).value).toBe(
		"A 项目未保存的草稿",
	);

	// 切到项目 proj-2：草稿不得带过来（重挂载重置编辑态与 draft，避免把 A 的内容错写进 B）
	fireEvent.click(screen.getByTestId("memory-scope-select"));
	fireEvent.click(screen.getByTestId("memory-scope-option-project-proj-2"));
	await screen.findByTestId("project-notes-edit");
	expect(screen.queryByTestId("project-notes-input")).toBeNull();
	fireEvent.click(screen.getByTestId("project-notes-edit"));
	const input2 = screen.getByTestId("project-notes-input") as HTMLTextAreaElement;
	// 草稿不得跨项目带过来（只允许为空或 proj-2 自己的备注）
	expect(input2.value).not.toBe("A 项目未保存的草稿");
});

test("指令文件 tab 徽标随作用域筛选联动：筛选 global 时显示 2 而非 3", async () => {
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");

	// 切到指令文件 tab（触发 loadInstructions）
	fireEvent.click(screen.getByTestId("tab-指令文件"));
	await waitFor(() => {
		expect(useMemoryStore.getState().instructions.length).toBe(3);
	});

	// 点击「全局」筛选 chip（注意：InstructionItem 的 scope 徽标也是「全局」文本，
	// 故用 role=button 精确定位 FilterChip）
	fireEvent.click(screen.getByRole("button", { name: "全局" }));

	const instructionsTab = screen.getByTestId("tab-指令文件");
	await waitFor(() => {
		expect(instructionsTab.textContent).toContain("2");
	});
	expect(instructionsTab.textContent).not.toContain("3");
	await waitFor(() => {
		expect(
			document.querySelectorAll('[data-testid^="instruction-item-"]').length,
		).toBe(2);
	});
});

// —— 层标签 / 层筛选（任务 14）：数据经 loadPage 分页链路进入面板 ——
test("记忆卡片带层标签：全局 4 条按 kind 渲染 画像/知识/执行", async () => {
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	await waitFor(() => {
		expect(useMemoryStore.getState().pageEntries.length).toBe(4);
	});

	const badges = [
		...document.querySelectorAll('[data-testid="memory-kind-badge"]'),
	].map((el) => el.textContent);
	// 全局作用域渲染 4 张卡片，每张一个层标签
	expect(badges.length).toBe(4);
	expect(badges).toContain("画像");
	expect(badges).toContain("执行");
	expect(badges.filter((b) => b === "知识").length).toBe(2);
});

// —— 归档 tab 类型筛选回归：归档列表的 kind 筛选下推服务端 ——
test("归档 tab：类型筛选生效——点「执行」只剩执行条目", async () => {
	// 归档数据：执行 / 知识 各一条（全 project——项目级没有画像，画像只在全局）
	archivedEntries = [
		{
			...makeEntry(
				"a0000000-0000-4000-8000-000000000002",
				"project",
				"归档执行",
				"execution",
			),
			archivedAt: "2026-09-01T00:00:00.000Z",
		},
		{
			...makeEntry(
				"a0000000-0000-4000-8000-000000000003",
				"project",
				"归档知识",
				"knowledge",
			),
			archivedAt: "2026-09-01T00:00:00.000Z",
		},
	];

	// 项目作用域才有 kind 筛选 chip（全局只允许画像）
	useMemoryStore.setState({ memoryScope: "project" });
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");

	// 切到归档 tab
	fireEvent.click(screen.getByTestId("tab-归档"));

	// 初始：2 张归档卡片
	await waitFor(() => {
		expect(
			document.querySelectorAll('[data-testid^="memory-card-"]').length,
		).toBe(2);
	});

	// 点「执行」筛选 chip
	fireEvent.click(screen.getByRole("button", { name: "执行" }));

	// kind=execution 下推服务端：只剩 1 张执行卡片
	await waitFor(() => {
		expect(
			document.querySelectorAll('[data-testid^="memory-card-"]').length,
		).toBe(1);
	});
	expect(screen.getByText("归档执行")).toBeTruthy();
	expect(screen.queryByText("归档知识")).toBeNull();

	// 取消筛选后恢复 2 张
	fireEvent.click(screen.getByRole("button", { name: "执行" }));
	await waitFor(() => {
		expect(
			document.querySelectorAll('[data-testid^="memory-card-"]').length,
		).toBe(2);
	});
});

test("归档 tab：列表与徽标按作用域过滤——全局作用域下不含项目归档", async () => {
	archivedEntries = [
		{
			...makeEntry(
				"b0000000-0000-4000-8000-000000000001",
				"global",
				"全局归档一",
			),
			archivedAt: "2026-09-01T00:00:00.000Z",
		},
		{
			...makeEntry(
				"b0000000-0000-4000-8000-000000000002",
				"global",
				"全局归档二",
			),
			archivedAt: "2026-09-01T00:00:00.000Z",
		},
		{
			...makeEntry(
				"b0000000-0000-4000-8000-000000000003",
				"project",
				"项目归档一",
			),
			archivedAt: "2026-09-01T00:00:00.000Z",
		},
	];

	render(<MemoryPage />);
	await screen.findByTestId("memory-page");

	// 切到归档 tab
	fireEvent.click(screen.getByTestId("tab-归档"));

	// 全局作用域：只渲染 2 张全局归档卡片（项目归档不下推返回）
	await waitFor(() => {
		expect(
			document.querySelectorAll('[data-testid^="memory-card-"]').length,
		).toBe(2);
	});
	expect(screen.getByText("全局归档一")).toBeTruthy();
	expect(screen.getByText("全局归档二")).toBeTruthy();
	expect(screen.queryByText("项目归档一")).toBeNull();

	// 徽标口径与列表一致：显示 2 而非全量 3
	const archivedTab = screen.getByTestId("tab-归档");
	expect(archivedTab.textContent).toContain("2");
	expect(archivedTab.textContent).not.toContain("3");

	// 切到项目作用域后：列表与徽标变为 1
	fireEvent.click(screen.getByTestId("memory-scope-select"));
	fireEvent.click(screen.getByTestId("memory-scope-option-project-proj-1"));
	await waitFor(() => {
		expect(
			document.querySelectorAll('[data-testid^="memory-card-"]').length,
		).toBe(1);
	});
	expect(screen.getByText("项目归档一")).toBeTruthy();
	expect(screen.getByTestId("tab-归档").textContent).toContain("1");
});

test("层筛选：项目作用域下点「执行」只剩执行层，徽标仍按作用域计数", async () => {
	// 全局作用域不提供 kind 筛选 chip（全局只允许画像），层筛选在项目作用下验证
	useMemoryStore.setState({ memoryScope: "project" });
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	await waitFor(() => {
		expect(useMemoryStore.getState().pageEntries.length).toBe(5);
	});

	// 项目 p1 被造为 execution 层
	fireEvent.click(screen.getByRole("button", { name: "执行" }));

	await waitFor(() => {
		expect(
			document.querySelectorAll('[data-testid^="memory-card-"]').length,
		).toBe(1);
	});
	expect(screen.getByText("项目记忆 1")).toBeTruthy();
	expect(screen.queryByText("项目记忆 2")).toBeNull();
	expect(screen.queryByText("全局记忆 1")).toBeNull();

	// tab 徽标口径不随 kind 筛选跳动：counts.active 恒为当前作用域全量 5
	expect(screen.getByTestId("tab-已保存").textContent).toContain("5");
});

// ── 规则：全局记忆只允许画像 → 全局作用域下不展示 kind 筛选 chip ──
// （知识与执行只能落在项目范围，全局视图里该筛选无意义；且切到全局时必须清掉
//  残留的 kind，否则列表/检索会被过滤成空。）

test("全局作用域不渲染 kind 筛选 chip，项目作用域照常渲染", async () => {
	useMemoryStore.setState({ memoryScope: "global", kindFilter: null });
	const first = render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	expect(screen.queryByTestId("memory-kind-filter")).toBeNull();
	first.unmount();

	useMemoryStore.setState({ memoryScope: "project", kindFilter: null });
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	expect(screen.getByTestId("memory-kind-filter")).toBeTruthy();
});

// ── 规则：项目级记忆没有画像 → 项目作用域层筛选只保留「知识 / 执行」──
test("项目作用域层筛选只有「知识 / 执行」两个 chip，不出现「画像」", async () => {
	useMemoryStore.setState({ memoryScope: "project", kindFilter: null });
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");

	const filter = screen.getByTestId("memory-kind-filter");
	const labels = [...filter.querySelectorAll("button")].map(
		(b) => b.textContent,
	);
	expect(labels).toEqual(["知识", "执行"]);
	expect(screen.queryByRole("button", { name: "画像" })).toBeNull();
});

test("从项目切回全局：kindFilter 归零，列表请求不再带 kind", async () => {
	useMemoryStore.setState({ memoryScope: "project", kindFilter: "execution" });
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	await waitFor(() => {
		expect(
			getMock.mock.calls.some((c) => String(c[0]).includes("kind=execution")),
		).toBe(true);
	});

	fireEvent.click(screen.getByTestId("memory-scope-select"));
	fireEvent.click(screen.getByTestId("memory-scope-option-global"));

	await waitFor(() => {
		expect(useMemoryStore.getState().kindFilter).toBeNull();
	});
	const listUrls = getMock.mock.calls
		.map((c) => String(c[0]))
		.filter((u) => u.includes("/api/memories?"));
	expect(listUrls[listUrls.length - 1]).not.toContain("kind=");
});

// ===== 页头「更多」菜单：三个开关收进弹窗（参考知识库页头设计）=====

test("页头只有省略点按钮，点开弹窗才展示三个开关", async () => {
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");

	// 开关不再内联暴露，弹窗默认关闭
	expect(screen.getByTestId("memory-more-menu")).toBeTruthy();
	expect(screen.queryByTestId("memory-more-popup")).toBeNull();

	fireEvent.click(screen.getByTestId("memory-more-menu"));
	const popup = await screen.findByTestId("memory-more-popup");
	expect(popup).toBeTruthy();
	// 三个开关都在：记忆功能 / 记忆注入 / 策略注入
	expect(screen.getByTestId("toggle-review")).toBeTruthy();
	expect(screen.getByTestId("toggle-inject")).toBeTruthy();
	expect(screen.getByTestId("toggle-policy")).toBeTruthy();
});

test("弹窗开关状态：记忆功能开、记忆注入关、策略注入默认开", async () => {
	// 服务端配置无 policyEnabled 字段（老配置/新装）→ 策略注入应视为开
	getMock.mockImplementation(async (url: string) => {
		if (url.includes("/config")) {
			return { config: { reviewEnabled: true, memoryPolicyStyle: "none" } };
		}
		if (url.includes("/instructions")) return { instructions: [] };
		if (url.includes("/api/memories?")) return pageResponseFor(url);
		return null;
	});

	render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	fireEvent.click(screen.getByTestId("memory-more-menu"));
	await screen.findByTestId("memory-more-popup");

	const isOn = (testid: string) =>
		!!screen.getByTestId(testid).querySelector('[data-testid="toggle-on"]');
	expect(isOn("toggle-review")).toBe(true);
	expect(isOn("toggle-inject")).toBe(false);
	expect(isOn("toggle-policy")).toBe(true);
});

test("配置尚未加载时：记忆注入开关按开展示（与「从未改过 = 默认注入」一致，不先关后开闪烁）", async () => {
	getMock.mockImplementation(async (url: string) => {
		// /config 一直不返回 → store.config 保持 null（未加载态）
		if (url.includes("/config")) return new Promise(() => {});
		if (url.includes("/instructions")) return { instructions: [] };
		if (url.includes("/api/memories?")) return pageResponseFor(url);
		return null;
	});
	// 共享 zustand store：清掉前序用例残留的 config，确保本用例从「未加载」态开始
	useMemoryStore.setState({ config: null });

	render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	fireEvent.click(screen.getByTestId("memory-more-menu"));
	await screen.findByTestId("memory-more-popup");

	expect(
		!!screen.getByTestId("toggle-inject").querySelector('[data-testid="toggle-on"]'),
	).toBe(true);
});

test("点策略注入开关 → PUT /api/memories/config 带 policyEnabled", async () => {
	putMock.mockReset();
	putMock.mockImplementation(async () => ({}));

	render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	fireEvent.click(screen.getByTestId("memory-more-menu"));
	await screen.findByTestId("memory-more-popup");

	fireEvent.click(
		screen.getByTestId("toggle-policy").querySelector('[data-testid="toggle-on"]')!,
	);
	await waitFor(() => {
		expect(putMock.mock.calls.length).toBeGreaterThan(0);
	});
	const [url, body] = putMock.mock.calls.at(-1)! as [string, Record<string, unknown>];
	expect(url).toBe("/api/memories/config");
	expect(body.policyEnabled).toBe(false);
});

test("更多菜单含摘要窗口输入：默认显示 14；改为 20 失焦 → PUT config 含 summaryWindowDays: 20；0/清空/非数字/越界不发请求", async () => {
	putMock.mockReset();
	putMock.mockImplementation(async () => ({}));
	mockWithPanelData();
	useMemoryStore.setState({ config: null });
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	fireEvent.click(screen.getByTestId("memory-more-menu"));
	await screen.findByTestId("memory-more-popup");
	const input = screen.getByTestId("memory-summary-window-input") as HTMLInputElement;
	expect(input.value).toBe("14");
	expect(input.min).toBe("1");
	expect(input.max).toBe("30");

	fireEvent.change(input, { target: { value: "20" } });
	fireEvent.blur(input);
	await waitFor(() => {
		expect(putMock.mock.calls.length).toBeGreaterThan(0);
	});
	const [url, body] = putMock.mock.calls.at(-1)! as [string, Record<string, unknown>];
	expect(url).toBe("/api/memories/config");
	expect(body.summaryWindowDays).toBe(20);

	// 0（不再是「不限」）/清空/非数字/越界 → 不发请求，输入重置回当前值
	const before = putMock.mock.calls.length;
	for (const bad of ["0", "", "abc", "31", "99", "3.5"]) {
		fireEvent.change(input, { target: { value: bad } });
		fireEvent.blur(input);
	}
	expect(putMock.mock.calls.length).toBe(before);
});

// ===== 任务 10：画像摘要 / 项目摘要与知识 / 时间线 / 语义开关 =====

// 摘要文档样例（GET /api/memories/docs）：自动正文 + 用户备注两段
const docsResponse = {
	type: "memory:docs:get",
	docs: {
		global: { profile: "全局画像自动正文", notes: "用户备注甲", profileCreatedAt: 1_700_000_000_000, profileUpdatedAt: 1_700_000_100_000 },
		project: { summary: "项目摘要自动正文", notes: "项目备注乙", summaryCreatedAt: 1_700_000_000_000, summaryUpdatedAt: 1_700_000_200_000 },
	},
};

/** 带面板数据源的完整 mock（覆盖 beforeEach 默认实现） */
const mockWithPanelData = (
	config: Record<string, unknown> = { reviewEnabled: true, memoryPolicyStyle: "full" },
) => {
	getMock.mockImplementation(async (url: string) => {
		if (url.includes("/config")) return { config };
		if (url.includes("/curation/status")) {
			return { type: "memory:curation:status:get", status: { paused: false } };
		}
		if (url.includes("/docs")) return docsResponse;
		if (url.includes("/instructions")) return { instructions: [] };
		if (url.includes("/api/memories?")) return pageResponseFor(url);
		return null;
	});
};

test("画像面板：渲染自动正文与我的补充（展示态纯文本），点编辑后改备注保存触发 PUT docs/notes（global）", async () => {
	mockWithPanelData();
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");

	const panel = await screen.findByTestId("profile-summary-panel");
	expect(panel.textContent).toContain("全局近期记忆");
	expect(panel.textContent).toContain("全局画像自动正文");

	// 展示态：备注是纯文本，输入框与保存按钮都不出现
	expect(screen.getByTestId("profile-notes-display").textContent).toBe("用户备注甲");
	expect(screen.queryByTestId("profile-notes-input")).toBeNull();
	expect(screen.queryByTestId("profile-notes-save")).toBeNull();

	// 点「编辑」进入编辑态：输入框带已存备注
	fireEvent.click(screen.getByTestId("profile-notes-edit"));
	const input = screen.getByTestId("profile-notes-input") as HTMLTextAreaElement;
	expect(input.value).toBe("用户备注甲");
	fireEvent.change(input, { target: { value: "新补充内容" } });
	fireEvent.click(screen.getByTestId("profile-notes-save"));

	await waitFor(() => {
		expect(putMock.mock.calls.length).toBeGreaterThan(0);
	});
	const [url, body] = putMock.mock.calls.at(-1)! as [
		string,
		Record<string, unknown>,
	];
	expect(url).toBe("/api/memories/docs/notes");
	expect(body.scope).toBe("global");
	expect(body.content).toBe("新补充内容");
});

test("项目记忆面板：项目作用域下渲染项目摘要，点编辑后备注保存 PUT 带 projectId", async () => {
	mockWithPanelData();
	useMemoryStore.setState({ memoryScope: "project" });
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");

	const panel = await screen.findByTestId("project-memory-panel");
	expect(panel.textContent).toContain("项目近期记忆");
	expect(panel.textContent).toContain("项目摘要自动正文");

	fireEvent.click(screen.getByTestId("project-notes-edit"));
	const input = screen.getByTestId("project-notes-input");
	fireEvent.change(input, { target: { value: "项目新备注" } });
	fireEvent.click(screen.getByTestId("project-notes-save"));

	await waitFor(() => {
		expect(putMock.mock.calls.length).toBeGreaterThan(0);
	});
	const [url, body] = putMock.mock.calls.at(-1)! as [
		string,
		Record<string, unknown>,
	];
	expect(url).toBe("/api/memories/docs/notes");
	expect(body.scope).toBe("project");
	expect(body.projectId).toBe("proj-1");
	expect(body.content).toBe("项目新备注");
});

test("知识列表卡片展示来源与使用次数", async () => {
	useMemoryStore.setState({ memoryScope: "project" });
	getMock.mockImplementation(async (url: string) => {
		if (url.includes("/config")) return { config: { reviewEnabled: true } };
		if (url.includes("/curation/status")) {
			return { type: "memory:curation:status:get", status: { paused: false } };
		}
		if (url.includes("/docs")) return docsResponse;
		if (url.includes("/instructions")) return { instructions: [] };
		if (url.includes("/api/memories?")) {
			const entry: MemoryEntry = {
				...makeEntry(
					"c0000000-0000-4000-8000-000000000001",
					"project",
					"带来源知识正文",
					"knowledge",
				),
				title: "带来源知识",
				tags: ["bun", "升级"],
				source: "agent",
				useCount: 3,
				locked: false,
				invalidated: false,
			};
			return {
				type: "memory:list:page",
				entries: [entry],
				hasMore: false,
				counts: { active: 1, archived: 0 },
			};
		}
		return null;
	});

	render(<MemoryPage />);
	await screen.findByTestId("memory-page");

	const card = await screen.findByTestId(
		"memory-card-c0000000-0000-4000-8000-000000000001",
	);
	// 标题/来源（agent → 整理生成）/使用次数（3）
	expect(card.textContent).toContain("带来源知识");
	expect(card.textContent).toContain("整理生成");
	expect(card.textContent).toContain("使用 3 次");
});

test("语义开关：初始关（config.semanticEnabled=false），点击 PUT config semanticEnabled=true", async () => {
	mockWithPanelData({ reviewEnabled: true, memoryPolicyStyle: "full", semanticEnabled: false });
	putMock.mockReset();
	putMock.mockImplementation(async () => ({}));

	render(<MemoryPage />);
	await screen.findByTestId("memory-page");

	const toggle = screen.getByTestId("semantic-toggle");
	expect(toggle.querySelector('[data-testid="toggle-off"]')).toBeTruthy();
	fireEvent.click(toggle.querySelector('[data-testid="toggle-off"]')!);

	await waitFor(() => {
		expect(putMock.mock.calls.length).toBeGreaterThan(0);
	});
	const [url, body] = putMock.mock.calls.at(-1)! as [
		string,
		Record<string, unknown>,
	];
	expect(url).toBe("/api/memories/config");
	expect(body.semanticEnabled).toBe(true);
});

test("搜索结果卡片带来源类型徽标（会话/知识）与标题", async () => {
	getMock.mockImplementation(async (url: string) => {
		if (url.includes("/config")) return { config: { reviewEnabled: true } };
		if (url.includes("/curation/status")) {
			return { type: "memory:curation:status:get", status: { paused: false } };
		}
		if (url.includes("/docs")) return docsResponse;
		if (url.includes("/instructions")) return { instructions: [] };
		if (url.includes("/api/memories/search")) {
			return {
				type: "memory:search",
				results: [
					{
						id: "s1",
						title: "会话标题S",
						snippet: "会话摘要片段",
						kind: "execution",
						scope: "global",
						updatedAt: "2026-08-01T00:00:00.000Z",
						score: 1,
						archived: false,
						sourceType: "session",
					},
					{
						id: "k1",
						title: "知识标题K",
						snippet: "知识片段",
						kind: "knowledge",
						scope: "global",
						updatedAt: "2026-08-01T00:00:00.000Z",
						score: 0.9,
						archived: false,
					},
				],
				totalMatched: 2,
				hasMore: false,
			};
		}
		if (url.includes("/api/memories?")) return pageResponseFor(url);
		return null;
	});

	render(<MemoryPage />);
	await screen.findByTestId("memory-page");

	// 触发检索（防抖 250ms，waitFor 轮询）
	fireEvent.change(screen.getByTestId("memory-search"), {
		target: { value: "关键词" },
	});

	const sCard = await screen.findByTestId("memory-card-s1");
	expect(sCard.textContent).toContain("会话标题S");
	const sBadge = sCard.querySelector('[data-testid="memory-sourcetype-badge"]');
	expect(sBadge?.textContent).toBe("会话");

	const kCard = screen.getByTestId("memory-card-k1");
	const kBadge = kCard.querySelector('[data-testid="memory-sourcetype-badge"]');
	expect(kBadge?.textContent).toBe("知识");
});

test("时间线 tab：只读渲染旧 execution 零散记录，全文不出现「常驻」", async () => {
	getMock.mockImplementation(async (url: string) => {
		if (url.includes("/config")) return { config: { reviewEnabled: true } };
		if (url.includes("/curation/status")) {
			return { type: "memory:curation:status:get", status: { paused: false } };
		}
		if (url.includes("/docs")) return docsResponse;
		if (url.includes("/instructions")) return { instructions: [] };
		if (url.includes("/timeline")) {
			return {
				type: "memory:timeline:list",
				items: [
					{
						itemType: "execution",
						id: "exec-1",
						projectId: "proj-1",
						summary: "旧执行记录乙",
						updatedAt: 1753000000000,
					},
				],
				hasMore: false,
			};
		}
		if (url.includes("/api/memories?")) return pageResponseFor(url);
		return null;
	});

	render(<MemoryPage />);
	await screen.findByTestId("memory-page");

	fireEvent.click(screen.getByTestId("tab-时间线"));

	const panel = await screen.findByTestId("timeline-panel");
	expect(panel.textContent).toContain("旧执行记录乙");
	expect(panel.textContent).toContain("执行记录");
	// 时间线是只读原料视图，绝不承诺「常驻进注入」
	expect(document.body.textContent).not.toContain("常驻");
});

test("备注保存失败：面板渲染错误提示而非静默（回归修复轮 1）", async () => {
	getMock.mockImplementation(async (url: string) => {
		if (url.includes("/config")) return { config: { reviewEnabled: true } };
		if (url.includes("/curation/status")) {
			return { type: "memory:curation:status:get", status: { paused: false } };
		}
		if (url.includes("/docs")) return docsResponse;
		if (url.includes("/instructions")) return { instructions: [] };
		if (url.includes("/api/memories?")) return pageResponseFor(url);
		return null;
	});
	putMock.mockReset();
	putMock.mockImplementation(async () => {
		throw new Error("db busy");
	});

	render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	await screen.findByTestId("profile-summary-panel");

	// 保存前无错误提示
	expect(screen.queryByTestId("profile-notes-error")).toBeNull();

	fireEvent.click(screen.getByTestId("profile-notes-edit"));
	fireEvent.change(screen.getByTestId("profile-notes-input"), {
		target: { value: "会失败的内容" },
	});
	fireEvent.click(screen.getByTestId("profile-notes-save"));

	// PUT 已发出但失败 → 错误文案可见，绝不静默
	await waitFor(() => {
		expect(putMock.mock.calls.length).toBeGreaterThan(0);
	});
	expect(await screen.findByTestId("profile-notes-error")).toBeTruthy();
	expect(screen.getByTestId("profile-notes-error").textContent).toBe(
		"保存失败，请重试",
	);
});

test("备注保存成功：toast 提示「已保存」并回到展示态", async () => {
	mockWithPanelData();
	putMock.mockReset();
	putMock.mockImplementation(async () => ({ ok: true }));

	render(<MemoryPage />);
	await screen.findByTestId("profile-summary-panel");
	fireEvent.click(screen.getByTestId("profile-notes-edit"));
	fireEvent.change(screen.getByTestId("profile-notes-input"), {
		target: { value: "新补充内容" },
	});
	fireEvent.click(screen.getByTestId("profile-notes-save"));

	await waitFor(() => {
		const toast = useToastStore
			.getState()
			.toasts.find((x) => x.message === "已保存");
		expect(toast?.type).toBe("success");
	});
	// 保存成功后退出编辑态（输入框与保存按钮消失，展示态回归）
	await waitFor(() => {
		expect(screen.queryByTestId("profile-notes-input")).toBeNull();
	});
	expect(screen.getByTestId("profile-notes-display")).toBeTruthy();
});

test("项目备注保存成功：同样 toast 提示「已保存」并回到展示态", async () => {
	mockWithPanelData();
	useMemoryStore.setState({ memoryScope: "project" });
	putMock.mockReset();
	putMock.mockImplementation(async () => ({ ok: true }));

	render(<MemoryPage />);
	await screen.findByTestId("project-memory-panel");
	fireEvent.click(screen.getByTestId("project-notes-edit"));
	fireEvent.change(screen.getByTestId("project-notes-input"), {
		target: { value: "项目新备注" },
	});
	fireEvent.click(screen.getByTestId("project-notes-save"));

	await waitFor(() => {
		const toast = useToastStore
			.getState()
			.toasts.find((x) => x.message === "已保存");
		expect(toast?.type).toBe("success");
	});
	await waitFor(() => {
		expect(screen.queryByTestId("project-notes-input")).toBeNull();
	});
	expect(screen.getByTestId("project-notes-display")).toBeTruthy();
});

test("saved 列表卡片不渲染 sourceType 徽标（仅搜索双通道场景显示，回归修复轮 1）", async () => {
	useMemoryStore.setState({ memoryScope: "project" });
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	await waitFor(() => {
		expect(useMemoryStore.getState().pageEntries.length).toBe(5);
	});
	// 项目 p1 被造为 execution 层——列表卡片不得被缺省「知识」误标
	const card = document.querySelector('[data-testid^="memory-card-"]');
	expect(card).toBeTruthy();
	expect(
		card!.querySelector('[data-testid="memory-sourcetype-badge"]'),
	).toBeNull();
});

// ===== 2026-12-25：备注区展示态/编辑态分离；剩余字数按「还能写多少」算 =====

test("我的补充：展示态是纯文本 + 「编辑」；编辑态点「取消」丢弃草稿回到展示态", async () => {
	mockWithPanelData();
	render(<MemoryPage />);
	await screen.findByTestId("profile-summary-panel");
	expect(screen.getByTestId("profile-notes-display").textContent).toBe("用户备注甲");

	fireEvent.click(screen.getByTestId("profile-notes-edit"));
	const input = screen.getByTestId("profile-notes-input") as HTMLTextAreaElement;
	expect(input.value).toBe("用户备注甲");
	fireEvent.change(input, { target: { value: "不会保存的草稿" } });
	fireEvent.click(screen.getByTestId("profile-notes-cancel"));

	// 退出编辑态、草稿丢弃：展示态仍是原备注；再次编辑从已存值开始
	expect(screen.queryByTestId("profile-notes-input")).toBeNull();
	expect(screen.getByTestId("profile-notes-display").textContent).toBe("用户备注甲");
	fireEvent.click(screen.getByTestId("profile-notes-edit"));
	expect((screen.getByTestId("profile-notes-input") as HTMLTextAreaElement).value).toBe("用户备注甲");
});

test("我的补充为空：展示态是「暂无补充」+「添加」，点「添加」进入编辑态", async () => {
	getMock.mockImplementation(async (url: string) => {
		if (url.includes("/config"))
			return { config: { reviewEnabled: true, memoryPolicyStyle: "full" } };
		if (url.includes("/curation/status"))
			return { type: "memory:curation:status:get", status: { paused: false } };
		if (url.includes("/docs"))
			return {
				type: "memory:docs:get",
				docs: { global: { profile: "全局画像自动正文", notes: "" }, project: null },
			};
		if (url.includes("/instructions")) return { instructions: [] };
		if (url.includes("/api/memories?")) return pageResponseFor(url);
		return null;
	});
	render(<MemoryPage />);
	await screen.findByTestId("profile-summary-panel");

	expect(screen.getByTestId("profile-notes-empty").textContent).toBe("暂无补充");
	expect(screen.queryByTestId("profile-notes-input")).toBeNull();
	expect(screen.getByTestId("profile-notes-edit").textContent).toBe("添加");

	fireEvent.click(screen.getByTestId("profile-notes-edit"));
	expect((screen.getByTestId("profile-notes-input") as HTMLTextAreaElement).value).toBe("");
});

test("备注编辑态：显示「已用 X / 800 · 还可写 N 字」，随输入递减；超过 800 禁用保存并标红", async () => {
	mockWithPanelData();
	render(<MemoryPage />);
	await screen.findByTestId("profile-summary-panel");
	fireEvent.click(screen.getByTestId("profile-notes-edit"));

	const meter = screen.getByTestId("profile-notes-meter");
	// 已用 = "用户备注甲".length = 5；单段上限 800 → 剩余 795（注入预算更宽，不构成约束）
	expect(meter.textContent).toContain("已用 5 / 800");
	expect(meter.textContent).toContain("还可写 795 字");
	expect(meter.getAttribute("data-remaining")).toBe("795");
	expect(meter.getAttribute("data-over")).toBe("false");
	expect(screen.getByTestId("profile-notes-save").hasAttribute("disabled")).toBe(false);

	// 输入 10 字 → 剩余同步减到 790（旧实现这个数不会变）
	fireEvent.change(screen.getByTestId("profile-notes-input"), {
		target: { value: "一二三四五六七八九十" },
	});
	const meterAfter = screen.getByTestId("profile-notes-meter");
	expect(meterAfter.textContent).toContain("已用 10 / 800");
	expect(meterAfter.textContent).toContain("还可写 790 字");
	expect(meterAfter.getAttribute("data-remaining")).toBe("790");

	// 801 字：超上限，禁保存、标红
	fireEvent.change(screen.getByTestId("profile-notes-input"), { target: { value: "字".repeat(801) } });
	expect(screen.getByTestId("profile-notes-save").hasAttribute("disabled")).toBe(true);
	expect(screen.getByTestId("profile-notes-meter").getAttribute("data-over")).toBe("true");
	expect(screen.getByTestId("profile-notes-meter").textContent).toContain("超过上限");

	fireEvent.change(screen.getByTestId("profile-notes-input"), { target: { value: "字".repeat(800) } });
	expect(screen.getByTestId("profile-notes-save").hasAttribute("disabled")).toBe(false);
	expect(screen.getByTestId("profile-notes-meter").getAttribute("data-over")).toBe("false");
	expect(screen.getByTestId("profile-notes-meter").textContent).toContain("还可写 0 字");
});

test("备注剩余字数：注入总预算比 800 更紧时，以预算为准", async () => {
	// 画像异常超长（4300 字）：注入预算 5000 扣掉固定开销与其它内容后，留给全局备注的额度只剩 560
	const longProfile = "P".repeat(4300);
	getMock.mockImplementation(async (url: string) => {
		if (url.includes("/config"))
			return { config: { reviewEnabled: true, memoryPolicyStyle: "full" } };
		if (url.includes("/curation/status"))
			return { type: "memory:curation:status:get", status: { paused: false } };
		if (url.includes("/docs"))
			return {
				type: "memory:docs:get",
				docs: {
					global: { profile: longProfile, notes: "用户备注甲" },
					project: { summary: "项目摘要自动正文", notes: "项目备注乙" },
				},
			};
		if (url.includes("/instructions")) return { instructions: [] };
		if (url.includes("/api/memories?")) return pageResponseFor(url);
		return null;
	});
	render(<MemoryPage />);
	await screen.findByTestId("profile-summary-panel");
	fireEvent.click(screen.getByTestId("profile-notes-edit"));
	const meter = screen.getByTestId("profile-notes-meter");
	// 5000 − 122（四段标题/分隔符/提示行）− 4300 画像 − 8 项目摘要 − 5 项目备注 − 5 已用备注 = 560
	expect(meter.getAttribute("data-remaining")).toBe("560");
	expect(meter.textContent).toContain("还可写 560 字");
});

// ===== 2026-12-24：删除自动摘要 = 只删除，不触发重新生成（后续定时整理照常） =====

test("画像面板：有正文时显示「删除」；确认后只 POST docs/reset(global)，不触发整理、不轮询，正文清空显示空态", async () => {
	mockWithPanelData();
	render(<MemoryPage />);
	await screen.findByTestId("profile-summary-panel");
	const del = screen.getByTestId("profile-summary-reset");
	await waitFor(() => expect((del as HTMLButtonElement).disabled).toBe(false));
	expect(del.textContent).toBe("删除");

	fireEvent.click(del);
	await screen.findByTestId("confirm-dialog");
	fireEvent.click(screen.getByTestId("confirm-ok"));

	await waitFor(() => {
		expect(postMock.mock.calls.map((c) => c[0])).toContain("/api/memories/docs/reset");
	});
	const resetCall = postMock.mock.calls.find((c) => c[0] === "/api/memories/docs/reset")!;
	expect(resetCall[1]).toEqual({ scope: "global" });

	// 删后回读：服务端画像已删（空）→ 面板显示空态而非正文；按钮消失
	let profileAfterReset = "";
	getMock.mockImplementation(async (url: string) => {
		if (url.includes("/docs")) {
			return {
				type: "memory:docs:get",
				docs: { global: { profile: profileAfterReset, notes: "用户备注甲", profileCreatedAt: null, profileUpdatedAt: null }, project: null },
			};
		}
		return null;
	});
	useMemoryStore.getState().fetchDocs(null);
	await waitFor(() => {
		expect(screen.getByTestId("profile-summary-empty")).toBeTruthy();
	});
	expect(screen.queryByTestId("profile-summary-reset")).toBeNull();
	// 不触发重新生成：不调用整理运行；之后定时整理照常
	expect(postMock.mock.calls.map((c) => c[0])).not.toContain("/api/memories/curation/run");
	expect(postMock.mock.calls.filter((c) => c[0] === "/api/memories/docs/reset")).toHaveLength(1);
});

test("项目摘要面板：删除时 POST docs/reset 带 scope=project + projectId，不触发整理", async () => {
	mockWithPanelData();
	useMemoryStore.setState({ memoryScope: "project" });
	render(<MemoryPage />);
	const panel = await screen.findByTestId("project-memory-panel");
	await waitFor(() => expect(screen.queryByTestId("project-summary-reset")).not.toBeNull());
	fireEvent.click(screen.getByTestId("project-summary-reset"));
	await screen.findByTestId("confirm-dialog");
	fireEvent.click(screen.getByTestId("confirm-ok"));
	await waitFor(() => {
		expect(postMock.mock.calls.map((c) => c[0])).toContain("/api/memories/docs/reset");
	});
	const resetCall = postMock.mock.calls.find((c) => c[0] === "/api/memories/docs/reset")!;
	expect(resetCall[1].scope).toBe("project");
	expect(typeof resetCall[1].projectId).toBe("string");
	expect(postMock.mock.calls.map((c) => c[0])).not.toContain("/api/memories/curation/run");
	expect(panel).toBeTruthy();
});

test("画像面板显示创建于 / 更新于（来自 memory:docs 的时间字段）", async () => {
	mockWithPanelData();
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	const times = await screen.findByTestId("profile-summary-times");
	const text = times.textContent ?? "";
	expect(text).toContain("创建于");
	expect(text).toContain("更新于");
	expect(text).toContain(new Date(1_700_000_000_000).toLocaleString("zh-CN"));
	expect(text).toContain(new Date(1_700_000_100_000).toLocaleString("zh-CN"));
});

test("项目摘要面板显示创建于 / 更新于", async () => {
	mockWithPanelData();
	useMemoryStore.setState({ memoryScope: "project" });
	render(<MemoryPage />);
	await screen.findByTestId("memory-page");
	const times = await screen.findByTestId("project-summary-times");
	const text = times.textContent ?? "";
	expect(text).toContain("创建于");
	expect(text).toContain("更新于");
	expect(text).toContain(new Date(1_700_000_000_000).toLocaleString("zh-CN"));
	expect(text).toContain(new Date(1_700_000_200_000).toLocaleString("zh-CN"));
});
