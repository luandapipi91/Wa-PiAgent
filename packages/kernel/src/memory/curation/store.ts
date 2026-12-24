// 整理的存储层：文档 / 会话 / 运行 / 修订 / 任务状态的唯一读写入口。
//
// 表结构来自 schema v4 的六张新表（memory_docs / memory_sessions / memory_runs /
// memory_revisions / memory_task_state / memory_sources），DAO 风格与 dao.ts 一致：
// Database + 手工 snake_case → camelCase 映射，不走 ORM。
//
// FTS 约束（见 dao.ts 顶部）：本层 restoreRevision 会直接改写 / 删除 / 补插
// memories 的 knowledge 行（content/title/tags），每处都必须同步 memories_fts，
// 否则 bm25 / 子串检索与真实行漂移。
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { bigram } from "../bigram";
import type {
  MemoryDocRecord,
  MemoryRunDetail,
  MemoryRunRecord,
  MemorySessionRecord,
  MemorySessionStatus,
  MemoryTaskState,
} from "./types";

/** 修订快照结构（memory_revisions.snapshot 的 JSON 形态；列名保持 DB 原样） */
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
  knowledge: Array<{
    id: string;
    target: string | null;
    scope: string | null;
    project_id: string | null;
    content: string;
    title: string;
    tags: string | null;
    source: string | null;
    created_at: number | null;
    updated_at: number;
    archived: number | null;
    archived_at: number | null;
    origin: string | null;
    locked: number | null;
    invalidated_at: number | null;
    invalidated_reason: string | null;
  }>;
  sources: Array<{ memory_id: string; source_type: string; source_id: string }>;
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

  // ---- 原料层会话（memory_sessions）----

  getSession(sessionId: string): MemorySessionRecord | null {
    const r = this.db.query("SELECT * FROM memory_sessions WHERE session_id = ?").get(sessionId) as RawSessionRow | null;
    return r ? toSession(r) : null;
  }

  listSessions(opts: { status?: MemorySessionStatus; projectId?: string; limit?: number } = {}): MemorySessionRecord[] {
    const clauses: string[] = [];
    const params: SQLQueryBindings[] = [];
    if (opts.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts.projectId) {
      clauses.push("project_id = ?");
      params.push(opts.projectId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = typeof opts.limit === "number" && opts.limit > 0 ? ` LIMIT ${Math.floor(opts.limit)}` : "";
    const rows = this.db
      .query(`SELECT * FROM memory_sessions ${where} ORDER BY updated_at DESC${limit}`)
      .all(...params) as RawSessionRow[];
    return rows.map(toSession);
  }

  /** 主键冲突时整行更新（created_at 保留首写值，updated_at 走传入值） */
  upsertSession(rec: MemorySessionRecord): void {
    this.db.run(
      `INSERT INTO memory_sessions
         (session_id, source_type, source_ref, project_id, status, raw_memory, session_summary,
          keywords, profile_hints, extracted_through, usage_count, last_used_at, model, prompt_version, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         source_type = excluded.source_type,
         source_ref = excluded.source_ref,
         project_id = excluded.project_id,
         status = excluded.status,
         raw_memory = excluded.raw_memory,
         session_summary = excluded.session_summary,
         keywords = excluded.keywords,
         profile_hints = excluded.profile_hints,
         extracted_through = excluded.extracted_through,
         usage_count = excluded.usage_count,
         last_used_at = excluded.last_used_at,
         model = excluded.model,
         prompt_version = excluded.prompt_version,
         error = excluded.error,
         updated_at = excluded.updated_at`,
      [
        rec.sessionId,
        rec.sourceType,
        rec.sourceRef,
        rec.projectId,
        rec.status,
        rec.rawMemory,
        rec.sessionSummary,
        rec.keywords,
        JSON.stringify(rec.profileHints ?? []),
        rec.extractedThrough,
        rec.usageCount,
        rec.lastUsedAt,
        rec.model,
        rec.promptVersion,
        rec.error,
        rec.createdAt,
        rec.updatedAt,
      ],
    );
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

  /**
   * 对 docs 全集 + knowledge 全集（含归档 / 失效行）+ sources 全集拍快照。
   * knowledge 的 SELECT 刻意不含 embedding / embed_meta：BLOB 无法 JSON 序列化，
   * 且向量是派生数据——恢复后置 NULL 由后台任务重算（与 dao.updateContent 的失效策略一致）。
   */
  /** 当前库整理态快照（docs 全集 + knowledge 全集 + sources 全集；不写修订行） */
  currentSnapshot(): RevisionSnapshot {
    const docs = this.db.query("SELECT * FROM memory_docs").all() as RevisionSnapshot["docs"];
    const knowledge = this.db
      .query(
        `SELECT id, target, scope, project_id, content, title, tags, source,
                created_at, updated_at, archived, archived_at, origin, locked,
                invalidated_at, invalidated_reason
           FROM memories WHERE kind = 'knowledge'`,
      )
      .all() as RevisionSnapshot["knowledge"];
    const sources = this.db.query("SELECT * FROM memory_sources").all() as RevisionSnapshot["sources"];
    return { docs, knowledge, sources };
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

  /**
   * 回滚到快照：一个事务里恢复 memory_docs、knowledge 行与 memory_sources。
   * - docs：清理快照之外的非 notes 行，再重插快照中的非 notes 行；
   *   用户备注（doc_key 以 :notes 结尾）永不覆盖——既不更新也不删除。
   * - knowledge：清理快照之外新增的行（locked=1 的用户手写行除外，见下）；存在行只恢复内容九字段（content/title/tags/
   *   locked/origin/invalidated_at/invalidated_reason/archived/archived_at/updated_at），
   *   保留 use_count / last_used_at / created_at 等现场统计；快照有而当前缺失的行整行补插。
   *   locked=1 的知识行是用户手写数据，永不被整理器（含回滚）物理删除：快照之外
   *   新造的 locked 行原地幸存，其 FTS 与来源关联同步不动；快照内的行仍按九字段恢复
   *   （locked 本身在字段列表内，恢复为快照值是快照拍下时的既成状态）。
   * - sources：整表替换成快照。
   */
  /** 按修订 id 读快照（前后对比用）；不存在 / 损坏抛错 */
  readRevisionSnapshot(id: string): RevisionSnapshot {
    return this.loadSnapshot(id);
  }

  private loadSnapshot(id: string): RevisionSnapshot {
    const row = this.db.query("SELECT snapshot FROM memory_revisions WHERE id = ?").get(id) as {
      snapshot: string;
    } | null;
    if (!row) throw new Error(`修订不存在：${id}`);
    let snap: RevisionSnapshot;
    try {
      snap = JSON.parse(row.snapshot) as RevisionSnapshot;
    } catch {
      throw new Error(`修订快照损坏（非合法 JSON）：${id}`);
    }
    if (!Array.isArray(snap.docs) || !Array.isArray(snap.knowledge) || !Array.isArray(snap.sources)) {
      throw new Error(`修订快照损坏（结构不完整）：${id}`);
    }
    return snap;
  }

  restoreRevision(id: string): void {
    const snap = this.loadSnapshot(id);

    const tx = this.db.transaction(() => {
      // ① 文档：非 notes 的先清后插，notes 原样保留
      this.db.run("DELETE FROM memory_docs WHERE doc_key NOT LIKE '%:notes'");
      for (const d of snap.docs) {
        if (isNotesDoc(d.doc_key)) continue;
        this.db.run(
          `INSERT INTO memory_docs (doc_key, scope, project_id, content, updated_at, revision, model, prompt_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [d.doc_key, d.scope, d.project_id ?? null, d.content, d.updated_at, d.revision, d.model ?? null, d.prompt_version ?? null],
        );
      }

      // ② 知识行：先清快照之外的新增行（连带清 FTS），再逐行恢复。
      //    locked=1 永不被回滚删除：快照之外新造的 locked 行原地幸存，FTS 不动；
      //    其 id 先记下，sources 恢复时保留关联。
      const snapIds = snap.knowledge.map((k) => k.id);
      const notInSnap = snapIds.length > 0 ? ` AND id NOT IN (${snapIds.map(() => "?").join(",")})` : "";
      const lockedIds = (
        this.db
          .query(`SELECT id FROM memories WHERE kind = 'knowledge' AND IFNULL(locked, 0) = 1${notInSnap}`)
          .all(...snapIds) as Array<{ id: string }>
      ).map((r) => r.id);
      const removed = (
        this.db
          .query(`SELECT id FROM memories WHERE kind = 'knowledge' AND IFNULL(locked, 0) = 0${notInSnap}`)
          .all(...snapIds) as Array<{ id: string }>
      );
      for (const r of removed) {
        this.db.run("DELETE FROM memories_fts WHERE memory_id = ?", [r.id]);
      }
      this.db.run(`DELETE FROM memories WHERE kind = 'knowledge' AND IFNULL(locked, 0) = 0${notInSnap}`, snapIds);

      for (const k of snap.knowledge) {
        const res = this.db.run(
          // 内容回旧版 → embedding/embed_meta 一并置 NULL（与 dao.updateContent 同策略），
          // 否则残留旧内容的向量且指纹匹配，后台重算永不触发，语义检索持续错配
          `UPDATE memories SET content = ?, title = ?, tags = ?, locked = ?, origin = ?,
                  invalidated_at = ?, invalidated_reason = ?, archived = ?, archived_at = ?, updated_at = ?,
                  embedding = NULL, embed_meta = NULL
            WHERE id = ?`,
          [
            k.content,
            k.title,
            k.tags ?? "",
            k.locked ?? 0,
            k.origin ?? "auto",
            k.invalidated_at ?? null,
            k.invalidated_reason ?? null,
            k.archived ?? 0,
            k.archived_at ?? null,
            k.updated_at,
            k.id,
          ],
        );
        if (res.changes === 0) {
          // 快照有而当前缺失：整行补插（embedding / embed_meta 置 NULL，后台重算）
          this.db.run(
            `INSERT INTO memories
               (id, kind, target, scope, project_id, content, title, tags, source,
                created_at, updated_at, last_used_at, use_count, archived, archived_at,
                embedding, embed_meta, origin, locked, invalidated_at, invalidated_reason)
             VALUES (?, 'knowledge', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
            [
              k.id,
              k.target ?? "memory",
              k.scope ?? "global",
              k.project_id ?? null,
              k.content,
              k.title,
              k.tags ?? "",
              k.source ?? "agent",
              k.created_at ?? k.updated_at,
              k.updated_at,
              k.archived ?? 0,
              k.archived_at ?? null,
              k.origin ?? "auto",
              k.locked ?? 0,
              k.invalidated_at ?? null,
              k.invalidated_reason ?? null,
            ],
          );
        }
        // 恢复后的正文重建 FTS（与 dao.syncFts 同构：bigram(title content tags)）
        this.db.run("DELETE FROM memories_fts WHERE memory_id = ?", [k.id]);
        this.db.run("INSERT INTO memories_fts (body, memory_id) VALUES (?, ?)", [
          bigram(`${k.title} ${k.content} ${k.tags ?? ""}`),
          k.id,
        ]);
      }

      // ③ 来源关联：整表替换；快照之外幸存的 locked 行，其关联先取出、替换后重插保留
      const lockedSources =
        lockedIds.length > 0
          ? (this.db
              .query(
                `SELECT memory_id, source_type, source_id FROM memory_sources WHERE memory_id IN (${lockedIds.map(() => "?").join(",")})`,
              )
              .all(...lockedIds) as RevisionSnapshot["sources"])
          : [];
      this.db.run("DELETE FROM memory_sources");
      for (const s of snap.sources) {
        this.db.run(
          "INSERT OR IGNORE INTO memory_sources (memory_id, source_type, source_id) VALUES (?, ?, ?)",
          [s.memory_id, s.source_type, s.source_id],
        );
      }
      for (const s of lockedSources) {
        this.db.run(
          "INSERT OR IGNORE INTO memory_sources (memory_id, source_type, source_id) VALUES (?, ?, ?)",
          [s.memory_id, s.source_type, s.source_id],
        );
      }
    });
    tx();
  }

  // ---- 知识行整理写入（任务 4 合并落库用）----

  /** 整理守卫 / 合并用的知识行只读视图；非 knowledge 行返回 null */
  getKnowledge(id: string): {
    id: string;
    title: string;
    content: string;
    tags: string;
    locked: number;
    invalidatedAt: number | null;
    scope: string;
    projectId: string | null;
  } | null {
    const r = this.db
      .query(
        "SELECT id, title, content, tags, IFNULL(locked, 0) AS locked, invalidated_at, scope, project_id FROM memories WHERE id = ? AND kind = 'knowledge'",
      )
      .get(id) as
      | {
          id: string;
          title: string;
          content: string;
          tags: string;
          locked: number;
          invalidated_at: number | null;
          scope: string;
          project_id: string | null;
        }
      | null;
    return r
      ? {
          id: r.id,
          title: r.title,
          content: r.content,
          tags: r.tags,
          locked: r.locked,
          invalidatedAt: r.invalidated_at,
          scope: r.scope,
          projectId: r.project_id,
        }
      : null;
  }

  /** 活跃知识数：未归档且未失效（异常阈值 30% 的分母） */
  countActiveKnowledge(): number {
    const r = this.db
      .query(
        "SELECT COUNT(*) AS n FROM memories WHERE kind = 'knowledge' AND IFNULL(archived, 0) = 0 AND invalidated_at IS NULL",
      )
      .get() as { n: number };
    return r.n;
  }

  /** 插入整理产出的新知识行（origin='auto'、locked=0、target='memory'）并同步 FTS；返回新 id */
  insertKnowledge(input: {
    scope: "project" | "global";
    projectId: string | null;
    title: string;
    content: string;
    tags: string[];
    now: number;
  }): string {
    const id = randomUUID();
    const tags = JSON.stringify(input.tags);
    this.db.run(
      `INSERT INTO memories (id, kind, target, scope, project_id, content, title, tags, source,
                             created_at, updated_at, origin, locked)
       VALUES (?, 'knowledge', 'memory', ?, ?, ?, ?, ?, 'agent', ?, ?, 'auto', 0)`,
      [id, input.scope, input.projectId, input.content, input.title, tags, input.now, input.now],
    );
    this.db.run("INSERT INTO memories_fts (body, memory_id) VALUES (?, ?)", [
      bigram(`${input.title} ${input.content} ${tags}`),
      id,
    ]);
    return id;
  }

  /** 改写已有知识行的 title/content/tags（缺省字段保留原值）并同步 FTS */
  rewriteKnowledge(id: string, patch: { title?: string; content?: string; tags?: string[] }, now: number): void {
    const cur = this.getKnowledge(id);
    if (!cur) throw new Error(`知识条目不存在：${id}`);
    const title = patch.title ?? cur.title;
    const content = patch.content ?? cur.content;
    const tags = patch.tags ? JSON.stringify(patch.tags) : cur.tags;
    this.db.run("UPDATE memories SET title = ?, content = ?, tags = ?, updated_at = ? WHERE id = ?", [
      title,
      content,
      tags,
      now,
      id,
    ]);
    this.db.run("DELETE FROM memories_fts WHERE memory_id = ?", [id]);
    this.db.run("INSERT INTO memories_fts (body, memory_id) VALUES (?, ?)", [
      bigram(`${title} ${content} ${tags}`),
      id,
    ]);
  }

  /** 软失效：置 invalidated_at / invalidated_reason / updated_at（正文不动，FTS 不变） */
  invalidateKnowledge(id: string, reason: string, now: number): void {
    this.db.run(
      "UPDATE memories SET invalidated_at = ?, invalidated_reason = ?, updated_at = ? WHERE id = ?",
      [now, reason, now, id],
    );
  }

  /** 在单个事务内执行调用方函数（嵌套调用由 SQLite savepoint 保证原子性） */
  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  // ---- 来源关联（memory_sources）----

  getSources(memoryId: string): Array<{ type: string; id: string }> {
    // 按 rowid（写入顺序）返回：与 setSources 传入顺序、快照顺序保持一致
    const rows = this.db
      .query("SELECT source_type, source_id FROM memory_sources WHERE memory_id = ? ORDER BY rowid")
      .all(memoryId) as Array<{ source_type: string; source_id: string }>;
    return rows.map((r) => ({ type: r.source_type, id: r.source_id }));
  }

  /** 整组替换该记忆的来源关联（旧关联全部清掉） */
  setSources(memoryId: string, sources: Array<{ type: string; id: string }>): void {
    const tx = this.db.transaction(() => {
      this.db.run("DELETE FROM memory_sources WHERE memory_id = ?", [memoryId]);
      for (const s of sources) {
        this.db.run(
          "INSERT OR IGNORE INTO memory_sources (memory_id, source_type, source_id) VALUES (?, ?, ?)",
          [memoryId, s.type, s.id],
        );
      }
    });
    tx();
  }

  // ---- 生命周期治理（任务 5：retention.ts 编排用，规格 §4.3.1 来源删除口径、§4.4.5 生命周期规则）----

  /**
   * 来源删除传播候选：kind='knowledge'、origin='auto'、未锁定、未失效，
   * 且至少有一条来源关联、且全部来源 id 都落在 deletedSourceIds 内。
   * EXISTS 守卫排除无来源的知识（如 legacy 迁移行）——「全部来源都被删」的前提是有来源；
   * 带 user / legacy_execution 来源的行因 source_id 不在会话 id 列表内，天然不入选。
   */
  listKnowledgeWithAllSourcesIn(deletedSourceIds: string[]): string[] {
    if (deletedSourceIds.length === 0) return [];
    const ph = deletedSourceIds.map(() => "?").join(",");
    const rows = this.db
      .query(
        `SELECT m.id FROM memories m
         WHERE m.kind = 'knowledge' AND m.origin = 'auto' AND IFNULL(m.locked, 0) = 0
           AND m.invalidated_at IS NULL
           AND EXISTS (SELECT 1 FROM memory_sources s WHERE s.memory_id = m.id)
           AND NOT EXISTS (
             SELECT 1 FROM memory_sources s WHERE s.memory_id = m.id
               AND s.source_id NOT IN (${ph})
           )`,
      )
      .all(...deletedSourceIds) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /** 因 source_deleted 失效、且至少有一条来源 id 落在 restoredSourceIds 内的知识 id */
  listSourceDeletedKnowledgeHitBy(restoredSourceIds: string[]): string[] {
    if (restoredSourceIds.length === 0) return [];
    const ph = restoredSourceIds.map(() => "?").join(",");
    const rows = this.db
      .query(
        `SELECT DISTINCT m.id FROM memories m
         JOIN memory_sources s ON s.memory_id = m.id
         WHERE m.kind = 'knowledge' AND m.invalidated_at IS NOT NULL
           AND m.invalidated_reason = 'source_deleted'
           AND s.source_id IN (${ph})`,
      )
      .all(...restoredSourceIds) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /** 撤销失效：清 invalidated_at / invalidated_reason（来源会话从回收站恢复时；正文与 FTS 不动） */
  uninvalidateKnowledge(id: string): void {
    this.db.run("UPDATE memories SET invalidated_at = NULL, invalidated_reason = NULL WHERE id = ?", [id]);
  }

  /**
   * 剪除陈旧会话摘要：status='extracted'、updated_at 早于 cutoff 且近 30 天无使用 → status='pruned'。
   * 只动摘要行，原始会话 jsonl 不删（规格：记忆系统不主动删原始会话）；返回剪除条数。
   */
  pruneStaleSessions(cutoff: number, now: number): number {
    const res = this.db.run(
      `UPDATE memory_sessions SET status = 'pruned', updated_at = ?
       WHERE status = 'extracted' AND updated_at < ?
         AND (last_used_at IS NULL OR last_used_at < ?)`,
      [now, cutoff, cutoff],
    );
    return res.changes;
  }

  /**
   * 归档陈旧自动知识：origin='auto'、未锁定、未归档、未失效，
   * 且 MAX(last_used_at, updated_at, created_at) 全部早于 cutoff → archived=1（可恢复的软动作）；返回条数。
   */
  archiveStaleKnowledge(cutoff: number, now: number): number {
    const res = this.db.run(
      `UPDATE memories SET archived = 1, archived_at = ?
       WHERE kind = 'knowledge' AND origin = 'auto' AND IFNULL(locked, 0) = 0
         AND IFNULL(archived, 0) = 0 AND invalidated_at IS NULL
         AND MAX(IFNULL(last_used_at, 0), updated_at, created_at) < ?`,
      [now, cutoff],
    );
    return res.changes;
  }
}
