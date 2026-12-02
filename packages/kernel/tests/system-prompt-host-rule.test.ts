// 系统提示「委派结果」处理规则（任务 6 步骤 1）：
// DEFAULT_DELEGATE_MECHANISM_PROMPT 末尾必须含逐字规则——模型见到【委派结果】
// custom 消息时视为已完成的 delegate 调用，直接续跑、不重复委派。
import { describe, expect, test } from "bun:test";
import { DEFAULT_DELEGATE_MECHANISM_PROMPT } from "../src/system-prompt";

describe("委派机制系统提示", () => {
	test("委派机制提示含「委派结果」处理规则", () => {
		expect(DEFAULT_DELEGATE_MECHANISM_PROMPT).toContain(
			"当上下文出现【委派结果】开头的消息（customType `wa-pi-delegation`）时，视为你已完成的 delegate 调用：直接基于其中的结果继续当前任务，不要对同一任务再次委派。",
		);
	});
});
