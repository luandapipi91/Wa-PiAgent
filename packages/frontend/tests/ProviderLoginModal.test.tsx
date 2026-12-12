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
				"settings.provider.loginSwitchDeviceCode": "改用配对码登录",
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
	fireEvent.click(screen.getByTestId("provider-login-option-device-code"));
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

// ===== 复制按钮位置 / 反向切换 / 内核英文文案本地化 =====

test("复制配对码按钮内嵌在码框内右侧", () => {
	render(
		<ProviderLoginModal
			slug="radius"
			state={{
				...base,
				device: { userCode: "WCBB-DUTF", verificationUri: "https://radius.earendil.com/pair" },
			}}
			onAnswer={() => {}}
			onCancel={() => {}}
			onDone={() => {}}
		/>,
	);
	const code = screen.getByTestId("provider-login-device-code");
	const copy = screen.getByTestId("provider-login-copy-code");
	const row = code.parentElement!;
	expect(copy.parentElement === row).toBe(true);
	// 同一容器的子节点顺序：码在前，按钮在后；按钮绝对定位在框内右侧（不占框外空间）
	const kids = Array.from(row.children);
	expect(kids.indexOf(code)).toBeLessThan(kids.indexOf(copy));
	expect(copy.className).toContain("absolute");
});

test("浏览器授权态提供「改用配对码登录」并回调", () => {
	const onSwitch = mock(() => {});
	render(
		<ProviderLoginModal
			slug="radius"
			state={{ ...base, url: "https://radius.earendil.com/oauth/authorize?x=1" }}
			onAnswer={() => {}}
			onCancel={() => {}}
			onDone={() => {}}
			onSwitchToDeviceCode={onSwitch}
		/>,
	);
	fireEvent.click(screen.getByTestId("provider-login-switch-device-code"));
	expect(onSwitch).toHaveBeenCalledTimes(1);
});

test("内核给出的选择文案（英文）原样透传，前端不硬译", () => {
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
						{ id: "browser", label: "Sign in with browser (recommended)" },
						{
							id: "device-code",
							label: "Sign in with device code (when signing in from another device)",
						},
					],
				},
			}}
			onAnswer={() => {}}
			onCancel={() => {}}
			onDone={() => {}}
		/>,
	);
	const modal = screen.getByTestId("provider-login-modal");
	expect(modal.textContent).toContain("Sign in to Radius:");
	expect(screen.getByTestId("provider-login-option-browser").textContent).toBe(
		"Sign in with browser (recommended)",
	);
});

test("成功态（无残留 device）：autoCloseMs 后自动关闭", async () => {
	const onDone = mock(() => {});
	render(
		<ProviderLoginModal
			slug="radius"
			state={{ pending: false } as ProviderLoginState}
			onAnswer={() => {}}
			onCancel={() => {}}
			onDone={onDone}
			autoCloseMs={10}
		/>,
	);
	await new Promise((r) => setTimeout(r, 40));
	expect(onDone).toHaveBeenCalled();
});

test("device 残留时不会自动关闭（store 必须成功即清空，否则就是本次 bug）", async () => {
	const onDone = mock(() => {});
	render(
		<ProviderLoginModal
			slug="radius"
			state={{
				pending: false,
				device: {
					userCode: "AB79-ASC9",
					verificationUri: "https://radius.earendil.com/pair",
				},
			} as ProviderLoginState}
			onAnswer={() => {}}
			onCancel={() => {}}
			onDone={onDone}
			autoCloseMs={10}
		/>,
	);
	await new Promise((r) => setTimeout(r, 40));
	expect(onDone).not.toHaveBeenCalled();
});

// ===== 需求：登录成功后 5 秒自动关闭 + 授权链接自动打开系统浏览器 =====

test("成功态默认 5 秒后自动关闭（不是 1.2 秒）", () => {
	const delays: number[] = [];
	const orig = globalThis.setTimeout;
	(globalThis as any).setTimeout = (fn: any, ms?: number) => {
		delays.push(Number(ms));
		return orig(fn, 0);
	};
	try {
		render(
			<ProviderLoginModal
				slug="radius"
				state={{ pending: false } as ProviderLoginState}
				onAnswer={() => {}}
				onCancel={() => {}}
				onDone={() => {}}
			/>,
		);
	} finally {
		(globalThis as any).setTimeout = orig;
	}
	expect(delays).toContain(5000);
});

test("收到授权链接自动调用桌面 openExternal（系统浏览器）", async () => {
	const openExternal = mock((_url: string) => {});
	(window as any).waPiApp = { openExternal };
	try {
		render(
			<ProviderLoginModal
				slug="radius"
				state={{ pending: true, url: "https://example.com/auth" } as ProviderLoginState}
				onAnswer={() => {}}
				onCancel={() => {}}
				onDone={() => {}}
			/>,
		);
		await new Promise((r) => setTimeout(r, 10));
		expect(openExternal).toHaveBeenCalledWith("https://example.com/auth");
	} finally {
		delete (window as any).waPiApp;
	}
});

test("同一个授权链接重复渲染只自动打开一次", async () => {
	const openExternal = mock((_url: string) => {});
	(window as any).waPiApp = { openExternal };
	try {
		const ui = (url: string) => (
			<ProviderLoginModal
				slug="radius"
				state={{ pending: true, url } as ProviderLoginState}
				onAnswer={() => {}}
				onCancel={() => {}}
				onDone={() => {}}
			/>
		);
		const { rerender } = render(ui("https://example.com/auth"));
		rerender(ui("https://example.com/auth"));
		rerender(ui("https://example.com/auth"));
		await new Promise((r) => setTimeout(r, 10));
		expect(openExternal).toHaveBeenCalledTimes(1);
	} finally {
		delete (window as any).waPiApp;
	}
});

test("设备码的 verificationUri 也自动打开系统浏览器", async () => {
	const openExternal = mock((_url: string) => {});
	(window as any).waPiApp = { openExternal };
	try {
		render(
			<ProviderLoginModal
				slug="radius"
				state={{
					pending: true,
					device: {
						userCode: "AB79-ASC9",
						verificationUri: "https://radius.earendil.com/pair",
					},
				} as ProviderLoginState}
				onAnswer={() => {}}
				onCancel={() => {}}
				onDone={() => {}}
			/>,
		);
		await new Promise((r) => setTimeout(r, 10));
		expect(openExternal).toHaveBeenCalledWith("https://radius.earendil.com/pair");
	} finally {
		delete (window as any).waPiApp;
	}
});

test("Web 模式（无桌面桥）回退 window.open 打开授权链接", async () => {
	const opened: string[] = [];
	const origOpen = window.open;
	(window as any).open = (url: string) => {
		opened.push(url);
		return null;
	};
	try {
		render(
			<ProviderLoginModal
				slug="radius"
				state={{ pending: true, url: "https://example.com/auth" } as ProviderLoginState}
				onAnswer={() => {}}
				onCancel={() => {}}
				onDone={() => {}}
			/>,
		);
		await new Promise((r) => setTimeout(r, 10));
		expect(opened).toContain("https://example.com/auth");
	} finally {
		(window as any).open = origOpen;
	}
});

test("自动打开后保留「重新打开」按钮，点击再次打开", async () => {
	const openExternal = mock((_url: string) => {});
	(window as any).waPiApp = { openExternal };
	try {
		render(
			<ProviderLoginModal
				slug="radius"
				state={{ pending: true, url: "https://example.com/auth" } as ProviderLoginState}
				onAnswer={() => {}}
				onCancel={() => {}}
				onDone={() => {}}
			/>,
		);
		await new Promise((r) => setTimeout(r, 10));
		expect(openExternal).toHaveBeenCalledTimes(1);
		const reopen = screen.getByTestId("provider-login-reopen-link");
		fireEvent.click(reopen);
		expect(openExternal).toHaveBeenCalledTimes(2);
	} finally {
		delete (window as any).waPiApp;
	}
});
