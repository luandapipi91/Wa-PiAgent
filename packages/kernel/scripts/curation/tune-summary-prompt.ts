// 摘要提示词调优脚本（开发用，不进生产）。
// 读 WA_PI_DIR/memories.db（缺省 ~/.pi/agent/memories.db）最近 14 天未归档未失效条目，
// 按 scope/project_id 分组，用 buildSummaryUserPrompt 拼输入，经生产 runner 调真实模型。
//
// 两种模式：
//  1) 不带 --loop（原有）：每组跑 N 次，输出字数 / 超 1200 / 空 / 代码块 / 思考 / token 的表。
//  2) --loop（2026-12-24 新增，GEPA-lite 单谱系闭环）：固定 --rounds 版（默认 10），每版对每组跑 N 次
//     生成 → summary-eval 机械检查 + 清单式评审（--judge 模型）→ 记录每版指标 → 取历史最优的失败样本
//     交 --proposer 模型提案 → 下一版。全部跑完再做「带旧摘要」验证（旧流水账会不会被带回来）。
//     输出 Markdown 报告（--report），脚本不写 prompts.ts，最终落哪版由人决定。
//
// 用法：
//   bun run scripts/curation/tune-summary-prompt.ts --model opencode-go/deepseek-v4.1-flash --runs 5 [--group 关键字]
//   bun run scripts/curation/tune-summary-prompt.ts --loop [--rounds 10 --runs 3 --judge zai-coding-cn/glm-5.4 --report <path>]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { Database } from "bun:sqlite";
import { createPiCurationModelRunner } from "../../src/memory/curation/model-adapter";
import { buildSummaryUserPrompt, cleanSummaryText, summaryBudgetChars, type SummaryEntry } from "../../src/memory/curation/summarize";
import { SUMMARY_PROMPT } from "../../src/memory/curation/prompts";
import { SUMMARY_MAX_OUTPUT_TOKENS, DEFAULT_SUMMARY_WINDOW_DAYS, DEFAULT_CONTEXT_WINDOW, PROFILE_MAX_CHARS, PROJECT_SUMMARY_MAX_CHARS } from "../../src/memory/curation/constants";
import {
	CHECKLIST_ITEMS,
	JUDGE_PROMPT,
	PROPOSAL_PROMPT,
	buildJudgeUser,
	buildProposalUser,
	combineEval,
	dateLeadingRatio,
	mechanicalCheck,
	parseJudge,
	parseProposal,
	textStats,
	type TextStats,
} from "./summary-eval";
import type { CurationModelRunner } from "../../src/memory/curation/model";

function arg(name: string, fallback: string): string {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const modelId = arg("model", "opencode-go/deepseek-v4.1-flash");
const runs = Number(arg("runs", flag("loop") ? "3" : "5")) || 3;
const groupFilter = arg("group", "");
const judgeId = arg("judge", "zai-coding-cn/glm-5.4");
const proposerId = arg("proposer", judgeId);
const rounds = Number(arg("rounds", "10")) || 10;
const concurrency = Number(arg("concurrency", "5")) || 5;
const waPiDir = process.env.WA_PI_DIR || join(homedir(), ".pi", "agent");
const dump = flag("dump");
const repoRoot = join(import.meta.dir, "..", "..", "..");
const reportPath = arg("report", join(repoRoot, "docs", "superpowers", "reports", `tune-summary-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}.md`));
/** 可选：从文件读起始提示词（配合 --rounds 1 可对指定版本做确认跑），缺省用 prompts.ts 的 SUMMARY_PROMPT */
mkdirSync(dirname(reportPath), { recursive: true });
const seedFile = arg("seed-file", "");
const seedPrompt = seedFile ? readFileSync(seedFile, "utf8").trim() : SUMMARY_PROMPT;

// ── 取料（与生产 collectSummaryGroups 同规则） ──

const db = new Database(join(waPiDir, "memories.db"), { readonly: true });
const since = Date.now() - DEFAULT_SUMMARY_WINDOW_DAYS * 86_400_000;
const rows = db
	.query(
		`SELECT id, kind, title, content, scope, project_id, created_at FROM memories
		 WHERE archived = 0 AND invalidated_at IS NULL
		   AND ((scope = 'global' AND kind = 'profile') OR (scope = 'project' AND kind IN ('knowledge','execution')))
		   AND updated_at >= ?`,
	)
	.all(since) as Array<{ id: string; kind: SummaryEntry["kind"]; title: string; content: string; scope: string; project_id: string | null; created_at: number }>;

const labels = new Map<string, string>();
for (const r of db.query("SELECT id, label FROM memory_projects").all() as Array<{ id: string; label: string }>) {
	if (r.label) labels.set(r.id, r.label);
}

interface Group { docKey: string; scope: "global" | "project"; label: string; entries: SummaryEntry[] }
const groups = new Map<string, Group>();
for (const r of rows) {
	const entry: SummaryEntry = { id: r.id, kind: r.kind, title: r.title ?? "", content: r.content, createdAt: r.created_at };
	if (r.scope === "global") {
		const g = groups.get("global:profile") ?? { docKey: "global:profile", scope: "global", label: "全局", entries: [] };
		g.entries.push(entry);
		groups.set("global:profile", g);
	} else if (r.scope === "project" && r.project_id) {
		const docKey = `project:${r.project_id}:summary`;
		const g = groups.get(docKey) ?? { docKey, scope: "project", label: labels.get(r.project_id) ?? r.project_id.slice(0, 8), entries: [] };
		g.entries.push(entry);
		groups.set(docKey, g);
	}
}

const providers = (() => {
	try {
		return JSON.parse(readFileSync(join(waPiDir, "providers.json"), "utf8")).providers ?? [];
	} catch {
		return [];
	}
})();

let lastThinkingCount = 0;
let lastThinkingChars = 0;
const runner: CurationModelRunner = createPiCurationModelRunner({
	authFile: join(waPiDir, "auth.json"),
	loadProviders: async () => providers,
	onMessage: (message: any) => {
		const content = Array.isArray(message?.content) ? message.content : [];
		const thinking = content.filter((c: any) => c?.type === "thinking");
		lastThinkingCount = thinking.length;
		lastThinkingChars = thinking.reduce((n: number, c: any) => n + String(c.thinking ?? c.text ?? "").length, 0);
	},
});

const budgetChars = summaryBudgetChars(DEFAULT_CONTEXT_WINDOW);
const selected = [...groups.values()].filter((g) => !groupFilter || g.docKey.includes(groupFilter) || g.label.includes(groupFilter));
// 可选：追加合成测试组（非技术职业画像等），JSON 为 Group[]，docKey 不得与真实组冲突
const extraPath = arg("extra-groups", "");
if (extraPath) {
	const extras = JSON.parse(readFileSync(extraPath, "utf8")) as Group[];
	for (const g of extras) {
		if (selected.some((x) => x.docKey === g.docKey)) throw new Error(`合成组 docKey 冲突：${g.docKey}`);
		selected.push(g);
	}
}

// ── 模式 1：原有指标表 ──

if (!flag("loop")) {
	console.log(`model=${modelId} runs=${runs} groups=${selected.length} budgetChars=${budgetChars}`);
	console.log("group\tlabel\tentries\trun\tchars\tover1200\tempty\tfenced\tthinkingItems\tthinkingChars\ttokensIn\ttokensOut\terror");
	for (const g of selected) {
		const { text: user, droppedCount } = buildSummaryUserPrompt({ label: g.label, current: "", entries: g.entries, budgetChars });
		if (droppedCount > 0) console.log(`# ${g.docKey} dropped oldest ${droppedCount}`);
		for (let i = 1; i <= runs; i++) {
			lastThinkingCount = 0;
			lastThinkingChars = 0;
			try {
				const res = await runner.run({ model: modelId, system: SUMMARY_PROMPT, user, maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS });
				const cleaned = cleanSummaryText(res.text);
				const fenced = cleaned.includes("```");
				if (dump) console.log("----\n" + cleaned.slice(0, 2500) + "\n----");
				console.log([g.docKey, g.label, g.entries.length, i, cleaned.length, cleaned.length > 1200 ? "YES" : "no", cleaned.length === 0 ? "YES" : "no", fenced ? "YES" : "no", lastThinkingCount, lastThinkingChars, res.tokensIn, res.tokensOut, ""].join("\t"));
			} catch (e) {
				console.log([g.docKey, g.label, g.entries.length, i, 0, "", "", "", lastThinkingCount, lastThinkingChars, 0, 0, e instanceof Error ? e.message : String(e)].join("\t"));
			}
		}
	}
	process.exit(0);
}

// ── 模式 2：闭环 ──

/** v.3 流水账提示词：只用来生成「旧摘要」，验证新版不会被旧结构带回去 */
const LEGACY_V3_PROMPT = `你是 Wa-Pi 的「近期记忆摘要助手」。你会收到同一摘要对象（全局或某个项目）的一组零散记忆条目，请把它们整理成一段「近期记忆」摘要。

【字数硬性限制】输出一段不超过 1200 字的纯文本摘要，宁短勿长。目标约 800 字以内（最好 600 字左右）；绝对不超过 1200 字，超过 1200 字会被截断，截断处会丢信息。

输入格式：每条一行，形如 "- [kind] [YYYY-MM-DD HH:mm:ss] 标题：正文"。方括号里的时间是该条目的写入时间（本地时间），据此判断事项的新旧与远近。

输出要求（严格遵守）：
1. 只输出摘要正文，不要输出 JSON、代码块或前后的解释说明；不要写标题、不要空行分段。
2. 按时间倒叙组织，最新的事项在前；提及具体事项时可标注其日期。
3. 格式固定为纯文本要点列表：每条以 "- " 开头，最多 8 条，每条只有一句话且不超过 100 字。
4. 极度压缩，禁止逐条复述或照抄原文：每条只写结论、决定与关键结果，删掉具体参数、路径、命令、文件名、代码细节与过程背景，同类事项合并成一条。
5. 不管输入有多少条（哪怕上百条），都只写最新、最重要的不超过 8 件事，其余条目直接略去不写，绝不逐条罗列；内容不足时如实写短，不得注水、重复或填充空话。
6. 只依据给定的条目内容，不编造、不推测未提及的事实。
7. 输出前自检：条数 ≤ 8、每条 ≤ 100 字、总字数 ≤ 1000 字，超出就继续删减。`;

interface Sample {
	group: Group;
	run: number;
	text: string;
	mechanicalOk: boolean;
	issues: string[];
	/** 软指标：要点条数是否超过本次预算（不进通过判定，只喂门与提案） */
	countOver: boolean;
	bullets: number;
	items: Array<{ id: number; pass: boolean; reason: string; quote: string }>;
	pass: boolean;
	chars: number;
	dateRatio: number;
	error?: string;
}

interface VersionStat {
	version: number;
	prompt: string;
	passRate: number;
	itemPass: number[]; // 每项通过率（0–1）
	mechPassRate: number;
	avgChars: number;
	avgDateRatio: number;
	samples: Sample[];
	changeNote: string;
}

const shortLabel = (g: Group) => g.label || (g.scope === "global" ? "全局" : g.docKey.slice(0, 8));
const maxCharsOf = (g: Group) => (g.scope === "global" ? PROFILE_MAX_CHARS : PROJECT_SUMMARY_MAX_CHARS);

/** 简单并发池 */
async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(n, items.length) }, async () => {
			while (next < items.length) {
				const i = next++;
				out[i] = await fn(items[i]!);
			}
		}),
	);
	return out;
}

async function generate(system: string, g: Group, current = ""): Promise<{ text: string; user: string; budget: { total: number } }> {
	const { text: user, budget } = buildSummaryUserPrompt({ label: g.label, current, entries: g.entries, budgetChars });
	const res = await runner.run({ model: modelId, system, user, maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS });
	return { text: cleanSummaryText(res.text), user, budget };
}

/** 一次「生成 → 机械 → 评审」；条数预算是软指标（countOver），不进通过判定 */
async function evalOnce(system: string, g: Group, run: number, current = ""): Promise<Sample> {
	try {
		const { text, user, budget } = await generate(system, g, current);
		const mechanical = mechanicalCheck(text, maxCharsOf(g));
		const bullets = text.split("\n").filter((l) => /^\s*-\s+/.test(l)).length;
		const base = { group: g, run, text, mechanicalOk: mechanical.ok, issues: mechanical.issues, chars: text.length, dateRatio: dateLeadingRatio(text), countOver: bullets > budget.total, bullets };
		if (!mechanical.ok) {
			// 机械不过就不用花评审的钱；清单项按「未评审」记
			return { ...base, items: CHECKLIST_ITEMS.map((c) => ({ id: c.id, pass: false, reason: "机械检查未过，未评审", quote: "" })), pass: false };
		}
		const judgeUser = buildJudgeUser(g.label, user, text);
		let items = parseJudge((await runner.run({ model: judgeId, system: JUDGE_PROMPT, user: judgeUser, maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS })).text);
		// 双票去噪：判 no 的项再评一次，两次都 no 才算 no；不一致的按边界放过并标注
		if (items.some((i) => !i.pass)) {
			const second = parseJudge((await runner.run({ model: judgeId, system: JUDGE_PROMPT, user: judgeUser, maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS })).text);
			items = items.map((i) => {
				if (i.pass) return i;
				const again = second.find((x) => x.id === i.id);
				return again && !again.pass ? i : { ...i, pass: true, reason: `双票不一致（第二次：${again?.reason ?? "缺失"}），按边界放过` };
			});
		}
		return { ...base, items, pass: combineEval(mechanical, items).pass };
	} catch (e) {
		return { group: g, run, text: "", mechanicalOk: false, issues: [], items: [], pass: false, chars: 0, dateRatio: 0, countOver: false, bullets: 0, error: e instanceof Error ? e.message : String(e) };
	}
}

// ── 模式 2：闭环 ──

function stat(version: number, prompt: string, samples: Sample[], changeNote: string): VersionStat {
	const ok = samples.filter((s) => s.pass).length;
	// 只有真正过了评审的样本才计入各清单项通过率（机械没过的不评审）
	const judged = samples.filter((s) => s.items.length === CHECKLIST_ITEMS.length && !s.items[0]!.reason.includes("未评审"));
	const itemPass = CHECKLIST_ITEMS.map((_, idx) => (judged.length ? judged.filter((s) => s.items[idx]!.pass).length / judged.length : 0));
	const real = samples.filter((s) => !s.error);
	return {
		version,
		prompt,
		passRate: samples.length ? ok / samples.length : 0,
		itemPass,
		mechPassRate: samples.length ? samples.filter((s) => s.mechanicalOk).length / samples.length : 0,
		avgChars: real.length ? Math.round(real.reduce((a, s) => a + s.chars, 0) / real.length) : 0,
		avgDateRatio: real.length ? real.reduce((a, s) => a + s.dateRatio, 0) / real.length : 0,
		samples,
		changeNote,
	};
}

/** 版本间改动摘要：行数增减 */
function changeNote(prev: string | null, next: string): string {
	if (prev === null) return "种子";
	const a = prev.split("\n").filter((l) => l.trim());
	const b = next.split("\n").filter((l) => l.trim());
	const added = b.filter((l) => !a.includes(l)).length;
	const removed = a.filter((l) => !b.includes(l)).length;
	return `${b.length - a.length >= 0 ? "+" : ""}${b.length - a.length} 行（+${added}/-${removed}），${next.length} 字`;
}

function failureReasons(s: Sample): string[] {
	return s.items.filter((i) => !i.pass && !i.reason.includes("未评审")).map((i) => `${CHECKLIST_ITEMS.find((c) => c.id === i.id)?.name ?? i.id}：${i.reason}`);
}

/** 失败原因归并用的键：去掉具体数字，让同类问题能累加 */
function reasonKey(r: string): string {
	return r.replace(/（实际 \d+）/, "").replace(/\d+/g, "N").slice(0, 60);
}

console.log(`[loop] gen=${modelId} judge=${judgeId} proposer=${proposerId} rounds=${rounds} runs=${runs} groups=${selected.length} concurrency=${concurrency}`);
console.log(`[loop] report → ${reportPath}`);

const versions: VersionStat[] = [];
let prompt: string = seedPrompt;
/** 提案长度上限 = 种子 × PROPOSAL_MAX_RATIO。Decagon 实测无约束会涨到 5000+ 并过拟合；2 倍以内仍可控 */
const PROPOSAL_MAX_RATIO = 2;
const proposalMaxLen = Math.floor(seedPrompt.length * PROPOSAL_MAX_RATIO);
// 预埋历史教训，防止提案模型重蹈覆辙
const history: string[] = [
	"已知的提案陷阱：对「不能漏掉某类内容」加压会让模型用条数换覆盖，要点数从 15 涨到 24、字数冲到 1700+，机械检查全挂；要覆盖某类内容，用「占且只占 1 个主题、最多 3 条」的配额，不要用「绝不能略去」的加压。",
	"已知的提案陷阱：同一条数规则在两个地方写了两个数字（表格 15 条、正文 12 条），模型每次选一个跟，方差很大；条数上限只能出现一次。",
];

for (let v = 1; v <= rounds; v++) {
	const t0 = Date.now();
	const jobs: Array<{ g: Group; run: number }> = [];
	for (const g of selected) for (let i = 1; i <= runs; i++) jobs.push({ g, run: i });
	const samples = await pool(jobs, concurrency, (j) => evalOnce(prompt, j.g, j.run));
	const st = stat(v, prompt, samples, v === 1 ? "种子" : changeNote(versions[v - 2]?.prompt ?? null, prompt));
	versions.push(st);
	dumpJson();
	console.log(
		`[v${v}] pass=${(st.passRate * 100).toFixed(0)}% mech=${(st.mechPassRate * 100).toFixed(0)}% items=${st.itemPass.map((p) => Math.round(p * 100)).join("/")} chars=${st.avgChars} date=${(st.avgDateRatio * 100).toFixed(0)}% promptLen=${prompt.length} ${((Date.now() - t0) / 1000).toFixed(0)}s`,
	);
	if (v === rounds) break;

	// 从历史最优的失败样本反思（不是当前版——若本轮退步，别从更差的样本学）
	const best = versions.reduce((a, b) => (b.passRate > a.passRate || (b.passRate === a.passRate && avgItems(b) > avgItems(a)) ? b : a));
	const failures = pickFailures(best, 2);
	if (failures.length === 0) {
		// 全过时没有失败信号可学；按轮换侧重提「仍需全过」的变体，保证每版都是不同提示词、可比
		const focus = VARIANT_FOCUS[(v - 1) % VARIANT_FOCUS.length];
		console.log(`[v${v}] 全过，转向变体探索，侧重：${focus}`);
		const proposal = await proposeVariant(best, focus);
		if (!proposal) {
			console.log(`[v${v}] 变体提案失败，下一版沿用 v${best.version}`);
			history.push(`v${best.version}→v${v + 1}：变体提案失败，未改动`);
			continue;
		}
		prompt = proposal;
		history.push(`v${best.version}→v${v + 1}：变体探索（${focus}），${changeNote(best.prompt, proposal)}`);
		continue;
	}
	const proposal = await propose(best, failures);
	if (!proposal) {
		console.log(`[v${v}] 提案失败，下一版沿用 v${best.version}`);
		history.push(`v${v}→v${v + 1}：提案解析失败，未改动`);
		continue;
	}
	// 机械门：候选先在真实组各生成 1 份只做机械检查，不优于现任就不进全量（机械是确定性指标，零噪声）
	if (!(await gateMechanical(proposal, best, v))) {
		console.log(`[v${v}] 候选未过机械门，带诊断重提案一次`);
		const retry = await propose(best, failures, "上一版候选在机械检查上退步（超长 / 格式 / 条数），请优先修预算与条数，不要加内容加压。");
		if (!retry || !(await gateMechanical(retry, best, v))) {
			console.log(`[v${v}] 重提案仍未过门，下一版沿用 v${best.version}`);
			history.push(`v${best.version}→v${v + 1}：两次候选都未过机械门，未改动`);
			continue;
		}
		prompt = retry;
		history.push(`v${best.version}→v${v + 1}：${changeNote(best.prompt, retry)}`);
		continue;
	}
	prompt = proposal;
	history.push(`v${best.version}→v${v + 1}：${changeNote(best.prompt, proposal)}`);
}

function avgItems(st: VersionStat): number {
	return st.itemPass.reduce((a, b) => a + b, 0);
}

/**
 * 机械门：候选提示词在全部真实（非合成）组各生成 1 份，只做机械检查；通过数不低于现任同组第 1 次的通过数才放行。
 * 机械检查是确定性的，这个门零噪声，用来挡住「提案一出来就全量跑、赔 17 个点」的退步。
 */
async function gateMechanical(candidate: string, best: VersionStat, round: number): Promise<boolean> {
	const real = selected.filter((g) => !g.label.startsWith("（合成"));
	const results = await pool(
		real.map((g) => ({ g })),
		concurrency,
		async ({ g }) => {
			// 调用出错不算 ✗：重试一次，仍错则标 unknown 不计入比较
			for (let attempt = 0; attempt < 2; attempt++) {
				try {
					const { text, budget } = await generate(candidate, g);
					return { label: shortLabel(g), ok: mechanicalCheck(text, maxCharsOf(g), budget.total).ok, chars: text.length, unknown: false };
				} catch {
					// 再试一次
				}
			}
			return { label: shortLabel(g), ok: false, chars: 0, unknown: true };
		},
	);
	const known = results.filter((r) => !r.unknown);
	const candOk = known.filter((r) => r.ok).length;
	const bestOk = best.samples.filter((s) => s.run === 1 && !shortLabel(s.group).startsWith("（合成") && s.mechanicalOk).length;
	const unknown = results.filter((r) => r.unknown).length;
	console.log(
		`[gate v${round + 1}] 候选机械 ${candOk}/${known.length}（${known.map((r) => `${r.label}${r.ok ? "✓" : "✗" + r.chars}`).join(" ")}）${unknown ? ` 调用出错 ${unknown} 组不计 ` : ""}vs 现任 ${bestOk}/${real.length} → ${candOk >= bestOk ? "放行" : "拦下"}`,
	);
	return candOk >= bestOk;
}

/** 每组最多 n 个失败样本，优先挑失败项多的 */
function pickFailures(st: VersionStat, n: number): ProposalFailureLike[] {
	const out: ProposalFailureLike[] = [];
	const byGroup = new Map<string, Sample[]>();
	for (const s of st.samples) {
		if (s.pass || s.error) continue;
		const arr = byGroup.get(s.group.docKey) ?? [];
		arr.push(s);
		byGroup.set(s.group.docKey, arr);
	}
	for (const [, arr] of byGroup) {
		arr.sort((a, b) => failureReasons(b).length - failureReasons(a).length);
		for (const s of arr.slice(0, n)) {
			// 原料只截最前面一段示意格式；评审已看过全文，提案不需要全文
			const { text: entriesText } = buildSummaryUserPrompt({ label: s.group.label, current: "", entries: s.group.entries, budgetChars: 3000 });
			out.push({ label: shortLabel(s.group), entriesText, summary: s.text, reasons: failureReasons(s), stats: textStats(s.text) });
		}
	}
	return out;
}

interface ProposalFailureLike { label: string; entriesText: string; summary: string; reasons: string[]; stats?: TextStats }

/** 全过之后的变体探索方向（按轮换） */
const VARIANT_FOCUS = [
	"更简洁：目标 500 字以内仍不丢关键约定与限定条件",
	"更可交接：让新会话助手读完更清楚『下一步该怎么配合』，主题命名更贴切",
	"更抗过度概括：限定条件、例外、注意事项的保留更稳，不把单条推成规律",
	"更好的取舍：原料上百条时，决定『什么值得写、什么该合并』的规则更明确",
	"更稳的日期规则：稳定 / 易变的判断标准更精确，避免边界条目摇摆",
	"更少的『不要什么』：把禁止句改写成正面要求，规则更少但同样有效",
	"主题更少更粗：2–4 个大主题，每主题下合并更多条目",
	"主题更细：按内容自然分出更多小主题，每条要点更短",
	"去除冗余的自检步骤，把约束前置到写作规则里",
	"输出前多想一步：比较两种归纳性更强的分法再定稿",
];

async function proposeVariant(best: VersionStat, focus: string): Promise<string | null> {
	const user = [
		"## 当前提示词（已在一批真实数据上全部通过评审）", best.prompt, "",
		`## 本次目标：提出一个仍然满足全部硬约束的改进变体。侧重：${focus}`,
		"变体必须仍然：纯文本、目标 800 字以内且绝对不超过 1200 字、不编造、保留输入格式说明、按主题组织、稳定约定不写日期、保留限定条件。",
		"## 前几轮改动", ...(history.length ? history.map((h) => `- ${h}`) : ["（无）"]),
	].join("\n");
	try {
		const res = await runner.run({ model: proposerId, system: PROPOSAL_PROMPT, user, maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS });
		const text = parseProposal(res.text);
		if (!text) return null;
		if (text.length > proposalMaxLen) {
			console.log(`[variant] 提案 ${text.length} 字超过上限，放弃`);
			return null;
		}
		return text;
	} catch (e) {
		console.log(`[variant] 出错：${e instanceof Error ? e.message : String(e)}`);
		return null;
	}
}

async function propose(best: VersionStat, failures: ProposalFailureLike[], extraNote = ""): Promise<string | null> {
	const user = buildProposalUser(best.prompt, best.passRate, failures, history) + (extraNote ? `\n\n## 本次补充要求\n${extraNote}` : "");
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			const res = await runner.run({ model: proposerId, system: PROPOSAL_PROMPT + (attempt === 2 ? "\n\n注意：上一次提案过长或为空，请严格控制在原提示词的 1.5 倍以内。" : ""), user, maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS });
			const text = parseProposal(res.text);
			if (!text) continue;
			if (text.length > proposalMaxLen) {
				console.log(`[propose] 第 ${attempt} 次提案 ${text.length} 字超过上限 ${proposalMaxLen}`);
				continue;
			}
			return text;
		} catch (e) {
			console.log(`[propose] 第 ${attempt} 次出错：${e instanceof Error ? e.message : String(e)}`);
		}
	}
	return null;
}

// ── 带旧摘要验证：历史最优会不会被旧流水账结构带回去 ──
const bestVersion = versions.reduce((a, b) => (b.passRate > a.passRate || (b.passRate === a.passRate && avgItems(b) > avgItems(a)) ? b : a));
console.log(`[verify] 历史最优 v${bestVersion.version}，开始「带旧摘要」验证`);
const carryover = await pool(
	selected.map((g) => ({ g })),
	concurrency,
	async ({ g }) => {
		try {
			const legacy = await generate(LEGACY_V3_PROMPT, g);
			const s = await evalOnce(bestVersion.prompt, g, 1, legacy.text);
			return { label: shortLabel(g), legacy: legacy.text, sample: s };
		} catch (e) {
			return { label: shortLabel(g), legacy: "", sample: { group: g, run: 1, text: "", mechanicalOk: false, issues: [], items: [], pass: false, chars: 0, dateRatio: 0, countOver: false, bullets: 0, error: e instanceof Error ? e.message : String(e) } };
		}
	},
);
const carryPass = carryover.filter((c) => c.sample.pass).length;
console.log(`[verify] 带旧摘要通过 ${carryPass}/${carryover.length}`);

// ── 报告 ──

const pct = (x: number) => `${Math.round(x * 100)}%`;
const showGroups = new Set(selected.map((g) => shortLabel(g)));
const lines: string[] = [];
lines.push(`# 摘要提示词调优报告（${rounds} 版）`, "", `- 生成模型：\`${modelId}\`　评审模型：\`${judgeId}\`　提案模型：\`${proposerId}\``, `- 每版：${selected.length} 组 × ${runs} 次 = ${selected.length * runs} 份；通过 = 机械检查全过 且 7 项清单全 yes`, `- 组：${[...showGroups].join("、")}（原料条数：${selected.map((g) => `${shortLabel(g)} ${g.entries.length}`).join("、")}）`, "", "## 各版指标", "", "| 版本 | 通过率 | 清单均过(/7) | 主题组织 | 归纳层次 | 时效标注 | 事实保真 | 冲突消解 | 压缩去重 | 可交接 | 机械通过 | 均字数 | 日期开头行 | 提示词字数 | 改动 |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const st of versions) {
	lines.push(`| v${st.version}${st === bestVersion ? " ⭐" : ""} | ${pct(st.passRate)} | ${(avgItems(st)).toFixed(2)} | ${st.itemPass.map(pct).join(" | ")} | ${pct(st.mechPassRate)} | ${st.avgChars} | ${pct(st.avgDateRatio)} | ${st.prompt.length} | ${st.changeNote} |`);
}
lines.push("", "## 各版失败原因 Top 3", "");
for (const st of versions) {
	const counts = new Map<string, number>();
	for (const s of st.samples) {
		if (s.error) { const k = "调用出错：" + reasonKey(s.error); counts.set(k, (counts.get(k) ?? 0) + 1); continue; }
		// 机械没过的把机械原因记上（每份按 1 计，不按清单项数重复）
		for (const r of s.issues.length ? s.issues : failureReasons(s)) {
			const k = reasonKey(r);
			counts.set(k, (counts.get(k) ?? 0) + 1);
		}
	}
	const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
	lines.push(`- **v${st.version}**：${top.length ? top.map(([r, n]) => `${r}（×${n}）`).join("；") : "无失败"}`);
}
lines.push("", "## 带旧摘要验证（历史最优）", "", `用 v.3 流水账提示词先生成一份旧摘要，再以它为「上一版摘要」喂给 v${bestVersion.version}：通过 ${carryPass}/${carryover.length}。`, "");
for (const c of carryover) {
	lines.push(`- ${c.label}：${c.sample.pass ? "通过" : "未通过"}${c.sample.issues.length ? "；" + c.sample.issues.join("；") : ""}${c.sample.items.some((i) => !i.pass) ? "；" + failureReasons(c.sample).join("；") : ""}`);
}
const sampleGroups = selected.filter((g) => g.scope === "global" || g.entries.length === Math.max(...selected.map((x) => x.entries.length)));
lines.push("", "## 样例对照（全局 + 最大项目；每版取第 1 次）", "");
for (const g of sampleGroups) {
	for (const st of versions) {
		const s = st.samples.find((x) => x.group.docKey === g.docKey && x.run === 1);
		lines.push(`### v${st.version} · ${shortLabel(g)}${s?.pass ? "" : "（未通过）"}`, "", "```", s?.text || "（无输出）", "```", "");
	}
}
lines.push("", "## 各版提示词全文", "");
for (const st of versions) lines.push(`### v${st.version}${st === bestVersion ? " ⭐ 历史最优" : ""}`, "", "```", st.prompt, "```", "");
lines.push("## 改动历史", "", ...(history.length ? history.map((h) => `- ${h}`) : ["（无）"]), "");
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, lines.join("\n"));
// 原始样本落盘（JSON），供事后按组 / 按样本分析；每轮结束也写一次，崩了不丢数据
function dumpJson() {
	writeFileSync(
		reportPath.replace(/\.md$/, ".json"),
		JSON.stringify(
			{
				model: modelId, judge: judgeId, proposer: proposerId, runs, rounds,
				groups: selected.map((g) => ({ docKey: g.docKey, label: shortLabel(g), entries: g.entries.length })),
				versions: versions.map((st) => ({ ...st, samples: st.samples.map((s) => ({ ...s, group: undefined, docKey: s.group.docKey, label: shortLabel(s.group) })) })),
				history,
			},
			null,
			1,
		),
	);
}
dumpJson();
// 带旧摘要验证结果追加进同一份 JSON
{
	const path = reportPath.replace(/\.md$/, ".json");
	const prev = JSON.parse(readFileSync(path, "utf8"));
	writeFileSync(path, JSON.stringify({ ...prev, carryover: carryover.map((c) => ({ label: c.label, pass: c.sample.pass, issues: c.sample.issues, reasons: failureReasons(c.sample), text: c.sample.text })) }, null, 1));
}
console.log(`[done] report → ${reportPath}`);
if (dump) console.log(lines.join("\n"));
process.exit(bestVersion.passRate >= 1 && carryPass === carryover.length ? 0 : 1);
