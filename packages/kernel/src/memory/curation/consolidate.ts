// Phase 2：合并整理（规格 4.4.3）。
//
// 职责：组装合并上下文 → 调模型（只读 CONSOLIDATION_PROMPT）→ 严格 JSON 解析 →
// 确定性守卫（scope / 来源 / 锁定 / 长度 / 异常阈值）→ 单事务落库（快照先行，
// 事务内任何校验/写入抛错整体回滚）。failed 与 held（改动过大）均不落库。
//
// 画像更新只允许引用 interactive 来源的提取内容（控制器裁定）：ConsolidationContext
// 的 newExtractions 项携带可选 interactive 标记（由 T8 编排层填充），非 interactive
// 或未标记的会话不得作为画像重写来源，画像引用即拒绝。
import {
  CONSOLIDATION_INVALIDATE_RATIO,
  CONSOLIDATION_MAX_ADD,
  CONSOLIDATION_MAX_OUTPUT_TOKENS,
  KNOWLEDGE_CONTENT_MAX_CHARS,
  PROFILE_MAX_CHARS,
  PROJECT_SUMMARY_MAX_CHARS,
} from "./constants";
import { CONSOLIDATION_PROMPT } from "./prompts";
import type { CurationModelResult, CurationModelRunner } from "./model";
import type { CurationStore } from "./store";
import type { MemoryRow } from "../dao";

/** 合并上下文：当前项目登记、全局画像现状、本次新增提取与被删会话清单 */
export interface ConsolidationContext {
  store: CurationStore;
  model: CurationModelRunner;
  modelId: string;
  promptVersion: string;
  now?: number;
  /** 当前应整理的项目登记 id 及可引用来源集合 */
  projects: Array<{
    projectId: string;
    projectName: string;
    existingKnowledge: Array<Pick<MemoryRow, "id" | "title" | "content" | "tags" | "locked" | "origin">>;
    userNotes: string;
  }>;
  globalProfile: { content: string; userNotes: string };
  /** 上次合并后的新提取产物；interactive 由 T8 编排层填充（undefined = 非交互，不得作画像来源） */
  newExtractions: Array<{
    sessionId: string;
    sourceType: string;
    projectId: string;
    projectKey: string;
    rawMemory: string;
    sessionSummary: string;
    keywords: string;
    interactive?: boolean;
  }>;
  deletedSessionIds: string[];
}

/** 一次合并运行的结论：ok（已落库）/ held（改动过大暂缓，附提案）/ failed（不落库） */
export interface ConsolidationOutcome {
  status: "ok" | "held" | "failed";
  revisionId?: string;
  appliedOps: number;
  error?: string;
  proposal?: unknown;
}

/** 结构化知识操作（parse 输出、validate 输入/输出共用同一形态） */
export type KnowledgeOp =
  | { op: "add"; projectId: string; title: string; content: string; tags: string[]; sources: string[] }
  | { op: "update"; id: string; title?: string; content?: string; tags?: string[]; sources: string[] }
  | { op: "invalidate"; id: string; reason: string; replacedBy?: string }
  | { op: "merge"; sourceIds: string[]; title: string; content: string; sources: string[] };

/** 模型输出的严格解析结果（守卫通过后原样作为 NormalizedConsolidation 落库） */
export interface ParsedConsolidationOutput {
  profile: { content: string; sources: string[] } | null;
  projectSummaries: Array<{ projectId: string; content: string; sources: string[] }>;
  knowledgeOps: KnowledgeOp[];
}

export type NormalizedConsolidation = ParsedConsolidationOutput;

export type ConsolidationVerdict =
  | { ok: true; applied: NormalizedConsolidation }
  | { ok: false; error: string; anomaly?: boolean };

// ---- 解析 ----

function asStringArray(v: unknown, field: string): string[] {
  if (!Array.isArray(v)) throw new Error(`字段类型错误：${field} 必须是字符串数组`);
  for (const item of v) {
    if (typeof item !== "string") throw new Error(`字段类型错误：${field} 含非字符串项`);
  }
  return v as string[];
}

/** tags 可选（模型可省略空标签），出现时必须是字符串数组 */
function optionalTags(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  return asStringArray(v, "tags");
}

function requireNonEmptyString(v: unknown, field: string): string {
  if (typeof v !== "string" || v.trim().length === 0) throw new Error(`缺字段或类型错误：${field}`);
  return v.trim();
}

function optionalNonEmptyString(container: Record<string, unknown>, key: string, out: Record<string, unknown>): void {
  const v = container[key];
  if (v === undefined || v === null) return;
  if (typeof v !== "string" || v.trim().length === 0) throw new Error(`字段类型错误：${key}`);
  out[key] = v.trim();
}

/**
 * 解析合并输出：JSON.parse + 逐字段结构校验（规格守卫第 1 条"结构校验"）。
 * 顶层三键缺失按空处理（模型可省略无变化的段落）；出现的段落结构不合法即抛错，
 * 由 consolidate 捕获转为 { status: "failed" }，不落库。
 */
export function parseConsolidationOutput(text: string): ParsedConsolidationOutput {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new Error("模型输出为空");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("模型输出不是合法 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("模型输出不是 JSON 对象");
  }
  const o = parsed as Record<string, unknown>;

  // profile：null / 缺失 = 画像不变；content 为 null 同样表示不变（提示词允许两种写法）
  let profile: ParsedConsolidationOutput["profile"] = null;
  if (o.profile !== undefined && o.profile !== null) {
    if (typeof o.profile !== "object" || Array.isArray(o.profile)) {
      throw new Error("字段类型错误：profile 必须是对象或 null");
    }
    const p = o.profile as Record<string, unknown>;
    if (p.content !== null && p.content !== undefined) {
      profile = { content: requireNonEmptyString(p.content, "profile.content"), sources: asStringArray(p.sources ?? [], "profile.sources") };
    }
  }

  // project_summaries：缺失按空数组
  const projectSummaries: ParsedConsolidationOutput["projectSummaries"] = [];
  if (o.project_summaries !== undefined && o.project_summaries !== null) {
    if (!Array.isArray(o.project_summaries)) throw new Error("字段类型错误：project_summaries 必须是数组");
    for (const item of o.project_summaries) {
      if (typeof item !== "object" || item === null) throw new Error("字段类型错误：project_summaries[] 必须是对象");
      const s = item as Record<string, unknown>;
      projectSummaries.push({
        projectId: requireNonEmptyString(s.projectId, "project_summaries[].projectId"),
        content: requireNonEmptyString(s.content, "project_summaries[].content"),
        sources: asStringArray(s.sources ?? [], "project_summaries[].sources"),
      });
    }
  }

  // knowledge_ops：缺失按空数组；按 op 判别，未知类型抛错
  const knowledgeOps: KnowledgeOp[] = [];
  if (o.knowledge_ops !== undefined && o.knowledge_ops !== null) {
    if (!Array.isArray(o.knowledge_ops)) throw new Error("字段类型错误：knowledge_ops 必须是数组");
    for (const item of o.knowledge_ops) {
      if (typeof item !== "object" || item === null) throw new Error("字段类型错误：knowledge_ops[] 必须是对象");
      const r = item as Record<string, unknown>;
      switch (r.op) {
        case "add":
          knowledgeOps.push({
            op: "add",
            projectId: requireNonEmptyString(r.projectId, "add.projectId"),
            title: requireNonEmptyString(r.title, "add.title"),
            content: requireNonEmptyString(r.content, "add.content"),
            tags: optionalTags(r.tags),
            sources: asStringArray(r.sources ?? [], "add.sources"),
          });
          break;
        case "update": {
          const upd: Record<string, unknown> = {
            op: "update",
            id: requireNonEmptyString(r.id, "update.id"),
            sources: asStringArray(r.sources ?? [], "update.sources"),
          };
          optionalNonEmptyString(r, "title", upd);
          optionalNonEmptyString(r, "content", upd);
          if (r.tags !== undefined && r.tags !== null) upd.tags = asStringArray(r.tags, "update.tags");
          knowledgeOps.push(upd as KnowledgeOp);
          break;
        }
        case "invalidate": {
          const inv: Record<string, unknown> = {
            op: "invalidate",
            id: requireNonEmptyString(r.id, "invalidate.id"),
            reason: requireNonEmptyString(r.reason, "invalidate.reason"),
          };
          optionalNonEmptyString(r, "replacedBy", inv);
          knowledgeOps.push(inv as KnowledgeOp);
          break;
        }
        case "merge":
          knowledgeOps.push({
            op: "merge",
            sourceIds: asStringArray(r.sourceIds ?? [], "merge.sourceIds"),
            title: requireNonEmptyString(r.title, "merge.title"),
            content: requireNonEmptyString(r.content, "merge.content"),
            sources: asStringArray(r.sources ?? [], "merge.sources"),
          });
          break;
        default:
          throw new Error(`未知操作类型：${String(r.op)}`);
      }
    }
  }

  return { profile, projectSummaries, knowledgeOps };
}

// ---- 守卫 ----

/**
 * 确定性守卫（规格 4.4.3 第 2–6 条）：
 * ② scope：画像只写 global；项目摘要/知识的 projectId 必须在本次整理范围；
 *    add 的 projectId 与来源会话项目一致；update/merge 的会话来源与目标归属一致；
 *    merge 的 sourceIds 必须同为 project 行且同项目（跨项目污染与 global knowledge
 *    再生都在此拦截，保证无部分落库）；
 * ③ 来源：sources 必须存在于 newExtractions 或 memory_sessions（已删会话一律拒绝）；
 *    画像只允许 interactive 来源（控制器裁定）；
 * ④ 锁定：目标 locked=1 拒绝；
 * ⑤ 长度：画像 / 项目摘要 / 知识正文超上限拒绝；
 * ⑥ 异常阈值：失效数（含 merge）> 活跃知识 30% 或 add > 20 条 → anomaly（held）。
 * 全部通过时返回 { ok: true, applied }，applied 即解析结果（trim 后）。
 */
export function validateConsolidationPlan(
  plan: ParsedConsolidationOutput,
  ctx: ConsolidationContext,
  _now: number,
): ConsolidationVerdict {
  const extractionBySession = new Map(ctx.newExtractions.map((e) => [e.sessionId, e]));
  const deleted = new Set(ctx.deletedSessionIds);
  const projectIds = new Set(ctx.projects.map((p) => p.projectId));

  // 来源合法性：本次新提取 ∪ 库中已有会话行；本轮已删除的会话一律不合法
  const legalSource = (id: string): boolean => {
    if (deleted.has(id)) return false;
    if (extractionBySession.has(id)) return true;
    return ctx.store.getSession(id) !== null;
  };
  const requireSources = (sources: string[], what: string): string | null => {
    if (sources.length === 0) return `${what}缺少来源会话`;
    for (const id of sources) {
      if (!legalSource(id)) return `${what}引用了不存在的来源会话：${id}`;
    }
    return null;
  };
  // 来源会话所属项目：查不到行（理论上不会）时跳过一致性判断
  const sourceProjectOf = (id: string): string | null => {
    const e = extractionBySession.get(id);
    if (e) return e.projectId;
    return ctx.store.getSession(id)?.projectId ?? null;
  };

  // ① 画像：global 文档；只允许 interactive 来源；长度上限
  if (plan.profile) {
    if (plan.profile.content.length > PROFILE_MAX_CHARS) {
      return { ok: false, error: `画像正文超过上限（>${PROFILE_MAX_CHARS} 字符）` };
    }
    const err = requireSources(plan.profile.sources, "画像重写");
    if (err) return { ok: false, error: err };
    for (const id of plan.profile.sources) {
      const e = extractionBySession.get(id);
      if (!e || e.interactive !== true) {
        return {
          ok: false,
          error: `画像引用了非交互来源或未知会话：${id}（画像只允许引用 interactive 来源的本次提取内容）`,
        };
      }
    }
  }

  // ② 项目摘要：projectId 在范围内；长度上限；来源合法
  for (const s of plan.projectSummaries) {
    if (!projectIds.has(s.projectId)) {
      return { ok: false, error: `项目摘要的 projectId 不在本次整理范围：${s.projectId}` };
    }
    if (s.content.length > PROJECT_SUMMARY_MAX_CHARS) {
      return { ok: false, error: `项目摘要超过上限（>${PROJECT_SUMMARY_MAX_CHARS} 字符）：${s.projectId}` };
    }
    const err = requireSources(s.sources, `项目摘要 ${s.projectId}`);
    if (err) return { ok: false, error: err };
  }

  // ③ 知识 ops 逐条守卫
  for (const op of plan.knowledgeOps) {
    switch (op.op) {
      case "add": {
        if (!projectIds.has(op.projectId)) {
          return { ok: false, error: `add 的 projectId 不在本次整理范围：${op.projectId}` };
        }
        const err = requireSources(op.sources, `add「${op.title}」`);
        if (err) return { ok: false, error: err };
        for (const id of op.sources) {
          const sp = sourceProjectOf(id);
          if (sp !== null && sp !== op.projectId) {
            return { ok: false, error: `add 的 projectId（${op.projectId}）与来源会话项目（${sp}）不一致` };
          }
        }
        if (op.content.length > KNOWLEDGE_CONTENT_MAX_CHARS) {
          return { ok: false, error: `知识正文超过上限（>${KNOWLEDGE_CONTENT_MAX_CHARS} 字符）：${op.title}` };
        }
        break;
      }
      case "update": {
        const row = ctx.store.getKnowledge(op.id);
        if (!row) return { ok: false, error: `update 目标不存在：${op.id}` };
        if (row.invalidatedAt !== null) return { ok: false, error: `update 目标已失效：${op.id}` };
        if (row.locked === 1) return { ok: false, error: `update 目标被用户锁定：${op.id}` };
        const err = requireSources(op.sources, `update ${op.id}`);
        if (err) return { ok: false, error: err };
        // 来源项目一致性：跨项目会话不得通过 memory_sources 挂到别的项目的知识上
        for (const id of op.sources) {
          const sp = sourceProjectOf(id);
          if (sp !== null && row.projectId !== null && sp !== row.projectId) {
            return { ok: false, error: `update 的来源会话项目（${sp}）与目标条目项目（${row.projectId}）不一致` };
          }
        }
        if (op.content !== undefined && op.content.length > KNOWLEDGE_CONTENT_MAX_CHARS) {
          return { ok: false, error: `知识正文超过上限（>${KNOWLEDGE_CONTENT_MAX_CHARS} 字符）：${op.id}` };
        }
        break;
      }
      case "invalidate": {
        const row = ctx.store.getKnowledge(op.id);
        if (!row) return { ok: false, error: `invalidate 目标不存在：${op.id}` };
        if (row.locked === 1) return { ok: false, error: `invalidate 目标被用户锁定：${op.id}` };
        break;
      }
      case "merge": {
        if (op.sourceIds.length === 0) return { ok: false, error: "merge 缺少 sourceIds" };
        // 归属一致性：sourceIds 必须同为 project 行且 projectId 相同——
        // 跨项目 merge 会把多项目知识事实融进首行归属（污染），global 行会再生 global knowledge，都拒绝。
        let mergeProjectId: string | null = null;
        for (const sid of op.sourceIds) {
          const row = ctx.store.getKnowledge(sid);
          if (!row) return { ok: false, error: `merge 的 sourceId 不存在：${sid}` };
          if (row.locked === 1) return { ok: false, error: `merge 的 sourceId 被用户锁定：${sid}` };
          if (row.scope === "global") {
            return { ok: false, error: `merge 的 sourceId 是全局知识（全局不能出现 knowledge）：${sid}` };
          }
          if (mergeProjectId === null) {
            mergeProjectId = row.projectId;
          } else if (row.projectId !== mergeProjectId) {
            return { ok: false, error: `merge 的 sourceIds 跨项目（${mergeProjectId} / ${row.projectId}），拒绝合并` };
          }
        }
        const err = requireSources(op.sources, `merge「${op.title}」`);
        if (err) return { ok: false, error: err };
        // 来源项目一致性：与守卫确定的唯一归属比对
        for (const id of op.sources) {
          const sp = sourceProjectOf(id);
          if (sp !== null && mergeProjectId !== null && sp !== mergeProjectId) {
            return { ok: false, error: `merge 的来源会话项目（${sp}）与目标归属（${mergeProjectId}）不一致` };
          }
        }
        if (op.content.length > KNOWLEDGE_CONTENT_MAX_CHARS) {
          return { ok: false, error: `知识正文超过上限（>${KNOWLEDGE_CONTENT_MAX_CHARS} 字符）：${op.title}` };
        }
        break;
      }
    }
  }

  // ⑥ 异常阈值：失效数（含 merge）> 活跃知识 30%，或一次新增 > CONSOLIDATION_MAX_ADD → held
  const active = ctx.store.countActiveKnowledge();
  const invalidateCount = plan.knowledgeOps.filter((op) => op.op === "invalidate" || op.op === "merge").length;
  const addCount = plan.knowledgeOps.filter((op) => op.op === "add").length;
  if (invalidateCount > active * CONSOLIDATION_INVALIDATE_RATIO) {
    return {
      ok: false,
      error: `改动过大已暂缓：失效 ${invalidateCount} 条超过活跃知识 ${active} 条的 ${Math.round(CONSOLIDATION_INVALIDATE_RATIO * 100)}%`,
      anomaly: true,
    };
  }
  if (addCount > CONSOLIDATION_MAX_ADD) {
    return {
      ok: false,
      error: `改动过大已暂缓：单次新增 ${addCount} 条超过上限 ${CONSOLIDATION_MAX_ADD} 条`,
      anomaly: true,
    };
  }

  return { ok: true, applied: plan };
}

// ---- 落库 ----

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 旧行 tags JSON → string[]（损坏/非数组按空处理，merge 继承首行标签用） */
function tagsFromJson(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** 组装合并调用的 user 内容：现有文档与备注 + 新提取 + 现有知识 compact JSON + 已删会话 */
function buildUserPrompt(ctx: ConsolidationContext): string {
  const lines: string[] = [];
  lines.push("## 全局画像（当前自动正文）");
  lines.push(ctx.globalProfile.content.trim() || "（空）");
  lines.push("用户固定备注（最高优先级，任何 op 不得违背）：");
  lines.push(ctx.globalProfile.userNotes.trim() || "（无）");
  for (const p of ctx.projects) {
    lines.push(`\n## 项目：${p.projectName}（projectId: ${p.projectId}）`);
    lines.push("用户固定备注（最高优先级）：");
    lines.push(p.userNotes.trim() || "（无）");
    lines.push("当前活跃知识（compact JSON）：");
    lines.push(JSON.stringify(p.existingKnowledge));
  }
  lines.push("\n## 上次合并后的新提取会话记忆（compact JSON；仅 interactive=true 的会话可作为画像来源）：");
  lines.push(JSON.stringify(ctx.newExtractions));
  lines.push("\n## 本轮已被删除的会话 id（不得再引用）：");
  lines.push(JSON.stringify(ctx.deletedSessionIds));
  return lines.join("\n");
}

/**
 * 事务落库：快照先行（记录合并前状态，回滚依据）→ 文档 upsert → 知识 ops →
 * 任务状态 cursor/success。事务内任何写入抛错整体回滚（含快照行本身）。
 * update/merge 的来源为"旧来源 ∪ 新来源"（条目事实由多轮会话共同支撑，不丢关联）。
 */
function applyConsolidation(
  ctx: ConsolidationContext,
  plan: NormalizedConsolidation,
  now: number,
): { revisionId: string; appliedOps: number } {
  return ctx.store.runInTransaction(() => {
    const revisionId = ctx.store.createRevision("consolidation", {
      model: ctx.modelId,
      promptVersion: ctx.promptVersion,
    });
    let applied = 0;

    if (plan.profile) {
      ctx.store.upsertDoc({
        docKey: "global:profile",
        scope: "global",
        projectId: null,
        content: plan.profile.content,
        model: ctx.modelId,
        promptVersion: ctx.promptVersion,
      });
      applied++;
    }
    for (const s of plan.projectSummaries) {
      ctx.store.upsertDoc({
        docKey: `project:${s.projectId}:summary`,
        scope: "project",
        projectId: s.projectId,
        content: s.content,
        model: ctx.modelId,
        promptVersion: ctx.promptVersion,
      });
      applied++;
    }

    for (const op of plan.knowledgeOps) {
      switch (op.op) {
        case "add": {
          const id = ctx.store.insertKnowledge({
            scope: "project",
            projectId: op.projectId,
            title: op.title,
            content: op.content,
            tags: op.tags,
            now,
          });
          ctx.store.setSources(id, op.sources.map((sid) => ({ type: "session", id: sid })));
          applied++;
          break;
        }
        case "update": {
          ctx.store.rewriteKnowledge(op.id, { title: op.title, content: op.content, tags: op.tags }, now);
          const merged = new Map(ctx.store.getSources(op.id).map((s) => [`${s.type}:${s.id}`, s]));
          for (const sid of op.sources) merged.set(`session:${sid}`, { type: "session", id: sid });
          ctx.store.setSources(op.id, [...merged.values()]);
          applied++;
          break;
        }
        case "invalidate": {
          ctx.store.invalidateKnowledge(op.id, op.reason, now);
          applied++;
          break;
        }
        case "merge": {
          // 新行固定继承首个被合并行的 project 归属（守卫已保证 sourceIds 同项目且非 global，
          // 全局不能出现 knowledge）；merge 不允许指定项目，归属由既有行派生。
          const first = ctx.store.getKnowledge(op.sourceIds[0])!;
          const newId = ctx.store.insertKnowledge({
            scope: "project",
            projectId: first.projectId,
            title: op.title,
            content: op.content,
            tags: tagsFromJson(first.tags),
            now,
          });
          const merged = new Map<string, { type: string; id: string }>();
          for (const sid of op.sourceIds) {
            for (const s of ctx.store.getSources(sid)) merged.set(`${s.type}:${s.id}`, s);
          }
          for (const sid of op.sources) merged.set(`session:${sid}`, { type: "session", id: sid });
          ctx.store.setSources(newId, [...merged.values()]);
          for (const sid of op.sourceIds) {
            ctx.store.invalidateKnowledge(sid, `已合并至 ${newId}`, now);
          }
          applied++;
          break;
        }
      }
    }

    ctx.store.updateTaskState({ lastSuccessAt: now, consolidationCursor: String(now) });
    return { revisionId, appliedOps: applied };
  });
}

/**
 * 合并主流程：调模型 → 解析 → 守卫 → 事务落库。
 * - 模型调用 / 解析 / 守卫失败：{ status: "failed" }，不落库；
 * - 守卫 anomaly（改动过大）：{ status: "held", proposal }，不落库（保留提案待审）；
 * - 落库抛错：事务回滚后 { status: "failed" }。
 * 运行记录（memory_runs）由编排层负责，本函数不写。
 */
export async function consolidate(ctx: ConsolidationContext): Promise<ConsolidationOutcome> {
  const now = ctx.now ?? Date.now();

  let result: CurationModelResult;
  try {
    result = await ctx.model.run({
      model: ctx.modelId,
      system: CONSOLIDATION_PROMPT,
      user: buildUserPrompt(ctx),
      maxOutputTokens: CONSOLIDATION_MAX_OUTPUT_TOKENS,
    });
  } catch (e) {
    return { status: "failed", appliedOps: 0, error: `模型调用失败：${errText(e)}` };
  }

  let plan: ParsedConsolidationOutput;
  try {
    plan = parseConsolidationOutput(result.text);
  } catch (e) {
    return { status: "failed", appliedOps: 0, error: `合并输出解析失败：${errText(e)}` };
  }

  const verdict = validateConsolidationPlan(plan, ctx, now);
  if (!verdict.ok) {
    if (verdict.anomaly) {
      return { status: "held", appliedOps: 0, error: verdict.error, proposal: plan };
    }
    return { status: "failed", appliedOps: 0, error: verdict.error };
  }

  try {
    const { revisionId, appliedOps } = applyConsolidation(ctx, verdict.applied, now);
    return { status: "ok", revisionId, appliedOps };
  } catch (e) {
    return { status: "failed", appliedOps: 0, error: `合并落库失败（已回滚）：${errText(e)}` };
  }
}
