// 记忆库结构迁移（schema_meta.schema_version 驱动，按版本号顺序执行、幂等）。
//
// v1 → v2：项目身份从「cwd 的 basename」改为「项目登记 id」。
// 旧的 memories.project_id 里存的是 basename（如 "Wa-Pi"），迁移时：
//   1. 每个不同的 basename 各建一条 legacy 登记项（id = 新 uuid，path 暂空，label = 原名）；
//   2. 把该 basename 下的记忆改挂到新 id；
//   3. path 留空 —— 该项目下次真正被打开时，解析器会把真实路径补上（见 projects.ts）。
//
// v2 → v3：为 memories 增加 embedding / embed_meta 两列（本地语义检索用），
//   并把 page_size 从 4096 提升到 16384（必须在 VACUUM 时才能生效，见 migrateToV3）。
//
// v3 → v4：memories 补 origin / locked / invalidated_at / invalidated_reason 四列，
//   新建 memory_sources / memory_docs / memory_sessions / memory_runs / memory_revisions / memory_task_state 六张表，
//   并迁移存量数据（见 migrateToV4）：画像合并进 global:profile 文档初稿并归档原行、
//   未归档知识标 origin='legacy'、每条执行衍生一条 legacy 会话（待提取原料）、初始化内置任务状态。
// 迁移只跑一次：version 已是目标版本时直接返回。
import type { Database } from "bun:sqlite";
import { copyFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { SCHEMA_VERSION, V4_TABLES_SQL } from "./schema";

/** 目标版本（注意：必须在 openMemoryDb 写 schema_version **之前** 调用本函数） */
export function migrateMemoryDb(db: Database): void {
  const row = db
    .query("SELECT value FROM schema_meta WHERE key = 'schema_version'")
    .get() as { value: string } | null;
  // 无记录（全新库）视为 0：不会触发任何数据迁移，只落版本号
  const current = Number(row?.value ?? 0);

  if (current < 2) migrateProjectsToRegistry(db);
  if (current < 3) migrateToV3(db);
  if (current < 4) migrateToV4(db);
  if (current < 5) migrateToV5(db);
  if (current < 6) migrateToV6(db);
  if (current < 7) migrateToV7(db);
  if (current < 8) migrateToV8(db);
  if (current < 9) migrateToV9(db);

  db.run(
    "INSERT INTO schema_meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [SCHEMA_VERSION],
  );
}

/** v2：把 basename 形态的 project_id 换成登记 id（只处理非空值，global 条目的 NULL 不动） */
function migrateProjectsToRegistry(db: Database): void {
  const names = db
    .query(
      `SELECT DISTINCT project_id AS name FROM memories
       WHERE scope = 'project' AND project_id IS NOT NULL AND project_id <> ''`,
    )
    .all() as Array<{ name: string }>;
  if (names.length === 0) return;

  // 数据安全：迁移会改写 project_id（旧 basename → 登记 id），先整库备份一份，
  // 出问题时能直接换回。只备份一次；备份失败不阻断迁移（日志可见）。
  backupDb(db, "pre-v2.bak");

  const now = Date.now();
  const insertProject = db.prepare(
    "INSERT INTO memory_projects(id, path, label, created_at, last_seen_at) VALUES(?, NULL, ?, ?, ?)",
  );
  const rebind = db.prepare(
    "UPDATE memories SET project_id = ? WHERE project_id = ?",
  );

  // 默认工作区（无绑定项目）的历史会话，其 project_id 是 cwd 里的会话时间戳（纯数字）。
  // 新规则下所有默认工作区会话共用一个身份（解析时归一到 <WA_PI_DIR>/workdir），
  // 故迁移时把它们全部并到一条 label="workdir" 的登记项，避免历史记忆成 18 个孤岛。
  const bootNames = names.filter(({ name }) => /^\d+$/.test(name));
  if (bootNames.length > 0) {
    const bootId = randomUUID();
    insertProject.run(bootId, "workdir", now, now);
    for (const { name } of bootNames) rebind.run(bootId, name);
  }

  for (const { name } of names) {
    if (/^\d+$/.test(name)) continue; // 已在上面并入默认工作区身份
    const id = randomUUID();
    insertProject.run(id, name, now, now);
    rebind.run(id, name);
  }
  insertProject.finalize();
  rebind.finalize();
}

/** 迁移前整库备份：<db>.<suffix>（先 checkpoint，保证备份自包含 WAL 数据）。
 *  内存库不需要（无文件可拷）；同后缀已备份过则跳过；备份失败不阻断迁移（日志可见）。 */
function backupDb(db: Database, suffix: string): void {
  const file = db.filename;
  if (!file || file.startsWith(":memory:") || file.startsWith("file::memory:")) return;
  const backup = `${file}.${suffix}`;
  if (existsSync(backup)) return;
  try {
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    copyFileSync(file, backup);
  } catch (err) {
    console.error(`[memory-migrate] ${suffix} 备份失败（继续迁移）:`, err);
  }
}

/** v3：为 memories 增加 embedding / embed_meta 两列，并把 page_size 提升到 16K */
function migrateToV3(db: Database): void {
  const existing = (db.query("PRAGMA table_info(memories)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!existing.includes("embedding")) db.run("ALTER TABLE memories ADD COLUMN embedding BLOB");
  if (!existing.includes("embed_meta")) db.run("ALTER TABLE memories ADD COLUMN embed_meta TEXT");

  // page_size 只能在 VACUUM 时生效。512 维 float32 = 2048B/行恰好是 4096 页的一半，
  // 每页只放 1 行 → 膨胀 101%（实测 195MB → 391MB）；16K 页把膨胀压到 ~14%。
  // 内存库（:memory:）不做重建，测试与临时库不需要。
  const file = db.filename;
  if (!file || file.startsWith(":memory:") || file.startsWith("file::memory:")) return;
  const { page_size: pageSize } = db.query("PRAGMA page_size").get() as { page_size: number };
  if (pageSize >= 16384) return;

  // VACUUM 会重建整库，先做一次自包含备份（同 v2 的做法）。
  backupDb(db, "pre-v3.bak");
  // page_size 只在 VACUUM 时生效，而 WAL 下 VACUUM 不会改变页大小，
  // 必须先临时切出 WAL（生产库在 openMemoryDb 里已被设成 WAL），VACUUM 后再切回。
  // 任何一步失败都只降级记日志：记忆库必须仍能打开，只是页大小保持原值。
  const wasWal = journalMode(db) === "wal";
  try {
    const mode = (
      db.query("PRAGMA journal_mode = DELETE").get() as { journal_mode: string }
    ).journal_mode;
    if (mode === "wal") throw new Error(`journal_mode 未能切出 WAL（仍为 ${mode}）`);
    db.run("PRAGMA page_size = 16384");
    db.run("VACUUM");
  } catch (err) {
    console.error("[memory-migrate] v3 page_size 提升失败（页大小保持原值，记忆库仍可用）:", err);
  } finally {
    // 切回 WAL 必须执行，否则生产库会退回 DELETE 日志模式
    if (wasWal) {
      try {
        db.run("PRAGMA journal_mode = WAL");
      } catch (err) {
        console.error("[memory-migrate] v3 迁移后切回 WAL 失败:", err);
      }
    }
  }
}

/** v4：memories 补 origin / locked / invalidated_at / invalidated_reason 四列，
 *  建六张新表，并把存量数据迁入新结构。幂等：补列/建表查现状，数据迁移用 INSERT OR IGNORE。 */
function migrateToV4(db: Database): void {
  // 数据安全：迁移会归档画像行、改写知识行，先整库备份（文件库；备份失败不阻断）。
  backupDb(db, "pre-v4.bak");

  // 补列（已有的跳过；ALTER ADD COLUMN 带 NOT NULL 必须同时给 DEFAULT，SQLite 才允许）
  const existing = (db.query("PRAGMA table_info(memories)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!existing.includes("origin")) db.run("ALTER TABLE memories ADD COLUMN origin TEXT NOT NULL DEFAULT 'auto'");
  if (!existing.includes("locked")) db.run("ALTER TABLE memories ADD COLUMN locked INTEGER NOT NULL DEFAULT 0");
  if (!existing.includes("invalidated_at")) db.run("ALTER TABLE memories ADD COLUMN invalidated_at INTEGER");
  if (!existing.includes("invalidated_reason")) db.run("ALTER TABLE memories ADD COLUMN invalidated_reason TEXT");

  // 建六张新表（与全新建库共用同一份 DDL）
  db.run(V4_TABLES_SQL);

  // 未归档画像 → 合并进 global:profile 文档初稿（原文保留，多条用空行连接），原行归档留档。
  // 无画像行则不产生空文档。
  const profiles = db
    .query("SELECT content FROM memories WHERE kind='profile' AND archived=0 ORDER BY created_at, id")
    .all() as Array<{ content: string }>;
  if (profiles.length > 0) {
    const merged = profiles.map((p) => p.content).join("\n\n");
    db.run(
      "INSERT OR IGNORE INTO memory_docs(doc_key, scope, project_id, content, updated_at, revision) VALUES('global:profile', 'global', NULL, ?, ?, 1)",
      [merged, Date.now()],
    );
    db.run("UPDATE memories SET archived=1 WHERE kind='profile' AND archived=0");
  }

  // 未归档知识 → 迁移而来，标 legacy（行保留为活跃知识，embedding 等不动）；
  // 只标 auto（含 NULL）行，防御重入：整理器后续写入的 origin 不得被迁移改写
  db.run("UPDATE memories SET origin='legacy' WHERE kind='knowledge' AND archived=0 AND IFNULL(origin,'auto')='auto'");

  // 每条执行衍生一条 legacy 会话（待提取原料），执行行本身保留为只读时间线
  db.run(`
    INSERT OR IGNORE INTO memory_sessions(session_id, source_type, source_ref, project_id, status, raw_memory, created_at, updated_at)
    SELECT 'legacy:' || id, 'legacy_execution', id, project_id, 'pending', content, created_at, updated_at
    FROM memories
    WHERE kind='execution'
  `);

  // 内置任务状态单行初始化（默认开启；整理模型初始为空，首次读状态时固化为第一个可用模型——已无「跟随默认」）
  db.run("INSERT OR IGNORE INTO memory_task_state(id, paused) VALUES(1, 0)");
}

/** v5：修复 v4 迁移把画像行归档导致记忆页「已保存 0 / 归档 N」的可见性丢失。
 *  只恢复迁移归档的画像行（archived=1 且 archived_at IS NULL），用户手动归档的
 *  画像（archived_at 非空）保持归档；画像正文仍由 global:profile 文档注入，
 *  历史行恢复为活跃列表仅用于查看与检索，不重复注入。 */
function migrateToV5(db: Database): void {
  db.run(
    "UPDATE memories SET archived=0, archived_at=NULL WHERE kind='profile' AND archived=1 AND archived_at IS NULL",
  );
}

/** v6：修复整理模型通路后，重置此前因连续失败被自动暂停的任务状态（仅 paused=1 且
 *  consecutive_failures>=3 的自动暂停态；手动暂停且无连续失败的不动），恢复默认自动运行。 */
function migrateToV6(db: Database): void {
  db.run(
    "UPDATE memory_task_state SET paused=0, consecutive_failures=0, last_error=NULL WHERE id=1 AND paused=1 AND consecutive_failures >= 3",
  );
}

/** v7：memory_sessions 补 profile_hints 列（提取阶段产出的画像线索落库，供合并阶段消费）；
 *  memory_runs 补 detail 列（每次运行的产出明细 JSON，让用户看到这次整理干了什么）。
 *  ⚠ v7 已被用户库消费（版本号已写 7），此函数内容不可再改——新列一律开新版本号。 */
function migrateToV7(db: Database): void {
  const sessCols = (db.query("PRAGMA table_info(memory_sessions)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!sessCols.includes("profile_hints")) {
    db.run("ALTER TABLE memory_sessions ADD COLUMN profile_hints TEXT NOT NULL DEFAULT '[]'");
  }
  const runCols = (db.query("PRAGMA table_info(memory_runs)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!runCols.includes("detail")) {
    db.run("ALTER TABLE memory_runs ADD COLUMN detail TEXT");
  }
}

/** 自动摘要文档 key（可删除并由整理器重新生成）：global:profile 或 project:<id>:summary */
function isAutoSummaryDocKey(key: string): boolean {
  return key === "global:profile" || /^project:[^:]+:summary$/.test(key);
}

/**
 * v8：memory_task_state 补 regenerate_docs 列（用户删除自动摘要后待重生成的 docKey 列表）。
 *
 * 一次性补救（2026-12-24 事故）：该列曾误加进 v7，而 v7 已被用户库消费——列不存在时用户点「删除并重新生成」，
 * 文档删了、标记写不上（写列报错）。补救规则：扫 kind='manual' 修订（= 用户主动删除前的快照），
 * 快照里有、当前库里没有的自动摘要 → 视为「删了没标记」，补进 regenerate_docs 并清空合并游标，
 * 下次整理按重新生成流程（纳入全部已提取会话、只重写摘要）把它们写回来。已回滚找回的文档仍存在，不会被标记。
 */
function migrateToV8(db: Database): void {
  const taskCols = (db.query("PRAGMA table_info(memory_task_state)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!taskCols.includes("regenerate_docs")) {
    db.run("ALTER TABLE memory_task_state ADD COLUMN regenerate_docs TEXT NOT NULL DEFAULT '[]'");
  }
  const existing = new Set((db.query("SELECT doc_key FROM memory_docs").all() as Array<{ doc_key: string }>).map((r) => r.doc_key));
  const everSeen = new Set<string>();
  for (const row of db.query("SELECT snapshot FROM memory_revisions WHERE kind = 'manual'").all() as Array<{ snapshot: string }>) {
    try {
      const docs = (JSON.parse(row.snapshot) as { docs?: Array<{ doc_key?: unknown }> }).docs;
      if (!Array.isArray(docs)) continue;
      for (const d of docs) if (typeof d.doc_key === "string" && isAutoSummaryDocKey(d.doc_key)) everSeen.add(d.doc_key);
    } catch {
      // 损坏快照跳过（restoreRevision 对同样情况也会报错，这里不阻断迁移）
    }
  }
  const missing = [...everSeen].filter((k) => !existing.has(k));
  if (missing.length === 0) return;
  const cur = db.query("SELECT regenerate_docs FROM memory_task_state WHERE id = 1").get() as { regenerate_docs: string | null } | null;
  let curList: string[] = [];
  try {
    const v = cur?.regenerate_docs ? JSON.parse(cur.regenerate_docs) : [];
    curList = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    curList = [];
  }
  const merged = JSON.stringify([...new Set([...curList, ...missing])]);
  db.run(
    "INSERT INTO memory_task_state (id, paused, regenerate_docs, consolidation_cursor) VALUES (1, 0, ?, NULL)\n" +
     "     ON CONFLICT(id) DO UPDATE SET regenerate_docs = excluded.regenerate_docs, consolidation_cursor = NULL",
    [merged],
  );
}

/** v9：memory_docs 补 created_at（摘要首次生成时间，存量回填 updated_at）与 source_fingerprint
 *  （该组原料条目的指纹——判断记忆有没有变动）。指纹为 NULL 的存量摘要下次整理会重新生成一次。 */
function migrateToV9(db: Database): void {
  const cols = (db.query("PRAGMA table_info(memory_docs)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!cols.includes("created_at")) db.run("ALTER TABLE memory_docs ADD COLUMN created_at INTEGER");
  if (!cols.includes("source_fingerprint")) db.run("ALTER TABLE memory_docs ADD COLUMN source_fingerprint TEXT");
  db.run("UPDATE memory_docs SET created_at = updated_at WHERE created_at IS NULL");
}

/** 当前日志模式；查询失败时返回空串（交由调用方按「非 WAL」处理） */
function journalMode(db: Database): string {
  try {
    return (db.query("PRAGMA journal_mode").get() as { journal_mode: string })
      .journal_mode;
  } catch {
    return "";
  }
}
