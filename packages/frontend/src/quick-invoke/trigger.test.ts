// detectTrigger 触发检测纯函数测试：
// 函数式 chip token（@use-mcp(...) / @im-push-to(ch,ct)）不算 @ 智能体触发——
// 否则 chip 尾空格被删/编辑后，token 会被误判为「@ 查询词」弹出智能体面板。
import { describe, expect, test } from "bun:test";
import { detectTrigger } from "./trigger";

describe("函数式 token 不触发 @ 智能体检测", () => {
	test("整框只有 @use-mcp chip（尾空格被删）→ 不触发 agent", () => {
		expect(detectTrigger("@use-mcp(yunxiao)")).toBeNull();
	});

	test("多台 chip 尾空格被删 → 不触发 agent", () => {
		expect(detectTrigger("@use-mcp(yunxiao) @use-mcp(Context7)")).toBeNull();
	});

	test("@im-push-to chip → 不触发 agent", () => {
		expect(detectTrigger("@im-push-to(ch_wecom,ct_u1)")).toBeNull();
	});

	test("chip 后真实输入 @ → 仍触发 agent（委派选择器照常）", () => {
		const r = detectTrigger("@use-mcp(yunxiao) @");
		expect(r?.type).toBe("agent");
		expect(r?.query).toBe("");
	});

	test("chip 后输入 @exp → agent query 正常捕获", () => {
		const r = detectTrigger("@use-mcp(yunxiao) @exp");
		expect(r?.type).toBe("agent");
		expect(r?.query).toBe("exp");
	});

	test("普通文本中的 @ 不因 token 移除而误判（email 形态仍不触发）", () => {
		expect(detectTrigger("邮件 email@test.com 里的 @use-mcp(yunxiao) chip")).toBeNull();
	});

	test("既有触发不回归：@exp / /cmd / #file / $skill 照常", () => {
		expect(detectTrigger("@exp")?.type).toBe("agent");
		expect(detectTrigger("/cmd")?.type).toBe("command");
		expect(detectTrigger("#file")?.type).toBe("file");
		expect(detectTrigger("$skill")?.type).toBe("skill");
	});
});
