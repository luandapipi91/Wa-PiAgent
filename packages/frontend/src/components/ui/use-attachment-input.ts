/**
 * 附件输入共用 hook：从 ComposerInput 原样抽取的附件上传链路
 * （回形针选择 / 拖入文件与目录 / 粘贴文件与长文本 / 文件树选目录），
 * 供主输入框与后续委派弹窗共用。行为与抽取前逐行一致（重构零变化）。
 */
import { useState } from "react";
import type { ChangeEvent, ClipboardEvent, DragEvent } from "react";
import type { AttachmentDraft } from "@wa-pi/shared";
import { uploadFile, copyToUploads } from "../../fs-client";
import { formatKernelError } from "../../util/kernel-error";
import { useTranslation } from "../../i18n/useTranslation";
import { useToastStore } from "../../store/toast";
import type { FilePickerSelection } from "./FilePicker";

export function useAttachmentInput(params: {
	projectId?: string;
	sessionId: string;
	attachments: AttachmentDraft[];
	setAttachments: (
		v: AttachmentDraft[] | ((prev: AttachmentDraft[]) => AttachmentDraft[]),
	) => void;
}): {
	pendingUploads: number;
	uploadError: string | null;
	clearUploadError: () => void;
	addAttachment: (d: AttachmentDraft) => void;
	removeAttachment: (i: number) => void;
	handleFileSelect: (e: ChangeEvent<HTMLInputElement>) => void;
	handlePick: (selections: FilePickerSelection[]) => Promise<void>;
	handlePickFiles: () => Promise<void>;
	uploadFiles: (files: FileList | File[] | null) => Promise<void>;
	/** 只处理文件 / 超 30 行长文本：返回 true 表示已处理（内部已 preventDefault），调用方据此跳过文本粘贴逻辑 */
	handlePaste: (e: ClipboardEvent<HTMLDivElement>) => boolean;
	handleDrop: (e: DragEvent<HTMLDivElement>) => void;
	/** 文件树选择器开关 state 随 hook 走：handlePick 完成后关闭、handlePickFiles 回退时打开（控制者裁定，返回字段比计划多这两个） */
	pickerOpen: boolean;
	setPickerOpen: (open: boolean) => void;
} {
	const { projectId, sessionId, attachments, setAttachments } = params;
	const [pendingUploads, setPendingUploads] = useState(0);
	const [uploadError, setUploadError] = useState<string | null>(null);
	const [pickerOpen, setPickerOpen] = useState(false);
	const addToast = useToastStore((s) => s.add);
	const { t } = useTranslation();

	const isImageName = (name: string) =>
		/\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(name);

	const addAttachment = (draft: AttachmentDraft) => {
		setAttachments((prev) => [...prev, draft]);
	};

	const handlePick = async (selections: FilePickerSelection[]) => {
		if (!projectId || selections.length === 0) return;
		setUploadError(null);
		setPendingUploads((n) => n + selections.length);
		for (const sel of selections) {
			try {
				const { path } = await copyToUploads(projectId, sel.path, sessionId);
				const kind = sel.isDir
					? "folder"
					: isImageName(sel.name)
						? "image"
						: "file";
				addAttachment({
					kind,
					name: sel.name,
					path,
					size: 0,
				} as AttachmentDraft);
			} catch (err) {
				setUploadError(
					err instanceof Error ? err.message : t("composer.addAttachmentFailed"),
				);
			} finally {
				setPendingUploads((n) => n - 1);
			}
		}
		setPickerOpen(false);
	};

	// 附件「选择要发送的文件」：Electron 下用系统多选文件对话框，浏览器回退到内置文件树
	const handlePickFiles = async () => {
		if (!projectId) return;
		const show = window.waPiApp?.showOpenFileDialog;
		if (!show) {
			setPickerOpen(true);
			return;
		}
		const paths = await show();
		if (!paths || paths.length === 0) return;
		const selections: FilePickerSelection[] = paths.map((p) => ({
			path: p,
			isDir: false,
			name: p.split(/[\\/]/).pop() || p,
		}));
		await handlePick(selections);
	};

	const uploadFiles = async (files: FileList | File[] | null) => {
		if (!files || files.length === 0 || !projectId) return;
		const MAX_MB = 50;
		const MAX_BYTES = MAX_MB * 1024 * 1024;
		const list = Array.from(files);
		// 前端预检：超大文件分流——Electron 下能拿到真实路径则降级为路径引用（不上传内容），
		// 非 Electron（浏览器）无法获取路径则提示超限。
		const oversized = list.filter((f) => f.size > MAX_BYTES);
		const normal = list.filter((f) => f.size <= MAX_BYTES);
		if (oversized.length > 0) {
			const getPathForFile = window.waPiApp?.getPathForFile;
			if (getPathForFile) {
				// Electron：超大文件降级为路径引用（与本地文件选择器 handlePick 一致，走 @路径 引用）
				setPendingUploads((n) => n + oversized.length);
				for (const file of oversized) {
					try {
						const path = getPathForFile(file);
						const kind = file.type.startsWith("image/") ? "image" : "file";
						setAttachments((prev) => [
							...prev,
							{ kind, name: file.name, path, size: file.size },
						]);
					} catch {
						setUploadError(t("composer.getPathFailed", { name: file.name }));
					} finally {
						setPendingUploads((n) => n - 1);
					}
				}
			} else {
				// 浏览器：无法获取真实路径，维持超限提示
				const names = oversized
					.map((f) => `"${f.name}" (${(f.size / 1024 / 1024).toFixed(0)}MB)`)
					.join("、");
				setUploadError(t("composer.oversized", { max: MAX_MB, names }));
			}
		} else {
			setUploadError(null);
		}
		if (normal.length === 0) return;
		setPendingUploads((n) => n + normal.length);
		for (const file of normal) {
			try {
				const { path } = await uploadFile(projectId, file.name, file, sessionId);
				const kind = file.type.startsWith("image/") ? "image" : "file";
				setAttachments((prev) => [
					...prev,
					{ kind, name: file.name, path, size: file.size },
				]);
			} catch (err) {
				// 上传失败：KernelError（attachment.tooLarge）按 kernelMsg 字典渲染；
				// 纯 Error（无 code）沿 message 原样展示，行为不变
				setUploadError(
					formatKernelError(err as { message?: string }).main ||
						t("composer.uploadFailed"),
				);
			} finally {
				setPendingUploads((n) => n - 1);
			}
		}
	};

	const handleFileSelect = (e: ChangeEvent<HTMLInputElement>) => {
		void uploadFiles(e.target.files);
		e.target.value = "";
	};

	// 只处理剪贴板文件与超 30 行长文本（返回是否已处理）；富文本粘贴净化
	// 依赖编辑器光标，由调用方在返回 false 后自行处理。
	const handlePaste = (e: ClipboardEvent<HTMLDivElement>): boolean => {
		const files = e.clipboardData.files;
		if (files.length > 0) {
			e.preventDefault();
			void uploadFiles(files);
			return true;
		}
		const getData = (type: string) =>
			typeof e.clipboardData.getData === "function"
				? e.clipboardData.getData(type)
				: "";
		const plainText = getData("text/plain");
		// 超过 30 行的文本 → 转为 .txt 文件附件上传，避免撑爆输入框
		if (plainText && plainText.split("\n").length > 30) {
			e.preventDefault();
			const file = new File([plainText], "pasted-text.txt", {
				type: "text/plain",
			});
			void uploadFiles([file]);
			return true;
		}
		return false;
	};

	// 拖入的文件夹：与文件树选择器 handlePick 同款——走 /api/fs/copy 路径引用
	// （kernel 对目录直接回源路径，不上传内容），生成 folder 附件 chip。
	const addFolderRefs = async (dirs: { path: string; name: string }[]) => {
		if (!projectId || dirs.length === 0) return;
		setPendingUploads((n) => n + dirs.length);
		for (const dir of dirs) {
			try {
				const { path } = await copyToUploads(projectId, dir.path, sessionId);
				addAttachment({
					kind: "folder",
					name: dir.name,
					path,
					size: 0,
				} as AttachmentDraft);
			} catch (err) {
				setUploadError(
					err instanceof Error
						? err.message
						: t("composer.addAttachmentFailed"),
				);
			} finally {
				setPendingUploads((n) => n - 1);
			}
		}
	};

	const handleDrop = (e: DragEvent<HTMLDivElement>) => {
		e.preventDefault();
		const dt = e.dataTransfer;
		// DataTransferItemList 只在 drop 事件的同步阶段有效（await 后读会得到空列表），
		// 故此处同步取完「目录路径 + 待上传文件」再交给异步流程。
		const dirs: { path: string; name: string }[] = [];
		const files: File[] = [];
		const pathErrors: string[] = [];
		const items = dt?.items;
		if (items && items.length > 0) {
			const getPathForFile = window.waPiApp?.getPathForFile;
			for (const item of Array.from(items)) {
				if (item.kind !== "file") continue;
				const entry =
					typeof item.webkitGetAsEntry === "function"
						? (item.webkitGetAsEntry() as FileSystemDirectoryEntry | null)
						: null;
				const file = item.getAsFile();
				// 目录不能走内容上传：目录型 File 读不出内容，fetch 序列化 multipart
				// 请求体时会 reject TypeError: Failed to fetch（无 code，UI 原样展示英文）。
				if (entry?.isDirectory) {
					// 浏览器（无 Electron 桥）拿不到真实路径，目录无法走路径引用：
					// 用 toast 弹窗提示「不支持操作」，不暴露「无法获取文件路径」这类内部细节
					if (!getPathForFile) {
						addToast(t("composer.folderUnsupported"));
						continue;
					}
					try {
						if (!file) throw new Error("no-path");
						dirs.push({
							path: getPathForFile(file),
							name: entry.name || file.name,
						});
					} catch {
						pathErrors.push(
							t("composer.getPathFailed", { name: entry.name }),
						);
					}
				} else if (file) {
					files.push(file);
				}
			}
		} else if (dt?.files) {
			// 无 items（含浏览器/测试兜底）：沿用按文件列表处理的既有行为
			files.push(...Array.from(dt.files));
		}
		void addFolderRefs(dirs);
		void uploadFiles(files);
		// 放在 uploadFiles 之后设置：uploadFiles 前段会 setUploadError(null) 清空提示
		if (pathErrors.length > 0) setUploadError(pathErrors.join("；"));
	};

	const removeAttachment = (idx: number) => {
		setAttachments((prev) => prev.filter((_, i) => i !== idx));
	};

	const clearUploadError = () => setUploadError(null);

	return {
		pendingUploads,
		uploadError,
		clearUploadError,
		addAttachment,
		removeAttachment,
		handleFileSelect,
		handlePick,
		handlePickFiles,
		uploadFiles,
		handlePaste,
		handleDrop,
		pickerOpen,
		setPickerOpen,
	};
}
