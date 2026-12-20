// 贴底跟随中手动展开/收起过程卡：跟随不得被打断。
//
// 用户反馈：对话停在底部跟随 AI 输出时，展开长思考卡/执行记录后「不再自动到底、卡在一半」。
// 根因：MessageList 的 200ms 跟随 interval 与 toggleViewport 的锚点回位抢视口——interval 先把
// 视口拽到展开后的新底部，锚点回位再拉回点击处；这次程序化回落落在 pointerdown 后的「用户
// 输入」窗口内，被 handleScrollerScroll 判成用户上翻 → stickBottom=false → interval/followOutput
// 全停。收起路径同理：内容收缩把 scrollTop clamp 到新底部（st === max），也不是用户上翻。
//
// 本文件覆盖 handleScrollerScroll 的 clamp 豁免（原生 scroll 事件，同 subagent-scroll 的 mock 范式）；
// 「跟随中 toggle 不接管视口」由 tests/blocks/toggleViewport.test.ts 覆盖；端到端真实点击见
// e2e/expand-while-following.spec.ts。
import { test, expect, mock, beforeEach } from "bun:test";
import { render, waitFor } from "@testing-library/react";

const scrollToIndexCalls: any[] = [];
let mockScrollerEl: HTMLElement | null = null;
mock.module("react-virtuoso", () => {
	const { forwardRef, useImperativeHandle, createElement } = require("react");
	const Virtuoso = forwardRef(function MockVirtuoso(props: any, ref: any) {
		useImperativeHandle(
			ref,
			() => ({
				scrollToIndex: (opts: any) => scrollToIndexCalls.push(opts),
			}),
			[],
		);
		const data = props.data ?? [];
		const scrollerRef = (el: HTMLElement | null) => {
			mockScrollerEl = el;
			props.scrollerRef?.(el);
		};
		return createElement(
			"div",
			{ "data-testid": "message-list", ref: scrollerRef },
			data.map((item: any, i: number) => props.itemContent(i, item)),
		);
	});
	return { Virtuoso };
});

mock.module("../src/api-client", () => ({
	api: {
		get: () => Promise.resolve(null),
		post: () => Promise.resolve({}),
		put: () => Promise.resolve({}),
		del: () => Promise.resolve({}),
	},
}));

import type { SessionMessage } from "@wa-pi/shared";
import { MessageList } from "../src/components/MessageList";
import { useSessionStore } from "../src/store/session";
import { useProjectsStore } from "../src/store/projects";
import { useProvidersStore } from "../src/store/providers";
import { useComposerPrefsStore } from "../src/store/composer-prefs";
import { useToastStore } from "../src/store/toast";

function userMsg(ts: number, text: string): SessionMessage {
	return {
		agentName: undefined,
		message: { role: "user", content: text, timestamp: ts },
	} as SessionMessage;
}
function assistantMsg(ts: number, text: string): SessionMessage {
	return {
		agentName: "dev",
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			model: "m",
			stopReason: "end_turn",
			timestamp: ts,
		},
	} as SessionMessage;
}

function setScrollerGeometry(el: HTMLElement, st: number, sh: number) {
	Object.defineProperty(el, "scrollTop", { value: st, writable: true });
	Object.defineProperty(el, "scrollHeight", { value: sh, writable: true });
	Object.defineProperty(el, "clientHeight", { value: 400, writable: true });
}

async function renderFollowing() {
	useSessionStore.setState({
		messagesBySession: {
			s1: [userMsg(1, "继续分析"), assistantMsg(2, "先看一下代码。")],
		},
		statusBySession: { s1: "thinking" },
		progressByToolCall: {},
		progressSessionByToolCall: {},
	});
	render(<MessageList sessionId="s1" />);
	await waitFor(() => expect(scrollToIndexCalls.length).toBeGreaterThan(0));
	const el = mockScrollerEl!;
	expect(el).not.toBeNull();
	// 贴底基线：st = sh - ch = 1600（先派发一次 scroll 让 handleScrollerScroll 记录基线）
	setScrollerGeometry(el, 1600, 2000);
	el.dispatchEvent(new Event("scroll", { bubbles: true }));
	await new Promise((r) => setTimeout(r, 250));
	return el;
}

beforeEach(() => {
	scrollToIndexCalls.length = 0;
	mockScrollerEl = null;
	useSessionStore.setState({
		messagesBySession: {},
		streamingBySession: {},
		statusBySession: {},
		progressByToolCall: {},
		progressSessionByToolCall: {},
		netStatusBySession: {},
	});
	useProjectsStore.setState({ sessions: [] });
	useProvidersStore.setState({ providers: [] });
	useComposerPrefsStore.setState({ bySession: {} });
	useToastStore.setState({ toasts: [] });
});

test("贴底跟随中收起卡片：内容收缩把 scrollTop clamp 到新底部，跟随不中断", async () => {
	const el = await renderFollowing();
	const countBefore = scrollToIndexCalls.length;
	expect(countBefore).toBeGreaterThan(0);

	// 用户点击卡片头部（pointerdown 刷新「用户输入」标记），随后收起 → 内容收缩 600px
	// → 浏览器把 scrollTop 从 1600 clamp 到新的 maxScrollTop=1000。
	// 这是一次「事件后仍贴底」的回落（st === max），不是用户上翻。
	el.dispatchEvent(new Event("pointerdown", { bubbles: true }));
	setScrollerGeometry(el, 1000, 1400);
	el.dispatchEvent(new Event("scroll", { bubbles: true }));

	// 修复前：有输入标记 + scrollTop 回落 → 判成用户上翻 → interval 停止（跟随死掉）
	await new Promise((r) => setTimeout(r, 600));
	expect(scrollToIndexCalls.length).toBeGreaterThan(countBefore);
	const last = scrollToIndexCalls[scrollToIndexCalls.length - 1];
	expect(last.index).toBe(1);
	expect(last.align).toBe("end");
});

test("对照：同样有输入标记，但回落后离底（真实上翻）→ 跟随停止", async () => {
	const el = await renderFollowing();
	const countBefore = scrollToIndexCalls.length;
	expect(countBefore).toBeGreaterThan(0);

	el.dispatchEvent(new Event("pointerdown", { bubbles: true }));
	setScrollerGeometry(el, 1500, 2000); // 上翻 100px，距底 100px
	el.dispatchEvent(new Event("scroll", { bubbles: true }));

	await new Promise((r) => setTimeout(r, 600));
	expect(scrollToIndexCalls.length).toBe(countBefore);
});
