import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";

// 列表「测试连接」走 ProviderSection.handleTest → store.test；
// 必须把 provider.slug 传给后端，否则 kernel 按 model id 匹配会污染 baseUrl（同名模型跨 provider）。
const testProvider = mock(async () => ({ ok: true }));
const remove = mock(() => {});
const login = mock(async () => {});
const answer = mock(async () => {});
const cancel = mock(async () => {});
const logout = mock(async () => {});
const switchMethod = mock(async () => {});
const setLoginEvent = mock(() => {});

const provider = {
	id: "p1",
	name: "OpenCode Zen Go",
	slug: "opencode-go",
	baseUrl: "https://opencode.ai/zen/go",
	apiKey: "sk-test",
	api: "openai-completions",
	models: [
		{ id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 384000 },
	],
};

const state: any = {
	providers: [provider],
	authStatuses: {},
	loginStates: {},
	remove,
	test: testProvider,
	login,
	answer,
	cancel,
	logout,
	switchMethod,
	setLoginEvent,
};

const useProvidersStore = (selector?: (s: typeof state) => unknown) =>
	selector ? selector(state) : state;

mock.module("../../store/providers", () => ({ useProvidersStore }));

const { ProviderSection } = await import("./ProviderSection");

beforeEach(() => {
	testProvider.mockClear();
	remove.mockClear();
	login.mockClear();
	state.authStatuses = {};
	state.loginStates = {};
});
afterEach(() => cleanup());

test("列表测试连接：把 provider.slug 传给后端（对齐内置目录 baseUrl 解析）", async () => {
	render(<ProviderSection />);
	fireEvent.click(screen.getByText("测试连接"));
	await act(async () => {});
	expect(testProvider).toHaveBeenCalledWith({
		baseUrl: "https://opencode.ai/zen/go",
		apiKey: "sk-test",
		api: "openai-completions",
		models: [
			{ id: "deepseek-v4-flash", contextWindow: 1000000, maxTokens: 384000 },
		],
		slug: "opencode-go",
	});
});

// ===== OAuth 登录编排 =====

const oauthProvider = {
	id: "r1",
	name: "Radius",
	slug: "radius",
	baseUrl: "https://radius.pi.dev/v1",
	apiKey: "",
	api: "pi-messages",
	auth: "oauth",
	models: [{ id: "deepseek-v4.1-flash", contextWindow: 1000000, maxTokens: 131072 }],
};

test("oauth 未登录：点登录→ 调 store.login 并打开弹窗", async () => {
	state.providers = [oauthProvider];
	state.authStatuses = { radius: { provider: "radius", kind: "oauth", configured: false } };
	render(<ProviderSection />);
	fireEvent.click(screen.getByTestId("provider-login-r1"));
	await act(async () => {});
	expect(login).toHaveBeenCalledWith("radius");
	expect(screen.getByTestId("provider-login-modal")).toBeTruthy();
	state.providers = [provider];
});

test("oauth 已登录：点登出→二次确认文案包含 pi 命令行，确认后调 store.logout", async () => {
	state.providers = [oauthProvider];
	state.authStatuses = { radius: { provider: "radius", kind: "oauth", configured: true, expiresAt: Date.now() + 86_400_000 } };
	render(<ProviderSection />);
	fireEvent.click(screen.getByTestId("provider-logout-r1"));
	await act(async () => {});
	expect(screen.getByTestId("confirm-dialog").textContent).toContain("pi 命令行");
	const confirmBtn = Array.from(
		screen.getByTestId("confirm-dialog").querySelectorAll("button"),
	).find((b) => b.textContent === "登出");
	fireEvent.click(confirmBtn!);
	await act(async () => {});
	expect(logout).toHaveBeenCalledWith("radius");
	state.providers = [provider];
});

test("同预设加两次：第二张卡片用派生 slug（radius-2）读状态，不串到第一张", () => {
  const first = { ...oauthProvider, id: "r1" };
  const second = { ...oauthProvider, id: "r2" };
  state.providers = [first, second];
  state.authStatuses = {
    radius: { provider: "radius", kind: "oauth", configured: true, expiresAt: Date.now() + 86_400_000 },
    "radius-2": { provider: "radius-2", kind: "oauth", configured: false },
  };
  render(<ProviderSection />);
  // 第一张：已登录 → 有登出按钮；第二张：未登录 → 有登录按钮
  expect(screen.getByTestId("provider-logout-r1")).toBeTruthy();
  expect(screen.getByTestId("provider-login-r2")).toBeTruthy();
  state.providers = [provider];
});

// ===== 登录方式双向切换（闭环）=====

test("设备码态点「改用浏览器登录」：走 switchMethod(browser)", async () => {
  state.providers = [oauthProvider];
  state.authStatuses = { radius: { provider: "radius", kind: "oauth", configured: false } };
  state.loginStates = {
    radius: {
      pending: true,
      loginId: "l1",
      device: { userCode: "WCBB-DUTF", verificationUri: "https://radius.earendil.com/pair" },
    },
  };
  render(<ProviderSection />);
  fireEvent.click(screen.getByTestId("provider-login-r1"));
  await act(async () => {});
  fireEvent.click(screen.getByTestId("provider-login-switch-browser"));
  await act(async () => {});
  expect(switchMethod).toHaveBeenCalledWith("radius", "browser");
  state.providers = [provider];
  state.loginStates = {};
});

test("浏览器授权态点「改用配对码登录」：走 switchMethod(device-code)", async () => {
  switchMethod.mockClear();
  state.providers = [oauthProvider];
  state.authStatuses = { radius: { provider: "radius", kind: "oauth", configured: false } };
  state.loginStates = {
    radius: { pending: true, loginId: "l2", url: "https://radius.earendil.com/oauth/authorize?x=1" },
  };
  render(<ProviderSection />);
  fireEvent.click(screen.getByTestId("provider-login-r1"));
  await act(async () => {});
  fireEvent.click(screen.getByTestId("provider-login-switch-device-code"));
  await act(async () => {});
  expect(switchMethod).toHaveBeenCalledWith("radius", "device-code");
  state.providers = [provider];
  state.loginStates = {};
});
