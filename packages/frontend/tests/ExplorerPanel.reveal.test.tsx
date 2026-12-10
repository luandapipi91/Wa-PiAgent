// ExplorerPanel 外部定位测试：命令面板打开文件时，文件树要展开祖先目录并选中目标行。
import { test, expect, beforeEach, afterEach } from "bun:test";
import type { ReactElement } from "react";
import {
	render,
	screen,
	act,
	waitFor,
	fireEvent,
	cleanup,
} from "@testing-library/react";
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

test("revealPath：重复定位同一路径再次触发（nonce 自增）", async () => {
	renderExplorer(<ExplorerPanel workspaceDir="/proj" onOpenFile={() => {}} />);
	await waitFor(() => expect(screen.getByText("a")).toBeTruthy());

	act(() => useExplorerRevealStore.getState().revealPath("/proj/a/b/needle.md"));
	const rowOf = () => screen.getByText("needle.md").closest(".ep-node");
	await waitFor(() => expect(rowOf()).toBeTruthy());
	expect(rowOf()!.getAttribute("data-selected")).toBe("true");

	// 用户折叠 b 目录：needle.md 行消失
	fireEvent.click(screen.getByText("b"));
	await waitFor(() => expect(screen.queryByText("needle.md")).toBeNull());

	// 再次定位同一路径：请求必须重新生效（不能因路径相同被忽略）
	act(() => useExplorerRevealStore.getState().revealPath("/proj/a/b/needle.md"));
	await waitFor(() => expect(screen.getByText("needle.md")).toBeTruthy());
	expect(
		screen.getByText("needle.md").closest(".ep-node")!.getAttribute("data-selected"),
	).toBe("true");
});

test("revealPath：未设置工作目录时不发起加载、请求被忽略", async () => {
	const empty = makeFakeFsTransport(() => ({ entries: [] }));
	_setFsTransport(empty.transport);

	renderExplorer(<ExplorerPanel workspaceDir="" onOpenFile={() => {}} />);
	act(() => useExplorerRevealStore.getState().revealPath("/anything/x.md"));
	await new Promise((r) => setTimeout(r, 10));

	expect(empty.calls.filter((c) => c.type === "fs:listDir").length).toBe(0);
	expect(useExplorerRevealStore.getState().reveal).toBeNull();
});

test("revealPath：连续两次定位，后发的请求胜出", async () => {
	const racy = makeFakeFsTransport((e) => {
		if (e.type !== "fs:listDir") return undefined;
		return {
			entries: [
				{ name: "a.md", isDir: false },
				{ name: "b.md", isDir: false },
			],
		};
	});
	_setFsTransport(racy.transport);

	renderExplorer(<ExplorerPanel workspaceDir="/proj" onOpenFile={() => {}} />);
	await waitFor(() => expect(screen.getByText("a.md")).toBeTruthy());

	// 连续两次定位：最终以最后一次为准
	act(() => useExplorerRevealStore.getState().revealPath("/proj/a.md"));
	act(() => useExplorerRevealStore.getState().revealPath("/proj/b.md"));

	await waitFor(() => {
		expect(
			screen.getByText("b.md").closest(".ep-node")!.getAttribute("data-selected"),
		).toBe("true");
	});
	expect(useExplorerRevealStore.getState().reveal).toBeNull();
});

test("revealPath：定位途中切换工作区，旧任务不得写入新面板", async () => {
	let slowProj = false;
	const racy = makeFakeFsTransport((e) => {
		if (e.type !== "fs:listDir") return undefined;
		const entries =
			e.path === "/proj"
				? [{ name: "old.md", isDir: false }]
				: [{ name: "new.md", isDir: false }];
		// 只让 /proj 的根目录请求变慢：切换工作区后它会晚到
		if (e.path === "/proj" && slowProj) {
			return new Promise((r) => setTimeout(() => r({ entries }), 40));
		}
		return { entries };
	});
	_setFsTransport(racy.transport);

	const { rerender } = renderExplorer(
		<ExplorerPanel workspaceDir="/proj" onOpenFile={() => {}} />,
	);
	await waitFor(() => expect(screen.getByText("old.md")).toBeTruthy());

	slowProj = true;
	act(() => useExplorerRevealStore.getState().revealPath("/proj/old.md"));
	// 定位请求挂在旧工作区的慢响应上时切换工作区
	rerender(
		<VirtuosoMockContext.Provider value={{ viewportHeight: 600, itemHeight: 24 }}>
			<ExplorerPanel workspaceDir="/other" onOpenFile={() => {}} />
		</VirtuosoMockContext.Provider>,
	);
	await waitFor(() => expect(screen.getByText("new.md")).toBeTruthy());

	// 旧任务的慢响应回来：不得把旧工作区的树与选中写进新面板
	await new Promise((r) => setTimeout(r, 80));
	expect(screen.queryByText("old.md")).toBeNull();
	expect(
		screen.getByText("new.md").closest(".ep-node")!.getAttribute("data-selected"),
	).toBe("false");
	expect(useExplorerRevealStore.getState().reveal).toBeNull();
});
