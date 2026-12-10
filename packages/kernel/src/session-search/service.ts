// 会话正文搜索服务：把索引库、项目会话列表与可见性规则粘在一起。
//
// - notify(sessionId)：message_end / 回收站恢复后增量同步该会话；
// - backfill()：启动后空闲回填全部可见会话，完成后 ready = true；
// - search(q)：查询前按当前可见会话过滤（防索引滞后），结果按会话 lastActivity 倒序。
import type { Database } from "bun:sqlite";
import type { SessionSearchHit } from "@wa-pi/shared";
import type { ProjectStore } from "../project-store";
import { openSessionSearchDb } from "./db";
import { isSearchableSession } from "./extract";
import {
	backfillSessions,
	removeSessions as removeIndexedSessions,
	syncSession,
} from "./indexer";
import { searchSessions } from "./search";

export interface SessionSearchService {
	/** 增量同步单个会话（回填进行中再次触发时由索引器串行化） */
	notify(sessionId: string): Promise<void>;
	/** 硬删会话后清掉其索引行 */
	removeSessions(ids: string[]): void;
	/** 回填全部可见会话 */
	backfill(): Promise<{ done: number; total: number }>;
	/** 回填是否已完成（前端据此显示「整理中…」） */
	isReady(): boolean;
	search(
		q: string,
		limit?: number,
	): Promise<{ ready: boolean; results: SessionSearchHit[] }>;
}

export function createSessionSearchService(deps: {
	waPiDir: string;
	projectStore: ProjectStore;
}): SessionSearchService {
	const db: Database = openSessionSearchDb(deps.waPiDir);
	let ready = false;

	return {
		async notify(sessionId: string): Promise<void> {
			// fire-and-forget 调用（message_end / trash:restore）：索引是派生数据，
			// 读项目列表或同步失败都只跳过本次，不能把拒绝抛到调用方
			try {
				const data = await deps.projectStore.load();
				const session = data.sessions.find((s) => s.id === sessionId);
				if (!session || !isSearchableSession(session) || !session.piSessionFile) {
					return;
				}
				await syncSession(db, {
					id: session.id,
					piSessionFile: session.piSessionFile,
				});
			} catch {
				// 文件暂时不可读（被删/迁移中）：下次触发再试，不影响请求
			}
		},

		removeSessions(ids: string[]): void {
			removeIndexedSessions(db, ids);
		},

		async backfill(): Promise<{ done: number; total: number }> {
			const { sessions } = await deps.projectStore.loadActive();
			const targets = sessions
				.filter((s) => isSearchableSession(s) && !!s.piSessionFile)
				.map((s) => ({ id: s.id, piSessionFile: s.piSessionFile }));
			const result = await backfillSessions(db, targets, { budgetMs: 50 });
			ready = true;
			return result;
		},

		isReady(): boolean {
			return ready;
		},

		async search(q: string, limit = 50) {
			const { sessions } = await deps.projectStore.loadActive();
			const activity = new Map<string, number>();
			for (const session of sessions) {
				if (!isSearchableSession(session)) continue;
				activity.set(session.id, session.lastActivity ?? session.createdAt ?? 0);
			}
			const results = searchSessions(db, q, new Set(activity.keys()), limit);
			// 规格 §6.1：会话按 lastActivity 倒序（搜索层按命中消息 ts 排，这里再按会话活动重排）
			results.sort(
				(a, b) =>
					(activity.get(b.sessionId) ?? 0) - (activity.get(a.sessionId) ?? 0),
			);
			return { ready, results };
		},
	};
}
