// chip token 序列化/反序列化纯函数
// token 格式：智能体 @[名称]，文件 #[相对路径]，技能 $[技能名]，命令 /[命令名]
// 发送时展开：#[path] -> #path，$[name] -> /skill:name（SDK _expandSkillCommand 识别）
// @[名称] 不在 expandTokens 处理——原样保留给主智能体识别（由 systemPrompt 规则触发 delegate）
// /[名称] 不在 expandTokens 处理——原样保留为 /名称 发送给 pi 解析执行

import { iconSvg } from "../components/ui/Icon";
import { AVATAR_ICONS } from "../components/ui/avatar-icons";
import { resolveAgentAvatar } from "../components/ui/AgentAvatar";
import i18n from "../i18n";

/** 智能体 token 正则：匹配 @[非]字符的名称] */
export const AGENT_TOKEN_RE = /@\[([^\]]+)\]/g;
/** 文件 token 正则：匹配 #[非]字符的路径] */
export const FILE_TOKEN_RE = /#\[([^\]]+)\]/g;
/** 技能 token 正则：匹配 $[名称] 或 ¥[名称] */
export const SKILL_TOKEN_RE = /[$¥]\[([^\]]+)\]/g;
/** 命令 token 正则：匹配 /[命令名] */
export const COMMAND_TOKEN_RE = /\/\[([^\]]+)\]/g;
/** 元素 token 正则：匹配 ![路径|起-止行|标签]（预览 inspect 选中的页面元素；行号可缺省为 ![路径||标签]） */
export const ELEMENT_TOKEN_RE = /!\[([^\]]+)\]/g;
/** 元素定位文本正则：expandTokens 展开后的形态（path [line: 起-止] [el: 标签] / path [el: 标签]），
 *  历史消息回显时重新 chip 化用。path 按非空格串匹配（含空格的路径不 chip 化，纯文本兜底）。 */
const ELEMENT_LOCATOR_RE = /^(\S+)(?: \[line: (\d+-\d+)\])? \[el: ([^\]]+)\]$/;

/** IM 推送 token 正则：匹配完整 @im-push-to(ch_xxx,ct_xxx) 标记。
 *  与 automation/prompt-tokens.ts 的 IM_PUSH_TOKEN_RE 保持一致——
 *  那边 import 本文件的 textToHtml，不能反向 import（循环依赖），故此处复制定义。
 *  不带 g 标志：供 textToSegments 的 .test() 用；split 正则另行内联。 */
const IM_PUSH_TOKEN_RE = /@im-push-to\(ch_[a-zA-Z0-9_-]+,ct_[a-zA-Z0-9_-]+\)/;

/** MCP 连接器点名 token 正则：匹配 @use-mcp(serverName)，serverName 仅 [A-Za-z0-9_-]+。
 *  语义：用户点名某 MCP 连接器供本任务使用；expandTokens 不展开（原样发给 kernel），
 *  由 system prompt 常驻段教会 agent 解析（规格 2026-12-14 §5）。
 *  不带 g 标志：供 textToSegments 的 .test() 用；split 正则另行内联。 */
const USE_MCP_TOKEN_RE = /@use-mcp\(([A-Za-z0-9_-]+)\)/;

/**
 * 全角触发符符号 → 半角映射表。
 *
 * 背景：Windows 中文输入法在全角模式下插入的是全角符号（如 ￥ U+FFE5），
 * 而代码里匹配的是半角 U+00A5。该映射把输入法可能产生的全角触发符
 * 统一归一化为代码认识的半角等价物，使 $/¥/￥、@/＠、#/＃、//／ 都能触发对应面板。
 *
 * 刻意只映射这 5 个「触发符符号」：全角字母数字（ＡＢＣ０１２３）和中文标点
 * （（）、「」、［］等）在中文文本里是正常内容，不在此转换，避免改变用户语义。
 */
const FULLWIDTH_TRIGGER_MAP: Record<string, string> = {
  "\uFFE5": "\u00A5", // ￥ (FULLWIDTH YEN SIGN) → ¥ (YEN SIGN)
  "\uFF04": "$", // ＄ (FULLWIDTH DOLLAR SIGN) → $
  "\uFF20": "@", // ＠ (FULLWIDTH COMMERCIAL AT) → @
  "\uFF03": "#", // ＃ (FULLWIDTH NUMBER SIGN) → #
  "\uFF0F": "/", // ／ (FULLWIDTH SOLIDUS) → /
};

/**
 * 把全角触发符符号归一化为半角。
 *
 * 只在「检测/发送路径」入口调用，显示路径（textToSegments/textToHtml）不调用：
 * 输入框所见即所得（用户原文在发送前不被改写），发送时才做归一化/展开变换。
 */
export function normalizeTriggerChars(text: string): string {
  return text.replace(
    /[\uFFE5\uFF04\uFF20\uFF03\uFF0F]/g,
    (ch) => FULLWIDTH_TRIGGER_MAP[ch],
  );
}

/** segment 类型 */
export type Segment =
  | { type: "text"; value: string }
  | { type: "agent"; value: string }
  | { type: "file"; value: string }
  | { type: "skill"; value: string }
  | { type: "command"; value: string }
  | { type: "element"; value: string }
  | { type: "im"; value: string }
  | { type: "mcp-server"; value: string };

// ── 元素 token（预览 inspect 选中元素）──
// payload 格式：路径|起-止行|标签（行号缺省时空串：路径||标签）。
// 已知限制：路径含 | 或 ] 会破坏解析（罕见，与既有 token 的 ] 限制一致）。

export interface ElementRef {
  path: string;
  startLine: number | null;
  endLine: number | null;
  elLabel: string;
}

/** 组装元素 token 文本（![路径|起-止行|标签]），行号缺失时 lines 段为空 */
export function formatElementToken(ref: ElementRef): string {
  const lines =
    ref.startLine == null
      ? ""
      : `${ref.startLine}-${ref.endLine ?? ref.startLine}`;
  return `![${ref.path}|${lines}|${ref.elLabel}]`;
}

/** 解析元素 token payload；格式不符返回 null */
export function parseElementPayload(
  value: string,
): { path: string; lines: string; elLabel: string } | null {
  const parts = value.split("|");
  if (parts.length !== 3 || !parts[0] || !parts[2]) return null;
  return { path: parts[0], lines: parts[1], elLabel: parts[2] };
}

/**
 * 发送时把 chip token 展开为纯文本引用标记。
 * #[packages/App.tsx] -> #packages/App.tsx
 * $[brainstorming] -> /skill:brainstorming（后面必须跟空格，SDK 用空格分隔技能名和参数）
 *
 * @[名称] 不在此展开——原样保留给主智能体识别。
 *
 * 技能展开为 /skill:name 格式，由 SDK 的 _expandSkillCommand 识别后
 * 内联展开为 <skill name="..." location="...">完整 SKILL.md 内容</skill> XML 块。
 */
export function expandTokens(text: string): string {
  return normalizeTriggerChars(text)
    .replace(FILE_TOKEN_RE, (_m, p1) =>
      // 统一带 path: 锚：展开形态恒为 #path:xxx（拖拽的 #[path:/abs] 已带前缀不重复），
      // 排队队列面板的 chip 还原只认 #path: 锚（零误判，纯数字文件夹名 #path:2024 也支持）。
      p1.startsWith("path:") ? `#${p1}` : `#path:${p1}`,
    )
    .replace(SKILL_TOKEN_RE, "/skill:$1 ") // 末尾空格：SDK _expandSkillCommand 用空格分隔技能名和参数
    .replace(COMMAND_TOKEN_RE, "/$1 ") // 命令 chip 展开为 /命令名 ，pi 识别为斜杠命令
    .replace(ELEMENT_TOKEN_RE, (_m, p1) => {
      // 元素 chip 展开为定位文本：path [line: 起-止] [el: 标签]（无行号省略 line 段）
      const p = parseElementPayload(p1);
      if (!p) return _m;
      return `${p.path}${p.lines ? ` [line: ${p.lines}]` : ""} [el: ${p.elLabel}]`;
    });
}

// 智能体名称 -> 头像/颜色/显示名 全局注册表，供 textToHtml 渲染 chip 时使用。
// 对内置 subagent：name 是英文 type name（如 "Plan"，用于 token @[Plan]），
// displayName 是中文（如"规划子智能体"，用于 chip 显示文本）。
const agentMetaLookup = new Map<
  string,
  { avatar?: string; avatarColor?: string; displayName?: string }
>();

/** 注册智能体头像信息，供 chip 渲染时查找。displayName 用于 token 名与显示名不一致的场景（内置 subagent）。 */
export function registerAgentMeta(
  name: string,
  meta: { avatar?: string; avatarColor?: string; displayName?: string },
) {
  agentMetaLookup.set(name, meta);
}

/** 清除所有已注册的智能体头像信息（测试用） */
export function clearAgentMeta() {
  agentMetaLookup.clear();
}

// IM 联系人 id -> 显示信息 全局注册表，供 textToHtml 渲染 chip-im 时查找。
// 数据源：contacts store 的 loadContacts/renameContact 批量注册
// + ComposerInput 选中联系人时单个注册。未注册（已删除/未加载）→ chip-im-invalid 灰化。
const contactMetaLookup = new Map<
  string,
  { label: string; kind?: "person" | "group" }
>();

/** 注册 IM 联系人显示信息（label 为备注名或 id 截断，由调用方构造），供 chip-im 渲染查找 */
export function registerContactMeta(
  contactId: string,
  meta: { label: string; kind?: "person" | "group" },
) {
  contactMetaLookup.set(contactId, meta);
}

/** 清除所有已注册的联系人显示信息（测试用） */
export function clearContactMeta() {
  contactMetaLookup.clear();
}

// chip 内联样式注入
let chipStyleInjected = false;

/** 确保 chip 样式已注入到 document.head（多次调用安全，只注入一次） */
export function ensureChipStyles() {
  if (chipStyleInjected || typeof document === "undefined") return;
  chipStyleInjected = true;
  const style = document.createElement("style");
  style.textContent = `
    .chip {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 2px 7px;
      border-radius: 6px;
      font-size: 0.85em;
      font-weight: 500;
      margin: 0 1px;
      vertical-align: baseline;
      user-select: all;
      /* chip 是一个不可分割的视觉整体：必须整体换行，绝不在内部断开。
         气泡容器带 overflow-wrap:anywhere（防超长 URL 撑破气泡），它会穿透到
         chip 内部把 #wiring-diagram.html 在连字符处断成两行——这里显式关掉。 */
      white-space: nowrap;
      overflow-wrap: normal;
      word-break: keep-all;
      max-width: 100%;
      flex: 0 0 auto;
    }
    .chip-agent {
      background-color: var(--accent-soft, #EEEEFF);
      color: var(--accent, #5B5BD6);
      border: 1px solid var(--accent-soft, #EEEEFF);
    }
    .chip-agent-avatar svg { width: 15px; height: 15px; display: block; }
    .chip-agent-avatar {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
      border-radius: 3px;
      font-size: 10px;
      flex-shrink: 0;
    }
    .chip-file {
      background-color: var(--success-soft);
      color: var(--success);
      border: 1px solid var(--success-soft);
    }
    .chip-attachment {
      background-color: var(--info-soft, var(--accent-soft));
      color: var(--info, var(--accent));
      border: 1px solid var(--info-soft, var(--accent-soft));
    }
    /* 图片附件 chip 内的缩略图（与委派卡片 TaskChips 同 32px）：innerHTML 注入路径用，
       不走 Tailwind 扫描 */
    .chip-attachment-thumb {
      width: 32px;
      height: 32px;
      object-fit: cover;
      border-radius: 4px;
      display: block;
      flex-shrink: 0;
    }
    /* 带缩略图的附件 chip：32px 图比正文行高得多，baseline 对齐会把 chip 整体往上顶、
       正文贴到 chip 底部（实测偏 11px）；按 middle 让 chip 与正文文字竖直居中 */
    .chip-attachment-image {
      vertical-align: middle;
    }
    /* 缩略图加载失败（文件被删等）：src 换成 1×1 透明像素后，用 mask 画默认图片图标，
       颜色随主题（与输入框 AttachmentChip 的回退图标同形） */
    .chip-attachment-thumb-broken {
      background-color: var(--text-tertiary, #a1a1a6);
      -webkit-mask: url("data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='3.5' y='5' width='17' height='14' rx='2'/%3E%3Ccircle cx='9' cy='10' r='1.6'/%3E%3Cpath d='M4.5 17.5l4.5-4.5 3 3 3.5-3.5 4 4'/%3E%3C/svg%3E") center / 18px 18px no-repeat;
      mask: url("data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='3.5' y='5' width='17' height='14' rx='2'/%3E%3Ccircle cx='9' cy='10' r='1.6'/%3E%3Cpath d='M4.5 17.5l4.5-4.5 3 3 3.5-3.5 4 4'/%3E%3C/svg%3E") center / 18px 18px no-repeat;
    }
    .chip-skill {
      background-color: var(--accent-soft);
      color: var(--accent);
      border: 1px solid var(--accent-soft);
    }
    .chip-command {
      background-color: var(--warning-soft);
      color: var(--warning);
      border: 1px solid var(--warning-soft);
    }
    .chip-element {
      background-color: var(--info-soft, var(--accent-soft));
      color: var(--info, var(--accent));
      border: 1px solid var(--info-soft, var(--accent-soft));
    }
    .chip-im {
      background-color: var(--success-soft);
      color: var(--success);
      border: 1px solid var(--success-soft);
    }
    .chip-im-invalid {
      opacity: 0.6;
      text-decoration: line-through;
    }
    .chip-mcp {
      background-color: var(--danger-soft);
      color: var(--danger);
      border: 1px solid var(--danger-soft);
    }
    [contenteditable][data-placeholder]:empty::before {
      content: attr(data-placeholder);
      color: var(--text-tertiary, #A1A1A6);
      pointer-events: none;
    }
  `;
  document.head.appendChild(style);
}

/** 转义 HTML 特殊字符，防止 XSS */
export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 把纯文本（含 token）拆分为 segment 数组，供渲染和序列化使用。
 *
 * 注意：必须只用一个外层捕获组构造 split 正则。如果直接把
 * AGENT_TOKEN_RE / FILE_TOKEN_RE / SKILL_TOKEN_RE 的源（含内层捕获组）拼进 split 正则，
 * String.split 会把内层捕获组（名称/路径本身）和未匹配分支的 undefined
 * 也插入结果数组，破坏 segment 划分。
 */
export function textToSegments(text: string): Segment[] {
  // 快速路径：文本不含任何 token 特征（@im-push-to( / @use-mcp( / @[ / #[ / $[ / ¥[ / ![ / /[ / [el: ）
  // 时不可能切出非 text 段，直接返回单段。
  // 必要性：combined 的 element 分支含无界薾心量词 \\S+，对无空格超长串（如 base64）
  // 会灾难性回溯——实测 54 万字符耗时 115s（O(n²)），前端主线程被完全卡死。
  if (!/@im-push-to\(|@use-mcp\(|@\[|#\[|[$¥]\[|\/\[|!\[|\[el: /.test(text)) {
    return [{ type: "text", value: text }];
  }
  const combined =
    /(@im-push-to\(ch_[a-zA-Z0-9_-]+,ct_[a-zA-Z0-9_-]+\)|@use-mcp\([A-Za-z0-9_-]+\)|@\[[^\]]+\]|#\[[^\]]+\]|[$¥]\[[^\]]+\]|\/\[[^\]]+\]|!\[[^\]]+\]|\S+ (?:\[line: \d+-\d+\] )?\[el: [^\]]+\])/g;
  const parts = text.split(combined).filter((p) => p !== "");
  const segs: Segment[] = [];
  for (const part of parts) {
    if (IM_PUSH_TOKEN_RE.test(part)) {
      segs.push({ type: "im", value: part });
      continue;
    }
    const useMcpMatch = part.match(USE_MCP_TOKEN_RE);
    if (useMcpMatch) {
      segs.push({ type: "mcp-server", value: useMcpMatch[1] });
      continue;
    }
    const elementMatch = part.match(/^!\[([^\]]+)\]$/);
    if (elementMatch) {
      segs.push({ type: "element", value: elementMatch[1] });
      continue;
    }
    // 展开后的定位文本（历史消息）：还原为 element payload（路径|起-止行|标签）
    const locatorMatch = part.match(ELEMENT_LOCATOR_RE);
    if (locatorMatch) {
      segs.push({
        type: "element",
        value: `${locatorMatch[1]}|${locatorMatch[2] ?? ""}|${locatorMatch[3]}`,
      });
      continue;
    }
    const agentMatch = part.match(/^@\[([^\]]+)\]$/);
    if (agentMatch) {
      segs.push({ type: "agent", value: agentMatch[1] });
      continue;
    }
    const fileMatch = part.match(/^#\[([^\]]+)\]$/);
    if (fileMatch) {
      segs.push({ type: "file", value: fileMatch[1] });
      continue;
    }
    const skillMatch = part.match(/^[$¥]\[([^\]]+)\]$/);
    if (skillMatch) {
      segs.push({ type: "skill", value: skillMatch[1] });
      continue;
    }
    const commandMatch = part.match(/^\/\[([^\]]+)\]$/);
    if (commandMatch) {
      segs.push({ type: "command", value: commandMatch[1] });
      continue;
    }
    segs.push({ type: "text", value: part });
  }
  return segs;
}

/** segment 数组还原为纯文本 token 字符串 */
export function segmentsToText(segs: Segment[]): string {
  return segs
    .map((s) => {
      if (s.type === "im") return s.value;
      if (s.type === "mcp-server") return `@use-mcp(${s.value})`;
      if (s.type === "agent") return `@[${s.value}]`;
      if (s.type === "file") return `#[${s.value}]`;
      if (s.type === "skill") return `$[${s.value}]`;
      if (s.type === "command") return `/[${s.value}]`;
      if (s.type === "element") return `![${s.value}]`;
      return s.value;
    })
    .join("");
}

/**
 * 把纯文本（含 token）转为 HTML 字符串，chip 渲染为不可编辑的 span。
 * chip 内部含 data-token 属性（原始 token）和显示文本（触发符 + 名称）。
 */
function avatarStyle(color?: string): string {
  if (!color) return "";
  const parts = color.split("-").map((s) => s.trim());
  return parts.length >= 2
    ? `linear-gradient(135deg, ${parts.join(", ")})`
    : color;
}

/**
 * 把纯文本（含 token）转为 HTML 字符串，chip 渲染为不可编辑的 span。
 * chip 内部含 data-token 属性（原始 token）和显示文本（触发符 + 名称）。
 *
 * opts.hideTrigger=true 时 agent chip 显示文本不含 @ 前缀（仅展示名）。
 *   用于历史消息渲染（MessageList）：展示场景不需要看到触发符，更干净。
 *   输入框 ComposerTextarea 默认 false：保留 @ 让用户看到触发符。
 */
export function textToHtml(
  text: string,
  opts?: { hideTrigger?: boolean },
): string {
  const hideTrigger = opts?.hideTrigger ?? false;
  const segs = textToSegments(text);
  return segs
    .map((s) => {
      if (s.type === "im") {
        const token = s.value;
        const contactId = token.match(/ct_[a-zA-Z0-9_-]+/)?.[0] ?? "";
        const meta = contactMetaLookup.get(contactId);
        const cls = meta ? "chip chip-im" : "chip chip-im chip-im-invalid";
        const icon = iconSvg(meta?.kind === "group" ? "users" : "user");
        // 未注册（联系人已删除/未加载）时灰化显示 contactId 原文
        const label = meta?.label ?? contactId;
        return `<span class="${cls}" contenteditable="false" data-token="${escapeHtml(token)}">${icon} ${escapeHtml(i18n.t("sendIm.sendTo"))}${escapeHtml(label)}</span>`;
      }
      if (s.type === "mcp-server") {
        // MCP 连接器点名 chip：plug 图标 + 服务器名，红系描边（与 chip-im 同构）
        const token = `@use-mcp(${s.value})`;
        return `<span class="chip chip-mcp" contenteditable="false" data-token="${escapeHtml(token)}">${iconSvg("plug")} ${escapeHtml(s.value)}</span>`;
      }
      if (s.type === "agent") {
        const token = `@[${s.value}]`;
        const meta = agentMetaLookup.get(s.value);
        // avatar 支持 icon: 前缀/旧 emoji 映射 → 内联 SVG；其余 emoji 原样文本（旧数据兼容）
        const resolved = resolveAgentAvatar(meta?.avatar);
        const avatarInner =
          resolved.type === "icon"
            ? AVATAR_ICONS[resolved.icon]
            : meta?.avatar
              ? escapeHtml(meta.avatar)
              : "";
        const avatarBg =
          resolved.type === "icon"
            ? "var(--surface)"
            : meta
              ? escapeHtml(avatarStyle(meta.avatarColor))
              : "";
        const avatarHtml = meta?.avatar
          ? `<span class="chip-agent-avatar" style="background:${avatarBg}">${avatarInner}</span>`
          : "";
        const trigger = hideTrigger ? "" : "@";
        // 内置 subagent 的 token 用英文 name（与提示词一致），但 chip 显示其中文 displayName（若有注册）
        const display = meta?.displayName ?? s.value;
        // @ 在 avatar 之前（最前面），更符合"@某人"的视觉习惯
        return `<span class="chip chip-agent" contenteditable="false" data-token="${escapeHtml(token)}">${trigger}${avatarHtml}${escapeHtml(display)}</span>`;
      }
      if (s.type === "file") {
        const token = `#[${s.value}]`;
        // 与 element 分支一致：只显示文件名（path: 引用前缀 + 目录部分裁掉），data-token 保留完整路径
        const display =
          s.value
            .replace(/^path:/, "")
            .split(/[\\/]/)
            .pop() || s.value;
        return `<span class="chip chip-file" contenteditable="false" data-token="${escapeHtml(token)}">#${escapeHtml(display)}</span>`;
      }
      if (s.type === "skill") {
        const token = `$[${s.value}]`;
        // 用闪电 SVG 图标替代触发符 $（输入框和历史回显都显示图标，更直观）
        return `<span class="chip chip-skill" contenteditable="false" data-token="${escapeHtml(token)}">${iconSvg("bolt")} ${escapeHtml(s.value)}</span>`;
      }
      if (s.type === "command") {
        const token = `/[${s.value}]`;
        return `<span class="chip chip-command" contenteditable="false" data-token="${escapeHtml(token)}">/${escapeHtml(s.value)}</span>`;
      }
      if (s.type === "element") {
        const token = `![${s.value}]`;
        const p = parseElementPayload(s.value);
        // 展示标签：文件名[:起始行] <标签>；payload 损坏时原样显示
        const label = p
          ? `${p.path.split(/[\\/]/).pop() ?? p.path}${p.lines ? `:${p.lines.split("-")[0]}` : ""} <${p.elLabel}>`
          : s.value;
        return `<span class="chip chip-element" contenteditable="false" data-token="${escapeHtml(token)}">${iconSvg("element")} ${escapeHtml(label)}</span>`;
      }
      // 先 escapeHtml 防注入，再把换行转为 <br>（在转义之后做，
      // 这样 <br> 的尖括号是我们生成的、不会被二次转义）。
      // 用户在 contenteditable 里换行产生 \n，渲染为历史消息时必须保留可见换行。
      return escapeHtml(s.value).replace(/\n/g, "<br>");
    })
    .join("");
}

/**
 * 把 expandTokens 展开产物的 file 锚（#path:xxx）还原为 token 原文形态（#[path:xxx]）。
 * 供所有展示场景统一复用：排队队列面板（expandedTextToHtml）、聊天窗用户消息回显
 * （MessageList displayText 链路）。零误判：#path: 锚只由 expandTokens 产生，纯数字
 * 文件夹名（#path:2024）、无扩展名目录都支持；裸 #词（#docs、#1、# 标题）不猜——
 * 文件引用请走 #[x] token（展开后自动带锚）。已知边界：路径含空格时 \S+ 截断
 * （与 expandTokens 展开不转义空格的既有边界一致）。
 */
export function restoreFilePathTokens(text?: string): string {
  // 消息文本来自持久化数据，历史/异常数据可能缺字段（undefined）：直接 replace 会抛
  // "Cannot read properties of undefined"（2026-12-10 同类事故），非字符串按空文本处理。
  if (typeof text !== "string") return "";
  return text.replace(/#path:(\S+)/g, "#[path:$1]");
}

/** 引导附件尾段：kernel buildPromptContent 拼的「Attachments:\n[path:a,\npath:b]」
 *  （与 MessageList.stripAttachmentRefs 同款正则，仅匹配末尾，正文中的同形文本零误判） */
const ATTACHMENT_TAIL_RE = /\n\nAttachments:\n\[[\s\S]*?\]$/;

/** 从消息文本的附件尾段提取附件路径列表（无尾段 → 空数组）。
 *  「重新发送」靠它把历史消息（pi 落盘的只留路径）的附件找回。 */
export function parseAttachmentTailPaths(text?: string): string[] {
  // 同上：text 缺失（历史消息）时返回空数组，不抛 undefined.match。
  if (typeof text !== "string") return [];
  const m = text.match(ATTACHMENT_TAIL_RE);
  if (!m) return [];
  return [...m[0].matchAll(/path:([^,\]]+)/g)].map((x) => x[1].trim());
}

/** 附件 chip 的图片缩略图来源：入参为附件路径原文，返回 <img> 可加载的 URL 则渲染为
 *  「缩略图 + 图片N」，返回 undefined（或未传）则维持「附件:文件名」。 */
export interface AttachmentChipOptions {
  thumbnailSrc?: (path: string) => string | undefined;
}

/** 缩略图加载失败（文件被删等）时替换的 1×1 透明像素：浏览器不再画破图图标，
 *  默认图标由 .chip-attachment-thumb-broken 的 CSS mask 画（随主题变色）。 */
const TRANSPARENT_PX =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

let thumbFallbackBound = false;

/** 缩略图 <img> 的 error 兜底：error 不冒泡、chip 又是 innerHTML 注入（拿不到 React onError），
 *  故在 document 捕获阶段统一监听；命中 .chip-attachment-thumb 则换透明像素 + broken 类。
 *  由 attachmentPathsToHtml 产出缩略图时确保绑定（幂等，只绑一次）。 */
function ensureAttachmentThumbFallback(): void {
  if (thumbFallbackBound || typeof document === "undefined") return;
  thumbFallbackBound = true;
  document.addEventListener(
    "error",
    (e) => {
      const img = e.target as HTMLImageElement | null;
      if (!(img instanceof HTMLImageElement)) return;
      if (!img.classList.contains("chip-attachment-thumb")) return;
      if (img.classList.contains("chip-attachment-thumb-broken")) return;
      img.classList.add("chip-attachment-thumb-broken");
      img.src = TRANSPARENT_PX;
    },
    true,
  );
}

/** 由附件路径生成「附件:文件名」chip HTML（排队区 steering/followUp + 聊天窗用户消息同款）；
 *  传 thumbnailSrc 且返回 URL 的附件渲染为「缩略图 + 图片N」：N 为本条消息内图片按出现
 *  顺序的 1-based 编号（只数图片），文件名不进标签、只放 title（与输入框 AttachmentChip 同款）。 */
export function attachmentPathsToHtml(
  paths: string[],
  opts?: AttachmentChipOptions,
): string {
  let imageNo = 0;
  if (opts?.thumbnailSrc) ensureAttachmentThumbFallback();
  return paths
    .map((p) => {
      const name = p.split(/[\\/]/).pop() || p;
      const src = opts?.thumbnailSrc?.(p);
      const token = escapeHtml(`path:${p}`);
      if (!src) {
        return `<span class="chip chip-attachment" contenteditable="false" data-token="${token}">${escapeHtml(`附件:${name}`)}</span>`;
      }
      imageNo += 1;
      return `<span class="chip chip-attachment chip-attachment-image" contenteditable="false" data-token="${token}" title="${escapeHtml(name)}"><img class="chip-attachment-thumb" src="${escapeHtml(src)}" alt="" draggable="false">图片${imageNo}</span>`;
    })
    .join(" ");
}

/** 把引导附件尾段渲染为「附件:文件名」chip 列表（排队区 steering/followUp + 聊天窗用户消息）。
 *  [path:x] 无 # 前缀，textToHtml 不识别（会落纯文本分支）；此处先提取尾段生成 chip HTML，
 *  正文剥掉尾段。返回剥尾段后的正文与 chip HTML（无尾段时 html 为空串）。 */
export function renderAttachmentTail(
  text: string,
  opts?: AttachmentChipOptions,
): {
  body: string;
  html: string;
} {
  const m = text.match(ATTACHMENT_TAIL_RE);
  if (!m || m.index === undefined) return { body: text, html: "" };
  return {
    body: text.slice(0, m.index),
    html: attachmentPathsToHtml(parseAttachmentTailPaths(text), opts),
  };
}

/** 已知命令白名单还原（排队区/聊天窗共享）：命令 chip 发送后经 expandTokens 展开为
 *  /cmd 纯文本（无锚），展示侧按已知命令名单还原为 /[cmd] token 渲染 chip。
 *  零误判约束：/cmd 必须独立成词（前导行首/空白，后随空白/行尾/中英标点），
 *  同前缀词（/goalxyz）与白名单外斜杠文本不猜。known 为空时原样返回。 */
export function restoreKnownCommands(
  text: string,
  known?: ReadonlySet<string>,
): string {
  if (!known || known.size === 0) return text;
  const alt = [...known]
    .map((c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return text.replace(
    new RegExp(`(^|\\s)/(${alt})(?=$|[\\s，。；！？、）」])`, "g"),
    (_m: string, pre: string, cmd: string) => `${pre}/[${cmd}] `,
  );
}

/**
 * 把 expandTokens 展开后形态的文本渲染为 chip HTML（展示场景，如排队队列面板）。
 *
 * 排队队列（SessionView 顶部队列面板）/kernel queue_update 回传的都是 expandTokens
 * 展开后的纯文本（$[x]→/skill:x 、#[x]→#path:xxx），而 textToHtml 只识别 token 原文
 * 形态，直接渲染会把 token 原文当普通文本显示。本函数先还原再渲染：
 * - /skill:name → $[name]（knownSkills 过滤，防任意 /skill:xxx 文本误判，约束与
 *   MessageList.formatSkillBlocks 一致）
 * - #path:xxx → #[path:xxx]（复用 restoreFilePathTokens，聊天窗同款还原）
 * - @[agent] 与 element 展开形态（path [line: a-b] [el: x]）textToHtml 原生支持，
 *   无需还原；命令 chip 展开形态 /cmd 经 knownCommands 白名单还原（无清单则保持原样）。
 */
export function expandedTextToHtml(
  text: string,
  opts?: {
    knownSkills?: ReadonlySet<string>;
    knownCommands?: ReadonlySet<string>;
    hideTrigger?: boolean;
    /** 附件尾段图片缩略图来源，透传 renderAttachmentTail */
    thumbnailSrc?: AttachmentChipOptions["thumbnailSrc"];
  },
): string {
  // 引导附件尾段先提取 chip 化（[path:x] 无 # 前缀，textToHtml 不识别）
  const { body, html: attachmentHtml } = renderAttachmentTail(text, {
    thumbnailSrc: opts?.thumbnailSrc,
  });
  const restored = restoreFilePathTokens(
    restoreKnownCommands(
      body.replace(/\/skill:([^\s/]+)\s*/g, (m, name: string) =>
        opts?.knownSkills?.has(name) ? `$[${name}] ` : m,
      ),
      opts?.knownCommands,
    ),
  );
  const base = textToHtml(restored, { hideTrigger: opts?.hideTrigger });
  if (!attachmentHtml) return base;
  // 附件 chip 接在正文后（尾段本就在消息末尾）
  return base ? `${base} ${attachmentHtml}` : attachmentHtml;
}

// ── 复制语义保留：选中 DOM → token 文本 ──

/** contenteditable 中视为块级的标签（换行分隔） */
const COPY_BLOCK_TAGS = new Set([
  "DIV",
  "P",
  "BR",
  "LI",
  "TR",
  "BLOCKQUOTE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "PRE",
]);

/** 把元素子树序列化为 token 文本：chip（data-token）取 token 原文，
 *  文本节点取 textContent，块元素转 \n（与 ComposerTextarea.extractText 同规则）。 */
function nodeToTokenText(root: HTMLElement): string {
  let result = "";
  const childNodes = Array.from(root.childNodes);
  for (let idx = 0; idx < childNodes.length; idx++) {
    const node = childNodes[idx];
    if (node.nodeType === Node.TEXT_NODE) {
      result += node.textContent ?? "";
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const elem = node as HTMLElement;
      const token = elem.getAttribute("data-token");
      if (token) {
        result += token;
      } else if (elem.tagName === "BR") {
        result += "\n";
      } else {
        const isBlock = COPY_BLOCK_TAGS.has(elem.tagName);
        if (isBlock && result.length > 0 && !result.endsWith("\n")) {
          const prev = childNodes[idx - 1];
          const prevIsChip =
            prev?.nodeType === Node.ELEMENT_NODE &&
            !!(prev as HTMLElement).getAttribute("data-token");
          if (!prevIsChip) result += "\n";
        }
        result += nodeToTokenText(elem);
      }
    }
  }
  return result;
}

/** 把 contenteditable 的选中区域（Range）序列化为 token 文本——复制时写入剪贴板，
 *  保证粘贴到任意输入框后 token 语义不丢（粘贴端 textToHtml/toPromptHtml 自动重渲染成 chip）。
 *  兼容 user-select:all 的原子选区：range 落在单个 chip 内部时扩展到整个 chip。 */
export function selectionToTokenText(range: Range): string {
  const startEl =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as HTMLElement)
      : ((range.startContainer.parentElement as HTMLElement | null) ??
        undefined);
  const endEl =
    range.endContainer.nodeType === Node.ELEMENT_NODE
      ? (range.endContainer as HTMLElement)
      : ((range.endContainer.parentElement as HTMLElement | null) ?? undefined);
  const startChip = startEl?.closest?.("[data-token]") as HTMLElement | null;
  const endChip = endEl?.closest?.("[data-token]") as HTMLElement | null;
  // 原子选区：起点终点都在同一 chip 内 → 输出整个 token（点击 chip 全选后复制）
  if (startChip && startChip === endChip)
    return startChip.getAttribute("data-token") ?? "";
  // 通用：克隆 range 内容到临时容器，按节点规则序列化
  const frag = range.cloneContents();
  const tmp = document.createElement("div");
  tmp.appendChild(frag);
  return nodeToTokenText(tmp);
}

/** Range 选区是否触及 chip（data-token 元素）：展示区复制拦截的判定依据——
 *  含 chip 的选区复制时改写剪贴板为 token 原文（粘贴回输入框可还原 chip）；
 *  纯文本选区返回 false，放行浏览器默认复制（保留 markdown 渲染形态） */
export function rangeHasToken(range: Range): boolean {
  const at = (node: Node | null) =>
    (node instanceof Element ? node : node?.parentElement)?.closest?.(
      "[data-token]",
    );
  if (at(range.startContainer) || at(range.endContainer)) return true;
  // 选区横跨多个节点：克隆内容检查中间是否夹着 chip
  const holder = document.createElement("div");
  holder.appendChild(range.cloneContents());
  return !!holder.querySelector("[data-token]");
}
