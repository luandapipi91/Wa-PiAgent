// BackgroundTaskDetailModal 单元测试：元信息、回写六种文案、取消方、按钮出现条件、
// SSE 刷新、记录被删自动关闭、内联卡片「详情」按钮接通。
// mock api-client 与 open-file-preview，store 状态直接注入（照 BackgroundTaskCard.test.tsx 写法）。
import { test, expect, beforeEach, mock } from "bun:test";
import { render, screen, fireEvent, act, within } from "@testing-library/react";
import type { BackgroundTaskRecord } from "@wa-pi/shared";

const apiCalls: { method: string; path: string }[] = [];
const openOutputCalls: Array<[string, string]> = [];
mock.module("../src/api-client", () => ({
	api: {
		get: () => Promise.resolve({ tasks: [] }),
		post: () => Promise.resolve({}),
		put: () => Promise.resolve({}),
		del: (path: string) => {
			apiCalls.push({ method: "del", path });
			return Promise.resolve({});
		},
	},
}));
mock.module("../src/open-file-preview", () => ({
	openFileOrPreview: (path: string, sessionId: string) => {
		openOutputCalls.push([path, sessionId]);
	},
}));

const { BackgroundTaskDetailModal } = await import(
	"../src/components/BackgroundTaskDetailModal"
);
const { BackgroundTaskCard } = await import(
	"../src/components/blocks/BackgroundTaskCard"
);
const { useBackgroundTasksStore } = await import(
	"../src/store/background-tasks"
);
const { emitEventForTesting } = await import("../src/events");

// 简报钉死的基准记录（success 终态）
const base = {
	id: "bg-d1",
	sessionId: "s1",
	projectId: "p1",
	kind: "shell",
	command: "npm run build",
	cwd: "/repo",
	status: "success",
	startedAt: "2026-12-02T06:00:00.000Z",
	finishedAt: "2026-12-02T06:00:30.000Z",
	exitCode: 0,
	outputFilePath: "/tmp/bg-d1.log",
	outputTail: ["built in 30s"],
	writeBack: { status: "sent", at: "2026-12-02T06:00:31.000Z" },
} as unknown as BackgroundTaskRecord;

function inject(record: BackgroundTaskRecord) {
	useBackgroundTasksStore.setState({
		tasksBySession: { s1: { [record.id]: record } },
	});
}

const MODAL = "bg-detail";

beforeEach(() => {
	apiCalls.length = 0;
	openOutputCalls.length = 0;
	useBackgroundTasksStore.setState({ tasksBySession: {} });
});

test("success 记录渲染元信息：退出码、耗时、cwd、输出文件、回写已送达", () => {
	inject(base);
	render(
		<BackgroundTaskDetailModal
			sessionId="s1"
			taskId="bg-d1"
			onClose={() => {}}
		/>,
	);
	expect(screen.getByTestId("bg-detail-exitcode").textContent).toBe("0");
	const text = screen.getByTestId(MODAL).textContent ?? "";
	expect(text).toContain("/repo");
	expect(text).toContain("/tmp/bg-d1.log");
	expect(text).toContain("已送达");
	expect(text).toContain("built in 30s");
	expect(screen.queryByTestId("bg-detail-stop")).toBeNull();
	expect(screen.getByTestId("bg-detail-delete")).toBeTruthy();
});

test.each([
	["running 无 writeBack → 未到结束", { status: "running", finishedAt: undefined, writeBack: undefined }, "未到结束"],
	["pending → 投递中", { writeBack: { status: "pending", at: "2026-12-02T06:00:31.000Z" } }, "投递中"],
	["skipped → 已跳过（会话已删除）", { writeBack: { status: "skipped", at: "2026-12-02T06:00:31.000Z" } }, "已跳过（会话已删除）"],
	["failed → 失败（boom）", { writeBack: { status: "failed", at: "2026-12-02T06:00:31.000Z", reason: "boom" } }, "失败（boom）"],
	["cancelled 无 writeBack → 不回写", { status: "cancelled", cancelledBy: "user", writeBack: undefined }, "不回写（已取消或中断）"],
	["sent → 已送达", { writeBack: { status: "sent", at: "2026-12-02T06:00:31.000Z" } }, "已送达"],
])("回写状态文案：%s", (_name, overrides, expected) => {
	inject({ ...base, ...overrides } as BackgroundTaskRecord);
	render(
		<BackgroundTaskDetailModal
			sessionId="s1"
			taskId="bg-d1"
			onClose={() => {}}
		/>,
	);
	expect(screen.getByTestId("bg-detail-writeback").textContent).toContain(
		expected,
	);
});

test("cancelled 记录显示取消方「停止按钮」；无 toolCallId 时不渲染「由工具调用」", () => {
	inject({
		...base,
		status: "cancelled",
		cancelledBy: "stop",
		writeBack: undefined,
	} as BackgroundTaskRecord);
	render(
		<BackgroundTaskDetailModal
			sessionId="s1"
			taskId="bg-d1"
			onClose={() => {}}
		/>,
	);
	const text = screen.getByTestId(MODAL).textContent ?? "";
	expect(text).toContain("停止按钮");
	expect(text).not.toContain("由工具调用");
});

test("running：显示停止与「输出实时写入」，无删除；有 toolCallId 时显示「由工具调用 tc-1 发起」", () => {
	inject({
		...base,
		status: "running",
		finishedAt: undefined,
		writeBack: undefined,
		toolCallId: "tc-1",
	} as BackgroundTaskRecord);
	render(
		<BackgroundTaskDetailModal
			sessionId="s1"
			taskId="bg-d1"
			onClose={() => {}}
		/>,
	);
	// 运行中也可查看过程输出（日志实时写入）
	expect(within(screen.getByTestId(MODAL)).getByTestId("bg-detail-open-full")).toBeTruthy();
	expect(screen.getByTestId("bg-detail-stop")).toBeTruthy();
	const text = screen.getByTestId(MODAL).textContent ?? "";
	expect(text).toContain("输出实时写入");
	expect(screen.queryByTestId("bg-detail-delete")).toBeNull();
	expect(text).toContain("由工具调用 tc-1 发起");
});

test("点删除调用 remove 后 onClose；点打开输出调用 openFileOrPreview；点复制写入剪贴板", async () => {
	const onCloseCalls: number[] = [];
	const writeText = mock(() => Promise.resolve());
	Object.defineProperty(navigator, "clipboard", {
		value: { writeText },
		configurable: true,
	});

	// 删除：调 store.remove（→ api.del）后 onClose
	inject(base);
	const r1 = render(
		<BackgroundTaskDetailModal
			sessionId="s1"
			taskId="bg-d1"
			onClose={() => onCloseCalls.push(1)}
		/>,
	);
	await act(async () => {
		fireEvent.click(screen.getByTestId("bg-detail-delete"));
	});
	expect(apiCalls).toEqual([
		{ method: "del", path: "/api/sessions/s1/background-tasks/bg-d1" },
	]);
	expect(onCloseCalls.length).toBe(1);
	r1.unmount();

	// 打开输出：调 openFileOrPreview(outputFilePath, sessionId)
	inject(base);
	const r2 = render(
		<BackgroundTaskDetailModal
			sessionId="s1"
			taskId="bg-d1"
			onClose={() => {}}
		/>,
	);
	fireEvent.click(screen.getByTestId("bg-detail-open-full"));
	expect(openOutputCalls).toEqual([["/tmp/bg-d1.log", "s1"]]);
	r2.unmount();

	// 复制命令：写入剪贴板
	inject(base);
	const r3 = render(
		<BackgroundTaskDetailModal
			sessionId="s1"
			taskId="bg-d1"
			onClose={() => {}}
		/>,
	);
	fireEvent.click(screen.getByTestId("bg-detail-copy"));
	expect(writeText).toHaveBeenCalledWith("npm run build");
	r3.unmount();
});

test("记录被删除后自动 onClose", async () => {
	inject(base);
	const onCloseCalls: number[] = [];
	render(
		<BackgroundTaskDetailModal
			sessionId="s1"
			taskId="bg-d1"
			onClose={() => onCloseCalls.push(1)}
		/>,
	);
	expect(onCloseCalls.length).toBe(0);
	await act(async () => {
		await useBackgroundTasksStore.getState().remove("s1", "bg-d1");
	});
	expect(onCloseCalls.length).toBe(1);
});

test("SSE upsert 后内容刷新（success → running 出现停止按钮）", async () => {
	inject(base);
	render(
		<BackgroundTaskDetailModal
			sessionId="s1"
			taskId="bg-d1"
			onClose={() => {}}
		/>,
	);
	expect(screen.queryByTestId("bg-detail-stop")).toBeNull();
	await act(async () => {
		emitEventForTesting({
			type: "background-task:changed",
			sessionId: "s1",
			task: { ...base, status: "running", finishedAt: undefined },
		} as any);
	});
	expect(screen.getByTestId("bg-detail-stop")).toBeTruthy();
});

test("内联卡片有「详情」按钮，点击打开弹窗", () => {
	inject(base);
	render(
		<BackgroundTaskCard
			sessionId="s1"
			toolCall={{
				id: "tc-1",
				name: "background_run",
				arguments: { command: "npm run build" },
			}}
			result={
				{
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "background_run",
					content: [{ type: "text", text: "已提交后台任务" }],
					isError: false,
					details: { taskId: "bg-d1" },
					timestamp: 0,
				} as any
			}
		/>,
	);
	// 终态默认折叠（ProcessCard 折叠时不渲染按钮区）：先展开再点详情
	fireEvent.click(screen.getByTestId("bg-task-card-tc-1-header"));
	fireEvent.click(
		within(screen.getByTestId("bg-task-card-tc-1")).getByTestId(
			"bg-task-detail",
		),
	);
	expect(screen.getByTestId(MODAL)).toBeTruthy();
});

// ===== 关闭与布局（用户反馈：弹窗关不掉、「打开」被挤成两行、命令挤压）=====

test("头部有关闭按钮，点击调用 onClose", () => {
	inject(base);
	let closed = 0;
	render(
		<BackgroundTaskDetailModal
			sessionId="s1"
			taskId="bg-d1"
			onClose={() => closed++}
		/>,
	);
	fireEvent.click(
		within(screen.getByTestId(MODAL)).getByTestId("bg-detail-close"),
	);
	expect(closed).toBe(1);
});

test("点击遮罩关闭", () => {
	inject(base);
	let closed = 0;
	render(
		<BackgroundTaskDetailModal
			sessionId="s1"
			taskId="bg-d1"
			onClose={() => closed++}
		/>,
	);
	fireEvent.click(screen.getByTestId("modal-overlay"));
	expect(closed).toBe(1);
});

test("输出文件行只显示路径（可换行），不再有与「打开完整输出」重复的「打开」按钮", () => {
	inject({
		...base,
		outputFilePath: `/very/long/${"x".repeat(120)}.log`,
		outputFileExists: true,
	});
	render(<BackgroundTaskDetailModal sessionId="s1" taskId="bg-d1" onClose={() => {}} />);
	const modal = screen.getByTestId(MODAL);
	expect(within(modal).queryByTestId("bg-detail-open-output")).toBeNull();
	const pathSpan = modal.querySelector('[data-testid="bg-detail-output-path"]')!;
	expect(pathSpan.textContent).toContain("x".repeat(120));
	expect(pathSpan.className).toContain("break-all");
	expect(within(modal).getByTestId("bg-detail-open-full")).toBeTruthy();
});

test("命令整行显示不截断（可换行），复制按钮在其右侧不收缩", () => {
	inject({ ...base, command: `echo ${"y".repeat(200)}` });
	render(
		<BackgroundTaskDetailModal
			sessionId="s1"
			taskId="bg-d1"
			onClose={() => {}}
		/>,
	);
	const modal = screen.getByTestId(MODAL);
	const cmd = within(modal).getByTestId("bg-detail-command");
	expect(cmd.textContent).toContain("y".repeat(200));
	expect(cmd.className).toContain("break-all");
	expect(cmd.className).not.toContain("truncate");
	const copy = within(modal).getByTestId("bg-detail-copy");
	expect(copy.className).toContain("shrink-0");
	expect(copy.className).toContain("whitespace-nowrap");
});

test("日志已清理（outputPrunedAt）→ 输出区显示「日志已清理」提示，无打开输出/打开完整输出，尾部摘要仍显示", () => {
	inject({ ...base, outputPrunedAt: "2026-12-06T00:00:00.000Z" });
	render(<BackgroundTaskDetailModal sessionId="s1" taskId="bg-d1" onClose={() => {}} />);
	const modal = screen.getByTestId(MODAL);
	expect(within(modal).queryByTestId("bg-detail-open-output")).toBeNull();
	expect(within(modal).queryByTestId("bg-detail-open-full")).toBeNull();
	expect(modal.textContent).toContain("日志已清理");
	expect(within(modal).getByTestId("bg-detail-output-tail").textContent).toContain("built in 30s");
});

test("日志文件不存在（outputFileExists=false）→ 显示「日志文件不存在」提示，无打开完整输出", () => {
	inject({ ...base, outputFileExists: false });
	render(<BackgroundTaskDetailModal sessionId="s1" taskId="bg-d1" onClose={() => {}} />);
	const modal = screen.getByTestId(MODAL);
	expect(within(modal).queryByTestId("bg-detail-open-full")).toBeNull();
	expect(within(modal).getByTestId("bg-detail-output-pruned").textContent).toContain("日志文件不存在");
	expect(modal.textContent).toContain("/tmp/bg-d1.log"); // 路径仍显示
});

