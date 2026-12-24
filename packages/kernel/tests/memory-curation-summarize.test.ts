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

test("SUMMARY_PROMPT v.5：交接简报框架、只认注入的「本次预算」行、前提条件与位置逐字照抄、不写日期、硬上限 1200；旧的「时间倒叙」与自建档位表已移除", () => {
	expect(SUMMARY_PROMPT).toContain("交接简报");
	expect(SUMMARY_PROMPT).toContain("本次预算");
	expect(SUMMARY_PROMPT).toContain("写入时间");
	expect(SUMMARY_PROMPT).toContain("YYYY-MM-DD HH:mm:ss");
	expect(SUMMARY_PROMPT).toContain("不写日期");
	expect(SUMMARY_PROMPT).toContain("前提条件");
	expect(SUMMARY_PROMPT).toContain("逐字找到");
	expect(SUMMARY_PROMPT).toContain("1200");
	expect(SUMMARY_PROMPT).toContain("不超过 1200 字");
	// 条数预算由代码注入，提示词里不能再有自建的档位表（两处数字会打架）
	expect(SUMMARY_PROMPT).not.toContain("N > 40");
	// 旧版要求按时间倒叙罗列——正是「流水账」的根因，不能回来
	expect(SUMMARY_PROMPT).not.toContain("时间倒叙");
});

test("CURATION_PROMPT_VERSION 随提示词内容变更升级为 2026-12-24.5", () => {
	expect(CURATION_PROMPT_VERSION).toBe("2026-12-24.5");
});

test("getReadonlyPrompts：冻结对象只含 version/summary，两次取值一致", () => {
	const p = getReadonlyPrompts();
	expect(Object.keys(p).sort()).toEqual(["summary", "version"]);
	expect(Object.isFrozen(p)).toBe(true);
	expect(getReadonlyPrompts()).toBe(p);
	expect(p.version).toBe(CURATION_PROMPT_VERSION);
});

test("常量：窗口默认 14、上限 30、原料预算比例 0.25、缺省上下文 128000", () => {
	expect(DEFAULT_SUMMARY_WINDOW_DAYS).toBe(14);
	expect(SUMMARY_WINDOW_MAX_DAYS).toBe(30);
	expect(SUMMARY_INPUT_BUDGET_RATIO).toBe(0.25);
	expect(DEFAULT_CONTEXT_WINDOW).toBe(128_000);
});

// ── 任务 3：summarize.ts 单组摘要 ──
import {
	summarizeEntries,
	summaryBudgetChars,
	summaryBudget,
	formatEntryTime,
	buildSummaryUserPrompt,
	cleanSummaryText,
	type SummaryEntry,
} from "../src/memory/curation/summarize";
import type { CurationModelRunner } from "../src/memory/curation/model";

// ── 本次预算行（2026-12-24 R6）：代码按条数 × 密度查表，作为 user 消息最后一行注入 ──

test("summaryBudget：按条数与平均单条字数分四档；小组密料升中档，大组每主题 2 条；密料中档的预算行给容量出口", () => {
	expect(summaryBudget(4, 60)).toMatchObject({ themes: 3, perTheme: 2, total: 6 });
	expect(summaryBudget(6, 730)).toMatchObject({ themes: 4, perTheme: 3, total: 12 });
	expect(summaryBudget(15, 500)).toMatchObject({ themes: 4, perTheme: 3, total: 12 });
	expect(summaryBudget(104, 530)).toMatchObject({ themes: 5, perTheme: 2, total: 11 });
	expect(summaryBudget(1, 2000).total).toBe(12); // 1 条但 2000 字：密料升档
	expect(summaryBudget(40, 50).themes).toBe(4);
	expect(summaryBudget(41, 50).themes).toBe(5);
	for (const n of [1, 6, 15, 100]) expect(summaryBudget(n, 100).line).toContain("1200");
	// 密料中档：单条很长时每条可写到 90 字（12 × 90 = 1080 < 1200），条数不变；稀疏中档不给
	expect(summaryBudget(4, 800).line).toContain("每条要点可写到 90 字");
	expect(summaryBudget(15, 120).line).not.toContain("90 字");
	expect(summaryBudget(104, 800).line).not.toContain("90 字");
});

test("buildSummaryUserPrompt：最后一行是「## 本次预算」，数字与条数 / 密度对应", () => {
	const mk = (n: number, len: number): SummaryEntry[] =>
		Array.from({ length: n }, (_, i) => ({ id: String(i), kind: "knowledge" as const, title: "t", content: "x".repeat(len), createdAt: i + 1 }));
	const small = buildSummaryUserPrompt({ label: "全局", current: "", entries: mk(4, 60), budgetChars: 32000 });
	expect(small.text.trimEnd().endsWith(summaryBudget(4, 60).line)).toBe(true);
	expect(small.text).toContain("全文 6 条要点");
	const dense = buildSummaryUserPrompt({ label: "hackmac", current: "", entries: mk(6, 730), budgetChars: 32000 });
	expect(dense.text).toContain("全文 12 条要点");
	const big = buildSummaryUserPrompt({ label: "hlk", current: "", entries: mk(104, 500), budgetChars: 32000 });
	expect(big.text).toContain("每主题写满 2 条就换下一主题");
	expect(big.budget.total).toBe(11);
	// 预算行必须在原料之后（紧挨生成起点）
	expect(big.text.lastIndexOf("## 本次预算")).toBeGreaterThan(big.text.lastIndexOf("- [knowledge]"));
});

function fakeRunner(reply: string | (() => string)) {
	const requests: any[] = [];
	const runner: CurationModelRunner = {
		async run(req) {
			requests.push(req);
			const text = typeof reply === "function" ? reply() : reply;
			return { text, tokensIn: 10, tokensOut: 20 };
		},
	};
	return { runner, requests };
}

test("summarizeEntries ok：user 含每条正文、每条的本地时间串且倒序，after 为模型文本，before = current", async () => {
	const { runner, requests } = fakeRunner("新摘要正文");
	const entries: SummaryEntry[] = [
		{ id: "a", kind: "profile", title: "条目一", content: "偏好中文回复", createdAt: 1_000 },
		{ id: "b", kind: "knowledge", title: "条目二", content: "部署走 Actions", createdAt: 2_000 },
	];
	const out = await summarizeEntries({
		scope: "global",
		label: "全局",
		entries,
		current: "当前重点：旧摘要",
		model: runner,
		modelId: "test/model",
		contextWindow: 128_000,
	});
	expect(out.status).toBe("ok");
	expect(out.entryCount).toBe(2);
	expect(out.before).toBe("当前重点：旧摘要");
	expect(out.after).toBe("新摘要正文");
	expect(out.clipped).toBe(false);
	expect(out.droppedCount).toBe(0);
	expect(requests[0].system).toBe(SUMMARY_PROMPT);
	const user = requests[0].user;
	// 旧摘要只作参考，不能让模型沿用其结构（否则上线后旧流水账格式会自我延续）
	expect(user).toContain("不要沿用其结构");
	expect(user).not.toContain("可参考其结构");
	expect(user).toContain(formatEntryTime(2_000));
	expect(user).toContain(formatEntryTime(1_000));
	expect(user.indexOf(formatEntryTime(2_000))).toBeLessThan(user.indexOf(formatEntryTime(1_000)));
	expect(user).toContain("条目一");
	expect(user).toContain("条目二");
	expect(user).toContain("偏好中文回复");
	expect(user).toContain("部署走 Actions");
	expect(user).toContain("当前重点：旧摘要");
});

test("超限截断：模型回 1300 字 → after ≤ 1200 且以 … 结尾，clipped true", async () => {
	const segments = Array.from({ length: 13 }, (_, i) => {
		const n = i + 1;
		return `第${n}段` + "啊".repeat(100 - `第${n}段`.length - 1) + "。";
	});
	const reply = segments.join("");
	expect(reply.length).toBe(1300);
	const { runner } = fakeRunner(reply);
	const out = await summarizeEntries({
		scope: "global",
		label: "全局",
		entries: [{ id: "a", kind: "profile", title: "t", content: "c", createdAt: 1_000 }],
		current: "",
		model: runner,
		modelId: "test/model",
		contextWindow: 128_000,
	});
	expect(out.status).toBe("ok");
	expect(out.after.length).toBeLessThanOrEqual(1200);
	expect(out.after.endsWith("…")).toBe(true);
	expect(out.after).toContain("第11段");
	expect(out.clipped).toBe(true);
});

test("非纯文本输出：```json 包裹 + 前后解释 → cleanSummaryText 取中间正文", () => {
	expect(cleanSummaryText('好的，摘要如下：\n```json\n{"x":1}\n```\n以上。')).toBe('{"x":1}');
	expect(cleanSummaryText("```md\n正文\n```")).toBe("正文");
	expect(cleanSummaryText("  纯文本  ")).toBe("纯文本");
});

test("倒序 + 丢最旧：3 条各 25 000 字、预算 60 000 → text 顺序为 e3、e2（最新在前）、e1 整条不出现，droppedCount 1", () => {
	const body = (s: string) => s + "字".repeat(25_000 - s.length);
	const entries: SummaryEntry[] = [
		{ id: "1", kind: "knowledge", title: "e1标题", content: body("e1正文"), createdAt: 1 },
		{ id: "2", kind: "knowledge", title: "e2标题", content: body("e2正文"), createdAt: 2 },
		{ id: "3", kind: "knowledge", title: "e3标题", content: body("e3正文"), createdAt: 3 },
	];
	const { text, droppedCount } = buildSummaryUserPrompt({
		label: "项目一",
		current: "",
		entries,
		budgetChars: 60_000,
	});
	expect(droppedCount).toBe(1);
	expect(text.indexOf("e3正文")).toBeGreaterThanOrEqual(0);
	expect(text.indexOf("e3正文")).toBeLessThan(text.indexOf("e2正文"));
	expect(text).not.toContain("e1正文");
	expect(text).not.toContain("e1标题");
});

test("单条超预算：保留最新一条并按预算截断正文（不把原料丢空），总行宽 ≤ 预算", () => {
	const entries: SummaryEntry[] = [
		{ id: "only", kind: "profile", title: "唯一", content: "唯一正文标记" + "啊".repeat(25_000), createdAt: 1 },
	];
	const { text, droppedCount } = buildSummaryUserPrompt({ label: "全局", current: "", entries, budgetChars: 8000 });
	expect(text).toContain("唯一正文标记");
	expect(text).toContain("摘要对象：全局");
	expect(droppedCount).toBe(0);
	const lines = text.split("\n").filter((l) => l.startsWith("- ["));
	expect(lines).toHaveLength(1);
	expect(lines[0]!.length).toBeLessThanOrEqual(8000);
	expect(lines[0]!.endsWith("…")).toBe(true);
});

test("预算计入前缀/标题与当前摘要：正文之和未超但整行+当前摘要超 → 丢最旧", () => {
	const entries: SummaryEntry[] = [
		{ id: "e1", kind: "knowledge", title: "一".repeat(100), content: "x".repeat(100), createdAt: 1 },
		{ id: "e2", kind: "knowledge", title: "二".repeat(100), content: "y".repeat(100), createdAt: 2 },
	];
	const current = "旧摘要".repeat(60);
	const { text, droppedCount } = buildSummaryUserPrompt({ label: "项目 A", current, entries, budgetChars: 600 });
	expect(droppedCount).toBe(1);
	expect(text).not.toContain("一".repeat(100));
	expect(text).toContain("二".repeat(100));
	expect(text).toContain(current);
});

test("formatEntryTime：本地时区 年-月-日 时:分:秒，个位补零，与 Date 本地 getter 一致", () => {
	const ms = new Date(2026, 11, 24, 9, 5, 7).getTime(); // 本地 2026-12-24 09:05:07
	expect(formatEntryTime(ms)).toBe("2026-12-24 09:05:07");
	expect(formatEntryTime(0)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test("summaryBudgetChars：128k → 32000；32k → 8000；0 或负数 → 按 128000 算", () => {
	expect(summaryBudgetChars(128_000)).toBe(32_000);
	expect(summaryBudgetChars(32_000)).toBe(8_000);
	expect(summaryBudgetChars(0)).toBe(32_000);
	expect(summaryBudgetChars(-5)).toBe(32_000);
});

test("模型调用失败 → status failed，error 含原因，不抛", async () => {
	const runner: CurationModelRunner = {
		async run() {
			throw new Error("boom");
		},
	};
	const out = await summarizeEntries({
		scope: "project",
		label: "项目一",
		entries: [{ id: "a", kind: "knowledge", title: "t", content: "c", createdAt: 1_000 }],
		current: "旧",
		model: runner,
		modelId: "test/model",
		contextWindow: 128_000,
	});
	expect(out.status).toBe("failed");
	expect(out.error).toContain("boom");
	expect(out.before).toBe("旧");
});
