// packages/kernel/src/background-task-deliver.ts
// 后台任务终态回写投递器：把任务结果以 steer 消息投回发起会话。
//
// 三分支：会话存活 → 只 steer（运行中则 mid-loop 注入，空闲则开新一轮）；
// 进程已回收 → 先 ensureStarted 再 steer；会话不存在或已软删 → skipped(session_deleted)。
// 全程不抛错：任何异常折叠为 writeBack failed（reason=err.message），不重试。
// onWriteBack（index.ts 传 backgroundTasks.updateWriteBack）在每次 writeBack 状态
// 迁移（pending → sent/skipped/failed）时落盘+广播——重启后启动对账靠盘上 pending
// 识别"投递中 kernel 挂了"的任务。
import type { BackgroundTaskRecord } from "@wa-pi/shared";
import { OUTPUT_TAIL_MAX_LINES } from "@wa-pi/shared";

type WriteBack = NonNullable<BackgroundTaskRecord["writeBack"]>;

/** 会话查找所需的最小投影（deletedAt 存在即视为已软删，与 project-store 的 truthy 判定一致） */
interface SessionLite {
	id: string;
	projectId: string;
	primaryAgent: string;
	deletedAt?: number;
}

/** 结果行的四种取值：成功（退出码 0）/ 失败（退出码 N）/ 超时 / 启动失败（<error>） */
function resultText(task: BackgroundTaskRecord): string {
	if (task.status === "success") return `成功（退出码 ${task.exitCode ?? 0}）`;
	if (task.status === "timeout")
		return `超时（超过 ${task.timeoutSec ?? 0} 秒，已终止）`;
	if (typeof task.exitCode === "number") return `失败（退出码 ${task.exitCode}）`;
	return `启动失败（${task.error ?? "未知错误"}）`;
}

/** 耗时：<X分Y秒>（不足 1 分钟只给秒；按 startedAt→finishedAt 秒级取整） */
function durationText(task: BackgroundTaskRecord): string {
	const start = Date.parse(task.startedAt);
	const end = task.finishedAt ? Date.parse(task.finishedAt) : Date.now();
	const total = Number.isFinite(start) && Number.isFinite(end)
		? Math.max(0, Math.round((end - start) / 1000))
		: 0;
	const m = Math.floor(total / 60);
	const s = total % 60;
	return m > 0 ? `${m}分${s}秒` : `${s}秒`;
}

/**
 * 回写文本（模板钉死，以 [ 开头）：
 *   [后台任务结束] <id>
 *   命令：<command>
 *   结果：<结果取值>  耗时：<X分Y秒>
 *   输出末尾（最后 20 行）：
 *   <tail…>
 *   完整输出：<outputFilePath>
 * 无尾部（outputTail 为空）时省略「输出末尾」两行。
 */
export function formatWriteBackText(task: BackgroundTaskRecord): string {
	const lines: string[] = [
		`[后台任务结束] ${task.id}`,
		`命令：${task.command}`,
		`结果：${resultText(task)}  耗时：${durationText(task)}`,
	];
	if (task.outputTail && task.outputTail.length > 0) {
		lines.push(`输出末尾（最后 ${OUTPUT_TAIL_MAX_LINES} 行）：`, ...task.outputTail);
	}
	lines.push(`完整输出：${task.outputFilePath}`);
	return lines.join("\n");
}

export function createBackgroundTaskDeliverer(deps: {
	agentManager: {
		isSessionAlive(id: string): boolean;
		ensureStarted(
			projectId: string,
			agent: string,
			sessionId: string,
		): Promise<unknown>;
		steerMessage(sessionId: string, text: string): Promise<void>;
	};
	loadSessions: () => Promise<SessionLite[]>;
	/** writeBack 每次状态迁移时回调（index.ts 接 updateWriteBack：落盘+广播）；有则调，无则跳过 */
	onWriteBack?: (taskId: string, writeBack: WriteBack) => Promise<void>;
}): (task: BackgroundTaskRecord) => Promise<BackgroundTaskRecord> {
	const { agentManager, loadSessions, onWriteBack } = deps;
	// onWriteBack 自身异常不得中断投递流程（落盘失败只告警）
	const report = async (taskId: string, wb: WriteBack): Promise<void> => {
		if (!onWriteBack) return;
		try {
			await onWriteBack(taskId, wb);
		} catch (err) {
			console.warn(`[background-task-deliver] writeBack 落盘失败 ${taskId}:`, err);
		}
	};

	return async (task) => {
		const now = () => new Date().toISOString();
		// 先置 pending 并落盘：若投递中途 kernel 挂掉，重启对账能把 pending 修正为 failed(kernel_exit)
		const pending: WriteBack = { status: "pending", at: now() };
		await report(task.id, pending);
		try {
			const session = (await loadSessions()).find((s) => s.id === task.sessionId);
			if (!session || session.deletedAt) {
				const wb: WriteBack = { status: "skipped", at: now(), reason: "session_deleted" };
				await report(task.id, wb);
				return { ...task, writeBack: wb };
			}
			const text = formatWriteBackText(task);
			if (!agentManager.isSessionAlive(task.sessionId))
				await agentManager.ensureStarted(task.projectId, session.primaryAgent, task.sessionId);
			await agentManager.steerMessage(task.sessionId, text);
			const wb: WriteBack = { status: "sent", at: now() };
			await report(task.id, wb);
			return { ...task, writeBack: wb };
		} catch (e) {
			const wb: WriteBack = {
				status: "failed",
				at: now(),
				reason: (e as Error)?.message ?? String(e),
			};
			await report(task.id, wb);
			return { ...task, writeBack: wb };
		}
	};
}

/**
 * 只对结果类终态（success/failed/timeout）投递；cancelled/interrupted 等其余状态
 * 原样返回、不进入 deliverer 主体。index.ts 的 setOnSettled 接线用此包装。
 */
export function deliverIfResult(
	deliverer: (task: BackgroundTaskRecord) => Promise<BackgroundTaskRecord>,
): (task: BackgroundTaskRecord) => Promise<BackgroundTaskRecord> {
	return async (task) => {
		if (task.status !== "success" && task.status !== "failed" && task.status !== "timeout")
			return task;
		return deliverer(task);
	};
}
