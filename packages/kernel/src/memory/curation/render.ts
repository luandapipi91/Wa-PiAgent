// 常驻注入渲染（整理管线读取面，规格 §4.4.4）。
//
// 替换旧 snapshot.ts 的 L1 渲染成为生产注入路径（agent-manager.buildMemorySnapshot）：
// 只注入 memory_docs 摘要文档 —— 全局画像 + 用户备注 / 项目摘要 + 项目备注，
// 外加一行固定检索提示；execution / knowledge 等旧 memories 行一律不进注入
// （execution 是历史时间线，knowledge 走 memory_search 按需检索）。
//
// 旧 snapshot.ts 保留导出供历史测试/回退，但不再被生产调用。
import type { Database } from "bun:sqlite";
import { INJECTION_MAX_CHARS } from "./constants";
import { CurationStore } from "./store";
import { firstThreatMessage } from "../threat-patterns";

/** 内容为空时的固定检索提示（末尾恒为一行） */
export const INJECTION_HINT = "[需要更多记忆时用 memory_search 检索]";

/** global 段标题（与旧渲染的画像标题保持一致，模型侧无迁移成本） */
const PROFILE_TITLE = "USER PROFILE (who the user is)";
/** 用户备注标题：声明权威性——整理器永不改写，模型应优先采信 */
const NOTES_TITLE = "USER NOTES (user-authored, authoritative)";
/** project 段标题 */
const PROJECT_TITLE = "PROJECT MEMORY";

export interface CurationSnapshotContext {
	scope: "global" | "project";
	/** project 段必填（memory_projects 登记 id）；null 视为无项目，返回空串 */
	projectId: string | null;
}

/**
 * 注入防护（与旧 snapshot.safeContent 同义）：memory_docs 可被外部直写数据库绕过
 * 整理守卫，渲染前最后一道防线——命中即整体替换为占位符。
 */
function safeContent(content: string, docKey: string): string {
	return firstThreatMessage(content, "strict")
		? `[BLOCKED: ${docKey}]`
		: content;
}

/**
 * 渲染单段常驻注入；该段无任何内容时返回空串（调用方据此不拼接）。
 * global：画像 + 非空用户备注；project：摘要 + 项目备注（单个非空即可成段）。
 * 超过 INJECTION_MAX_CHARS 时兜底截断：保留头部、检索提示恒在末行，
 * 保证返回值长度永不超上限（写入侧守卫已限画像/摘要长度，这里只防备注超长等残余）。
 */
export function renderCurationSnapshot(
	db: Database,
	ctx: CurationSnapshotContext,
): string {
	if (ctx.scope === "project" && !ctx.projectId) return "";
	const store = new CurationStore(db);
	const sections: string[] = [];
	if (ctx.scope === "global") {
		const profile = store.getDoc("global:profile")?.content ?? "";
		if (profile.trim()) {
			sections.push(`${PROFILE_TITLE}\n${safeContent(profile, "global:profile")}`);
		}
		const notes = store.getDoc("global:notes")?.content ?? "";
		if (notes.trim()) {
			sections.push(`${NOTES_TITLE}\n${safeContent(notes, "global:notes")}`);
		}
	} else {
		const summaryDoc = `project:${ctx.projectId}:summary`;
		const notesDoc = `project:${ctx.projectId}:notes`;
		const summary = store.getDoc(summaryDoc)?.content ?? "";
		const notes = store.getDoc(notesDoc)?.content ?? "";
		const body = [
			summary.trim() ? safeContent(summary, summaryDoc) : "",
			notes.trim() ? safeContent(notes, notesDoc) : "",
		]
			.filter(Boolean)
			.join("\n\n");
		if (body) sections.push(`${PROJECT_TITLE}\n${body}`);
	}
	if (sections.length === 0) return "";

	const joined = `${sections.join("\n\n")}\n${INJECTION_HINT}`;
	if (joined.length <= INJECTION_MAX_CHARS) return joined;
	// 兜底截断：砍掉头部正文、保住末行检索提示（提示行不能被截没）
	const room = INJECTION_MAX_CHARS - INJECTION_HINT.length - 1;
	return `${joined.slice(0, room)}\n${INJECTION_HINT}`;
}
