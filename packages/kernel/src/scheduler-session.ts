/**
 * 定时任务执行前的会话准备：决定本次执行复用已有会话（继承上下文）还是新建会话。
 *
 * 规则集中在 @wa-pi/shared 的 buildSchedulerSessionId（继承开用代际号、关用时间戳），
 * 这里只负责「查会话是否存在 → 建目录 / 拆残留进程」这些带副作用的编排，
 * 不依赖 kernel 的 index.ts（真实依赖由调用方以 deps 注入，便于单测）。
 */
import {
	SYSTEM_PROJECT_ID,
	buildContextInheritPrefix,
	buildSchedulerSessionId,
} from "@wa-pi/shared";
import type { ScheduledTask } from "@wa-pi/shared";

export interface SchedulerSessionDeps {
	/** 读取已有会话（用到 id 与归属项目） */
	loadSessions(): Promise<{ id: string; projectId: string }[]>;
	/** 任务是否归属默认工作区（默认工作区需要为每个新会话建 workdir 子目录） */
	isSystemProject: boolean;
	/** 为新会话创建默认工作区的 workdir 子目录 */
	makeWorkdir(createdAt: number): Promise<void>;
	/** 会话进程是否还活着 */
	isSessionAlive(sessionId: string): boolean;
	/** 拆掉会话进程（复用会话前先清掉上次执行的残留进程） */
	disposeSession(sessionId: string): Promise<void>;
	/** 纠正会话归属项目（任务被移动到别的项目后，复用的会话必须按新项目算 cwd） */
	setSessionProjectId(id: string, projectId: string): Promise<void>;
}

/**
 * 准备本次执行的会话。
 * - 会话已存在且继承开：复用会话（保留历史），不建目录，先拆掉残留进程；
 * - 否则：新建会话（默认工作区建目录），无历史。
 */
export async function prepareSchedulerSession(
	deps: SchedulerSessionDeps,
	task: Pick<
		ScheduledTask,
		"id" | "inheritContext" | "contextEpoch" | "projectId"
	>,
	now: number = Date.now(),
): Promise<{ sessionId: string; createdAt?: number; hasHistory: boolean }> {
	const sessionId = buildSchedulerSessionId(task, now);
	// 归属归一：项目缺省即默认工作区（与 executeRun 里的 projectId 归一同一口径）
	const projectId = task.projectId ?? SYSTEM_PROJECT_ID;
	const session = (await deps.loadSessions()).find((s) => s.id === sessionId);
	const exists = session !== undefined;
	// 任务被移动到别的项目后会话 id 不变（不含 projectId）：先把会话归属改到新项目，
	// 否则 createSession 幂等返回旧记录、agent 侧按旧记录的 projectId 算 cwd（会在
	// 新项目目录下建出时间戳目录，或整个会话跑在默认工作区根目录）。
	if (session && session.projectId !== projectId) {
		await deps.setSessionProjectId(sessionId, projectId);
	}
	// 继承关（显式 false）时即使同 id 会话存在也不注入历史
	const hasHistory = exists && task.inheritContext !== false;
	// 复用会话不需要新的 createdAt（沿用会话记录里原有的值）
	const createdAt = exists ? undefined : now;
	// 只有新建会话才需要工作区目录
	if (!exists && deps.isSystemProject) await deps.makeWorkdir(now);
	// 复用会话：先拆掉可能残留的进程，避免旧进程占着同一会话 id
	if (hasHistory && deps.isSessionAlive(sessionId)) {
		await deps.disposeSession(sessionId);
	}
	return { sessionId, createdAt, hasHistory };
}

/**
 * 组装本次执行要发送的任务指令：复用历史会话（继承开且有历史）时，
 * 在展开后的指令前拼上继承说明前缀，否则原样返回指令。
 * 纯函数单独导出，executeRun 只做接线，拼接行为用单测钉住。
 */
export function assembleSchedulerPrompt(
	task: Pick<ScheduledTask, "inheritContext">,
	hasHistory: boolean,
	expandedPrompt: string,
): string {
	const prefix = buildContextInheritPrefix(task, hasHistory);
	return prefix ? `${prefix}\n\n${expandedPrompt}` : expandedPrompt;
}
