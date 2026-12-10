// 会话正文索引器：始终按字节偏移从会话 JSONL 增量读（message_end 只是触发信号）。
//
// 一致性保证（规格 §6.1 / 计划审查重点）：
// - 落盘中途的半行：只处理以换行结尾的完整行，偏移停在最后一个换行之后；
// - 文件被替换（已读偏移 > 文件大小）：清掉该会话旧条目，从头重建；
// - 损坏行（非法 JSON / 非 UTF-8）：跳过，不抛错、不中断整个会话；
// - 同一会话并发同步：模块内 Map 串行化，避免两个读取进程按同一个旧偏移重复插入。
import type { Database } from "bun:sqlite";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { bigram } from "../memory/bigram";
import { extractSearchableText } from "./extract";

export interface IndexableSession {
	id: string;
	piSessionFile: string;
}

/** 同一会话的同步任务串行化（回填进行中又来 message_end 时不并发读同一文件） */
const inflight = new Map<string, Promise<void>>();

/** 增量同步一个会话：读文件尾部、写索引、推进偏移 */
export function syncSession(
	db: Database,
	session: IndexableSession,
): Promise<void> {
	const prev = inflight.get(session.id) ?? Promise.resolve();
	const next = prev.catch(() => {}).then(() => doSync(db, session));
	inflight.set(session.id, next);
	return next.finally(() => {
		if (inflight.get(session.id) === next) inflight.delete(session.id);
	});
}

async function doSync(db: Database, session: IndexableSession): Promise<void> {
	const { size } = await stat(session.piSessionFile);
	const st = db
		.query(
			"SELECT offset, file_size FROM session_index_state WHERE session_id = ?",
		)
		.get(session.id) as { offset: number; file_size: number } | null;

	let offset = st?.offset ?? 0;
	if (!st || offset > size) {
		// 没有状态，或文件被替换且变小：旧条目不能残留，整体重建
		removeSessions(db, [session.id]);
		offset = 0;
	}
	if (offset === size) {
		// 没有新内容；空文件也补一条状态，保证 backfill 的 done 语义完整
		if (!st) writeState(db, session.id, 0, size);
		return;
	}

	const chunks: Buffer[] = [];
	for await (const chunk of createReadStream(session.piSessionFile, {
		start: offset,
	})) {
		chunks.push(chunk as Buffer);
	}
	const buf = Buffer.concat(chunks);
	// 只处理以换行结尾的完整行；最后半行留到下次（偏移不推进过它）
	const lastNewline = buf.lastIndexOf(0x0a);
	if (lastNewline < 0) return;
	const complete = buf.subarray(0, lastNewline + 1).toString("utf8");
	const nextOffset = offset + lastNewline + 1;

	db.transaction(() => {
		for (const line of complete.split("\n")) {
			if (!line.trim()) continue;
			let entry: any;
			try {
				entry = JSON.parse(line);
			} catch {
				continue; // 坏行跳过
			}
			if (!entry || typeof entry !== "object" || entry.type !== "message") {
				continue;
			}
			const entryId = entry.id;
			if (typeof entryId !== "string" || !entryId) continue;
			const extracted = extractSearchableText(entry.message);
			if (!extracted) continue;
			const ts = Date.parse(entry.timestamp);

			db.run(
				"INSERT OR REPLACE INTO session_messages (session_id, entry_id, role, ts, text) VALUES (?, ?, ?, ?, ?)",
				[
					session.id,
					entryId,
					extracted.role,
					Number.isFinite(ts) ? ts : 0,
					extracted.text,
				],
			);
			// FTS 是普通表：先删后插保证同一行被重放时不产生重复
			db.run(
				"DELETE FROM session_messages_fts WHERE session_id = ? AND entry_id = ?",
				[session.id, entryId],
			);
			db.run(
				"INSERT INTO session_messages_fts (body, session_id, entry_id) VALUES (?, ?, ?)",
				[bigram(extracted.text), session.id, entryId],
			);
		}
		writeState(db, session.id, nextOffset, size);
	})();
}

function writeState(
	db: Database,
	sessionId: string,
	offset: number,
	fileSize: number,
): void {
	db.run(
		`INSERT INTO session_index_state (session_id, offset, file_size) VALUES (?, ?, ?)
		 ON CONFLICT(session_id) DO UPDATE SET offset = excluded.offset, file_size = excluded.file_size`,
		[sessionId, offset, fileSize],
	);
}

/** 删除会话的索引行（硬删 / 文件重建共用） */
export function removeSessions(db: Database, ids: string[]): void {
	if (ids.length === 0) return;
	db.transaction(() => {
		for (const id of ids) {
			db.run("DELETE FROM session_messages WHERE session_id = ?", [id]);
			db.run("DELETE FROM session_messages_fts WHERE session_id = ?", [id]);
			db.run("DELETE FROM session_index_state WHERE session_id = ?", [id]);
		}
	})();
}

/**
 * 回填多个会话：顺序同步，每批超出预算就让出事件循环一次（不阻塞启动与请求）。
 */
export async function backfillSessions(
	db: Database,
	sessions: IndexableSession[],
	opts: { budgetMs: number },
): Promise<{ done: number; total: number }> {
	let done = 0;
	let lastYield = Date.now();
	for (const session of sessions) {
		try {
			await syncSession(db, session);
			done++;
		} catch {
			// 单个会话读失败（文件被删等）不影响其余会话
		}
		if (Date.now() - lastYield >= opts.budgetMs) {
			await Bun.sleep(0);
			lastYield = Date.now();
		}
	}
	return { done, total: sessions.length };
}
