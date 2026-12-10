// 会话正文搜索索引的表结构。
// 独立于 memories.db：可随时删除重建，不进备份与同步。
// 正文经 bigram 预处理后写入 FTS（两字中文词可检索），原始文本另存一份供片段用。
// v2：session_index_state 增加 head_hash（文件前 4KB 的 sha256），用于识别
//     「文件被替换成同尺寸/更长内容」——只靠 offset>size 检出不了这种场景。
export const SCHEMA_VERSION = 2;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_messages (
  session_id TEXT NOT NULL, entry_id TEXT NOT NULL, role TEXT NOT NULL, ts INTEGER NOT NULL, text TEXT NOT NULL,
  PRIMARY KEY (session_id, entry_id)
);
CREATE INDEX IF NOT EXISTS idx_session_messages_session_ts ON session_messages(session_id, ts);
CREATE VIRTUAL TABLE IF NOT EXISTS session_messages_fts USING fts5(
  body, session_id UNINDEXED, entry_id UNINDEXED, tokenize = 'unicode61'
);
CREATE TABLE IF NOT EXISTS session_index_state (
  session_id TEXT PRIMARY KEY, offset INTEGER NOT NULL, file_size INTEGER NOT NULL,
  head_hash TEXT NOT NULL DEFAULT ''
);
`;
