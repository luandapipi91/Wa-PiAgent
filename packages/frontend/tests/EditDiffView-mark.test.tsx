// 行内差异高亮（<mark>）的主题化回归测试。
// 背景：原实现给 mark 用的是 `bg-success/30` / `bg-danger/30`，但 Tailwind 3 对
// `var(--success)` 这类颜色不支持 `/opacity` 修饰符，类根本不会生成 → <mark> 退回
// 浏览器默认的黄底，在深色主题（如像素）上黄块+浅字看不清。
// 因此改为语义类名，背景色由 styles.css 用 color-mix 基于主题 token 生成。
import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import {
	EditDiffView,
	type DiffLine,
} from "../src/components/blocks/EditDiffView";

// 一删一增的单行替换 → buildHighlights 会给两行都打词级高亮
const replaceRows: DiffLine[] = [
	{ kind: "ctx", oldNo: 1, newNo: 1, text: "keep" },
	{ kind: "del", oldNo: 2, newNo: null, text: "a = 1" },
	{ kind: "add", oldNo: null, newNo: 2, text: "a = 2" },
];

test("单行替换的 mark 带语义类名，不依赖 Tailwind 透明度类", () => {
	const { container } = render(<EditDiffView rows={replaceRows} />);
	const marks = container.querySelectorAll("mark");
	expect(marks.length).toBe(2);

	const delMark = marks[0];
	const addMark = marks[1];
	expect(delMark.className).toContain("diff-mark");
	expect(delMark.className).toContain("diff-mark-del");
	expect(addMark.className).toContain("diff-mark");
	expect(addMark.className).toContain("diff-mark-add");

	// 词级高亮只标变化段
	expect(delMark.textContent).toBe("1");
	expect(addMark.textContent).toBe("2");

	// 禁止回退到旧写法：这些类不会生成 CSS，等于把 mark 交给浏览器默认黄底
	for (const mark of marks) {
		expect(mark.className).not.toContain("bg-success/30");
		expect(mark.className).not.toContain("bg-danger/30");
	}
});

test("整行增删没有词级高亮（不生成 mark）", () => {
	const rows: DiffLine[] = [
		{ kind: "del", oldNo: 1, newNo: null, text: "old line" },
		{ kind: "del", oldNo: 2, newNo: null, text: "old line 2" },
		{ kind: "add", oldNo: null, newNo: 1, text: "new line" },
		{ kind: "add", oldNo: null, newNo: 2, text: "new line 2" },
	];
	render(<EditDiffView rows={rows} />);
	expect(document.querySelectorAll("mark").length).toBe(0);});
