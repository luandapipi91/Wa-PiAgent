// packages/kernel/src/memory/tools.ts
// 记忆工具集（五个）。取代原 amaster-memory.ts 的 createAgentMemoryTools。
//
// 约定：
// - 未传 kind 时按 target+scope 路由（user+global → profile，其余 knowledge）
// - 未传 scope 时按 target 路由（user → global，memory → project）
// - 显式要求 project 范围时必须先过 requireProjectId 校验（缺 projectId 即拒绝，
//   不得降级为「不加项目过滤」而跨项目读改删）
// - 读侧（search / read）未传 scope 时按会话项目上下文收窄范围：全局 + 当前项目，
//   不跨项目（详见 resolveDefaultReadScope）
// - 写入前做注入防护校验；返回错误对象而不抛异常（与旧行为一致）
import { Type } from "typebox";
import {
  MEM_ADD_DESC,
  MEM_ADD_SNIPPET,
  MEM_REPLACE_DESC,
  MEM_REPLACE_SNIPPET,
  MEM_REMOVE_DESC,
  MEM_REMOVE_SNIPPET,
  MEM_READ_DESC,
  MEM_READ_SNIPPET,
  MEM_SEARCH_DESC,
  MEM_SEARCH_SNIPPET,
  MemoryTargetSchema,
  MemoryScopeSchema,
  MemoryKindSchema,
  MemorySearchParamsSchema,
} from "@wa-pi/shared";
import type {
  MemoryDao,
  MemoryKind,
  MemoryRow,
  MemoryScope,
  MemoryTarget,
} from "./dao";
import { firstThreatMessage } from "./threat-patterns";
import { searchCuratedMemory } from "./curation/search";
import { recordMemoryUsage } from "./curation/usage";
import { deriveTitle } from "./dao";
import { scheduleIndexPendingMemories } from "./vector-index";

export interface ToolDefinition {
  name: string;
  label?: string;
  description: string;
  parameters: unknown;
  promptSnippet?: string;
  promptGuidelines?: string[];
  execute: (
    toolCallId: string,
    params: any,
    signal?: AbortSignal,
  ) => Promise<unknown>;
}

export interface MemoryToolContext {
  dao: MemoryDao;
  /** 项目标识（cwd basename）；无项目上下文时为 null */
  projectId: string | null;
  /** 语义通道开关（来自 hermes-memory-config.json）；false 时只走词法 */
  semanticEnabled?: boolean;
}

export function resolveScope(
  target: MemoryTarget,
  scope: unknown,
): MemoryScope {
  if (scope === "global" || scope === "project") return scope;
  return target === "user" ? "global" : "project";
}

export function resolveKind(
  target: MemoryTarget,
  scope: MemoryScope,
  explicit: unknown,
): MemoryKind {
  if (explicit === "execution") return "execution";
  if (explicit === "knowledge") return "knowledge";
  return target === "user" && scope === "global" ? "profile" : "knowledge";
}

/**
 * (scope, kind) 组合规则校验：全局记忆只允许画像（profile），知识 / 执行记录
 * 只能落在项目范围。返回错误文案；组合合法时返回 null。
 *
 * 规则理由：全局层是跳项目共享的用户画像与偏好；知识与执行流水带项目上下文
 * （项目约定、交付记录），落到全局会污染所有项目。
 * 只拦新写入——历史遗留的 global + 非 profile 条目不在校验范围内。
 */
export function checkScopeKind(
  scope: MemoryScope,
  kind: MemoryKind,
): string | null {
  if (scope === "global" && kind !== "profile") {
    return '全局记忆只允许画像（profile），知识 / 执行记录请写入项目范围（scope="project"）';
  }
  return null;
}

export type ProjectIdCheck =
  | { ok: true; projectId: string | null }
  | { ok: false; error: string };

/**
 * 项目上下文校验（add / read / search / replace / remove 共用的唯一入口）。
 *
 * 规则：显式要求 project 范围时必须有项目上下文，否则**拒绝执行**。
 * 绝不能把缺失的 projectId 降级成「不加项目过滤」—— buildFilter 对 null 的
 * 语义是「不加条件」，降级即等于跨所有项目读改删。
 * - scope === "project"：必须有非空 ctx.projectId，否则 ok:false
 * - scope === "global" / 未传 scope：合法，projectId 为 null
 *   （未传 scope 的读侧范围收窄见 resolveDefaultReadScope，不再跨项目）
 *
 * 返回值用判别式联合而非简报建议的 `string | null`：null 无法区分「合法但无项目」
 * 与「非法」，调用方只要漏写一次额外判断就会静默重现 fail-open。
 */
export function requireProjectId(
  ctx: MemoryToolContext,
  scope: MemoryScope | undefined,
): ProjectIdCheck {
  if (scope !== "project") return { ok: true, projectId: null };
  if (!ctx.projectId) {
    return { ok: false, error: "项目记忆需要项目上下文（projectId）" };
  }
  return { ok: true, projectId: ctx.projectId };
}

/** 读侧（search / read）未传 scope 时的实际检索范围 */
export interface ReadScopeResolution {
  /** 传入 DAO 的 scope 过滤（undefined = 不走 scope 相等条件） */
  scope: MemoryScope | undefined;
  /** 传入 DAO 的默认范围收窄（全局 + 该项目；null = 不限制） */
  projectScope: string | null;
}

/**
 * 未指定 scope 时的默认检索范围——**项目会话下强制不跨项目**。
 *
 * 历史语义是「未传 scope = 跨域（全局 + 所有项目）」，导致在项目 A 里检索能命中
 * 项目 B 的记忆。现改为：
 * - 有项目上下文：全局条目 + 当前项目条目（projectScope = ctx.projectId）
 * - 无项目上下文：只全局条目（scope = "global"）——无项目可限定，则一条项目条目都不返回
 * 显式传 scope 时原样透传（global / project 各自的既有语义不变）。
 */
export function resolveDefaultReadScope(
  scope: MemoryScope | undefined,
  ctx: MemoryToolContext,
): ReadScopeResolution {
  if (scope) return { scope, projectScope: null };
  if (ctx.projectId) return { scope: undefined, projectScope: ctx.projectId };
  return { scope: "global", projectScope: null };
}

/**
 * 条目归属校验（id 变更路径的唯一入口）。
 *
 * 按 id 定位时，声明什么 scope 由**行自身**决定，不能信调用方：即使检索侧已收窄
 * （不传 scope 的 search/read 只返回全局 + 当前项目），id 仍可能来自历史数据 / UI /
 * 调用方自述，若这里不校验归属，就能借别项目条目的 id 改掉/删掉**别的项目**的记忆。
 * - 行 scope === "project"：先过 requireProjectId（缺上下文即拒绝），
 *   再要求 row.projectId 与 ctx.projectId **严格相等**（大小写不同即不同项目，
 *   与 DAO 的 `project_id = ?` 精确匹配口径一致；row.projectId 为 NULL 的迁移
 *   遗留条目同样不匹配 → 拒绝）
 * - 行 scope === "global"：全局记忆本就跨项目共享，任何会话都可读改，不额外校验
 */
export function requireEntryOwnership(
  ctx: MemoryToolContext,
  row: MemoryRow,
): ProjectIdCheck {
  if (row.scope !== "project") return { ok: true, projectId: null };
  const check = requireProjectId(ctx, row.scope);
  if (!check.ok) return check;
  if (row.projectId !== check.projectId) {
    return {
      ok: false,
      error: `该条目属于另一个项目（projectId ${row.projectId ?? "无"}），不能在项目 ${check.projectId} 下修改`,
    };
  }
  return check;
}

const jsonResult = (v: unknown) => ({
  content: [
    {
      type: "text" as const,
      text: typeof v === "string" ? v : JSON.stringify(v, null, 2),
    },
  ],
  details: undefined,
});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * 解析 memory_search 的 since/until 边界，返回毫秒时间戳；识别不了的值返回 undefined
 * （= 不设该边界，而不是报错——与其余参数「非法即当没传」的惯例一致）。
 * - 数字：按毫秒时间戳
 * - "YYYY-MM-DD"：按本地时区；endOfDay 时补到 23:59:59.999，让 until 含当天
 * - 其它字符串：走 Date.parse（带时间的 ISO 串等）
 */
export function parseTimeBound(
  raw: unknown,
  endOfDay = false,
): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  // 纯数字串（≥10 位）按毫秒时间戳，避免被 Date.parse 当成年份
  if (/^\d{10,}$/.test(s)) return Number(s);
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (dateOnly) {
    const y = +dateOnly[1];
    const mo = +dateOnly[2];
    const d = +dateOnly[3];
    const dt = endOfDay
      ? new Date(y, mo - 1, d, 23, 59, 59, 999)
      : new Date(y, mo - 1, d);
    // Date 会把 2026-13-45 这类非法日期静默滚动成别的日子，必须回读校验
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d)
      return undefined;
    return dt.getTime();
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * 回灌模型前的注入净化。
 *
 * 快照路径（snapshot.ts）已对注入系统提示词的条目做过防护；检索/读取结果是同一批数据的
 * 另一条回灌通道，若不过滤就等于把刚移植的防护整个旁路掉——数据库被外部/存量污染时，
 * 同一条目在快照里是占位符，而 search/read 返回的仍是原载荷。
 */
function sanitize(text: string): string {
  return firstThreatMessage(text, "strict") ? "[BLOCKED]" : text;
}

/** 单条详情返回结构（id 读取）：全文 content，字段与 search 返回的元信息对齐 */
function toEntryJson(r: MemoryRow) {
  return {
    id: r.id,
    title: sanitize(r.title),
    content: sanitize(r.content),
    kind: r.kind,
    scope: r.scope,
    projectId: r.projectId,
    createdAt: new Date(r.createdAt).toISOString(),
    updatedAt: new Date(r.updatedAt).toISOString(),
    archived: r.archived === 1,
  };
}

/** 解析变更目标：id 优先；无 id 时按 target/scope + oldText 子串匹配 */
function resolveTargets(
  ctx: MemoryToolContext,
  params: Record<string, unknown>,
): { ok: true; rows: MemoryRow[] } | { ok: false; result: unknown } {
  const id = str(params.id);
  const target: MemoryTarget =
    str(params.target) === "user" ? "user" : "memory";
  const scope = resolveScope(target, params.scope);

  // scope 层面的两道校验：
  // 1) 无 id —— 只能按 scope + oldText 过滤匹配，匹配范围由 scope 决定
  // 2) 有 id 但调用方显式声明了 scope="project" —— 声明必须自洽
  const guardScope: MemoryScope | undefined =
    id && params.scope !== "project" ? undefined : scope;
  const check = requireProjectId(ctx, guardScope);
  if (!check.ok)
    return {
      ok: false,
      result: jsonResult({ success: false, error: check.error }),
    };

  if (id) {
    const row = ctx.dao.getById(id);
    if (!row)
      return {
        ok: false,
        result: jsonResult({
          success: false,
          error: `No entry matched id '${id}'.`,
        }),
      };
    // 归属校验：scope 未声明时上面那道校验放行，由这一道按行自身的归属把关
    const ownership = requireEntryOwnership(ctx, row);
    if (!ownership.ok) {
      return {
        ok: false,
        result: jsonResult({ success: false, error: ownership.error }),
      };
    }
    return { ok: true, rows: [row] };
  }

  const oldText = str(params.oldText).trim();
  if (!oldText) {
    return {
      ok: false,
      result: jsonResult({
        success: false,
        error: "Provide either id or oldText.",
      }),
    };
  }
  const rows = ctx.dao.findBySubstring(oldText, {
    scope,
    projectId: check.projectId,
  });
  if (rows.length === 0) {
    return {
      ok: false,
      result: jsonResult({
        success: false,
        error: `No entry matched '${oldText}'.`,
      }),
    };
  }
  if (rows.length > 1) {
    return {
      ok: false,
      result: jsonResult({
        success: false,
        error: `Multiple entries matched '${oldText}'. Be more specific or pass id.`,
        matches: rows.map((r) => ({ id: r.id, title: sanitize(r.title) })),
      }),
    };
  }
  return { ok: true, rows };
}

export function createMemoryTools(ctx: MemoryToolContext): ToolDefinition[] {
  /**
   * 写入成功后的增量语义回填触发（fire-and-forget）。
   *
   * 不加这一层的话：`insert()` 不写向量、`updateContent()` 把向量置 NULL，而回填原先只在
   * kernel 启动时跑一次 —— kernel 是长驻 sidecar，于是会话里刚记下的 / 刚改写的记忆在同一
   * 进程内被 `memory_search` 的语义通道漏掉（只剩词面命中），正是规格 §1 要解决的核心场景。
   * 语义开关关闭时不做无谓工作；失败由调度层自己记日志，绝不影响写入结果。
   */
  const scheduleBackfill = () => {
    if (ctx.semanticEnabled === false) return;
    scheduleIndexPendingMemories(ctx.dao);
  };

  return [
    {
      name: "memory_add",
      label: "Memory",
      description: MEM_ADD_DESC,
      promptSnippet: MEM_ADD_SNIPPET,
      parameters: Type.Object({
        target: MemoryTargetSchema,
        scope: Type.Optional(MemoryScopeSchema),
        content: Type.String({ description: "The entry content to append." }),
        kind: Type.Optional(MemoryKindSchema),
        title: Type.Optional(
          Type.String({
            description:
              "Optional short title; derived from content when omitted.",
          }),
        ),
        tags: Type.Optional(
          Type.Array(Type.String(), {
            description: "Optional keywords for retrieval.",
          }),
        ),
      }),
      async execute(_id: string, params: Record<string, unknown>) {
        const target: MemoryTarget =
          str(params.target) === "user" ? "user" : "memory";
        const scope = resolveScope(target, params.scope);
        const kind = resolveKind(target, scope, params.kind);
        // 规则：全局只允许画像（知识 / 执行只能落项目）——先于内容校验拦截
        const ruleError = checkScopeKind(scope, kind);
        if (ruleError) return jsonResult({ success: false, error: ruleError });
        const content = str(params.content);
        if (!content.trim())
          return jsonResult({
            success: false,
            error: "Content cannot be empty.",
          });

        // title 与 content 同样会回灌模型上下文（search 结果 / read 条目 / 快照），
        // 必须同规则校验，否则写入侧只扫 content 就能用 title 夹带载荷绕过防护。
        const title = str(params.title);
        const threat =
          firstThreatMessage(content, "strict") ??
          (title ? firstThreatMessage(title, "strict") : null);
        if (threat) return jsonResult({ success: false, error: threat });

        const check = requireProjectId(ctx, scope);
        if (!check.ok)
          return jsonResult({ success: false, error: check.error });
        const projectId = check.projectId;

        const tags = Array.isArray(params.tags)
          ? params.tags.filter((t) => typeof t === "string").join(",")
          : "";
        const row = ctx.dao.insert({
          kind,
          target,
          scope,
          projectId,
          content,
          source: "agent",
          title: title || undefined,
          tags,
          // agent 常规写入：origin='auto'、不锁定（摘要器只读条目、不改条目，无需锁定保护）
          origin: "auto",
          locked: false,
        });
        // 写入已落库（不阻塞）：向量补齐交给 debounce 后的后台回填
        scheduleBackfill();
        return jsonResult({
          success: true,
          id: row.id,
          kind: row.kind,
          scope: row.scope,
          totals: ctx.dao.counts({ scope, projectId }),
        });
      },
    },
    {
      name: "memory_search",
      label: "Memory",
      description: MEM_SEARCH_DESC,
      promptSnippet: MEM_SEARCH_SNIPPET,
      parameters: MemorySearchParamsSchema,
      async execute(_id: string, params: Record<string, unknown>) {
        const scope =
          params.scope === "global" || params.scope === "project"
            ? (params.scope as MemoryScope)
            : undefined;
        const check = requireProjectId(ctx, scope);
        if (!check.ok)
          return jsonResult({ success: false, error: check.error });

        // 未传 scope 时按会话项目上下文收窄：全局 + 当前项目（不再跨项目）
        const readScope = resolveDefaultReadScope(scope, ctx);
        const query = str(params.query);
        const kind =
          params.kind === "execution" || params.kind === "knowledge"
            ? params.kind
            : undefined;
        // 统一混合检索（知识/画像 + 会话摘要两通道）。整理后读取口径：默认检索
        // 整理后的知识与画像 + 已提取的会话摘要，不再默认返回旧执行流水；
        // kind=execution 显式检索历史流水仍兼容（知识通道白名单，无会话）。
        const res = await searchCuratedMemory({
          db: ctx.dao.db,
          query,
          scope: readScope.scope,
          projectId: check.projectId ?? null,
          projectScope: readScope.projectScope,
          limit: typeof params.limit === "number" ? params.limit : 10,
          // 未显式关闭（undefined）时走混合检索（默认启用）；语义不可用 / 全库
          // 零向量在统一服务内降级词法，绝不抛错。
          semanticEnabled: ctx.semanticEnabled,
          kinds: kind ? [kind] : ["knowledge", "profile"],
          includeSessions: kind === undefined,
          includeArchived: params.includeArchived === true,
          since: parseTimeBound(params.since),
          until: parseTimeBound(params.until, true),
          timeField: params.timeField === "created" ? "created" : "updated",
        });
        return jsonResult({
          results: res.hits.map((h) => ({
            id: h.id,
            title: sanitize(h.title),
            snippet: sanitize(h.snippet),
            // 兼容字段：知识/画像行保留原 kind；会话摘要按旧契约映射为 execution，
            // 真身以 sourceType（knowledge / session）区分（shared 类型已扩展）。
            kind: h.kind ?? "execution",
            sourceType: h.sourceType,
            scope: h.scope,
            projectId: h.projectId,
            updatedAt: new Date(h.updatedAt).toISOString(),
            score: Number(h.score.toFixed(4)),
            archived: h.archived,
          })),
          // 真实命中总数（与 results 同过滤条件，但不受 limit / 检索候选截断；
          // 两通道合计口径在 searchCuratedMemory 内收敛，语义独有命中不低于返回条数）
          totalMatched: res.totalMatched,
        });
      },
    },
    {
      name: "memory_read",
      label: "Memory",
      description: MEM_READ_DESC,
      promptSnippet: MEM_READ_SNIPPET,
      parameters: Type.Object({
        id: Type.String({
          description: "Entry id from memory_search (required).",
        }),
      }),
      async execute(_id: string, params: Record<string, unknown>) {
        // id 必传且非空：schema 已必填，这里防宿主直调 / 空白串绕过
        const id = str(params.id).trim();
        if (!id)
          return jsonResult({ success: false, error: "id is required." });
        const row = ctx.dao.getById(id);
        if (row) {
          // 归属校验：项目条目不能被别的项目 / 无项目上下文读到（与 replace/remove 的 id 路径同款）
          const ownership = requireEntryOwnership(ctx, row);
          if (!ownership.ok)
            return jsonResult({ success: false, error: ownership.error });
          // 读取记强使用（检索命中是弱使用，读取是强使用；口径有测试钉住）
          recordMemoryUsage(ctx.dao.db, row.id, "knowledge");
          // 失效状态：整理器软失效的知识返回失效标记与原因（模型给 agent 的原文，
          // 与 title/content 同规则净化）
          const lifecycle = ctx.dao.db
            .query(
              "SELECT invalidated_at, invalidated_reason FROM memories WHERE id = ?",
            )
            .get(id) as {
            invalidated_at: number | null;
            invalidated_reason: string | null;
          } | null;
          const invalidated = (lifecycle?.invalidated_at ?? null) !== null;
          return jsonResult({
            success: true,
            ...toEntryJson(row),
            sourceType: "knowledge",
            invalidated,
            ...(invalidated
              ? {
                  invalidatedReason: sanitize(
                    lifecycle?.invalidated_reason ?? "",
                  ),
                }
              : {}),
            // 整理来源（memory_sources；legacy 迁移行可能为空数组）
            sources: (
              ctx.dao.db
                .query("SELECT source_type AS type, source_id AS id FROM memory_sources WHERE memory_id = ? ORDER BY rowid")
                .all(id) as Array<{ type: string; id: string }>
            ),
          });
        }
        // 会话摘要路径：memory_sessions.session_id（整理后记忆的另一半，
        // memory_search 的 sourceType=session 命中即由此读取全文）
        const sessionRow = ctx.dao.db
          .query(
            "SELECT session_id, project_id, status, raw_memory, session_summary, created_at, updated_at FROM memory_sessions WHERE session_id = ?",
          )
          .get(id) as {
          session_id: string;
          project_id: string | null;
          status: string;
          raw_memory: string;
          session_summary: string;
          created_at: number;
          updated_at: number;
        } | null;
        const session = sessionRow
          ? {
              sessionId: sessionRow.session_id,
              projectId: sessionRow.project_id,
              status: sessionRow.status,
              rawMemory: sessionRow.raw_memory ?? "",
              sessionSummary: sessionRow.session_summary ?? "",
              createdAt: sessionRow.created_at,
              updatedAt: sessionRow.updated_at,
            }
          : null;
        if (!session)
          return jsonResult({
            success: false,
            error: `No entry matched id '${id}'.`,
          });
        // 会话归属：带项目的会话不跨项目读（与知识条目 requireEntryOwnership 的
        // 项目条目口径一致：projectId 严格相等）
        if (session.projectId && session.projectId !== ctx.projectId) {
          return jsonResult({
            success: false,
            error: `该会话属于另一个项目（projectId ${session.projectId}），不能在项目 ${ctx.projectId ?? "无"} 下读取`,
          });
        }
        const summary = session.sessionSummary.trim();
        const text = summary || session.rawMemory;
        return jsonResult({
          success: true,
          id: session.sessionId,
          // 兼容字段：会话摘要在旧 kind 契约里对应 execution 层，真身以 sourceType 区分
          kind: "execution",
          sourceType: "session",
          scope: session.projectId ? "project" : "global",
          projectId: session.projectId ?? undefined,
          title: sanitize(deriveTitle(text) || session.sessionId),
          content: sanitize(text),
          sessionSummary: sanitize(summary),
          rawMemory: sanitize(session.rawMemory),
          status: session.status,
          createdAt: new Date(session.createdAt).toISOString(),
          updatedAt: new Date(session.updatedAt).toISOString(),
          archived: false,
          invalidated: false,
          // 会话自身即来源，无间接来源关联
          sources: [],
        });
      },
    },
    {
      name: "memory_replace",
      label: "Memory",
      description: MEM_REPLACE_DESC,
      promptSnippet: MEM_REPLACE_SNIPPET,
      parameters: Type.Object({
        id: Type.Optional(
          Type.String({
            description: "Entry id from memory_search (preferred).",
          }),
        ),
        target: Type.Optional(MemoryTargetSchema),
        scope: Type.Optional(MemoryScopeSchema),
        oldText: Type.Optional(
          Type.String({
            description:
              "Substring uniquely identifying the entry when id is unknown.",
          }),
        ),
        newContent: Type.String({
          description: "The replacement entry content.",
        }),
      }),
      async execute(_id: string, params: Record<string, unknown>) {
        const resolved = resolveTargets(ctx, params);
        if (!resolved.ok) return resolved.result;
        const newContent = str(params.newContent);
        if (!newContent.trim())
          return jsonResult({
            success: false,
            error: "Content cannot be empty.",
          });
        const threat = firstThreatMessage(newContent, "strict");
        if (threat) return jsonResult({ success: false, error: threat });
        const ok = ctx.dao.updateContent(resolved.rows[0].id, newContent);
        // 改写会把向量置 NULL（向量已失效）→ 必须重新回填，否则该条目永久退出语义候选
        if (ok) scheduleBackfill();
        return jsonResult({ success: ok, id: resolved.rows[0].id });
      },
    },
    {
      name: "memory_remove",
      label: "Memory",
      description: MEM_REMOVE_DESC,
      promptSnippet: MEM_REMOVE_SNIPPET,
      parameters: Type.Object({
        id: Type.Optional(
          Type.String({ description: "Entry id (preferred)." }),
        ),
        target: Type.Optional(MemoryTargetSchema),
        scope: Type.Optional(MemoryScopeSchema),
        oldText: Type.Optional(
          Type.String({
            description:
              "Substring uniquely identifying the entry when id is unknown.",
          }),
        ),
      }),
      async execute(_id: string, params: Record<string, unknown>) {
        const resolved = resolveTargets(ctx, params);
        if (!resolved.ok) return resolved.result;
        const ok = ctx.dao.remove(resolved.rows[0].id);
        return jsonResult({ success: ok, id: resolved.rows[0].id });
      },
    },
  ] as unknown as ToolDefinition[];
}
