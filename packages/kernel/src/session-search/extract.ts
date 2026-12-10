// 会话正文抽取与可搜索会话判定（纯函数，索引与查询共用）。
//
// 规则（规格 §6.1）：
// - 只收 `role` 为 user / assistant 的消息；
// - 只收 `type:"text"` 的内容块（用户消息 content 可能是字符串或数组）；
// - 单条截断 20,000 字符；thinking / toolCall / toolResult / 图片不进索引。
//
// 自动注入内容核实结论（2026-12-10，本机最近 40 个会话、351 条用户消息）：
// 用户正文里没有 AGENTS.md / system-reminder 等注入块（它们走 system prompt），
// 因此这里不做注入块剔除。
import type { AgentMessage, SessionEntity } from "@wa-pi/shared";

export const MAX_MESSAGE_CHARS = 20000;

/** 按码点截断，避免把代理对切成孤立半个字符 */
function truncateChars(text: string, max: number): string {
	if (text.length <= max) return text;
	return Array.from(text).slice(0, max).join("");
}

/**
 * 从 pi 原始消息抽取可搜索正文；不属于可搜索角色或没有文本内容时返回 null。
 */
export function extractSearchableText(
	message: AgentMessage,
): { role: "user" | "assistant"; text: string } | null {
	const role = (message as { role?: unknown })?.role;
	if (role !== "user" && role !== "assistant") return null;

	const content = (message as { content?: unknown }).content;
	let text = "";
	if (typeof content === "string") {
		text = content;
	} else if (Array.isArray(content)) {
		text = content
			.filter(
				(block): block is { type: "text"; text: string } =>
					(block as { type?: unknown })?.type === "text" &&
					typeof (block as { text?: unknown }).text === "string",
			)
			.map((block) => block.text)
			.join("\n");
	}
	if (text.length === 0) return null;
	return { role, text: truncateChars(text, MAX_MESSAGE_CHARS) };
}

/**
 * 是否属于「侧栏可见」的会话（索引与查询两侧都要显式过滤）：
 * 排除软删、预热占位、IM 渠道、定时任务执行；id 前缀仅对存量数据兜底。
 */
export function isSearchableSession(
	s: Pick<SessionEntity, "id" | "deletedAt" | "placeholder" | "source">,
): boolean {
	if (s.deletedAt !== undefined) return false;
	if (s.placeholder) return false;
	if (s.source === "im" || s.source === "scheduler") return false;
	return !s.id.startsWith("im-") && !s.id.startsWith("sched-");
}
