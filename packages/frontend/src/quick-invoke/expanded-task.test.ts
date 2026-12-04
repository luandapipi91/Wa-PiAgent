import { describe, test, expect } from "bun:test";
import { parseExpandedTask } from "./expanded-task";

describe("parseExpandedTask", () => {
	test("识别 /skill:x 与 #path:x，其余为文本", () => {
		expect(parseExpandedTask("分析 #path:src/a.ts 并用 /skill:tdd 检查")).toEqual([
			{ type: "text", value: "分析 " },
			{ type: "path", value: "src/a.ts" },
			{ type: "text", value: " 并用 " },
			{ type: "skill", value: "tdd" },
			{ type: "text", value: " 检查" },
		]);
	});

	test("无匹配 → 单个文本段；空串 → 空数组", () => {
		expect(parseExpandedTask("纯文本")).toEqual([{ type: "text", value: "纯文本" }]);
		expect(parseExpandedTask("")).toEqual([]);
	});

	test("已知边界：锚后无空白时 \\S+ 贪婪吞并（展开产物恒以空白收尾，此形态不出现）", () => {
		expect(parseExpandedTask("前#path:a.ts后")).toEqual([
			{ type: "text", value: "前" },
			{ type: "path", value: "a.ts后" },
		]);
	});

	test("技能展开带尾空格（expandTokens 产物），尾空格归入后续文本段", () => {
		expect(parseExpandedTask("/skill:tdd 分析代码")).toEqual([
			{ type: "skill", value: "tdd" },
			{ type: "text", value: " 分析代码" },
		]);
	});
});
