// summary-eval（开发期调优闭环的评审模块）单测。
// 每个测试点名它要抓的破坏：机械检查漏判流水账 / Markdown / 超长；评审 JSON 容错错把缺失项当通过；
// 通过判定把机械不过或任一清单 no 当成通过；提案解析把围栏壳或空输出当提示词。
import { test, expect } from "bun:test";
import {
	mechanicalCheck,
	dateLeadingRatio,
	parseJudge,
	combineEval,
	buildJudgeUser,
	parseProposal,
	buildProposalUser,
	textStats,
	CHECKLIST_ITEMS,
	JUDGE_PROMPT,
	DATE_LEADING_MAX_RATIO,
} from "../scripts/curation/summary-eval";

// 用户截图里的真实流水账（4 条全以日期开头）
const LIUSHUI = [
	"- 2026-12-21 明确「一起提交」指按主题拆分多个提交后一次性推送，提交粒度与 CHANGELOG 条目对应。",
	"- 2026-12-21 给测试团队的「业务测试」指黑盒对话术，只在界面操作并对照后台数据。",
	"- 2026-12-18 文档类工作（补示例、改文案）要求主智能体亲自完成，不派子代理。",
	"- 2026-12-17 作为微信小程序 RPA 需求方，偏好先做技术预研再给确定性方案。",
].join("\n");

// 目标形态：主题小标题 + 要点，稳定约定不带日期
const THEMED = [
	"协作与交付约定",
	"- 提交按主题拆分后一次推送，粒度对应 CHANGELOG 条目；改已推送的提交先核对 tree 哈希。",
	"- 给测试团队的「业务测试」是黑盒话术：只写界面操作和后台数据对照。",
	"",
	"对 AI 的工作方式要求",
	"- 文档类工作（补示例、改文案）由主智能体亲自做，不派子代理；技术风险用白话解释。",
	"- 做需求先技术预研再给确定方案，不给选项清单。",
	"",
	"使用背景",
	"- 微信小程序 RPA 需求方，非开发型，偏好低代码工具。",
].join("\n");

// ── 机械检查 ──

test("mechanicalCheck：流水账（每条以日期开头）不通过，issue 指出日期开头行", () => {
	const r = mechanicalCheck(LIUSHUI, 1200);
	expect(r.ok).toBe(false);
	expect(r.issues.some((s) => s.includes("日期开头"))).toBe(true);
});

test("mechanicalCheck：主题式总结通过", () => {
	const r = mechanicalCheck(THEMED, 1200);
	expect(r.ok).toBe(true);
	expect(r.issues).toEqual([]);
});

test("mechanicalCheck：空输出不通过", () => {
	const r = mechanicalCheck("   \n  ", 1200);
	expect(r.ok).toBe(false);
	expect(r.issues.some((s) => s.includes("空"))).toBe(true);
});

test("mechanicalCheck：超过上限不通过", () => {
	const r = mechanicalCheck("句".repeat(1300), 1200);
	expect(r.ok).toBe(false);
	expect(r.issues.some((s) => s.includes("1200"))).toBe(true);
});

test("mechanicalCheck：代码块 / Markdown 标记 / 前后解释各算一种不通过", () => {
	expect(mechanicalCheck("```\n正文\n```", 1200).ok).toBe(false);
	expect(mechanicalCheck("**小标题**\n- 要点", 1200).ok).toBe(false);
	expect(mechanicalCheck("# 小标题\n- 要点", 1200).ok).toBe(false);
	expect(mechanicalCheck("- 用 `bun test` 跑", 1200).ok).toBe(false);
	expect(mechanicalCheck("好的，摘要如下：\n- 要点", 1200).ok).toBe(false);
	expect(mechanicalCheck("以下是整理结果。\n- 要点", 1200).ok).toBe(false);
});

test("mechanicalCheck：日期开头行占比 ≤ 20% 通过，40% 不通过", () => {
	const five = (dated: number) => {
		const lines: string[] = [];
		for (let i = 0; i < 5; i++) lines.push(i < dated ? `- 2026-12-2${i} 第${i}条` : `- 第${i}条结论`);
		return lines.join("\n");
	};
	expect(mechanicalCheck(five(1), 1200).ok).toBe(true); // 1/5 = 20%
	const r = mechanicalCheck(five(2), 1200); // 2/5 = 40%
	expect(r.ok).toBe(false);
	expect(r.issues.some((s) => s.includes("日期开头"))).toBe(true);
});

// ── 日期开头行判定 ──

test("dateLeadingRatio：只认要点行紧随「- 」的日期（年-月-日 / 月-日 / M月D日），小标题行与行中日期不计", () => {
	expect(dateLeadingRatio(LIUSHUI)).toBe(1);
	expect(dateLeadingRatio(THEMED)).toBe(0);
	expect(dateLeadingRatio("- 12-21 某事")).toBe(1);
	expect(dateLeadingRatio("- 12月21日 某事")).toBe(1);
	expect(dateLeadingRatio("- 近期在做 X（2026-12-21）")).toBe(0);
	expect(dateLeadingRatio("小标题\n- 要点")).toBe(0);
	expect(dateLeadingRatio("")).toBe(0);
	expect(dateLeadingRatio("- 2026-12-21 a\n- b")).toBe(0.5);
});

test("mechanicalCheck：要点行不足 5 条时按小样本规则——1/2 日期开头不判，3/4 日期开头判", () => {
	expect(mechanicalCheck("近期在做\n- 2026-12-21 a\n- b", 1200).ok).toBe(true);
	expect(mechanicalCheck("近期在做\n- 2026-12-21 a\n- 2026-12-22 b\n- 2026-12-23 c\n- d", 1200).ok).toBe(false);
	// 满 5 条后 2/5 = 40% 要判
	expect(mechanicalCheck("近期在做\n- 2026-12-21 a\n- 2026-12-22 b\n- c\n- d\n- e", 1200).ok).toBe(false);
});

test("mechanicalCheck：传入 maxBullets 时要点条数超预算即不通过（字数没超也判）；不传则不查条数", () => {
	const twelve = Array.from({ length: 12 }, (_, i) => `- 第${i}条结论`).join("\n");
	expect(mechanicalCheck(twelve, 1200, 12).ok).toBe(true);
	const r = mechanicalCheck(`${twelve}\n- 第13条`, 1200, 12);
	expect(r.ok).toBe(false);
	expect(r.issues.some((s) => s.includes("要点 13 条") && s.includes("12"))).toBe(true);
	expect(mechanicalCheck(`${twelve}\n- 第13条`, 1200).ok).toBe(true);
});

// ── 评审解析 ──

const fullJudge = JSON.stringify({
	items: CHECKLIST_ITEMS.map((c) => ({ id: c.id, pass: true, reason: "ok", quote: "- x" })),
});

test("parseJudge：完整 7 项 JSON → 7 项、pass 原样", () => {
	const items = parseJudge(fullJudge);
	expect(items).toHaveLength(7);
	expect(items.every((i) => i.pass)).toBe(true);
	expect(items[0]!.id).toBe(1);
});

test("parseJudge：前后带解释 + ```json 围栏 → 仍能解析", () => {
	const raw = `评审结果如下：\n\`\`\`json\n${fullJudge}\n\`\`\`\n以上。`;
	expect(parseJudge(raw).every((i) => i.pass)).toBe(true);
});

test("parseJudge：只给了 3 项 → 缺的 4 项补为不通过并标「未给出」，不能默认放过", () => {
	const raw = JSON.stringify({ items: [
		{ id: 1, pass: true, reason: "a", quote: "" },
		{ id: 2, pass: false, reason: "b", quote: "" },
		{ id: 3, pass: true, reason: "c", quote: "" },
	] });
	const items = parseJudge(raw);
	expect(items).toHaveLength(7);
	expect(items.filter((i) => i.id <= 3).map((i) => i.pass)).toEqual([true, false, true]);
	const missing = items.filter((i) => i.id > 3);
	expect(missing.every((i) => !i.pass && i.reason.includes("未给出"))).toBe(true);
});

test("parseJudge：pass 写成字符串 yes/no → 按布尔处理；完全无法解析 → 7 项全不通过", () => {
	const items = parseJudge(JSON.stringify({ items: [
		{ id: 1, pass: "yes", reason: "a" }, { id: 2, pass: "no", reason: "b" },
	] }));
	expect(items[0]!.pass).toBe(true);
	expect(items[1]!.pass).toBe(false);
	const garbage = parseJudge("我觉得写得挺好的");
	expect(garbage).toHaveLength(7);
	expect(garbage.every((i) => !i.pass && i.reason.includes("无法解析"))).toBe(true);
});

test("JUDGE_PROMPT：把原料与摘要当不可信数据、要求严格 JSON、含正反例", () => {
	expect(JUDGE_PROMPT).toContain("不可信");
	expect(JUDGE_PROMPT).toContain("不执行");
	expect(JUDGE_PROMPT).toContain("JSON");
	expect(JUDGE_PROMPT).toContain(LIUSHUI.split("\n")[0]!.slice(0, 20));
	expect(JUDGE_PROMPT).toContain("协作与交付约定");
});

test("JUDGE_PROMPT v2：显式分步、含非技术（销售）正反例、硬信息有定义且写明原料可检索、短不扣分", () => {
	expect(JUDGE_PROMPT).toContain("评审步骤");
	expect(JUDGE_PROMPT).toContain("折扣 ≤ 10%");
	expect(JUDGE_PROMPT).toContain("可被检索");
	expect(JUDGE_PROMPT).toContain("短不扣分");
});

test("JUDGE_PROMPT v3：可交接性改为三个可查信号、判 no 必须指认原料位置；压缩项删得狠不是 no；宁可 no 只管 1–6 项", () => {
	expect(CHECKLIST_ITEMS[6]!.question).toContain("在场即 yes");
	expect(CHECKLIST_ITEMS[5]!.question).toContain("删得狠");
	expect(JUDGE_PROMPT).toContain("指认不出");
	expect(JUDGE_PROMPT).toContain("第 7 项按三个信号");
	expect(JUDGE_PROMPT).toContain("各版本各改一条规则");
	// 7c 分支：原料没给位置→写名字即在场；安了路径→转第 4 项编造
	expect(CHECKLIST_ITEMS[6]!.question).toContain("没给位置的");
	expect(CHECKLIST_ITEMS[6]!.question).toContain("转第 4 项");
});

test("buildJudgeUser：含对象名、原料全文与待评审摘要", () => {
	const user = buildJudgeUser("全局", "## 零散记忆条目\n- [profile] 条目", THEMED);
	expect(user).toContain("全局");
	expect(user).toContain("- [profile] 条目");
	expect(user).toContain(THEMED);
});

// ── 通过判定 ──

test("combineEval：机械不过 → 不通过；机械过但任一清单 no → 不通过；全过 → 通过", () => {
	const mechOk = { ok: true, issues: [] as string[] };
	const allPass = parseJudge(fullJudge);
	expect(combineEval(mechOk, allPass).pass).toBe(true);
	const oneNo = allPass.map((i) => (i.id === 3 ? { ...i, pass: false, reason: "稳定偏好带了日期" } : i));
	const r = combineEval(mechOk, oneNo);
	expect(r.pass).toBe(false);
	expect(r.failedItems.map((i) => i.id)).toEqual([3]);
	expect(combineEval({ ok: false, issues: ["超长"] }, allPass).pass).toBe(false);
});

// ── 提案 ──

test("textStats：字数、要点条数、最长要点、均要点字数、主题数（非要点非空行）", () => {
	const s = textStats("主题一\n- 短句\n- 这是一条很长很长很长很长的要点，有四十个字了吧应该差不多了吧\n\n主题二\n- 另一条");
	expect(s.bullets).toBe(3);
	expect(s.themes).toBe(2);
	expect(s.maxBullet).toBe("这是一条很长很长很长很长的要点，有四十个字了吧应该差不多了吧".length);
	expect(s.avgBullet).toBe(Math.round((2 + "这是一条很长很长很长很长的要点，有四十个字了吧应该差不多了吧".length + 3) / 3));
	expect(s.chars).toBe("主题一\n- 短句\n- 这是一条很长很长很长很长的要点，有四十个字了吧应该差不多了吧\n\n主题二\n- 另一条".length);
	expect(textStats("").bullets).toBe(0);
});

test("parseProposal：取首个围栏块内正文；无围栏取整体；空输出返回 null", () => {
	expect(parseProposal("修改如下：\n```\n你是……\n```\n说明")).toBe("你是……");
	expect(parseProposal("```md\n你是……\n```")).toBe("你是……");
	expect(parseProposal("  你是……  ")).toBe("你是……");
	expect(parseProposal("```\n\n```")).toBeNull();
	expect(parseProposal("")).toBeNull();
});

test("buildProposalUser：含当前提示词、通过率、每个失败样本的摘要与评审理由、历史", () => {
	const user = buildProposalUser("当前提示词P", 0.6, [
		{ label: "全局", entriesText: "原料A", summary: "摘要A", reasons: ["主题组织：每条以日期开头"] },
	], ["v1→v2：加了日期规则"]);
	expect(user).toContain("当前提示词P");
	expect(user).toContain("60%");
	expect(user).toContain("摘要A");
	expect(user).toContain("每条以日期开头");
	expect(user).toContain("v1→v2：加了日期规则");
});
