// BackgroundTaskCard 单元测试：五态视觉 + 停止/查看输出交互 + 流式降级
// mock api-client 与 open-file-preview，store 状态直接注入（照 DelegateCard.test.tsx 写法）。
import { test, expect, beforeEach, mock } from "bun:test";
import { render, screen, fireEvent, act, within } from "@testing-library/react";
import type { BackgroundTaskRecord } from "@wa-pi/shared";

const apiCalls: { method: string; path: string; body?: any }[] = [];
const openOutputCalls: Array<[string, string]> = [];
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
		del: () => Promise.resolve({}),
	},
}));
mock.module("../src/open-file-preview", () => ({
	openFileOrPreview: (path: string, sessionId: string) => {
		openOutputCalls.push([path, sessionId]);
	},
}));

const { BackgroundTaskCard } = await import(
	"../src/components/blocks/BackgroundTaskCard"
);
const { useBackgroundTasksStore } = await import(
	"../src/store/background-tasks"
);
const { useToastStore } = await import("../src/store/toast");

function task(overrides: Partial<BackgroundTaskRecord>): BackgroundTaskRecord {
	return {
		id: "bt1",
		sessionId: "s1",
		projectId: "p1",
		kind: "shell",
		command: "sleep 30",
		cwd: "/tmp",
		status: "running",
		startedAt: "2026-12-02T00:00:00.000Z",
		outputFilePath: "/tmp/out.log",
		...overrides,
	};
}

// background_run 的 toolCall / toolResult（details.taskId 是卡片读 store 的钥匙）
const call = {
	type: "toolCall" as const,
	id: "t1",
	name: "background_run",
	arguments: { command: "npm run build" },
};
const result = (taskId: string | null) => ({
	role: "toolResult" as const,
	toolCallId: "t1",
	toolName: "background_run",
	content: [{ type: "text" as const, text: "已提交后台任务" }],
	isError: false,
	details: taskId ? { taskId } : undefined,
	timestamp: 0,
});

function inject(taskRecord: BackgroundTaskRecord) {
	useBackgroundTasksStore.setState({
		tasksBySession: { s1: { [taskRecord.id]: taskRecord } },
	});
}

// 根 testid 按调用 id 区分（ProcessCard 惯例）：本文件 toolCall.id 恒为 "t1"
const CARD = "bg-task-card-t1";

beforeEach(() => {
	apiCalls.length = 0;
	openOutputCalls.length = 0;
	useBackgroundTasksStore.setState({ tasksBySession: {} });
	useToastStore.setState({ toasts: [] });
});

test("result.details.taskId 对应运行中任务 → 显示命令、运行中、停止按钮", () => {
	inject(task({ id: "bt1", status: "running" }));
	render(
		<BackgroundTaskCard sessionId="s1" toolCall={call} result={result("bt1")} />,
	);
	const card = screen.getByTestId(CARD);
	expect(card.textContent).toContain("npm run build");
	expect(card.textContent).toContain("运行中");
	// 运行中：不提供停止（停止在面板/详情里），提供查看输出（日志实时写入，打开就是当前内容）与详情；按钮区靠右
	expect(within(card).queryByTestId("bg-task-stop")).toBeNull();
	expect(within(card).getByTestId("bg-task-open-output")).toBeTruthy();
	expect(within(card).getByTestId("bg-task-detail").parentElement?.className).toContain("justify-end");
});

test("success → 绿色 tone、尾部输出可见、查看输出按钮、无停止按钮", () => {
	inject(
		task({
			id: "bt1",
			status: "success",
			finishedAt: "2026-12-02T00:00:05.000Z",
			outputTail: ["line-1", "line-2"],
		}),
	);
	render(
		<BackgroundTaskCard sessionId="s1" toolCall={call} result={result("bt1")} />,
	);
	// 终态默认折叠：先展开
	fireEvent.click(screen.getByTestId(`${CARD}-header`));
	// 绿色 tone：icon 方块着色走 --success
	const icon = screen
		.getByTestId(`${CARD}-header`)
		.querySelector("span");
	expect(icon?.getAttribute("style")).toContain("var(--success)");
	// 尾部输出 <pre> 可见
	const card = screen.getByTestId(CARD);
	const body = screen.getByTestId(`${CARD}-body`);
	expect(body.textContent).toContain("line-1");
	expect(body.querySelector("pre")).toBeTruthy();
	// 查看输出按钮 + 无停止按钮
	expect(within(card).getByTestId("bg-task-open-output")).toBeTruthy();
	expect(within(card).queryByTestId("bg-task-stop")).toBeNull();
});

test.each([
	["failed", "失败"],
	["timeout", "超时"],
	["cancelled", "已取消"],
	["interrupted", "已中断"],
])("%s 标签正确", (status, label) => {
	inject(task({ id: "bt1", status: status as BackgroundTaskRecord["status"] }));
	render(
		<BackgroundTaskCard sessionId="s1" toolCall={call} result={result("bt1")} />,
	);
	expect(screen.getByTestId(`${CARD}-header`).textContent).toContain(
		label,
	);
});

test("result 尚未返回（isStreaming）→ 显示运行中且不崩", () => {
	render(<BackgroundTaskCard sessionId="s1" toolCall={call} isStreaming />);
	const card = screen.getByTestId(CARD);
	expect(card.textContent).toContain("运行中");
});

test("result 有 taskId 但 store 无记录 → 显示状态未知、无 bg-task-stop", () => {
	// 不注入任何任务：taskId 存在但 store 无记录 → 中性态，不得显示运行中
	render(
		<BackgroundTaskCard sessionId="s1" toolCall={call} result={result("bt1")} />,
	);
	expect(screen.getByTestId(`${CARD}-header`).textContent).toContain(
		"状态未知",
	);
	const card = screen.getByTestId(CARD);
	expect(within(card).queryByTestId("bg-task-stop")).toBeNull();
	expect(within(card).queryByTestId("bg-task-open-output")).toBeNull();
});

test("卡片没有停止入口：不渲染 bg-task-stop，也不发 cancel 请求", () => {
	inject(task({ id: "bt1", status: "running" }));
	render(<BackgroundTaskCard sessionId="s1" toolCall={call} result={result("bt1")} />);
	expect(within(screen.getByTestId(CARD)).queryByTestId("bg-task-stop")).toBeNull();
	expect(apiCalls.filter((c) => c.path.includes("/cancel"))).toEqual([]);
});

test("点击查看输出调用 openFileOrPreview(outputFilePath, sessionId)", () => {
	inject(
		task({
			id: "bt1",
			status: "success",
			finishedAt: "2026-12-02T00:00:05.000Z",
			outputFilePath: "/tmp/out.log",
		}),
	);
	render(
		<BackgroundTaskCard sessionId="s1" toolCall={call} result={result("bt1")} />,
	);
	// 终态默认折叠：先展开，再点查看输出
	fireEvent.click(screen.getByTestId(`${CARD}-header`));
	fireEvent.click(
		within(screen.getByTestId(CARD)).getByTestId("bg-task-open-output"),
	);
	expect(openOutputCalls).toEqual([["/tmp/out.log", "s1"]]);
});

test("卡片不把源码注释渲染成文本（JSX 子节点里的 // 注释泄漏回归）", () => {
	useBackgroundTasksStore.setState({ tasksBySession: {} });
	const { container } = render(
		<BackgroundTaskCard
			sessionId="s1"
			toolCall={{ id: "tc-leak", name: "background_run", arguments: { command: "ls" } }}
			result={result("bg-leak")}
		/>,
	);
	// 注释若泄漏会是卡片的兄弟文本节点，所以要断言整个容器
	expect(container.textContent).not.toContain("详情弹窗");
});

test("日志已清理（outputPrunedAt）→ 不再提供查看输出，详情仍可打开", () => {
	inject(task({ id: "bt1", status: "success", outputPrunedAt: "2026-12-06T00:00:00.000Z" }));
	render(<BackgroundTaskCard sessionId="s1" toolCall={call} result={result("bt1")} />);
	const card = screen.getByTestId(CARD);
	// 终态默认折叠：先展开再断言按钮区
	fireEvent.click(screen.getByTestId(`${CARD}-header`));
	expect(within(card).queryByTestId("bg-task-open-output")).toBeNull();
	expect(within(card).getByTestId("bg-task-detail")).toBeTruthy();
});

test("日志文件已被删除（outputFileExists=false）→ 不提供查看输出", () => {
	inject(task({ id: "bt1", status: "success", outputFileExists: false }));
	render(<BackgroundTaskCard sessionId="s1" toolCall={call} result={result("bt1")} />);
	fireEvent.click(screen.getByTestId(`${CARD}-header`));
	expect(within(screen.getByTestId(CARD)).queryByTestId("bg-task-open-output")).toBeNull();
});

