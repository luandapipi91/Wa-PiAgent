// ExplorerPanel 定位滚动测试：目标行在视口外（虚拟列表只渲染窗口内的行）时，
// 必须让 Virtuoso 按扁平下标滚动，并在目标行渲染出来后滚到视口中央。
//
// happy-dom 没有真实布局，真 Virtuoso 收到 scrollToIndex 也不会换窗口，
// 所以这里把 react-virtuoso 换成「只渲染一个窗口 + 记录 scrollToIndex」的桩：
// 桩在 scrollToIndex 后把窗口移到目标附近（模拟真实滚动效果），
// 于是组件的两段契约都能被真实验证：
// 1) 目标行未渲染 → scrollToIndex({ index, align: "center" })；
// 2) 目标行渲染后 → scrollIntoView({ block: "center" })，且该行处于选中态。
import { test, expect, mock, beforeEach, afterEach } from "bun:test";
import React from "react";

const scrollCalls: { index: number; align?: string }[] = [];

mock.module("react-virtuoso", () => {
	type StubProps = {
		data?: unknown[];
		itemContent?: (index: number, item: unknown) => React.ReactNode;
	};
	const Stub = React.forwardRef(function Stub(
		props: StubProps,
		ref: React.Ref<unknown>,
	) {
		const data = props.data ?? [];
		// 模拟虚拟列表窗口：内容多时只渲染前 25 行，滚动后换窗口
		const [range, setRange] = React.useState<[number, number]>([0, 24]);
		React.useImperativeHandle(
			ref,
			() => ({
				scrollToIndex: (opts: { index: number; align?: string }) => {
					scrollCalls.push(opts);
					setRange([Math.max(0, opts.index - 3), opts.index + 3]);
				},
			}),
			[],
		);
		return (
			<div data-testid="stub-virtuoso">
				{data.slice(range[0], range[1] + 1).map((item, i) => (
					<React.Fragment key={range[0] + i}>
						{props.itemContent?.(range[0] + i, item)}
					</React.Fragment>
				))}
			</div>
		);
	});
	return {
		Virtuoso: Stub,
		VirtuosoMockContext: React.createContext({
			viewportHeight: 600,
			itemHeight: 24,
		}),
	};
});

const { render, screen, act, waitFor, cleanup } = await import(
	"@testing-library/react"
);
const { VirtuosoMockContext } = await import("react-virtuoso");
const { ExplorerPanel } = await import("../src/components/ExplorerPanel");
const { _setFsTransport } = await import("../src/fs-client");
const { makeFakeFsTransport } = await import("./fs-transport");
const { useExplorerRevealStore } = await import("../src/store/explorer-reveal");

/** 200 个文件挂在 /proj/big 下：目标下标远超一屏（约 25 行） */
function bigDirFake() {
	return makeFakeFsTransport((e) => {
		if (e.type !== "fs:listDir") return undefined;
		if (e.path === "/proj") return { entries: [{ name: "big", isDir: true }] };
		if (e.path === "/proj/big")
			return {
				entries: Array.from({ length: 200 }, (_, i) => ({
					name: `f-${String(i).padStart(3, "0")}.md`,
					isDir: false,
				})),
			};
		return { entries: [] };
	});
}

function renderExplorer(ui: React.ReactElement) {
	return render(
		<VirtuosoMockContext.Provider value={{ viewportHeight: 600, itemHeight: 24 }}>
			{ui}
		</VirtuosoMockContext.Provider>,
	);
}

// happy-dom 没有真实布局，装 spy 断言「滚到了哪一行」
const scrolled: string[] = [];
const originalScrollIntoView = Element.prototype.scrollIntoView;

beforeEach(() => {
	_setFsTransport(bigDirFake().transport);
	useExplorerRevealStore.setState({ reveal: null });
	scrollCalls.length = 0;
	scrolled.length = 0;
	Element.prototype.scrollIntoView = function (this: Element) {
		scrolled.push((this as HTMLElement).dataset.path ?? "");
	} as typeof Element.prototype.scrollIntoView;
});
afterEach(() => {
	Element.prototype.scrollIntoView = originalScrollIntoView;
	cleanup();
});

test("revealPath：目标行在视口外时按扁平下标滚动，渲染后滚到该行", async () => {
	renderExplorer(<ExplorerPanel workspaceDir="/proj" onOpenFile={() => {}} />);
	await waitFor(() => expect(screen.getByText("big")).toBeTruthy());
	// 目标行此刻不在 DOM 里（窗口只渲染前 25 行）
	expect(screen.queryByText("f-150.md")).toBeNull();

	act(() =>
		useExplorerRevealStore.getState().revealPath("/proj/big/f-150.md"),
	);

	// 扁平下标 151（big=0，f-000=1）
	await waitFor(() =>
		expect(scrollCalls).toContainEqual({ index: 151, align: "center" }),
	);
	// 滚动换窗口后目标行进入 DOM，再被滚到视口中央
	await waitFor(() => expect(scrolled).toContain("/proj/big/f-150.md"));
	expect(
		screen
			.getByText("f-150.md")
			.closest(".ep-node")!
			.getAttribute("data-selected"),
	).toBe("true");
});

test("revealPath：目标行已渲染时不请求 Virtuoso 滚动，直接滚到该行", async () => {
	renderExplorer(<ExplorerPanel workspaceDir="/proj" onOpenFile={() => {}} />);
	await waitFor(() => expect(screen.getByText("big")).toBeTruthy());

	act(() =>
		useExplorerRevealStore.getState().revealPath("/proj/big/f-005.md"),
	);

	await waitFor(() => expect(scrolled).toContain("/proj/big/f-005.md"));
	expect(scrollCalls).toHaveLength(0);
});
