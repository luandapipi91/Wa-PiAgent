// AutomationSidebar 组件测试（bun:test，匹配本项目既有组件测试约定）。
import { describe, test, expect, beforeEach, mock } from "bun:test";
import {
	render,
	screen,
	fireEvent,
	cleanup,
	act,
} from "@testing-library/react";
import { AutomationSidebar, lastRunTimeOf } from "../AutomationSidebar";

// 把 store 替换成返回固定任务列表的假实现，断言组件渲染与交互。
// records 提供每任务最近执行状态（t1=success / t2=failed），供 TaskCard 状态点渲染。
const selectTaskMock = mock();
const startCreateMock = mock();
const startFixErrorMock = mock();
const loadTasksMock = mock();
const setViewMock = mock();
const deleteTaskMock = mock(async () => {});
const updateTaskMock = mock(async () => {});
const runTaskNowMock = mock(async () => {});
const cancelTaskRunMock = mock(async () => ({ cancelled: true, reconciled: 0 }));
const loadLatestByTaskMock = mock(async () => {});

/** 可在用例中切换的共享假状态（latestByTask：状态点 + 执行中判定数据源） */
const sidebarState = {
	latestByTask: {
		t1: { id: "r1", taskId: "t1", taskName: "每日报表", status: "success", startedAt: 3 },
		t2: { id: "r2", taskId: "t2", taskName: "下载清理", status: "failed", startedAt: 2 },
	} as Record<string, any>,
};

const baseTasks = () => [
	{
		id: "t1",
		name: "每日报表",
		schedule: { type: "daily", time: "09:30" },
		enabled: true,
		prompt: "test",
	},
	{
		id: "t2",
		name: "下载清理",
		schedule: { type: "daily", time: "18:30" },
		enabled: false,
		prompt: "test",
	},
	{
		id: "t3",
		name: "无记录任务",
		schedule: { type: "weekly", dayOfWeek: 1, time: "10:00" },
		enabled: true,
		prompt: "test",
	},
];

mock.module("../../../store/scheduler", () => ({
	useSchedulerStore: () => ({
		tasks: baseTasks(),
		taskErrors: [],
		// 状态点数据源已改为每任务最新一条索引（?latest=1），不再全量 records：
		// t1 最新为 success（旧 r0 failed 已被索引覆盖），t2 为 failed，t3 无记录
		latestByTask: sidebarState.latestByTask,
		selectedTaskId: "t1",
		selectTask: selectTaskMock,
		startCreate: startCreateMock,
		startFixError: startFixErrorMock,
		loadTasks: loadTasksMock,
		setView: setViewMock,
		deleteTask: deleteTaskMock,
		updateTask: updateTaskMock,
		runTaskNow: runTaskNowMock,
		cancelTaskRun: cancelTaskRunMock,
		loadLatestByTask: loadLatestByTaskMock,
	}),
}));

beforeEach(() => {
	selectTaskMock.mockReset();
	startCreateMock.mockReset();
	startFixErrorMock.mockReset();
	loadTasksMock.mockReset();
	setViewMock.mockReset();
	deleteTaskMock.mockReset();
	updateTaskMock.mockReset();
	updateTaskMock.mockImplementation(async () => {});
	runTaskNowMock.mockReset();
	// mockReset 会清掉实现：组件调用点在 .catch(...) 上，须保留返回 Promise 的实现
	runTaskNowMock.mockImplementation(async () => {});
	cancelTaskRunMock.mockReset();
	cancelTaskRunMock.mockImplementation(async () => ({
		cancelled: true,
		reconciled: 0,
	}));
	loadLatestByTaskMock.mockReset();
	sidebarState.latestByTask = {
		t1: { id: "r1", taskId: "t1", taskName: "每日报表", status: "success", startedAt: 3 },
		t2: { id: "r2", taskId: "t2", taskName: "下载清理", status: "failed", startedAt: 2 },
	};
	cleanup();
});

describe("AutomationSidebar", () => {
	test("渲染任务列表：显示所有任务名", () => {
		render(<AutomationSidebar />);
		expect(screen.getByText("每日报表")).toBeTruthy();
		expect(screen.getByText("下载清理")).toBeTruthy();
	});

	test("点击任务卡片调用 selectTask(taskId)", () => {
		render(<AutomationSidebar />);
		fireEvent.click(screen.getByText("下载清理"));
		expect(selectTaskMock).toHaveBeenCalledWith("t2");
	});

	test("左侧列表展示内置记忆整理任务，点击调用 selectTask 选中", () => {
		render(<AutomationSidebar />);
		const card = screen.getByTestId("automation-builtin-curation");
		expect(card.textContent).toContain("记忆整理");
		expect(card.textContent).toContain("内置");
		fireEvent.click(card);
		expect(selectTaskMock).toHaveBeenCalledWith("builtin:memory-curation");
	});

	test("点击新建按钮调用 startCreate", () => {
		render(<AutomationSidebar />);
		fireEvent.click(screen.getByTestId("automation-new-btn"));
		expect(startCreateMock).toHaveBeenCalled();
	});

	test("工具栏无「执行记录」按钮", () => {
		render(<AutomationSidebar />);
		expect(screen.queryByTestId("automation-records-btn")).toBeNull();
	});

	test("任务卡显示最近执行状态：t1 成功绿✓（取该任务最新记录），t2 失败红✕", () => {
		render(<AutomationSidebar />);
		const card1 = screen.getByTestId("automation-task-t1");
		const card2 = screen.getByTestId("automation-task-t2");
		// r1(success, startedAt:3) 晚于 r0(failed, startedAt:1) → t1 取 success
		expect(
			card1.querySelector('[data-testid="task-last-status-t1"]')?.textContent,
		).toBe("✓");
		expect(
			card2.querySelector('[data-testid="task-last-status-t2"]')?.textContent,
		).toBe("✕");
	});

	test("任务卡右下角显示上次执行时间（有记录的任务）", () => {
		render(<AutomationSidebar />);
		const el = screen.getByTestId("task-last-run-t1");
		expect(el).toBeTruthy();
		expect(el.textContent).not.toBe("");
	});

	test("无执行记录的任务不显示上次执行时间", () => {
		render(<AutomationSidebar />);
		expect(screen.queryByTestId("task-last-run-t3")).toBeNull();
	});

	test("lastRunTimeOf 当天显示 HH:mm", () => {
		const now = new Date(2026, 0, 15, 12, 0, 0).getTime();
		const ts = new Date(2026, 0, 15, 9, 30, 0).getTime();
		expect(lastRunTimeOf(ts, now)).toBe("09:30");
	});

	test("lastRunTimeOf 非当天显示 M-D HH:mm", () => {
		const now = new Date(2026, 0, 15, 12, 0, 0).getTime();
		const ts = new Date(2026, 0, 14, 9, 30, 0).getTime();
		expect(lastRunTimeOf(ts, now)).toBe("1-14 09:30");
	});

	test("右键任务卡弹出上下文菜单（不直接弹删除确认）", () => {
		render(<AutomationSidebar />);
		fireEvent.contextMenu(screen.getByText("每日报表"));
		const menu = screen.getByTestId("task-context-menu");
		expect(menu).toBeTruthy();
		// 菜单项：立即执行 / 删除
		expect(menu.textContent).toContain("立即执行");
		expect(menu.textContent).toContain("删除");
		// 未点删除前不出现确认框
		expect(screen.queryByTestId("confirm-dialog")).toBeNull();
	});

	test("菜单点「立即执行」调用 runTaskNow 并关菜单", () => {
		render(<AutomationSidebar />);
		fireEvent.contextMenu(screen.getByText("每日报表"));
		fireEvent.click(screen.getByTestId("task-menu-run"));
		expect(runTaskNowMock).toHaveBeenCalledWith("t1");
		expect(screen.queryByTestId("task-context-menu")).toBeNull();
	});

	test("菜单点「删除」弹确认框，确认后调用 deleteTask", () => {
		render(<AutomationSidebar />);
		fireEvent.contextMenu(screen.getByText("每日报表"));
		fireEvent.click(screen.getByTestId("task-menu-delete"));
		expect(screen.getByText(/确定删除「每日报表」/)).toBeTruthy();
		fireEvent.click(screen.getByTestId("confirm-ok"));
		expect(deleteTaskMock).toHaveBeenCalledWith("t1");
	});

	test("点菜单外任意处关闭菜单", async () => {
		render(<AutomationSidebar />);
		fireEvent.contextMenu(screen.getByText("每日报表"));
		expect(screen.getByTestId("task-context-menu")).toBeTruthy();
		// 关闭监听延迟 0ms 注册（防右键当次事件误关）：先冲刷定时器再点外部
		await act(async () => {
			await new Promise((r) => setTimeout(r, 10));
		});
		fireEvent.click(document.body);
		expect(screen.queryByTestId("task-context-menu")).toBeNull();
	});
	test("enabled:true 右键菜单含「暂停任务」，点击调用 updateTask(id, { enabled: false })", () => {
		render(<AutomationSidebar />);
		fireEvent.contextMenu(screen.getByText("每日报表"));
		const item = screen.getByTestId("task-menu-toggle-enabled");
		expect(item.textContent).toContain("暂停任务");
		fireEvent.click(item);
		expect(updateTaskMock).toHaveBeenCalledWith("t1", { enabled: false });
		expect(screen.queryByTestId("task-context-menu")).toBeNull();
	});

	test("enabled:false 右键菜单含「恢复任务」，点击调用 updateTask(id, { enabled: true })", () => {
		render(<AutomationSidebar />);
		fireEvent.contextMenu(screen.getByText("下载清理"));
		const item = screen.getByTestId("task-menu-toggle-enabled");
		expect(item.textContent).toContain("恢复任务");
		fireEvent.click(item);
		expect(updateTaskMock).toHaveBeenCalledWith("t2", { enabled: true });
		expect(screen.queryByTestId("task-context-menu")).toBeNull();
	});

	test("执行中：菜单项变「取消执行」并调用 cancelTaskRun（不再触发 runTaskNow）", () => {
		sidebarState.latestByTask = {
			...sidebarState.latestByTask,
			t1: {
				id: "r-run",
				taskId: "t1",
				taskName: "每日报表",
				status: "running",
				startedAt: 4,
			},
		};
		render(<AutomationSidebar />);
		fireEvent.contextMenu(screen.getByText("每日报表"));
		const item = screen.getByTestId("task-menu-run");
		expect(item.textContent).toContain("取消执行");
		fireEvent.click(item);
		expect(cancelTaskRunMock).toHaveBeenCalledWith("t1");
		expect(runTaskNowMock).not.toHaveBeenCalled();
		expect(screen.queryByTestId("task-context-menu")).toBeNull();
	});
});
