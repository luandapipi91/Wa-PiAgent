// 整理存储层的记录类型（规格逐字落地）。
// DB 列均为 snake_case，本层用手工映射对齐 camelCase（与 dao.ts 同风格）。

/** 原料层会话的处理状态 */
export type MemorySessionStatus = "pending" | "extracted" | "failed" | "skipped" | "polluted" | "pruned";

/** 摘要文档行（memory_docs） */
export interface MemoryDocRecord {
  docKey: string;
  scope: "global" | "project";
  projectId: string | null;
  content: string;
  updatedAt: number;
  revision: number;
  model: string | null;
  promptVersion: string | null;
}

/** 原料层会话行（memory_sessions） */
export interface MemorySessionRecord {
  sessionId: string;
  sourceType: "session" | "legacy_execution";
  sourceRef: string;
  projectId: string | null;
  status: MemorySessionStatus;
  rawMemory: string;
  sessionSummary: string;
  keywords: string;
  extractedThrough: string | null;
  usageCount: number;
  lastUsedAt: number | null;
  model: string | null;
  promptVersion: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 整理运行行（memory_runs） */
export interface MemoryRunRecord {
  id: string;
  trigger: "timer" | "startup" | "manual";
  startedAt: number;
  finishedAt: number | null;
  status: "ok" | "failed" | "held" | "skipped";
  sessionsProcessed: number;
  tokensIn: number;
  tokensOut: number;
  model: string | null;
  promptVersion: string | null;
  revisionId: string | null;
  error: string | null;
}

/** 内置整理任务状态（memory_task_state 单行） */
export interface MemoryTaskState {
  paused: boolean;
  curationModel: string | null;
  lastScanAt: number | null;
  nextScanAt: number | null;
  lastSuccessAt: number | null;
  consecutiveFailures: number;
  lastError: string | null;
  consolidationCursor: string | null;
}

/** 知识操作结果（写入 / 整理落点：落在哪个文档、产生哪个修订） */
export interface KnowledgeOpResult {
  docKey?: string;
  revisionId?: string;
}
