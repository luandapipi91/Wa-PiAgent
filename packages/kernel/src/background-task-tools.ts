// packages/kernel/src/background-task-tools.ts
// 后台任务工具面：background_run / background_status / background_cancel 的统一处理器。
// AgentManager.handleTool 对三个工具名分发到本处理器（setBackgroundTasksHandler 后绑定，
// BackgroundTaskManager 晚于 AgentManager 就绪）；所有错误一律转文本返回模型（KernelError
// 不抛给 pi），跨会话任务一律按「未找到」处理（本会话只能操作自己的任务）。
import { Value } from "typebox/value";
import type { TSchema } from "typebox";
import {
	BackgroundCancelParamsSchema,
	BackgroundRunParamsSchema,
	BackgroundStatusParamsSchema,
	BACKGROUND_ERROR_CODES,
	BACKGROUND_MAX_CONCURRENT,
	KernelError,
	type BackgroundTaskRecord,	BACKGROUND_MAX_PER_SESSION,
} from "@wa-pi/shared";
import type { BackgroundTaskManager } from "./background-tasks";
import type { BridgeToolResult } from "./bridge-registry";

/** handleTool → BackgroundTaskManager 的统一入口（projectId/cwd 与 handleTool 闭包同源） */
export type BackgroundToolHandler = (
	sessionId: string,
	projectId: string,
	cwd: string,
	tool: string,
	params: unknown,
) => Promise<BridgeToolResult>;

/** 状态中文名（工具文案钉死映射） */
const STATUS_ZH: Record<BackgroundTaskRecord["status"], string> = {
	running: "运行中",
	success: "成功",
	failed: "失败",
	timeout: "超时",
	cancelled: "已取消",
	interrupted: "已中断",
};

function textResult(
	text: string,
	details?: unknown,
): BridgeToolResult {
	return details === undefined
		? { content: [{ type: "text", text }] }
		: { content: [{ type: "text", text }], details };
}

/** TypeBox 校验失败 → 「参数无效：<原因>」 */
function invalidParams(params: unknown, schema: TSchema): BridgeToolResult {
	const first = [...Value.Errors(schema, params)][0];
	return textResult(`参数无效：${first?.message ?? "结构不匹配"}`, {
		// shared 的 BACKGROUND_ERROR_CODES 只收 manager 抛出的码；此码为工具层参数校验专属
		code: "background.invalidParams",
	});
}

function notFound(taskId: string): BridgeToolResult {
	return textResult(`未找到任务 ${taskId}`, {
		code: BACKGROUND_ERROR_CODES.taskNotFound,
	});
}

/** 耗时：running → 「已运行 X 秒」；终态 → 「X 秒」（startedAt→finishedAt/now 秒级取整） */
function elapsedText(rec: BackgroundTaskRecord): string {
	const start = Date.parse(rec.startedAt);
	const end = rec.finishedAt ? Date.parse(rec.finishedAt) : Date.now();
	const sec = Math.max(
		0,
		Math.round(
			(Number.isFinite(start) && Number.isFinite(end) ? end - start : 0) / 1000,
		),
	);
	return rec.status === "running" ? `已运行 ${sec} 秒` : `${sec} 秒`;
}

/** 列表行命令截断：按码点取前 60 字，超出加省略号 */
function truncateCommand(cmd: string): string {
	const chars = [...cmd];
	return chars.length > 60 ? chars.slice(0, 60).join("") + "…" : cmd;
}

export function createBackgroundToolHandler(
	manager: BackgroundTaskManager,
): BackgroundToolHandler {
	return async (sessionId, projectId, cwd, tool, params) => {
		if (tool === "background_run")
			return runTool(sessionId, projectId, cwd, params, manager);
		if (tool === "background_status")
			return statusTool(sessionId, params, manager);
		if (tool === "background_cancel")
			return cancelTool(sessionId, params, manager);
		return textResult(`未知工具：${tool}`);
	};
}

// background_run：校验 → manager.start → 回执文本；KernelError 转中文文本不抛给模型
async function runTool(
	sessionId: string,
	projectId: string,
	cwd: string,
	params: unknown,
	manager: BackgroundTaskManager,
): Promise<BridgeToolResult> {
	if (!Value.Check(BackgroundRunParamsSchema, params))
		return invalidParams(params, BackgroundRunParamsSchema);
	const p = params as { command: string; timeout?: number };
	let rec: BackgroundTaskRecord;
	try {
		rec = await manager.start({
			sessionId,
			projectId,
			cwd,
			command: p.command,
			timeoutSec: p.timeout,
		});
	} catch (e) {
		if (!(e instanceof KernelError)) throw e;
		return textResult(`无法启动后台任务：${startErrorZh(e.code, e.detail)}`);
	}
	return textResult(
		[
			`已在后台启动任务 ${rec.id}`,
			`命令：${rec.command}`,
			`输出实时写入：${rec.outputFilePath}（可用 read 查看进度）`,
			"结束后结果会自动回写到本会话：会话运行中则排队到下一轮，空闲则直接开始新一轮。",
			"收到回写前不要凭猜测行动；可用 background_status 查询、background_cancel 终止。",
			"被终止或因应用重启中断的任务不会再回写。",
		].join("\n"),
		{ taskId: rec.id },
	);
}

/** start 失败的错误码 → 中文文案（其余原样给 code，让模型拿到事实） */
function startErrorZh(code: string, detail?: string): string {
	if (code === BACKGROUND_ERROR_CODES.concurrencyLimit)
		return `后台任务已达上限 ${BACKGROUND_MAX_CONCURRENT} 个，请先终止部分任务`;
	if (code === BACKGROUND_ERROR_CODES.sessionConcurrencyLimit)
		return `本会话后台任务已达上限 ${BACKGROUND_MAX_PER_SESSION} 个，请先终止部分任务或等待其结束`;
	if (code === BACKGROUND_ERROR_CODES.spawnFailed)
		// 同一错误码两种来源：cwd 预检失败 vs shell 不可用，按 detail 区分文案
		return detail?.includes("工作目录") ? "工作目录不存在" : "未找到可用的 bash";
	return code;
}

// background_status：不传 taskId → 列表（新→旧，最多 20 条）；传 → 单任务详情
async function statusTool(
	sessionId: string,
	params: unknown,
	manager: BackgroundTaskManager,
): Promise<BridgeToolResult> {
	if (!Value.Check(BackgroundStatusParamsSchema, params))
		return invalidParams(params, BackgroundStatusParamsSchema);
	const p = params as { taskId?: string };
	if (!p.taskId) {
		const tasks = (await manager.list(sessionId)).slice(0, 20);
		if (tasks.length === 0) return textResult("本会话没有后台任务");
		const lines = tasks.map(
			(t) =>
				`${t.id}  ${STATUS_ZH[t.status]}  ${truncateCommand(t.command)}  ${elapsedText(t)}`,
		);
		return textResult(lines.join("\n"));
	}
	const rec = await manager.get(p.taskId);
	// 跨会话隔离：记录不属于本会话 → 与未知 id 同样按「未找到」处理
	if (!rec || rec.sessionId !== sessionId) return notFound(p.taskId);
	const lines = [
		`任务 ${rec.id}  状态：${STATUS_ZH[rec.status]}  命令：${rec.command}`,
		`耗时：${elapsedText(rec)}  退出码：${rec.exitCode ?? "-"}`,
	];
	// 无尾部时省略「输出末尾：」行（与 formatWriteBackText 一致，避免空段误导）
	if (rec.outputTail && rec.outputTail.length > 0)
		lines.push("输出末尾：", ...rec.outputTail);
	lines.push(`完整输出：${rec.outputFilePath}`);
	return textResult(lines.join("\n"));
}

// background_cancel：跨会话/未知 → 未找到；非运行中 → 现状文本；成功 → 已终止
// 预检先 get（跨会话隔离），cancel 时传 cancelledBy "agent"（规格 §7.4）
async function cancelTool(
	sessionId: string,
	params: unknown,
	manager: BackgroundTaskManager,
): Promise<BridgeToolResult> {
	if (!Value.Check(BackgroundCancelParamsSchema, params))
		return invalidParams(params, BackgroundCancelParamsSchema);
	const p = params as { taskId: string };
	const known = await manager.get(p.taskId);
	if (!known || known.sessionId !== sessionId) return notFound(p.taskId);
	try {
		const done = await manager.cancel(p.taskId, "agent");
		return textResult(`已终止任务 ${done.id}（${STATUS_ZH[done.status]}）`);
	} catch (e) {
		if (!(e instanceof KernelError)) throw e;
		if (e.code === BACKGROUND_ERROR_CODES.taskNotFound) return notFound(p.taskId);
		// notRunning：预检读到的记录即当前状态（工具调用串行，无并发迁移窗口）
		return textResult(
			`任务 ${p.taskId} 当前状态为 ${STATUS_ZH[known.status]}，无需终止`,
		);
	}
}
