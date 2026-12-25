// 常驻注入开销与备注可写额度（2026-12-25）。
// 前端「还能写多少字」与 kernel 实际拼接必须共用同一套算法，这里钉住：
// - 开销按实际出现的段/标题/分隔符/检索提示行逐项相加（四段都在时等于固定常量 122）；
// - 可写字数 = min(800 − 已用, 注入剩余)，永不为负。
import { test, expect } from "bun:test";
import {
	MEMORY_INJECTION_OVERHEAD_CHARS,
	MEMORY_NOTES_MAX_CHARS,
	memoryInjectionOverhead,
	memoryInjectionRemaining,
	notesWritableChars,
} from "../src/memory";

test("四段内容都存在时，开销等于固定常量 MEMORY_INJECTION_OVERHEAD_CHARS", () => {
	expect(
		memoryInjectionOverhead({
			profile: "P",
			globalNotes: "G",
			projectSummary: "S",
			projectNotes: "N",
		}),
	).toBe(MEMORY_INJECTION_OVERHEAD_CHARS);
});

test("只有全局段时，开销不含项目标题与段间分隔", () => {
	const full = memoryInjectionOverhead({
		profile: "P",
		globalNotes: "G",
		projectSummary: "S",
		projectNotes: "N",
	});
	const globalOnly = memoryInjectionOverhead({
		profile: "P",
		globalNotes: "G",
		projectSummary: "",
		projectNotes: "",
	});
	// 少掉：项目标题 14 + 标题后换行 1 + 段内分隔 2 + 段间分隔 2 = 19
	expect(full - globalOnly).toBe(19);
});

test("没有任何内容时开销为 0（不注入、不追加检索提示行）", () => {
	expect(
		memoryInjectionOverhead({
			profile: "",
			globalNotes: "",
			projectSummary: "",
			projectNotes: "",
		}),
	).toBe(0);
});

test("memoryInjectionRemaining：注入总量剩余要扣除正文与开销（负数表示已超）", () => {
	const content = {
		profile: "P".repeat(100),
		globalNotes: "G".repeat(200),
		projectSummary: "S".repeat(300),
		projectNotes: "N".repeat(400),
	};
	// 5000 − 122 − 1000
	expect(memoryInjectionRemaining(content)).toBe(5000 - MEMORY_INJECTION_OVERHEAD_CHARS - 1000);
	expect(
		memoryInjectionRemaining({
			profile: "P".repeat(4990),
			globalNotes: "",
			projectSummary: "",
			projectNotes: "",
		}),
	).toBeLessThan(0);
});

test("notesWritableChars：800 上限与注入预算取更小者，永不为负", () => {
	// 预算宽松 → 受单段 800 约束
	expect(notesWritableChars({ used: 5, injectionRemaining: 4852 })).toBe(
		MEMORY_NOTES_MAX_CHARS - 5,
	);
	// 预算更紧 → 以预算为准
	expect(notesWritableChars({ used: 5, injectionRemaining: 560 })).toBe(560);
	// 已超上限 → 0
	expect(notesWritableChars({ used: 801, injectionRemaining: 4000 })).toBe(0);
	// 预算已耗尽 → 0
	expect(notesWritableChars({ used: 0, injectionRemaining: -5 })).toBe(0);
});
