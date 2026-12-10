// 会话正文搜索库连接管理：<WA_PI_DIR>/session-search.db。
// 照记忆库的写法：连接缓存、WAL、busy_timeout；版本不符整库重建（自愈，不做增量迁移）。
// 索引是纯派生数据：损坏（file is not a database 等）时删掉重建一次，仍失败才抛给启动方降级。
import { Database } from "bun:sqlite";
import { mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { SCHEMA_SQL, SCHEMA_VERSION } from "./schema";

const cache = new Map<string, Database>();

export function sessionSearchDbPath(waPiDir: string): string {
	return join(waPiDir, "session-search.db");
}

/** 打开并初始化一个库连接（可能抛：目录不可写、文件损坏且重建后仍不可用） */
function initDb(path: string): Database {
	const db = new Database(path, { create: true });
	db.run("PRAGMA journal_mode = WAL");
	db.run("PRAGMA busy_timeout = 5000");
	const current = (
		db.query("PRAGMA user_version").get() as { user_version: number }
	).user_version;
	if (current !== SCHEMA_VERSION) {
		// 版本不符（含首次建库的 0）：丢掉三张表重建。索引是派生数据，重建成本可控。
		db.run("DROP TABLE IF EXISTS session_messages");
		db.run("DROP TABLE IF EXISTS session_messages_fts");
		db.run("DROP TABLE IF EXISTS session_index_state");
		db.run(SCHEMA_SQL);
		db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
	} else {
		// 表被手工删除时补建
		db.run(SCHEMA_SQL);
	}
	return db;
}

/** 打开（必要时新建）会话搜索库；同一路径重复调用返回同一连接 */
export function openSessionSearchDb(waPiDir: string): Database {
	const path = sessionSearchDbPath(waPiDir);
	const hit = cache.get(path);
	if (hit) return hit;

	mkdirSync(waPiDir, { recursive: true });
	let db: Database | undefined;
	try {
		db = initDb(path);
	} catch {
		// 损坏/半写坏的库：派生数据可丢，删掉（含 WAL）重建一次
		try {
			db?.close();
		} catch {}
		for (const p of [path, `${path}-wal`, `${path}-shm`]) {
			try {
				unlinkSync(p);
			} catch {}
		}
		db = initDb(path);
	}
	cache.set(path, db);
	return db;
}

/** 关闭并清空缓存（测试夹具用） */
export function closeAllSessionSearchDbs(): void {
	for (const db of cache.values()) db.close();
	cache.clear();
}
