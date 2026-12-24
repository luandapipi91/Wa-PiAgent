// ExtensionSection 修复依赖按钮：渲染/确认弹窗/进度态/成功恢复。
// 注：简报原文使用 vitest + jest-dom，但本仓库未安装 vitest，22 个既有组件测试
// 均用 bun:test + @testing-library/react（照抄 AutomationSidebar 约定，断言 toBeTruthy）。
import { describe, test, expect, beforeEach, mock } from "bun:test";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { ExtensionSection } from "../ExtensionSection";
import { useExtensionsStore } from "../../../store/extensions";
import { useToastStore } from "../../../store/toast";
import { changeLanguage } from "../../../i18n";

// mock api-client：修复走 fire-and-forget POST，结果经 SSE 事件回流 store
const postMock = mock(async (_url: string, _body?: any) => ({}));

mock.module("../../../api-client", () => ({
	api: {
		get: mock(async () => ({ packages: [] })),
		post: postMock,
		put: mock(async () => ({})),
		del: mock(async () => ({})),
	},
}));

const openSettings = () => render(<ExtensionSection />);

describe("ExtensionSection 修复依赖", () => {
	beforeEach(() => {
		cleanup();
		postMock.mock.calls.length = 0;
		useExtensionsStore.setState({
			packages: [],
			installs: {},
			upgrading: {},
			uninstalling: {},
			error: null,
			repairing: null,
		});
		useToastStore.setState({ toasts: [] });
	});

	test("渲染修复依赖按钮", () => {
		openSettings();
		expect(screen.getByTestId("ext-repair-btn")).toBeTruthy();
	});

	test("点击弹确认框，取消不发请求", () => {
		openSettings();
		fireEvent.click(screen.getByTestId("ext-repair-btn"));
		expect(screen.getByText("确认修复依赖")).toBeTruthy();
		fireEvent.click(screen.getByTestId("confirm-cancel"));
		expect(screen.queryByText("确认修复依赖")).toBeNull();
		expect(postMock.mock.calls.length).toBe(0);
	});

	test("确认后 POST /api/extensions/repair 且进入修复态（按钮禁用+进度占位）", () => {
		openSettings();
		fireEvent.click(screen.getByTestId("ext-repair-btn"));
		fireEvent.click(screen.getByTestId("confirm-ok"));
		expect(postMock).toHaveBeenCalledWith("/api/extensions/repair", {});
		// repairing="" → 按钮禁用 + 默认进度文案
		expect((screen.getByTestId("ext-repair-btn") as HTMLButtonElement).disabled).toBe(true);
		expect(screen.getByTestId("ext-repair-progress")).toBeTruthy();
	});

	test("SSE 进度行回流后显示最新进度；repair:done 后恢复并可再触发", () => {
		openSettings();
		fireEvent.click(screen.getByTestId("ext-repair-btn"));
		fireEvent.click(screen.getByTestId("confirm-ok"));
		act(() => {
			useExtensionsStore.getState().applyRepairProgress({ type: "extension:repair:progress", message: "bun install 50%" });
		});
		expect(screen.getByText("bun install 50%")).toBeTruthy();
		act(() => {
			useExtensionsStore.getState().completeRepair();
		});
		expect((screen.getByTestId("ext-repair-btn") as HTMLButtonElement).disabled).toBe(false);
		expect(screen.queryByTestId("ext-repair-progress")).toBeNull();
	});

	test("修复失败落全局 error 区", () => {
		openSettings();
		act(() => {
			useExtensionsStore.getState().setError({ type: "extension:error", name: "repair", error: "删除 node_modules 失败" });
		});
		expect(screen.getByText("删除 node_modules 失败")).toBeTruthy();
		// 失败同时必须清 repairing（按钮解禁）
		expect((screen.getByTestId("ext-repair-btn") as HTMLButtonElement).disabled).toBe(false);
	});
});

describe("内置扩展（生成速度）", () => {
	beforeEach(() => {
		cleanup();
		useExtensionsStore.setState({
			packages: [],
			installs: {},
			upgrading: {},
			uninstalling: {},
			error: null,
			repairing: null,
		});
	});

	test("未安装：显示内置扩展区块与安装按钮", () => {
		openSettings();
		expect(screen.getByTestId("ext-official-card")).toBeTruthy();
		expect(screen.getByTestId("ext-install-official")).toBeTruthy();
	});

	test("已安装：并入普通列表，不显示内置区块，也不显示 local 来源标签", () => {
		useExtensionsStore.setState({
			packages: [
				{
					name: "@wa-pi/pi-speed",
					source: "local",
					version: "1.0.0",
					description: "wa-pi 内置 · 显示生成速度与首字延迟",
					enabled: true,
				},
			],
		});
		openSettings();
		expect(screen.queryByTestId("ext-official-card")).toBeNull();
		// 标题与内置区块一致（不再显示包名），来源标签隐藏
		expect(screen.getByTestId("ext-card-@wa-pi/pi-speed")).toBeTruthy();
		expect(screen.queryByText("@wa-pi/pi-speed")).toBeNull();
		expect(screen.queryByText("local")).toBeNull();
	});

	test("未安装时点安装：调用重装接口", async () => {
		openSettings();
		await act(async () => {
			fireEvent.click(screen.getByTestId("ext-install-official"));
		});
		expect(
			postMock.mock.calls.some(
				(c) => c[0] === "/api/extensions/pispeed/reinstall",
			),
		).toBe(true);
	});
});

	test("安装中：按钮禁用并显示进度文案，完成后恢复", async () => {
		let resolvePost!: (v: {}) => void;
		postMock.mockImplementationOnce(
			() =>
				new Promise<{}>((resolve) => {
					resolvePost = resolve;
				}),
		);
		openSettings();
		fireEvent.click(screen.getByTestId("ext-install-official"));
		expect(useExtensionsStore.getState().installingPiSpeed).toBe(true);
		const btn = screen.getByTestId("ext-install-official") as HTMLButtonElement;
		expect(btn.disabled).toBe(true);
		await act(async () => {
			resolvePost({});
		});
		expect(useExtensionsStore.getState().installingPiSpeed).toBe(false);
	});

describe("内置扩展（自动化控制）", () => {
	beforeEach(() => {
		cleanup();
		postMock.mock.calls.length = 0;
		useExtensionsStore.setState({
			packages: [],
			installs: {},
			upgrading: {},
			uninstalling: {},
			error: null,
			repairing: null,
			installingCua: false,
		});
	});

	test("未安装：显示 cua 卡片与安装按钮", () => {
		openSettings();
		expect(screen.getByTestId("ext-official-card-cua")).toBeTruthy();
		expect(screen.getByTestId("ext-install-official-cua")).toBeTruthy();
	});

	test("未安装时点安装：调用 cua 重装接口，安装中按钮禁用", async () => {
		let resolvePost!: (v: {}) => void;
		postMock.mockImplementationOnce(
			() =>
				new Promise<{}>((resolve) => {
					resolvePost = resolve;
				}),
		);
		openSettings();
		fireEvent.click(screen.getByTestId("ext-install-official-cua"));
		expect(
			postMock.mock.calls.some((c) => c[0] === "/api/extensions/cua/reinstall"),
		).toBe(true);
		const btn = screen.getByTestId("ext-install-official-cua") as HTMLButtonElement;
		expect(btn.disabled).toBe(true);
		await act(async () => {
			resolvePost({});
		});
		expect((screen.getByTestId("ext-install-official-cua") as HTMLButtonElement).disabled).toBe(false);
	});

	test("已安装：并入普通列表，不显示 cua 卡片、包名、版本号与 local 标签", () => {
		useExtensionsStore.setState({
			packages: [
				{
					name: "@wa-pi/cua",
					source: "local",
					version: "1.0.0",
					description: "x",
					enabled: true,
				},
			],
		});
		openSettings();
		expect(screen.queryByTestId("ext-official-card-cua")).toBeNull();
		expect(screen.getByTestId("ext-card-@wa-pi/cua")).toBeTruthy();
		expect(screen.queryByText("@wa-pi/cua")).toBeNull();
		expect(screen.queryByText("local")).toBeNull();
		expect(screen.queryByText("v1.0.0")).toBeNull();
	});

	test("未安装卡片描述随语言切换，中英都说明 /wa-cua on 等同 guide", async () => {
		await act(async () => {
			await changeLanguage("en");
		});
		try {
			openSettings();
			const card = screen.getByTestId("ext-official-card-cua");
			expect(card.textContent).toContain("Automation control");
			expect(card.textContent).toContain("/wa-cua on|guide|auto|off");
			expect(card.textContent).toContain("on = guide");
			cleanup();
			await act(async () => {
				await changeLanguage("zh");
			});
			openSettings();
			const zhCard = screen.getByTestId("ext-official-card-cua");
			expect(zhCard.textContent).toContain("自动化控制");
			expect(zhCard.textContent).toContain("/wa-cua on|guide|auto|off");
			expect(zhCard.textContent).toContain("on 等同 guide");
		} finally {
			cleanup();
			await act(async () => {
				await changeLanguage("zh");
			});
		}
	});
});
