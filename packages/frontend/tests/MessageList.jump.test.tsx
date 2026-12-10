// 从面板跳转到指定消息：jumpTarget 消费、行定位、flash 高亮与兜底清理。
import { test, expect, beforeEach, mock } from "bun:test";
import { render, screen, waitFor, act } from "@testing-library/react";
import type { SessionMessage } from "@wa-pi/shared";
import { createElement, Fragment } from "react";

// MessageList 用 react-virtuoso：本文件只验证跳转/高亮逻辑，用全量渲染的简化列表。
mock.module("react-virtuoso", () => ({
	Virtuoso: (props: any) => {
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
	},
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
