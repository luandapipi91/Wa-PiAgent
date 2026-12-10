// 会话正文查询：FTS5 命中（bigram）+ 单字/零命中子串兜底 + 片段。
import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	closeAllSessionSearchDbs,
	openSessionSearchDb,
} from "../src/session-search/db";
import { makeSnippet, searchSessions } from "../src/session-search/search";
import { bigram } from "../src/memory/bigram";

let dir: string;
let db: ReturnType<typeof openSessionSearchDb>;

function insert(
	sessionId: string,
	entryId: string,
	text: string,
	ts: number,
	role = "user",
): void {
	db.run(
		"INSERT INTO session_messages (session_id, entry_id, role, ts, text) VALUES (?, ?, ?, ?, ?)",
		[sessionId, entryId, role, ts, text],
	);
	db.run(
		"INSERT INTO session_messages_fts (body, session_id, entry_id) VALUES (?, ?, ?)",
		[bigram(text), sessionId, entryId],
	);
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "session-search-q-"));
	db = openSessionSearchDb(dir);
	insert("s1", "e1", "帮我打包发版", 1);
	insert("s1", "e2", "好的，开始打包", 2, "assistant");
	insert("s2", "f1", "检查内置 mcp 版本", 3);
	insert("s2", "f2", " unrelated 文本 ", 4);
	insert("s3", "g1", "🎉打包🎉成功", 5);
});

afterEach(() => {
	closeAllSessionSearchDbs();
	rmSync(dir, { recursive: true, force: true });
});

const VISIBLE = new Set(["s1", "s2", "s3"]);

test("两个字的中文词命中，同一会话只返回最新一条", () => {
	const r = searchSessions(db, "打包", VISIBLE);
	expect(r).toHaveLength(2);
	expect(r.find((h) => h.sessionId === "s1")!.entryId).toBe("e2");
	// 按会话最新命中消息的 ts 倒序
	expect(r.map((h) => h.sessionId)).toEqual(["s3", "s1"]);
});

test("一个字的查询走子串兜底", () => {
	const r = searchSessions(db, "包", VISIBLE);
	expect(r.map((h) => h.sessionId).sort()).toEqual(["s1", "s3"]);
});

test("英文大小写不敏感", () => {
	const r = searchSessions(db, "MCP", VISIBLE);
	expect(r).toHaveLength(1);
	expect(r[0].entryId).toBe("f1");
});

test("不可见的会话被排除", () => {
	expect(searchSessions(db, "打包", new Set(["s2"]))).toEqual([]);
	const r = searchSessions(db, "mcp", new Set(["s2"]));
	expect(r.map((h) => h.sessionId)).toEqual(["s2"]);
});

test("limit 生效", () => {
	expect(searchSessions(db, "打包", VISIBLE, 1)).toHaveLength(1);
});

test("查询含 % _ \\ \" 不抛错且按字面匹配", () => {
	insert("s4", "h1", "进度 100% 完成_a", 6);
	const r = searchSessions(db, "100%", new Set([...VISIBLE, "s4"]));
	expect(r.map((h) => h.sessionId)).toEqual(["s4"]);
	expect(searchSessions(db, '"', VISIBLE)).toEqual([]);
	expect(searchSessions(db, "（）", VISIBLE)).toEqual([]);
});

test("makeSnippet：命中处前后各约 60 字，折叠空白，截断处带省略号", () => {
	expect(
		makeSnippet("前".repeat(100) + "关键字" + "后".repeat(100), "关键字", 60),
	).toBe("前".repeat(60) + "关键字" + "后".repeat(60) + "…");
	expect(makeSnippet("a  b\n 关键字", "关键字")).toBe("a b 关键字");
});

test("makeSnippet：不切断代理对", () => {
	const s = makeSnippet("🎉".repeat(80) + "关键字", "关键字");
	// 无孤立代理项
	expect(
		/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s),
	).toBe(false);
	expect(s).toContain("关键字");
});
