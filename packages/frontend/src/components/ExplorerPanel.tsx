// 文件树面板：移植自 cocode 的 explorer.tsx，适配 WaPi 的 fs-client（HTTP REST）。
// 特性：扁平数组懒加载、5s 轮询、展开状态 ref 保持、右键复制路径/在访达显示、双击文件预览。
// WaPi 的 listDir 返回 DirEntry{name,isDir}（无 path），前端按父目录拼接绝对路径。
import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { listDir, revealFile, openFileWithDefaultApp } from "../fs-client";
import { copyToClipboard } from "../util/clipboard";
import { openInFileManagerLabel } from "../util/platform";
import { useToastStore } from "../store/toast";
import { useUiPrefsStore } from "../store/ui-prefs";
import { useExplorerRevealStore } from "../store/explorer-reveal";
import { useTranslation } from "../i18n/useTranslation";
import { Icon } from "./ui/Icon";
import { ShareResultModal } from "./ui/ShareButton";
import { useClampMenu } from "./ProjectItem";

type Entry = { name: string; path: string; isDir: boolean };

export type FlatNode = {
	key: string;
	entry: Entry;
	depth: number;
	expanded: boolean;
	hasChildren: boolean | null;
};

function joinPath(parent: string, name: string): string {
	return parent.endsWith("/") || parent === ""
		? parent + name
		: parent + "/" + name;
}

/** 路径比较口径：统一正斜杠并去掉末尾分隔符（Windows 反斜杠路径也能比较） */
function normalizePath(p: string): string {
	const n = p.replace(/\\/g, "/");
	return n.length > 1 ? n.replace(/\/+$/, "") : n;
}

/** p 是否为 ancestor 的子孙：树内路径均由 joinPath 产出，边界分隔符恒为 "/"
 *  （"src2/x" 不是 "src" 的子孙） */
export function isDescendantPath(p: string, ancestor: string): boolean {
	return p.startsWith(ancestor + "/");
}

/** 右键菜单：多选（sel.length > 1）时只显示「分享所选」，单选时显示原菜单 + 「分享」 */
function ExplorerContextMenu({
	x,
	y,
	entry,
	sel,
	onClose,
	onReveal,
	onShare,
	t,
}: {
	x: number;
	y: number;
	entry: Entry;
	sel: string[];
	onClose: () => void;
	onReveal: (path: string) => void;
	onShare: (paths: string[]) => void;
	t: TFunction;
}) {
	// 菜单渲染后实测尺寸钳制到视口内（复用 ProjectItem 的 useClampMenu）：
	// 修复底部文件右键时菜单固定向下展开、底部项超出窗口不可点
	const menuRef = useRef<HTMLDivElement>(null);
	useClampMenu(menuRef, { x, y });
	useEffect(() => {
		const close = (e: MouseEvent) => {
			if (e.target instanceof Element && e.target.closest("[data-ctx-menu]"))
				return;
			onClose();
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("click", close, { capture: true });
		window.addEventListener("keydown", onKey, { capture: true });
		return () => {
			window.removeEventListener("click", close, { capture: true });
			window.removeEventListener("keydown", onKey, { capture: true });
		};
	}, [onClose]);

	// 多选（>1）：复制路径/默认应用打开/在访达显示对多个条目无意义，只保留「分享所选」
	if (sel.length > 1) {
		return (
			<div
				className="ep-ctx-menu"
				data-ctx-menu=""
				ref={menuRef}
				style={{ left: x, top: y }}
			>
				<button
					className="ep-ctx-item"
					data-testid="ep-ctx-share-multi"
					onClick={() => {
						onShare(sel);
						onClose();
					}}
				>
					{t("explorer.ctxShareMulti")}
				</button>
			</div>
		);
	}
	return (
		<div
			className="ep-ctx-menu"
			data-ctx-menu=""
			ref={menuRef}
			style={{ left: x, top: y }}
		>
			<button
				className="ep-ctx-item"
				data-testid="ep-ctx-share"
				onClick={() => {
					onShare([entry.path]);
					onClose();
				}}
			>
				{t("explorer.ctxShare")}
			</button>
			<button
				className="ep-ctx-item"
				onClick={() => {
					void copyToClipboard(entry.path);
					onClose();
				}}
			>
				{t("explorer.ctxCopyPath")}
			</button>
			{!entry.isDir && (
				<button
					className="ep-ctx-item"
					onClick={() => {
						void openFileWithDefaultApp(entry.path);
						onClose();
					}}
				>
					{t("common.openWithDefaultApp")}
				</button>
			)}
			<button
				className="ep-ctx-item"
				onClick={() => {
					onReveal(entry.path);
					onClose();
				}}
			>
				{openInFileManagerLabel({
					mac: t("common.openInFinder"),
					windows: t("common.openInExplorer"),
					linux: t("common.openInFileManager"),
				})}
			</button>
		</div>
	);
}

type RowProps = {
	node: FlatNode;
	selected: boolean;
	/** 是否渲染行尾后缀标签（仅鎏金主题开启；其余主题不渲染，避免装饰外溢） */
	showExt: boolean;
	onClick: (node: FlatNode, e: React.MouseEvent) => void;
	onDoubleClick: (node: FlatNode) => void;
	onContextMenu: (e: React.MouseEvent, node: FlatNode) => void;
	onPointerDown: (e: React.PointerEvent, node: FlatNode) => void;
};

// 行组件 memo + 按值比较：轮询会重建全部节点对象（引用全变），浅比较无效，
// 改为逐项比较渲染相关字段，值不变即跳过 DOM 更新——大目录下轮询/选中变化
// 不再拖动所有可见行重渲染。
/** 设计稿里用金底黑字强调的关键文件（.key 变体） */
const KEY_FILE_NAMES = new Set(["AGENTS.md", "CHANGELOG.md", "package.json"]);

/** 文件后缀（大写，仅文件且有扩展名时返回）：供主题装饰层的后缀标签使用。
 *  目录、无扩展名文件（LICENSE）返回 null，不渲染标签。 */
function fileExtOf(entry: { name: string; isDir: boolean }): string | null {
	if (entry.isDir) return null;
	const dot = entry.name.lastIndexOf(".");
	if (dot <= 0 || dot === entry.name.length - 1) return null;
	return entry.name.slice(dot + 1).toUpperCase();
}

const ExplorerRow = memo(
	function ExplorerRow({
		node,
		selected,
		showExt,
		onClick,
		onDoubleClick,
		onContextMenu,
		onPointerDown,
	}: RowProps) {
		return (
			<div
				className="ep-node"
				data-kind={node.entry.isDir ? "dir" : "file"}
				data-selected={selected ? "true" : "false"}
				data-path={node.entry.path}
				style={{ paddingLeft: 8 + node.depth * 16 }}
				onPointerDown={(e) => onPointerDown(e, node)}
				onClick={(e) => onClick(node, e)}
				onDoubleClick={() => onDoubleClick(node)}
				onContextMenu={(e) => onContextMenu(e, node)}
			>
				<span className="ep-arrow">
					{node.entry.isDir ? (
						<Icon name={node.expanded ? "chevron-down" : "chevron-right"} size={10} />
					) : null}
				</span>
				<span className="ep-icon inline-flex">
					<Icon name={node.entry.isDir ? "folder" : "file"} size={13} />
				</span>
				<span className="ep-name">{node.entry.name}</span>
				{showExt && fileExtOf(node.entry) ? (
					<span
						className="ep-ext"
						data-key={KEY_FILE_NAMES.has(node.entry.name) ? "true" : undefined}
					>
						{fileExtOf(node.entry)}
					</span>
				) : null}
			</div>
		);
	},
	(a, b) =>
		a.showExt === b.showExt &&
		a.node.key === b.node.key &&
		a.node.entry.name === b.node.entry.name &&
		a.node.entry.isDir === b.node.entry.isDir &&
		a.node.depth === b.node.depth &&
		a.node.expanded === b.node.expanded &&
		a.node.hasChildren === b.node.hasChildren &&
		a.selected === b.selected &&
		a.onClick === b.onClick &&
		a.onDoubleClick === b.onDoubleClick &&
		a.onContextMenu === b.onContextMenu &&
		a.onPointerDown === b.onPointerDown,
);

// 轮询重建结果与现有树逐位值比较：内容无变化时复用旧数组引用（React 对相同
// 引用直接跳过 re-render），消除每 5s 全量重渲染；有变化才整表替换。
export function isSameTree(prev: FlatNode[], next: FlatNode[]): boolean {
	if (prev.length !== next.length) return false;
	for (let i = 0; i < prev.length; i++) {
		const a = prev[i]!;
		const b = next[i]!;
		if (
			a.key !== b.key ||
			a.entry.name !== b.entry.name ||
			a.entry.isDir !== b.entry.isDir ||
			a.depth !== b.depth ||
			a.expanded !== b.expanded ||
			a.hasChildren !== b.hasChildren
		) {
			return false;
		}
	}
	return true;
}

export function ExplorerPanel({
	workspaceDir,
	onOpenFile,
	projectName,
}: {
	workspaceDir: string;
	onOpenFile: (path: string) => void;
	/** 项目名称：分享名称默认值（右键分享入口无 sessionId，由父组件传入） */
	projectName?: string;
}) {
	const { t } = useTranslation();
	// 行尾后缀标签只在鎏金主题渲染（其余主题不渲染，避免装饰外溢）
	const showExt = useUiPrefsStore((s) => s.themeMode) === "gilded";
	const [flatList, setFlatList] = useState<FlatNode[]>([]);
	// 多选：Ctrl/Cmd+点击 toggle、Shift+点击区间连选；单选时集合只含一个 path
	const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
	const [ctxMenu, setCtxMenu] = useState<{
		x: number;
		y: number;
		entry: Entry;
		sel: string[];
	} | null>(null);
	// 分享弹层挂载：右键「分享 / 分享所选」置位后渲染 ShareResultModal
	const [sharePaths, setSharePaths] = useState<string[] | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const expandedRef = useRef<Set<string>>(new Set());
	const togglingRef = useRef(false);
	// latest ref：Shift 连选的索引查找读这里，让 handleClick 不依赖 flatList（回调身份稳定，memo 行才有效）
	const flatListRef = useRef<FlatNode[]>([]);
	flatListRef.current = flatList;
	// Shift 连选锚点：最近一次单选/Ctrl 点击的节点 path
	const lastSelectedRef = useRef<string | null>(null);
	const addToast = useToastStore((s) => s.add);
	// 外部定位请求（store）：非空时展开祖先目录并选中目标行
	const reveal = useExplorerRevealStore((s) => s.reveal);
	const treeRef = useRef<HTMLDivElement>(null);
	const virtuosoRef = useRef<VirtuosoHandle>(null);
	// 待滚动的目标行：DOM 提交后由下方 effect 滚到视口中央
	const pendingRevealRef = useRef<string | null>(null);
	// 是否已向 Virtuoso 发过 scrollToIndex（避免同一次定位反复调用）
	const revealScrollTriedRef = useRef(false);
	// 滚动后的复查定时器（Virtuoso 换窗口只重渲染自己，不会触发本组件重跑 effect）
	const revealRecheckRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// 挂载标记：定位流程跨 await，卸载后不再写 state
	const aliveRef = useRef(true);
	// latest 工作区：定位流程跨 await，用它判断「工作区是否已切换」
	const workspaceDirRef = useRef(workspaceDir);
	workspaceDirRef.current = workspaceDir;

	// 加载单层目录：WaPi 的 listDir 返回 DirEntry{name,isDir}，前端补 path
	// showHidden=true：显示 .git/.env 等点开头隐藏文件/目录（kernel 默认过滤 dotfile）
	const loadDir = useCallback(async (dir: string): Promise<Entry[]> => {
		try {
			const entries = await listDir(dir, true);
			return (
				entries
					.map((e) => ({
						name: e.name,
						path: joinPath(dir, e.name),
						isDir: e.isDir,
					}))
					// 排序：文件夹在前、文件在后；同类按名称（大小写不敏感、数字自然序）
					.sort((a, b) => {
						if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
						return a.name.localeCompare(b.name, undefined, {
							sensitivity: "base",
							numeric: true,
						});
					})
			);
		} catch (err) {
			console.error("[ExplorerPanel] listDir failed", err);
			return [];
		}
	}, []);

	// 轮询时按 expandedRef 递归重建所有已展开子树，保证轮询不折叠
	const rebuildExpanded = useCallback(
		async (nodes: FlatNode[]): Promise<FlatNode[]> => {
			const result: FlatNode[] = [];
			const expandedSet = expandedRef.current;
			for (const node of nodes) {
				result.push(node);
				if (node.entry.isDir && expandedSet.has(node.entry.path)) {
					const children = await loadDir(node.entry.path);
					const childNodes: FlatNode[] = children.map((e) => ({
						key: joinPath(node.entry.path, e.name),
						entry: e,
						depth: node.depth + 1,
						expanded: expandedSet.has(e.path),
						hasChildren: e.isDir ? (expandedSet.has(e.path) ? true : null) : null,
					}));
					result[result.length - 1] = {
						...result[result.length - 1]!,
						expanded: true,
						hasChildren: children.length > 0,
					};
					const expandedChildren = await rebuildExpanded(childNodes);
					result.push(...expandedChildren);
				}
			}
			return result;
		},
		[loadDir],
	);

	// workspaceDir 切换：重置选中集与 Shift 连选锚点
	useEffect(() => {
		setSelectedPaths(new Set());
		lastSelectedRef.current = null;
	}, [workspaceDir]);

	// 初始加载 + 5s 轮询
	useEffect(() => {
		if (!workspaceDir) return;
		let cancelled = false;

		const refresh = async () => {
			if (document.hidden) return; // 窗口不可见时跳过本周期，恢复可见后下一轮自动补上
			if (togglingRef.current) return; // 手动展开进行中，跳过本周期
			try {
				setError(null);
				// 仅首轮显示 loading：轮询周期置 true 会白白触发一次重渲染
				if (flatListRef.current.length === 0) setLoading(true);
				const entries = await loadDir(workspaceDir);
				if (cancelled) return;
				const expandedSet = expandedRef.current;
				const rootNodes: FlatNode[] = entries.map((e) => ({
					key: e.path,
					entry: e,
					depth: 0,
					expanded: expandedSet.has(e.path),
					hasChildren: e.isDir ? (expandedSet.has(e.path) ? true : null) : null,
				}));
				const fullTree = await rebuildExpanded(rootNodes);
				if (cancelled) return;
				// 内容无变化时保留旧引用，跳过整表替换（大目录轮询零重渲染）
				setFlatList((prev) => (isSameTree(prev, fullTree) ? prev : fullTree));
				setLoading(false);
			} catch (err) {
				if (!cancelled) {
					setError(String(err instanceof Error ? err.message : err));
					setLoading(false);
				}
			}
		};

		refresh();
		const interval = setInterval(refresh, 5000);
		return () => {
			cancelled = true;
			clearInterval(interval);
		};
	}, [workspaceDir, loadDir, rebuildExpanded]);

	// 展开/折叠目录（路径查找，避免 stale idx 污染）
	const toggleDir = useCallback(
		async (node: FlatNode) => {
			if (!node.entry.isDir) return;
			const dirPath = node.entry.path;

			if (node.expanded) {
				// 折叠：同步
				expandedRef.current.delete(dirPath);
				setFlatList((prev) => {
					const idx = prev.findIndex((n) => n.entry.path === dirPath);
					if (idx === -1) return prev;
					const next = [...prev];
					const depth = next[idx]!.depth;
					next[idx] = { ...next[idx]!, expanded: false };
					let i = idx + 1;
					while (i < next.length && next[i]!.depth > depth) i++;
					next.splice(idx + 1, i - idx - 1);
					return next;
				});
				return;
			}

			// 展开：异步 + 竞态守卫
			if (togglingRef.current) return;
			togglingRef.current = true;
			expandedRef.current.add(dirPath);
			try {
				const children = await loadDir(dirPath);
				setFlatList((prev) => {
					const idx = prev.findIndex((n) => n.entry.path === dirPath);
					if (idx === -1) return prev;
					const currentNode = prev[idx]!;
					if (currentNode.expanded) return prev; // 轮询已先展开
					const childNodes: FlatNode[] = children.map((e) => ({
						key: joinPath(dirPath, e.name),
						entry: e,
						depth: currentNode.depth + 1,
						expanded: false,
						hasChildren: null,
					}));
					const next = [...prev];
					next[idx] = {
						...currentNode,
						expanded: true,
						hasChildren: children.length > 0,
					};
					next.splice(idx + 1, 0, ...childNodes);
					return next;
				});
			} finally {
				togglingRef.current = false;
			}
		},
		[loadDir],
	);

	// 卸载后定位流程不再写 state（store 清理照旧）
	useEffect(() => {
		aliveRef.current = true;
		return () => {
			aliveRef.current = false;
			if (revealRecheckRef.current !== null) clearTimeout(revealRecheckRef.current);
		};
	}, []);

	// 外部定位（如命令面板回车打开文件）：逐级展开祖先目录、选中目标行并滚到视口中央。
	// 展开集与选中集是组件内部状态，这里复用 loadDir/rebuildExpanded，让祖先目录的
	// 子项按「用户点开目录」的同一路径加载。
	// 流程跨 await，每步都要自证仍是当前请求（nonce 未变、工作区未切、仍挂载），
	// 否则旧任务不得写 state，也不得清掉后发请求。
	useEffect(() => {
		if (!reveal) return;
		const nonce = reveal.nonce;
		const myWorkspaceDir = workspaceDir;
		// 未设置工作区：无法比较前缀（空串会把任意绝对路径当成在工作区内）
		if (!myWorkspaceDir) {
			useExplorerRevealStore.getState().clear();
			return;
		}
		const target = normalizePath(reveal.path);
		const root = normalizePath(myWorkspaceDir);
		const inWorkspace =
			root === "/"
				? target.startsWith("/")
				: target === root || target.startsWith(root + "/");
		// 不在当前工作区内：忽略请求
		if (!inWorkspace) {
			useExplorerRevealStore.getState().clear();
			return;
		}
		const isCurrent = () =>
			aliveRef.current &&
			workspaceDirRef.current === myWorkspaceDir &&
			useExplorerRevealStore.getState().reveal?.nonce === nonce;

		const names = target.slice(root.length).split("/").filter(Boolean);
		void (async () => {
			try {
				if (names.length === 0) return; // 定位到工作区根本身：没有可选中的行
				// 祖先目录自根下一级逐级拼接（joinPath 沿用组件内路径口径）
				const ancestors: string[] = [];
				for (const name of names.slice(0, -1)) {
					ancestors.push(
						joinPath(ancestors[ancestors.length - 1] ?? myWorkspaceDir, name),
					);
				}
				// 目标行 path 按组件口径重建，保证与 flatList 里的 path 完全一致
				const targetPath = joinPath(
					ancestors[ancestors.length - 1] ?? myWorkspaceDir,
					names[names.length - 1]!,
				);
				for (const dir of ancestors) expandedRef.current.add(dir);

				const entries = await loadDir(myWorkspaceDir);
				if (!isCurrent()) return;
				const rootNodes: FlatNode[] = entries.map((e) => ({
					key: e.path,
					entry: e,
					depth: 0,
					expanded: expandedRef.current.has(e.path),
					hasChildren: e.isDir
						? expandedRef.current.has(e.path)
							? true
							: null
						: null,
				}));
				const fullTree = await rebuildExpanded(rootNodes);
				if (!isCurrent()) return;
				setFlatList(fullTree);
				setSelectedPaths(new Set([targetPath]));
				lastSelectedRef.current = targetPath;
				pendingRevealRef.current = targetPath;
				revealScrollTriedRef.current = false;
			} finally {
				// 只消费仍属于自己的请求，避免清新后发请求
				if (isCurrent()) useExplorerRevealStore.getState().clear();
			}
		})();
	}, [reveal, workspaceDir, loadDir, rebuildExpanded]);

	// 在已渲染的行里按 path 找目标行（虚拟列表只有窗口内的行在 DOM 里）
	const findRenderedRow = (path: string): HTMLElement | null => {
		const rows = treeRef.current?.querySelectorAll<HTMLElement>(
			'.ep-node[data-selected="true"]',
		);
		for (const row of rows ?? []) if (row.dataset.path === path) return row;
		return null;
	};

	// 无依赖：每次提交后处理待滚动行。目标行已渲染则直接滚；还在视口外
	// （虚拟列表只渲染窗口内的行）则让 Virtuoso 按扁平下标滚过去，
	// 再延迟复查一次：窗口换过来后把该行滚到视口中央。
	useEffect(() => {
		const path = pendingRevealRef.current;
		if (!path) return;
		const row = findRenderedRow(path);
		if (row) {
			pendingRevealRef.current = null;
			revealScrollTriedRef.current = false;
			row.scrollIntoView?.({ block: "center" });
			return;
		}
		if (revealScrollTriedRef.current) return; // 本次定位已请求过滚动
		const index = flatListRef.current.findIndex((n) => n.entry.path === path);
		if (index === -1) {
			// 目标不在树里（列表还没走到它）：不再惦记
			pendingRevealRef.current = null;
			return;
		}
		revealScrollTriedRef.current = true;
		virtuosoRef.current?.scrollToIndex({ index, align: "center" });
		revealRecheckRef.current = setTimeout(() => {
			revealRecheckRef.current = null;
			const pending = pendingRevealRef.current;
			if (!pending) return;
			const target = findRenderedRow(pending);
			if (!target) return; // 仍未渲染（极端窗口尺寸）：仅保留选中态
			pendingRevealRef.current = null;
			revealScrollTriedRef.current = false;
			target.scrollIntoView?.({ block: "center" });
		}, 0);
	});

	const handleClick = useCallback(
		(node: FlatNode, e: React.MouseEvent) => {
			// Ctrl/Cmd+点击：toggle 进出选中集（目录不展开，避免与多选冲突）
			if (e.metaKey || e.ctrlKey) {
				const path = node.entry.path;
				setSelectedPaths((prev) => {
					const next = new Set(prev);
					if (next.has(path)) {
						next.delete(path);
						return next;
					}
					// 选中集不含父子同选：最后选中胜出——新节点的祖先与子孙一并退出
					for (const q of prev) {
						if (isDescendantPath(q, path) || isDescendantPath(path, q))
							next.delete(q);
					}
					next.add(path);
					return next;
				});
				lastSelectedRef.current = path;
				return;
			}
			// Shift+点击：从锚点到当前节点按 flatList 索引区间连选（经 latest ref 读最新列表）
			if (e.shiftKey) {
				const list = flatListRef.current;
				const anchor = lastSelectedRef.current;
				const startIdx = anchor
					? list.findIndex((n) => n.entry.path === anchor)
					: list.findIndex((n) => n.entry.path === node.entry.path);
				const endIdx = list.findIndex((n) => n.entry.path === node.entry.path);
				if (startIdx !== -1 && endIdx !== -1) {
					const [lo, hi] =
						startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
					// 块内父目录胜出：已被选中祖先覆盖的子孙不再单独选中
					const range = list.slice(lo, hi + 1).map((n) => n.entry.path);
					setSelectedPaths(
						new Set(range.filter((p) => !range.some((q) => isDescendantPath(p, q)))),
					);
				}
				return;
			}
			// 无修饰键：清除多选、单选当前节点；目录同时展开/折叠（保留文件树展开语义）
			setSelectedPaths(new Set([node.entry.path]));
			lastSelectedRef.current = node.entry.path;
			if (node.entry.isDir) toggleDir(node);
		},
		[toggleDir],
	);

	const handleDoubleClick = useCallback(
		(node: FlatNode) => {
			if (!node.entry.isDir) onOpenFile(node.entry.path);
		},
		[onOpenFile],
	);

	const handleContextMenu = useCallback(
		(e: React.MouseEvent, node: FlatNode) => {
			e.preventDefault();
			e.stopPropagation();
			// 右键节点在选中集内且 >1 项：分享所选；
			// 否则（含右键未选中节点）：按文件树惯例单选该节点并弹单文件菜单
			if (selectedPaths.size > 1 && selectedPaths.has(node.entry.path)) {
				setCtxMenu({
					x: e.clientX,
					y: e.clientY,
					entry: node.entry,
					sel: [...selectedPaths],
				});
				return;
			}
			setSelectedPaths(new Set([node.entry.path]));
			lastSelectedRef.current = node.entry.path;
			setCtxMenu({
				x: e.clientX,
				y: e.clientY,
				entry: node.entry,
				sel: [node.entry.path],
			});
		},
		[selectedPaths],
	);

	const handleReveal = useCallback(
		async (path: string) => {
			try {
				await revealFile(path);
			} catch {
				addToast(t("explorer.revealFailed"), "error");
			}
		},
		[addToast, t],
	);

	// 拖拽到输入框生成绝对路径引用：dispatch 自定义事件，由 Composer 监听并插入
	const startDrag = useCallback(
		(e: React.PointerEvent, node: FlatNode) => {
			if (e.button !== 0) return;
			e.preventDefault();
			const el = e.currentTarget as HTMLElement;
			el.setPointerCapture(e.pointerId);
			const fpath = node.entry.path,
				fname = node.entry.name;
			// 绝对路径全正斜杠（Windows 盘符/拼接处归一），避免 joinPath 在 Windows 产出混合分隔符。
			const ref = fpath.replace(/\\/g, "/");
			let dragging = false;
			let ghost: HTMLElement | null = null;

			const onMove = (ev: PointerEvent) => {
				if (
					!dragging &&
					Math.abs(ev.clientX - e.clientX) < 5 &&
					Math.abs(ev.clientY - e.clientY) < 5
				)
					return;
				if (!dragging) {
					dragging = true;
					ghost = document.createElement("div");
					ghost.className = "ep-drag-ghost";
					ghost.textContent = fname;
					document.body.appendChild(ghost);
				}
				if (ghost) {
					ghost.style.left = ev.clientX + "px";
					ghost.style.top = ev.clientY + "px";
				}
			};

			const onUp = (upEv: PointerEvent) => {
				el.releasePointerCapture(upEv.pointerId);
				el.removeEventListener("pointermove", onMove);
				el.removeEventListener("pointerup", onUp);
				const ghostEl = ghost;
				ghost = null;
				if (ghostEl) ghostEl.remove();
				if (!dragging) return;
				const target = document.elementFromPoint(upEv.clientX, upEv.clientY);
				// 命中输入框才插入：textarea（原生）或 contentEditable 编辑器（[role=textbox]）
				const hitEditor = target?.closest(
					"textarea, [contenteditable], [role='textbox']",
				);
				if (hitEditor) {
					// 文件 chip token #[绝对路径]（文件/文件夹一视同仁）：绝对路径不依赖会话 cwd
					// 即可解析，经 insert-mention 事件由 ComposerInput 插到编辑器光标处
					// （state 驱动 textToHtml 重渲染出 chip-file 胶囊），发送时
					// expandTokens 展开为 #path:绝对路径。
					// 携带松手坐标：输入框没有缓存光标时，用落点（caretRangeFromPoint）定位插入位置。
					window.dispatchEvent(
						new CustomEvent("wa-pi:insert-mention", {
							detail: {
								text: `#[${ref}] `,
								x: upEv.clientX,
								y: upEv.clientY,
							},
						}),
					);
				}
			};

			el.addEventListener("pointermove", onMove);
			el.addEventListener("pointerup", onUp);
		},
		[],
	);

	if (!workspaceDir) {
		return <div className="ep-empty">{t("explorer.emptyNoWorkspace")}</div>;
	}
	if (error) {
		return <div className="ep-empty">{t("explorer.loadFailed", { error })}</div>;
	}
	if (loading && flatList.length === 0) {
		return <div className="ep-empty">{t("common.loading")}</div>;
	}

	return (
		<div className="ep-tree" data-testid="explorer-panel" ref={treeRef}>
			{/* 虚拟滚动：行高固定 24px（.ep-node），只渲染视口内行，大目录不再全量挂载 DOM */}
			<Virtuoso
				ref={virtuosoRef}
				data={flatList}
				fixedItemHeight={24}
				itemContent={(_, node) => (
					<ExplorerRow
						node={node}
						showExt={showExt}
						selected={selectedPaths.has(node.entry.path)}
						onClick={handleClick}
						onDoubleClick={handleDoubleClick}
						onContextMenu={handleContextMenu}
						onPointerDown={startDrag}
					/>
				)}
			/>
			{ctxMenu && (
				<ExplorerContextMenu
					x={ctxMenu.x}
					y={ctxMenu.y}
					entry={ctxMenu.entry}
					sel={ctxMenu.sel}
					onClose={() => setCtxMenu(null)}
					onReveal={handleReveal}
					onShare={(paths) => setSharePaths(paths)}
					t={t}
				/>
			)}
			{sharePaths && (
				<ShareResultModal
					paths={sharePaths}
					projectName={projectName}
					onClose={() => setSharePaths(null)}
				/>
			)}
		</div>
	);
}
