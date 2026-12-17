import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ModelProvider } from "@wa-pi/shared";

// 用真实 store（只替换 HTTP 客户端）：复现「SSE 错误帧先于受理响应到达」的真实时序。
// 弹窗的 done 判定是否定式的（!pending && !error && …），受理响应若把 error 清掉，
// 失败就会显示成「✓ 已登录」（打包版 Radius 登录事故：OAuth 流程模块加载失败被伪装成成功）。
let releaseLogin: ((v: unknown) => void) | undefined;
const api = {
	get: () => Promise.resolve({ providers: [], authStatuses: {} }),
	post: (path: string) =>
		path === "/api/providers/radius/login"
			? new Promise((r) => {
					releaseLogin = r;
				})
			: Promise.resolve({}),
	put: () => Promise.resolve({}),
	del: () => Promise.resolve({}),
	patch: () => Promise.resolve({}),
};
mock.module("../src/api-client", () => ({ api, ApiError: class extends Error {} }));

const { useProvidersStore } = await import("../src/store/providers");
const { ProviderSection } = await import("../src/components/settings/ProviderSection");

const radius: ModelProvider = {
	id: "p-radius",
	name: "Radius",
	slug: "radius",
	baseUrl: "https://radius.pi.dev/v1",
	apiKey: "",
	api: "pi-messages",
	auth: "oauth",
	models: [{ id: "deepseek-v4.1-flash", contextWindow: 1000000, maxTokens: 131072 }],
};

beforeEach(() => {
	releaseLogin = undefined;
	useProvidersStore.setState(useProvidersStore.getInitialState(), true);
	useProvidersStore.setState({
		providers: [radius],
		authStatuses: { radius: { provider: "radius", kind: "oauth", configured: false } },
	});
});
afterEach(() => cleanup());

test("登录一启动就失败（错误帧先于受理响应到达）：弹窗显示错误，而不是「已登录」", async () => {
	render(<ProviderSection />);
	fireEvent.click(screen.getByTestId("provider-login-p-radius"));
	await waitFor(() => expect(releaseLogin).toBeDefined());

	// SSE 的 error 帧先到
	act(() => {
		useProvidersStore.getState().setLoginEvent({
			type: "provider:login",
			slug: "radius",
			loginId: "l1",
			phase: "error",
			message: "Cannot find module 'radius.ts'",
		} as any);
	});
	// 受理响应后到
	await act(async () => {
		releaseLogin!({ loginId: "l1" });
	});

	const modal = screen.getByTestId("provider-login-modal");
	expect(modal.textContent).toContain("Cannot find module 'radius.ts'");
	expect(modal.textContent).not.toContain("已登录");
	// 错误态没有进度条、也没有自动关闭
	expect(screen.queryByTestId("provider-login-progress")).toBeNull();
	expect(screen.getByTestId("provider-login-modal")).toBeTruthy();
});
