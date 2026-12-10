import type { SessionEntity } from "@wa-pi/shared";
import type { SearchMatch } from "../fs-client";

/** 命令面板「全部文件」最多展示条数 */
export const PALETTE_FILE_CAP_ALL = 8;

/** 文件直接位于项目根目录时的目录提示 */
const ROOT_HINT = "（项目根目录）";

/** 统一路径分隔符，便于跨平台比较（Windows 路径用反斜杠） */
const toPosix = (p: string): string => p.replace(/\\/g, "/");

/**
 * 可被命令面板搜索的会话：排除软删、预热占位、IM 渠道、定时任务执行的会话。
 * source 是主判据（im/scheduler），im-/sched- 前缀仅对存量数据兜底。
 */
export function visibleSessionsForSearch(sessions: SessionEntity[]): SessionEntity[] {
	return sessions.filter(
		(s) =>
			!s.deletedAt &&
			!s.placeholder &&
			s.source !== "im" &&
			s.source !== "scheduler" &&
			!s.id.startsWith("im-") &&
			!s.id.startsWith("sched-"),
	);
}

/**
 * 按标题做大小写不敏感的子串匹配，结果按最后活跃时间倒序
 * （lastActivity 缺失时回退 createdAt，与 util/recentSessions.ts 同口径）
 */
export function filterSessionsByTitle(
	sessions: SessionEntity[],
	query: string,
): SessionEntity[] {
	const q = query.toLowerCase();
	return sessions
		.filter((s) => s.title.toLowerCase().includes(q))
		.sort(
			(a, b) =>
				(b.lastActivity || b.createdAt || 0) -
				(a.lastActivity || a.createdAt || 0),
		);
}

/**
 * 文件匹配排序：名称以关键字开头优先 → 相对 root 的层级浅优先 → 名称字典序。
 * 深度 = 相对路径按分隔符切出的段数 - 1。
 */
export function rankFileMatches(
	matches: SearchMatch[],
	query: string,
	root: string,
): SearchMatch[] {
	const q = query.toLowerCase();
	const rootPrefix = toPosix(root).replace(/\/+$/, "");
	const depthOf = (path: string): number => {
		const p = toPosix(path);
		const rel = p === rootPrefix
			? ""
			: p.startsWith(`${rootPrefix}/`)
				? p.slice(rootPrefix.length + 1)
				: p;
		return Math.max(0, rel.split("/").filter(Boolean).length - 1);
	};
	return [...matches].sort((a, b) => {
		const aStarts = a.name.toLowerCase().startsWith(q) ? 0 : 1;
		const bStarts = b.name.toLowerCase().startsWith(q) ? 0 : 1;
		if (aStarts !== bStarts) return aStarts - bStarts;
		const byDepth = depthOf(a.path) - depthOf(b.path);
		if (byDepth !== 0) return byDepth;
		return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
	});
}

/** 文件所在目录提示：根目录下的文件（或目录本身）显示「（项目根目录）」 */
export function fileDirHint(path: string, root: string): string {
	const p = toPosix(path);
	const rootPrefix = toPosix(root).replace(/\/+$/, "");
	const rel = p === rootPrefix
		? ""
		: p.startsWith(`${rootPrefix}/`)
			? p.slice(rootPrefix.length + 1)
			: p;
	const idx = rel.lastIndexOf("/");
	return idx <= 0 ? ROOT_HINT : rel.slice(0, idx);
}

/** 按关键字字面子串切分文本，命中段标记 hit（小写比较，不按正则解释特殊字符） */
export function splitByQuery(
	text: string,
	query: string,
): Array<{ text: string; hit: boolean }> {
	if (!query) return [{ text, hit: false }];
	const lowerText = text.toLowerCase();
	const lowerQuery = query.toLowerCase();
	const parts: Array<{ text: string; hit: boolean }> = [];
	let from = 0;
	while (true) {
		const at = lowerText.indexOf(lowerQuery, from);
		if (at < 0) {
			if (from < text.length) parts.push({ text: text.slice(from), hit: false });
			break;
		}
		if (at > from) parts.push({ text: text.slice(from, at), hit: false });
		parts.push({ text: text.slice(at, at + query.length), hit: true });
		from = at + query.length;
	}
	if (parts.length === 0) parts.push({ text, hit: false });
	return parts;
}
