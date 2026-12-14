// @im-push-to(ch_xxx,ct_xxx) chip 渲染测试：
// chip-im 正常渲染 / 未注册灰化 / expandTokens 原样保留 / segments 往返
import { beforeEach, expect, test } from "bun:test";
import {
	clearContactMeta,
	ensureChipStyles,
	expandTokens,
	formatElementToken,
	parseElementPayload,
	registerContactMeta,
	segmentsToText,
	textToSegments,
	textToHtml,
} from "./tokens";

beforeEach(() => {
	clearContactMeta();
	ensureChipStyles();
});

test("textToSegments 把 @im-push-to 标记解析为 im segment", () => {
	const segs = textToSegments("汇报 @im-push-to(ch_abc,ct_123) 给老板");
	expect(segs).toEqual([
		{ type: "text", value: "汇报 " },
		{ type: "im", value: "@im-push-to(ch_abc,ct_123)" },
		{ type: "text", value: " 给老板" },
	]);
});

test("textToHtml 渲染已注册联系人为 chip-im（含发送给前缀与显示名）", () => {
	registerContactMeta("ct_123", { label: "张三", kind: "person" });
	const html = textToHtml("@im-push-to(ch_abc,ct_123)");
	expect(html).toContain("chip chip-im");
	expect(html).not.toContain("chip-im-invalid");
	expect(html).toContain('data-token="@im-push-to(ch_abc,ct_123)"');
	expect(html).toContain("发送给：");
	expect(html).toContain("张三");
	expect(html).toContain('contenteditable="false"');
});

test("textToHtml 未注册联系人 → chip-im-invalid 灰化显示 contactId", () => {
	const html = textToHtml("@im-push-to(ch_abc,ct_gone)");
	expect(html).toContain("chip-im-invalid");
	expect(html).toContain("ct_gone");
});

test("group 联系人 chip 用 users 图标", () => {
	registerContactMeta("ct_g1", { label: "周报群", kind: "group" });
	const html = textToHtml("@im-push-to(ch_abc,ct_g1)");
	expect(html).toContain("周报群");
	expect(html).toContain("<svg"); // iconSvg("users")
});

test("expandTokens 不展开 @im-push-to（原样保留给 kernel 解析）", () => {
	const text = "做完推送 @im-push-to(ch_abc,ct_123)";
	expect(expandTokens(text)).toBe(text);
});

test("segmentsToText 往返还原 im token", () => {
	const text = "汇报 @im-push-to(ch_abc,ct_123) 完";
	expect(segmentsToText(textToSegments(text))).toBe(text);
});

// ── 元素 token（预览 inspect 选中元素，![路径|起-止行|标签]）──

test("元素 token：textToSegments 解析 + segmentsToText 往返", () => {
	const text = "改这个 ![/proj/dist/index.html|5-7|div.card] 元素";
	const segs = textToSegments(text);
	expect(segs).toEqual([
		{ type: "text", value: "改这个 " },
		{ type: "element", value: "/proj/dist/index.html|5-7|div.card" },
		{ type: "text", value: " 元素" },
	]);
	expect(segmentsToText(segs)).toBe(text);
});

test("元素 token：expandTokens 展开为定位文本（含行号）", () => {
	expect(expandTokens("改 ![/proj/dist/index.html|5-7|div.card] 这里")).toBe(
		"改 /proj/dist/index.html [line: 5-7] [el: div.card] 这里",
	);
});

test("元素 token：无行号省略 line 段", () => {
	expect(expandTokens("![/proj/index.html||p]")).toBe(
		"/proj/index.html [el: p]",
	);
});

test("元素 token：textToHtml 渲染 chip-element（文件名:起始行 <标签>）", () => {
	const html = textToHtml("![/proj/dist/index.html|5-7|div.card]");
	expect(html).toContain("chip chip-element");
	expect(html).toContain('contenteditable="false"');
	expect(html).toContain('data-token="![/proj/dist/index.html|5-7|div.card]"');
	expect(html).toContain("index.html:5 &lt;div.card&gt;");
	expect(html).toContain("<svg"); // iconSvg("element")
});

test("formatElementToken：endLine 缺省用 startLine，行号缺失 lines 段为空", () => {
	expect(
		formatElementToken({ path: "/a/b.html", startLine: 7, endLine: null, elLabel: "img" }),
	).toBe("![/a/b.html|7-7|img]");
	expect(
		formatElementToken({ path: "/a/b.html", startLine: null, endLine: null, elLabel: "p" }),
	).toBe("![/a/b.html||p]");
});

test("parseElementPayload：合法/非法", () => {
	expect(parseElementPayload("/a/b.html|5-7|div")).toEqual({
		path: "/a/b.html",
		lines: "5-7",
		elLabel: "div",
	});
	expect(parseElementPayload("/a/b.html||p")).toEqual({
		path: "/a/b.html",
		lines: "",
		elLabel: "p",
	});
	expect(parseElementPayload("no-separator")).toBeNull();
	expect(parseElementPayload("|1-2|div")).toBeNull(); // 缺 path
	expect(parseElementPayload("/a|1-2|")).toBeNull(); // 缺 elLabel
});

test("定位文本（展开形态）回显时重新 chip 化", () => {
	// expandTokens 的产物在消息列表里应渲染为 chip 而非纯文本
	const sent = expandTokens("改 ![/proj/dist/index.html|5-7|div.card] 这里");
	expect(sent).toBe("改 /proj/dist/index.html [line: 5-7] [el: div.card] 这里");
	const html = textToHtml(sent, { hideTrigger: true });
	expect(html).toContain("chip chip-element");
	expect(html).toContain("index.html:5 &lt;div.card&gt;");
});

test("定位文本无行号形态也 chip 化", () => {
	const html = textToHtml("/proj/index.html [el: p]", { hideTrigger: true });
	expect(html).toContain("chip chip-element");
	expect(html).toContain("index.html &lt;p&gt;");
});

test("textToSegments：定位文本还原为 element segment", () => {
	const segs = textToSegments("改 /proj/index.html [line: 5-7] [el: div] 这里");
	expect(segs).toEqual([
		{ type: "text", value: "改 " },
		{ type: "element", value: "/proj/index.html|5-7|div" },
		{ type: "text", value: " 这里" },
	]);
});

// ── MCP 连接器点名 token（@use-mcp(serverName)）──

// 语义：用户点名某 MCP 连接器供本任务使用；expandTokens 不展开（原样发给 kernel），
// 由 system prompt 常驻段教会 agent 解析（规格 2026-12-14 §5）。

test("textToSegments 把 @use-mcp 标记解析为 mcp-server 段并捕获服务器名", () => {
	const segs = textToSegments("看看 @use-mcp(yunxiao) 的工具");
	expect(segs).toEqual([
		{ type: "text", value: "看看 " },
		{ type: "mcp-server", value: "yunxiao" },
		{ type: "text", value: " 的工具" },
	]);
});

test("textToHtml 渲染 chip-mcp（不可编辑 span，data-token 保留原文）", () => {
	const html = textToHtml("@use-mcp(dbx)");
	expect(html).toContain("chip chip-mcp");
	expect(html).toContain('contenteditable="false"');
	expect(html).toContain('data-token="@use-mcp(dbx)"');
	expect(html).toContain("dbx");
});

test("expandTokens 不展开 @use-mcp（原样保留给 kernel）", () => {
	const text = "用 @use-mcp(yunxiao) 完成构建";
	expect(expandTokens(text)).toBe(text);
});

test("segmentsToText 往返还原 mcp-server token", () => {
	const text = "看看 @use-mcp(yunxiao) 的工具";
	expect(segmentsToText(textToSegments(text))).toBe(text);
});

test("混排：@[agent] / @use-mcp / @im-push-to 三种 token 互不误吞", () => {
	const text = "@[Explore] 和 @use-mcp(dbx) 以及 @im-push-to(ch_1,ct_2)";
	expect(textToSegments(text)).toEqual([
		{ type: "agent", value: "Explore" },
		{ type: "text", value: " 和 " },
		{ type: "mcp-server", value: "dbx" },
		{ type: "text", value: " 以及 " },
		{ type: "im", value: "@im-push-to(ch_1,ct_2)" },
	]);
	// 三种 token 均不展开：混排后原样保留
	expect(expandTokens(text)).toBe(text);
});

// 边界锁定：serverName 仅 [A-Za-z0-9_-]+，大小写敏感（审查建议：防正则改动引入回归）
test("@use-mcp 边界：空 serverName / 大写关键字 / 大写连字符 serverName", () => {
	// 空 serverName：不匹配，整段纯文本
	expect(textToSegments("@use-mcp()")).toEqual([{ type: "text", value: "@use-mcp()" }]);
	// 关键字大小写敏感：@Use-MCP 不识别
	expect(textToSegments("@Use-MCP(dbx)")).toEqual([
		{ type: "text", value: "@Use-MCP(dbx)" },
	]);
	// serverName 允许大写/连字符/下划线：正常捕获
	expect(textToSegments("@use-mcp(My-Server_1)")).toEqual([
		{ type: "mcp-server", value: "My-Server_1" },
	]);
});

// 回归：chip 必须是不可分割的整体。用户气泡容器带 overflow-wrap:anywhere（防超长 URL
// 撑破气泡），该属性会穿透进 chip 内部，把 #wiring-diagram.html 在连字符处断成两行
// （用户反馈：文件 chip 标签换行了）。.chip 必须显式关掉内部折行。
test("chip 样式禁止内部折行（white-space:nowrap + overflow-wrap:normal）", () => {
	// ensureChipStyles 是幂等的（beforeEach 已注入）；直接读注入后的样式表内容
	const css = Array.from(document.querySelectorAll("style"))
		.map((s) => s.textContent ?? "")
		.join("\n");
	const block = css.slice(css.indexOf(".chip {"), css.indexOf(".chip-agent {"));
	expect(block).toContain("white-space: nowrap");
	expect(block).toContain("overflow-wrap: normal");
	expect(block).toContain("word-break: keep-all");
});
