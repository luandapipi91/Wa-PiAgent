// background-tasks.ts — 后台任务全局状态
// kernel 经 SSE 广播 background-task:changed（running → 终态），
// 这里转成 zustand 状态供 BackgroundTaskCard 内联卡片订阅与角标计数。
// store 不做乐观更新（与 scheduler.cancelTaskRun 同口径）：请求成功后以 kernel
// 返回对账本地状态；失败 toast 提示并向上抛（调用方可忽略）。
import { create } from "zustand";
import type {
	BackgroundTaskChangedEvent,
	BackgroundTaskRecord,
} from "@wa-pi/shared";
import { api } from "../api-client";
import { onEventType } from "../events";
import i18n from "../i18n";
import { useToastStore } from "./toast";

export interface BackgroundTasksState {
	/** 会话 id → (任务 id → 记录) */
	tasksBySession: Record<string, Record<string, BackgroundTaskRecord>>;
	/** GET 列表，整体替换该会话 */
	fetchTasks(sessionId: string): Promise<void>;
	/** SSE 事件与 cancel 返回的任务对账入口 */
	upsert(task: BackgroundTaskRecord): void;
	/** POST 取消；成功 upsert 返回的 task；失败 toast 并抛 */
	cancel(sessionId: string, taskId: string): Promise<void>;
	/** DELETE 单条记录；成功本地删除；失败 toast 并抛 */
	remove(sessionId: string, taskId: string): Promise<void>;
	/** POST 清理终态记录；成功 fetchTasks 对账 */
	clearFinished(sessionId: string): Promise<void>;
	/** 派生：该会话运行中任务数（角标） */
	runningCount(sessionId: string): number;
}

// sessionId/taskId 会拼进 URL path 段，编码后再拼接（照 scheduler.encodeTaskId）
const enc = (id: string) => encodeURIComponent(id);

export const useBackgroundTasksStore = create<BackgroundTasksState>(
	(set, get) => ({
		tasksBySession: {},

		fetchTasks: async (sessionId) => {
			const res = (await api.get(
				`/api/sessions/${enc(sessionId)}/background-tasks`,
			)) as any;
			const tasks = (res?.tasks ?? []) as BackgroundTaskRecord[];
			// 整体替换该会话（kernel 列表即权威快照，不做合并）
			const byId: Record<string, BackgroundTaskRecord> = {};
			for (const t of tasks) byId[t.id] = t;
			set((s) => ({
				tasksBySession: { ...s.tasksBySession, [sessionId]: byId },
			}));
		},

		upsert: (task) =>
			set((s) => ({
				tasksBySession: {
					...s.tasksBySession,
					[task.sessionId]: {
						...s.tasksBySession[task.sessionId],
						[task.id]: task,
					},
				},
			})),

		cancel: async (sessionId, taskId) => {
			try {
				const res = (await api.post(
					`/api/sessions/${enc(sessionId)}/background-tasks/${enc(taskId)}/cancel`,
					{},
				)) as any;
				// 不做乐观更新：kernel 返回取消后的记录，以此对账
				if (res?.task) get().upsert(res.task as BackgroundTaskRecord);
			} catch (e) {
				useToastStore.getState().add(i18n.t("background.cancelFailed"), "error");
				throw e;
			}
		},

		remove: async (sessionId, taskId) => {
			try {
				await api.del(
					`/api/sessions/${enc(sessionId)}/background-tasks/${enc(taskId)}`,
				);
				set((s) => {
					const byId = { ...s.tasksBySession[sessionId] };
					delete byId[taskId];
					return {
						tasksBySession: { ...s.tasksBySession, [sessionId]: byId },
					};
				});
			} catch (e) {
				useToastStore.getState().add(i18n.t("background.deleteFailed"), "error");
				throw e;
			}
		},

		clearFinished: async (sessionId) => {
			try {
				await api.post(
					`/api/sessions/${enc(sessionId)}/background-tasks/clear-finished`,
					{},
				);
			} catch (e) {
				useToastStore
					.getState()
					.add(i18n.t("background.clearFailed"), "error");
				throw e;
			}
			// 清理后列表已变，拉一次列表对账（失败时不触发）
			await get().fetchTasks(sessionId);
		},

		runningCount: (sessionId) => {
			const byId = get().tasksBySession[sessionId];
			if (!byId) return 0;
			let n = 0;
			for (const t of Object.values(byId)) {
				if (t.status === "running") n++;
			}
			return n;
		},
	}),
);

// 模块加载即订阅（onEventType 内部幂等建立 SSE 连接）
onEventType("background-task:changed", (e) => {
	useBackgroundTasksStore
		.getState()
		.upsert((e as BackgroundTaskChangedEvent).task);
});
