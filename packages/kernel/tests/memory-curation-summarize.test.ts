import { test, expect } from "bun:test";
import {
	SUMMARY_PROMPT,
	getReadonlyPrompts,
	CURATION_PROMPT_VERSION,
} from "../src/memory/curation/prompts";
import {
	DEFAULT_SUMMARY_WINDOW_DAYS,
	SUMMARY_WINDOW_MAX_DAYS,
	SUMMARY_INPUT_BUDGET_RATIO,
	DEFAULT_CONTEXT_WINDOW,
} from "../src/memory/curation/constants";

// ── 任务 2：二次摘要提示词与常量 ──

test("SUMMARY_PROMPT：要求纯文本、按时间倒叙、目标约 800 字上限 1200，不含 JSON 指令", () => {
	expect(SUMMARY_PROMPT).toContain("时间倒叙");
	expect(SUMMARY_PROMPT).toContain("写入时间");
	expect(SUMMARY_PROMPT).toContain("YYYY-MM-DD HH:mm:ss");
	expect(SUMMARY_PROMPT).toContain("只输出摘要正文");
	expect(SUMMARY_PROMPT).toContain("不要输出 JSON");
	expect(SUMMARY_PROMPT).toContain("800");
	expect(SUMMARY_PROMPT).toContain("1200");
});

test("getReadonlyPrompts：冻结对象只含 version/summary，两次取值一致", () => {
	const p = getReadonlyPrompts();
	expect(Object.keys(p).sort()).toEqual(["summary", "version"]);
	expect(Object.isFrozen(p)).toBe(true);
	expect(getReadonlyPrompts()).toBe(p);
	expect(p.version).toBe(CURATION_PROMPT_VERSION);
});

test("常量：窗口默认 7、上限 30、原料预算比例 0.25、缺省上下文 128000", () => {
	expect(DEFAULT_SUMMARY_WINDOW_DAYS).toBe(7);
	expect(SUMMARY_WINDOW_MAX_DAYS).toBe(30);
	expect(SUMMARY_INPUT_BUDGET_RATIO).toBe(0.25);
	expect(DEFAULT_CONTEXT_WINDOW).toBe(128_000);
});
