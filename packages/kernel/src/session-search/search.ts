// 会话正文查询：FTS5（bigram 后的正文）+ 子串兜底 + 片段。
//
// 兜底触发条件（规格 §6.1）：
// - 查询去空白后只有 1 个字符（bigram 无法为单字建 token，除非整条只有一个字）；
// - FTS 零命中（含 MATCH 表达式非法时抛错的场景）。
// LIKE 模式里的 \ % _ 必须转义；纯标点查询返回空结果而不是报错。
import type { Database } from "bun:sqlite";
import type { SessionSearchHit } from "@wa-pi/shared";
import { buildMatchExpr } from "../memory/query";
import { makeSnippet } from "./snippet";

/** 默认返回上限（规格 §6.1：上限 50） */
const DEFAULT_LIMIT = 50;

interface RawRow {
	session_id: string;
	entry_id: string;
	text: string;
	ts: number;
}

/**
 * 在可见会话范围内按正文搜索；每个会话只返回最新一条命中消息。
 */
export function searchSessions(
	db: Database,
	rawQuery: string,
	visibleSessionIds: Set<string>,
	limit = DEFAULT_LIMIT,
): SessionSearchHit[] {
	const q = rawQuery.trim();
	if (!q || visibleSessionIds.size === 0 || limit <= 0) return [];
	const visible = [...visibleSessionIds];
	const inClause = visible.map(() => "?").join(",");
	const rows: RawRow[] = [];

	const expr = buildMatchExpr(q);
	if (expr) {
		try {
			rows.push(
				...(db
					.query(
						`SELECT m.session_id, m.entry_id, m.text, m.ts
						   FROM session_messages_fts f
						   JOIN session_messages m
						     ON m.session_id = f.session_id AND m.entry_id = f.entry_id
						  WHERE f MATCH ? AND m.session_id IN (${inClause})`,
					)
					.all(expr, ...visible) as RawRow[]),
			);
		} catch {
			// 纯标点等无法构造有效 MATCH 的查询：交给下面的子串兜底
		}
	}

	// 单字查询：bigram 建不出该 token，直接补子串；FTS 零命中同理。
	if (rows.length === 0 || Array.from(q).length <= 1) {
		const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
		rows.push(
			...(db
				.query(
					`SELECT session_id, entry_id, text, ts
					   FROM session_messages
					  WHERE session_id IN (${inClause})
					    AND LOWER(text) LIKE LOWER(?) ESCAPE '\\'`,
				)
				.all(...visible, like) as RawRow[]),
		);
	}

	// 一个会话一行：取该会话 ts 最大的命中消息
	const best = new Map<string, RawRow>();
	for (const row of rows) {
		const hit = best.get(row.session_id);
		if (!hit || row.ts > hit.ts) best.set(row.session_id, row);
	}

	return [...best.values()]
		.sort((a, b) => b.ts - a.ts)
		.slice(0, limit)
		.map((row) => ({
			sessionId: row.session_id,
			entryId: row.entry_id,
			snippet: makeSnippet(row.text, q, 60),
			ts: row.ts,
		}));
}

export { makeSnippet } from "./snippet";
