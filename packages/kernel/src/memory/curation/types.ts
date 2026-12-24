// 整理存储层的记录类型（规格逐字落地）。
// DB 列均为 snake_case，本层用手工映射对齐 camelCase（与 dao.ts 同风格）。

/** 摘要文档行（memory_docs） */
export interface MemoryDocRecord {
  docKey: string;
  scope: "global" | "project";
  projectId: string | null;
  content: string;
  updatedAt: number;
  /** 首次生成时间（之后重生成不变；迁移前的存量文档回填为 updated_at） */
  createdAt: number | null;
  /** 原料指纹：该组全部有效条目的 id+created_at+updated_at 哈希（无指纹的旧文档/用户备注为 null） */
  sourceFingerprint: string | null;
  revision: number;
  model: string | null;
  promptVersion: string | null;
}

/** 整理运行行（memory_runs） */
export interface MemoryRunRecord {
  id: string;
  trigger: "timer" | "startup" | "manual";
  startedAt: number;
  finishedAt: number | null;
  status: "ok" | "failed" | "held" | "skipped" | "running";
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
 * - windowEmpty：已有旧摘要但窗口内无条目、本次未动的 docKey；
 * - skipped：原料记忆无变动（指纹一致）、本次跳过未生成的组。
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
  skipped: Array<{ docKey: string; label: string }>;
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
