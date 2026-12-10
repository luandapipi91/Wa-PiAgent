// 从面板跳转到指定消息：jumpTarget 消费、行定位、flash 高亮与兜底清理。
import { test, expect, beforeEach, mock } from "bun:test";
import { render, screen, waitFor, act } from "@testing-library/react";
import type { SessionMessage } from "@wa-pi/shared";
import { createElement, forwardRef, Fragment, useImperativeHandle } from "react";

// MessageList 用 react-virtuoso：本文件只验证跳转/高亮逻辑，用全量渲染的简化列表。
// forwardRef + scrollToIndex 记录：断言跳转滚动与「进会话贴底」的先后/竞争。
const scrollCalls: Array<{ index: number; align?: string }> = [];
mock.module("react-virtuoso", () => ({
	Virtuoso: forwardRef((props: any, ref: any) => {
		useImperativeHandle(ref, () => ({
			scrollToIndex: (p: { index: number; align?: string }) => {
				scrollCalls.push(p);
			},
		}));
		const { data, itemContent, computeItemKey } = props;
		return createElement(
			"div",
			{ "data-testid": "message-list" },
			data.map((vr: any, i: number) =>
				createElement(
					Fragment,
					{ key: computeItemKey ? computeItemKey(i, vr) : i },
					itemContent(i, vr),
				),
			),
		);
	}),
	VirtuosoMockContext: { Provider: ({ children }: any) => children },
}));

mock.module("../src/api-client", () => ({
	api: {
		get: () => Promise.resolve(null),
		post: () => Promise.resolve({}),
		put: () => Promise.resolve({}),
		del: () => Promise.resolve({}),
	},
}));

import { MessageList, findRowIndex } from "../src/components/MessageList";
import { VirtuosoMockContext } from "react-virtuoso";
import { useSessionStore } from "../src/store/session";
import { useProjectsStore } from "../src/store/projects";
import { useProvidersStore } from "../src/store/providers";
import { useComposerPrefsStore } from "../src/store/composer-prefs";
import { useToastStore } from "../src/store/toast";

function userMsg(text: string, timestamp: number, entryId: string): SessionMessage {
	return { message: { role: "user", content: text, timestamp, entryId } };
}

function assistantMsg(text: string, timestamp: number, entryId: string): SessionMessage {
	return {
		agentName: "product",
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			model: "pi-test",
			stopReason: "stop",
			timestamp,
			entryId,
		},
	};
}

function renderList(sessionId = "s1") {
	return render(
		<VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 60 }}>
			<MessageList sessionId={sessionId} />
		</VirtuosoMockContext.Provider>,
	);
}

beforeEach(() => {
	scrollCalls.length = 0;
	useSessionStore.setState({
		messagesBySession: {},
		streamingBySession: {},
		statusBySession: {},
		progressByToolCall: {},
		progressSessionByToolCall: {},
		netStatusBySession: {},
		jumpTarget: null,
	});
	useProjectsStore.setState({ sessions: [] });
	useProvidersStore.setState({ providers: [] });
	useComposerPrefsStore.setState({ bySession: {} });
	useToastStore.setState({ toasts: [] });
});

test("findRowIndex：按 entryId 找到消息行下标，找不到返回 -1", () => {
	const rows: any[] = [
		{
			kind: "message",
			key: "u:1",
			index: 0,
			row: { main: { message: { role: "user", content: "一", timestamp: 1, entryId: "m1" } } },
		},
		{
			kind: "message",
			key: "a:2",
			index: 1,
			row: {
				main: {
					message: {
						role: "assistant",
						content: [],
						model: "m",
						stopReason: "stop",
						timestamp: 2,
						entryId: "m2",
					},
				},
			},
		},
		{ kind: "streaming", key: "streaming:3", streaming: { message: { timestamp: 3 } } },
	];
	expect(findRowIndex(rows, "m1")).toBe(0);
	expect(findRowIndex(rows, "m2")).toBe(1);
	expect(findRowIndex(rows, "nope")).toBe(-1);
});

test("设置 jumpTarget 后：目标行带高亮类并带 data-entry-id，随后 jumpTarget 被清空", async () => {
	useSessionStore.setState({
		messagesBySession: {
			s1: [
				userMsg("一", 1, "m1"),
				assistantMsg("二", 2, "m2"),
				userMsg("三", 3, "m3"),
			],
		},
	});
	useSessionStore.getState().requestJump("s1", "m2");

	renderList();

	await waitFor(() => {
		const el = document.querySelector('[data-entry-id="m2"]');
		expect(el).toBeTruthy();
		expect(el!.classList.contains("jump-flash")).toBe(true);
	});
	expect(useSessionStore.getState().jumpTarget).toBeNull();
});

test("entryId 不在列表里：只清空 jumpTarget，不抛错", async () => {
	useSessionStore.setState({
		messagesBySession: { s1: [userMsg("一", 1, "m1")] },
	});
	useSessionStore.getState().requestJump("s1", "nope");

	renderList();

	await waitFor(() => expect(useSessionStore.getState().jumpTarget).toBeNull());
	expect(document.querySelector(".jump-flash")).toBeNull();
});

test("消息未加载时 jumpTarget 保留，加载后再执行跳转", async () => {
	useSessionStore.getState().requestJump("s1", "m2");

	renderList();
	// 消息为空：目标保留，等待历史加载
	expect(useSessionStore.getState().jumpTarget).not.toBeNull();

	act(() => {
		useSessionStore.setState({
			messagesBySession: {
				s1: [
					userMsg("一", 1, "m1"),
					assistantMsg("二", 2, "m2"),
					userMsg("三", 3, "m3"),
				],
			},
		});
	});

	await waitFor(() => {
		const el = document.querySelector('[data-entry-id="m2"]');
		expect(el).toBeTruthy();
		expect(el!.classList.contains("jump-flash")).toBe(true);
	});
	await waitFor(() => expect(useSessionStore.getState().jumpTarget).toBeNull());
	expect(screen.getByText("二")).toBeTruthy();
});

test("同回合多条 assistant 折叠成一行：按后续消息的 entryId 也能定位并高亮", async () => {
	useSessionStore.setState({
		messagesBySession: {
			s1: [assistantMsg("第一段", 1, "a1"), assistantMsg("第二段", 2, "a2")],
		},
	});
	useSessionStore.getState().requestJump("s1", "a2");

	renderList();

	await waitFor(() => {
		const el = document.querySelector(".jump-flash");
		expect(el).toBeTruthy();
	});
	expect(useSessionStore.getState().jumpTarget).toBeNull();
});

test("有跳转目标时首帧不做贴底（不与跳转抢滚动）", async () => {
	useSessionStore.setState({
		messagesBySession: {
			s1: [
				userMsg("一", 1, "m1"),
				assistantMsg("二", 2, "m2"),
				userMsg("三", 3, "m3"),
			],
		},
	});
	useSessionStore.getState().requestJump("s1", "m2");

	renderList();

	await waitFor(() =>
		expect(document.querySelector(".jump-flash")).toBeTruthy(),
	);
	// 跳转滚动到目标行（align: center）
	expect(
		scrollCalls.some((c) => c.align === "center" && c.index === 1),
	).toBe(true);
	// 首帧贴底（align: end）不能发生——否则跳转后会被收敛 interval 拉回底部
	expect(scrollCalls.some((c) => c.align === "end")).toBe(false);
});
