/**
 * 后台任务 REST 路由（列表 / 取消 / 单删 / 清终态）
 *
 * 与 scheduler 域同理：数据源是 BackgroundTaskManager（内存注册表 + 盘上记录），
 * 不走 callApi → handle() 适配器。闭包工厂模式：registerBackgroundTaskRoutes({tasks})
 * 返回 RouteRegistrar，闭包捕获 manager。
 * 错误契约：KernelError code → HTTP 状态（taskNotFound→404 / notRunning→409 /
 * running→409），failure 载荷由 toKernelPayload 结构化透传供前端按 code 渲染。
 */
import type { RouteRegistrar } from "./types";
import { readJsonBody } from "./types";
import { jsonError } from "./scheduler";
import type { BackgroundTaskManager } from "../background-tasks";
import {
	KernelError,
	toKernelPayload,
	BACKGROUND_ERROR_CODES,
	type BackgroundTaskCancelBy,
} from "@wa-pi/shared";

/** KernelError code → HTTP 状态码映射（未列出的码 → 500） */
const STATUS_BY_CODE: Record<string, number> = {
	"background.taskNotFound": 404,
	"background.notRunning": 409,
	"background.running": 409,
};

/** KernelError code → 中文文案（响应 error 字段直接给前端 toast 展示） */
const MESSAGE_BY_CODE: Record<string, string> = {
	"background.taskNotFound": "任务不存在",
	"background.notRunning": "任务不在运行中",
	"background.running": "任务仍在运行中",
};

/** KernelError → 结构化 JSON 错误响应（error 中文文案 + failure.code 机器码）；其余按 500 兜底 */
function errorResponse(e: unknown): Response {
	if (e instanceof KernelError) {
		return jsonError(
			MESSAGE_BY_CODE[e.code] ?? e.code,
			STATUS_BY_CODE[e.code] ?? 500,
			toKernelPayload(e) ?? undefined,
		);
	}
	return jsonError(e instanceof Error ? e.message : String(e), 500);
}

export function registerBackgroundTaskRoutes(deps: {
	tasks: BackgroundTaskManager;
}): RouteRegistrar {
	return (r, _callApi) => {
		const tasks = deps.tasks;

		// GET /api/sessions/:sessionId/background-tasks — 任务列表（manager 内新→旧排序）
		r.add("GET", "/api/sessions/:sessionId/background-tasks", async (_req, p) => {
			try {
				return Response.json({ tasks: await tasks.list(p.sessionId) });
			} catch (e) {
				return errorResponse(e);
			}
		});

		// POST /api/sessions/:sessionId/background-tasks/:taskId/cancel — 取消运行中任务
		// body.by 可选（取消发起方），缺省 "user"（前端「取消」按钮语义）
		r.add(
			"POST",
			"/api/sessions/:sessionId/background-tasks/:taskId/cancel",
			async (req, p) => {
				try {
					// 跨会话隔离：URL 的 sessionId 与记录不符 → 与未知 id 同样按 404 处理
					const rec = await tasks.get(p.taskId);
					if (!rec || rec.sessionId !== p.sessionId)
						return jsonError("任务不存在", 404, {
							code: BACKGROUND_ERROR_CODES.taskNotFound,
						});
					const body = await readJsonBody(req);
					const by: BackgroundTaskCancelBy =
						body.by === "agent" || body.by === "stop" || body.by === "session-delete"
							? body.by
							: "user";
					const task = await tasks.cancel(p.taskId, by);
					return Response.json({ task });
				} catch (e) {
					return errorResponse(e);
				}
			},
		);

		// DELETE /api/sessions/:sessionId/background-tasks/:taskId — 删除单条记录与 .log
		// 运行中 → manager 返回 false → 409 background.running（front 端按状态禁用，此处兜底）
		r.add(
			"DELETE",
			"/api/sessions/:sessionId/background-tasks/:taskId",
			async (_req, p) => {
				try {
					// 跨会话隔离：URL 的 sessionId 与记录不符 → 404，不动别的会话的记录
					const rec = await tasks.get(p.taskId);
					if (!rec || rec.sessionId !== p.sessionId)
						return jsonError("任务不存在", 404, {
							code: BACKGROUND_ERROR_CODES.taskNotFound,
						});
					const removed = await tasks.removeTask(p.taskId);
					if (!removed) {
						return jsonError("任务仍在运行中", 409, {
							code: BACKGROUND_ERROR_CODES.running,
						});
					}
					return Response.json({ removed: true });
				} catch (e) {
					return errorResponse(e);
				}
			},
		);

		// POST /api/sessions/:sessionId/background-tasks/clear-finished — 清理终态记录
		r.add(
			"POST",
			"/api/sessions/:sessionId/background-tasks/clear-finished",
			async (_req, p) => {
				try {
					return Response.json({ removed: await tasks.clearFinished(p.sessionId) });
				} catch (e) {
					return errorResponse(e);
				}
			},
		);
	};
}
