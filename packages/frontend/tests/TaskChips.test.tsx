import { test, expect, mock, beforeEach } from "bun:test";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import type { AttachmentRef } from "@wa-pi/shared";

// mock 点击分发入口（与附件托盘同一模块），断言文件/图片 chip 的点击参数
const openMock = mock();
mock.module("../src/open-file-preview", () => ({ openFileOrPreview: openMock }));

import { TaskChips } from "../src/components/delegation/TaskChips";

beforeEach(() => {
	openMock.mockClear();
});

test("渲染技能/路径 chip 与附件 chip（图片用缩略图，文件用名称）", () => {
	render(
		<TaskChips
			task="看 #path:src/a.ts"
			sessionId="s1"
			attachments={[
				{ kind: "image", name: "截图.png", path: "/up/1.png", size: 1 },
				{ kind: "file", name: "报告.pdf", path: "/up/2.pdf", size: 1 },
			]}
		/>,
	);
	expect(screen.getByText("#src/a.ts")).toBeTruthy();
	expect(screen.getByAltText("截图.png")).toBeTruthy();
	expect(screen.getByText("报告.pdf")).toBeTruthy();
	cleanup();
});

test("渲染技能 chip（/skill:x → 图标 + 技能名）", () => {
	render(<TaskChips task="用 /skill:tdd 检查" />);
	expect(screen.getByText("tdd")).toBeTruthy();
	cleanup();
});

test("有 sessionId 时图片 chip 渲染缩略图 URL，点击走 openFileOrPreview", () => {
	render(
		<TaskChips
			task=""
			sessionId="s1"
			attachments={[{ kind: "image", name: "截图.png", path: "/up/1.png", size: 1 }]}
		/>,
	);
	const img = screen.getByAltText("截图.png") as HTMLImageElement;
	expect(img.getAttribute("src")).toBe("/file?path=" + encodeURIComponent("/up/1.png"));
	fireEvent.click(img.closest('[class*="chip"]')!);
	expect(openMock).toHaveBeenCalledWith("/up/1.png", "s1", { annotatable: true, edit: true });
	cleanup();
});

test("文件 chip 点击 → openFileOrPreview（与附件托盘同参数口径）", () => {
	render(
		<TaskChips
			task=""
			sessionId="s1"
			attachments={[{ kind: "file", name: "报告.pdf", path: "/up/2.pdf", size: 1 }]}
		/>,
	);
	fireEvent.click(screen.getByText("报告.pdf"));
	expect(openMock).toHaveBeenCalledWith("/up/2.pdf", "s1", { annotatable: false, edit: false });
	cleanup();
});

test("无 sessionId 时文件 chip 不可点击（不触发 openFileOrPreview）", () => {
	render(
		<TaskChips task="" attachments={[{ kind: "file", name: "报告.pdf", path: "/up/2.pdf", size: 1 }]} />,
	);
	fireEvent.click(screen.getByText("报告.pdf"));
	expect(openMock).not.toHaveBeenCalled();
	cleanup();
});

test("无 sessionId 时图片 chip 不渲染 img（回退 image 图标），名称可见", () => {
	// 无 src 的 img 跨浏览器不一致：Firefox 显示 alt 文本与名称重复、Chrome 渲染空盒；
	// 与托盘 AttachmentChip 的条件渲染模式保持一致——只在有 sessionId（可出缩略图）时渲染 img
	render(
		<TaskChips task="" attachments={[{ kind: "image", name: "截图.png", path: "/up/1.png", size: 1 }]} />,
	);
	expect(screen.queryByAltText("截图.png")).toBeNull();
	expect(screen.getByText("截图.png")).toBeTruthy();
	cleanup();
});

test("空任务且无附件 → 返回 null（不渲染占位）", () => {
	const { container } = render(<TaskChips task="" />);
	expect(container.childElementCount).toBe(0);
	cleanup();
});

test("task 为 undefined（历史/异常委派数据缺字段）→ 不崩，渲染空容器", () => {
	// 现场（2026-12-10 用户反馈）：ErrorBoundary 显示
	// "Cannot read properties of undefined (reading 'matchAll')"。
	// 根因：委派卡片的任务文本来自持久化 tool 参数（args.tasks[].task），
	// 旧数据/模型漏字段时 tk.task 是 undefined，直接进 parseExpandedTask(text.matchAll)。
	const { container } = render(<TaskChips task={undefined as unknown as string} />);
	expect(container.childElementCount).toBe(0);
	cleanup();
});

test("task 为 undefined 但带附件 → 仍渲染附件 chip（文本部分按空处理）", () => {
	const { container } = render(
		<TaskChips
			task={undefined as unknown as string}
			attachments={[{ kind: "file", name: "报告.pdf", path: "/up/2.pdf", size: 1 }]}
		/>,
	);
	expect(screen.getByText("报告.pdf")).toBeTruthy();
	expect(container.textContent).toContain("报告.pdf");
	cleanup();
});
