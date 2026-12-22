/**
 * 定时任务 REST 路由（CRUD + 立即执行 + 执行记录查询）
 *
 * 与 channels/settings 等域不同，scheduler 域无对应 WSClientEvent，
 * 因此不走 callApi → handle() 适配器，而是直接读写文件夹存储层
 * （全部任务全局存储于 WA_PI_DIR/scheduled-tasks/）。
 * 闭包工厂模式：createSchedulerRoutes(...) 返回 RouteRegistrar，
 * 闭包捕获 FolderTaskStore 和三个调度器回调。
 */
import type { RouteRegistrar } from "./types";
import { readJsonBody } from "./types";
import type { ExecutionRecord, ScheduledTask } from "@wa-pi/shared";
import { toKernelPayload } from "@wa-pi/shared";
import { SYSTEM_PROJECT_ID, validateTaskData } from "@wa-pi/shared";
import type { FolderTaskStore } from "../scheduler-task-store";

/** 200 JSON 响应 */
function json(data: unknown): Response {
	return new Response(JSON.stringify(data), {
		headers: { "Content-Type": "application/json" },
	});
}

/** 400 JSON 错误响应；failure 可选（KernelError 时结构化透传，供前端按 code 渲染） */
export function jsonError(
	error: string,
	status: number,
	failure?: {
		code: string;
		params?: Record<string, string | number>;
		detail?: string;
	},
): Response {
	return new Response(
		JSON.stringify({ error, ...(failure ? { failure } : {}) }),
		{
			status,
			headers: { "Content-Type": "application/json" },
		},
	);
}

export function createSchedulerRoutes(
	store: FolderTaskStore,
	onTaskChanged: (task: ScheduledTask) => void,
	onTaskDeleted: (taskId: string) => Promise<void> | void,
	onRunNow: (taskId: string) => Promise<{ record: ExecutionRecord }>,
	onCancelRun: (
		taskId: string,
	) => Promise<{ cancelled: boolean; reconciled: number }>,
	onResetContext: (taskId: string) => Promise<ScheduledTask>,
): RouteRegistrar {
	return (r, _callApi) => {
		// GET /api/scheduled-tasks — 任务列表（按 createdAt 倒序：新建任务排最前）
		// 解析失败的任务文件不丢：以 errors 条目随响应返回，前端可提示修复
		r.add("GET", "/api/scheduled-tasks", async () => {
			const { tasks, errors } = await store.listAll();
			tasks.sort((a, b) => b.createdAt - a.createdAt);
			return json({ tasks, errors });
		});

		// POST /api/scheduled-tasks — 新建任务
		r.add("POST", "/api/scheduled-tasks", async (req) => {
			const body = await readJsonBody(req);
			const error = validateTaskData(body);
			if (error) return jsonError(error, 400);
			try {
				const projectId =
					typeof body.projectId === "string" ? body.projectId : SYSTEM_PROJECT_ID;
				const task = await store.create(
					{
						name: body.name,
						schedule: body.schedule,
						agentId: body.agentId,
						model: typeof body.model === "string" ? body.model : undefined,
						enabled: body.enabled ?? true,
						// 继承字段：未传按缺省（继承关 / 第 1 代）落盘
						inheritContext: body.inheritContext ?? false,
						contextEpoch:
							typeof body.contextEpoch === "number" ? body.contextEpoch : 1,
						projectId,
						prompt: body.prompt,
					},
					projectId,
				);
				onTaskChanged(task);
				return json({ task });
			} catch (err) {
				const payload = toKernelPayload(err);
				return jsonError(
					err instanceof Error ? err.message : String(err),
					400,
					payload ?? undefined,
				);
			}
		});

		// PUT /api/scheduled-tasks/:id — 更新任务
		// 文件存在但解析失败时 findById 返回 null：走 upsert 修复路径
		// （body 必须完整合法，store.update 对坏文件覆盖写；文件不存在则 404）
		r.add("PUT", "/api/scheduled-tasks/:id", async (req, params) => {
			const body = await readJsonBody(req);
			const found = await store.findById(params.id);
			if (!found) {
				// 坏文件修复：body 必须完整合法
				const error = validateTaskData(body);
				if (error) return jsonError(error, 400);
				try {
					const projectId =
						typeof body.projectId === "string" ? body.projectId : SYSTEM_PROJECT_ID;
					const task = await store.update(params.id, {
						name: body.name,
						schedule: body.schedule,
						agentId: body.agentId,
						model: typeof body.model === "string" ? body.model : undefined,
						enabled: body.enabled ?? true,
						inheritContext: body.inheritContext ?? false,
						contextEpoch:
							typeof body.contextEpoch === "number" ? body.contextEpoch : 1,
						projectId,
						prompt: body.prompt,
					});
					if (!task) return new Response("Not found", { status: 404 });
					onTaskChanged(task);
					return json({ task });
				} catch (err) {
					const payload = toKernelPayload(err);
					return jsonError(
						err instanceof Error ? err.message : String(err),
						400,
						payload ?? undefined,
					);
				}
			}
			// 部分更新也按完整任务校验（合并后再验）——PUT 语义为整体替换
			const merged = {
				...found.task,
				...body,
				schedule: body.schedule ?? found.task.schedule,
			};
			const error = validateTaskData(merged);
			if (error) return jsonError(error, 400);
			const mergedEpoch =
				typeof merged.contextEpoch === "number" ? merged.contextEpoch : 1;
			// 继承开关 关→开：关闭期间旧代际会话仍残留且关闭态 UI 藏了清空按钮，
			// 直接沿用旧代际会把关闭前的旧上下文续接回来；抬升一代让它从空会话开始。
			const contextEpoch =
				found.task.inheritContext === false && merged.inheritContext === true
					? mergedEpoch + 1
					: mergedEpoch;
			const task = await store.update(params.id, {
				name: merged.name,
				schedule: merged.schedule,
				agentId: merged.agentId,
				// model null（前端「跟随默认」）归一为 undefined，保持存储里 model 仅 string|undefined
				model: typeof merged.model === "string" ? merged.model : undefined,
				enabled: merged.enabled ?? true,
				// 继承字段回写合并结果：body 未传时沿用原任务（已在上面合并进 merged），不清成默认值
				inheritContext: merged.inheritContext ?? false,
				contextEpoch,
				projectId: merged.projectId,
				prompt: merged.prompt,
			});
			if (!task) return new Response("Not found", { status: 404 });
			onTaskChanged(task);
			return json({ task });
		});

		// DELETE /api/scheduled-tasks/:id — 删除任务（幂等；解析失败的文件也可删）
		// await 等清理回调完成再响应：删后立刻重建同名任务不能接上旧历史会话
		r.add("DELETE", "/api/scheduled-tasks/:id", async (_req, params) => {
			await store.remove(params.id);
			await onTaskDeleted(params.id);
			return json({ ok: true });
		});

		// POST /api/scheduled-tasks/:id/run — 立即执行
		// 响应前只等「running 记录落盘」这一段（毫秒级）：前端拿到 200 就能刷新出「执行中」；
		// 真正执行（最长 30 分钟）在后台继续，结果经 scheduled-task:completed SSE 广播。
		// 已有执行在跑 → 409 scheduler.taskAlreadyRunning（不允许重复执行）
		r.add("POST", "/api/scheduled-tasks/:id/run", async (_req, params) => {
			try {
				const { record } = await onRunNow(params.id);
				return json({ ok: true, record });
			} catch (err) {
				const payload = toKernelPayload(err);
				if (payload?.code === "scheduler.taskAlreadyRunning") {
					return jsonError("任务正在执行中", 409, payload);
				}
				if (payload?.code === "scheduler.taskNotFound") {
					return jsonError("任务不存在", 404, payload);
				}
				return jsonError(
					err instanceof Error ? err.message : String(err),
					500,
					payload ?? undefined,
				);
			}
		});

		// POST /api/scheduled-tasks/:id/cancel — 取消执行中的任务
		// 无在飞执行时退化为「对账悬空状态」：应用重启后卡住的「执行中」也能被清除
		r.add("POST", "/api/scheduled-tasks/:id/cancel", async (_req, params) => {
			try {
				const result = await onCancelRun(params.id);
				return json({ ok: true, ...result });
			} catch (err) {
				const payload = toKernelPayload(err);
				return jsonError(
					err instanceof Error ? err.message : String(err),
					500,
					payload ?? undefined,
				);
			}
		});

		// POST /api/scheduled-tasks/:id/reset-context — 清空上下文
		// 删除该任务的历史执行会话（进程/转录文件/会话记录）并递增 contextEpoch，
		// 下次执行从全新会话开始。任务不存在 → 404 scheduler.taskNotFound
		r.add(
			"POST",
			"/api/scheduled-tasks/:id/reset-context",
			async (_req, params) => {
				try {
					const task = await onResetContext(params.id);
					return json({ task });
				} catch (err) {
					const payload = toKernelPayload(err);
					if (payload?.code === "scheduler.taskNotFound") {
						return jsonError("任务不存在", 404, payload);
					}
					return jsonError(
						err instanceof Error ? err.message : String(err),
						500,
						payload ?? undefined,
					);
				}
			},
		);

		// GET /api/execution-records — 执行记录（支持 taskId/status 筛选，倒序，默认最多 200 条）
		// 可选参数：limit=N（上限 200）、since=<ms 时间戳>、latest=1（每任务最新一条，读索引）
		r.add("GET", "/api/execution-records", async (req) => {
			let url: URL;
			try {
				url = new URL(req.url);
			} catch {
				return new Response("Invalid URL", { status: 400 });
			}
			const params = url.searchParams;
			if (params.get("latest") === "1") {
				return json({ records: await store.listLatestRecords() });
			}
			const toInt = (v: string | null): number | undefined => {
				if (v == null || v === "") return undefined;
				const n = Number.parseInt(v, 10);
				return Number.isFinite(n) && n > 0 ? n : undefined;
			};
			const records = await store.listRecords({
				taskId: params.get("taskId") ?? undefined,
				status: params.get("status") ?? undefined,
				limit: Math.min(toInt(params.get("limit")) ?? 200, 200),
				since: toInt(params.get("since")),
			});
			return json({ records });
		});
	};
}
