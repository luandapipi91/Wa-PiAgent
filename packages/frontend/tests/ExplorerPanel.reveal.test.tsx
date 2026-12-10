// ExplorerPanel 外部定位测试：命令面板打开文件时，文件树要展开祖先目录并选中目标行。
import { test, expect, beforeEach, afterEach } from "bun:test";
import type { ReactElement } from "react";
import { render, screen, act, waitFor, cleanup } from "@testing-library/react";
import { VirtuosoMockContext } from "react-virtuoso";
import { ExplorerPanel } from "../src/components/ExplorerPanel";
import { _setFsTransport } from "../src/fs-client";
import { makeFakeFsTransport } from "./fs-transport";
import { useExplorerRevealStore } from "../src/store/explorer-reveal";

// 虚拟化列表在 happy-dom 无布局：用 VirtuosoMockContext 提供视口测量值才渲染行
function renderExplorer(ui: ReactElement) {
	return render(
		<VirtuosoMockContext.Provider value={{ viewportHeight: 600, itemHeight: 24 }}>
			{ui}
		</VirtuosoMockContext.Provider>,
	);
}

// 按路径响应列目录（setResponse 只按请求类型响应，定位测试要区分多层目录）
const fake = makeFakeFsTransport((e) => {
	if (e.type !== "fs:listDir") return undefined;
	const dirs: Record<string, { name: string; isDir: boolean }[]> = {
		"/proj": [{ name: "a", isDir: true }],
		"/proj/a": [{ name: "b", isDir: true }],
		"/proj/a/b": [{ name: "needle.md", isDir: false }],
	};
	return { entries: dirs[e.path as string] ?? [] };
});

beforeEach(() => {
	_setFsTransport(fake.transport);
	useExplorerRevealStore.setState({ reveal: null });
	fake.calls.length = 0;
	fake.sent.length = 0;
	fake.responses.clear();
});
afterEach(() => cleanup());

test("revealPath：祖先目录展开、目标行出现并处于选中态", async () => {
	renderExplorer(<ExplorerPanel workspaceDir="/proj" onOpenFile={() => {}} />);
	// 初始只加载根
	await waitFor(() => expect(screen.getByText("a")).toBeTruthy());

	act(() => useExplorerRevealStore.getState().revealPath("/proj/a/b/needle.md"));

	await waitFor(() => {
		const row = screen.getByText("needle.md").closest(".ep-node");
		expect(row?.getAttribute("data-selected")).toBe("true");
	});
	// 请求被消费后清空，避免重复定位
	expect(useExplorerRevealStore.getState().reveal).toBeNull();
});

test("revealPath：路径不在当前工作区内则忽略", async () => {
	renderExplorer(<ExplorerPanel workspaceDir="/proj" onOpenFile={() => {}} />);
	await waitFor(() => expect(screen.getByText("a")).toBeTruthy());

	const loaded = fake.calls.filter((c) => c.type === "fs:listDir").length;
	act(() => useExplorerRevealStore.getState().revealPath("/other/x.md"));
	await new Promise((r) => setTimeout(r, 10));

	// 不触发任何新的目录加载，请求直接丢弃
	expect(fake.calls.filter((c) => c.type === "fs:listDir").length).toBe(loaded);
	expect(useExplorerRevealStore.getState().reveal).toBeNull();
});
