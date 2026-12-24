// schema v4 迁移：memories 补 origin / locked / invalidated_at / invalidated_reason 四列，
// 新建 memory_sources / memory_docs / memory_sessions / memory_runs / memory_revisions / memory_task_state 六张表，
// 并把存量 v3 数据迁入新结构（画像 → global:profile 文档初稿并归档、知识标 legacy、执行衍生 legacy 会话）。
//
// 测试用 :memory: 库造 v3 形态存量库（同 v3 迁移测试的做法：硬编码旧形态建表 SQL）；
// 迁移里的整库备份只对文件库生效（:memory: 跳过），备份行为由 v3 迁移测试的文件库用例覆盖。
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { SCHEMA_SQL, SCHEMA_VERSION } from "../src/memory/schema";
import { migrateMemoryDb } from "../src/memory/migrations";

/** v3 形态的 memories 表（有 embedding / embed_meta，无 v4 四列），用于造存量库 */
const V3_MEMORIES_SQL = `
  CREATE TABLE memories (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, target TEXT NOT NULL,
    scope TEXT NOT NULL, project_id TEXT, content TEXT NOT NULL,
    title TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '', source TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    last_used_at INTEGER, use_count INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0, archived_at INTEGER,
    embedding BLOB, embed_meta TEXT
  );
  CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO schema_meta(key, value) VALUES ('schema_version', '3');
  -- 全局画像一条（迁移后合并进 global:profile 文档并归档）
  INSERT INTO memories(id, kind, target, scope, content, title, source, created_at, updated_at)
    VALUES ('p1','profile','user','global','用户画像原文：偏好中文交流','画像','agent',100,100);
  -- 项目知识一条（迁移后 origin='legacy'，保持活跃）
  INSERT INTO memories(id, kind, target, scope, project_id, content, title, source, created_at, updated_at)
    VALUES ('k1','knowledge','memory','project','proj-1','项目用 bun','知识','agent',101,101);
  -- 项目执行一条（迁移后保留为时间线，并衍生 legacy 会话）
  INSERT INTO memories(id, kind, target, scope, project_id, content, title, source, created_at, updated_at)
    VALUES ('e1','execution','memory','project','proj-1','执行了构建','执行','agent',102,102);
`;

function makeV3Db(): Database {
  const db = new Database(":memory:");
  db.run(V3_MEMORIES_SQL);
  return db;
}

function columnNames(db: Database, table: string): string[] {
  return (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
}

function tableNames(db: Database): string[] {
  return (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
    (r) => r.name,
  );
}

function schemaVersion(db: Database): string {
  const row = db.query("SELECT value FROM schema_meta WHERE key='schema_version'").get() as { value: string };
  return row.value;
}

function rowCount(db: Database, table: string): number {
  return (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

test("SCHEMA_VERSION 已升到 9", () => {
  // v7：memory_sessions.profile_hints + memory_runs.detail；v8：memory_task_state.regenerate_docs + 删除摘要补救；v9：memory_docs.created_at + source_fingerprint
  expect(SCHEMA_VERSION).toBe("9");
});

test("v3 存量库迁移到 v4：版本号、新表新列、画像合并归档、知识标 legacy、执行衍生会话、任务状态初始化", () => {
  const db = makeV3Db();
  try {
    migrateMemoryDb(db);

    // 版本号到 6（v4 迁移、v5 恢复画像可见性、v6 重置自动暂停）
    expect(schemaVersion(db)).toBe("9");
    // 六张新表都建出来了
    const tables = tableNames(db);
    expect(tables).toContain("memory_sources");
    expect(tables).toContain("memory_docs");
    expect(tables).toContain("memory_sessions");
    expect(tables).toContain("memory_runs");
    expect(tables).toContain("memory_revisions");
    expect(tables).toContain("memory_task_state");
    // memories 含四个新列
    const cols = columnNames(db, "memories");
    expect(cols).toContain("origin");
    expect(cols).toContain("locked");
    expect(cols).toContain("invalidated_at");
    expect(cols).toContain("invalidated_reason");

    // 画像 → global:profile 文档初稿（内容含原文）；v5 恢复迁移归档的画像行可见（archived=0）
    const doc = db
      .query("SELECT doc_key, scope, content, revision FROM memory_docs WHERE doc_key='global:profile'")
      .get() as { doc_key: string; scope: string; content: string; revision: number };
    expect(doc).toBeDefined();
    expect(doc.scope).toBe("global");
    expect(doc.content).toContain("用户画像原文：偏好中文交流");
    expect(doc.revision).toBe(1);
    const profile = db.query("SELECT archived, archived_at FROM memories WHERE id='p1'").get() as { archived: number; archived_at: number | null };
    expect(profile.archived).toBe(0);
    expect(profile.archived_at).toBeNull();

    // 未归档知识标 legacy（行保留、内容不动）
    const knowledge = db
      .query("SELECT origin, content, archived FROM memories WHERE id='k1'")
      .get() as { origin: string; content: string; archived: number };
    expect(knowledge.origin).toBe("legacy");
    expect(knowledge.content).toBe("项目用 bun");
    expect(knowledge.archived).toBe(0);

    // 执行衍生 legacy 会话（待提取原料），原执行行保留
    const session = db
      .query(
        "SELECT source_type, source_ref, project_id, status, raw_memory FROM memory_sessions WHERE session_id='legacy:e1'",
      )
      .get() as {
      source_type: string;
      source_ref: string;
      project_id: string | null;
      status: string;
      raw_memory: string;
    };
    expect(session).toBeDefined();
    expect(session.source_type).toBe("legacy_execution");
    expect(session.source_ref).toBe("e1");
    expect(session.project_id).toBe("proj-1");
    expect(session.status).toBe("pending");
    expect(session.raw_memory).toBe("执行了构建");
    expect(rowCount(db, "memory_sessions")).toBe(1);

    // 内置任务状态单行初始化
    const states = db
      .query("SELECT id, paused, curation_model FROM memory_task_state")
      .all() as Array<{ id: number; paused: number; curation_model: string | null }>;
    expect(states).toHaveLength(1);
    expect(states[0].id).toBe(1);
    expect(states[0].paused).toBe(0);
    expect(states[0].curation_model).toBeNull();
  } finally {
    db.close();
  }
});

test("迁移幂等：重复迁移不新增行", () => {
  const db = makeV3Db();
  try {
    migrateMemoryDb(db);
    const before = {
      memories: rowCount(db, "memories"),
      docs: rowCount(db, "memory_docs"),
      sessions: rowCount(db, "memory_sessions"),
      states: rowCount(db, "memory_task_state"),
    };

    expect(() => migrateMemoryDb(db)).not.toThrow();

    expect(rowCount(db, "memories")).toBe(before.memories);
    expect(rowCount(db, "memory_docs")).toBe(before.docs);
    expect(rowCount(db, "memory_sessions")).toBe(before.sessions);
    expect(rowCount(db, "memory_task_state")).toBe(before.states);
    expect(schemaVersion(db)).toBe("9");
  } finally {
    db.close();
  }
});

test("迁移防御重入：非 auto 的 origin 不被重复迁移改写回 legacy", () => {
  const db = makeV3Db();
  try {
    migrateMemoryDb(db);
    // 模拟迁移后整理器改写的知识行（origin 非 auto）与默认 auto 的新增行
    db.run("UPDATE memories SET origin='agent' WHERE id='k1'");
    db.run(
      "INSERT INTO memories(id, kind, target, scope, project_id, content, title, source, created_at, updated_at) " +
        "VALUES ('k2','knowledge','memory','project','proj-1','整理器新条目','新条目','agent',200,200)",
    );
    // 版本号回退到 3 → 重新进入 v4 迁移路径
    db.run("UPDATE schema_meta SET value='3' WHERE key='schema_version'");
    migrateMemoryDb(db);

    // agent 写入的 origin 保持不变；auto（默认值）行仍被标 legacy（迁移语义不变）
    const k1 = db.query("SELECT origin FROM memories WHERE id='k1'").get() as { origin: string };
    expect(k1.origin).toBe("agent");
    const k2 = db.query("SELECT origin FROM memories WHERE id='k2'").get() as { origin: string };
    expect(k2.origin).toBe("legacy");
    expect(schemaVersion(db)).toBe("9");
  } finally {
    db.close();
  }
});

test("全新库建表即含 v4 新列与六张新表", () => {
  const db = new Database(":memory:");
  try {
    db.run(SCHEMA_SQL);
    const cols = columnNames(db, "memories");
    expect(cols).toContain("origin");
    expect(cols).toContain("locked");
    expect(cols).toContain("invalidated_at");
    expect(cols).toContain("invalidated_reason");
    const tables = tableNames(db);
    expect(tables).toContain("memory_sources");
    expect(tables).toContain("memory_docs");
    expect(tables).toContain("memory_sessions");
    expect(tables).toContain("memory_runs");
    expect(tables).toContain("memory_revisions");
    expect(tables).toContain("memory_task_state");
  } finally {
    db.close();
  }
});


test("v5：只恢复迁移归档（archived_at NULL）的画像行，用户手动归档画像保持归档", () => {
  const db = makeV3Db();
  try {
    migrateMemoryDb(db);
    // 模拟用户手动归档一条画像（带 archived_at）
    db.run("UPDATE memories SET archived=1, archived_at=12345 WHERE id='p1'");
    db.run("UPDATE schema_meta SET value='4' WHERE key='schema_version'");
    migrateMemoryDb(db);
    const archived = db.query("SELECT archived, archived_at FROM memories WHERE id='p1'").get() as { archived: number; archived_at: number | null };
    expect(archived.archived).toBe(1);
    expect(archived.archived_at).toBe(12345);
  } finally {
    db.close();
  }
});


test("v6：自动暂停（paused=1 且连续失败>=3）重置为运行中，手动暂停保持", () => {
  const db = makeV3Db();
  try {
    migrateMemoryDb(db);
    db.run("UPDATE memory_task_state SET paused=1, consecutive_failures=3, last_error='x' WHERE id=1");
    db.run("UPDATE schema_meta SET value='5' WHERE key='schema_version'");
    migrateMemoryDb(db);
    const row = db.query("SELECT paused, consecutive_failures, last_error FROM memory_task_state WHERE id=1").get() as any;
    expect(row.paused).toBe(0);
    expect(row.consecutive_failures).toBe(0);
    expect(row.last_error).toBeNull();
  } finally { db.close(); }
});

// ---- v6 → v7：memory_runs.detail 与 memory_sessions.profile_hints 补列 ----

test("v6 存量库迁移到 v7/v8：三列补齐、数据保留、重复迁移幂等", () => {
  const db = new Database(":memory:");
  try {
    // 造 v6 形态：先按当前 DDL 建库，再删掉 v7 新列模拟旧表
    db.run(SCHEMA_SQL);
    db.exec("ALTER TABLE memory_runs DROP COLUMN detail");
    db.exec("ALTER TABLE memory_sessions DROP COLUMN profile_hints");
    db.run("INSERT INTO memory_runs (id, trigger, started_at, status) VALUES ('r1', 'timer', 1, 'ok')");
    db.run("INSERT INTO schema_meta(key, value) VALUES('schema_version', '6')");
    migrateMemoryDb(db);
    expect(schemaVersion(db)).toBe("9");
    const runCols = (db.query("PRAGMA table_info(memory_runs)").all() as Array<{ name: string }>).map((c) => c.name);
    const sessCols = (db.query("PRAGMA table_info(memory_sessions)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(runCols).toContain("detail");
    expect(sessCols).toContain("profile_hints");
    const run = db.query("SELECT * FROM memory_runs WHERE id = 'r1'").get() as Record<string, unknown>;
    expect(run.status).toBe("ok");
    expect(run.detail).toBeNull();
    // 幂等
    migrateMemoryDb(db);
    expect(schemaVersion(db)).toBe("9");
    expect((db.query("PRAGMA table_info(memory_runs)").all() as unknown[]).filter((c: any) => c.name === "detail")).toHaveLength(1);
  } finally {
    db.close();
  }
});

/** 造一个「已被第一版 v7 消费」的库：版本号 7、有 profile_hints/detail、缺 regenerate_docs（2026-12-24 事故现场） */
function makeConsumedV7Db(): Database {
  const db = new Database(":memory:");
  db.run(SCHEMA_SQL);
  db.exec("ALTER TABLE memory_task_state DROP COLUMN regenerate_docs");
  db.run("INSERT OR IGNORE INTO memory_task_state(id, paused, consolidation_cursor) VALUES(1, 0, '123')");
  db.run("INSERT INTO schema_meta(key, value) VALUES('schema_version', '7')");
  return db;
}

test("v7 已消费但缺 regenerate_docs 的库 → v8：补列、版本 8、重复迁移幂等", () => {
  const db = makeConsumedV7Db();
  try {
    migrateMemoryDb(db);
    expect(schemaVersion(db)).toBe("9");
    const cols = (db.query("PRAGMA table_info(memory_task_state)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain("regenerate_docs");
    const row = db.query("SELECT regenerate_docs, consolidation_cursor FROM memory_task_state WHERE id = 1").get() as { regenerate_docs: string; consolidation_cursor: string };
    expect(JSON.parse(row.regenerate_docs)).toEqual([]); // 没有删除过的库：标记为空，游标不动
    expect(row.consolidation_cursor).toBe("123");
    migrateMemoryDb(db);
    expect((db.query("PRAGMA table_info(memory_task_state)").all() as unknown[]).filter((c: any) => c.name === "regenerate_docs")).toHaveLength(1);
  } finally {
    db.close();
  }
});

test("v8 补救：用户删过摘要（manual 修订快照有、现在没有）但标记没写上 → 补进 regenerate_docs 并清游标", () => {
  const db = makeConsumedV7Db();
  try {
    const now = Date.now();
    const doc = (k: string, c: string) => ({ doc_key: k, scope: k.startsWith("global") ? "global" : "project", project_id: k.startsWith("global") ? null : "p1", content: c, updated_at: 1, revision: 1, model: null, prompt_version: null });
    const snap = (docs: unknown[]) => JSON.stringify({ docs, knowledge: [], sources: [] });
    // 现存：只有项目 A 摘要；全局画像与项目 B 摘要已被用户删除（文档行不在）
    db.run("INSERT INTO memory_docs (doc_key, scope, project_id, content, updated_at, revision) VALUES ('project:A:summary', 'project', 'A', 'A 摘要', 1, 1)");
    // manual #1：删全局画像之前的快照（含画像）
    db.run("INSERT INTO memory_revisions (id, created_at, kind, snapshot) VALUES ('m1', ?, 'manual', ?)", [now - 3000, snap([doc("global:profile", "画像"), doc("project:A:summary", "A"), doc("project:B:summary", "B")])]);
    // manual #2：删项目 B 之前的快照（画像已不在）
    db.run("INSERT INTO memory_revisions (id, created_at, kind, snapshot) VALUES ('m2', ?, 'manual', ?)", [now - 2000, snap([doc("project:A:summary", "A"), doc("project:B:summary", "B")])]);
    // 之后一次整理（consolidation）：不算用户删除，不参与补救
    db.run("INSERT INTO memory_revisions (id, created_at, kind, snapshot) VALUES ('c1', ?, 'consolidation', ?)", [now - 1000, snap([doc("project:A:summary", "A")])]);
    migrateMemoryDb(db);
    const row = db.query("SELECT regenerate_docs, consolidation_cursor FROM memory_task_state WHERE id = 1").get() as { regenerate_docs: string; consolidation_cursor: string | null };
    expect(JSON.parse(row.regenerate_docs).sort()).toEqual(["global:profile", "project:B:summary"]);
    expect(row.consolidation_cursor).toBeNull(); // 清游标：下次合并纳入全部已提取会话重写
  } finally {
    db.close();
  }
});

test("v8 补救不影响已回滚找回的文档：manual 快照有、现在也有 → 不标记", () => {
  const db = makeConsumedV7Db();
  try {
    const now = Date.now();
    const d = { doc_key: "global:profile", scope: "global", project_id: null, content: "画像", updated_at: 1, revision: 1, model: null, prompt_version: null };
    db.run("INSERT INTO memory_docs (doc_key, scope, project_id, content, updated_at, revision) VALUES ('global:profile', 'global', NULL, '画像', 1, 1)");
    db.run("INSERT INTO memory_revisions (id, created_at, kind, snapshot) VALUES ('m1', ?, 'manual', ?)", [now - 1000, JSON.stringify({ docs: [d], knowledge: [], sources: [] })]);
    migrateMemoryDb(db);
    const row = db.query("SELECT regenerate_docs, consolidation_cursor FROM memory_task_state WHERE id = 1").get() as { regenerate_docs: string; consolidation_cursor: string };
    expect(JSON.parse(row.regenerate_docs)).toEqual([]);
    expect(row.consolidation_cursor).toBe("123");
  } finally {
    db.close();
  }
});

test("v8 存量库迁移到 v9：memory_docs 补 created_at（回填 updated_at）与 source_fingerprint（NULL），版本 9，重复迁移幂等", () => {
  const db = new Database(":memory:");
  db.run(SCHEMA_SQL);
  // 模拟 v8 存量库：去掉 v9 两列并写入版本 8 + 一行存量文档
  db.exec("ALTER TABLE memory_docs DROP COLUMN created_at");
  db.exec("ALTER TABLE memory_docs DROP COLUMN source_fingerprint");
  db.run("INSERT INTO memory_docs (doc_key, scope, project_id, content, updated_at, revision) VALUES ('global:profile', 'global', NULL, '存量画像', 1700000000000, 1)");
  db.run("INSERT INTO schema_meta(key, value) VALUES('schema_version', '8')");
  try {
    migrateMemoryDb(db);
    expect(schemaVersion(db)).toBe("9");
    const cols = (db.query("PRAGMA table_info(memory_docs)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain("created_at");
    expect(cols).toContain("source_fingerprint");
    const row = db.query("SELECT created_at, source_fingerprint FROM memory_docs WHERE doc_key = 'global:profile'").get() as { created_at: number | null; source_fingerprint: string | null };
    expect(row.created_at).toBe(1700000000000);
    expect(row.source_fingerprint).toBeNull();
    migrateMemoryDb(db);
    expect(schemaVersion(db)).toBe("9");
  } finally {
    db.close();
  }
});
