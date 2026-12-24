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
import type { ConsolidationDetail } from "./types";
import type { MemoryRow } from "../dao";
import { parseModelJsonObject } from "./json";

/** 合并上下文：当前项目登记、全局画像现状、本次新增提取与被删会话清单 */
export interface ConsolidationContext {
  store: CurationStore;
  model: CurationModelRunner;
  modelId: string;
  promptVersion: string;
  now?: number;
  /** 当前应整理的项目登记 id 及可引用来源集合；summary = 当前项目摘要自动正文（模型在其基础上更新） */
  projects: Array<{
    projectId: string;
    projectName: string;
    existingKnowledge: Array<Pick<MemoryRow, "id" | "title" | "content" | "tags" | "locked" | "origin">>;
    userNotes: string;
    summary: string;
  }>;
  globalProfile: { content: string; userNotes: string };
  /** 画像线索：仅收 interactive 会话提取产出的 profile_hints（编排层已过滤），仅供画像合并参考 */
  profileHints: string[];
  /** 用户删除摘要后的「重新生成」模式（非空 = 待重生成的 docKey 列表）：只重写列表内的摘要文档，
   *  知识 ops 一律丢弃、列表外的画像/项目摘要拒绝；缺省为空 = 正常增量合并 */
  regenerateDocKeys?: string[];
  /** 上次合并后的新提取产物；interactive 由 T8 编排层填充（undefined = 非交互，不得作画像来源） */
  newExtractions: Array<{
    sessionId: string;
    sourceType: string;
    projectId: string;
    projectKey: string;
    rawMemory: string;
    sessionSummary: string;
    keywords: string;
    /** 该会话提取产出的画像线索（编排层从 memory_sessions.profile_hints 读入；仅 interactive 会话非空） */
    profileHints?: string[];
    interactive?: boolean;
  }>;
  deletedSessionIds: string[];
}

/** 一次合并运行的结论：ok（已落库）/ held（改动过大暂缓，附提案）/ failed（不落库）；
 *  detail = 本次合并的产出明细（编排层合并进 memory_runs.detail） */
export interface ConsolidationOutcome {
  status: "ok" | "held" | "failed";
  revisionId?: string;
  appliedOps: number;
  error?: string;
  proposal?: unknown;
  detail: ConsolidationDetail;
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
  | { ok: true; applied: NormalizedConsolidation; rejectedOps: ConsolidationDetail["rejectedOps"] }
  | { ok: false; error: string; anomaly?: boolean; rejectedOps?: ConsolidationDetail["rejectedOps"] };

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
  const o = parseModelJsonObject(text);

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

/** 正文超长时按句界截断到上限内并加省略号（模型偶尔不守字数约束，截断比整次失败更稳；
 *  画像 / 项目摘要尤其不能拒绝——重新生成场景下摘要已删，拒绝 = 同样的原料重跑还是超，永远生成不出来） */
function clipToLimit(s: string, max: number): string {
  if (s.length <= max) return s;
  const room = max - 1;
  const slice = s.slice(0, room);
  const cut = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf("。"), slice.lastIndexOf("；"), slice.lastIndexOf("，"));
  return (cut > Math.floor(room * 0.5) ? slice.slice(0, cut + 1) : slice) + "…";
}
function clipKnowledgeContent(s: string): string {
  return clipToLimit(s, KNOWLEDGE_CONTENT_MAX_CHARS);
}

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

  const regenerate = ctx.regenerateDocKeys ?? [];
  const regenRejected: ConsolidationDetail["rejectedOps"] = [];

  // ① 画像：global 文档；只允许 interactive 来源；长度上限
  if (plan.profile) {
    // 重新生成模式：画像不在待重生成列表 → 丢弃该段（不整次失败，项目摘要照常）
    if (regenerate.length > 0 && !regenerate.includes("global:profile")) {
      regenRejected.push({ op: "profile", index: -1, reason: "重新生成摘要模式下画像不在待重生成列表，画像保持不变" });
      plan.profile = null;
    }
  }
  if (plan.profile) {
    if (plan.profile.content.length > PROFILE_MAX_CHARS) {
      regenRejected.push({ op: "profile", index: -1, reason: `画像正文超过上限（>${PROFILE_MAX_CHARS} 字符），已按句界截断落库` });
      plan.profile.content = clipToLimit(plan.profile.content, PROFILE_MAX_CHARS);
    }
    const err = requireSources(plan.profile.sources, "画像重写");
    if (err) return { ok: false, error: err, rejectedOps: regenRejected };
    for (const id of plan.profile.sources) {
      const e = extractionBySession.get(id);
      if (!e || e.interactive !== true) {
        return {
          ok: false,
          error: `画像引用了非交互来源或未知会话：${id}（画像只允许引用 interactive 来源的本次提取内容）`,
          rejectedOps: regenRejected,
        };
      }
    }
  }

  // ② 项目摘要：projectId 在范围内；长度上限；来源合法
  //    重新生成模式：只保留列表内项目的摘要，其余丢弃并记录
  if (regenerate.length > 0) {
    const kept: typeof plan.projectSummaries = [];
    plan.projectSummaries.forEach((s, idx) => {
      if (regenerate.includes(`project:${s.projectId}:summary`)) {
        kept.push(s);
      } else {
        regenRejected.push({
          op: "project_summary",
          index: idx,
          reason: `重新生成摘要模式下项目 ${s.projectId} 的摘要不在待重生成列表，保持不变`,
        });
      }
    });
    plan.projectSummaries = kept;
  }
  plan.projectSummaries.forEach((s, idx) => {
    if (s.content.length > PROJECT_SUMMARY_MAX_CHARS) {
      regenRejected.push({
        op: "project_summary",
        index: idx,
        reason: `项目摘要超过上限（>${PROJECT_SUMMARY_MAX_CHARS} 字符）：${s.projectId}，已按句界截断落库`,
      });
      s.content = clipToLimit(s.content, PROJECT_SUMMARY_MAX_CHARS);
    }
  });
  for (const s of plan.projectSummaries) {
    if (!projectIds.has(s.projectId)) {
      return { ok: false, error: `项目摘要的 projectId 不在本次整理范围：${s.projectId}`, rejectedOps: regenRejected };
    }
    const err = requireSources(s.sources, `项目摘要 ${s.projectId}`);
    if (err) return { ok: false, error: err, rejectedOps: regenRejected };
  }

  // ③ 知识 ops 逐条守卫：单条非法 op 丢弃并记录警告（模型在跨项目/越权条目上
  // 偶尔会串项目，整次失败会让已有合法结果也永远无法落库）；若本次输出全部被丢弃
  // 且没有可落库的文档更新 → 仍按失败处理，绝不部分写入非法内容。
  const originalOpCount = plan.knowledgeOps.length;
  const rejected: string[] = [];
  const rejectedOps: ConsolidationDetail["rejectedOps"] = [...regenRejected];
  const validOps: KnowledgeOp[] = [];
  if (regenerate.length > 0 && originalOpCount > 0) {
    // 重新生成摘要不动知识：模型若顺手输出了知识操作，整批丢弃并记录原因
    plan.knowledgeOps.forEach((op, i) => {
      const reason = "重新生成摘要模式下不修改知识条目，本次丢弃";
      rejected.push(reason);
      rejectedOps.push({ op: op.op, index: i, reason });
    });
    plan.knowledgeOps = [];
  }
  for (const [opIndex, op] of plan.knowledgeOps.entries()) {
    let error: string | null = null;
    switch (op.op) {
      case "add": {
        if (!projectIds.has(op.projectId)) {
          error = `add 的 projectId 不在本次整理范围：${op.projectId}`;
          break;
        }
        const err = requireSources(op.sources, `add「${op.title}」`);
        if (err) { error = err; break; }
        for (const id of op.sources) {
          const sp = sourceProjectOf(id);
          if (sp !== null && sp !== op.projectId) {
            error = `add 的 projectId（${op.projectId}）与来源会话项目（${sp}）不一致`;
            break;
          }
        }
        if (error) break;
        if (op.content.length > KNOWLEDGE_CONTENT_MAX_CHARS) {
          op.content = clipKnowledgeContent(op.content);
        }
        break;
      }
      case "update": {
        const row = ctx.store.getKnowledge(op.id);
        if (!row) { error = `update 目标不存在：${op.id}`; break; }
        if (row.invalidatedAt !== null) { error = `update 目标已失效：${op.id}`; break; }
        if (row.locked === 1) { error = `update 目标被用户锁定：${op.id}`; break; }
        const err = requireSources(op.sources, `update ${op.id}`);
        if (err) { error = err; break; }
        // 来源项目一致性：跨项目会话不得通过 memory_sources 挂到别的项目的知识上
        for (const id of op.sources) {
          const sp = sourceProjectOf(id);
          if (sp !== null && row.projectId !== null && sp !== row.projectId) {
            error = `update 的来源会话项目（${sp}）与目标条目项目（${row.projectId}）不一致`;
            break;
          }
        }
        if (error) break;
        if (op.content !== undefined && op.content.length > KNOWLEDGE_CONTENT_MAX_CHARS) {
          op.content = clipKnowledgeContent(op.content);
        }
        break;
      }
      case "invalidate": {
        const row = ctx.store.getKnowledge(op.id);
        if (!row) { error = `invalidate 目标不存在：${op.id}`; break; }
        if (row.locked === 1) { error = `invalidate 目标被用户锁定：${op.id}`; break; }
        break;
      }
      case "merge": {
        if (op.sourceIds.length === 0) { error = "merge 缺少 sourceIds"; break; }
        // 归属一致性：sourceIds 必须同为 project 行且 projectId 相同——
        // 跨项目 merge 会把多项目知识事实融进首行归属（污染），global 行会再生 global knowledge，都拒绝。
        let mergeProjectId: string | null = null;
        for (const sid of op.sourceIds) {
          const row = ctx.store.getKnowledge(sid);
          if (!row) { error = `merge 的 sourceId 不存在：${sid}`; break; }
          if (row.locked === 1) { error = `merge 的 sourceId 被用户锁定：${sid}`; break; }
          if (row.scope === "global") {
            error = `merge 的 sourceId 是全局知识（全局不能出现 knowledge）：${sid}`;
            break;
          }
          if (mergeProjectId === null) {
            mergeProjectId = row.projectId;
          } else if (row.projectId !== mergeProjectId) {
            error = `merge 的 sourceIds 跨项目（${mergeProjectId} / ${row.projectId}），拒绝合并`;
            break;
          }
        }
        if (error) break;
        const err = requireSources(op.sources, `merge「${op.title}」`);
        if (err) { error = err; break; }
        for (const id of op.sources) {
          const sp = sourceProjectOf(id);
          if (sp !== null && mergeProjectId !== null && sp !== mergeProjectId) {
            error = `merge 的来源会话项目（${sp}）与目标归属（${mergeProjectId}）不一致`;
            break;
          }
        }
        if (error) break;
        if (op.content.length > KNOWLEDGE_CONTENT_MAX_CHARS) {
          op.content = clipKnowledgeContent(op.content);
        }
        break;
      }
    }
    if (error) {
      rejected.push(error);
      rejectedOps.push({ op: op.op, index: opIndex, reason: error });
      console.warn(`[memory-curation] 丢弃非法合并 op：${error}`);
      continue;
    }
    validOps.push(op);
  }
  plan.knowledgeOps = validOps;
  if (
    originalOpCount > 0 &&
    validOps.length === 0 &&
    plan.profile === null &&
    plan.projectSummaries.length === 0
  ) {
    return { ok: false, error: rejected[0] ?? "所有合并 op 均被守卫拒绝", rejectedOps };
  }
  if (rejected.length > 0) {
    console.warn(`[memory-curation] 本次合并丢弃 ${rejected.length} 条非法 op，其余合法 op 正常落库`);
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
      rejectedOps,
    };
  }
  if (addCount > CONSOLIDATION_MAX_ADD) {
    return {
      ok: false,
      error: `改动过大已暂缓：单次新增 ${addCount} 条超过上限 ${CONSOLIDATION_MAX_ADD} 条`,
      anomaly: true,
      rejectedOps,
    };
  }

  return { ok: true, applied: plan, rejectedOps };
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
  if (ctx.profileHints.length > 0) {
    lines.push("画像线索（从本地用户会话观察到的偏好/工作方式；仅参考，须与现有画像合并提炼，不得原样照搬）：");
    lines.push(JSON.stringify(ctx.profileHints));
  }
  for (const p of ctx.projects) {
    lines.push(`\n## 项目：${p.projectName}（projectId: ${p.projectId}）`);
    lines.push("用户固定备注（最高优先级）：");
    lines.push(p.userNotes.trim() || "（无）");
    lines.push("当前项目摘要（自动正文；在其基础上更新）：");
    lines.push(p.summary.trim() || "（空）");
    lines.push("当前活跃知识（compact JSON）：");
    lines.push(JSON.stringify(p.existingKnowledge));
  }
  const regenerate = ctx.regenerateDocKeys ?? [];
  if (regenerate.length > 0) {
    lines.push(
      `\n## 本次为「重新生成摘要」模式（用户删除了自动摘要）：待重生成的文档 = ${JSON.stringify(regenerate)}。
- 只重写上列文档：global:profile 在列才输出 profile；project_summaries 只允许列内的 projectId；不在列的段落原样保留、不要输出。
- knowledge_ops 必须为空数组（系统会丢弃任何知识操作）：知识条目由正常整理维护，本次不动。
- 下方会话记忆是历史全量（含游标之前），据此重写；仍须遵守画像 / 项目摘要的长度与小节要求。`,
    );
  }
  lines.push(
    regenerate.length > 0
      ? "\n## 已提取会话记忆（历史全量，compact JSON；仅 interactive=true 的会话可作为画像来源）："
      : "\n## 上次合并后的新提取会话记忆（compact JSON；仅 interactive=true 的会话可作为画像来源）：",
  );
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
): { revisionId: string; appliedOps: number; detail: Pick<ConsolidationDetail, "profile" | "projectSummaries" | "knowledge"> } {
  return ctx.store.runInTransaction(() => {
    const revisionId = ctx.store.createRevision("consolidation", {
      model: ctx.modelId,
      promptVersion: ctx.promptVersion,
    });
    let applied = 0;
    const detail: Pick<ConsolidationDetail, "profile" | "projectSummaries" | "knowledge"> = {
      profile: null,
      projectSummaries: [],
      knowledge: { added: [], updated: [], invalidated: [], merged: [] },
    };
    const projectNameOf = (pid: string): string => ctx.projects.find((p) => p.projectId === pid)?.projectName ?? pid;

    if (plan.profile) {
      ctx.store.upsertDoc({
        docKey: "global:profile",
        scope: "global",
        projectId: null,
        content: plan.profile.content,
        model: ctx.modelId,
        promptVersion: ctx.promptVersion,
      });
      detail.profile = { before: ctx.globalProfile.content, after: plan.profile.content };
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
      detail.projectSummaries.push({
        projectId: s.projectId,
        projectName: projectNameOf(s.projectId),
        before: ctx.projects.find((p) => p.projectId === s.projectId)?.summary ?? "",
        after: s.content,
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
          detail.knowledge.added.push({ id, title: op.title, projectId: op.projectId });
          applied++;
          break;
        }
        case "update": {
          const cur = ctx.store.getKnowledge(op.id)!;
          ctx.store.rewriteKnowledge(op.id, { title: op.title, content: op.content, tags: op.tags }, now);
          const merged = new Map(ctx.store.getSources(op.id).map((s) => [`${s.type}:${s.id}`, s]));
          for (const sid of op.sources) merged.set(`session:${sid}`, { type: "session", id: sid });
          ctx.store.setSources(op.id, [...merged.values()]);
          detail.knowledge.updated.push({ id: op.id, title: op.title ?? cur.title, projectId: cur.projectId ?? "" });
          applied++;
          break;
        }
        case "invalidate": {
          const cur = ctx.store.getKnowledge(op.id)!;
          ctx.store.invalidateKnowledge(op.id, op.reason, now);
          detail.knowledge.invalidated.push({
            id: op.id,
            title: cur.title,
            projectId: cur.projectId ?? "",
            reason: op.reason,
            ...(op.replacedBy ? { replacedBy: op.replacedBy } : {}),
          });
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
          detail.knowledge.merged.push({ id: newId, title: op.title, projectId: first.projectId ?? "", fromIds: op.sourceIds });
          applied++;
          break;
        }
      }
    }

    // 重新生成成功：清掉待重生成标记（游标重新建立，之后恢复增量合并）
    ctx.store.updateTaskState({ lastSuccessAt: now, consolidationCursor: String(now), regenerateDocs: [] });
    return { revisionId, appliedOps: applied, detail };
  });
}

/** 空的合并产出明细（未进入 Phase 2 / 模型失败 / 解析失败时的缺省值） */
export function emptyConsolidationDetail(): ConsolidationDetail {
  return {
    profile: null,
    projectSummaries: [],
    knowledge: { added: [], updated: [], invalidated: [], merged: [] },
    held: null,
    rejectedOps: [],
  };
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
    return { status: "failed", appliedOps: 0, error: `模型调用失败：${errText(e)}`, detail: emptyConsolidationDetail() };
  }

  let plan: ParsedConsolidationOutput;
  try {
    plan = parseConsolidationOutput(result.text);
  } catch (e) {
    return { status: "failed", appliedOps: 0, error: `合并输出解析失败：${errText(e)}`, detail: emptyConsolidationDetail() };
  }

  const verdict = validateConsolidationPlan(plan, ctx, now);
  if (!verdict.ok) {
    const base = { ...emptyConsolidationDetail(), rejectedOps: verdict.rejectedOps ?? [] };
    if (verdict.anomaly) {
      return { status: "held", appliedOps: 0, error: verdict.error, proposal: plan, detail: { ...base, held: { proposal: plan, reason: verdict.error } } };
    }
    return { status: "failed", appliedOps: 0, error: verdict.error, detail: base };
  }

  try {
    const { revisionId, appliedOps, detail } = applyConsolidation(ctx, verdict.applied, now);
    return { status: "ok", revisionId, appliedOps, detail: { ...detail, held: null, rejectedOps: verdict.rejectedOps } };
  } catch (e) {
    return { status: "failed", appliedOps: 0, error: `合并落库失败（已回滚）：${errText(e)}`, detail: { ...emptyConsolidationDetail(), rejectedOps: verdict.rejectedOps } };
  }
}
