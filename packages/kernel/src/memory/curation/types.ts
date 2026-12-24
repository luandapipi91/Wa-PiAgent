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
  /** 画像线索（仅 interactive 会话提取时保留；DB 存 JSON 数组，缺省空数组） */
  profileHints?: string[];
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
  /** 本次运行的产出明细（v7 新增；迁移前的历史运行为 null） */
  detail: MemoryRunDetail | null;
}

/**
 * 运行产出明细（memory_runs.detail 的 JSON 形态）：让用户看到「这次整理到底干了什么」。
 * - extractedSessions：Phase 1 本次提取 / 增量提取的会话（各带一句话摘要）；
 * - profile / projectSummaries：修订前后正文（仅列本次有改动的）；未改动则 profile 为 null、数组为空；
 * - knowledge：已应用的知识增删改明细（被守卫拒绝的 op 不在这里，见 rejectedOps）；
 * - held：改动过大被暂缓时的提案与原因（未落库，仅供审阅）；
 * - rejectedOps：守卫丢弃的 op 及原因（模型提了什么、为什么没生效）。
 */
export interface MemoryRunDetail {
  extractedSessions: Array<{ sessionId: string; title: string; projectId: string; summary: string }>;
  profile: { before: string; after: string } | null;
  projectSummaries: Array<{ projectId: string; projectName: string; before: string; after: string }>;
  knowledge: {
    added: Array<{ id: string; title: string; projectId: string }>;
    updated: Array<{ id: string; title: string; projectId: string }>;
    invalidated: Array<{ id: string; title: string; projectId: string; reason: string; replacedBy?: string }>;
    merged: Array<{ id: string; title: string; projectId: string; fromIds: string[] }>;
  };
  held: { proposal: unknown; reason: string } | null;
  rejectedOps: Array<{ op: string; index: number; reason: string }>;
}

/** 合并阶段的产出明细（不含 extractedSessions，那由编排层从提取结果累积） */
export type ConsolidationDetail = Omit<MemoryRunDetail, "extractedSessions">;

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
  /** 用户删除后待重生成的自动摘要 docKey（global:profile / project:<id>:summary）；下次合并纳入全部已提取会话、只重写这些文档 */
  regenerateDocs: string[];
}

/** 知识操作结果（写入 / 整理落点：落在哪个文档、产生哪个修订） */
export interface KnowledgeOpResult {
  docKey?: string;
  revisionId?: string;
}
