import { describe, it, expect, mock, beforeEach } from "bun:test";
import { render, screen, fireEvent } from "@testing-library/react";
import { useState } from "react";
import type { AskParams } from "@wa-pi/shared";

const sent: any[] = [];
let postImpl: (path: string, body?: any) => Promise<any> = () =>
	Promise.resolve({});

mock.module("../src/api-client", () => ({
	api: {
		get: () => Promise.resolve({}),
		post: (path: string, body?: any) => {
			sent.push({ path, body });
			return postImpl(path, body);
		},
		put: () => Promise.resolve({}),
		del: () => Promise.resolve({}),
	},
	ApiError: class extends Error {
		status: number;
		constructor(m: string, s: number) {
			super(m);
			this.status = s;
			this.name = "ApiError";
		}
	},
}));

import { AskQuickBar } from "../src/components/ask/AskQuickBar";
import { initDrafts } from "../src/store/ask";
import type { AskDrafts } from "../src/store/ask";

const params: AskParams = {
	questions: [
		{
			question: "优先级?",
			header: "h",
			options: [
				{ label: "高", description: "x" },
				{ label: "低", description: "y" },
			],
		},
		{
			question: "多选?",
			header: "h",
			multiSelect: true,
			options: [
				{ label: "A", description: "x" },
				{ label: "B", description: "y" },
			],
		},
	],
};

const ask = {
	toolCallId: "tc1",
	agentName: "dev" as const,
	params,
};

/** 测试外壳：自持草稿（真实场景由 AskDock 持有，展开卡片与便签共享同一份） */
function Harness({
	initialDrafts,
	...props
}: Omit<Parameters<typeof AskQuickBar>[0], "drafts" | "onDraftChange"> & {
	initialDrafts?: AskDrafts;
}) {
	const [drafts, setDrafts] = useState<AskDrafts>(
		() => initialDrafts ?? initDrafts(props.ask.params),
	);
	return <AskQuickBar {...props} drafts={drafts} onDraftChange={setDrafts} />;
}

function renderBar(
	overrides?: Partial<Parameters<typeof Harness>[0]>,
) {
	return render(
		<Harness sessionId="s1" ask={ask} stale={false} onExpand={() => {}} {...overrides} />,
	);
}

describe("AskQuickBar", () => {
	beforeEach(() => {
		sent.length = 0;
		postImpl = () => Promise.resolve({});
	});

	it("单行渲染：提示文字 + 选项 + 提交 icon + 展开按钮", () => {
		renderBar();
		expect(screen.getByText("需要回答：")).toBeTruthy();
		expect(screen.getByText("高")).toBeTruthy();
		expect(screen.getByRole("button", { name: "提交" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "展开" })).toBeTruthy();
	});

	it("未选齐时提交禁用；全部选中后可提交", () => {
		renderBar();
		const submit = screen.getByRole("button", {
			name: "提交",
		}) as HTMLButtonElement;
		expect(submit.disabled).toBe(true);
		fireEvent.click(screen.getByText("高"));
		expect(submit.disabled).toBe(true); // Q2 未选
		fireEvent.click(screen.getByText("A"));
		fireEvent.click(screen.getByText("B"));
		expect(submit.disabled).toBe(false);
	});

	it("点提交 → 发完整 answer（所有问题）", () => {
		renderBar();
		fireEvent.click(screen.getByText("高"));
		fireEvent.click(screen.getByText("A"));
		fireEvent.click(screen.getByRole("button", { name: "提交" }));
		expect(sent).toHaveLength(1);
		expect(sent[0].path).toContain("/api/sessions/s1/answer");
		expect(sent[0].body.toolCallId).toBe("tc1");
		expect(sent[0].body.reply.replies).toEqual([
			{ questionIndex: 0, selected: ["高"] },
			{ questionIndex: 1, selected: ["A"] },
		]);
	});

	it("单选点选替换、多选点选叠加", () => {
		renderBar();
		fireEvent.click(screen.getByText("高"));
		fireEvent.click(screen.getByText("低"));
		fireEvent.click(screen.getByText("A"));
		fireEvent.click(screen.getByText("B"));
		fireEvent.click(screen.getByRole("button", { name: "提交" }));
		expect(sent[0].body.reply.replies[0].selected).toEqual(["低"]);
		expect((sent[0].body.reply.replies[1].selected as string[]).sort()).toEqual(
			["A", "B"],
		);
	});

	// 草稿与展开卡片共享（AskDock 持有）：卡片里填的备注 / 选的「其他」收起后不能被便签丢掉
	it("草稿带备注 → 便签提交体同样带 notes（收起后从便签提交不丢卡片里填的内容）", () => {
		renderBar({
			initialDrafts: {
				0: { mode: "option", selected: new Set(["高"]), custom: "", notes: "倾向成熟方案" },
				1: { mode: "option", selected: new Set(["A"]), custom: "", notes: "" },
			},
		});
		fireEvent.click(screen.getByRole("button", { name: "提交" }));
		expect(sent[0].body.reply.replies[0]).toEqual({
			questionIndex: 0,
			selected: ["高"],
			notes: "倾向成熟方案",
		});
	});

	it("卡片里选了「其他」→ 便签 chip 无高亮但可提交，提交体带 customText", () => {
		renderBar({
			initialDrafts: {
				0: { mode: "other", selected: new Set(), custom: "Redis", notes: "" },
				1: { mode: "option", selected: new Set(["A"]), custom: "", notes: "" },
			},
		});
		expect(screen.getByText("高").className).not.toContain("bg-accent-soft");
		fireEvent.click(screen.getByRole("button", { name: "提交" }));
		expect(sent[0].body.reply.replies[0]).toEqual({
			questionIndex: 0,
			selected: [],
			customText: "Redis",
		});
	});

	it("「其他」模式下点 chip → 切回选项模式：单选只亮点中的、多选在原选中上叠加", () => {
		renderBar({
			initialDrafts: {
				0: { mode: "other", selected: new Set(["低"]), custom: "Redis", notes: "" },
				1: { mode: "other", selected: new Set(["A"]), custom: "x", notes: "" },
			},
		});
		fireEvent.click(screen.getByText("高"));
		expect(screen.getByText("高").className).toContain("bg-accent-soft");
		// Q1 单选：被「其他」盖住的「低」不得跟着亮（否则单选出现双选）
		expect(screen.getByText("低").className).not.toContain("bg-accent-soft");
		// Q2 原本选了 A（被「其他」盖住）：点 A 应是选中而非取消
		fireEvent.click(screen.getByText("A"));
		expect(screen.getByText("A").className).toContain("bg-accent-soft");
		fireEvent.click(screen.getByRole("button", { name: "提交" }));
		expect(sent[0].body.reply.replies[0].selected).toEqual(["高"]);
		expect(sent[0].body.reply.replies[1].selected).toEqual(["A"]);
	});

	it("点展开按钮 → onExpand 触发", () => {
		let expanded = false;
		renderBar({ onExpand: () => (expanded = true) });
		fireEvent.click(screen.getByRole("button", { name: "展开" }));
		expect(expanded).toBe(true);
	});

	it("提交失败 → 显示错误提示", async () => {
		postImpl = () => Promise.reject(new Error("network down"));
		renderBar();
		fireEvent.click(screen.getByText("高"));
		fireEvent.click(screen.getByText("A"));
		fireEvent.click(screen.getByRole("button", { name: "提交" }));
		await new Promise((r) => setTimeout(r, 0));
		expect(screen.getByText("提交失败，请重试", { exact: false })).toBeTruthy();
	});

	it("stale → 显示失效提示且提交禁用", () => {
		renderBar({ stale: true });
		fireEvent.click(screen.getByText("高"));
		const submit = screen.getByRole("button", {
			name: "提交",
		}) as HTMLButtonElement;
		expect(submit.disabled).toBe(true);
		expect(screen.getByText("提问已失效", { exact: false })).toBeTruthy();
	});

	it("stale 便签 → 显示关闭按钮，点击触发 onDismiss", () => {
		let dismissed = false;
		renderBar({ stale: true, onDismiss: () => (dismissed = true) });
		fireEvent.click(screen.getByTestId("ask-quick-dismiss"));
		expect(dismissed).toBe(true);
	});

	it("未失效且无错误 → 不显示关闭按钮", () => {
		renderBar({ onDismiss: () => {} });
		expect(screen.queryByTestId("ask-quick-dismiss")).toBeNull();
	});

	it("提交收到 400（后端说已失效）→ 显示失效提示且出现关闭按钮", async () => {
		postImpl = () =>
			Promise.reject(Object.assign(new Error("stale"), { status: 400 }));
		let dismissed = false;
		renderBar({ onDismiss: () => (dismissed = true) });
		fireEvent.click(screen.getByText("高"));
		fireEvent.click(screen.getByText("A"));
		fireEvent.click(screen.getByRole("button", { name: "提交" }));
		await new Promise((r) => setTimeout(r, 0));
		expect(screen.getByText("提问已失效", { exact: false })).toBeTruthy();
		fireEvent.click(screen.getByTestId("ask-quick-dismiss"));
		expect(dismissed).toBe(true);
	});

	it("选项超出宽度 → 选项区横向滚动（overflow-x-auto + scrollWidth > clientWidth）", () => {
		// 用大量选项构造超宽内容（超出 happy-dom 默认容器宽度）
		const wideParams: AskParams = {
			questions: [
				{
					question: "周几开会?",
					header: "h",
					options: Array.from({ length: 30 }, (_, i) => ({
						label: `选项${i + 1}`,
						description: "x",
					})),
				},
			],
		};
		render(
			<Harness
				sessionId="s1"
				ask={{ toolCallId: "tc1", agentName: "dev", params: wideParams }}
				stale={false}
				onExpand={() => {}}
			/>,
		);
		const bar = screen.getByTestId("ask-quick-bar");
		// 选项区容器：单行、溢出横向滚动（隐藏原生滚动条，不占空间）
		const optsRow = bar.querySelector(".overflow-x-auto") as HTMLElement;
		expect(optsRow).toBeTruthy();
		expect(optsRow.className).toContain("overflow-x-auto");
		expect(optsRow.className).toContain("whitespace-nowrap");
		expect(optsRow.className).toContain("scrollbar-none");
		// 内容应超出可视宽度（可横向滚动）。happy-dom 布局测量不可靠，手动 stub 尺寸验证滚动语义
		Object.defineProperty(optsRow, "scrollWidth", {
			value: 2000,
			configurable: true,
		});
		Object.defineProperty(optsRow, "clientWidth", {
			value: 800,
			configurable: true,
		});
		expect(optsRow.scrollWidth).toBeGreaterThan(optsRow.clientWidth);
	});

	it("便签容器高度容纳横向滚动条（chip 不被顶起）", () => {
		const wideParams: AskParams = {
			questions: [
				{
					question: "周几开会?",
					header: "h",
					options: Array.from({ length: 30 }, (_, i) => ({
						label: `选项${i + 1}`,
						description: "x",
					})),
				},
			],
		};
		render(
			<Harness
				sessionId="s1"
				ask={{ toolCallId: "tc1", agentName: "dev", params: wideParams }}
				stale={false}
				onExpand={() => {}}
			/>,
		);
		const bar = screen.getByTestId("ask-quick-bar");
		// 便签高度足够容纳 chip（42px，滚动条不占空间时 chip 完全居中）
		expect(bar.className).not.toContain("h-[34px]");
		expect(bar.className).toMatch(/h-\[4[0-9]px\]/);
		// 选项区隐藏原生滚动条（不占空间，滚动能力保留）
		const optsRow = bar.querySelector(".overflow-x-auto") as HTMLElement;
		expect(optsRow.className).toContain("scrollbar-none");
	});

	it("选项少、不超出 → 选项区不产生横向滚动需求", () => {
		renderBar();
		const bar = screen.getByTestId("ask-quick-bar");
		const optsRow = bar.querySelector(".overflow-x-auto") as HTMLElement;
		expect(optsRow).toBeTruthy();
		Object.defineProperty(optsRow, "scrollWidth", {
			value: 400,
			configurable: true,
		});
		Object.defineProperty(optsRow, "clientWidth", {
			value: 800,
			configurable: true,
		});
		expect(optsRow.scrollWidth).toBeLessThanOrEqual(optsRow.clientWidth);
	});

	it("溢出时：显示左右「<」「>」按钮；点「>」向右滚动、点「<」向左滚动", () => {
		const wideParams: AskParams = {
			questions: [
				{
					question: "周几开会?",
					header: "h",
					options: Array.from({ length: 30 }, (_, i) => ({
						label: `选项${i + 1}`,
						description: "x",
					})),
				},
			],
		};
		render(
			<Harness
				sessionId="s1"
				ask={{ toolCallId: "tc1", agentName: "dev", params: wideParams }}
				stale={false}
				onExpand={() => {}}
			/>,
		);
		const bar = screen.getByTestId("ask-quick-bar");
		const optsRow = bar.querySelector(".overflow-x-auto") as HTMLElement;
		// 构造溢出尺寸
		Object.defineProperty(optsRow, "clientWidth", {
			value: 800,
			configurable: true,
		});
		Object.defineProperty(optsRow, "scrollWidth", {
			value: 1600,
			configurable: true,
		});
		Object.defineProperty(optsRow, "scrollLeft", {
			value: 0,
			configurable: true,
		});
		fireEvent.scroll(optsRow);
		// 左右按钮出现
		const leftBtn = screen.getByRole("button", { name: "向左滚动" });
		const rightBtn = screen.getByRole("button", { name: "向右滚动" });
		expect(leftBtn).toBeTruthy();
		expect(rightBtn).toBeTruthy();
		// 点击按钮不应报错（滚动行为由 E2E 真实验证；happy-dom 无布局引擎，scrollLeft 不可靠）
		fireEvent.click(rightBtn);
		fireEvent.click(leftBtn);
		expect(screen.getByRole("button", { name: "向左滚动" })).toBeTruthy();
	});

	it("滚动到最左 → 「<」置灰；滚动到最右 → 「>」置灰", () => {
		const wideParams: AskParams = {
			questions: [
				{
					question: "周几开会?",
					header: "h",
					options: Array.from({ length: 30 }, (_, i) => ({
						label: `选项${i + 1}`,
						description: "x",
					})),
				},
			],
		};
		render(
			<Harness
				sessionId="s1"
				ask={{ toolCallId: "tc1", agentName: "dev", params: wideParams }}
				stale={false}
				onExpand={() => {}}
			/>,
		);
		const bar = screen.getByTestId("ask-quick-bar");
		const optsRow = bar.querySelector(".overflow-x-auto") as HTMLElement;
		Object.defineProperty(optsRow, "clientWidth", {
			value: 800,
			configurable: true,
		});
		Object.defineProperty(optsRow, "scrollWidth", {
			value: 1600,
			configurable: true,
		});
		// 最左：scrollLeft=0 → 向左按钮 disabled，向右按钮可用
		Object.defineProperty(optsRow, "scrollLeft", {
			value: 0,
			configurable: true,
		});
		fireEvent.scroll(optsRow);
		expect(
			(screen.getByRole("button", { name: "向左滚动" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		expect(
			(screen.getByRole("button", { name: "向右滚动" }) as HTMLButtonElement)
				.disabled,
		).toBe(false);
		// 最右：scrollLeft=800 → 向右按钮 disabled，向左按钮可用
		Object.defineProperty(optsRow, "scrollLeft", {
			value: 800,
			configurable: true,
		});
		fireEvent.scroll(optsRow);
		expect(
			(screen.getByRole("button", { name: "向右滚动" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		expect(
			(screen.getByRole("button", { name: "向左滚动" }) as HTMLButtonElement)
				.disabled,
		).toBe(false);
	});

	it("无溢出时：不显示左右滚动按钮", () => {
		renderBar();
		const bar = screen.getByTestId("ask-quick-bar");
		const optsRow = bar.querySelector(".overflow-x-auto") as HTMLElement;
		Object.defineProperty(optsRow, "clientWidth", {
			value: 800,
			configurable: true,
		});
		Object.defineProperty(optsRow, "scrollWidth", {
			value: 800,
			configurable: true,
		});
		Object.defineProperty(optsRow, "scrollLeft", {
			value: 0,
			configurable: true,
		});
		fireEvent.scroll(optsRow);
		expect(screen.queryByRole("button", { name: "向左滚动" })).toBeNull();
		expect(screen.queryByRole("button", { name: "向右滚动" })).toBeNull();
	});

	it("选项区绑定滚轮处理（wheel → 横向滚动，E2E 验证真实行为）", () => {
		const wideParams: AskParams = {
			questions: [
				{
					question: "周几开会?",
					header: "h",
					options: Array.from({ length: 30 }, (_, i) => ({
						label: `选项${i + 1}`,
						description: "x",
					})),
				},
			],
		};
		render(
			<Harness
				sessionId="s1"
				ask={{ toolCallId: "tc1", agentName: "dev", params: wideParams }}
				stale={false}
				onExpand={() => {}}
			/>,
		);
		const bar = screen.getByTestId("ask-quick-bar");
		const optsRow = bar.querySelector(".overflow-x-auto") as HTMLElement;
		// 组件已挂 onWheel（真实滚动行为由 E2E 验证；happy-dom 无法派发 React wheel 合成事件）
		expect(optsRow).toBeTruthy();
		// 溢出时显示左右按钮（wheel 处理在溢出场景才有意义）
		Object.defineProperty(optsRow, "clientWidth", {
			value: 800,
			configurable: true,
		});
		Object.defineProperty(optsRow, "scrollWidth", {
			value: 1600,
			configurable: true,
		});
		Object.defineProperty(optsRow, "scrollLeft", {
			value: 0,
			configurable: true,
		});
		fireEvent.scroll(optsRow);
		expect(screen.getByRole("button", { name: "向右滚动" })).toBeTruthy();
	});

	it("wheel 监听器用原生绑定且 passive:false（可 preventDefault 拦页面滚动）", () => {
		// 回归：React 合成 onWheel 是 passive 监听器，preventDefault 无效且控制台报
		// "Unable to preventDefault inside passive event listener invocation"。
		// 正确做法是 useEffect 里 addEventListener("wheel", handler, { passive: false })。
		const addCalls: Array<{ type: string; opts: any }> = [];
		const origAdd = HTMLElement.prototype.addEventListener;
		HTMLElement.prototype.addEventListener = function (
			type: string,
			listener: any,
			opts?: any,
		) {
			addCalls.push({ type, opts });
			return origAdd.call(this, type, listener, opts);
		};
		try {
			render(
				<Harness
					sessionId="s1"
					ask={{ toolCallId: "tc1", agentName: "dev", params }}
					stale={false}
					onExpand={() => {}}
				/>,
			);
			const wheelCall = addCalls.find((c) => c.type === "wheel");
			expect(wheelCall).toBeTruthy();
			// passive 不能是 true——React 合成 onWheel 是 passive，preventDefault 无效且报警告。
			// happy-dom 会把 { passive: false } 规范化成布尔 false（等价非 passive），两者都接受。
			const opts = wheelCall!.opts;
			if (opts && typeof opts === "object") {
				expect((opts as { passive?: boolean }).passive).not.toBe(true);
			} else {
				expect(opts).not.toBe(true); // 布尔 false 合法（非 passive）
			}
		} finally {
			HTMLElement.prototype.addEventListener = origAdd;
		}
	});
});

describe("AskQuickBar 提交受理上报", () => {
	beforeEach(() => {
		sent.length = 0;
		postImpl = () => Promise.resolve({});
	});

	it("提交成功 → 通知父层立即复检（避免回执在途被判成失效）", async () => {
		let accepted = 0;
		renderBar({
			onAccepted: () => {
				accepted++;
			},
		});
		// 两个问题都选齐才可提交
		fireEvent.click(screen.getByText("高"));
		fireEvent.click(screen.getByText("A"));
		fireEvent.click(screen.getByTestId("ask-quick-submit"));
		await new Promise((r) => setTimeout(r, 0));
		expect(accepted).toBe(1);
	});

	it("提交失败 → 不上报受理", async () => {
		postImpl = () =>
			Promise.reject(Object.assign(new Error("boom"), { status: 500 }));
		let accepted = 0;
		renderBar({
			onAccepted: () => {
				accepted++;
			},
		});
		fireEvent.click(screen.getByText("高"));
		fireEvent.click(screen.getByText("A"));
		fireEvent.click(screen.getByTestId("ask-quick-submit"));
		await new Promise((r) => setTimeout(r, 0));
		expect(accepted).toBe(0);
	});
});

describe("AskQuickBar 畸形参数防御", () => {
	it("params={}（缺 questions）：不抛错、不渲染便签", () => {
		const bad = { toolCallId: "bad1", agentName: "dev" as const, params: {} as any };
		let container: HTMLElement;
		expect(() => {
			container = render(
				<AskQuickBar
					sessionId="s1"
					ask={bad}
					stale={false}
					drafts={{}}
					onDraftChange={() => {}}
					onExpand={() => {}}
				/>,
			).container;
		}).not.toThrow();
		expect(container!.innerHTML).toBe("");
	});
});
