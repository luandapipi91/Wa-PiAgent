/**
 * 定时任务「清空上下文」清理器
 *
 * 删除任务 / 清空上下文时，连带清理该任务的历史执行会话：
 * 进程（agent）→ 转录文件（piSessionFile）→ 会话记录（projectStore）。
 * 顺序写死：若先删文件后拆进程，仍在跑的孤儿进程会继续写同名文件，
 * 留下删不干净的残骸。
 */
import { unlink } from "node:fs/promises";
import { matchTaskSessionIds } from "@wa-pi/shared";
import type { ScheduledTask, TaskFileData } from "@wa-pi/shared";

/** purgeTaskContext 的依赖注入（全部可 mock，测试不碰真实进程/文件系统） */
export interface PurgeDeps {
	/** 全量会话记录（id + 转录文件路径） */
	loadSessions(): Promise<{ id: string; piSessionFile?: string }[]>;
	/** 任务是否有在飞执行 */
	isRunning(taskId: string): boolean;
	/** 取消在飞执行 */
	cancelRun(taskId: string): Promise<unknown>;
	/** 会话 pi 进程是否存活 */
	isSessionAlive(sessionId: string): boolean;
	/** 拆掉会话进程（真删除时 dropPending 一并清掉排队消息） */
	disposeSession(
		sessionId: string,
		opts?: { dropPending?: boolean },
	): Promise<void>;
	/** 删除转录文件 */
	removeFile(path: string): Promise<void>;
	/** 物理删除会话记录 */
	deleteRecords(ids: string[]): Promise<void>;
}

/** 从运行时对象组装 PurgeDeps（ws-server 与 index.ts 共用，避免两处各写一份接法） */
export interface PurgeSources {
	projectStore: {
		load(): Promise<{ sessions: { id: string; piSessionFile?: string }[] }>;
		permanentlyDeleteSessions(ids: string[]): Promise<void>;
	};
	agentManager: {
		isSessionAlive(sessionId: string): boolean;
		disposeSession(
			sessionId: string,
			opts?: { dropPending?: boolean },
		): Promise<void>;
	};
	getScheduler():
		| {
				isRunning(taskId: string): boolean;
				cancelRun(taskId: string): Promise<unknown>;
		  }
		| undefined;
}

export function buildPurgeDeps(src: PurgeSources): PurgeDeps {
	return {
		loadSessions: async () => (await src.projectStore.load()).sessions,
		isRunning: (id) => src.getScheduler()?.isRunning(id) ?? false,
		cancelRun: (id) => {
			const s = src.getScheduler();
			if (!s) throw new Error("调度器尚未就绪");
			return s.cancelRun(id);
		},
		isSessionAlive: (id) => src.agentManager.isSessionAlive(id),
		disposeSession: (id, opts) => src.agentManager.disposeSession(id, opts),
		removeFile: (p) => unlink(p),
		deleteRecords: (ids) => src.projectStore.permanentlyDeleteSessions(ids),
	};
}

/**
 * 清理某任务的全部历史执行会话，返回清理的会话数。
 * 顺序：取消在飞 → 匹配会话 → 逐个拆进程 → 逐个删文件 → 删记录。
 */
export async function purgeTaskContext(
	deps: PurgeDeps,
	taskId: string,
): Promise<number> {
	// 1. 在飞执行先取消：否则执行中的进程会在清理后继续写同名会话文件
	if (deps.isRunning(taskId)) await deps.cancelRun(taskId);

	// 2. 锚定匹配该任务的会话（sched-{taskId}-{n}），没有就直接完事
	const sessions = await deps.loadSessions();
	const targets = matchTaskSessionIds(
		sessions.map((s) => s.id),
		taskId,
	);
	if (targets.length === 0) return 0;
	const fileById = new Map(
		sessions
			.filter((s) => s.piSessionFile != null)
			.map((s) => [s.id, s.piSessionFile as string]),
	);

	// 3. 先拆进程：真删除语义，排队消息一并清掉
	for (const id of targets) {
		if (deps.isSessionAlive(id))
			await deps.disposeSession(id, { dropPending: true });
	}

	// 4. 删转录文件：失败只警告不中断——文件删不掉不该卡住记录删除
	for (const id of targets) {
		const file = fileById.get(id);
		if (!file) continue;
		try {
			await deps.removeFile(file);
		} catch (err) {
			console.warn(
				`[scheduler] 清空上下文：删除会话 ${id} 的转录文件失败（${file}）:`,
				err,
			);
		}
	}

	// 5. 最后删会话记录
	await deps.deleteRecords(targets);
	return targets.length;
}

/**
 * 清空上下文后的全字段写回输入：从原任务抄全部用户可配置字段。
 * 漏抄任何一个字段都会把用户配置静默清空，故抽出纯函数并用测试锁死
 * 字段清单；未来给 TaskFileData 加必填字段时，此处漏抄直接编译报错。
 */
export function buildResetContextInput(
	task: ScheduledTask,
	projectId: string,
): TaskFileData & { prompt: string } {
	return {
		name: task.name,
		schedule: task.schedule,
		agentId: task.agentId,
		// model null（前端「跟随默认」）归一为 undefined，保持存储里 model 仅 string|undefined
		model: typeof task.model === "string" ? task.model : undefined,
		enabled: task.enabled,
		inheritContext: task.inheritContext,
		// 代际 +1 开启新上下文代际，参与后续会话 id 计算
		contextEpoch: (task.contextEpoch ?? 1) + 1,
		projectId,
		prompt: task.prompt,
	};
}
