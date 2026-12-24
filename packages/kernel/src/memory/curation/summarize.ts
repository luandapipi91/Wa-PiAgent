// 单组零散条目的二次摘要（2026-12-24 新方案）：
// 条目按 createdAt 倒序（最新在前），总量 ≤ 模型上下文 × 25%（超出从最旧开始整条丢弃），
// 一次模型调用产出纯文本摘要；超长按句界截断并补「…」，失败不抛。
import { SUMMARY_PROMPT } from "./prompts";
import {
  SUMMARY_INPUT_BUDGET_RATIO,
  DEFAULT_CONTEXT_WINDOW,
  SUMMARY_MAX_OUTPUT_TOKENS,
  PROFILE_MAX_CHARS,
  PROJECT_SUMMARY_MAX_CHARS,
} from "./constants";
import type { CurationModelRunner } from "./model";

export interface SummaryEntry {
  id: string;
  kind: "profile" | "knowledge" | "execution";
  title: string;
  content: string;
  createdAt: number;
}

export interface SummarizeInput {
  scope: "global" | "project";
  /** 显示名：「全局」或项目名 */
  label: string;
  entries: SummaryEntry[];
  /** 当前摘要正文，可空 */
  current: string;
  model: CurationModelRunner;
  modelId: string;
  contextWindow: number;
}

export interface SummarizeOutcome {
  status: "ok" | "failed";
  entryCount: number;
  before: string;
  after: string;
  clipped: boolean;
  /** 因预算整条丢弃的最旧条数 */
  droppedCount: number;
  error?: string;
}

/** 原料字符预算 = floor(contextWindow × 25%)；非正数按 DEFAULT_CONTEXT_WINDOW */
export function summaryBudgetChars(contextWindow: number): number {
  const cw = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : DEFAULT_CONTEXT_WINDOW;
  return Math.floor(cw * SUMMARY_INPUT_BUDGET_RATIO);
}

/** 本地时区 "YYYY-MM-DD HH:mm:ss"（个位补零；不用 toISOString——那是 UTC） */
export function formatEntryTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${String(d.getFullYear()).padStart(4, "0")}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 单条条目的渲染行（前缀 + 标题 + 正文）；预算按整行长度计 */
function renderEntryLine(e: SummaryEntry, content = e.content): string {
  return `- [${e.kind}] [${formatEntryTime(e.createdAt)}] ${e.title}：${content}`;
}

/**
 * 拼摘要 user 提示词：按 createdAt 降序（最新在前）。
 * 预算按整行长度（前缀 + 标题 + 正文）加当前摘要正文长度累计；超出从最旧一条开始整条弹出直到 ≤ budgetChars。
 * 若只剩最新一条仍超预算：保留它并按预算截断其正文（末尾加「…」，总行宽 ≤ 预算），不把原料丢空。
 */
export function buildSummaryUserPrompt(input: {
  label: string;
  current: string;
  entries: SummaryEntry[];
  budgetChars: number;
}): { text: string; droppedCount: number } {
  const list = [...input.entries]
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((e) => ({ ...e }));
  let total = input.current.length + list.reduce((sum, e) => sum + renderEntryLine(e).length, 0);
  let droppedCount = 0;
  while (list.length > 0 && total > input.budgetChars) {
    if (list.length === 1) {
      const only = list[0]!;
      const prefixLen = renderEntryLine(only, "").length;
      const room = input.budgetChars - input.current.length - prefixLen;
      only.content = room > 0 ? clipToLimit(only.content, room) : "";
      break;
    }
    const removed = list.pop()!;
    total -= renderEntryLine(removed).length;
    droppedCount++;
  }
  const lines = list.map((e) => renderEntryLine(e));
  const text = [
    `## 摘要对象：${input.label}`,
    `## 当前摘要（可参考其结构，本次从头重写）`,
    input.current || "（无）",
    `## 零散记忆条目（共 ${list.length} 条，最新在前）`,
    ...lines,
  ].join("\n");
  return { text, droppedCount };
}

/**
 * 清洗模型输出：trim → 若含 ``` 代码块（整体包裹或前后带解释）则取壳内正文 → 再 trim。
 * 取舍：计划原正则只匹配「整体被围栏包裹」，实测模型常在前后加解释，这里放宽为取任意位置首个围栏块；
 * 提示词已禁止输出代码块，正文含行内围栏被误截的风险极低。
 */
export function cleanSummaryText(raw: string): string {
  const trimmed = raw.trim();
  const m = trimmed.match(/```[a-zA-Z]*\s*\n([\s\S]*?)\n```/);
  if (!m) return trimmed;
  return m[1].trim();
}

/** 超限按句界截断落库（末尾加「…」，不拒绝） */
function clipToLimit(s: string, max: number): string {
  if (s.length <= max) return s;
  const room = max - 1;
  const slice = s.slice(0, room);
  const cut = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf("。"), slice.lastIndexOf("；"), slice.lastIndexOf("，"));
  return (cut > Math.floor(room * 0.5) ? slice.slice(0, cut + 1) : slice) + "…";
}

export async function summarizeEntries(input: SummarizeInput): Promise<SummarizeOutcome> {
  const budgetChars = summaryBudgetChars(input.contextWindow);
  const { text: user, droppedCount } = buildSummaryUserPrompt({
    label: input.label,
    current: input.current,
    entries: input.entries,
    budgetChars,
  });
  const base = {
    entryCount: input.entries.length,
    before: input.current,
    clipped: false,
    droppedCount,
  };
  try {
    const res = await input.model.run({
      model: input.modelId,
      system: SUMMARY_PROMPT,
      user,
      maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS,
    });
    const cleaned = cleanSummaryText(res.text);
    if (!cleaned) {
      return { ...base, status: "failed", after: "", error: "摘要输出为空" };
    }
    const max = input.scope === "global" ? PROFILE_MAX_CHARS : PROJECT_SUMMARY_MAX_CHARS;
    const clipped = cleaned.length > max;
    const after = clipped ? clipToLimit(cleaned, max) : cleaned;
    return { ...base, status: "ok", after, clipped };
  } catch (e) {
    return {
      ...base,
      status: "failed",
      after: "",
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
