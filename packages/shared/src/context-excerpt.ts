/**
 * 会话摘录（excerpt）纯函数模块。
 *
 * 把「最近 N 轮会话」渲染成文本：内核用它生成子智能体的任务前言，
 * 前端用它估算 token 数与只读预览——两端必须共用这一个实现。
 */

/** 摘录默认上限：单条文本最大字符数 / 摘录整体最大字符数。 */
export const EXCERPT_CAPS = { message: 1500, total: 12000 } as const;

/** 一轮摘录：用户发言 + 到下一条 user 之前的助手发言（工具调用已压缩为一行）。 */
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

/** 超过上限的文本截断并追加省略号。 */
function clip(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return text.slice(0, cap) + "…";
}

/** 从 content 提取文本：字符串直接用；数组取 text 部件，toolCall 按名称计数压缩为一行。 */
function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  const toolCounts = new Map<string, number>();
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: unknown; text?: unknown; name?: unknown };
    if (p.type === "text" && typeof p.text === "string") {
      texts.push(p.text);
    } else if (p.type === "toolCall" && typeof p.name === "string") {
      toolCounts.set(p.name, (toolCounts.get(p.name) ?? 0) + 1);
    }
  }
  const parts: string[] = [];
  // 有工具调用才追加「调用 …」一行，放在文本之前
  if (toolCounts.size > 0) {
    const summary = [...toolCounts].map(([name, count]) => `${name} ×${count}`).join("、");
    parts.push(`调用 ${summary}`);
  }
  parts.push(...texts);
  return parts.join("\n");
}

/** 按轮分组全部消息（不截断）：一条 user 开启一轮，其后到下一条 user 之前的 assistant 归入本轮。 */
function collectRounds(messages: ReadonlyArray<ExcerptMessage>): ExcerptRound[] {
  const rounds: ExcerptRound[] = [];
  for (const msg of messages) {
    const role = msg.role;
    if (role === "user") {
      rounds.push({ user: extractContentText(msg.content), assistant: "" });
    } else if (role === "assistant" && rounds.length > 0) {
      const last = rounds[rounds.length - 1];
      const text = extractContentText(msg.content);
      if (text) last.assistant = last.assistant ? `${last.assistant}\n${text}` : text;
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

/** 列出摘录轮：从最近往前取 rounds 轮，返回顺序为旧→新；单条文本按 caps.message 截断。 */
export function listExcerptRounds(
  messages: ReadonlyArray<ExcerptMessage>,
  rounds: number,
  caps?: { message?: number },
): ExcerptRound[] {
  const cap = caps?.message ?? EXCERPT_CAPS.message;
  return takeLastRounds(collectRounds(messages), rounds).map((r) => ({
    user: clip(r.user, cap),
    assistant: clip(r.assistant, cap),
  }));
}

/**
 * 构建带包裹标签的父会话摘录文本。
 * 总量裁剪按轮从最早丢弃：判断基于截断前的原始轮文本（先决定保留哪些轮，再对保留轮做单条截断）。
 */
export function buildContextExcerpt(
  messages: ReadonlyArray<ExcerptMessage>,
  rounds: number,
  caps?: { message?: number; total?: number },
): string {
  const messageCap = caps?.message ?? EXCERPT_CAPS.message;
  const totalCap = caps?.total ?? EXCERPT_CAPS.total;
  const chosen = takeLastRounds(collectRounds(messages), rounds);
  // 总量裁剪：用未截断的原始文本估算总量，超过 totalCap 时从最早一轮开始丢弃
  while (chosen.length > 0) {
    if (renderRounds(chosen).join("\n").length <= totalCap) break;
    chosen.shift();
  }
  if (chosen.length === 0) return "";
  const body = renderRounds(chosen.map((r) => ({ user: clip(r.user, messageCap), assistant: clip(r.assistant, messageCap) }))).join("\n");
  return `<父会话摘录 轮数=${chosen.length}>\n${body}\n</父会话摘录>`;
}

/** 粗略估算摘录文本的 token 数（按每 token 约 1.5 个字符，向上取整）。 */
export function estimateExcerptTokens(text: string): number {
  return Math.ceil(text.length / 1.5);
}
