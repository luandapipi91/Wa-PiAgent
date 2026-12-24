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
 * 运行产出明细（memory_runs.detail 的 JSON 形态，2026-12-24 二次摘要方案）：
 * - summaries：本次重新生成的摘要（原料条数 / 前后正文 / 是否截断 / 因预算丢弃的最旧条数）；
 * - failed：模型调用失败、未落库的组；
 * - windowEmpty：已有旧摘要但窗口内无条目、本次未动的 docKey。
 */
export interface MemoryRunDetail {
  summaries: Array<{
    docKey: string;
    scope: "global" | "project";
    projectId: string | null;
    label: string;
    entryCount: number;
    before: string;
    after: string;
    clipped: boolean;
    droppedCount: number;
  }>;
  failed: Array<{ docKey: string; label: string; error: string }>;
  windowEmpty: string[];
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
  /** 用户删除后待重生成的自动摘要 docKey（global:profile / project:<id>:summary）；下次合并纳入全部已提取会话、只重写这些文档 */
  regenerateDocs: string[];
}

/** 知识操作结果（写入 / 整理落点：落在哪个文档、产生哪个修订） */
export interface KnowledgeOpResult {
  docKey?: string;
  revisionId?: string;
}
