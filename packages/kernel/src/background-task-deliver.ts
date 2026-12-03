// packages/kernel/src/background-task-deliver.ts
// 后台任务终态回写投递器：结果改走 pi 定制消息通道，不再进 kernel 引导槽/排队列表。
//
// 分支：会话 active（运行中/冷启动排队中）→ tasks.holdDelivery 暂存，不投递，
//   等桥接扩展在轮次间隙经 /bridge/background-results 取走注入；
//   空闲 → 先 holdDelivery 暂存，再 invokeBackgroundNotify 唤起扩展命令（命令从暂存取结果起一轮，不 steer）；
//   进程已回收 → 先 ensureStarted 再唤起；命令未注册 → 回退 steerMessage（旧行为兜底）；
//   会话不存在或已软删 → skipped(session_deleted)。
// flushHeldDeliveries 是 agent_settled 兵底：结果在最后一轮之后到达、run 结束前没经过
//   turn_end 的竞态下，由 kernel 主动唤起扩展命令消费暂存。
// 全程不抛错：任何异常折叠为 writeBack failed（reason=err.message），不重试。
// onWriteBack（index.ts 传 backgroundTasks.updateWriteBack）在每次 writeBack 状态
// 迁移（pending → sent/skipped/failed）时落盘+广播——重启后启动对账靠盘上 pending
// 识别"投递中 kernel 挂了"的任务。
import type { BackgroundTaskManager } from "./background-tasks";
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

/** 暂存面（BackgroundTaskManager 的回写暂存子集，测试可 fake） */
type HeldDeliveries = Pick<
	BackgroundTaskManager,
	"holdDelivery" | "hasHeldDeliveries" | "takeDeliveries" | "heldTaskIds"
>;

export function createBackgroundTaskDeliverer(deps: {
	agentManager: {
		isSessionAlive(id: string): boolean;
		/** 会话 active（含冷启动 + prompt 排队语义）；传 true 表示"有消息要排"意图 */
		isSessionActive(sessionId: string, promptQueued: boolean): boolean;
		/** 唤起 __!wa_pi_bg_notify 扩展命令起一轮；未注册/失败返回 false */
		invokeBackgroundNotify(sessionId: string): Promise<boolean>;
		/** 回退通道：命令未注册时直接 steer（旧行为） */
		steerMessage(sessionId: string, text: string): Promise<void>;
		ensureStarted(
			projectId: string,
			agent: string,
			sessionId: string,
		): Promise<unknown>;
	};
	/** 回写暂存面（index.ts 传 backgroundTasks） */
	tasks: HeldDeliveries;
	loadSessions: () => Promise<SessionLite[]>;
	/** writeBack 每次状态迁移时回调（index.ts 接 updateWriteBack：落盘+广播）；有则调，无则跳过 */
	onWriteBack?: (taskId: string, writeBack: WriteBack) => Promise<void>;
}): (task: BackgroundTaskRecord) => Promise<BackgroundTaskRecord> {
	const { agentManager, tasks, loadSessions, onWriteBack } = deps;
	// onWriteBack 自身异常不得中断投递流程（落盘失败只告警）
	const report = async (taskId: string, wb: WriteBack): Promise<void> => {
		if (!onWriteBack) return;
		try {
			await onWriteBack(taskId, wb);
		} catch (err) {
			console.warn(`[background-task-deliver] writeBack 落盘失败 ${taskId}:`, err);
		}
	};

	/** 空闲路径：唤起扩展命令（未注册回退 steer），成功 → writeBack sent */
	const sendNow = async (
		task: BackgroundTaskRecord,
		session: SessionLite,
		text: string,
		now: () => string,
	): Promise<WriteBack> => {
		if (!agentManager.isSessionAlive(task.sessionId))
			await agentManager.ensureStarted(task.projectId, session.primaryAgent, task.sessionId);
		// 先暂存再唤起：扩展命令 __!wa_pi_bg_notify（以及 turn_end 钩子）都是从暂存取结果的，
		// 不先暂存命令会取到空、什么都不注入，却把 writeBack 标成 sent——结果就此丢失。
		await tasks.holdDelivery(task, text);
		const ok = await agentManager.invokeBackgroundNotify(task.sessionId);
		if (!ok) {
			// 命令未注册（旧版本 pi / 扩展加载竞态）→ 取回暂存（避免之后被钩子重复注入），
			// 逐条走今天的文本方式回退
			const taken = await tasks.takeDeliveries(task.sessionId);
			for (const t of taken.length > 0 ? taken : [text]) {
				await agentManager.steerMessage(task.sessionId, t);
			}
		}
		return { status: "sent", at: now() };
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
			if (agentManager.isSessionActive(task.sessionId, true)) {
				// 运行中：暂存等轮次间隙（桥接扩展 turn_end 钩子 / bg_notify 命令取走注入），
				// 不投递——不挤占 kernel 引导槽/排队列表。
				await tasks.holdDelivery(task, text);
				const wb: WriteBack = { status: "pending", at: now(), reason: "等待轮次间隙" };
				return { ...task, writeBack: wb };
			}
			const wb = await sendNow(task, session, text, now);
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
 * agent_settled 兵底：结果在最后一轮之后到达、run 结束前没经过 turn_end 钩子的
 * 竞态下，由 kernel 在 settled 事件后主动唤起扩展命令消费暂存。
 * - 无暂存 → 直接返回；
 * - 会话又 active 了（新 run 已起）→ 不动，等钩子；
 * - 唤起成功 → 扩展命令自己去取暂存（triggerTurn 起新一轮）；
 * - 未注册（false）→ takeDeliveries 后逐条 steerMessage 回退（旧行为）。
 * 本函数不抛错：兵底跑在 setTimeout(void) 里，异常只告警。
 */
export async function flushHeldDeliveries(
	deps: {
		agentManager: {
			isSessionActive(sessionId: string, promptQueued: boolean): boolean;
			invokeBackgroundNotify(sessionId: string): Promise<boolean>;
			steerMessage(sessionId: string, text: string): Promise<void>;
		};
		tasks: Pick<BackgroundTaskManager, "hasHeldDeliveries" | "takeDeliveries">;
	},
	sessionId: string,
): Promise<void> {
	try {
		if (!deps.tasks.hasHeldDeliveries(sessionId)) return;
		if (deps.agentManager.isSessionActive(sessionId, true)) return; // 等钩子消费
		const ok = await deps.agentManager.invokeBackgroundNotify(sessionId);
		if (ok) return;
		for (const text of await deps.tasks.takeDeliveries(sessionId)) {
			await deps.agentManager.steerMessage(sessionId, text);
		}
	} catch (err) {
		console.warn(`[background-task-deliver] flush 暂存回写失败 sid=${sessionId}:`, err);
	}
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
