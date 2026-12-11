import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ModelProvider, ProviderAuthStatus } from "@wa-pi/shared";

mock.module("../../i18n/useTranslation", () => ({
	useTranslation: () => ({
		t: (key: string, opts?: any) => {
			const dict: Record<string, string> = {
				"settings.provider.edit": "编辑",
				"settings.provider.testConnection": "测试连接",
				"settings.provider.delete": "删除",
				"settings.provider.login": "登录",
				"settings.provider.logout": "登出",
				"settings.provider.authOauth": "账号登录",
				"settings.provider.authApiKey": "API Key",
				"settings.provider.authLoggedIn": "已登录",
				"settings.provider.authNotLoggedIn": "未登录",
				"settings.provider.authExpiresInDays": `${opts?.days ?? 0} 天后到期`,
			};
			return dict[key] ?? key;
		},
	}),
}));

const { ProviderCard } = await import("./ProviderCard");

function provider(overrides: Partial<ModelProvider> = {}): ModelProvider {
	return {
		id: "r1",
		name: "Radius",
		baseUrl: "https://radius.pi.dev/v1",
		apiKey: "",
		api: "pi-messages",
		auth: "oauth",
		models: [{ id: "deepseek-v4.1-flash", contextWindow: 1000000, maxTokens: 131072 }],
		slug: "radius",
		...overrides,
	};
}

function status(overrides: Partial<ProviderAuthStatus> = {}): ProviderAuthStatus {
	return { provider: "radius", kind: "oauth", configured: false, ...overrides };
}

const noop = () => {};
afterEach(() => cleanup());

test("oauth 已登录：显示账号登录徽标 + 到期时间 + 登出按钮", () => {
	render(
		<ProviderCard
			provider={provider()}
			authStatus={status({ configured: true, expiresAt: Date.now() + 4 * 86_400_000 })}
			onEdit={noop}
			onTest={noop}
			onDelete={noop}
			onLogin={noop}
			onLogout={noop}
		/>,
	);
	const card = screen.getByTestId("provider-card-r1");
	expect(card.textContent).toContain("账号登录");
	expect(card.textContent).toContain("已登录");
	expect(card.textContent).toContain("4 天后到期");
	expect(screen.getByTestId("provider-logout-r1")).toBeTruthy();
	expect(screen.queryByTestId("provider-login-r1")).toBeNull();
});

test("oauth 未登录：显示未登录 + 登录主按钮", () => {
	const onLogin = mock(() => {});
	render(
		<ProviderCard
			provider={provider()}
			authStatus={status()}
			onEdit={noop}
			onTest={noop}
			onDelete={noop}
			onLogin={onLogin}
			onLogout={noop}
		/>,
	);
	const card = screen.getByTestId("provider-card-r1");
	expect(card.textContent).toContain("未登录");
	fireEvent.click(screen.getByTestId("provider-login-r1"));
	expect(onLogin).toHaveBeenCalledTimes(1);
});

test("api-key 供应商：显示 API Key 徽标，无登录/登出按钮", () => {
	render(
		<ProviderCard
			provider={provider({ auth: "api-key", apiKey: "sk-x", api: "openai-completions" })}
			authStatus={{ provider: "deepseek", kind: "api-key", configured: true }}
			onEdit={noop}
			onTest={noop}
			onDelete={noop}
		/>,
	);
	const card = screen.getByTestId("provider-card-r1");
	expect(card.textContent).toContain("API Key");
	expect(screen.queryByTestId("provider-login-r1")).toBeNull();
	expect(screen.queryByTestId("provider-logout-r1")).toBeNull();
});

test("点击登出触发 onLogout", () => {
	const onLogout = mock(() => {});
	render(
		<ProviderCard
			provider={provider()}
			authStatus={status({ configured: true, expiresAt: Date.now() + 86_400_000 })}
			onEdit={noop}
			onTest={noop}
			onDelete={noop}
			onLogin={noop}
			onLogout={onLogout}
		/>,
	);
	fireEvent.click(screen.getByTestId("provider-logout-r1"));
	expect(onLogout).toHaveBeenCalledTimes(1);
});
