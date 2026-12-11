import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

// 回归：远程模型目录（models-store.json 覆盖层）里混着 classifier / image 条目，
// 它们没有 maxTokens（image 连 contextWindow 都没有）。这些条目以前会一路流到
// 预设列表，点「模型 ID」下拉时 `m.maxTokens.toLocaleString()` 读到 undefined，
// 整页被 ErrorBoundary 刷成「应用发生错误」。这里用真实远程数据形状钉住渲染。
const presets = [
	{
		key: "opencode-go",
		name: "OpenCode Go",
		baseUrl: "https://opencode.ai/inference/go/anthropic",
		api: "anthropic-messages",
		models: [
			{
				id: "claude-haiku-5-5",
				contextWindow: 1000000,
				maxTokens: 128000,
				supportsVision: true,
			},
			// 真实远程目录里的 classifier：有 contextWindow，无 maxTokens
			{ id: "gemini-decision-1", contextWindow: 262144, supportsVision: false },
		],
	},
	{
		key: "radius",
		name: "Radius",
		baseUrl: "https://radius.pi.dev/v1",
		api: "pi-messages",
		supportsOAuth: true,
		models: [
			{
				id: "deepseek-v4.1-flash",
				contextWindow: 1000000,
				maxTokens: 131072,
				supportsVision: true,
			},
		],
	},
];

const apiGet = mock(async () => ({ presets }));

mock.module("../../api-client", () => ({
	api: { get: apiGet, post: mock(async () => ({})) },
	ApiError: class ApiError extends Error {},
}));

mock.module("../../store/providers", () => ({
	useProvidersStore: (selector?: (s: unknown) => unknown) => {
		const state = {
			save: mock(async () => ({})),
			test: mock(async () => ({ ok: true })),
		};
		return selector ? selector(state) : state;
	},
}));

const { ProviderForm } = await import("./ProviderForm");

afterEach(() => cleanup());

test("模型快捷下拉：预设里混入缺 maxTokens 的 classifier 条目时显示占位而不是崩", async () => {
	render(<ProviderForm onSaved={() => {}} />);
	// 等 /api/models/presets 回来
	await act(async () => {});

	fireEvent.focus(screen.getByTestId("preset-search"));
	const option = screen
		.getAllByTestId("preset-option")
		.find((el) => el.dataset.key === "opencode-go");
	expect(option).toBeDefined();
	fireEvent.mouseDown(option!);

	// 点「模型 ID」输入框 → 快捷下拉渲染整个预设模型表
	fireEvent.focus(screen.getByTestId("tag-input-field"));

	const dropdown = await screen.findByTestId("model-quick-dropdown");
	expect(dropdown.textContent).toContain("gemini-decision-1");
	// 缺字段的条目要显示占位，不能抛 TypeError
	expect(dropdown.textContent).toContain("—");
	// 正常条目照旧格式化
	expect(dropdown.textContent).toContain("128,000");
});

// ===== 接入方式（API Key / 账号登录）与 pi-messages =====

// 记录 save 入参（上面的 mock 是模块级，这里换一份带记录的实现较麻烦——
// 直接断言 UI 行为：切换接入方式后的字段可见性与保存按钮可用性）


/** 选 Radius 预设 → 该供应商支持账号登录，oauth 单选才可用 */
async function selectRadiusPreset() {
	fireEvent.focus(screen.getByTestId("preset-search"));
	const option = screen
		.getAllByTestId("preset-option")
		.find((el) => el.dataset.key === "radius");
	fireEvent.mouseDown(option!);
	await act(async () => {});
}

test("切到账号登录：API Key 输入消失，登录区块出现", async () => {
	render(<ProviderForm onSaved={() => {}} />);
	await act(async () => {});
	await selectRadiusPreset();
	expect(screen.getByTestId("field-apiKey")).toBeTruthy();
	fireEvent.click(screen.getByTestId("field-authKind-oauth"));
	expect(screen.queryByTestId("field-apiKey")).toBeNull();
	expect(screen.getByTestId("provider-auth-block")).toBeTruthy();
	fireEvent.click(screen.getByTestId("field-authKind-apikey"));
	expect(screen.getByTestId("field-apiKey")).toBeTruthy();
});

test("账号登录模式下 key 为空但模型非空 → 可以保存", async () => {
	render(<ProviderForm onSaved={() => {}} />);
	await act(async () => {});
	fireEvent.change(screen.getByTestId("field-name"), { target: { value: "Radius" } });
	fireEvent.change(screen.getByTestId("field-baseUrl"), {
		target: { value: "https://radius.pi.dev/v1" },
	});
	await selectRadiusPreset();
	fireEvent.click(screen.getByTestId("field-authKind-oauth"));
	// 添加一个模型
	fireEvent.change(screen.getByTestId("tag-input-field"), {
		target: { value: "deepseek-v4.1-flash" },
	});
	fireEvent.keyDown(screen.getByTestId("tag-input-field"), { key: "Enter" });
	const save = screen.getByTestId("provider-save-btn") as HTMLButtonElement;
	expect(save.disabled).toBe(false);
});

test("API Key 模式下 key 为空 → 保存禁用", async () => {
	render(<ProviderForm onSaved={() => {}} />);
	await act(async () => {});
	fireEvent.change(screen.getByTestId("field-name"), { target: { value: "X" } });
	fireEvent.change(screen.getByTestId("field-baseUrl"), { target: { value: "https://x" } });
	fireEvent.change(screen.getByTestId("tag-input-field"), { target: { value: "m1" } });
	fireEvent.keyDown(screen.getByTestId("tag-input-field"), { key: "Enter" });
	const save = screen.getByTestId("provider-save-btn") as HTMLButtonElement;
	expect(save.disabled).toBe(true);
});

test("API 格式可选 pi-messages", async () => {
	render(<ProviderForm onSaved={() => {}} />);
	await act(async () => {});
	expect(screen.getByTestId("field-api-pi-messages")).toBeTruthy();
});
