// Phase 1：会话提取（规格 4.4.2）。
//
// 职责：候选筛选（来源/游标/退避）→ 脱敏 → 调模型（只读 EXTRACTION_PROMPT）→
// 严格 schema 解析 → upsert memory_sessions（失败不落库，不写半成品）。
// 同一 session_id 主键 upsert：续聊增量是更新同一行，绝不产生第二条会话行。
import { createHash } from "node:crypto";
import {
  EXTRACTION_INPUT_MAX_CHARS,
  EXTRACTION_MAX_OUTPUT_TOKENS,
  EXTRACT_RETRY_BACKOFF_MS,
  RAW_MEMORY_MAX_CHARS,
  SESSION_SUMMARY_MAX_CHARS,
} from "./constants";
import { CURATION_PROMPT_VERSION, EXTRACTION_PROMPT } from "./prompts";
import type { CurationModelResult, CurationModelRunner } from "./model";
import type { MemorySessionRecord } from "./types";
import type { CurationStore } from "./store";

/** 提取候选：调用方（扫描层）从会话记录构造，existing 为该会话在 memory_sessions 的现状 */
export interface SessionCandidate {
  sessionId: string;
  source: "interactive" | "scheduler" | "im";
  projectId: string;
  sourceType: "session" | "legacy_execution";
  sourceRef: string;
  projectKey: string;
  content: string;
  extractedThrough: string | null;
  existing?: MemorySessionRecord | null;
}

/** 严格 schema 的提取输出（parseExtractionOutput 的返回） */
export interface ExtractionOutput {
  rawMemory: string;
  sessionSummary: string;
  keywords: string[];
  profileHints?: string[];
}

/**
 * 会话内容游标：extracted_through 存 candidate.content 的哈希。
 * "同一候选重复传入不产生新行"由两个机制保证：主键 upsert + 同游标跳过。
 * 供 selectExtractionCandidates（筛选用）与 extractSession（写入用）对齐同一变换。
 */
export function sessionCursor(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

/** 调用模型前对密钥/token/凭据模式做替换（规格"脱敏"，格式记录已脱敏的占位符） */
export function redactSecrets(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{4,}/g, "sk-***")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer ***")
    .replace(/\b(api_key|apikey|api-key)\s*=\s*[^\s&"']{4,}/gi, "$1=***");
}

/**
 * 候选筛选：
 * - IM 会话排除（外部联系人内容，默认不进入自动提取）；interactive 与 scheduler 均保留；
 * - 已提取且游标相同（extractedThrough === sessionCursor(content)）→ 无新内容，跳过；
 * - 续聊（游标不同）→ 重新进入候选做增量提取；
 * - failed 且未过退避间隔 → 跳过；idleMs 即该退避间隔，缺省 EXTRACT_RETRY_BACKOFF_MS，
 *   可由调用方传入覆盖（"由调用方传"）。
 * 闲置阈值 EXTRACTION_IDLE_MS（默认 6h）的过滤由调用方在构造候选时完成（candidate
 * 不携带最后活动时间字段），本函数不重复判断。
 */
export function selectExtractionCandidates(all: SessionCandidate[], now: number, idleMs?: number): SessionCandidate[] {
  const backoff = idleMs ?? EXTRACT_RETRY_BACKOFF_MS;
  return all.filter((c) => {
    if (c.source === "im") return false;
    const ex = c.existing ?? null;
    if (!ex) return true;
    if (ex.status === "extracted" && ex.extractedThrough === sessionCursor(c.content)) return false;
    if (ex.status === "failed" && now - ex.updatedAt < backoff) return false;
    return true;
  });
}

/**
 * 解析提取输出：JSON.parse + 字段类型/长度校验（规格"解析必须过 schema；
 * 空/超长/解析失败记为本次会话提取失败"）。不合法时 throw，由 extractSession
 * 捕获转为 { ok:false }，不落库。profile_hints 仅本地交互会话保留，scheduler/IM 一律丢弃。
 */
export function parseExtractionOutput(text: string, opts: { interactive: boolean }): ExtractionOutput {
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

  const rawMemory = o.raw_memory;
  if (typeof rawMemory !== "string" || rawMemory.trim().length === 0) {
    throw new Error("缺字段或类型错误：raw_memory");
  }
  if (rawMemory.length > RAW_MEMORY_MAX_CHARS) {
    throw new Error(`raw_memory 超长（>${RAW_MEMORY_MAX_CHARS} 字符）`);
  }
  const sessionSummary = o.session_summary;
  if (typeof sessionSummary !== "string" || sessionSummary.trim().length === 0) {
    throw new Error("缺字段或类型错误：session_summary");
  }
  if (sessionSummary.length > SESSION_SUMMARY_MAX_CHARS) {
    throw new Error(`session_summary 超长（>${SESSION_SUMMARY_MAX_CHARS} 字符）`);
  }
  if (!Array.isArray(o.keywords)) throw new Error("缺字段或类型错误：keywords");
  const keywords = (o.keywords as unknown[]).filter(
    (k): k is string => typeof k === "string" && k.trim().length > 0,
  );
  if (keywords.length === 0) throw new Error("keywords 为空");

  const out: ExtractionOutput = {
    rawMemory: rawMemory.trim(),
    sessionSummary: sessionSummary.trim(),
    keywords: keywords.map((k) => k.trim()),
  };
  if (opts.interactive && Array.isArray(o.profile_hints)) {
    const hints = (o.profile_hints as unknown[]).filter((h): h is string => typeof h === "string" && h.trim().length > 0);
    if (hints.length > 0) out.profileHints = hints;
  }
  return out;
}

/** 摘录截断：超出预算保留头尾各一半，中间插截断标记（总长含标记不超预算） */
function clipExcerpt(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const marker = "\n[… 会话内容过长，中间已截断 …]\n";
  const keep = budget - marker.length;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 提取单个会话：脱敏 → 调模型 → 严格解析 → upsert。
 * - system 固定为只读 EXTRACTION_PROMPT；user 为已有摘要 + 摘录（≤ EXTRACTION_INPUT_MAX_CHARS）；
 * - 解析失败/空/缺字段 → { ok:false, error } 且不写 upsertSession（不写半成品）；
 * - 成功 → 写入/更新 memory_sessions：status='extracted'，rawMemory 按
 *   existing ? existing.rawMemory + "\n" + 增量 : 本次输出 追加或替换；
 *   extracted_through 记内容游标，scheduler 来源丢弃 profileHints（不产出）；
 *   同一候选重复传入因主键 upsert 不产生新行。
 */
export async function extractSession(input: {
  candidate: SessionCandidate;
  model: CurationModelRunner;
  modelId: string;
  store: CurationStore;
  now?: number;
}): Promise<{ ok: true; record: MemorySessionRecord } | { ok: false; error: string }> {
  const now = input.now ?? Date.now();
  const existing = input.candidate.existing ?? input.store.getSession(input.candidate.sessionId);

  // ① 脱敏 + 截断（规格：调用模型前对密钥/token/凭据模式做替换；输入上限约束整个 user）
  const redacted = redactSecrets(input.candidate.content);
  const ctx =
    existing !== undefined && existing !== null && existing.sessionSummary.trim().length > 0
      ? `已有会话摘要（本次为续聊增量提取，只针对新增摘录输出增量 raw_memory）：\n${existing.sessionSummary}`
      : "已有会话摘要：（无，本次为首次提取）";
  const preamble = `${ctx}\n\n会话摘录：\n`;
  // 摘录预算 = 输入上限 − 上下文段；保底 1000 防止极端长摘要把预算挤成负数
  const excerpt = clipExcerpt(redacted, Math.max(EXTRACTION_INPUT_MAX_CHARS - preamble.length, 1000));

  // ② 调模型（提取失败不落库）
  let result: CurationModelResult;
  try {
    result = await input.model.run({
      model: input.modelId,
      system: EXTRACTION_PROMPT,
      user: preamble + excerpt,
      maxOutputTokens: EXTRACTION_MAX_OUTPUT_TOKENS,
    });
  } catch (e) {
    return { ok: false, error: `模型调用失败：${errText(e)}` };
  }

  // ③ 严格解析（失败/空/缺字段不落库）
  let output: ExtractionOutput;
  try {
    output = parseExtractionOutput(result.text, { interactive: input.candidate.source === "interactive" });
  } catch (e) {
    return { ok: false, error: `提取输出解析失败：${errText(e)}` };
  }

  // ④ 落库：主键 upsert，续聊增量更新同一行（不产生新行）
  const record: MemorySessionRecord = {
    sessionId: input.candidate.sessionId,
    sourceType: input.candidate.sourceType,
    sourceRef: input.candidate.sourceRef,
    projectId: input.candidate.projectId,
    status: "extracted",
    rawMemory: existing ? `${existing.rawMemory}\n${output.rawMemory}` : output.rawMemory,
    sessionSummary: output.sessionSummary,
    keywords: JSON.stringify(output.keywords),
    extractedThrough: sessionCursor(input.candidate.content),
    usageCount: existing?.usageCount ?? 0,
    lastUsedAt: existing?.lastUsedAt ?? null,
    model: input.modelId,
    promptVersion: CURATION_PROMPT_VERSION,
    error: null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  input.store.upsertSession(record);
  return { ok: true, record };
}
