import { create } from "zustand";
import type {
	MemoryCurationRevisionDiff,
	MemoryCurationRevisionMeta,
	MemoryCurationRunRecord,
	MemoryCurationStatusPayload,
} from "@wa-pi/shared";
import { api } from "../api-client";

/**
 * 内置记忆整理任务 store（自动化面板内置任务卡片数据源）。
 *
 * 数据全部来自只读 REST：
 * - GET /api/memories/curation/status（含只读提示词）
 * - GET /api/memories/curation/runs?limit=20
 * - GET /api/memories/curation/revisions?offset=&limit=（分页，默认每页 REVISIONS_PAGE_SIZE 条）
 * 写操作（pause / model / run / rollback）成功后统一 fetchAll 刷新，
 * 保证卡片上的状态、运行历史与修订列表始终反映服务端最新值。
 *
 * 「整理中」状态以后端为准：status.running 是后端单飞锁的实时值，fetchAll / fetchStatus
 * 都会把它同步进 store.running——后台定时运行、刷新页面后丢掉的本地状态都能被轮询补回；
 * 本地只在 POST run 期间提前置 true 做即时反馈，返回后仍以服务端为准。
 */
/** 轮询间隔：运行通常持续 2–4 分钟，5 秒足够灵敏，只拉一个轻量 status 请求 */
export const CURATION_POLL_MS = 5000;
/** 修订历史每页条数（服务端分页，limit 固定） */
export const REVISIONS_PAGE_SIZE = 20;
/**
 * 立即运行请求超时：POST /api/memories/curation/run 同步执行完整一轮整理（实测约 1–4 分钟），
 * api-client 默认 30s 会把请求掐断 → 界面误报「运行失败」而后端仍在跑。
 * 取 240s（大于整理时长、小于 kernel Bun idleTimeout 255s 上限）。
 */
export const CURATION_RUN_TIMEOUT_MS = 240_000;
interface CurationState {
	status: MemoryCurationStatusPayload | null;
	runs: MemoryCurationRunRecord[];
	/** 修订列表当前页（created_at 倒序） */
	revisions: MemoryCurationRevisionMeta[];
	/** 修订总数（服务端 total） */
	revisionsTotal: number;
	/** 当前页偏移（revisions 为该页数据） */
	revisionsOffset: number;
	/** 已展开的修订前后对比（按 revisionId 缓存，重复展开不重拉） */
	revisionDiffs: Record<string, MemoryCurationRevisionDiff>;
	loading: boolean;
	/** 写操作进行中：暂停/模型/运行/回滚按钮防重入 */
	acting: boolean;
	/** 立即执行进行中（与普通自动化任务一致的「执行中」状态） */
	running: boolean;
	/** 拉取三项只读数据（并发）；任一失败仅记日志，不清空已有数据；status.running 同步进 running */
	fetchAll: () => Promise<void>;
	/** 只拉 status（轮询用）：同步 status 与 running，不动 runs / revisions */
	fetchStatus: () => Promise<void>;
	/** 只拉修订列表当前页（offset 缺省沿用当前页）：打开弹窗刷新 / 翻页用；失败记日志不动已有数据 */
	fetchRevisions: (offset?: number) => Promise<void>;
	/** 暂停/恢复（POST pause）；返回是否成功 */
	setPaused: (paused: boolean) => Promise<boolean>;
	/** 设置整理模型（模型必选，无「跟随默认」；PUT model）；返回是否成功 */
	setModel: (model: string) => Promise<boolean>;
	/** 立即运行一次（POST run）：group 可选 "all"（默认全部）/ "global" / "project:<UI 项目 id>"；started = 已执行完一轮；skipped = 后端已有运行进行中（单飞），本次未触发；failed = 请求失败 */
	runNow: (group?: string) => Promise<"started" | "skipped" | "failed">;
	/** 回滚到修订（POST revisions/:id/rollback，回滚本身也记一版）；返回是否成功 */
	rollback: (revisionId: string) => Promise<boolean>;
	/** 拉取某条修订的前后对比（GET revisions/:id）；已缓存直接返回；失败返回 null */
	fetchRevisionDiff: (revisionId: string) => Promise<MemoryCurationRevisionDiff | null>;
}

/** 三项只读数据并发拉取；带序号防过期响应覆盖 */
let fetchSeq = 0;

/** 修订分页响应 → store 字段（total 缺省按本页条数，兼容旧后端） */
function revisionsPageOf(data: any, offset: number): Partial<CurationState> {
	if (data?.type !== "memory:curation:revisions:list") return {};
	return {
		revisions: data.revisions ?? [],
		revisionsTotal: typeof data.total === "number" ? data.total : (data.revisions?.length ?? 0),
		revisionsOffset: typeof data.offset === "number" ? data.offset : offset,
	};
}

export const useCurationStore = create<CurationState>((set, get) => ({
	status: null,
	runs: [],
	revisions: [],
	revisionsTotal: 0,
	revisionsOffset: 0,
	revisionDiffs: {},
	loading: false,
	acting: false,
	running: false,

	fetchAll: async () => {
		const seq = ++fetchSeq;
		set({ loading: true });
		const offset = get().revisionsOffset;
		const [statusRes, runsRes, revisionsRes] = await Promise.allSettled([
			api.get("/api/memories/curation/status"),
			api.get("/api/memories/curation/runs?limit=20"),
			api.get(`/api/memories/curation/revisions?offset=${offset}&limit=${REVISIONS_PAGE_SIZE}`),
		]);
		if (seq !== fetchSeq) return; // 过期响应：已有更新请求接管，丢弃
		const next: Partial<CurationState> = { loading: false };
		if (statusRes.status === "fulfilled") {
			const data: any = statusRes.value;
			if (data?.type === "memory:curation:status:get") {
				next.status = data.status ?? null;
				next.running = data.status?.running === true;
			}
		} else {
			console.error("[curation] 加载任务状态失败:", statusRes.reason);
		}
		if (runsRes.status === "fulfilled") {
			const data: any = runsRes.value;
			if (data?.type === "memory:curation:runs:list")
				next.runs = data.runs ?? [];
		} else {
			console.error("[curation] 加载运行历史失败:", runsRes.reason);
		}
		if (revisionsRes.status === "fulfilled") {
			Object.assign(next, revisionsPageOf(revisionsRes.value, offset));
		} else {
			console.error("[curation] 加载修订列表失败:", revisionsRes.reason);
		}
		set(next);
	},

	setPaused: async (paused) => {
		set({ acting: true });
		try {
			await api.post("/api/memories/curation/pause", { paused });
			await get().fetchAll();
			return true;
		} catch (err) {
			console.error("[curation] 暂停/恢复失败:", err);
			return false;
		} finally {
			set({ acting: false });
		}
	},

	setModel: async (model) => {
		set({ acting: true });
		try {
			await api.put("/api/memories/curation/model", { model });
			await get().fetchAll();
			return true;
		} catch (err) {
			console.error("[curation] 设置整理模型失败:", err);
			return false;
		} finally {
			set({ acting: false });
		}
	},

	runNow: async (group) => {
		// 本地先置 running 做即时反馈；POST 返回时后端 scan 已结束，最终以 fetchAll 的 status.running 为准
		set({ acting: true, running: true });
		try {
			const body =
				group === "global"
					? { group: "global" }
					: typeof group === "string" && group.startsWith("project:")
						? { group: "project", projectId: group.slice("project:".length) }
						: undefined;
			const data: any = await api.post("/api/memories/curation/run", body, CURATION_RUN_TIMEOUT_MS);
			await get().fetchAll();
			// 后端单飞：已有运行进行中时直接返回 skipped（HTTP 200），不算「已触发」
			return data?.run?.status === "skipped" ? "skipped" : "started";
		} catch (err) {
			console.error("[curation] 立即运行失败:", err);
			return "failed";
		} finally {
			set({ acting: false, running: get().status?.running === true });
		}
	},

	fetchStatus: async () => {
		try {
			const data: any = await api.get("/api/memories/curation/status");
			if (data?.type !== "memory:curation:status:get") return;
			set({ status: data.status ?? null, running: data.status?.running === true });
		} catch (err) {
			console.error("[curation] 轮询任务状态失败:", err);
		}
	},

	fetchRevisions: async (offset) => {
		const target = offset ?? get().revisionsOffset;
		set({ loading: true });
		try {
			const data: any = await api.get(
				`/api/memories/curation/revisions?offset=${target}&limit=${REVISIONS_PAGE_SIZE}`,
			);
			if (data?.type !== "memory:curation:revisions:list") return;
			set(revisionsPageOf(data, target));
		} catch (err) {
			console.error("[curation] 加载修订列表失败:", err);
		} finally {
			set({ loading: false });
		}
	},

	rollback: async (revisionId) => {
		set({ acting: true });
		try {
			await api.post(
				`/api/memories/curation/revisions/${encodeURIComponent(revisionId)}/rollback`,
			);
			// 回滚改变了当前库：最新修订的「修订后」会变，清掉缓存让下次展开重拉；
			// 回滚本身记一版在最新处 → 回到第一页让用户看到
			set({ revisionDiffs: {}, revisionsOffset: 0 });
			await get().fetchAll();
			return true;
		} catch (err) {
			console.error("[curation] 回滚修订失败:", err);
			return false;
		} finally {
			set({ acting: false });
		}
	},

	fetchRevisionDiff: async (revisionId) => {
		const cached = get().revisionDiffs[revisionId];
		if (cached) return cached;
		try {
			const data: any = await api.get(
				`/api/memories/curation/revisions/${encodeURIComponent(revisionId)}`,
			);
			if (data?.type !== "memory:curation:revision:get") return null;
			set((s) => ({ revisionDiffs: { ...s.revisionDiffs, [revisionId]: data.diff } }));
			return data.diff;
		} catch (err) {
			console.error("[curation] 加载修订对比失败:", err);
			return null;
		}
	},
}));
