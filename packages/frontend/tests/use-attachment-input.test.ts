// useAttachmentInput 附件输入 hook 单测：
// 覆盖粘贴图片 / 粘贴超 30 行长文本 / 拖入文件与目录（有无 Electron 桥两种路径）/
// 文件树选目录（handlePick）/ pendingUploads 计数与 uploadError 错误文案。
// fs-client 用 mock.module 替换（uploadFile/copyToUploads），toast 走真实 store 断言。
import {
	test,
	describe,
	it,
	expect,
	mock,
	beforeEach,
	afterEach,
} from "bun:test";
import { renderHook, act, waitFor, cleanup } from "@testing-library/react";
import { useState } from "react";

const uploadFileMock = mock(async (..._args: any[]) => ({
	path: "/project/p1/.wa-pi/uploads/uploaded-file",
}));
const copyToUploadsMock = mock(async (..._args: any[]) => ({
	path: "/project/p1/.wa-pi/uploads/copied-dir",
}));

mock.module("../src/fs-client", () => ({
	uploadFile: (...args: any[]) => uploadFileMock(...(args as [any])),
	copyToUploads: (...args: any[]) => copyToUploadsMock(...(args as [any])),
}));

import { useAttachmentInput } from "../src/components/ui/use-attachment-input";
import { useToastStore } from "../src/store/toast";
import i18n from "../src/i18n";
import type { AttachmentDraft } from "@wa-pi/shared";

/** 渲染 hook 的测试壳：用真实 useState 持有 attachments，断言函数式追加的产物 */
function renderInput(projectId?: string) {
	return renderHook(() => {
		const [attachments, setAttachments] = useState<AttachmentDraft[]>([]);
		const att = useAttachmentInput({
			projectId,
			sessionId: "s1",
			attachments,
			setAttachments,
		});
		return { attachments, att };
	});
}

beforeEach(() => {
	uploadFileMock.mockClear();
	copyToUploadsMock.mockClear();
	// toast store 是进程级单例，逐用例清空避免串扰
	useToastStore.setState({ toasts: [] });
});

const originalWaPiApp = (window as any).waPiApp;
afterEach(() => {
	cleanup();
	(window as any).waPiApp = originalWaPiApp;
});

describe("useAttachmentInput", () => {
	it("粘贴图片 → 调用 uploadFile 并 addAttachment(kind image)", async () => {
		const { result } = renderInput("p1");
		const file = new File(["x"], "shot.png", { type: "image/png" });
		const preventDefault = mock();

		let handled = false;
		act(() => {
			handled = result.current.att.handlePaste({
				clipboardData: { files: [file] },
				preventDefault,
			} as any);
		});

		expect(handled).toBe(true);
		expect(preventDefault).toHaveBeenCalled();
		await waitFor(() => {
			expect(result.current.attachments).toHaveLength(1);
		});
		expect(uploadFileMock.mock.calls[0][1]).toBe("shot.png");
		expect(result.current.attachments[0]).toMatchObject({
			kind: "image",
			name: "shot.png",
		});
	});

	it("粘贴超过 30 行文本 → 上传 pasted-text.txt 附件", async () => {
		const { result } = renderInput("p1");
		const longText = Array.from({ length: 31 }, (_, i) => `line-${i}`).join(
			"\n",
		);
		const preventDefault = mock();

		// 对照：不超 30 行的短文本不处理（返回 false，不拦截）
		let short = false;
		act(() => {
			short = result.current.att.handlePaste({
				clipboardData: {
					files: [],
					getData: (type: string) => (type === "text/plain" ? "a\nb" : ""),
				},
				preventDefault,
			} as any);
		});
		expect(short).toBe(false);
		expect(preventDefault).not.toHaveBeenCalled();

		let handled = false;
		act(() => {
			handled = result.current.att.handlePaste({
				clipboardData: {
					files: [],
					getData: (type: string) => (type === "text/plain" ? longText : ""),
				},
				preventDefault,
			} as any);
		});

		expect(handled).toBe(true);
		expect(preventDefault).toHaveBeenCalled();
		await waitFor(() => {
			expect(result.current.attachments).toHaveLength(1);
		});
		expect(uploadFileMock.mock.calls[0][1]).toBe("pasted-text.txt");
		// text/plain 不以 image/ 开头 → kind file
		expect(result.current.attachments[0]).toMatchObject({
			kind: "file",
			name: "pasted-text.txt",
		});
	});

	it("拖入文件 → uploadFile；拖入目录且 window.waPiApp.getPathForFile 存在 → copyToUploads 生成 folder 附件；不存在 → toast composer.folderUnsupported", async () => {
		// a) 拖入普通文件（无 items，走 dt.files 兜底）→ 内容上传
		const { result } = renderInput("p1");
		const file = new File(["x"], "doc.txt", { type: "text/plain" });
		act(() => {
			result.current.att.handleDrop({
				preventDefault: mock(),
				dataTransfer: { items: [], files: [file] },
			} as any);
		});
		await waitFor(() => {
			expect(result.current.attachments).toHaveLength(1);
		});
		expect(uploadFileMock.mock.calls[0][1]).toBe("doc.txt");
		expect(result.current.attachments[0]).toMatchObject({
			kind: "file",
			name: "doc.txt",
		});

		// b) 拖入目录 + Electron 桥存在 → 路径引用生成 folder 附件
		const getPathForFile = mock(() => "/d/mydir");
		(window as any).waPiApp = { getPathForFile };
		const dirFile = new File([], "mydir");
		const dirItem = {
			kind: "file",
			webkitGetAsEntry: () => ({ isDirectory: true, name: "mydir" }),
			getAsFile: () => dirFile,
		};
		act(() => {
			result.current.att.handleDrop({
				preventDefault: mock(),
				dataTransfer: { items: [dirItem], files: [] },
			} as any);
		});
		await waitFor(() => {
			expect(result.current.attachments).toHaveLength(2);
		});
		expect(copyToUploadsMock.mock.calls[0]).toEqual(["p1", "/d/mydir", "s1"]);
		expect(result.current.attachments[1]).toMatchObject({
			kind: "folder",
			name: "mydir",
		});

		// c) 拖入目录 + 无 Electron 桥 → toast「不支持操作」，不生成附件
		delete (window as any).waPiApp;
		act(() => {
			result.current.att.handleDrop({
				preventDefault: mock(),
				dataTransfer: { items: [dirItem], files: [] },
			} as any);
		});
		const toasts = useToastStore.getState().toasts;
		expect(
			toasts.some((x) => x.message === i18n.t("composer.folderUnsupported")),
		).toBe(true);
		expect(result.current.attachments).toHaveLength(2);
	});

	it("handlePick（文件树选目录）→ copyToUploads", async () => {
		const { result } = renderInput("p1");
		// 先打开文件树选择器：handlePick 完成后应关闭（pickerOpen 归 false）
		act(() => {
			result.current.att.setPickerOpen(true);
		});
		expect(result.current.att.pickerOpen).toBe(true);

		await act(async () => {
			await result.current.att.handlePick([
				{ path: "/d/mydir", isDir: true, name: "mydir" },
			]);
		});

		expect(copyToUploadsMock.mock.calls[0]).toEqual(["p1", "/d/mydir", "s1"]);
		expect(result.current.attachments[0]).toMatchObject({
			kind: "folder",
			name: "mydir",
		});
		expect(result.current.att.pickerOpen).toBe(false);
	});

	it("pendingUploads 在上传期间 +1、完成后 -1；uploadError 在失败时为错误文案", async () => {
		const { result } = renderInput("p1");
		const file = new File(["x"], "slow.txt", { type: "text/plain" });

		// 成功路径：上传挂起期间 pendingUploads === 1（uploading 态），resolve 后归 0
		let resolveUpload!: (v: { path: string }) => void;
		uploadFileMock.mockImplementationOnce(
			() =>
				new Promise((res) => {
					resolveUpload = res;
				}) as any,
		);
		let uploadPromise!: Promise<void>;
		act(() => {
			uploadPromise = result.current.att.uploadFiles([file]);
		});
		expect(result.current.att.pendingUploads).toBe(1);
		await act(async () => {
			resolveUpload({ path: "/u/slow.txt" });
			await uploadPromise;
		});
		expect(result.current.att.pendingUploads).toBe(0);
		expect(result.current.attachments).toHaveLength(1);
		expect(result.current.att.uploadError).toBeNull();

		// 失败路径：纯 Error（无 code）沿 message 原样展示
		uploadFileMock.mockImplementationOnce(async () => {
			throw new Error("boom");
		});
		await act(async () => {
			await result.current.att.uploadFiles([file]);
		});
		expect(result.current.att.uploadError).toBe("boom");
	});
});
