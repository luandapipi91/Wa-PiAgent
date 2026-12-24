// CurationTaskCard 组件测试（bun:test）
// 集成真实 curation store + mock api-client：验证内置任务卡片的
// 暂停开关、模型下拉、只读提示词、held 展示、修订回滚、手动运行，
// 并断言卡片内不存在任何删除入口（内置任务不可删除）。
import { beforeEach, describe, expect, jest, mock, test } from "bun:test";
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
		running: false,
		// 模型必选后 status.model 恒为具体模型（后端在首次读状态时固化存量空值）
		model: "openai/gpt-4o",
		resolvedModel: "openai/gpt-4o",
		lastScanAt: 1_700_000_000_000,
		nextScanAt: 1_700_003_600_000,
		lastSuccessAt: 1_700_000_000_000,
		consecutiveFailures: 0,
		lastError: null,
		prompts: {
			version: "v1",
			summary: "SUMMARY_PROMPT_TEXT",
		},
	};
}
let statusData: MemoryCurationStatusPayload = statusDataInit();
let runsData: MemoryCurationRunRecord[] = [];
let revisionsData: MemoryCurationRevisionMeta[] = [];

// ---- mock api-client 处理器：按路径分发（beforeEach 重置后重新挂载） ----
function mockGetImpl(path: string): Promise<any> {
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
function mockPostImpl(path: string, body?: any): Promise<any> {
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
		// 「跟随默认」已移除：无空选项，第一项即第一个可用模型
		expect(options.some((o) => o?.includes("跟随默认"))).toBe(false);
		expect(options[0]).toBe("My Provider / m1");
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

	test("模型下拉选择模型 → PUT model；下拉无空选项，不存在发 null 的通道", async () => {
		await renderCard();
		const select = screen.getByTestId("curation-model-select") as HTMLSelectElement;
		expect(Array.from(select.options).some((o) => o.value === "")).toBe(false);
		fireEvent.change(select, { target: { value: "prov-slug/m1" } });
		await waitFor(() => {
			expect(
				apiPutMock.mock.calls.some(
					(c) => c[0] === "/api/memories/curation/model" && c[1]?.model === "prov-slug/m1",
				),
			).toBe(true);
		});
		expect(apiPutMock.mock.calls.some((c) => c[1]?.model === null)).toBe(false);
	});

	test("点开提示词只读区：能看到摘要提示词全文，容器内无编辑控件", async () => {
		const card = await renderCard();
		// 折叠态：全文不可见
		expect(screen.queryByText("SUMMARY_PROMPT_TEXT")).toBeNull();
		fireEvent.click(screen.getByTestId("curation-prompts-toggle"));
		await screen.findByText("SUMMARY_PROMPT_TEXT");
		expect(screen.getByTestId("curation-prompt-summary")).toBeTruthy();
		expect(screen.queryByTestId("curation-prompt-extraction")).toBeNull();
		expect(screen.queryByTestId("curation-prompt-consolidation")).toBeNull();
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
				detail: null,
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
				detail: null,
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
				detail: null,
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

	test("立即运行 POST 显式传长超时（整理运行 2–4 分钟，不被 api-client 默认 30s 掐断）", async () => {
		await renderCard();
		fireEvent.click(screen.getByTestId("curation-run-now"));
		await waitFor(() => {
			expect(apiPostMock.mock.calls.some((c) => c[0] === "/api/memories/curation/run")).toBe(true);
		});
		const call = apiPostMock.mock.calls.find((c) => c[0] === "/api/memories/curation/run") as unknown[];
		expect(typeof call[2]).toBe("number");
		expect(call[2]).toBeGreaterThan(30_000);
		// 必须小于 kernel Bun idleTimeout（255s），否则连接先被内核掐断
		expect(call[2]).toBeLessThan(255_000);
	});

	test("进行中的运行记录（status=running）显示「执行中」而非「跳过」", async () => {
		runsData = [
			{
				id: "run-inflight",
				trigger: "manual",
				startedAt: 1_700_000_100_000,
				finishedAt: null,
				status: "running" as any,
				sessionsProcessed: 0,
				tokensIn: 0,
				tokensOut: 0,
				model: "m",
				promptVersion: "v1",
				revisionId: null,
				detail: null,
				error: null,
			},
		];
		await renderCard();
		const row = screen.getByTestId("curation-run-item");
		expect(row.textContent).toContain("执行中");
		expect(row.textContent).not.toContain("跳过");
	});

	test("生成组选择：默认全部（含全局与各项目）；选全局/项目后立即运行 POST 带 group/projectId", async () => {
		const { useProjectsStore } = await import("../../../store/projects");
		useProjectsStore.setState({
			projects: [
				{ id: "p1", name: "项目一", cwd: "/p1", createdAt: 0 },
				{ id: "p2", name: "项目二", cwd: "/p2", createdAt: 0 },
			],
		});
		await renderCard();
		const sel = screen.getByTestId("curation-run-group-select") as HTMLSelectElement;
		expect(Array.from(sel.options).map((o) => [o.value, o.textContent])).toEqual([
			["all", "全部"],
			["global", "全局"],
			["project:p1", "项目一"],
			["project:p2", "项目二"],
		]);
		expect(sel.value).toBe("all");

		fireEvent.change(sel, { target: { value: "global" } });
		fireEvent.click(screen.getByTestId("curation-run-now"));
		await waitFor(() => {
			expect(
				apiPostMock.mock.calls.some(
					(c) => c[0] === "/api/memories/curation/run" && c[1]?.group === "global",
				),
			).toBe(true);
		});

		fireEvent.change(sel, { target: { value: "project:p1" } });
		fireEvent.click(screen.getByTestId("curation-run-now"));
		await waitFor(() => {
			expect(
				apiPostMock.mock.calls.some(
					(c) =>
						c[0] === "/api/memories/curation/run" &&
						c[1]?.group === "project" &&
						c[1]?.projectId === "p1",
				),
			).toBe(true);
		});
	});

	test("修订历史与上次运行同一行左右布局：同处状态条容器，左上次运行信息、右修订历史按钮", async () => {
		runsData = [
			{
				id: "run-row",
				trigger: "timer",
				startedAt: 1_700_000_100_000,
				finishedAt: 1_700_000_160_000,
				status: "ok",
				sessionsProcessed: 2,
				tokensIn: 10,
				tokensOut: 5,
				model: "m",
				promptVersion: "v1",
				revisionId: null,
				detail: null,
				error: null,
			},
		];
		await renderCard();
		const strip = screen.getByTestId("curation-status-strip");
		const revBtn = screen.getByTestId("curation-revisions-btn");
		expect(strip.contains(revBtn)).toBe(true);
		expect(revBtn.parentElement).toBe(strip);
		const text = strip.textContent ?? "";
		expect(text).toContain("上次运行");
		expect(text).toContain("修订历史");
		// 上次运行信息在左、按钮在右：同为直接子元素且按钮排在内容块之后
		const children = Array.from(strip.children);
		expect(children.length).toBe(2);
		expect(children[0].textContent).toContain("上次运行");
		expect(children[1]).toBe(revBtn);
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
			detail: null,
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
			detail: null,
			error: "合并输出解析失败：模型输出不是合法 JSON",
		},
	];
	await renderCard();
	const items = screen.getAllByTestId("curation-run-item");
	expect(items).toHaveLength(2);
	expect(items[0].textContent).toContain("处理 3 条");
	expect(items[0].textContent).toContain("token ↑1234 ↓567");
	expect(items[1].textContent).toContain("处理 8 条");
	expect(items[1].textContent).toContain("token ↑46175 ↓11097");
});

// ===== 2026-12-23 后续改进：运行产出明细弹窗 / 修订前后对比 =====

const sampleDetail = {
	summaries: [
		{
			docKey: "global:profile",
			scope: "global" as const,
			projectId: null,
			label: "全局",
			entryCount: 5,
			before: "旧画像",
			after: "新画像",
			clipped: true,
			droppedCount: 0,
		},
		{
			docKey: "project:p1:summary",
			scope: "project" as const,
			projectId: "p1",
			label: "项目一",
			entryCount: 2,
			before: "旧摘要",
			after: "新摘要",
			clipped: false,
			droppedCount: 1,
		},
	],
	failed: [{ docKey: "project:p2:summary", label: "项目二", error: "模型调用失败：boom" }],
	windowEmpty: ["project:p3:summary"],
	skipped: [{ docKey: "project:p4:summary", label: "项目四" }],
};
const emptyDetail = { summaries: [], failed: [], windowEmpty: [], skipped: [] };

test("查看产出：显示每份摘要的原料条数 / 前后 / 已截断 / 已裁条目，失败组与窗口内无条目分组", async () => {
	runsData = [
		{
			id: "run-ok",
			trigger: "manual",
			startedAt: 1_700_000_100_000,
			finishedAt: 1_700_000_160_000,
			status: "ok",
			sessionsProcessed: 7,
			tokensIn: 1,
			tokensOut: 1,
			model: "m",
			promptVersion: "v1",
			revisionId: "rev-1",
			error: null,
			detail: sampleDetail,
		},
	];
	await renderCard();
	fireEvent.click(screen.getByTestId("curation-run-detail-run-ok"));
	const modal = await screen.findByTestId("curation-run-detail-modal");
	const text = modal.textContent ?? "";
	expect(text).toContain("5 条");
	expect(text).toContain("旧画像");
	expect(text).toContain("新画像");
	expect(text).toContain("已截断");
	expect(text).toContain("已丢弃 1 条最旧");
	expect(text).toContain("旧摘要");
	expect(text).toContain("新摘要");
	expect(text).toContain("boom");
	expect(text).toContain("窗口内无条目");
	expect(text).toContain("project:p3:summary");
	expect(text).toContain("无变动，跳过");
	expect(text).toContain("项目四");
	expect(screen.getByTestId("curation-run-detail-skipped")).toBeTruthy();
});

test("旧记录 detail 为 null 时产出弹窗显示无明细提示", async () => {
	runsData = [
		{
			id: "run-legacy",
			trigger: "timer",
			startedAt: 1_700_000_100_000,
			finishedAt: 1_700_000_160_000,
			status: "ok",
			sessionsProcessed: 0,
			tokensIn: 0,
			tokensOut: 0,
			model: "m",
			promptVersion: "v1",
			revisionId: null,
			error: null,
			detail: null,
		},
	];
	await renderCard();
	fireEvent.click(screen.getByTestId("curation-run-detail-run-legacy"));
	const modal = await screen.findByTestId("curation-run-detail-modal");
	expect(screen.getByTestId("curation-run-detail-empty").textContent).toContain("无产出明细");
});

test("上次/下次扫描从未运行：显示「从未」，不出现原始 i18n key", async () => {
	statusData = { ...statusDataInit(), lastScanAt: null, nextScanAt: null };
	await renderCard();
	const card = screen.getByTestId("curation-task-card");
	expect(card.textContent).toContain("从未");
	expect(card.textContent).not.toContain("curation.never");
});

test("修订历史 kind 显示中文；每条可展开前后对比（画像 / 项目摘要 / 知识变更）", async () => {
	revisionsData = [
		{ id: "rev-2", createdAt: 1_700_000_200_000, kind: "consolidation", runId: null, model: "m", promptVersion: "v1" },
		{ id: "rev-1", createdAt: 1_700_000_100_000, kind: "rollback", runId: null, model: null, promptVersion: null },
	];
	apiGetMock.mockImplementation((path: string) => {
		if (path.includes("/curation/revisions/rev-2")) {
			return Promise.resolve({
				type: "memory:curation:revision:get",
				diff: {
					id: "rev-2",
					createdAt: 1_700_000_200_000,
					kind: "consolidation",
					before: {
						docs: [
							{ docKey: "global:profile", scope: "global", projectId: null, content: "画像前" },
							{ docKey: "project:p1:summary", scope: "project", projectId: "p1", content: "摘要前", label: "项目一" },
							{ docKey: "project:p2:summary", scope: "project", projectId: "p2", content: "二项目摘要前", label: "项目二" },
						],
					},
					after: {
						docs: [
							{ docKey: "global:profile", scope: "global", projectId: null, content: "画像后" },
							{ docKey: "project:p1:summary", scope: "project", projectId: "p1", content: "摘要后", label: "项目一" },
							{ docKey: "project:p2:summary", scope: "project", projectId: "p2", content: "二项目摘要后", label: "项目二" },
						],
					},
					docsChanged: ["global:profile", "project:p1:summary", "project:p2:summary"],
				},
			});
		}
		return mockGetImpl(path);
	});
	await renderCard();
	fireEvent.click(screen.getByTestId("curation-revisions-btn"));
	const list = await screen.findByTestId("curation-revisions-list");
	const items = screen.getAllByTestId("curation-revision-item");
	expect(items[0].textContent).toContain("整理");
	expect(items[0].textContent).not.toContain("consolidation");
	expect(items[1].textContent).toContain("回滚");
	expect(items[1].textContent).not.toContain("rollback");

	fireEvent.click(screen.getByTestId("curation-revision-expand-rev-2"));
	const diff = await screen.findByTestId("curation-revision-diff-rev-2");
	expect(diff.textContent).toContain("画像前");
	expect(diff.textContent).toContain("画像后");
	expect(diff.textContent).toContain("摘要前");
	expect(diff.textContent).toContain("摘要后");
	// 多个项目变更时每块标题带项目名，能看出是哪个项目
	expect(diff.textContent).toContain("项目摘要 · 项目一");
	expect(diff.textContent).toContain("项目摘要 · 项目二");
	expect(diff.textContent).toContain("二项目摘要前");
	expect(diff.textContent).toContain("二项目摘要后");
	expect(screen.queryByText(/知识条目/)).toBeNull();
});

test("删除摘要的修订（kind=manual）：列表显示「手动删除」；已删文档「修订前」为原文、「修订后」为空（—）", async () => {
	revisionsData = [
		{ id: "rev-del", createdAt: 1_700_000_300_000, kind: "manual", runId: null, model: null, promptVersion: null },
	];
	apiGetMock.mockImplementation((path: string) => {
		if (path.includes("/curation/revisions/rev-del")) {
			return Promise.resolve({
				type: "memory:curation:revision:get",
				diff: {
					id: "rev-del",
					createdAt: 1_700_000_300_000,
					kind: "manual",
					before: {
						docs: [{ docKey: "project:p1:summary", scope: "project", projectId: "p1", content: "删前摘要正文" }],
					},
					// 文档已删、尚未重新生成：后态没有该文档
					after: { docs: [] },
					docsChanged: ["project:p1:summary"],
				},
			});
		}
		return mockGetImpl(path);
	});
	await renderCard();
	fireEvent.click(screen.getByTestId("curation-revisions-btn"));
	const items = await screen.findAllByTestId("curation-revision-item");
	expect(items[0].textContent).toContain("手动删除");
	expect(items[0].textContent).not.toContain("手动编辑");

	fireEvent.click(screen.getByTestId("curation-revision-expand-rev-del"));
	const diff = await screen.findByTestId("curation-revision-diff-rev-del");
	const boxes = Array.from(diff.querySelectorAll("pre"));
	// 修订前 = 删前原文；修订后 = 空（—）——不能把前态内容复制到后态
	expect(boxes[0].textContent).toContain("删前摘要正文");
	expect(boxes[1].textContent).toBe("—");
});

test("打开修订历史弹窗时重新拉取修订列表（记忆页删摘要后面板未卸载，列表不能陈旧）", async () => {
	revisionsData = [];
	await renderCard();
	await waitFor(() => expect(screen.getByTestId("curation-revisions-btn")).toBeTruthy());
	// 挂载后服务端新增了一条修订（模拟在记忆页删除摘要）
	revisionsData = [
		{ id: "rev-new", createdAt: 1_700_000_400_000, kind: "manual", runId: null, model: null, promptVersion: null },
	];
	fireEvent.click(screen.getByTestId("curation-revisions-btn"));
	const items = await screen.findAllByTestId("curation-revision-item");
	expect(items).toHaveLength(1);
	expect(items[0].textContent).toContain("手动删除");
});

test("修订历史分页：每页 20 条，底部显示总数与页码；下一页 → GET revisions?offset=20&limit=20；首页上一页禁用", async () => {
	const pageOne = Array.from({ length: 20 }, (_, i) => ({
		id: `rev-p1-${i}`,
		createdAt: 1_700_000_000_000 + i,
		kind: "consolidation",
		runId: null,
		model: null,
		promptVersion: null,
	}));
	const total = 45; // 3 页
	apiGetMock.mockImplementation((path: string) => {
		if (path.includes("/curation/revisions?")) {
			const qs = new URLSearchParams(path.split("?")[1]);
			const offset = Number(qs.get("offset") ?? 0);
			return Promise.resolve({
				type: "memory:curation:revisions:list",
				revisions: offset === 0 ? pageOne : [pageOne[0]],
				total,
				offset,
				limit: 20,
			});
		}
		return mockGetImpl(path);
	});
	await renderCard();
	fireEvent.click(screen.getByTestId("curation-revisions-btn"));
	await screen.findAllByTestId("curation-revision-item");
	expect(screen.getAllByTestId("curation-revision-item")).toHaveLength(20);
	const info = screen.getByTestId("curation-revisions-page-info");
	expect(info.textContent).toContain("45");
	expect(info.textContent).toContain("1 / 3");
	expect(screen.getByTestId("curation-revisions-prev").hasAttribute("disabled")).toBe(true);

	fireEvent.click(screen.getByTestId("curation-revisions-next"));
	await waitFor(() =>
		expect(screen.getByTestId("curation-revisions-page-info").textContent).toContain("2 / 3"),
	);
	expect(
		apiGetMock.mock.calls.some((c) => String(c[0]).includes("/curation/revisions?offset=20&limit=20")),
	).toBe(true);
	expect(screen.getAllByTestId("curation-revision-item")).toHaveLength(1);
	expect(screen.getByTestId("curation-revisions-prev").hasAttribute("disabled")).toBe(false);
});

// ===== 2026-12-23 后续改进：前端「整理中」状态与后端同步 =====

const skippedRun = {
	id: "",
	trigger: "manual" as const,
	startedAt: 1_700_000_100_000,
	finishedAt: 1_700_000_100_000,
	status: "skipped" as const,
	sessionsProcessed: 0,
	tokensIn: 0,
	tokensOut: 0,
	model: null,
	promptVersion: "v1",
	revisionId: null,
	error: "已有整理运行进行中（单飞）",
	detail: null,
};

test("后端 status.running=true（如后台定时运行）→ 顶部「执行中」chip + 状态条「执行中…」+ 立即运行按钮禁用", async () => {
	statusData = { ...statusData, running: true };
	await renderCard();
	expect(screen.getByTestId("curation-running-chip").textContent).toContain("执行中");
	expect(screen.getByTestId("curation-status-strip").textContent).toContain("执行中");
	expect((screen.getByTestId("curation-run-now") as HTMLButtonElement).disabled).toBe(true);
});

test("点立即运行后后端返回 skipped（已有运行进行中）→ 提示「已有整理进行中」而非「已触发运行」", async () => {
	apiPostMock.mockImplementationOnce((path: string) =>
		path === "/api/memories/curation/run"
			? Promise.resolve({ type: "memory:curation:run", run: skippedRun })
			: mockPostImpl(path),
	);
	await renderCard();
	fireEvent.click(screen.getByTestId("curation-run-now"));
	await waitFor(() => expect(toastAddMock.mock.calls.length).toBeGreaterThan(0));
	const [msg] = toastAddMock.mock.calls.at(-1) as [string, string];
	expect(msg).toContain("已有整理进行中");
	expect(msg).not.toContain("已触发运行");
});

test("挂载期间定时拉 status 同步 running（后台开始/结束运行界面跟着变）；卸载后停止轮询", async () => {
	const { CURATION_POLL_MS } = await import("../../../store/curation");
	// 只 fake setInterval：waitFor / findBy 依赖的 setTimeout、React 调度依赖的微任务保持真实
	jest.useFakeTimers({ doNotFake: ["setTimeout", "queueMicrotask", "setImmediate", "nextTick"] } as any); // bun 运行时支持 doNotFake，类型声明未跟上
	try {
		await renderCard();
		const statusCalls = () =>
			apiGetMock.mock.calls.filter((c) => String(c[0]).includes("/curation/status")).length;
		const before = statusCalls();

		// 后台定时运行开始：下一次轮询把 running 同步成 true
		statusData = { ...statusData, running: true };
		jest.advanceTimersByTime(CURATION_POLL_MS);
		await screen.findByTestId("curation-running-chip");
		expect(statusCalls()).toBe(before + 1);
		expect((screen.getByTestId("curation-run-now") as HTMLButtonElement).disabled).toBe(true);

		// 运行结束：下一次轮询恢复
		statusData = { ...statusData, running: false };
		jest.advanceTimersByTime(CURATION_POLL_MS);
		await waitFor(() => expect(screen.queryByTestId("curation-running-chip")).toBeNull());

		// 卸载后不再轮询
		cleanup();
		const after = statusCalls();
		jest.advanceTimersByTime(CURATION_POLL_MS * 3);
		expect(statusCalls()).toBe(after);
	} finally {
		jest.useRealTimers();
	}
});