// 记忆库表结构（规格 §4 逐字落地）。
// 单库统管 global + project：用 scope / project_id 区分，取代原先的多目录树。
// v2：project_id 存「项目登记 id」（memory_projects.id），不再直接存 cwd basename ——
// 登记 id 稳定且唯一，同一个项目可挂多条路径（改名/移动后新路径并入原项目）。
// v3：新增 embedding / embed_meta 两列，供本地语义检索使用（见 specs/2026-09-30-memory-semantic-search.md）。
//     embed_meta 存模型指纹（model:dtype:dim），指纹不匹配即视为「未索引」，由后台任务回填。
// v7：memory_sessions 补 profile_hints、memory_runs 补 detail；v8：memory_task_state 补 regenerate_docs（删摘要待重生成标记）；
// v9：memory_docs 补 created_at（摘要首次生成时间）与 source_fingerprint（原料指纹，判断记忆有没有变动）。
// v4：memories 补 origin / locked / invalidated_at / invalidated_reason 四列（生命周期治理：
//     来源、锁定、失效标记），并新建六张表：原料层 memory_sessions、来源关联 memory_sources、
//     摘要文档 memory_docs、运行记录 memory_runs、修订快照 memory_revisions、内置任务状态 memory_task_state。
export const SCHEMA_VERSION = "9";

// v4 六张新表。单独导出：SCHEMA_SQL（全新建库）与 migrateToV4（存量库补表）共用同一份 DDL，
// 避免两处各写一份漂移。全部 IF NOT EXISTS，可重复执行。
export const V4_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS memory_sources (
  memory_id   TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_id   TEXT NOT NULL,
  PRIMARY KEY (memory_id, source_type, source_id)
);
CREATE TABLE IF NOT EXISTS memory_docs (
  doc_key        TEXT PRIMARY KEY,
  scope          TEXT NOT NULL,
  project_id     TEXT,
  content        TEXT NOT NULL,
  updated_at     INTEGER NOT NULL,
  created_at     INTEGER,
  source_fingerprint TEXT,
  revision       INTEGER NOT NULL DEFAULT 0,
  model          TEXT,
  prompt_version TEXT
);
CREATE TABLE IF NOT EXISTS memory_sessions (
  session_id        TEXT PRIMARY KEY,
  source_type       TEXT NOT NULL,
  source_ref        TEXT,
  project_id        TEXT,
  status            TEXT NOT NULL DEFAULT 'pending',
  raw_memory        TEXT NOT NULL DEFAULT '',
  session_summary   TEXT NOT NULL DEFAULT '',
  keywords          TEXT NOT NULL DEFAULT '',
  profile_hints     TEXT NOT NULL DEFAULT '[]',
  extracted_through TEXT,
  usage_count       INTEGER NOT NULL DEFAULT 0,
  last_used_at      INTEGER,
  model             TEXT,
  prompt_version    TEXT,
  error             TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_runs (
  id                 TEXT PRIMARY KEY,
  trigger            TEXT NOT NULL,
  started_at         INTEGER NOT NULL,
  finished_at        INTEGER,
  status             TEXT NOT NULL,
  sessions_processed INTEGER NOT NULL DEFAULT 0,
  tokens_in          INTEGER NOT NULL DEFAULT 0,
  tokens_out         INTEGER NOT NULL DEFAULT 0,
  model              TEXT,
  prompt_version     TEXT,
  revision_id        TEXT,
  error              TEXT,
  detail             TEXT
);
CREATE TABLE IF NOT EXISTS memory_revisions (
  id             TEXT PRIMARY KEY,
  created_at     INTEGER NOT NULL,
  kind           TEXT NOT NULL,
  run_id         TEXT,
  model          TEXT,
  prompt_version TEXT,
  snapshot       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_task_state (
  id                   INTEGER PRIMARY KEY CHECK(id = 1),
  paused               INTEGER NOT NULL DEFAULT 0,
  curation_model       TEXT,
  last_scan_at         INTEGER,
  next_scan_at         INTEGER,
  last_success_at      INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error           TEXT,
  consolidation_cursor TEXT,
  regenerate_docs      TEXT NOT NULL DEFAULT '[]'
);
`;

/**
 * 嵌入向量维度。
 * 单一来源：embedder 与 vector-ext 都从这里导入，避免两处硬编码各自漂移
 * （两个模块保持互不依赖，只共同依赖本文件）。
 */
export const EMBED_DIM = 768;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memories (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  target       TEXT NOT NULL,
  scope        TEXT NOT NULL,
  project_id   TEXT,
  content      TEXT NOT NULL,
  title        TEXT NOT NULL,
  tags         TEXT NOT NULL DEFAULT '',
  source       TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  use_count    INTEGER NOT NULL DEFAULT 0,
  archived     INTEGER NOT NULL DEFAULT 0,
  archived_at  INTEGER,
  embedding    BLOB,
  embed_meta   TEXT,
  origin             TEXT NOT NULL DEFAULT 'auto',
  locked             INTEGER NOT NULL DEFAULT 0,
  invalidated_at     INTEGER,
  invalidated_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_mem_layer  ON memories(archived, scope, project_id, kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_mem_recent ON memories(archived, updated_at DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  body,
  memory_id UNINDEXED,
  tokenize = 'unicode61'
);
CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS memory_projects (
  id           TEXT NOT NULL,
  path         TEXT,
  label        TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (id, path)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_project_path ON memory_projects(path);
CREATE INDEX IF NOT EXISTS idx_mem_project_label ON memory_projects(label);
${V4_TABLES_SQL}
`;
