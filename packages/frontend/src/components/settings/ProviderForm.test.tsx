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
