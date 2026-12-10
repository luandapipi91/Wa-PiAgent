// 会话正文索引库与按偏移增量同步。
// 夹具是 pi 会话 JSONL 的最小形态（session 头 + message 行 + toolResult 行）。
import { test, expect, beforeEach, afterEach } from "bun:test";
import {
	appendFileSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	closeAllSessionSearchDbs,
	openSessionSearchDb,
	sessionSearchDbPath,
} from "../src/session-search/db";
import {
	backfillSessions,
	removeSessions,
	syncSession,
} from "../src/session-search/indexer";

let dir: string;
let file: string;
let db: ReturnType<typeof openSessionSearchDb>;

const HEAD = JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/x" });
const E1 = JSON.stringify({
	type: "message",
	id: "e1",
	parentId: null,
	timestamp: "2026-12-10T00:00:00.000Z",
	message: { role: "user", content: "帮我打包发版" },
});
const E2 = JSON.stringify({
	type: "message",
	id: "e2",
	parentId: "e1",
	timestamp: "2026-12-10T00:00:05.000Z",
	message: {
		role: "assistant",
		content: [
			{ type: "text", text: "好的，开始打包" },
			{ type: "thinking", thinking: "略" },
			{ type: "toolCall", id: "t1", name: "bash", arguments: { cmd: "ls" } },
		],
	},
});
const E3 = JSON.stringify({
	type: "message",
	id: "e3",
	parentId: "e2",
	timestamp: "2026-12-10T00:00:06.000Z",
	message: {
		role: "toolResult",
		toolCallId: "t1",
		content: [{ type: "text", text: "file1" }],
		isError: false,
	},
});
const E4 = JSON.stringify({
	type: "message",
	id: "e4",
	parentId: "e3",
	timestamp: "2026-12-10T00:00:09.000Z",
	message: { role: "user", content: "第二问" },
});

function writeFixture(lines: string[]): void {
	writeFileSync(file, `${lines.join("\n")}\n`);
}

function rowCount(): number {
	return (db.query("SELECT COUNT(*) AS n FROM session_messages").get() as { n: number }).n;
}

function state(id = "s1"): { offset: number; file_size: number } | null {
	return db
		.query("SELECT offset, file_size FROM session_index_state WHERE session_id = ?")
		.get(id) as { offset: number; file_size: number } | null;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "session-search-"));
	file = join(dir, "s1.jsonl");
	writeFixture([HEAD, E1, E2, E3]);
	db = openSessionSearchDb(dir);
});

afterEach(() => {
	closeAllSessionSearchDbs();
	rmSync(dir, { recursive: true, force: true });
});

test("建库落在 <waPiDir>/session-search.db，重复打开返回同一连接", () => {
	expect(sessionSearchDbPath(dir)).toBe(join(dir, "session-search.db"));
	expect(openSessionSearchDb(dir)).toBe(db);
});

test("首次同步：写入用户与助手正文，FTS 存 bigram 后的文本，toolResult 不进索引", async () => {
	await syncSession(db, { id: "s1", piSessionFile: file });

	const rows = db
		.query(
			"SELECT session_id, entry_id, role, text, ts FROM session_messages ORDER BY entry_id",
		)
		.all();
	expect(rows).toEqual([
		{
			session_id: "s1",
			entry_id: "e1",
			role: "user",
			text: "帮我打包发版",
			ts: Date.parse("2026-12-10T00:00:00.000Z"),
		},
		{
			session_id: "s1",
			entry_id: "e2",
			role: "assistant",
			text: "好的，开始打包",
			ts: Date.parse("2026-12-10T00:00:05.000Z"),
		},
	]);

	// FTS 里存的是 bigram 后的正文：两个字的中文词直接命中
	const hits = db
		.query(`SELECT entry_id FROM session_messages_fts WHERE session_messages_fts MATCH '"打包"'`)
		.all() as Array<{ entry_id: string }>;
	expect(hits.map((h) => h.entry_id)).toContain("e1");

	// 偏移推进到文件末尾
	const st = state()!;
	expect(st.file_size).toBe(statSync(file).size);
	expect(st.offset).toBe(statSync(file).size);
});

test("追加后再同步：只新增追加的行", async () => {
	await syncSession(db, { id: "s1", piSessionFile: file });
	appendFileSync(file, `${E4}\n`);
	await syncSession(db, { id: "s1", piSessionFile: file });

	expect(rowCount()).toBe(3);
	const e4 = db
		.query("SELECT COUNT(*) AS n FROM session_messages WHERE entry_id = 'e4'")
		.get() as { n: number };
	expect(e4.n).toBe(1);
	expect(state()!.offset).toBe(statSync(file).size);
});

test("半行不推进偏移：最后一行没有换行符时不入库", async () => {
	await syncSession(db, { id: "s1", piSessionFile: file });

	// 落盘中途：只有半行、没有换行符（初始可索引行是 e1/e2 两条）
	appendFileSync(file, '{"type":"message","id":"e5"');
	await syncSession(db, { id: "s1", piSessionFile: file });
	expect(rowCount()).toBe(2);
	expect(state()!.offset).toBeLessThan(statSync(file).size);

	// 补齐该行并加换行 → 下次同步入库
	appendFileSync(
		file,
		',"parentId":"e4","timestamp":"2026-12-10T00:00:12.000Z","message":{"role":"user","content":"第三问"}}\n',
	);
	await syncSession(db, { id: "s1", piSessionFile: file });
	expect(rowCount()).toBe(3);
	expect(state()!.offset).toBe(statSync(file).size);
});

test("文件被替换且变小：旧条目清空、按新内容重建", async () => {
	await syncSession(db, { id: "s1", piSessionFile: file });

	const f1 = JSON.stringify({
		type: "message",
		id: "f1",
		parentId: null,
		timestamp: "2026-12-10T01:00:00.000Z",
		message: { role: "user", content: "全新内容" },
	});
	// f2 是助手但没有 text 正文 → 不入索引
	const f2 = JSON.stringify({
		type: "message",
		id: "f2",
		parentId: "f1",
		timestamp: "2026-12-10T01:00:01.000Z",
		message: { role: "assistant", content: [] },
	});
	writeFileSync(file, `${[HEAD, f1, f2].join("\n")}\n`);
	await syncSession(db, { id: "s1", piSessionFile: file });

	const rows = db.query("SELECT entry_id FROM session_messages").all() as Array<{
		entry_id: string;
	}>;
	expect(rows).toEqual([{ entry_id: "f1" }]);
	expect(state()!.offset).toBe(statSync(file).size);
	const old = db
		.query("SELECT COUNT(*) AS n FROM session_messages_fts WHERE entry_id IN ('e1','e2')")
		.get() as { n: number };
	expect(old.n).toBe(0);
});

test("removeSessions：清掉该会话的正文、FTS 与状态", async () => {
	await syncSession(db, { id: "s1", piSessionFile: file });
	removeSessions(db, ["s1"]);

	expect(rowCount()).toBe(0);
	const fts = db
		.query("SELECT COUNT(*) AS n FROM session_messages_fts WHERE session_id = 's1'")
		.get() as { n: number };
	expect(fts.n).toBe(0);
	expect(state()).toBeNull();
});

test("backfillSessions：按预算让出并完成全部会话", async () => {
	const fixtures = ["ba", "bb", "bc"].map((id) => {
		const p = join(dir, `${id}.jsonl`);
		const line = JSON.stringify({
			type: "message",
			id: `${id}-m1`,
			parentId: null,
			timestamp: "2026-12-10T02:00:00.000Z",
			message: { role: "user", content: `会话 ${id}` },
		});
		writeFileSync(p, `${[HEAD, line].join("\n")}\n`);
		return { id, piSessionFile: p };
	});

	const r = await backfillSessions(db, fixtures, { budgetMs: 0 });
	expect(r).toEqual({ done: 3, total: 3 });
	for (const f of fixtures) {
		const st = state(f.id);
		expect(st).not.toBeNull();
		expect(st!.offset).toBe(statSync(f.piSessionFile).size);
	}
});

test("损坏行跳过不抛错", async () => {
	// 文件中间插入一行非 JSON、一行被截断的 JSON，再跟一条合法消息
	const bad = ["not json", '{"type":"message","id":"bad"'];
	const e5 = JSON.stringify({
		type: "message",
		id: "e5",
		parentId: "e3",
		timestamp: "2026-12-10T00:00:15.000Z",
		message: { role: "user", content: "坏行之后仍然入库" },
	});
	writeFixture([HEAD, E1, E2, E3, ...bad, e5]);

	await syncSession(db, { id: "s1", piSessionFile: file });

	const ids = (
		db.query("SELECT entry_id FROM session_messages ORDER BY entry_id").all() as Array<{
			entry_id: string;
		}>
	).map((r) => r.entry_id);
	expect(ids).toEqual(["e1", "e2", "e5"]);
	// 坏行不能被「卡住」：偏移仍推进到文件末尾
	expect(state()!.offset).toBe(statSync(file).size);
});

test("同一会话并发同步：不产生重复行、偏移正确", async () => {
	await syncSession(db, { id: "s1", piSessionFile: file });
	appendFileSync(file, `${E4}\n`);

	await Promise.all([
		syncSession(db, { id: "s1", piSessionFile: file }),
		syncSession(db, { id: "s1", piSessionFile: file }),
	]);

	expect(rowCount()).toBe(3);
	const dup = db
		.query("SELECT COUNT(*) AS n FROM session_messages WHERE entry_id = 'e4'")
		.get() as { n: number };
	expect(dup.n).toBe(1);
	expect(state()!.offset).toBe(statSync(file).size);
});

test("文件被替换且旧偏移落在行中间：整体重建，旧条目不能残留", async () => {
	await syncSession(db, { id: "s1", piSessionFile: file });

	// 新文件更大，且旧偏移（旧文件末尾）落在新文件某一行的中间
	const longText = "很长的替换内容".repeat(400);
	const g1 = JSON.stringify({
		type: "message",
		id: "g1",
		parentId: null,
		timestamp: "2026-12-10T03:00:00.000Z",
		message: { role: "user", content: longText },
	});
	writeFileSync(file, `${HEAD}\n${g1}\n`);
	await syncSession(db, { id: "s1", piSessionFile: file });

	const rows = db.query("SELECT entry_id FROM session_messages").all() as Array<{
		entry_id: string;
	}>;
	expect(rows).toEqual([{ entry_id: "g1" }]);
	expect(state()!.offset).toBe(statSync(file).size);
});

test("文件被替换且尺寸相同：头部指纹不一致 → 整体重建", async () => {
	// 先写一个 >4KB 的文件（头部指纹才参与比对）
	const initialLong = "初始内容".repeat(500);
	const e0 = JSON.stringify({
		type: "message",
		id: "e0",
		parentId: null,
		timestamp: "2026-12-10T02:00:00.000Z",
		message: { role: "user", content: initialLong },
	});
	writeFileSync(file, `${[HEAD, e0].join("\n")}\n`);
	await syncSession(db, { id: "s1", piSessionFile: file });
	expect(rowCount()).toBe(1);

	// 同尺寸替换：内容不同、长度完全一致，且末尾以换行结束
	const size = statSync(file).size;
	const head2 = JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/y" });
	const f1 = JSON.stringify({
		type: "message",
		id: "f1",
		parentId: null,
		timestamp: "2026-12-10T03:00:00.000Z",
		message: { role: "user", content: "同尺寸替换内容" },
	});
	const base = `${head2}\n${f1}\n`;
	const newContent = base + "\n".repeat(size - Buffer.byteLength(base));
	expect(Buffer.byteLength(newContent)).toBe(size);
	writeFileSync(file, newContent);
	await syncSession(db, { id: "s1", piSessionFile: file });

	const rows = db.query("SELECT entry_id FROM session_messages").all() as Array<{
		entry_id: string;
	}>;
	expect(rows).toEqual([{ entry_id: "f1" }]);
});

test("大会话同步期间让出事件循环（能观察到中间偏移）", async () => {
	const lines = [HEAD];
	for (let i = 0; i < 1000; i++) {
		lines.push(
			JSON.stringify({
				type: "message",
				id: `m${i}`,
				parentId: null,
				timestamp: "2026-12-10T04:00:00.000Z",
				message: { role: "user", content: `第 ${i} 条消息` },
			}),
		);
	}
	writeFileSync(file, `${lines.join("\n")}\n`);
	const size = statSync(file).size;

	// 同步期间用 0ms 轮询观察状态偏移：分块提交 + 让出的实现会暴露中间偏移
	const observed: number[] = [];
	const poll = setInterval(() => {
		const st = state();
		if (st) observed.push(st.offset);
	}, 0);
	try {
		await syncSession(db, { id: "s1", piSessionFile: file });
	} finally {
		clearInterval(poll);
	}
	expect(rowCount()).toBe(1000);
	expect(state()!.offset).toBe(size);
	expect(observed.some((o) => o > 0 && o < size)).toBe(true);
});
