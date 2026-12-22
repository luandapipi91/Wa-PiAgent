// ExecutionDetailView 组件测试（bun:test）
// 覆盖：header 元信息渲染、消息拉取并写入 sessionStore 后渲染 MessageList、
// 无 sessionId 空态、返回按钮触发快照回退、API 失败重试。
import { describe, test, expect, beforeEach, mock } from "bun:test";
import {
	render,
	screen,
	fireEvent,
	waitFor,
	cleanup,
} from "@testing-library/react";
import { ExecutionDetailView } from "../ExecutionDetailView";

// —— mocks ——
const closeRecordDetailMock = mock();
const setMessagesMock = mock();

const schedulerState: any = {
	view: "record-detail",
	selectedRecordId: "r1",
	recordDetailBackTo: "records",
	closeRecordDetail: closeRecordDetailMock,
	records: [],
	tasks: [],
};
const apiGetMock = mock();

mock.module("../../../store/scheduler", () => ({
	useSchedulerStore: (sel: any) =>
		typeof sel === "function" ? sel(schedulerState) : schedulerState,
}));
mock.module("../../../store/session", () => ({
	useSessionStore: {
		getState: () => ({ setMessages: setMessagesMock }),
	},
}));
mock.module("../../../api-client", () => ({
	api: { get: apiGetMock },
}));
// MessageList mock：轻量替身，断言收到正确 sessionId 与只读标记
mock.module("../../MessageList", () => ({
	MessageList: ({
		sessionId,
		readOnly,
	}: {
		sessionId: string;
		readOnly?: boolean;
	}) => (
		<div
			data-testid="message-list-mock"
			data-readonly={readOnly ? "true" : undefined}
		>
			{sessionId}
		</div>
	),
}));

const RECORD_DETAIL_VIEW = "execution-detail-view";

beforeEach(() => {
	closeRecordDetailMock.mockReset();
	setMessagesMock.mockReset();
	apiGetMock.mockReset();
	schedulerState.records = [
		{
			id: "r1",
			taskId: "t1",
			taskName: "日报推送",
			status: "success",
			startedAt: 1750000000000,
			durationMs: 34000,
			sessionId: "sess-1",
			summary: "日报已生成",
		},
	];
	// 默认任务继承开（与后端缺省一致）；共享会话提示/上下文引导依赖它
	schedulerState.tasks = [{ id: "t1", inheritContext: true }];
	cleanup();
});

describe("ExecutionDetailView", () => {
	test("header 渲染任务名/状态/耗时；有 sessionId 时拉取消息并渲染 MessageList", async () => {
		apiGetMock.mockResolvedValueOnce({
			messages: [{ message: { role: "user", content: "指令" } }],
		});
		render(<ExecutionDetailView />);
		expect(screen.getByTestId(RECORD_DETAIL_VIEW)).toBeTruthy();
		expect(screen.getByText(/日报推送/)).toBeTruthy();
		expect(screen.getByText(/34s/)).toBeTruthy();
		await waitFor(() => {
			expect(apiGetMock).toHaveBeenCalledWith("/api/sessions/sess-1/messages");
		});
		await waitFor(() => {
			expect(setMessagesMock).toHaveBeenCalledWith("sess-1", [
				{ message: { role: "user", content: "指令" } },
			]);
		});
		await waitFor(() => {
			expect(screen.getByTestId("message-list-mock").textContent).toBe("sess-1");
		});
	});

	test("header 显示执行角色和使用模型", () => {
		schedulerState.records = [
			{
				id: "r1",
				taskId: "t1",
				taskName: "日报推送",
				status: "success",
				startedAt: 1750000000000,
				durationMs: 34000,
				agentId: "小助手",
				model: "deepseek/deepseek-v4-flash",
			},
		];
		render(<ExecutionDetailView />);
		expect(screen.getByText(/小助手/)).toBeTruthy();
		expect(screen.getByText(/deepseek\/deepseek-v4-flash/)).toBeTruthy();
	});

	test("返回按钮触发 closeRecordDetail", () => {
		apiGetMock.mockResolvedValueOnce({ messages: [] });
		render(<ExecutionDetailView />);
		fireEvent.click(screen.getByTestId("execution-detail-back"));
		expect(closeRecordDetailMock).toHaveBeenCalledTimes(1);
	});

	test("返回按钮在 header 右端（不在标题左侧），且是带图标的文字按钮", () => {
		apiGetMock.mockResolvedValueOnce({ messages: [] });
		render(<ExecutionDetailView />);
		const back = screen.getByTestId("execution-detail-back");
		const header = back.parentElement!;
		// 标题区先出现，返回按钮是 header 的最后一个子节点 → flex 行里靠右
		expect(header.firstElementChild).not.toBe(back);
		expect(header.lastElementChild).toBe(back);
		// 美化：用 SVG 图标而非裸「←」字符
		expect(back.querySelector("svg")).toBeTruthy();
		expect(back.textContent).toContain("返回");
		expect(back.textContent).not.toContain("←");
	});

	test("无 sessionId（旧记录/会话创建前失败）：不拉接口，显示空态与错误摘要", async () => {
		schedulerState.records = [
			{
				id: "r1",
				taskId: "t1",
				taskName: "失败任务",
				status: "failed",
				startedAt: 1750000000000,
				error: "无可用的模型供应商",
			},
		];
		render(<ExecutionDetailView />);
		expect(screen.getByText(/该记录无执行过程/)).toBeTruthy();
		await new Promise((r) => setTimeout(r, 20));
		expect(apiGetMock).not.toHaveBeenCalled();
		expect(screen.getByText(/无可用的模型供应商/)).toBeTruthy();
	});

	test("有 sessionId 时显示共享会话提示条", async () => {
		apiGetMock.mockResolvedValueOnce({ messages: [] });
		render(<ExecutionDetailView />);
		const notice = screen.getByTestId("shared-session-notice");
		expect(notice.textContent).toContain(
			"该执行属于本任务的共享会话，下方显示的是包含此前执行轮次的完整对话。",
		);
	});

	test("关闭继承的任务：有 sessionId 也不显示共享会话提示条", async () => {
		apiGetMock.mockResolvedValueOnce({ messages: [] });
		schedulerState.tasks = [{ id: "t1", inheritContext: false }];
		render(<ExecutionDetailView />);
		expect(screen.queryByTestId("shared-session-notice")).toBeNull();
	});

	test("任务未设置 inheritContext（默认关）：有 sessionId 也不显示共享会话提示条", async () => {
		apiGetMock.mockResolvedValueOnce({ messages: [] });
		schedulerState.tasks = [{ id: "t1" }];
		render(<ExecutionDetailView />);
		expect(screen.queryByTestId("shared-session-notice")).toBeNull();
	});

	test("找不到对应任务（存量旧记录）：不显示共享会话提示条", async () => {
		apiGetMock.mockResolvedValueOnce({ messages: [] });
		schedulerState.tasks = [];
		render(<ExecutionDetailView />);
		expect(screen.queryByTestId("shared-session-notice")).toBeNull();
	});

	test("失败记录且继承开：失败错误旁显示上下文过长引导", async () => {
		schedulerState.records = [
			{
				id: "r1",
				taskId: "t1",
				taskName: "日报推送",
				status: "failed",
				startedAt: 1750000000000,
				sessionId: "sess-1",
				error: "上下文超限",
			},
		];
		apiGetMock.mockResolvedValueOnce({ messages: [] });
		render(<ExecutionDetailView />);
		expect(screen.getByTestId("context-limit-hint").textContent).toContain(
			"若因上下文过长失败，可先清空本任务上下文再重试",
		);
	});

	test("失败记录但继承关：不显示上下文过长引导", async () => {
		schedulerState.records = [
			{
				id: "r1",
				taskId: "t1",
				taskName: "日报推送",
				status: "failed",
				startedAt: 1750000000000,
				sessionId: "sess-1",
				error: "上下文超限",
			},
		];
		schedulerState.tasks = [{ id: "t1", inheritContext: false }];
		apiGetMock.mockResolvedValueOnce({ messages: [] });
		render(<ExecutionDetailView />);
		expect(screen.queryByTestId("context-limit-hint")).toBeNull();
	});

	test("成功记录：不显示上下文过长引导", () => {
		schedulerState.tasks = [{ id: "t1", inheritContext: true }];
		apiGetMock.mockResolvedValueOnce({ messages: [] });
		render(<ExecutionDetailView />);
		expect(screen.queryByTestId("context-limit-hint")).toBeNull();
	});

	test("无 sessionId 时不渲染共享会话提示条", () => {
		schedulerState.records = [
			{
				id: "r1",
				taskId: "t1",
				taskName: "失败任务",
				status: "failed",
				startedAt: 1750000000000,
			},
		];
		render(<ExecutionDetailView />);
		expect(screen.queryByTestId("shared-session-notice")).toBeNull();
	});

	test("API 失败：显示错误与重试按钮，重试成功后恢复", async () => {
		apiGetMock.mockRejectedValueOnce(new Error("network down"));
		render(<ExecutionDetailView />);
		await new Promise((r) => setTimeout(r, 0));
		expect(screen.getByText(/加载失败/)).toBeTruthy();
		apiGetMock.mockResolvedValueOnce({ messages: [] });
		fireEvent.click(screen.getByTestId("execution-detail-retry"));
		await new Promise((r) => setTimeout(r, 0));
		expect(apiGetMock).toHaveBeenCalledTimes(2);
		expect(screen.queryByText(/加载失败/)).toBeNull();
	});
});
