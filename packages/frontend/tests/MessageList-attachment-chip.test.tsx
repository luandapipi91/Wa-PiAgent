// 用户消息附件 chip（「附件:文件名」）点击行为：
// 图片/视频 → 媒体画廊（MediaPreviewModal）；其余文件 → 文件预览（FilePreviewModal）。
// 两处 chip 来源同一条渲染路径：pi 落盘的 Attachments 尾段、乐观占位的本地附件引用。
import { test, expect, beforeEach, afterEach, mock } from "bun:test";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { MessageRow } from "../src/components/MessageList";
import { useSessionStore } from "../src/store/session";
import { useProjectsStore } from "../src/store/projects";

const SID = "s1";

// 消息行组件会走 api-client（复制/导出等），happy-dom 下相对 URL 会抛错：mock 掉
mock.module("../src/api-client", () => ({
	api: {
		get: () => Promise.resolve(null),
		post: () => Promise.resolve({}),
		put: () => Promise.resolve({}),
		del: () => Promise.resolve({}),
	},
}));

/** 最小用户消息行：正文 + 可选本地附件引用 */
function userRow(content: string, attachments?: any[]): any {
	return {
		main: {
			message: { role: "user", content, timestamp: 1 },
			attachments,
		},
		toolResults: new Map(),
	};
}

beforeEach(() => {
	useSessionStore.setState({
		filePreview: null,
		mediaPreview: null,
	} as any);
	useProjectsStore.setState({
		projects: [{ id: "p1", name: "demo", cwd: "/work/demo" } as any],
		sessions: [{ id: SID, projectId: "p1" } as any],
	} as any);
});

afterEach(() => cleanup());

test("点击附件尾段 chip（非图片）→ 打开文件预览", () => {
	render(
		<MessageRow
			row={userRow(
				"看下这个\n\nAttachments:\n[path:/tmp/uploads/pasted-text.txt]",
			)}
			sessionId={SID}
		/>,
	);
	const chip = document.querySelector(".chip-attachment") as HTMLElement;
	expect(chip).toBeTruthy();
	fireEvent.click(chip);
	const st = useSessionStore.getState() as any;
	expect(st.filePreview).toEqual({
		path: "/tmp/uploads/pasted-text.txt",
		sessionId: SID,
	});
	expect(st.mediaPreview).toBeNull();
});

test("点击图片附件 chip → 打开媒体画廊（单媒体，索引 0）", () => {
	render(
		<MessageRow
			row={userRow(
				"看下这个\n\nAttachments:\n[path:/tmp/uploads/shot.png]",
			)}
			sessionId={SID}
		/>,
	);
	const chip = document.querySelector(".chip-attachment") as HTMLElement;
	expect(chip).toBeTruthy();
	fireEvent.click(chip);
	const st = useSessionStore.getState() as any;
	expect(st.filePreview).toBeNull();
	expect(st.mediaPreview?.index).toBe(0);
	expect(st.mediaPreview?.sessionId).toBe(SID);
	expect(st.mediaPreview?.items).toEqual([
		{ src: "/tmp/uploads/shot.png", kind: "image", name: "shot.png" },
	]);
});

test("点击相对路径附件 chip → 按项目 cwd 解析为绝对路径再打开", () => {
	render(
		<MessageRow
			row={userRow("内容\n\nAttachments:\n[path:uploads/plan.pptx]")}
			sessionId={SID}
		/>,
	);
	fireEvent.click(document.querySelector(".chip-attachment") as HTMLElement);
	const st = useSessionStore.getState() as any;
	expect(st.filePreview).toEqual({
		path: "/work/demo/uploads/plan.pptx",
		sessionId: SID,
	});
});

test("乐观占位消息的本地附件引用 chip 同样可点击打开", () => {
	render(
		<MessageRow
			row={userRow("看下这个", [
				{
					kind: "file",
					name: "plan.pptx",
					path: "/tmp/uploads/plan.pptx",
					size: 0,
				},
			])}
			sessionId={SID}
		/>,
	);
	fireEvent.click(document.querySelector(".chip-attachment") as HTMLElement);
	const st = useSessionStore.getState() as any;
	expect(st.filePreview).toEqual({
		path: "/tmp/uploads/plan.pptx",
		sessionId: SID,
	});
});

test("点击气泡内正文文字（非 chip）不触发任何预览", () => {
	render(
		<MessageRow
			row={userRow("看下这个\n\nAttachments:\n[path:/tmp/uploads/a.txt]")}
			sessionId={SID}
		/>,
	);
	const bubble = screen.getByTestId("msg-s1-1");
	fireEvent.click(bubble);
	const st = useSessionStore.getState() as any;
	expect(st.filePreview).toBeNull();
	expect(st.mediaPreview).toBeNull();
});

// ── 图片附件 chip：缩略图 + 「图片:文件名」（thumbnailSrc 回调接入气泡）──

test("图片附件尾段 chip：带 32px 缩略图 + 「图片1」编号（文件名只在 title），点击仍打开媒体画廊", () => {
	render(
		<MessageRow
			row={userRow("看下这个\n\nAttachments:\n[path:/tmp/uploads/shot.png]")}
			sessionId={SID}
		/>,
	);
	const chip = document.querySelector(".chip-attachment") as HTMLElement;
	const img = chip.querySelector("img.chip-attachment-thumb") as HTMLImageElement;
	expect(img).toBeTruthy();
	expect(img.getAttribute("src")).toBe(`/file?path=${encodeURIComponent("/tmp/uploads/shot.png")}`);
	expect(chip.textContent).toBe("图片1");
	// 文件名不进标签，只在 title 悬停可见（与输入框 AttachmentChip 同款）
	expect(chip.getAttribute("title")).toBe("shot.png");
	fireEvent.click(chip);
	expect((useSessionStore.getState() as any).mediaPreview?.index).toBe(0);
});

test("相对路径图片附件 chip：按项目 cwd 补全后生成缩略图 URL", () => {
	render(
		<MessageRow row={userRow("看下\n\nAttachments:\n[path:uploads/shot.png]")} sessionId={SID} />,
	);
	const img = document.querySelector(".chip-attachment img") as HTMLImageElement;
	expect(img.getAttribute("src")).toBe(`/file?path=${encodeURIComponent("/work/demo/uploads/shot.png")}`);
});

test("乐观占位本地图片附件同样带缩略图与「图片1」编号", () => {
	render(
		<MessageRow
			row={userRow("看下这个", [{ kind: "image", name: "{GUID}.png", path: "/tmp/uploads/{GUID}.png", size: 1 }])}
			sessionId={SID}
		/>,
	);
	const chip = document.querySelector(".chip-attachment") as HTMLElement;
	expect(chip.querySelector("img.chip-attachment-thumb")).toBeTruthy();
	expect(chip.textContent).toBe("图片1");
});

test("非图片附件 chip 无缩略图、仍为「附件:」", () => {
	render(
		<MessageRow row={userRow("看下\n\nAttachments:\n[path:/tmp/clip.mp4]")} sessionId={SID} />,
	);
	const chip = document.querySelector(".chip-attachment") as HTMLElement;
	expect(chip.querySelector("img")).toBeNull();
	expect(chip.textContent).toBe("附件:clip.mp4");
});

// ── 缩略图加载失败（文件被删）→ 默认占位，不出破图 ──

test("图片附件缩略图加载失败 → 换成 1×1 透明像素 + broken 类（图标由 CSS 画），标签不变", () => {
	render(
		<MessageRow
			row={userRow("看下这个\n\nAttachments:\n[path:/tmp/uploads/shot.png]")}
			sessionId={SID}
		/>,
	);
	const img = document.querySelector(".chip-attachment img.chip-attachment-thumb") as HTMLImageElement;
	expect(img.classList.contains("chip-attachment-thumb-broken")).toBe(false);
	fireEvent.error(img);
	expect(img.classList.contains("chip-attachment-thumb-broken")).toBe(true);
	// 浏览器不再画破图图标；图标由 .chip-attachment-thumb-broken 的 CSS mask 画
	expect(img.getAttribute("src")).toMatch(/^data:image\/gif;base64,/);
	expect(img.closest(".chip-attachment")!.textContent).toBe("图片1");
});

test("占位后再次 error 不重复处理（无循环）", () => {
	render(
		<MessageRow
			row={userRow("看下这个\n\nAttachments:\n[path:/tmp/uploads/shot.png]")}
			sessionId={SID}
		/>,
	);
	const img = document.querySelector(".chip-attachment img") as HTMLImageElement;
	fireEvent.error(img);
	const after = img.getAttribute("src");
	fireEvent.error(img);
	expect(img.getAttribute("src")).toBe(after);
	expect(img.classList.contains("chip-attachment-thumb-broken")).toBe(true);
});

// ── 同一条消息的多张图片附件：画廊取整条消息的媒体集合（按出现顺序），不再被同目录顶替 ──

test("4 张图片附件点第 2 张 → 画廊 items 为整条消息的 4 张（顺序同消息），index=1，gallery=message", () => {
	const paths = [
		"/tmp/uploads/a.png",
		"/tmp/uploads/b.png",
		"/tmp/uploads/c.png",
		"/tmp/uploads/d.png",
	];
	render(
		<MessageRow
			row={userRow(
				`看下这个\n\nAttachments:\n${paths.map((p) => `[path:${p}]`).join("\n")}`,
			)}
			sessionId={SID}
		/>,
	);
	const chips = document.querySelectorAll(".chip-attachment");
	expect(chips.length).toBe(4);
	fireEvent.click(chips[1]);
	const mp = (useSessionStore.getState() as any).mediaPreview;
	expect(mp.items.map((i: any) => i.src)).toEqual(paths);
	expect(mp.index).toBe(1);
	expect(mp.gallery).toBe("message");
});

test("附件里图片与视频混合 → 画廊只收媒体（跳过文本），点击定位到对应媒体序号", () => {
	render(
		<MessageRow
			row={userRow(
				"看下这个\n\nAttachments:\n[path:/tmp/uploads/a.png]\n[path:/tmp/uploads/notes.txt]\n[path:/tmp/uploads/clip.mp4]",
			)}
			sessionId={SID}
		/>,
	);
	const chips = document.querySelectorAll(".chip-attachment");
	// 点第 3 个 chip（clip.mp4）：媒体清单是 [a.png, clip.mp4]，索引 1
	fireEvent.click(chips[2]);
	const mp = (useSessionStore.getState() as any).mediaPreview;
	expect(mp.items.map((i: any) => i.src)).toEqual([
		"/tmp/uploads/a.png",
		"/tmp/uploads/clip.mp4",
	]);
	expect(mp.index).toBe(1);
	expect(mp.gallery).toBe("message");
});
