/**
 * 会话摘录（excerpt）纯函数模块。
 *
 * 把「最近 N 轮会话」渲染成文本：内核用它生成子智能体的任务前言，
 * 前端用它估算 token 数与只读预览——两端必须共用这一个实现。
 */

/**
 * 摘录单侧上限（用户/助手）文本最大字符数。
 * 6000：一个长回合（实测 1.5 小时、41 步的回合正文 4640 字）要整轮附带给子代理，
 * 旧值 1500 会把轮末的最终回复整段截掉。
 * 不设总量上限：轮数由用户在弹窗里选、成本由「预计 tokens」如实显示；旧的总量裁轮按截断前的
 * 原始长度把长回合悄悄丢掉，预览列 4 轮、估算和实际发送却只有 1 轮（2026-12-05 用户反馈）。
 */
export const EXCERPT_CAPS = { message: 6000 } as const;

/** 一轮摘录：用户发言 + 到下一条 user 之前的助手正式文本（与前端「复制」按钮同口径：只含 text，不含思考/工具调用）。 */
export interface ExcerptRound {
  user: string;
  assistant: string;
}

/** 摘录入参的最小消息结构（pi 消息对象的公共字段）。 */
interface ExcerptMessage {
  role?: string;
  customType?: string;
  content?: unknown;
}

/** 超过上限的文本截断并追加省略号（保留头部）。 */
function clip(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return text.slice(0, cap) + "…";
}

/** 超过上限的文本截断并前置省略号（保留尾部：助手的最终回复在轮末，截头不截尾）。 */
function clipTail(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return "…" + text.slice(text.length - cap);
}

/** 用户消息里 /skill 展开成的 <skill name="…">整篇 SKILL.md</skill> 折叠回命令本身（与前端 formatSkillBlocks 同一正则形态）。 */
function collapseSkillBlocks(text: string): string {
  return text.replace(/<skill name="([^"]+)"[^>]*>[\s\S]*?<\/skill>\s*/g, (_m, name: string) => `/skill:${name}`);
}

/** 从 content 提取正式文本：字符串直接用；数组只取 text 部件，按空行拼接。thinking / toolCall 不进摘录。 */
function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: unknown; text?: unknown };
    if (p.type === "text" && typeof p.text === "string") texts.push(p.text);
  }
  return texts.join("\n\n");
}

/** 按轮分组全部消息（不截断）：一条 user 开启一轮，其后到下一条 user 之前的 assistant 归入本轮，text 段按空行拼接。 */
function collectRounds(messages: ReadonlyArray<ExcerptMessage>): ExcerptRound[] {
  const rounds: ExcerptRound[] = [];
  for (const msg of messages) {
    const role = msg.role;
    if (role === "user") {
      rounds.push({ user: collapseSkillBlocks(extractContentText(msg.content)), assistant: "" });
    } else if (role === "assistant" && rounds.length > 0) {
      const last = rounds[rounds.length - 1];
      const text = extractContentText(msg.content);
      if (text) last.assistant = last.assistant ? `${last.assistant}\n\n${text}` : text;
    }
    // toolResult / custom / 其他角色一律不进入摘录
  }
  return rounds;
}

/** 取最近 count 轮（count ≤ 0 视为不取），顺序保持旧→新。 */
function takeLastRounds(rounds: ExcerptRound[], count: number): ExcerptRound[] {
  if (count <= 0) return [];
  return rounds.slice(-count);
}

/** 把轮渲染为「【用户】…【助手】…」文本块（助手行在为空时省略）。 */
function renderRounds(rounds: ExcerptRound[]): string[] {
  return rounds.map((r) => {
    const lines = [`【用户】${r.user}`];
    if (r.assistant) lines.push(`【助手】${r.assistant}`);
    return lines.join("\n");
  });
}

/** 单轮截断：用户侧保留头部，助手侧保留尾部（最终回复）。 */
function clipRound(r: ExcerptRound, cap: number): ExcerptRound {
  return { user: clip(r.user, cap), assistant: clipTail(r.assistant, cap) };
}

/** 列出摘录轮：从最近往前取 rounds 轮，返回顺序为旧→新；单侧文本按 caps.message 截断。 */
export function listExcerptRounds(
  messages: ReadonlyArray<ExcerptMessage>,
  rounds: number,
  caps?: { message?: number },
): ExcerptRound[] {
  const cap = caps?.message ?? EXCERPT_CAPS.message;
  return takeLastRounds(collectRounds(messages), rounds).map((r) => clipRound(r, cap));
}

/**
 * 构建带包裹标签的父会话摘录文本：选了几轮就带几轮（每侧按单侧上限截断），与预览/token 估算同一份轮。
 */
export function buildContextExcerpt(
  messages: ReadonlyArray<ExcerptMessage>,
  rounds: number,
  caps?: { message?: number },
): string {
  const messageCap = caps?.message ?? EXCERPT_CAPS.message;
  const chosen = takeLastRounds(collectRounds(messages), rounds);
  if (chosen.length === 0) return "";
  const body = renderRounds(chosen.map((r) => clipRound(r, messageCap))).join("\n");
  return `<父会话摘录 轮数=${chosen.length}>\n${body}\n</父会话摘录>`;
}

/** 粗略估算摘录文本的 token 数（按每 token 约 1.5 个字符，向上取整）。 */
export function estimateExcerptTokens(text: string): number {
  return Math.ceil(text.length / 1.5);
}
