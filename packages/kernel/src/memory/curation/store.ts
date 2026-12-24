// 整理的存储层：文档 / 会话 / 运行 / 修订 / 任务状态的唯一读写入口。
//
// 表结构来自 schema v4 的六张新表（memory_docs / memory_sessions / memory_runs /
// memory_revisions / memory_task_state / memory_sources），DAO 风格与 dao.ts 一致：
// Database + 手工 snake_case → camelCase 映射，不走 ORM。
//
// 2026-12-24：修订快照与回滚只涉及 memory_docs（摘要文档），永不触碰 memories 零散条目。
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type {
  MemoryDocRecord,
  MemoryRunDetail,
  MemoryRunRecord,
  MemorySessionRecord,
  MemorySessionStatus,
  MemoryTaskState,
} from "./types";

/** 修订快照结构（memory_revisions.snapshot 的 JSON 形态；列名保持 DB 原样）：只含摘要文档 */
export interface RevisionSnapshot {
  docs: Array<{
    doc_key: string;
    scope: string;
    project_id: string | null;
    content: string;
    updated_at: number;
    revision: number;
    model: string | null;
    prompt_version: string | null;
  }>;
}

/** memory_runs.detail 列（JSON）→ 对象；NULL / 损坏按 null（历史运行、异常写入） */
function parseRunDetail(raw: string | null): MemoryRunDetail | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as MemoryRunDetail;
    if (!v || typeof v !== "object" || !Array.isArray(v.summaries) || !Array.isArray(v.failed) || !Array.isArray(v.windowEmpty)) return null;
    return v;
  } catch {
    return null;
  }
}

/** memory_task_state.regenerate_docs（JSON 数组列）→ string[]；损坏 / NULL 按空数组 */
function parseDocKeyList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** memory_task_state 行缺失时的默认值（与 DDL DEFAULT 对齐） */
const DEFAULT_TASK_STATE: MemoryTaskState = {
  paused: false,
  curationModel: null,
  lastScanAt: null,
  nextScanAt: null,
  lastSuccessAt: null,
  consecutiveFailures: 0,
  lastError: null,
  consolidationCursor: null,
  regenerateDocs: [],
};

/** 自动摘要文档 key：global:profile 或 project:<id>:summary（可删除并由整理器重新生成；notes 不算） */
function isAutoSummaryDocKey(docKey: string): boolean {
  return docKey === "global:profile" || /^project:[^:]+:summary$/.test(docKey);
}

/** 用户手写备注文档：回滚永不覆盖（restore 两侧都跳过） */
function isNotesDoc(docKey: string): boolean {
  return docKey.endsWith(":notes");
}

interface RawDocRow {
  doc_key: string;
  scope: string;
  project_id: string | null;
  content: string;
  updated_at: number;
  revision: number;
  model: string | null;
  prompt_version: string | null;
}

function toDoc(r: RawDocRow): MemoryDocRecord {
  return {
    docKey: r.doc_key,
    scope: r.scope as MemoryDocRecord["scope"],
    projectId: r.project_id,
    content: r.content,
    updatedAt: r.updated_at,
    revision: r.revision,
    model: r.model,
    promptVersion: r.prompt_version,
  };
}

interface RawSessionRow {
  session_id: string;
  source_type: string;
  source_ref: string | null;
  project_id: string | null;
  status: string;
  raw_memory: string;
  session_summary: string;
  keywords: string;
  profile_hints: string | null;
  extracted_through: string | null;
  usage_count: number;
  last_used_at: number | null;
  model: string | null;
  prompt_version: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

/** profile_hints 列（JSON 数组）→ string[]；损坏 / NULL 按空数组处理 */
function parseHints(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function toSession(r: RawSessionRow): MemorySessionRecord {
  return {
    sessionId: r.session_id,
    sourceType: r.source_type as MemorySessionRecord["sourceType"],
    sourceRef: r.source_ref ?? "",
    projectId: r.project_id,
    status: r.status as MemorySessionStatus,
    rawMemory: r.raw_memory,
    sessionSummary: r.session_summary,
    keywords: r.keywords,
    profileHints: parseHints(r.profile_hints),
    extractedThrough: r.extracted_through,
    usageCount: r.usage_count,
    lastUsedAt: r.last_used_at,
    model: r.model,
    promptVersion: r.prompt_version,
    error: r.error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

interface RawTaskRow {
  paused: number;
  curation_model: string | null;
  last_scan_at: number | null;
  next_scan_at: number | null;
  last_success_at: number | null;
  consecutive_failures: number;
  last_error: string | null;
  consolidation_cursor: string | null;
  regenerate_docs: string | null;
}

function toTask(r: RawTaskRow): MemoryTaskState {
  return {
    paused: r.paused === 1,
    curationModel: r.curation_model,
    lastScanAt: r.last_scan_at,
    nextScanAt: r.next_scan_at,
    lastSuccessAt: r.last_success_at,
    consecutiveFailures: r.consecutive_failures,
    lastError: r.last_error,
    consolidationCursor: r.consolidation_cursor,
    regenerateDocs: parseDocKeyList(r.regenerate_docs),
  };
}

export class CurationStore {
  constructor(private db: Database) {}

  // ---- 文档（memory_docs）----

  getDoc(docKey: string): MemoryDocRecord | null {
    const r = this.db.query("SELECT * FROM memory_docs WHERE doc_key = ?").get(docKey) as RawDocRow | null;
    return r ? toDoc(r) : null;
  }

  listDocs(scope: "global" | "project", projectId: string | null): MemoryDocRecord[] {
    const rows =
      scope === "global"
        ? (this.db.query("SELECT * FROM memory_docs WHERE scope = 'global' ORDER BY doc_key").all() as RawDocRow[])
        : (this.db
            .query("SELECT * FROM memory_docs WHERE scope = 'project' AND project_id IS ? ORDER BY doc_key")
            .all(projectId) as RawDocRow[]);
    return rows.map(toDoc);
  }

  /** 新增或更新文档；revision 在原值上 +1（首写为 1），updated_at 取当前时间 */
  upsertDoc(input: {
    docKey: string;
    scope: "global" | "project";
    projectId: string | null;
    content: string;
    model: string | null;
    promptVersion: string | null;
  }): MemoryDocRecord {
    this.db.run(
      `INSERT INTO memory_docs (doc_key, scope, project_id, content, updated_at, revision, model, prompt_version)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(doc_key) DO UPDATE SET
         scope = excluded.scope,
         project_id = excluded.project_id,
         content = excluded.content,
         updated_at = excluded.updated_at,
         revision = memory_docs.revision + 1,
         model = excluded.model,
         prompt_version = excluded.prompt_version`,
      [
        input.docKey,
        input.scope,
        input.projectId,
        input.content,
        Date.now(),
        input.model,
        input.promptVersion,
      ],
    );
    return this.getDoc(input.docKey)!;
  }

  /** 删除摘要文档行（只允许自动摘要：global:profile / project:<id>:summary；notes 永不可删） */
  deleteDoc(docKey: string): void {
    if (!isAutoSummaryDocKey(docKey)) throw new Error(`不可删除的文档：${docKey}（用户备注不可删）`);
    this.db.run("DELETE FROM memory_docs WHERE doc_key = ?", [docKey]);
  }

  // ---- 任务状态（memory_task_state 单行，id=1）----

  getTaskState(): MemoryTaskState {
    const r = this.db.query("SELECT * FROM memory_task_state WHERE id = 1").get() as RawTaskRow | null;
    return r ? toTask(r) : { ...DEFAULT_TASK_STATE };
  }

  /** 读出当前值合并 patch 后整行 UPSERT；返回合并后的状态 */
  updateTaskState(patch: Partial<MemoryTaskState>): MemoryTaskState {
    const next: MemoryTaskState = { ...this.getTaskState(), ...patch };
    this.db.run(
      `INSERT INTO memory_task_state
         (id, paused, curation_model, last_scan_at, next_scan_at, last_success_at, consecutive_failures, last_error, consolidation_cursor, regenerate_docs)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         paused = excluded.paused,
         curation_model = excluded.curation_model,
         last_scan_at = excluded.last_scan_at,
         next_scan_at = excluded.next_scan_at,
         last_success_at = excluded.last_success_at,
         consecutive_failures = excluded.consecutive_failures,
         last_error = excluded.last_error,
         consolidation_cursor = excluded.consolidation_cursor,
         regenerate_docs = excluded.regenerate_docs`,
      [
        next.paused ? 1 : 0,
        next.curationModel,
        next.lastScanAt,
        next.nextScanAt,
        next.lastSuccessAt,
        next.consecutiveFailures,
        next.lastError,
        next.consolidationCursor,
        JSON.stringify(next.regenerateDocs ?? []),
      ],
    );
    return next;
  }

  // ---- 整理运行（memory_runs）----

  /**
   * 开启一次整理运行。进行中落库为 'running'（TEXT 列无 CHECK 约束，TS 层 cast
   * 以不扩充简报规定的四种终态联合类型）；finishRun 后落到终态之一。
   */
  startRun(trigger: MemoryRunRecord["trigger"], model: string | null, promptVersion: string): MemoryRunRecord {
    const id = randomUUID();
    const startedAt = Date.now();
    this.db.run(
      `INSERT INTO memory_runs (id, trigger, started_at, status, model, prompt_version)
       VALUES (?, ?, ?, 'running', ?, ?)`,
      [id, trigger, startedAt, model, promptVersion],
    );
    return {
      id,
      trigger,
      startedAt,
      finishedAt: null,
      status: "running" as MemoryRunRecord["status"],
      sessionsProcessed: 0,
      tokensIn: 0,
      tokensOut: 0,
      model,
      promptVersion,
      revisionId: null,
      error: null,
      detail: null,
    };
  }

  /** 按 patch 更新运行终态字段（只动传入的字段）；detail 对象序列化为 JSON 列 */
  finishRun(id: string, patch: Partial<MemoryRunRecord>): void {
    const map: Array<[keyof MemoryRunRecord, string]> = [
      ["finishedAt", "finished_at"],
      ["status", "status"],
      ["sessionsProcessed", "sessions_processed"],
      ["tokensIn", "tokens_in"],
      ["tokensOut", "tokens_out"],
      ["model", "model"],
      ["promptVersion", "prompt_version"],
      ["revisionId", "revision_id"],
      ["error", "error"],
    ];
    const sets: string[] = [];
    const params: SQLQueryBindings[] = [];
    for (const [key, col] of map) {
      if (patch[key] !== undefined) {
        sets.push(`${col} = ?`);
        params.push(patch[key] as SQLQueryBindings);
      }
    }
    if (patch.detail !== undefined) {
      sets.push("detail = ?");
      params.push(patch.detail ? JSON.stringify(patch.detail) : null);
    }
    if (sets.length === 0) return;
    this.db.run(`UPDATE memory_runs SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
  }

  /** 最近运行记录（任务面板历史；started_at 倒序，limit 裁剪）；detail 列解析为对象 */
  listRuns(limit = 20): MemoryRunRecord[] {
    const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20;
    const rows = this.db
      .query("SELECT * FROM memory_runs ORDER BY started_at DESC LIMIT ?")
      .all(cap) as Array<{
      id: string;
      trigger: string;
      started_at: number;
      finished_at: number | null;
      status: string;
      sessions_processed: number;
      tokens_in: number;
      tokens_out: number;
      model: string | null;
      prompt_version: string | null;
      revision_id: string | null;
      error: string | null;
      detail: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      trigger: r.trigger as MemoryRunRecord["trigger"],
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      status: r.status as MemoryRunRecord["status"],
      sessionsProcessed: r.sessions_processed,
      tokensIn: r.tokens_in,
      tokensOut: r.tokens_out,
      model: r.model,
      promptVersion: r.prompt_version,
      revisionId: r.revision_id,
      error: r.error,
      detail: parseRunDetail(r.detail),
    }));
  }

  // ---- 修订快照（memory_revisions）----

  /** 当前库整理态快照（只含 docs 全集；不写修订行） */
  currentSnapshot(): RevisionSnapshot {
    const docs = this.db.query("SELECT * FROM memory_docs").all() as RevisionSnapshot["docs"];
    return { docs };
  }

  createRevision(
    kind: "consolidation" | "manual" | "rollback" | "migration",
    meta: { runId?: string | null; model?: string | null; promptVersion?: string | null } = {},
  ): string {
    const id = randomUUID();
    const snapshot = JSON.stringify(this.currentSnapshot() satisfies RevisionSnapshot);
    this.db.run(
      `INSERT INTO memory_revisions (id, created_at, kind, run_id, model, prompt_version, snapshot)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, Date.now(), kind, meta.runId ?? null, meta.model ?? null, meta.promptVersion ?? null, snapshot],
    );
    return id;
  }

  /** 修订元数据列表（不含快照正文，created_at 倒序）；offset/limit 分页，无参返回全部（内部前后对比用） */
  listRevisions(opts: { offset?: number; limit?: number } = {}): Array<{
    id: string;
    createdAt: number;
    kind: string;
    runId: string | null;
    model: string | null;
    promptVersion: string | null;
  }> {
    const { offset, limit } = opts;
    const paging =
      typeof limit === "number" && Number.isInteger(limit) && limit > 0
        ? ` LIMIT ${limit} OFFSET ${typeof offset === "number" && Number.isInteger(offset) && offset > 0 ? offset : 0}`
        : "";
    const rows = this.db
      .query(
        `SELECT id, created_at, kind, run_id, model, prompt_version FROM memory_revisions ORDER BY created_at DESC, rowid DESC${paging}`,
      )
      .all() as Array<{ id: string; created_at: number; kind: string; run_id: string | null; model: string | null; prompt_version: string | null }>;
    return rows.map((r) => ({
      id: r.id,
      createdAt: r.created_at,
      kind: r.kind,
      runId: r.run_id,
      model: r.model,
      promptVersion: r.prompt_version,
    }));
  }

  /** 修订总数（分页用） */
  countRevisions(): number {
    const r = this.db.query("SELECT COUNT(*) AS n FROM memory_revisions").get() as { n: number };
    return Number(r.n);
  }

  /** 回滚到快照：只恢复 memory_docs（清理快照外的非 notes 行，再重插快照中的非 notes 行；
   *  用户备注 doc_key 以 :notes 结尾永不覆盖——既不更新也不删除）。永不触碰 memories 零散条目。 */
  /** 按修订 id 读快照（前后对比用）；不存在 / 损坏抛错 */
  readRevisionSnapshot(id: string): RevisionSnapshot {
    return this.loadSnapshot(id);
  }

  private loadSnapshot(id: string): RevisionSnapshot {
    const row = this.db.query("SELECT snapshot FROM memory_revisions WHERE id = ?").get(id) as {
      snapshot: string;
    } | null;
    if (!row) throw new Error(`修订不存在：${id}`);
    let raw: unknown;
    try {
      raw = JSON.parse(row.snapshot);
    } catch {
      throw new Error(`修订快照损坏（非合法 JSON）：${id}`);
    }
    const snap = raw as { docs?: unknown };
    if (!snap || typeof snap !== "object" || !Array.isArray(snap.docs)) {
      throw new Error(`修订快照损坏（结构不完整）：${id}`);
    }
    // 旧格式快照（另含 knowledge/sources 键）只取 docs，忽略其余
    return { docs: snap.docs as RevisionSnapshot["docs"] };
  }

  restoreRevision(id: string): void {
    const snap = this.loadSnapshot(id);
    const tx = this.db.transaction(() => {
      // 文档：非 notes 的先清后插，notes 原样保留
      this.db.run("DELETE FROM memory_docs WHERE doc_key NOT LIKE '%:notes'");
      for (const d of snap.docs) {
        if (isNotesDoc(d.doc_key)) continue;
        this.db.run(
          `INSERT INTO memory_docs (doc_key, scope, project_id, content, updated_at, revision, model, prompt_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [d.doc_key, d.scope, d.project_id ?? null, d.content, d.updated_at, d.revision, d.model ?? null, d.prompt_version ?? null],
        );
      }
    });
    tx();
  }

  /** 在单个事务内执行调用方函数（嵌套调用由 SQLite savepoint 保证原子性） */
  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}
