/**
 * 展开后的任务文本 → 段落解析（纯函数，无 DOM 依赖）。
 *
 * expandTokens（见 ./tokens.ts）发送时把 chip token 展开为纯文本引用标记：
 *   $[技能名]  → /skill:技能名（后跟空格）
 *   #[路径]    → #path:路径
 * 本模块把该展开形态解析回段落，供只读 chip 渲染（TaskChips）复用：
 * 技能/路径段渲染为 chip，其余按原样文本展示。
 */

/** 展开任务文本段落：text=普通文本；skill=/skill:x 中的技能名；path=#path:x 中的路径 */
export type ExpandedTaskSegment =
	| { type: "text"; value: string }
	| { type: "skill"; value: string }
	| { type: "path"; value: string };

// 展开形态锚（与 expandTokens 产物一一对应）。\S+ 与既有边界一致：
// 展开时不转义空格，路径含空格时在此截断（见 restoreFilePathTokens 同款注释）。
const SEGMENT_RE = /\/skill:(\S+)|#path:(\S+)/g;

/**
 * 解析展开后的任务文本为段落序列。无匹配 → 单个 text 段；空串 → 空数组。
 */
export function parseExpandedTask(text: string): ExpandedTaskSegment[] {
	const segs: ExpandedTaskSegment[] = [];
	let last = 0;
	for (const m of text.matchAll(SEGMENT_RE)) {
		if (m.index > last) segs.push({ type: "text", value: text.slice(last, m.index) });
		if (m[1] != null) segs.push({ type: "skill", value: m[1] });
		else segs.push({ type: "path", value: m[2]! });
		last = m.index + m[0].length;
	}
	if (last < text.length) segs.push({ type: "text", value: text.slice(last) });
	return segs;
}
