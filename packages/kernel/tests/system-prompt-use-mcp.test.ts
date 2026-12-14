import { expect, test } from "bun:test";
import { ensureUseMcpSegment } from "../src/system-prompt";

// 与 system-prompt-im-push.test.ts 的 ensureImPushSegment 用例对称：段序与残留剥离
test("ensureUseMcpSegment：缺失时插到 memory-policy 之前；残留 content 被剥掉", () => {
	const segs = [
		{ id: "base" },
		{ id: "memory-policy" },
		{ id: "memory-snapshot" },
	];
	const withSeg = ensureUseMcpSegment(segs as any);
	expect(withSeg.map((s) => s.id)).toEqual([
		"base",
		"use-mcp",
		"memory-policy",
		"memory-snapshot",
	]);

	const stripped = ensureUseMcpSegment([
		{ id: "use-mcp", content: "残留" },
	] as any);
	expect(stripped).toEqual([{ id: "use-mcp" }]);
});

test("ensureUseMcpSegment：无 memory-policy 时追加尾部；已存在且无 content 原样返回", () => {
	const appended = ensureUseMcpSegment([{ id: "base" }] as any);
	expect(appended.map((s) => s.id)).toEqual(["base", "use-mcp"]);

	const existing = [{ id: "base" }, { id: "use-mcp" }] as any[];
	expect(ensureUseMcpSegment(existing)).toBe(existing);
});
