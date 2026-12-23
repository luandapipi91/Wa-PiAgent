// CurationTaskCard 组件测试（bun:test）
// 集成真实 curation store + mock api-client：验证内置任务卡片的
// 暂停开关、模型下拉、只读提示词、held 展示、修订回滚、手动运行，
// 并断言卡片内不存在任何删除入口（内置任务不可删除）。
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
	MemoryCurationRevisionMeta,
	MemoryCurationRunRecord,
	MemoryCurationStatusPayload,
} from "@wa-pi/shared";

// ---- 可变测试数据：各用例按需覆写（mock 处理器读取最新值） ----
function statusDataInit(): MemoryCurationStatusPayload {
	return {
		paused: false,
		model: null,
		resolvedModel: "openai/gpt-4o",
		lastScanAt: 1_700_000_000_000,
		nextScanAt: 1_700_003_600_000,
		lastSuccessAt: 1_700_000_000_000,
		consecutiveFailures: 0,
		lastError: null,
		prompts: {
			version: "v1",
			extraction: "EXTRACT_PROMPT_TEXT",
			consolidation: "CONSOLIDATE_PROMPT_TEXT",
		},
	};
}
let statusData: MemoryCurationStatusPayload = statusDataInit();
let runsData: MemoryCurationRunRecord[] = [];
let revisionsData: MemoryCurationRevisionMeta[] = [];

// ---- mock api-client 处理器：按路径分发（beforeEach 重置后重新挂载） ----
function mockGetImpl(path: string) {
	if (path.includes("/curation/status"))
		return Promise.resolve({
			type: "memory:curation:status:get",
			status: statusData,
		});
	if (path.includes("/curation/runs"))
		return Promise.resolve({ type: "memory:curation:runs:list", runs: runsData });
	if (path.includes("/curation/revisions"))
		return Promise.resolve({
			type: "memory:curation:revisions:list",
			revisions: revisionsData,
		});
	return Promise.reject(new Error(`unexpected GET ${path}`));
}
function mockPostImpl(path: string, body?: any) {
	if (path === "/api/memories/curation/pause") {
		const paused = body?.paused === true;
		statusData = { ...statusData, paused };
		return Promise.resolve({ type: "memory:curation:pause", ok: true, paused });
	}
	if (path === "/api/memories/curation/run")
		return Promise.resolve({ type: "memory:curation:run", run: runsData[0] });
	if (
		path.startsWith("/api/memories/curation/revisions/") &&
		path.endsWith("/rollback")
	)
		return Promise.resolve({
			type: "memory:curation:revision:rollback",
			ok: true,
			revisionId: "rev-new",
		});
	return Promise.reject(new Error(`unexpected POST ${path}`));
}
function mockPutImpl(_path: string, _body?: any) {
	return Promise.resolve({ type: "memory:curation:model:set", ok: true });
}

const apiGetMock = mock(mockGetImpl);
const apiPostMock = mock(mockPostImpl);
const apiPutMock = mock(mockPutImpl);
mock.module("../../../api-client", () => ({
	api: { get: apiGetMock, post: apiPostMock, put: apiPutMock },
}));

// ---- mock providers store：模型下拉数据源 ----
const providersData = {
	providers: [
		{
			id: "p1",
			name: "My Provider",
			slug: "prov-slug",
			models: [{ id: "m1" }, { id: "m2" }],
		},
	],
};
mock.module("../../../store/providers", () => ({
	useProvidersStore: (sel: any) => (sel ? sel(providersData) : providersData),
}));

// ---- mock toast：只记录，不断言内容 ----
const toastAddMock = mock();
mock.module("../../../store/toast", () => ({
	useToastStore: { getState: () => ({ add: toastAddMock }) },
}));

// 真实 store（api 已被 module 级 mock 替换）：beforeEach 重置单例状态
const { useCurationStore } = await import("../../../store/curation");
const { CurationTaskCard } = await import("../CurationTaskCard");

beforeEach(() => {
	statusData = statusDataInit();
	runsData = [];
	revisionsData = [];
	apiGetMock.mockReset();
	// mockReset 会清掉实现，重新挂回分发逻辑
	apiGetMock.mockImplementation(mockGetImpl);
	apiPostMock.mockReset();
	apiPostMock.mockImplementation(mockPostImpl);
	apiPutMock.mockReset();
	apiPutMock.mockImplementation(mockPutImpl);
	toastAddMock.mockReset();
	useCurationStore.setState({
		status: null,
		runs: [],
		revisions: [],
		loading: false,
		acting: false,
	});
	cleanup();
});

/** 渲染并等待首拉完成（开关 data-on 反映最新 paused 状态） */
async function renderCard() {
	render(<CurationTaskCard />);
	await screen.findByTestId("curation-task-card");
	await waitFor(() => {
		expect(
			screen.getByTestId("curation-pause-switch").getAttribute("data-on"),
		).toBe(statusData.paused ? "false" : "true");
	});
	return screen.getByTestId("curation-task-card");
}

describe("CurationTaskCard", () => {
	test("默认渲染：任务名 + 内置徽标 + 已开启 + 模型下拉选项", async () => {
		const card = await renderCard();
		expect(screen.getByText(/记忆整理/)).toBeTruthy();
		expect(screen.getByText("内置")).toBeTruthy();
		expect(screen.getByTestId("curation-pause-switch").getAttribute("data-on")).toBe("true");
		expect(screen.getByTestId("curation-pause-label").textContent).toBe("已开启");
		const select = screen.getByTestId("curation-model-select") as HTMLSelectElement;
		const options = Array.from(select.options).map((o) => o.textContent);
		expect(options.includes("跟随默认（解析为 openai/gpt-4o）")).toBe(true);
		expect(options.includes("My Provider / m1")).toBe(true);
		expect(card).toBeTruthy();
	});

	test("点击开关 → POST pause {paused:true} → UI 更新为已暂停", async () => {
		const card = await renderCard();
		fireEvent.click(screen.getByTestId("curation-pause-switch"));
		await waitFor(() => {
			expect(
				apiPostMock.mock.calls.some(
					(c) => c[0] === "/api/memories/curation/pause" && c[1]?.paused === true,
				),
			).toBe(true);
		});
		await waitFor(() => {
			expect(screen.getByTestId("curation-pause-switch").getAttribute("data-on")).toBe("false");
		});
		expect(screen.getByTestId("curation-pause-label").textContent).toBe("已暂停");
		expect(card).toBeTruthy();
	});

	test("模型下拉选择已有模型 → PUT model；选回跟随默认 → PUT model null", async () => {
		await renderCard();
		const select = screen.getByTestId("curation-model-select") as HTMLSelectElement;
		fireEvent.change(select, { target: { value: "prov-slug/m1" } });
		await waitFor(() => {
			expect(
				apiPutMock.mock.calls.some(
					(c) => c[0] === "/api/memories/curation/model" && c[1]?.model === "prov-slug/m1",
				),
			).toBe(true);
		});
		// 选回跟随默认（value=""）
		const select2 = screen.getByTestId("curation-model-select") as HTMLSelectElement;
		fireEvent.change(select2, { target: { value: "" } });
		await waitFor(() => {
			expect(
				apiPutMock.mock.calls.some(
					(c) => c[0] === "/api/memories/curation/model" && c[1]?.model === null,
				),
			).toBe(true);
		});
	});

	test("点开提示词只读区：能看到两段提示词全文，容器内无编辑控件", async () => {
		const card = await renderCard();
		// 折叠态：全文不可见
		expect(screen.queryByText("EXTRACT_PROMPT_TEXT")).toBeNull();
		fireEvent.click(screen.getByTestId("curation-prompts-toggle"));
		await screen.findByText("EXTRACT_PROMPT_TEXT");
		expect(screen.getByText("CONSOLIDATE_PROMPT_TEXT")).toBeTruthy();
		const editable = card.querySelectorAll(
			"input, textarea, [contenteditable='true'], [contenteditable='']",
		);
		expect(editable.length).toBe(0);
	});

	test("最近一次运行 held：显示「本次改动过大已暂缓」及原因", async () => {
		runsData = [
			{
				id: "run-held",
				trigger: "timer",
				startedAt: 1_700_000_000_000,
				finishedAt: 1_700_000_060_000,
				status: "held",
				sessionsProcessed: 2,
				tokensIn: 10,
				tokensOut: 5,
				model: "openai/gpt-4o",
				promptVersion: "v1",
				revisionId: null,
				error: "diff 1200 行超出阈值",
			},
		];
		await renderCard();
		const banner = screen.getByTestId("curation-held-banner").textContent ?? "";
		expect(banner.includes("本次改动过大已暂缓")).toBe(true);
		expect(banner.includes("diff 1200 行超出阈值")).toBe(true);
	});

	test("历史 held 不再展示横幅：最近一次运行 ok 时无 curation-held-banner", async () => {
		runsData = [
			{
				id: "run-ok",
				trigger: "timer",
				startedAt: 1_700_000_100_000,
				finishedAt: 1_700_000_160_000,
				status: "ok",
				sessionsProcessed: 1,
				tokensIn: 10,
				tokensOut: 5,
				model: "openai/gpt-4o",
				promptVersion: "v1",
				revisionId: "rev-2",
				error: null,
			},
			{
				id: "run-held",
				trigger: "timer",
				startedAt: 1_700_000_000_000,
				finishedAt: 1_700_000_060_000,
				status: "held",
				sessionsProcessed: 2,
				tokensIn: 10,
				tokensOut: 5,
				model: "openai/gpt-4o",
				promptVersion: "v1",
				revisionId: null,
				error: "历史暂缓原因",
			},
		];
		await renderCard();
		expect(screen.queryByTestId("curation-held-banner")).toBeNull();
	});

	test("修订列表点回滚 → POST revisions/:id/rollback", async () => {
		revisionsData = [
			{
				id: "rev-1",
				createdAt: 1_700_000_000_000,
				kind: "consolidation",
				runId: "run-1",
				model: "openai/gpt-4o",
				promptVersion: "v1",
			},
		];
		await renderCard();
		// 修订历史默认不常驻详情页：点按钮后在弹窗展示
		expect(screen.queryByTestId("curation-revision-item")).toBeNull();
		fireEvent.click(screen.getByTestId("curation-revisions-btn"));
		expect(screen.getByTestId("curation-revisions-modal")).toBeTruthy();
		expect(screen.getByTestId("curation-revision-item")).toBeTruthy();
		fireEvent.click(screen.getByTestId("curation-rollback-rev-1"));
		await waitFor(() => {
			expect(
				apiPostMock.mock.calls.some(
					(c) => c[0] === "/api/memories/curation/revisions/rev-1/rollback",
				),
			).toBe(true);
		});
	});

	test("立即运行按钮 → POST run；执行期间显示「执行中」并禁用重复运行（与其他自动化任务一致）", async () => {
		let resolveRun: (v: any) => void = () => {};
		apiPostMock.mockImplementationOnce((path: string) => {
			if (path === "/api/memories/curation/run") {
				return new Promise((resolve) => { resolveRun = resolve; });
			}
			return mockPostImpl(path);
		});
		await renderCard();
		fireEvent.click(screen.getByTestId("curation-run-now"));
		await screen.findByTestId("curation-running-chip");
		expect(screen.getByTestId("curation-running-chip").textContent).toContain("执行中");
		expect((screen.getByTestId("curation-run-now") as HTMLButtonElement).disabled).toBe(true);
		expect(apiPostMock.mock.calls.some((c) => c[0] === "/api/memories/curation/run")).toBe(true);
		resolveRun({ type: "memory:curation:run", run: runsData[0] });
		await waitFor(() => {
			expect(screen.queryByTestId("curation-running-chip")).toBeNull();
		});
	});

	test("卡片内不存在任何删除入口", async () => {
		const card = await renderCard();
		const hit = Array.from(card.querySelectorAll("button, [role='menuitem']")).find(
			(el) => /删除/.test(el.textContent ?? ""),
		);
		expect(hit).toBeUndefined();
		// 整卡文本不含「删除」（含 title/aria-label 等属性文本之外的可见文本）
		expect(/删除/.test(card.textContent ?? "")).toBe(false);
	});
});

test("运行历史每条都显示处理会话数与 token 消耗（含失败运行）", async () => {
	runsData = [
		{
			id: "run-ok",
			trigger: "timer",
			startedAt: 1_700_000_100_000,
			finishedAt: 1_700_000_160_000,
			status: "ok",
			sessionsProcessed: 3,
			tokensIn: 1234,
			tokensOut: 567,
			model: "openai/gpt-4o",
			promptVersion: "v1",
			revisionId: "rev-1",
			error: null,
		},
		{
			id: "run-fail",
			trigger: "manual",
			startedAt: 1_700_000_000_000,
			finishedAt: 1_700_000_060_000,
			status: "failed",
			sessionsProcessed: 8,
			tokensIn: 46175,
			tokensOut: 11097,
			model: "deepseek/deepseek-v4-flash",
			promptVersion: "v1",
			revisionId: null,
			error: "合并输出解析失败：模型输出不是合法 JSON",
		},
	];
	await renderCard();
	const items = screen.getAllByTestId("curation-run-item");
	expect(items).toHaveLength(2);
	expect(items[0].textContent).toContain("处理 3 会话");
	expect(items[0].textContent).toContain("token ↑1234 ↓567");
	expect(items[1].textContent).toContain("处理 8 会话");
	expect(items[1].textContent).toContain("token ↑46175 ↓11097");
});
