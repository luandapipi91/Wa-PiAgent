// truncateMiddle 单元测试：中间截断（保留头尾、中间省略号），区别于 CSS truncate 的尾部截断
import { test, expect } from "bun:test";

import { truncateMiddle, MODEL_LABEL_MAX } from "./truncate-middle";

test("短于 max：原样返回", () => {
	expect(truncateMiddle("abc", 10)).toBe("abc");
});

test("等于 max：原样返回（不引入省略号）", () => {
	expect(truncateMiddle("abcdefghij", 10)).toBe("abcdefghij");
});

test("超过 max：保留头部 + … + 尾部（head = ceil((max-1)/2)，tail = 其余）", () => {
	// max=6：keep=5，head=3，tail=2
	expect(truncateMiddle("abcdefghijk", 6)).toBe("abc…jk");
});

test("长模型 label：厂商头部与型号尾部都可辨识", () => {
	const label = "DeepSeek/deepseek-v3.2-exp"; // 26 字符
	const out = truncateMiddle(label, 20);
	expect(out.length).toBe(20);
	expect(out.startsWith("DeepSeek/d")).toBe(true); // 头部保留厂商信息
	expect(out.endsWith("v3.2-exp")).toBe(true); // 尾部保留型号信息
	expect(out).toContain("…");
	expect(out).not.toBe(label);
});

test("max=1：只返回省略号", () => {
	expect(truncateMiddle("abcdef", 1)).toBe("…");
});

test("max=0 / 负数：防御性返回省略号", () => {
	expect(truncateMiddle("abcdef", 0)).toBe("…");
	expect(truncateMiddle("abcdef", -3)).toBe("…");
});

test("空字符串：原样返回", () => {
	expect(truncateMiddle("", 10)).toBe("");
});

test("中文文本按字符数截断（一字一长度）", () => {
	const out = truncateMiddle("这是一个特别长的中文模型名称示例", 8);
	// keep=7：head=4「这是一个」… tail=3「名称示例」的前 3？—— tail=3 取末 3 字「称示例」
	expect(out).toBe("这是一个…称示例");
});

test("MODEL_LABEL_MAX 下面板项常见 label 不被截断", () => {
	// 常见真实模型名（厂商/modelId）应 ≤ MODEL_LABEL_MAX，完整显示
	expect(MODEL_LABEL_MAX).toBeGreaterThanOrEqual(26); // "DeepSeek/deepseek-v3.2-exp"
	expect(truncateMiddle("open-design/deepseek-v4.1-flash", MODEL_LABEL_MAX)).toBe(
		"open-design/deepseek-v4.1-flash",
	);
});
