// parseExpandedTask：委派任务文本 → 只读 chip 段落。数据来自持久化 tool 参数，
// 历史/异常数据可能缺字段（undefined），纯函数必须容错——否则渲染层
// 报 "Cannot read properties of undefined (reading 'matchAll')" 整页 ErrorBoundary。
import { test, expect } from "bun:test";
import { parseExpandedTask } from "../src/quick-invoke/expanded-task";

test("普通文本 → 单个 text 段；空串 → 空数组", () => {
	expect(parseExpandedTask("普通任务")).toEqual([{ type: "text", value: "普通任务" }]);
	expect(parseExpandedTask("")).toEqual([]);
});

test("/skill:x 与 #path:y 切分为技能/路径段，其余为文本段", () => {
	const segs = parseExpandedTask("用 /skill:tdd 看 #path:src/a.ts 完");
	expect(segs).toEqual([
		{ type: "text", value: "用 " },
		{ type: "skill", value: "tdd" },
		{ type: "text", value: " 看 " },
		{ type: "path", value: "src/a.ts" },
		{ type: "text", value: " 完" },
	]);
});

test("undefined / null / 非字符串（历史数据缺字段）→ 空数组，不抛 matchAll 错误", () => {
	expect(parseExpandedTask(undefined as unknown as string)).toEqual([]);
	expect(parseExpandedTask(null as unknown as string)).toEqual([]);
	expect(parseExpandedTask(123 as unknown as string)).toEqual([]);
});
