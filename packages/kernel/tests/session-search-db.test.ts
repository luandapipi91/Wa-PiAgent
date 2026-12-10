// 会话搜索库的健壮性：损坏文件自愈（索引是可删除重建的派生数据）。
import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	closeAllSessionSearchDbs,
	openSessionSearchDb,
} from "../src/session-search/db";

const dirs: string[] = [];

function tmpDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "session-search-db-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	closeAllSessionSearchDbs();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("损坏的 session-search.db：删除后自愈重建，不抛给调用方", () => {
	const dir = tmpDir();
	// 损坏库：垃圾字节（SQLite 打开/建表时抛 "file is not a database"）
	writeFileSync(join(dir, "session-search.db"), "this is not a sqlite database");

	const db = openSessionSearchDb(dir);
	const table = db
		.query(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_messages'",
		)
		.get();
	expect(table).toBeTruthy();
	// 自愈后能正常写入
	db.run(
		"INSERT INTO session_messages (session_id, entry_id, role, ts, text) VALUES ('s1','e1','user',1,'x')",
	);
	expect(
		(
			db.query("SELECT COUNT(*) AS n FROM session_messages").get() as {
				n: number;
			}
		).n,
	).toBe(1);
});

test("目录只读等无法建库时抛错（由启动方降级）", () => {
	// 用一个文件路径当目录：mkdirSync/Database 必然失败 → 抛给调用方
	const fileAsDir = join(tmpDir(), "not-a-dir");
	writeFileSync(fileAsDir, "x");
	expect(() => openSessionSearchDb(join(fileAsDir, "sub"))).toThrow();
});
