// 统一混合检索（整理后记忆的读取面）。
//
// 两个通道，结果拼接返回（知识在前、会话在后，各自按 limit 取）：
// - 知识通道：复用 searchHybrid（BM25 + 向量 + RRF；语义不可用自动降级词法，
//   降级逻辑在 hybrid-search.ts 内），过滤默认 archived=0 且 invalidated_at IS NULL；
// - 会话通道：memory_sessions 的 session_summary / keywords / raw_memory 走 LIKE
//   子串匹配（该表无 FTS 索引；LIKE 与 dao 的子串回退同款转义），status='extracted'。
//
// 范围口径与工具层 resolveDefaultReadScope 一致：
// - scope='global'：只全局（会话即 project_id IS NULL）；
// - scope='project'：限定 projectId（调用方必须先解析好，缺 projectId 不加过滤等同跨项目，
//   与 DAO ListOpts.projectId 的既有契约一致）；
// - 都不传 + projectScope：全局 + 该项目（agent 会话默认）；
// - 都不传且无 projectScope：跨域（UI「全部」检索，全局 + 所有项目）。
//
// 语义可用性：semanticEnabled=false 显式关；此外「全库零向量」（后台回填尚未跑 / 从未
// 产出过向量）也视为语义不可用——此时 quantizedScan 必然扫 0 条，searchHybrid 会按
// 「语义说了算」返回空，把词法命中一并吞掉。统一检索是 UI / 工具共用的读取面，在回填
// 未完成的库上必须仍能词法命中，故零向量降级词法。库内有向量时行为与 searchHybrid
// 逐字一致（含「语义正常但召回 0 → 返回空」，由 memory-hybrid-search.test.ts 钉住）。
//
// 使用信号（规格 §4.4.4.2 检索命中记弱使用）：知识行由 dao.search 的 touchHits 记账
// （词法命中即 +1，既有行为）；会话行在此按「最终返回的命中」记 usage_count+1 /
// last_used_at。计数口径有测试钉住（memory-curation-search.test.ts）。
import type { Database, SQLQueryBindings } from "bun:sqlite";
import {
  MemoryDao,
  deriveTitle,
  makeSnippet,
  type ListOpts,
  type MemoryKind,
  type SearchHit,
} from "../dao";
import { searchHybrid } from "../hybrid-search";
import { recordMemoryUsage } from "./retention";

/** 命中来源类型：knowledge=知识/画像条目，session=原料层会话摘要 */
export type CuratedSourceType = "knowledge" | "session";

export interface CuratedSearchHit {
  id: string;
  sourceType: CuratedSourceType;
  /**
   * 来源行的记忆层级：knowledge 行为 'knowledge' | 'profile'（执行行只在显式
   * kinds=['execution'] 时出现）；session 行缺省——消费方按旧契约把 session
   * 兼容映射为 kind='execution'（以 sourceType 区分真身）。
   */
  kind?: MemoryKind;
  title: string;
  snippet: string;
  /** 命中行全文：知识行为正文；会话行为摘要（空则 raw memory）。由消费方决定是否下发 */
  content?: string;
  projectId?: string;
  /** knowledge 行自身 scope；session 行按 project_id 推导 */
  scope: "global" | "project";
  updatedAt: number;
  /**
   * 知识行 = searchHybrid 融合分（首位归一到 (0,1]）；会话行 = 通道内名次分
   * 1/(i+1)。两通道分数不互相可比（拼接返回、不跨通道排序），仅供通道内参考。
   */
  score: number;
  /** 会话行恒 false（无归档概念） */
  archived: boolean;
}

export interface CuratedSearchInput {
  db: Database;
  query: string;
  scope?: "global" | "project";
  projectId?: string | null;
  projectScope?: string | null;
  limit: number;
  offset?: number;
  /** false 时知识通道只走词法（dao.search）；缺省开（零向量仍降级，见文件头） */
  semanticEnabled?: boolean;
  /** 知识通道 kind 白名单；不传 = 不限 kind（UI 跨层检索） */
  kinds?: MemoryKind[];
  includeArchived?: boolean;
  /** 只看归档；此时会话通道关闭（会话无归档概念） */
  archivedOnly?: boolean;
  /** true = 已失效知识仍返回（UI 展示兼容）；缺省 false = 排除（整理后读取口径） */
  includeInvalidated?: boolean;
  /** 会话摘要通道开关；缺省 true（显式 kinds 检索单一层级时由调用方关掉） */
  includeSessions?: boolean;
  /** 时间下界（含端点，毫秒）；缺省不设边界 */
  since?: number;
  /** 时间上界（含端点，毫秒）；缺省不设边界 */
  until?: number;
  /** since/until 依据的时间列（默认 updated_at） */
  timeField?: "updated" | "created";
}

export interface CuratedSearchOutput {
  hits: CuratedSearchHit[];
  /** 两通道同过滤条件的真实命中总数（知识侧含语义独有命中的下限收敛，见下） */
  totalMatched: number;
  /** 两通道拉取数 ≥ offset+limit 即视为可能还有下一页（保守口径，与 store 既有语义一致） */
  hasMore: boolean;
}

/** 库内是否存在向量数据：零向量 = 语义通道必然 0 召回 → 视为语义不可用 */
function hasVectorData(db: Database): boolean {
  return (
    db.query("SELECT 1 FROM memories WHERE embedding IS NOT NULL LIMIT 1").get() !== null
  );
}

interface RawSessionRow {
  session_id: string;
  project_id: string | null;
  status: string;
  raw_memory: string;
  session_summary: string;
  updated_at: number;
}

/**
 * 会话通道 WHERE 子句构造（searchSessions 与 countSessions 共用，保证「命中哪几条」
 * 与「共命中几条」同口径）。
 */
function sessionClause(
  input: CuratedSearchInput,
  query: string,
): { where: string; params: SQLQueryBindings[] } {
  const clauses: string[] = ["status IN ('extracted')"];
  const params: SQLQueryBindings[] = [];
  // 项目范围与知识通道同口径；全局会话 = project_id IS NULL
  if (input.scope === "global") {
    clauses.push("project_id IS NULL");
  } else if (input.scope === "project") {
    clauses.push("project_id = ?");
    params.push(input.projectId ?? "");
  } else if (input.projectScope) {
    clauses.push("(project_id IS NULL OR project_id = ?)");
    params.push(input.projectScope);
  }
  // 否则：跨域（UI「全部」检索），不加项目条件
  const timeCol = input.timeField === "created" ? "created_at" : "updated_at";
  if (typeof input.since === "number") {
    clauses.push(`${timeCol} >= ?`);
    params.push(input.since);
  }
  if (typeof input.until === "number") {
    clauses.push(`${timeCol} <= ?`);
    params.push(input.until);
  }
  // LIKE 元字符转义与 dao.substringClause 同款（% / _ / \）
  const like = `%${query.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  clauses.push(
    "(session_summary LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\' OR raw_memory LIKE ? ESCAPE '\\')",
  );
  params.push(like, like, like);
  return { where: clauses.join(" AND "), params };
}

/**
 * 会话通道：LIKE 子串匹配 session_summary / keywords / raw_memory（该表无 FTS 索引），
 * 按 updated_at DESC 取名次分——会话摘要是「最近在做什么」的原料，新近者优先。
 */
function searchSessions(
  db: Database,
  input: CuratedSearchInput,
  query: string,
  limit: number,
): CuratedSearchHit[] {
  const { where, params } = sessionClause(input, query);
  const rows = db
    .query(
      `SELECT session_id, project_id, status, raw_memory, session_summary, updated_at
         FROM memory_sessions
        WHERE ${where}
        ORDER BY updated_at DESC
        LIMIT ?`,
    )
    .all(...params, limit) as RawSessionRow[];

  return rows.map((r, i) => {
    const summary = r.session_summary.trim();
    const text = summary || r.raw_memory;
    return {
      id: r.session_id,
      sourceType: "session" as const,
      title: deriveTitle(text) || r.session_id,
      snippet: makeSnippet(text, query),
      content: text,
      projectId: r.project_id ?? undefined,
      scope: r.project_id ? ("project" as const) : ("global" as const),
      updatedAt: r.updated_at,
      score: Number((1 / (i + 1)).toFixed(4)),
      archived: false,
    };
  });
}

/** 会话通道真实命中总数（与 searchSessions 同过滤条件，不受 limit 截断） */
function countSessions(
  db: Database,
  input: CuratedSearchInput,
  query: string,
): number {
  const { where, params } = sessionClause(input, query);
  const row = db
    .query(`SELECT COUNT(*) AS n FROM memory_sessions WHERE ${where}`)
    .get(...params) as { n: number };
  return row.n;
}

/** 知识通道命中 → CuratedSearchHit（SearchHit 的统一形态投影；HybridSearchHit 是其扩展） */
function toCuratedHit(h: SearchHit): CuratedSearchHit {
  return {
    id: h.id,
    sourceType: "knowledge",
    kind: h.kind,
    title: h.title,
    snippet: h.snippet,
    content: h.content,
    projectId: h.projectId ?? undefined,
    scope: h.scope,
    updatedAt: h.updatedAt,
    score: h.score,
    archived: h.archived === 1,
  };
}

/**
 * 统一混合检索入口（memory_search 工具 / MemoryStore.search / 路由共用）。
 *
 * 返回顺序：知识通道命中在前、会话通道在后（拼接而非跨通道融合——知识分数已按
 * searchHybrid 口径归一，会话分数是通道内名次分，量纲不可比；「追加」是简报口径）。
 */
export async function searchCuratedMemory(
  input: CuratedSearchInput,
): Promise<CuratedSearchOutput> {
  const empty: CuratedSearchOutput = { hits: [], totalMatched: 0, hasMore: false };
  const query = input.query.trim();
  // 空查询与知识通道同口径视为无命中；会话 LIKE 无此语义（% % 匹配一切），必须先拦
  if (!query) return empty;

  const dao = new MemoryDao(input.db);
  const offset = Math.max(0, Math.floor(input.offset ?? 0));
  const limit = Number.isFinite(input.limit) && Math.floor(input.limit) > 0 ? Math.floor(input.limit) : 10;
  // 翻页：一次拉 offset+limit 条再切片（知识通道沿用 store 既有口径——dao.search
  // 的打分全集物化保证各页是同一全局序的连续切片）
  const want = offset + limit;

  const knowledgeFilter: ListOpts = {
    scope: input.scope,
    // scope=global 时只看全局（project_id IS NULL）：UI 会同时带上当前打开项目 id，
    // 若继续拼 project_id 条件会把全局知识全过滤掉（与 sessionClause 同口径忽略）。
    projectId: input.scope === "global" ? null : (input.projectId ?? null),
    projectScope: input.projectScope ?? null,
    kinds: input.kinds,
    includeArchived: input.includeArchived === true,
    archivedOnly: input.archivedOnly === true,
    excludeInvalidated: input.includeInvalidated !== true,
    since: input.since,
    until: input.until,
    timeField: input.timeField,
  };

  const semanticUsable = input.semanticEnabled !== false && hasVectorData(input.db);
  const knowledgeAll: SearchHit[] = semanticUsable
    ? await searchHybrid(dao, query, { ...knowledgeFilter, limit: want })
    : dao.search(query, { ...knowledgeFilter, limit: want });
  // 真实命中总数：语义独有命中不在词法 countMatches 口径内，取「不小于返回条数」
  // 的下限收敛（与工具层原实现一致）；零命中时归 0，不出现「results 空而 total>0」
  const knowledgeTotal =
    knowledgeAll.length > 0
      ? Math.max(dao.countMatches(query, knowledgeFilter), knowledgeAll.length)
      : 0;

  const sessionsEnabled = input.includeSessions !== false && !input.archivedOnly;
  // 会话命中总数与知识侧无关，始终按口径统计（保证翻页时 totalMatched 一致）；
  // 命中行只在页面还有空位时才拉取——知识侧已拉满时不做无谓查询、也不误记使用信号
  const sessionTotal = sessionsEnabled ? countSessions(input.db, input, query) : 0;
  const sessionAll =
    sessionsEnabled && knowledgeAll.length < want
      ? searchSessions(input.db, input, query, want)
      : [];

  const merged: CuratedSearchHit[] = [
    ...knowledgeAll.map(toCuratedHit),
    ...sessionAll,
  ];
  const hits = merged.slice(offset, offset + limit);

  // 使用信号：会话行按「最终返回的命中」记弱使用；知识行已由 dao.search 的
  // touchHits 记账，不再重复记（避免词法命中双计）
  if (hits.length > 0) {
    const now = Date.now();
    for (const h of hits) {
      if (h.sourceType === "session") recordMemoryUsage(input.db, h.id, "session", now);
    }
  }

  return {
    hits,
    totalMatched: knowledgeTotal + sessionTotal,
    hasMore: merged.length >= want,
  };
}
