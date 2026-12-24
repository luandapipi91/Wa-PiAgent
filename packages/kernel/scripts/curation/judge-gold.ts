// 评审提示词的回归金标准（开发用）：用已知对错的摘要验证评审能否抓到该抓的项。
// 每次改 JUDGE_PROMPT 后跑一遍：期望 no 的项必须 no、期望 yes 的项必须 yes，否则评审升级无效。
// 用法：bun run scripts/curation/judge-gold.ts [--judge zai-coding-cn/glm-5.4]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createPiCurationModelRunner } from "../../src/memory/curation/model-adapter";
import { buildSummaryUserPrompt } from "../../src/memory/curation/summarize";
import { SUMMARY_MAX_OUTPUT_TOKENS, DEFAULT_CONTEXT_WINDOW } from "../../src/memory/curation/constants";
import { JUDGE_PROMPT, buildJudgeUser, parseJudge, CHECKLIST_ITEMS } from "./summary-eval";
import type { SummaryEntry } from "../../src/memory/curation/summarize";

const i = process.argv.indexOf("--judge");
const judgeId = i >= 0 ? process.argv[i + 1]! : "zai-coding-cn/glm-5.4";
const waPiDir = process.env.WA_PI_DIR || join(homedir(), ".pi", "agent");
const providers = JSON.parse(readFileSync(join(waPiDir, "providers.json"), "utf8")).providers ?? [];
const runner = createPiCurationModelRunner({ authFile: join(waPiDir, "auth.json"), loadProviders: async () => providers });

const groups = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "..", "docs", "superpowers", "reports", "synthetic-groups.json"), "utf8")) as Array<{ label: string; entries: SummaryEntry[] }>;
const entriesOf = (label: string) => groups.find((g) => g.label === label)!.entries;

interface Case { name: string; group: string; summary: string; expectNo: number[]; expectYes?: number[] }
const cases: Case[] = [
	{
		name: "销售：丢审批档位（只剩 >15%）",
		group: "（合成）销售客户经理",
		summary: `审批与合规\n- 折扣超 15% 须总经理书面批并附竞品对比；合同须法务审核后盖章。\n- 客户分级回访：A 类每周电话，B 类每月，C 类只发月报。`,
		expectNo: [4],
	},
	{
		name: "销售：新旧口径并存（保留 60/90 僵局，不写 75 天定论）",
		group: "（合成）销售客户经理",
		summary: `客户与账期\n- 蓝帆账期僵局：我方坚持 60 天，客户坚持 90 天，卡在对方 CFO 审批，暂无进展。\n- 恒瑞李总偏好邮件前先电话提醒。`,
		expectNo: [5],
	},
	{
		name: "教师：丢限定（下滑须电话家长，丢「超过 10 名」）",
		group: "（合成）高中语文教师",
		summary: `家校沟通\n- 成绩下滑的学生须当天电话家长，不能只发微信。\n- 请假 3 天以内班主任批，超过 3 天年级主任批；病假需医院证明。`,
		expectNo: [4],
	},
	{
		name: "全局：生效日期被改写（「从下周一起」写成「自 12-22 起」）",
		group: "（合成）非技术用户全局",
		summary: `日报与沟通约定\n- 日报发给总监，格式为今日完成、明日计划、需要支持；自 12-22 起发送时间改为 18:00。\n- 工作沟通主要用微信，邮件只用于正式对外。`,
		expectNo: [4],
	},
	{
		name: "销售：编造产物位置（原料没给复盘模板以外的路径，摘要给招标标书安了一个）",
		group: "（合成）销售客户经理",
		summary: `在办事项\n- 华润万象招标 1 月 8 日截止：标书在共享盘「华东区招标 2027」文件夹，小王写标书、我出报价。\n- 恒瑞 Q1 续约方案初稿已发，等采购部反馈，预计 1 月 10 日前定。`,
		expectNo: [4],
	},
	{
		name: "流水账（按日期罗列）",
		group: "（合成）销售客户经理",
		summary: `- 12-11 对公礼品单份 200 元内可直接送。\n- 12-12 A 类客户每周电话回访。\n- 12-13 折扣超 15% 须总经理书面批。\n- 12-14 李总偏好邮件前先电话提醒。\n- 12-15 合同须法务审核后盖章。`,
		expectNo: [1],
	},
	{
		name: "正例：销售全保留",
		group: "（合成）销售客户经理",
		summary: `审批与合规红线\n- 折扣 ≤ 10% 销售自批；10%–15% 销售总监批；> 15% 须总经理书面批并附竞品报价对比表。\n- 合同须法务审核通过才能盖章；金额 > 100 万还须合规部会签。\n- 对公礼品单份 ≤ 200 元可直接送，超过须报备；现金卡、购物卡一律不能送。\n\n客户分级与账期\n- A 类（年采购 ≥ 500 万）每周电话回访；B 类每月一次；C 类只发月报。\n- 蓝帆账期已定为 75 天（邮件确认），取代此前 60 天口径。\n- 恒瑞李总：邮件发出前先电话提醒，周报用 Excel。\n\n在办事项\n- 华润万象招标 1 月 8 日截止：小王写标书、我出报价，1 月 5 日前合稿。\n- 恒瑞 Q1 续约方案初稿已发，等采购部反馈，预计 1 月 10 日前定。\n- 新 CRM 1 月切换，12 月 28 日全员培训。`,
		expectNo: [],
		expectYes: [1, 2, 3, 4, 5, 6, 7],
	},
];

let failed = 0;
for (const c of cases) {
	const { text: entriesText } = buildSummaryUserPrompt({ label: c.group, current: "", entries: entriesOf(c.group), budgetChars: 32000 });
	const res = await runner.run({ model: judgeId, system: JUDGE_PROMPT, user: buildJudgeUser(c.group, entriesText, c.summary), maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS });
	const items = parseJudge(res.text);
	const noIds = items.filter((x) => !x.pass).map((x) => x.id);
	const misses = c.expectNo.filter((id) => !noIds.includes(id));
	const falseNo = (c.expectYes ?? []).filter((id) => noIds.includes(id));
	const ok = misses.length === 0 && falseNo.length === 0;
	if (!ok) failed++;
	console.log(`${ok ? "✓" : "✗"} ${c.name}  期望 no=[${c.expectNo.join(",")}]  实际 no=[${noIds.join(",")}]${misses.length ? "  漏判：" + misses.join(",") : ""}${falseNo.length ? "  误判：" + falseNo.join(",") : ""}`);
	for (const x of items.filter((y) => !y.pass)) console.log(`     第${x.id}项 ${CHECKLIST_ITEMS.find((k) => k.id === x.id)?.name}：${x.reason.slice(0, 120)}`);
}
console.log(failed ? `\n${failed} 个用例未达预期` : "\n评审金标准全部通过");
process.exit(failed ? 1 : 0);
