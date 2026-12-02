/**
 * 中间截断：保留文本头尾、中间以「…」衔接（区别于 CSS truncate 的尾部截断）。
 *
 * 用于模型选择面板的「厂商/modelId」label：超长时头部识别厂商、尾部识别具体型号，
 * 两头都比只留头部可辨识（如「DeepSeek/d…v3.2-exp」仍能认出厂商和版本）。
 * 显示侧仍保留 CSS truncate 兜底（容器极窄时字符截断挡不住的溢出）。
 *
 * @param text 原文
 * @param max 显示上限（字符数，含省略号）；text ≤ max 时原样返回
 */
export function truncateMiddle(text: string, max: number): string {
	if (text.length <= max) return text;
	if (max <= 1) return "…";
	const keep = max - 1; // 1 字符让位给省略号
	const headLen = Math.ceil(keep / 2);
	const tailLen = keep - headLen;
	return `${text.slice(0, headLen)}…${tailLen > 0 ? text.slice(-tailLen) : ""}`;
}

/** 模型选择面板项的 label 显示上限（字符数）。「厂商/modelId」超过此长度才中间截断，
 *  常见真实模型名（≤32 字符）完整显示；超长的头 16 + 尾 15 足够辨识。 */
export const MODEL_LABEL_MAX = 32;
