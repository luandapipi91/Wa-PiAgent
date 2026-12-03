// BackgroundTasksPanel 单元测试：空态、列表行（停止/查看输出/删除）、清除已结束、
// 查看输出、点行打开详情弹窗（行内按钮不触发打开）。
// mock api-client 与 open-file-preview，store 状态直接注入（照 BackgroundTaskDetailModal.test.tsx 写法）。
import { test, expect, beforeEach, mock } from "bun:test";
import { render, screen, fireEvent, act } from "@testing-library/react";
import type { BackgroundTaskRecord } from "@wa-pi/shared";

const apiCalls: { method: string; path: string; body?: any }[] = [];
const openOutputCalls: Array<[string, string]> = [];
const writeTextCalls: string[] = [];
mock.module("../src/api-client", () => ({
	api: {
		get: (path: string) => {
			apiCalls.push({ method: "get", path });
			return Promise.resolve({ tasks: [] });
		},
		post: (path: string, body?: any) => {
			apiCalls.push({ method: "post", path, body });
			return Promise.resolve({});
		},
		put: () => Promise.resolve({}),
		del: (path: string) => {
			apiCalls.push({ method: "del", path });
			return Promise.resolve({});
		},
	},
	// 合跑（不带 --isolate）时其他文件的模块图要从这个 mock 解析 ApiError，缺失会炸后续文件
	ApiError: class extends Error {
		status: number;
		constructor(m: string, s: number) {
			super(m);
			this.status = s;
			this.name = "ApiError";
		}
	},
}));
mock.module("../src/open-file-preview", () => ({
	openFileOrPreview: (path: string, sessionId: string) => {
		openOutputCalls.push([path, sessionId]);
	},
}));

const { BackgroundTasksPanel } = await import(
	"../src/components/BackgroundTasksPanel"
);
const { useBackgroundTasksStore } = await import(
	"../src/store/background-tasks"
);

/** 5 秒前（epoch ISO），供 running 耗时显示「5s」（<6s 稳定，不受断言延迟影响） */
const started5sAgo = new Date(Date.now() - 5000).toISOString();

/** 基准任务（照 BackgroundTaskDetailModal.test.tsx 的 base：success 终态，耗时 30s） */
function task(id: string, overrides: Partial<BackgroundTaskRecord> = {}) {
	return {
		id,
		sessionId: "s1",
		projectId: "p1",
		kind: "shell",
		command: "npm run build",
		cwd: "/repo",
		status: "success",
		startedAt: "2026-12-02T06:00:00.000Z",
		finishedAt: "2026-12-02T06:00:30.000Z",
		exitCode: 0,
		outputFilePath: `/tmp/${id}.log`,
		...overrides,
	} as BackgroundTaskRecord;
}

function inject(...records: BackgroundTaskRecord[]) {
	const byId: Record<string, BackgroundTaskRecord> = {};
	for (const r of records) byId[r.id] = r;
	useBackgroundTasksStore.setState({ tasksBySession: { s1: byId } });
}

function renderPanel() {
	return render(<BackgroundTasksPanel sessionId="s1" onClose={() => {}} />);
}

beforeEach(() => {
	apiCalls.length = 0;
	openOutputCalls.length = 0;
	writeTextCalls.length = 0;
	useBackgroundTasksStore.setState({ tasksBySession: {} });
	// 命令复制：记录写入内容（happy-dom 的 clipboard 不可控，直接换实现）
	Object.defineProperty(navigator, "clipboard", {
		value: {
			writeText: (text: string) => {
				writeTextCalls.push(text);
				return Promise.resolve();
			},
		},
		configurable: true,
	});
});

test("空态显示 empty 文案且清除按钮禁用", () => {
	renderPanel();
	expect(screen.getByTestId("bg-panel")).toBeTruthy();
	expect(screen.getByTestId("bg-panel-empty").textContent).toBe(
		"这个会话还没有后台任务",
	);
	const clear = screen.getByTestId("bg-panel-clear") as HTMLButtonElement;
	expect(clear.disabled).toBe(true);
});

test("列出任务：运行中有停止，终态有查看输出与删除；清除按钮随终态任务启用", () => {
	inject(
		task("r1", {
			status: "running",
			command: "sleep 30",
			startedAt: started5sAgo,
			finishedAt: undefined,
			exitCode: undefined,
		}),
		task("d1"),
	);
	renderPanel();
	expect(screen.getAllByTestId("bg-panel-row").length).toBe(2);
	// running 行：查看输出（过程中已输出的内容）+ 停止；终态行：查看输出 + 删除记录
	expect(screen.getAllByTestId("bg-panel-stop").length).toBe(1);
	expect(screen.getAllByTestId("bg-panel-open-output").length).toBe(2);
	expect(screen.getAllByTestId("bg-panel-delete").length).toBe(1);
	// 状态标签（i18n）与耗时可见：running 实时秒数、终态 formatDuration
	const text = screen.getByTestId("bg-panel").textContent ?? "";
	expect(text).toContain("运行中");
	expect(text).toContain("成功");
	expect(text).toContain("5s");
	expect(text).toContain("30.0s");
	// 有终态任务 → 清除按钮可用
	const clear = screen.getByTestId("bg-panel-clear") as HTMLButtonElement;
	expect(clear.disabled).toBe(false);
});

test("列表按 startedAt 新→旧排序（store 注入顺序为乱序时也按时间倒序展示）", () => {
	inject(
		task("old-1", { command: "echo oldest", startedAt: "2026-12-01T10:00:00.000Z" }),
		task("new-1", { command: "echo newest", startedAt: "2026-12-02T10:00:00.000Z" }),
		task("mid-1", { command: "echo middle", startedAt: "2026-12-01T18:00:00.000Z" }),
	);
	renderPanel();
	const rows = screen
		.getAllByTestId("bg-panel-row")
		.map((row) => row.textContent ?? "");
	expect(rows[0]).toContain("echo newest");
	expect(rows[1]).toContain("echo middle");
	expect(rows[2]).toContain("echo oldest");
});

test("点停止调用 cancel；点删除调用 remove；点清除调用 clearFinished", async () => {
	// d1/d2 两条终态：删除 d1 后仍有终态，清除按钮保持可用（删除唯一终态会禁用清除，是预期行为）
	inject(
		task("r1", {
			status: "running",
			finishedAt: undefined,
			exitCode: undefined,
		}),
		task("d1"),
		task("d2", { command: "npm test" }),
	);
	renderPanel();
	await act(async () => {
		fireEvent.click(screen.getByTestId("bg-panel-stop"));
	});
	await act(async () => {
		fireEvent.click(screen.getAllByTestId("bg-panel-delete")[0]);
	});
	await act(async () => {
		fireEvent.click(screen.getByTestId("bg-panel-clear"));
	});
	const paths = apiCalls.map((c) => `${c.method} ${c.path}`);
	expect(paths).toContain("post /api/sessions/s1/background-tasks/r1/cancel");
	expect(paths).toContain("del /api/sessions/s1/background-tasks/d1");
	expect(paths).toContain(
		"post /api/sessions/s1/background-tasks/clear-finished",
	);
});

test("点查看输出调用 openFileOrPreview；点命令复制全文", () => {
	inject(task("d1", { command: "npm run build" }));
	renderPanel();
	fireEvent.click(screen.getByTestId("bg-panel-open-output"));
	expect(openOutputCalls).toEqual([["/tmp/d1.log", "s1"]]);
	// 命令 span（title 全文）点击复制，不打开详情
	fireEvent.click(screen.getByTitle("npm run build"));
	expect(writeTextCalls).toEqual(["npm run build"]);
	expect(screen.queryByTestId("bg-detail")).toBeNull();
});

test("点行打开详情弹窗（bg-detail）；点行内按钮不触发打开", async () => {
	inject(task("d1"));
	const r = renderPanel();
	// 点行（row 元素本身）→ 打开 BackgroundTaskDetailModal（bg-detail），面板与详情同屏叠放
	fireEvent.click(screen.getByTestId("bg-panel-row"));
	expect(screen.getByTestId("bg-detail")).toBeTruthy();
	expect(screen.getByTestId("bg-panel")).toBeTruthy();
	r.unmount();

	// 点行内按钮不触发行点击：只点停止（不点行）→ 详情不出现
	inject(
		task("r1", {
			status: "running",
			finishedAt: undefined,
			exitCode: undefined,
		}),
	);
	renderPanel();
	fireEvent.click(screen.getByTestId("bg-panel-stop"));
	expect(screen.queryByTestId("bg-detail")).toBeNull();
});

test("日志已清理的终态行：无查看输出，仍可删除记录", () => {
	useBackgroundTasksStore.setState({
		tasksBySession: {
			s1: {
				"bg-pruned": task("bg-pruned", { status: "success", outputPrunedAt: "2026-12-06T00:00:00.000Z" }),
			},
		},
	});
	renderPanel();
	expect(screen.queryAllByTestId("bg-panel-open-output")).toHaveLength(0);
	expect(screen.getAllByTestId("bg-panel-delete")).toHaveLength(1);
});

test("日志文件已被删除（outputFileExists=false）的终态行：无查看输出", () => {
	inject(task("bg-gone", { status: "success", outputFileExists: false }));
	renderPanel();
	expect(screen.queryAllByTestId("bg-panel-open-output")).toHaveLength(0);
	expect(screen.getAllByTestId("bg-panel-delete")).toHaveLength(1);
});

test("列表区限高可滚动：容器 min-h-0 + overflow-y-auto，面板内容区有最大高度", () => {
	inject(task("r1", { status: "running" }), task("r2", { status: "success" }));
	renderPanel();
	const list = screen.getByTestId("bg-panel-list");
	expect(list.className).toContain("min-h-0");
	expect(list.className).toContain("overflow-y-auto");
	const dialog = screen.getByRole("dialog");
	expect(dialog.className).toMatch(/max-h-\[/);
});

