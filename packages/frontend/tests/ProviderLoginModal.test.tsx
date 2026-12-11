import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ProviderLoginState } from "../src/store/providers";

mock.module("../src/i18n/useTranslation", () => ({
	useTranslation: () => ({
		t: (key: string, opts?: any) => {
			const dict: Record<string, string> = {
				"settings.provider.loginTitle": "登录",
				"settings.provider.loginWaiting": "等待授权…",
				"settings.provider.loginCancel": "取消",
				"settings.provider.loginCopyCode": "复制配对码",
				"settings.provider.loginOpenLink": "打开链接",
				"settings.provider.loginClose": "关闭",
				"settings.provider.loginSwitchBrowser": "改用浏览器登录",
				"settings.provider.loginPasteHint": "粘贴回调地址",
				"settings.provider.loginContinue": "继续",
				"common.cancel": "取消",
				"common.close": "关闭",
			};
			return dict[key] ?? key;
		},
	}),
}));

const { ProviderLoginModal } = await import("../src/components/settings/ProviderLoginModal");

afterEach(() => cleanup());

const base = { pending: true } as ProviderLoginState;

test("prompt select：渲染选项，点击回调 onAnswer", () => {
	const onAnswer = mock(() => {});
	render(
		<ProviderLoginModal
			slug="radius"
			state={{
				...base,
				prompt: {
					promptId: "p-1",
					kind: "select",
					message: "Sign in to Radius:",
					options: [
						{ id: "browser", label: "浏览器登录" },
						{ id: "device-code", label: "设备码" },
					],
				},
			}}
			onAnswer={onAnswer}
			onCancel={() => {}}
			onDone={() => {}}
		/>,
	);
	const modal = screen.getByTestId("provider-login-modal");
	expect(modal.textContent).toContain("浏览器登录");
	fireEvent.click(screen.getByText("设备码"));
	expect(onAnswer).toHaveBeenCalledWith("p-1", "device-code");
});

test("device_code：显示配对码与验证地址", () => {
	render(
		<ProviderLoginModal
			slug="radius"
			state={{
				...base,
				device: {
					userCode: "U5TL-2BEA",
					verificationUri: "https://radius.earendil.com/pair",
				},
			}}
			onAnswer={() => {}}
			onCancel={() => {}}
			onDone={() => {}}
		/>,
	);
	const code = screen.getByTestId("provider-login-device-code");
	expect(code.textContent).toContain("U5TL-2BEA");
	expect(screen.getByTestId("provider-login-modal").textContent).toContain(
		"radius.earendil.com/pair",
	);
});

test("auth_url：显示链接与粘贴回调地址输入", () => {
	const onAnswer = mock(() => {});
	render(
		<ProviderLoginModal
			slug="anthropic"
			state={{ ...base, url: "https://example.com/auth", prompt: { promptId: "p-2", kind: "manual_code", message: "粘贴回调地址" } }}
			onAnswer={onAnswer}
			onCancel={() => {}}
			onDone={() => {}}
		/>,
	);
	const modal = screen.getByTestId("provider-login-modal");
	expect(modal.textContent).toContain("https://example.com/auth");
	const input = screen.getByTestId("provider-login-manual-code") as HTMLInputElement;
	fireEvent.change(input, { target: { value: "http://localhost/cb?code=1" } });
	fireEvent.click(screen.getByTestId("provider-login-manual-submit"));
	expect(onAnswer).toHaveBeenCalledWith("p-2", "http://localhost/cb?code=1");
});

test("error：显示错误文案", () => {
	render(
		<ProviderLoginModal
			slug="radius"
			state={{ ...base, pending: false, error: "登录已取消" }}
			onAnswer={() => {}}
			onCancel={() => {}}
			onDone={() => {}}
		/>,
	);
	expect(screen.getByTestId("provider-login-error").textContent).toContain("登录已取消");
});

test("取消按钮回调 onCancel", () => {
	const onCancel = mock(() => {});
	render(
		<ProviderLoginModal
			slug="radius"
			state={base}
			onAnswer={() => {}}
			onCancel={onCancel}
			onDone={() => {}}
		/>,
	);
	fireEvent.click(screen.getByTestId("provider-login-cancel"));
	expect(onCancel).toHaveBeenCalledTimes(1);
});


test("设备码态提供「改用浏览器登录」并回调", () => {
	const onSwitch = mock(() => {});
	render(
		<ProviderLoginModal
			slug="radius"
			state={{
				...base,
				device: { userCode: "U5TL-2BEA", verificationUri: "https://radius.earendil.com/pair" },
			}}
			onAnswer={() => {}}
			onCancel={() => {}}
			onDone={() => {}}
			onSwitchToBrowser={onSwitch}
		/>
	);
	fireEvent.click(screen.getByTestId("provider-login-switch-browser"));
	expect(onSwitch).toHaveBeenCalledTimes(1);
});
