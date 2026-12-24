// 摘要提示词调优脚本（开发用，不进生产）。
// 读 WA_PI_DIR/memories.db（缺省 ~/.pi/agent/memories.db）最近 DEFAULT_SUMMARY_WINDOW_DAYS（默认 14）天未归档未失效条目，
// 按 scope/project_id 分组，用 buildSummaryUserPrompt 拼输入，经生产 runner 调真实模型 N 次，
// 输出每组每次的字数 / 是否超 1200 / 是否空 / 是否含代码块 / 思考项数 / token 用量。
//
// 用法：bun run scripts/curation/tune-summary-prompt.ts --model opencode-go/deepseek-v4.1-flash --runs 5 [--group 关键字]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { Database } from "bun:sqlite";
import { createPiCurationModelRunner } from "../../src/memory/curation/model-adapter";
import { buildSummaryUserPrompt, cleanSummaryText, summaryBudgetChars, type SummaryEntry } from "../../src/memory/curation/summarize";
import { SUMMARY_PROMPT } from "../../src/memory/curation/prompts";
import { SUMMARY_MAX_OUTPUT_TOKENS, DEFAULT_SUMMARY_WINDOW_DAYS, DEFAULT_CONTEXT_WINDOW } from "../../src/memory/curation/constants";

function arg(name: string, fallback: string): string {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const modelId = arg("model", "opencode-go/deepseek-v4.1-flash");
const runs = Number(arg("runs", "5")) || 5;
const groupFilter = arg("group", "");
const waPiDir = process.env.WA_PI_DIR || join(homedir(), ".pi", "agent");

const db = new Database(join(waPiDir, "memories.db"), { readonly: true });
const since = Date.now() - DEFAULT_SUMMARY_WINDOW_DAYS * 86_400_000;
// 与生产 collectSummaryGroups 同规则：全局只取 profile、项目只取 knowledge/execution，按 updated_at 窗口过滤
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
const runner = createPiCurationModelRunner({
	authFile: join(waPiDir, "auth.json"),
	loadProviders: async () => providers,
	onMessage: (message: any) => {
		const content = Array.isArray(message?.content) ? message.content : [];
		const thinking = content.filter((c: any) => c?.type === "thinking");
		lastThinkingCount = thinking.length;
		lastThinkingChars = thinking.reduce((n: number, c: any) => n + String(c.thinking ?? c.text ?? "").length, 0);
	},
});

const dump = process.argv.includes("--dump");
const budgetChars = summaryBudgetChars(DEFAULT_CONTEXT_WINDOW);
const selected = [...groups.values()].filter((g) => !groupFilter || g.docKey.includes(groupFilter) || g.label.includes(groupFilter));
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
