// 使用信号（2026-12-24 方案后仅记零散条目 knowledge 的使用）：检索命中/读取记忆时调用。
// memory_sessions 为历史只读表，不再写入。
import type { Database } from "bun:sqlite";

/** knowledge 行 use_count+1、last_used_at=now；session 为历史只读行，不计使用 */
export function recordMemoryUsage(db: Database, id: string, kind: "knowledge" | "session", now?: number): void {
  if (kind !== "knowledge") return;
  db.run("UPDATE memories SET use_count = IFNULL(use_count, 0) + 1, last_used_at = ? WHERE id = ?", [now ?? Date.now(), id]);
}
