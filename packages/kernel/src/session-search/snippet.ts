// 会话正文命中片段：命中处前后各约 radius 个码点，折叠空白，尾部截断带省略号。
// 按码点切分（Array.from），不切断代理对（emoji 等）。
export function makeSnippet(text: string, query: string, radius = 60): string {
	const q = query.trim();
	const at = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
	const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

	if (at < 0) {
		const codepoints = Array.from(text);
		const head = collapse(codepoints.slice(0, radius * 2).join(""));
		return codepoints.length > radius * 2 ? `${head}…` : head;
	}

	const before = Array.from(text.slice(0, at));
	const matched = text.slice(at, at + q.length);
	const after = Array.from(text.slice(at + q.length));
	const left = before.slice(Math.max(0, before.length - radius)).join("");
	const right = after.slice(0, radius).join("");
	const suffix = after.length > radius ? "…" : "";
	return collapse(left + matched + right) + suffix;
}
