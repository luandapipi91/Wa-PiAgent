// 生命周期治理：来源删除传播（软删即失效、恢复即撤销）、保留清扫、使用信号记录。
// 规格口径：设计文档 §4.3.1「来源删除口径」、§4.4.5「生命周期与治理规则」。
//
// 与任务 4 的分工一致：SQL 落在 CurationStore（唯一读写入口），本层只做编排——
// 候选筛选 → 事务内逐行写 → 返回计数；时间阈值取 constants.ts 单一来源。
import type { Database } from "bun:sqlite";
import { CurationStore } from "./store";
import { KNOWLEDGE_RETENTION_DAYS, RAW_RETENTION_DAYS } from "./constants";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 来源删除传播：deletedSessionIds 里的会话进入回收站（软删）即视为来源已删除。
 * 把 origin='auto'、未锁定、未失效、且全部来源会话都已删除的知识立即标记
 * invalidated_at=now、invalidated_reason='source_deleted'（从检索与注入中消失）。
 * 返回本次新失效的条数；空列表直接返回 0。
 */
export function invalidateUnsupportedKnowledge(
  store: CurationStore,
  deletedSessionIds: string[],
  now?: number,
): number {
  if (deletedSessionIds.length === 0) return 0;
  const at = now ?? Date.now();
  const ids = store.listKnowledgeWithAllSourcesIn(deletedSessionIds);
  if (ids.length === 0) return 0;
  // 事务包裹：一次删除传播涉及多行，要么全部失效要么全部不动
  return store.runInTransaction(() => {
    for (const id of ids) {
      store.invalidateKnowledge(id, "source_deleted", at);
    }
    return ids.length;
  });
}

/**
 * 恢复传播：restoredSessionIds 里的会话从回收站恢复为活跃后，
 * 把因 source_deleted 失效、且至少有一个来源恢复的知识重新生效（清 invalidated_at/reason）。
 * 被其它原因（merged/过时等）失效的知识不在此列；返回恢复条数。
 * now 形参为对齐调用方签名保留：恢复不写任何时间戳（不当作新活动，避免影响 90 天归档判定）。
 */
export function restoreSupportedKnowledge(
  store: CurationStore,
  restoredSessionIds: string[],
  now?: number,
): number {
  void now;
  if (restoredSessionIds.length === 0) return 0;
  const ids = store.listSourceDeletedKnowledgeHitBy(restoredSessionIds);
  if (ids.length === 0) return 0;
  return store.runInTransaction(() => {
    for (const id of ids) {
      store.uninvalidateKnowledge(id);
    }
    return ids.length;
  });
}

/**
 * 保留清扫（软动作，可恢复）：
 * - 原料会话摘要：updated_at 早于 now-30d、status='extracted' 且近 30 天无 last_used_at → status='pruned'
 *   （不删原始会话 jsonl，按现有会话保留策略走）；
 * - 自动知识：origin='auto'、locked=0、未归档、未失效且
 *   MAX(last_used_at, updated_at, created_at) 早于 now-90d → archived=1。
 * 返回 { prunedRaw, archivedKnowledge } 计数。
 */
export function runRetentionSweep(
  store: CurationStore,
  now?: number,
): { prunedRaw: number; archivedKnowledge: number } {
  const at = now ?? Date.now();
  return store.runInTransaction(() => ({
    prunedRaw: store.pruneStaleSessions(at - RAW_RETENTION_DAYS * DAY_MS, at),
    archivedKnowledge: store.archiveStaleKnowledge(at - KNOWLEDGE_RETENTION_DAYS * DAY_MS, at),
  }));
}

/**
 * 使用信号：检索命中/读取记忆时调用。
 * knowledge 行 use_count+1、session 行 usage_count+1，last_used_at=now。
 */
export function recordMemoryUsage(db: Database, id: string, kind: "knowledge" | "session", now?: number): void {
  const at = now ?? Date.now();
  if (kind === "knowledge") {
    db.run("UPDATE memories SET use_count = IFNULL(use_count, 0) + 1, last_used_at = ? WHERE id = ?", [at, id]);
  } else {
    db.run("UPDATE memory_sessions SET usage_count = usage_count + 1, last_used_at = ? WHERE session_id = ?", [
      at,
      id,
    ]);
  }
}
