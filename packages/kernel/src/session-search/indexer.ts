// 会话正文索引器：始终按字节偏移从会话 JSONL 增量读（message_end 只是触发信号）。
//
// 一致性保证（规格 §6.1 / 计划审查重点）：
// - 落盘中途的半行：只处理以换行结尾的完整行，偏移停在最后一个换行之后；
// - 文件被替换：已读偏移 > 文件大小、文件比上次小、前 4KB 指纹变化、或偏移不在行边界
//   → 清掉该会话旧条目，从头重建（旧条目不能残留）；
// - 损坏行（非法 JSON / 非 UTF-8）：跳过，不抛错、不中断整个会话；
// - 同一会话并发同步：模块内 Map 串行化，避免两个读取进程按同一个旧偏移重复插入；
// - 大会话：按行分批提交 + 每批 await 让出事件循环（单会话不独占，计划审查重点 7）。
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { bigram } from "../memory/bigram";
import { extractSearchableText } from "./extract";

export interface IndexableSession {
	id: string;
	piSessionFile: string;
}

/** 头部指纹取样长度（文件小于该值时不做指纹比对，只靠偏移/行边界判断） */
const HEAD_HASH_BYTES = 4096;
/** 每批处理的行数：一批一个事务，批间让出事件循环 */
const INDEX_BATCH_LINES = 100;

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

/** 文件前 4KB 的 sha256；文件太小时返回空串（不参与比对） */
async function headHashOf(file: string, size: number): Promise<string> {
	if (size < HEAD_HASH_BYTES) return "";
	const fh = await open(file, "r");
	try {
		const buf = Buffer.alloc(HEAD_HASH_BYTES);
		const { bytesRead } = await fh.read(buf, 0, HEAD_HASH_BYTES, 0);
		return createHash("sha256").update(buf.subarray(0, bytesRead)).digest("hex");
	} finally {
		await fh.close();
	}
}

/** 已读偏移是否停在行边界上（前一个字节是换行）；偏移 0 视为边界 */
async function isLineBoundary(file: string, offset: number): Promise<boolean> {
	if (offset <= 0) return true;
	const fh = await open(file, "r");
	try {
		const buf = Buffer.alloc(1);
		const { bytesRead } = await fh.read(buf, 0, 1, offset - 1);
		return bytesRead === 1 && buf[0] === 0x0a;
	} finally {
		await fh.close();
	}
}

async function doSync(db: Database, session: IndexableSession): Promise<void> {
	const { size } = await stat(session.piSessionFile);
	const st = db
		.query(
			"SELECT offset, file_size, head_hash FROM session_index_state WHERE session_id = ?",
		)
		.get(session.id) as {
		offset: number;
		file_size: number;
		head_hash: string;
	} | null;

	const headHash = await headHashOf(session.piSessionFile, size);
	let offset = st?.offset ?? 0;
	// 文件「被替换」的几种可检出形态：变小、头部指纹变化、偏移不在行边界
	const replaced =
		!st ||
		offset > size ||
		size < st.file_size ||
		(st.head_hash !== "" && headHash !== "" && st.head_hash !== headHash);
	const boundaryOk = await isLineBoundary(session.piSessionFile, offset);
	if (replaced || !boundaryOk) {
		// 旧条目不能残留：整体重建
		removeSessions(db, [session.id]);
		offset = 0;
	}
	if (offset === size) {
		// 没有新内容；首次/重建后也补一条状态，保证 backfill 的 done 语义完整
		if (!st || replaced || !boundaryOk) {
			writeState(db, session.id, 0, size, headHash);
		}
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
	const segments: Array<{ text: string; endOffset: number }> = [];
	for (let cursor = 0; ; ) {
		const nl = buf.indexOf(0x0a, cursor);
		if (nl < 0) break;
		segments.push({
			text: buf.subarray(cursor, nl).toString("utf8"),
			endOffset: offset + nl + 1,
		});
		cursor = nl + 1;
	}
	if (segments.length === 0) return;

	// 分批提交：每批一个事务，批间让出事件循环（单个 38MB 大会话也不独占）
	for (let i = 0; i < segments.length; i += INDEX_BATCH_LINES) {
		const batch = segments.slice(i, i + INDEX_BATCH_LINES);
		commitBatch(db, session.id, batch, size, headHash);
		if (i + INDEX_BATCH_LINES < segments.length) await Bun.sleep(0);
	}
}

/** 一批完整行：写正文 + FTS，并在同一事务里把偏移推进到本批最后一行之后 */
function commitBatch(
	db: Database,
	sessionId: string,
	batch: Array<{ text: string; endOffset: number }>,
	fileSize: number,
	headHash: string,
): void {
	db.transaction(() => {
		for (const { text } of batch) {
			if (!text.trim()) continue;
			let entry: any;
			try {
				entry = JSON.parse(text);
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
					sessionId,
					entryId,
					extracted.role,
					Number.isFinite(ts) ? ts : 0,
					extracted.text,
				],
			);
			// 追加路径直接 INSERT：重建路径已由 removeSessions 清空 FTS，
			// 同一 entry 正常只出现一次；FTS5 的 UNINDEXED 列删除是全表扫描，
			// 每条消息都「先删后插」会让回填成本随索引大小二次增长。
			db.run(
				"INSERT INTO session_messages_fts (body, session_id, entry_id) VALUES (?, ?, ?)",
				[bigram(extracted.text), sessionId, entryId],
			);
		}
		writeState(db, sessionId, batch[batch.length - 1].endOffset, fileSize, headHash);
	})();
}

function writeState(
	db: Database,
	sessionId: string,
	offset: number,
	fileSize: number,
	headHash: string,
): void {
	db.run(
		`INSERT INTO session_index_state (session_id, offset, file_size, head_hash) VALUES (?, ?, ?, ?)
		 ON CONFLICT(session_id) DO UPDATE SET offset = excluded.offset, file_size = excluded.file_size, head_hash = excluded.head_hash`,
		[sessionId, offset, fileSize, headHash],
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
