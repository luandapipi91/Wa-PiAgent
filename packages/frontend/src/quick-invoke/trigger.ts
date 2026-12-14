// 触发符检测 + 列表过滤纯函数

import { normalizeTriggerChars } from "./tokens";

export type TriggerType = "agent" | "file" | "skill" | "command";

export interface TriggerResult {
  type: TriggerType;
  query: string;
}

export interface FilterableItem {
  name: string;
  description?: string;
}

/**
 * 检测光标前文本是否包含触发符 @ / # / $。
 * 规则：
 * - @ = 智能体，# = 文件，$ = 技能
 * - 另有 / = 命令触发符；全角触发符（￥＄＠＃／ 等）先归一化为半角再检测（Windows 输入法全角模式兼容）
 * - 触发符必须在行首或空格之后（避免 email@test 误触发）
 * - 触发符后的文本作为过滤关键词
 * - 已存在的 chip token（@[...] / #[...] / $[...]）不触发
 */
export function detectTrigger(text: string): TriggerResult | null {
  // 全角触发符（￥＄＠＃／）先归一化为半角，再走既有检测逻辑
  // （Windows 输入法全角模式插入 U+FFE5，而代码匹配 U+00A5）
  const normalized = normalizeTriggerChars(text);

  // 先移除已存在的 chip token，避免 token 内的触发符干扰检测。
  // 函数式 token（@use-mcp(...) / @im-push-to(ch,ct)）同属 chip：若不移除，
  // chip 尾空格被删/编辑后末尾的 @... 会被误判为「@ 智能体查询词」弹出智能体面板
  const cleaned = normalized
    .replace(/@\[[^\]]+\]/g, " ")
    .replace(/#\[[^\]]+\]/g, " ")
    .replace(/\$\[[^\]]+\]/g, " ")
    .replace(/¥\[[^\]]+\]/g, " ")
    .replace(/@use-mcp\([^)]*\)/g, " ")
    .replace(/@im-push-to\([^)]*\)/g, " ");

  // 检测 @ 智能体触发
  const atMatch = cleaned.match(/(?:^|\s)@([^\s]*)$/);
  if (atMatch) {
    return { type: "agent", query: atMatch[1] };
  }

  // 检测 # 文件触发
  const hashMatch = cleaned.match(/(?:^|\s)#([^\s]*)$/);
  if (hashMatch) {
    return { type: "file", query: hashMatch[1] };
  }

  // 检测 $ / ¥ 技能触发
  const dollarMatch = cleaned.match(/(?:^|\s)[$¥]([^\s]*)$/);
  if (dollarMatch) {
    return { type: "skill", query: dollarMatch[1] };
  }

  // 检测 / 命令触发（必须在行首或空格之后，排除路径中的 /）
  const slashMatch = cleaned.match(/(?:^|\s)\/([^\s]*)$/);
  if (slashMatch) {
    return { type: "command", query: slashMatch[1] };
  }

  return null;
}

/**
 * 按名称模糊匹配过滤列表项（大小写不敏感）。
 * 空查询返回全部。
 */
export function filterItems<T extends FilterableItem>(items: T[], query: string): T[] {
  if (!query) return items;
  const lower = query.toLowerCase();
  return items.filter(item =>
    item.name.toLowerCase().includes(lower) ||
    (item.description?.toLowerCase().includes(lower) ?? false),
  );
}
