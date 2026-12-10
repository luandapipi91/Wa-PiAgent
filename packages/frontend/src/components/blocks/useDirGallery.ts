// 同目录画廊加载：文件系统入口（文件树双击等）打开媒体预览时，把 items 从「消息里
// 扫到的媒体集合」换成「当前文件所在目录下的媒体清单」（图片 + 视频，文件名自然序）。
// 聊天内入口（附件 chip / markdown 图片）以 gallery=message 打开，不自动换清单——
// 左右切换只在本条消息的媒体之间；需要浏览同目录时由顶栏「浏览同目录」按钮手动触发。
// 无法确定可列目录时（远程 URL / 粘贴的图 / 目录在项目工作区之外 / 列举失败）
// 回退为只显示当前这一张。
import { useEffect, useRef } from "react";
import { listDir } from "../../fs-client";
import { useProjectsStore } from "../../store/projects";
import { useSessionStore } from "../../store/session";
import { resolveAbsolutePath } from "./FilePill";
import {
	dirOf,
	indexOfPath,
	isInAnyCwd,
	mediaItemsFromEntries,
	sameItems,
} from "./dir-gallery";

function isRemote(src: string): boolean {
	return /^(https?:|data:|blob:)/i.test(src);
}

/** 当前项可列同目录时的 { abs, dir }；远程 / 工作区外 → null（与 /file 白名单同口径） */
function galleryTargetOf(
	src: string,
	sessionId: string,
	cwds: string[],
): { abs: string; dir: string } | null {
	if (!src || isRemote(src)) return null;
	const abs = resolveAbsolutePath(src, sessionId);
	if (!abs || isRemote(abs)) return null;
	const dir = dirOf(abs);
	if (!dir || !isInAnyCwd(dir, cwds)) return null;
	return { abs, dir };
}

function currentCwds(): string[] {
	return useProjectsStore
		.getState()
		.projects.map((p) => p.cwd)
		.filter(Boolean);
}

/** 列目录并把清单回写到 store；返回是否成功（弹窗已关闭/已重新打开则丢弃） */
async function loadDirItems(
	openId: number,
	abs: string,
	dir: string,
): Promise<boolean> {
	try {
		const entries = await listDir(dir);
		const items = mediaItemsFromEntries(dir, entries);
		if (items.length === 0) return false;
		const st = useSessionStore.getState().mediaPreview;
		if (!st || st.openId !== openId) return false;
		const idx = indexOfPath(items, abs);
		if (sameItems(st.items, items) && st.index === idx && st.gallery === "dir") {
			return true;
		}
		useSessionStore
			.getState()
			.setMediaPreviewItems(items, idx >= 0 ? idx : 0, "dir");
		return true;
	} catch {
		return false;
	}
}

export interface DirGalleryControls {
	/** 当前是消息内集合（gallery=message）且当前项可列同目录：显示「浏览同目录」 */
	canBrowseDir: boolean;
	/** 手动切到同目录清单（加载失败时保持消息内集合不变） */
	browseDir: () => void;
}

/** 在 MediaPreviewModal 内调用：gallery=dir 时每次打开（openId 变化）按同目录重建清单；
 *  gallery=message 时不自动加载，返回 browseDir 供顶栏按钮手动切换。 */
export function useDirGallery(): DirGalleryControls {
	const openId = useSessionStore((s) => s.mediaPreview?.openId ?? null);
	const gallery = useSessionStore((s) => s.mediaPreview?.gallery ?? null);
	const sessionId = useSessionStore((s) => s.mediaPreview?.sessionId ?? null);
	const currentSrc = useSessionStore(
		(s) => s.mediaPreview?.items[s.mediaPreview.index]?.src ?? null,
	);
	// projects 引用变化即可：只用于同步判断当前项能否列目录（与 /file 白名单同口径）
	const projects = useProjectsStore((s) => s.projects);
	const cwds = projects.map((p) => p.cwd).filter(Boolean);
	// 手动浏览同目录进行中：避免连点重复发列目录请求
	const browsing = useRef(false);

	const target =
		currentSrc && sessionId ? galleryTargetOf(currentSrc, sessionId, cwds) : null;

	useEffect(() => {
		if (openId === null) return;
		const st = useSessionStore.getState().mediaPreview;
		if (!st || st.gallery !== "dir") return;
		const current = st.items[st.index];
		if (!current) return;
		let cancelled = false;

		// 回写前复核：弹窗已关闭或已重新打开（openId 变了）就丢弃本次结果
		const apply = (items: typeof st.items, index: number) => {
			if (cancelled) return;
			const cur = useSessionStore.getState().mediaPreview;
			if (!cur || cur.openId !== openId) return;
			if (sameItems(cur.items, items) && cur.index === index) return;
			useSessionStore.getState().setMediaPreviewItems(items, index, "dir");
		};
		const fallbackToCurrent = () => apply([current], 0);

		const t = galleryTargetOf(current.src, st.sessionId, currentCwds());
		if (!t) {
			fallbackToCurrent();
			return;
		}

		void loadDirItems(openId, t.abs, t.dir).then((ok) => {
			if (!ok) fallbackToCurrent();
		});

		return () => {
			cancelled = true;
		};
	}, [openId]);

	const browseDir = () => {
		if (browsing.current) return;
		const st = useSessionStore.getState().mediaPreview;
		if (!st) return;
		const current = st.items[st.index];
		const t = current
			? galleryTargetOf(current.src, st.sessionId, currentCwds())
			: null;
		if (!t) return;
		browsing.current = true;
		void loadDirItems(st.openId, t.abs, t.dir).finally(() => {
			browsing.current = false;
		});
	};

	return { canBrowseDir: gallery === "message" && !!target, browseDir };
}
