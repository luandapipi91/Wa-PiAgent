// 常驻注入渲染（整理管线读取面，规格 §4.4.4）。
//
// 替换旧 snapshot.ts 的 L1 渲染成为生产注入路径（agent-manager.buildMemorySnapshot）：
// 只注入 memory_docs 摘要文档 —— 全局画像 + 用户备注 / 项目摘要 + 项目备注；
// execution / knowledge 等旧 memories 行一律不进注入（execution 是历史时间线，
// knowledge 走 memory_search 按需检索）。
//
// 长度契约（全局约束：INJECTION_MAX_CHARS 适用于拼接后总量，而非单段）：
// 单段超限由 renderCurationSnapshot 兜底截断；拼接后总量由 buildInjection 兜底——
// global 段优先全保，project 段压入剩余预算；检索提示行由拼接层统一追加、
// 最终注入全文恰好出现一次。所有截断均码点安全（不切半 UTF-16 代理对）。
//
// 旧 snapshot.ts 保留导出供历史测试/回退，但不再被生产调用。
import type { Database } from "bun:sqlite";
import {
	MEMORY_INJECTION_HINT,
	MEMORY_NOTES_TITLE,
	MEMORY_PROFILE_TITLE,
	MEMORY_PROJECT_TITLE,
} from "@wa-pi/shared";
import { INJECTION_MAX_CHARS } from "./constants";
import { CurationStore } from "./store";
import { firstThreatMessage } from "../threat-patterns";

/** 内容为空时追加在最终注入末尾的固定检索提示（恰好一次；与前端字数计算共用同一常量） */
export const INJECTION_HINT = MEMORY_INJECTION_HINT;

/** global 段标题（与旧渲染的画像标题保持一致，模型侧无迁移成本） */
const PROFILE_TITLE = MEMORY_PROFILE_TITLE;
/** 用户备注标题：声明权威性——整理器永不改写，模型应优先采信 */
const NOTES_TITLE = MEMORY_NOTES_TITLE;
/** project 段标题 */
const PROJECT_TITLE = MEMORY_PROJECT_TITLE;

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
 * 码点安全截断：超长时砍尾；截断点落在 UTF-16 代理对中间时回退一位，
 * 避免 emoji 等 astral 字符被切半（注入文本出现孤立代理会干扰模型阅读）。
 */
function truncateByCodePoints(str: string, max: number): string {
	if (str.length <= max) return str;
	const prev = str.charCodeAt(max - 1);
	if (prev >= 0xd800 && prev <= 0xdbff) return str.slice(0, max - 1);
	return str.slice(0, max);
}

/**
 * 渲染单段常驻注入正文；该段无任何内容时返回空串（调用方据此不拼接）。
 * global：画像 + 非空用户备注；project：摘要 + 项目备注（单个非空即可成段）。
 * 不含检索提示行——由拼接层 buildInjection 统一追加，保证最终注入恰好一次。
 * 单段超 INJECTION_MAX_CHARS 时码点安全兜底截断（写入侧守卫已限画像/摘要长度，
 * 这里只防备注超长等残余；拼接后总量由 buildInjection 继续兜底）。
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
	return truncateByCodePoints(sections.join("\n\n"), INJECTION_MAX_CHARS);
}

/**
 * 拼接各段为最终注入文本（agent-manager.buildMemorySnapshot 的出口）。
 * - 各段用空行连接，非空时末尾追加恰好一次检索提示行（不逐段重复）；
 * - 拼接后总量 > INJECTION_MAX_CHARS 时按优先级兜底：首段（global）优先全保，
 *   后续段（project）码点安全截入剩余预算，剩余预算耗尽则整段丢弃；
 * - 返回值长度永不超上限（写入侧守卫 + 单段兜底 + 本函数三道防线）。
 */
export function buildInjection(parts: string[]): string {
	const sections = parts.filter((p) => p.length > 0);
	if (sections.length === 0) return "";
	const sep = "\n\n";
	const hintLen = 1 + INJECTION_HINT.length; // 提示行前的换行 + 提示行
	// 首段自身也做防御性兜底（正常路径单段渲染已 ≤ 上限，这里不依赖调用方）
	const head = truncateByCodePoints(sections[0], INJECTION_MAX_CHARS - hintLen);
	const rest = sections.slice(1);
	if (
		head === sections[0] &&
		head.length +
			rest.reduce((n, s) => n + sep.length + s.length, 0) +
			hintLen <=
			INJECTION_MAX_CHARS
	) {
		return `${[head, ...rest].join(sep)}\n${INJECTION_HINT}`;
	}
	// 超预算：首段（已兜底 ≤ 上限 − 提示行）全保，后续段压入剩余预算，耗尽则丢弃
	const out = [head];
	let remaining = INJECTION_MAX_CHARS - head.length - sep.length - hintLen;
	for (const s of rest) {
		if (remaining <= 0) break;
		const capped = truncateByCodePoints(s, remaining);
		if (capped.length === 0) break;
		out.push(capped);
		remaining -= capped.length + sep.length;
	}
	return `${out.join(sep)}\n${INJECTION_HINT}`;
}
