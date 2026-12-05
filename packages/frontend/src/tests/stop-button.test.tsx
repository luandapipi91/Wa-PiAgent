// StopButton 三态测试：停止 → 停止中…（禁用）→ 超过 forceStopDelayMs 变「强行停止」（可点）→ 发强杀请求。
// 状态机断言用语言无关的 data-state；文案断言锁 zh（.env.test 的 WA_PI_LANG）。
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const postMock = mock(async (_url: string, _body?: unknown) => ({ ok: true }));
mock.module("../api-client", () => ({
	api: {
		get: async () => ({}),
		post: postMock,
		put: async () => ({}),
		del: async () => ({}),
	},
}));

import { StopButton } from "../components/StopButton";

const base = { sessionId: "s-1", projectId: "p-1", agentName: "dev" };
const stopBtn = () => screen.getByTestId("btn-stop") as HTMLButtonElement;

beforeEach(() => postMock.mockClear());
afterEach(cleanup);

test("isRunning=false 不渲染任何按钮", () => {
	render(<StopButton {...base} isRunning={false} />);
	expect(screen.queryByTestId("btn-stop")).toBeNull();
});

test("点停止 → 「停止中…」且禁用，POST …/abort 一次", async () => {
	render(<StopButton {...base} isRunning />);
	expect(stopBtn().dataset.state).toBe("idle");
	expect(stopBtn().textContent).toBe("停止");
	fireEvent.click(stopBtn());
	expect(stopBtn().dataset.state).toBe("stopping");
	expect(stopBtn().textContent).toBe("停止中…");
	expect(stopBtn().disabled).toBe(true);
	await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
	expect(postMock.mock.calls[0]![0]).toContain("/api/agents/p-1/s-1/abort");
});

test("停止中超过 forceStopDelayMs → 按钮变「强行停止」且可点，不额外发请求", async () => {
	render(<StopButton {...base} isRunning forceStopDelayMs={30} />);
	fireEvent.click(stopBtn());
	expect(stopBtn().dataset.state).toBe("stopping");
	await waitFor(() => expect(stopBtn().dataset.state).toBe("force"));
	expect(stopBtn().textContent).toBe("强行停止");
	expect(stopBtn().disabled).toBe(false);
	// 仍是同一次停止：强杀前未再发请求
	expect(postMock).toHaveBeenCalledTimes(1);
});

test("点「强行停止」→ POST …/force-stop", async () => {
	render(<StopButton {...base} isRunning forceStopDelayMs={30} />);
	fireEvent.click(stopBtn());
	await waitFor(() => expect(stopBtn().dataset.state).toBe("force"));
	fireEvent.click(stopBtn());
	await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
	expect(postMock.mock.calls[1]![0]).toContain("/api/agents/p-1/s-1/force-stop");
	expect(stopBtn().dataset.state).toBe("force");
});

test("isRunning 变 false → 状态复位；再次运行时从「停止」重新开始", async () => {
	const { rerender } = render(<StopButton {...base} isRunning forceStopDelayMs={30} />);
	fireEvent.click(stopBtn());
	await waitFor(() => expect(stopBtn().dataset.state).toBe("force"));
	rerender(<StopButton {...base} isRunning={false} forceStopDelayMs={30} />);
	expect(screen.queryByTestId("btn-stop")).toBeNull();
	rerender(<StopButton {...base} isRunning forceStopDelayMs={30} />);
	expect(stopBtn().dataset.state).toBe("idle");
	expect(stopBtn().textContent).toBe("停止");
});
