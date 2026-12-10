// 会话正文抽取与可搜索会话判定（纯函数）。
// 只收录用户/助手的 text 内容：thinking / toolCall / toolResult / 附件都不进搜索索引。
import { test, expect } from "bun:test";
import {
	extractSearchableText,
	isSearchableSession,
	MAX_MESSAGE_CHARS,
} from "../src/session-search/extract";

test("用户消息：字符串正文原样抽取", () => {
	expect(
		extractSearchableText({ role: "user", content: "帮我打包发版", timestamp: 1 } as any),
	).toEqual({ role: "user", text: "帮我打包发版" });
});

test("用户消息：数组正文只取 text 部分，用换行连接", () => {
	const message = {
		role: "user",
		content: [
			{ type: "text", text: "a" },
			{ type: "image", data: "x", mimeType: "image/png" },
			{ type: "text", text: "b" },
		],
		timestamp: 1,
	};
	expect(extractSearchableText(message as any)).toEqual({ role: "user", text: "a\nb" });
});

test("助手消息：只取 text，不含 thinking 与 toolCall", () => {
	const message = {
		role: "assistant",
		content: [
			{ type: "text", text: "好的" },
			{ type: "thinking", thinking: "略" },
			{ type: "toolCall", id: "t1", name: "bash", arguments: { cmd: "ls" } },
		],
		model: "m",
		stopReason: "stop",
		timestamp: 1,
	};
	expect(extractSearchableText(message as any)).toEqual({ role: "assistant", text: "好的" });
});

test("toolResult 与空正文返回 null", () => {
	expect(
		extractSearchableText({
			role: "toolResult",
			toolCallId: "t1",
			toolName: "bash",
			content: [{ type: "text", text: "file1" }],
			isError: false,
			timestamp: 1,
		} as any),
	).toBeNull();
	// 助手只有 toolCall（无 text）→ 无正文可索引
	expect(
		extractSearchableText({
			role: "assistant",
			content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }],
			model: "m",
			stopReason: "toolUse",
			timestamp: 1,
		} as any),
	).toBeNull();
	// 用户空字符串 → 无正文
	expect(
		extractSearchableText({ role: "user", content: "", timestamp: 1 } as any),
	).toBeNull();
});

test("单条超过 2 万字截断", () => {
	expect(MAX_MESSAGE_CHARS).toBe(20000);
	expect(
		extractSearchableText({
			role: "user",
			content: "x".repeat(20050),
			timestamp: 1,
		} as any)!.text.length,
	).toBe(20000);
});

test("isSearchableSession：排除 im-/sched- 前缀、占位、软删", () => {
	expect(isSearchableSession({ id: "s1" } as any)).toBe(true);
	expect(isSearchableSession({ id: "im-1" } as any)).toBe(false);
	expect(isSearchableSession({ id: "sched-1" } as any)).toBe(false);
	expect(isSearchableSession({ id: "s2", placeholder: true } as any)).toBe(false);
	expect(isSearchableSession({ id: "s3", deletedAt: 1 } as any)).toBe(false);
	// source 是主判据：存量数据没有前缀时也能排除
	expect(isSearchableSession({ id: "s4", source: "im" } as any)).toBe(false);
	expect(isSearchableSession({ id: "s5", source: "scheduler" } as any)).toBe(false);
});
