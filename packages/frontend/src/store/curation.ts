import { create } from "zustand";
import type {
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
 * - GET /api/memories/curation/revisions
 * 写操作（pause / model / run / rollback）成功后统一 fetchAll 刷新，
 * 保证卡片上的状态、运行历史与修订列表始终反映服务端最新值。
 */
interface CurationState {
	status: MemoryCurationStatusPayload | null;
	runs: MemoryCurationRunRecord[];
	revisions: MemoryCurationRevisionMeta[];
	loading: boolean;
	/** 写操作进行中：暂停/模型/运行/回滚按钮防重入 */
	acting: boolean;
	/** 立即执行进行中（与普通自动化任务一致的「执行中」状态） */
	running: boolean;
	/** 拉取三项只读数据（并发）；任一失败仅记日志，不清空已有数据 */
	fetchAll: () => Promise<void>;
	/** 暂停/恢复（POST pause）；返回是否成功 */
	setPaused: (paused: boolean) => Promise<boolean>;
	/** 设置整理模型（null = 跟随默认；PUT model）；返回是否成功 */
	setModel: (model: string | null) => Promise<boolean>;
	/** 立即运行一次（POST run）；返回是否成功 */
	runNow: () => Promise<boolean>;
	/** 回滚到修订（POST revisions/:id/rollback，回滚本身也记一版）；返回是否成功 */
	rollback: (revisionId: string) => Promise<boolean>;
}

/** 三项只读数据并发拉取；带序号防过期响应覆盖 */
let fetchSeq = 0;

export const useCurationStore = create<CurationState>((set, get) => ({
	status: null,
	runs: [],
	revisions: [],
	loading: false,
	acting: false,
	running: false,

	fetchAll: async () => {
		const seq = ++fetchSeq;
		set({ loading: true });
		const [statusRes, runsRes, revisionsRes] = await Promise.allSettled([
			api.get("/api/memories/curation/status"),
			api.get("/api/memories/curation/runs?limit=20"),
			api.get("/api/memories/curation/revisions"),
		]);
		if (seq !== fetchSeq) return; // 过期响应：已有更新请求接管，丢弃
		const next: Partial<CurationState> = { loading: false };
		if (statusRes.status === "fulfilled") {
			const data: any = statusRes.value;
			if (data?.type === "memory:curation:status:get")
				next.status = data.status ?? null;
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
			const data: any = revisionsRes.value;
			if (data?.type === "memory:curation:revisions:list")
				next.revisions = data.revisions ?? [];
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

	runNow: async () => {
		set({ acting: true, running: true });
		try {
			await api.post("/api/memories/curation/run");
			await get().fetchAll();
			return true;
		} catch (err) {
			console.error("[curation] 立即运行失败:", err);
			return false;
		} finally {
			set({ acting: false, running: false });
		}
	},

	rollback: async (revisionId) => {
		set({ acting: true });
		try {
			await api.post(
				`/api/memories/curation/revisions/${encodeURIComponent(revisionId)}/rollback`,
			);
			await get().fetchAll();
			return true;
		} catch (err) {
			console.error("[curation] 回滚修订失败:", err);
			return false;
		} finally {
			set({ acting: false });
		}
	},
}));
