/**
 * 定时任务域路由单元测试
 *
 * 使用真实 HttpRouter + createSchedulerRoutes（端点定义不重复），
 * 直接验证 CRUD + 执行记录查询 + 回调触发。
 * 数据源为文件夹存储：临时项目目录 + createFolderTaskStore
 * （scheduler 域不走 callApi 适配器，直接操作项目下 .wa-pi/scheduled-tasks/）。
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
	mkdtempSync,
	mkdirSync,
	rmSync,
	writeFileSync,
	existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HttpRouter } from "../src/http-router";
import { createSchedulerRoutes } from "../src/routes/scheduler";
import {
	createFolderTaskStore,
	tasksDirOf,
	setScheduledTasksRoot,
	type FolderTaskStore,
	type ProjectRef,
} from "../src/scheduler-task-store";
import {
	SYSTEM_PROJECT_ID,
	KernelError,
	serializeTaskFile,
	type ExecutionRecord,
	type ScheduledTask,
} from "@wa-pi/shared";

let dir: string;
let projA: string;
let projB: string;
let sysProj: string;
let projects: ProjectRef[];
let store: FolderTaskStore;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "wa-pi-sched-route-"));
	projA = join(dir, "proj-a");
	projB = join(dir, "proj-b");
	sysProj = join(dir, "sys");
	mkdirSync(projA, { recursive: true });
	mkdirSync(projB, { recursive: true });
	mkdirSync(sysProj, { recursive: true });
	// 全局根切到临时目录（任务数据统一存 tasksDirOf()/logsDirOf()，项目仅用于 create 校验）
	setScheduledTasksRoot(join(dir, "scheduled-tasks"));
	projects = [
		{ id: "pa", cwd: projA },
		{ id: "pb", cwd: projB },
		{ id: SYSTEM_PROJECT_ID, cwd: sysProj },
	];
	store = createFolderTaskStore({ projectsProvider: async () => projects });
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** 起临时 HTTP 服务挂载 scheduler 路由 */
async function withServer<T>(
	fn: (base: string) => Promise<T>,
	opts?: {
		onTaskChanged?: (t: ScheduledTask) => void;
		onTaskDeleted?: (id: string) => Promise<void> | void;
		onRunNow?: (id: string) => Promise<{ record: ExecutionRecord }>;
		onCancelRun?: (
			id: string,
		) => Promise<{ cancelled: boolean; reconciled: number }>;
		onResetContext?: (id: string) => Promise<ScheduledTask>;
	},
): Promise<T> {
	const router = new HttpRouter();
	const registrar = createSchedulerRoutes(
		store,
		opts?.onTaskChanged ?? (() => {}),
		opts?.onTaskDeleted ?? (() => {}),
		opts?.onRunNow ??
			(async (id) => ({
				record: {
					id: "rec-default",
					taskId: id,
					taskName: id,
					status: "running",
					startedAt: Date.now(),
				},
			})),
		opts?.onCancelRun ?? (async () => ({ cancelled: true, reconciled: 0 })),
		opts?.onResetContext ??
			(async (id) => {
				throw new KernelError("scheduler.taskNotFound", { taskId: id });
			}),
	);
	registrar(router, (async () => new Response()) as any, {} as any);

	const server = Bun.serve({
		port: 0,
		fetch: async (req) => {
			const res = await router.handle(req);
			return res ?? new Response("not found", { status: 404 });
		},
	});
	const base = `http://localhost:${server.port}`;
	try {
		return await fn(base);
	} finally {
		server.stop();
	}
}

async function json(base: string, path: string, init?: RequestInit) {
	const res = await fetch(`${base}${path}`, {
		...init,
		headers: { "Content-Type": "application/json", ...init?.headers },
	});
	return { status: res.status, body: await res.json() };
}

/** 直接在全局任务目录写一个合法任务文件（绕过 POST，造数据用） */
function writeTaskFile(
	taskId: string,
	overrides: { name?: string; projectId?: string } = {},
): void {
	mkdirSync(tasksDirOf(), { recursive: true });
	writeFileSync(
		join(tasksDirOf(), `${taskId}.md`),
		serializeTaskFile(
			{
				name: overrides.name ?? taskId,
				schedule: { type: "daily", time: "09:00" },
				agentId: "agent-1",
				enabled: true,
				projectId: overrides.projectId ?? "pa",
			},
			"x",
		),
	);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("GET /api/scheduled-tasks — 空列表（tasks 与 errors 均为空）", async () => {
	await withServer(async (base) => {
		const { status, body } = await json(base, "/api/scheduled-tasks");
		expect(status).toBe(200);
		expect(body.tasks).toEqual([]);
		expect(body.errors).toEqual([]);
	});
});

test("GET /api/scheduled-tasks — 按 createdAt 倒序（新建任务排最前）", async () => {
	// 直接写任务文件造数据；createdAt 取自文件 birthtime，间隔写保证时序可区分
	writeTaskFile("旧任务");
	await sleep(30);
	writeTaskFile("中任务");
	await sleep(30);
	writeTaskFile("新任务");
	await withServer(async (base) => {
		const { body } = await json(base, "/api/scheduled-tasks");
		expect(body.tasks.map((t: ScheduledTask) => t.id)).toEqual([
			"新任务",
			"中任务",
			"旧任务",
		]);
	});
});

test("GET /api/scheduled-tasks 返回 tasks + errors（含解析失败条目）", async () => {
	writeTaskFile("好任务");
	mkdirSync(tasksDirOf(), { recursive: true });
	writeFileSync(join(tasksDirOf(), "坏任务.md"), "没有 frontmatter");
	await withServer(async (base) => {
		const { status, body } = await json(base, "/api/scheduled-tasks");
		expect(status).toBe(200);
		// 好任务正常列出
		expect(body.tasks.map((t: ScheduledTask) => t.id)).toEqual(["好任务"]);
		// 解析失败文件进 errors（taskId = 文件名去 .md）
		expect(body.errors).toHaveLength(1);
		expect(body.errors[0].taskId).toBe("坏任务");
		// 全局化后 projectId 从 frontmatter 读；坏文件无 frontmatter 因此 projectId 为空
		expect(body.errors[0].projectId).toBe("");
		expect(typeof body.errors[0].error).toBe("string");
	});
});

test("POST 创建后任务文件落在 projectId 对应目录；未传 projectId 进默认项目", async () => {
	let changedTask: ScheduledTask | null = null;
	await withServer(
		async (base) => {
			const { status, body } = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({
					name: "每日站会",
					schedule: { type: "daily", time: "09:30" },
					agentId: "agent-1",
					prompt: "写站会纪要",
					projectId: "pa",
				}),
			});
			expect(status).toBe(200);
			// id = sanitizeTaskId(name)，任务文件落在 pa 项目目录
			expect(body.task.id).toBe("每日站会");
			expect(body.task.projectId).toBe("pa");
			expect(existsSync(join(tasksDirOf(), "每日站会.md"))).toBe(true);
			// onTaskChanged 被调
			expect(changedTask).not.toBeNull();
			expect(changedTask!.id).toBe("每日站会");

			// 未传 projectId → 进默认项目（SYSTEM_PROJECT_ID）
			const { body: sysCreated } = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({
					name: "默认项目任务",
					schedule: { type: "daily", time: "10:00" },
					agentId: "agent-1",
					prompt: "x",
				}),
			});
			expect(sysCreated.task.projectId).toBe(SYSTEM_PROJECT_ID);
			expect(existsSync(join(tasksDirOf(), "默认项目任务.md"))).toBe(true);
		},
		{ onTaskChanged: (t) => (changedTask = t) },
	);
});

test("POST projectId 不存在 → 400（store 抛错映射为 400）", async () => {
	await withServer(async (base) => {
		const { status, body } = await json(base, "/api/scheduled-tasks", {
			method: "POST",
			body: JSON.stringify({
				name: "x",
				schedule: { type: "daily", time: "09:30" },
				agentId: "agent-1",
				prompt: "x",
				projectId: "no-such-project",
			}),
		});
		expect(status).toBe(400);
		expect(typeof body.error).toBe("string");
	});
});

test("POST → GET → PUT → DELETE 完整 CRUD", async () => {
	await withServer(async (base) => {
		// 创建
		const { body: created } = await json(base, "/api/scheduled-tasks", {
			method: "POST",
			body: JSON.stringify({
				name: "日报",
				schedule: { type: "daily", time: "09:30" },
				agentId: "agent-1",
				prompt: "写日报",
				enabled: false,
				projectId: "pa",
			}),
		});
		expect(created.task.name).toBe("日报");
		expect(created.task.id).toBe("日报");
		expect(created.task.enabled).toBe(false);
		const id = created.task.id;

		// 查询列表
		const { body: list } = await json(base, "/api/scheduled-tasks");
		expect(list.tasks).toHaveLength(1);
		expect(list.tasks[0].id).toBe(id);

		// 更新
		const { body: updated } = await json(
			base,
			`/api/scheduled-tasks/${encodeURIComponent(id)}`,
			{
				method: "PUT",
				body: JSON.stringify({ name: "周报", enabled: true }),
			},
		);
		expect(updated.task.name).toBe("周报");
		expect(updated.task.enabled).toBe(true);
		expect(updated.task.schedule.type).toBe("daily"); // 未改字段保留

		// 删除
		const { body: deleted } = await json(
			base,
			`/api/scheduled-tasks/${encodeURIComponent(id)}`,
			{ method: "DELETE" },
		);
		expect(deleted.ok).toBe(true);

		// 删除后列表为空
		const { body: empty } = await json(base, "/api/scheduled-tasks");
		expect(empty.tasks).toEqual([]);
	});
});

test("PUT 不存在的 id（body 完整合法）→ 404", async () => {
	await withServer(async (base) => {
		const res = await fetch(`${base}/api/scheduled-tasks/nonexistent`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "x",
				schedule: { type: "daily", time: "09:30" },
				agentId: "agent-1",
				prompt: "x",
			}),
		});
		expect(res.status).toBe(404);
	});
});

test("PUT 修复解析失败文件（upsert）：200 且 errors 清空", async () => {
	mkdirSync(tasksDirOf(), { recursive: true });
	writeFileSync(join(tasksDirOf(), "坏任务.md"), "没有 frontmatter");
	await withServer(async (base) => {
		// 坏文件存在：GET 时进 errors
		const { body: before } = await json(base, "/api/scheduled-tasks");
		expect(before.errors).toHaveLength(1);

		// PUT 完整合法 body → 覆盖写修复
		const { status, body } = await json(
			base,
			`/api/scheduled-tasks/${encodeURIComponent("坏任务")}`,
			{
				method: "PUT",
				body: JSON.stringify({
					name: "坏任务",
					schedule: { type: "daily", time: "09:30" },
					agentId: "agent-1",
					prompt: "修复后的指令",
				}),
			},
		);
		expect(status).toBe(200);
		expect(body.task.id).toBe("坏任务");

		// 再 GET：errors 清空、tasks 含该任务
		const { body: after } = await json(base, "/api/scheduled-tasks");
		expect(after.errors).toEqual([]);
		expect(after.tasks.map((t: ScheduledTask) => t.id)).toEqual(["坏任务"]);
	});
});

test("PUT 修复解析失败文件但 body 不完整 → 400", async () => {
	mkdirSync(tasksDirOf(), { recursive: true });
	writeFileSync(join(tasksDirOf(), "坏任务.md"), "没有 frontmatter");
	await withServer(async (base) => {
		const { status } = await json(
			base,
			`/api/scheduled-tasks/${encodeURIComponent("坏任务")}`,
			{ method: "PUT", body: JSON.stringify({ name: "坏任务" }) },
		);
		expect(status).toBe(400);
	});
});

test("DELETE 可删除解析失败文件", async () => {
	mkdirSync(tasksDirOf(), { recursive: true });
	const badFile = join(tasksDirOf(), "坏任务.md");
	writeFileSync(badFile, "没有 frontmatter");
	await withServer(async (base) => {
		const { status, body } = await json(
			base,
			`/api/scheduled-tasks/${encodeURIComponent("坏任务")}`,
			{ method: "DELETE" },
		);
		expect(status).toBe(200);
		expect(body.ok).toBe(true);
		expect(existsSync(badFile)).toBe(false);
	});
});

test("DELETE 触发 onTaskDeleted 回调", async () => {
	let deletedId: string | null = null;
	await withServer(
		async (base) => {
			const { body: created } = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({
					name: "删除测试",
					schedule: { type: "daily", time: "10:00" },
					agentId: "agent-1",
					prompt: "x",
					projectId: "pa",
				}),
			});
			await json(
				base,
				`/api/scheduled-tasks/${encodeURIComponent(created.task.id)}`,
				{ method: "DELETE" },
			);
			expect(deletedId).toBe(created.task.id);
		},
		{
			onTaskDeleted: (id) => {
				deletedId = id;
			},
		},
	);
});

// I1：run 端点只等「running 记录落盘」这一段（毫秒级），不等最长 30 分钟的执行链：
// 旧实现 await 整条执行链，Bun.serve idleTimeout 255s 会先掐断连接。
test("POST /:id/run 返回 running 记录（不等执行链完成）", async () => {
	let runId: string | null = null;
	await withServer(
		async (base) => {
			const { body: created } = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({
					name: "立即执行",
					schedule: { type: "daily", time: "10:00" },
					agentId: "agent-1",
					prompt: "x",
					projectId: "pa",
				}),
			});
			const res = await fetch(
				`${base}/api/scheduled-tasks/${encodeURIComponent(created.task.id)}/run`,
				{ method: "POST" },
			);
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.ok).toBe(true);
			// 响应体带 running 记录：前端拿到 200 就能刷新出「执行中」，不必等 SSE
			expect(body.record).toMatchObject({
				status: "running",
				taskId: created.task.id,
			});
			expect(runId).toBe(created.task.id);
		},
		{
			onRunNow: async (id) => {
				runId = id;
				return {
					record: {
						id: "rec-1",
						taskId: id,
						taskName: "立即执行",
						status: "running",
						startedAt: 1,
					},
				};
			},
		},
	);
});

// I2：已有执行在跑 → 409 + 结构化 failure（前端按 code 字典提示，不重复起执行）
test("POST /:id/run 已在执行中 → 409 scheduler.taskAlreadyRunning", async () => {
	await withServer(
		async (base) => {
			const res = await fetch(
				`${base}/api/scheduled-tasks/${encodeURIComponent("t1")}/run`,
				{ method: "POST" },
			);
			expect(res.status).toBe(409);
			expect((await res.json()).failure?.code).toBe(
				"scheduler.taskAlreadyRunning",
			);
		},
		{
			onRunNow: async () => {
				throw new KernelError("scheduler.taskAlreadyRunning");
			},
		},
	);
});

// I3：任务不存在 → 404 scheduler.taskNotFound（旧实现恒返 200，前端无法区分）
test("POST /:id/run 任务不存在 → 404 scheduler.taskNotFound", async () => {
	await withServer(
		async (base) => {
			const res = await fetch(
				`${base}/api/scheduled-tasks/${encodeURIComponent("missing")}/run`,
				{ method: "POST" },
			);
			expect(res.status).toBe(404);
			expect((await res.json()).failure?.code).toBe("scheduler.taskNotFound");
		},
		{
			onRunNow: async (id) => {
				throw new KernelError("scheduler.taskNotFound", { taskId: id });
			},
		},
	);
});

// I4：取消执行 → 转发 onCancelRun，回显 cancelled/reconciled
//（无在飞执行时 reconciled 表示清掉了几条悬空 running）
test("POST /:id/cancel 转发取消结果", async () => {
	let cancelId: string | null = null;
	await withServer(
		async (base) => {
			const res = await fetch(
				`${base}/api/scheduled-tasks/${encodeURIComponent("t9")}/cancel`,
				{ method: "POST" },
			);
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({
				ok: true,
				cancelled: true,
				reconciled: 0,
			});
			expect(cancelId).toBe("t9");
		},
		{
			onCancelRun: async (id) => {
				cancelId = id;
				return { cancelled: true, reconciled: 0 };
			},
		},
	);
});

test("GET /api/execution-records 从 logs 聚合，响应结构与旧版一致", async () => {
	// 经 store.appendRecord 写入两条不同项目的执行记录（含 sessionId/pushResults）
	const r1: ExecutionRecord = {
		id: "r1",
		taskId: "t1",
		taskName: "A",
		status: "success",
		startedAt: 100,
		sessionId: "sess-1",
		pushResults: [{ targetId: "ct_1", targetName: "张三", success: true }],
	};
	const r2: ExecutionRecord = {
		id: "r2",
		taskId: "t1",
		taskName: "A",
		status: "failed",
		startedAt: 300,
	};
	const r3: ExecutionRecord = {
		id: "r3",
		taskId: "t2",
		taskName: "B",
		status: "success",
		startedAt: 200,
	};
	await store.appendRecord("pa", "t1", r1);
	await store.appendRecord("pa", "t1", r2);
	await store.appendRecord("pb", "t2", r3);

	await withServer(async (base) => {
		// 全量（倒序：r2 > r3 > r1），字段完整（sessionId/pushResults 保留）
		const { body: all } = await json(base, "/api/execution-records");
		expect(all.records.map((r: ExecutionRecord) => r.id)).toEqual([
			"r2",
			"r3",
			"r1",
		]);
		const rec1 = all.records.find((r: ExecutionRecord) => r.id === "r1");
		expect(rec1.sessionId).toBe("sess-1");
		expect(rec1.pushResults).toEqual([
			{ targetId: "ct_1", targetName: "张三", success: true },
		]);

		// taskId 筛选
		const { body: byTask } = await json(base, "/api/execution-records?taskId=t1");
		expect(byTask.records.map((r: ExecutionRecord) => r.id)).toEqual([
			"r2",
			"r1",
		]);

		// status 筛选
		const { body: byStatus } = await json(
			base,
			"/api/execution-records?status=failed",
		);
		expect(byStatus.records).toHaveLength(1);
		expect(byStatus.records[0].id).toBe("r2");
	});
});

test("GET /api/execution-records ?limit= ?since= ?latest=1（非法值忽略，limit 钳 200）", async () => {
	const r1: ExecutionRecord = { id: "r1", taskId: "t1", taskName: "A", status: "success", startedAt: 100 };
	const r2: ExecutionRecord = { id: "r2", taskId: "t1", taskName: "A", status: "failed", startedAt: 300 };
	const r3: ExecutionRecord = { id: "r3", taskId: "t2", taskName: "B", status: "success", startedAt: 200 };
	await store.appendRecord("pa", "t1", r1);
	await store.appendRecord("pa", "t1", r2);
	await store.appendRecord("pb", "t2", r3);

	await withServer(async (base) => {
		// limit=1：尾读最新 1 条
		const { body: limited } = await json(base, "/api/execution-records?taskId=t1&limit=1");
		expect(limited.records.map((r: ExecutionRecord) => r.id)).toEqual(["r2"]);
		// since=150：排除 startedAt=100 的 r1
		const { body: since } = await json(base, "/api/execution-records?since=150");
		expect(since.records.map((r: ExecutionRecord) => r.id)).toEqual(["r2", "r3"]);
		// latest=1：每任务最新一条，读索引不解析全量日志
		const { body: latest } = await json(base, "/api/execution-records?latest=1");
		expect(latest.records.map((r: ExecutionRecord) => r.id)).toEqual(["r2", "r3"]);
		// 非法 limit/since 忽略；limit 超大钟到 200
		const { body: bad } = await json(base, "/api/execution-records?limit=abc&since=xyz");
		expect(bad.records).toHaveLength(3);
		const { body: huge } = await json(base, "/api/execution-records?limit=9999");
		expect(huge.records).toHaveLength(3);
	});
});

// ── I2：POST/PUT 入口校验（坏任务不落盘，直接 400）──
describe("POST/PUT 校验", () => {
	const validTask = {
		name: "合法任务",
		schedule: { type: "daily", time: "09:30" },
		agentId: "agent-1",
		prompt: "写日报",
		projectId: "pa",
	};

	test("POST 缺 name/agentId/prompt → 400 + 错误信息，不落盘", async () => {
		await withServer(async (base) => {
			for (const patch of [{ name: "" }, { agentId: "" }, { prompt: "" }]) {
				const { status, body } = await json(base, "/api/scheduled-tasks", {
					method: "POST",
					body: JSON.stringify({ ...validTask, ...patch }),
				});
				expect(status).toBe(400);
				expect(typeof body.error).toBe("string");
			}
			// 坏任务全部被拦：列表仍为空
			const { body: list } = await json(base, "/api/scheduled-tasks");
			expect(list.tasks).toEqual([]);
		});
	});

	test("POST schedule.type 非法 → 400", async () => {
		await withServer(async (base) => {
			const { status } = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({
					...validTask,
					schedule: { type: "yearly", time: "09:30" },
				}),
			});
			expect(status).toBe(400);
		});
	});

	test("POST schedule.type 支持 minute / hourly → 200", async () => {
		await withServer(async (base) => {
			for (const schedule of [
				{ type: "minute", time: "09:30", intervalMinutes: 5 },
				{ type: "hourly", time: "09:30", intervalHours: 3, startTime: "07:30" },
			]) {
				const { status, body } = await json(base, "/api/scheduled-tasks", {
					method: "POST",
					body: JSON.stringify({ ...validTask, schedule }),
				});
				expect(status).toBe(200);
				expect(body.task.schedule.type).toBe(schedule.type);
			}
		});
	});

	test("POST time 非 HH:MM → 400", async () => {
		await withServer(async (base) => {
			for (const time of ["9:30", "0930", "25:00", "09:60", "abc"]) {
				const { status } = await json(base, "/api/scheduled-tasks", {
					method: "POST",
					body: JSON.stringify({
						...validTask,
						schedule: { type: "daily", time },
					}),
				});
				expect(status).toBe(400);
			}
		});
	});

	test("POST custom 缺 cronExpression → 400；合法 custom → 200", async () => {
		await withServer(async (base) => {
			const missing = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({
					...validTask,
					schedule: { type: "custom", time: "09:30" },
				}),
			});
			expect(missing.status).toBe(400);
			expect(missing.body.error).toContain("cronExpression");

			const ok = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({
					...validTask,
					schedule: {
						type: "custom",
						time: "09:30",
						cronExpression: "*/5 * * * *",
					},
				}),
			});
			expect(ok.status).toBe(200);
		});
	});

	test("PUT 把 name 改空 → 400，任务保持原值", async () => {
		await withServer(async (base) => {
			const { body: created } = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify(validTask),
			});
			const { status } = await json(
				base,
				`/api/scheduled-tasks/${encodeURIComponent(created.task.id)}`,
				{ method: "PUT", body: JSON.stringify({ name: "" }) },
			);
			expect(status).toBe(400);
			const { body: list } = await json(base, "/api/scheduled-tasks");
			expect(list.tasks[0].name).toBe("合法任务");
		});
	});

	test("POST 带 model → 透传保存；不带 → undefined（跟随默认）", async () => {
		await withServer(async (base) => {
			const withModel = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({ ...validTask, model: "openai/gpt-4" }),
			});
			expect(withModel.status).toBe(200);
			expect(withModel.body.task.model).toBe("openai/gpt-4");

			const noModel = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify(validTask),
			});
			expect(noModel.body.task.model).toBeUndefined();
		});
	});

	test("POST model 非字符串（非 null）→ 400", async () => {
		await withServer(async (base) => {
			for (const bad of [123, {}, [], true]) {
				const { status } = await json(base, "/api/scheduled-tasks", {
					method: "POST",
					body: JSON.stringify({ ...validTask, model: bad }),
				});
				expect(status).toBe(400);
			}
		});
	});

	test("PUT 更新 model；传 null 清空 model（回跟随默认）", async () => {
		await withServer(async (base) => {
			const { body: created } = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({ ...validTask, model: "openai/gpt-4" }),
			});
			const { body: updated } = await json(
				base,
				`/api/scheduled-tasks/${encodeURIComponent(created.task.id)}`,
				{ method: "PUT", body: JSON.stringify({ model: "anthropic/claude" }) },
			);
			expect(updated.task.model).toBe("anthropic/claude");

			// 传 null 清空（前端「跟随默认」选项）
			const { body: cleared } = await json(
				base,
				`/api/scheduled-tasks/${encodeURIComponent(created.task.id)}`,
				{ method: "PUT", body: JSON.stringify({ model: null }) },
			);
			expect(cleared.task.model).toBeUndefined();
		});
	});
});

describe("继承上下文字段透传（inheritContext / contextEpoch）", () => {
	/** 回读任务（GET 列表按 id 找）：断言落盘值而非单次响应体 */
	async function readTask(base: string, id: string) {
		const { body } = await json(base, "/api/scheduled-tasks");
		return (body.tasks as ScheduledTask[]).find((t) => t.id === id);
	}

	const baseTask = {
		schedule: { type: "daily", time: "09:00" },
		agentId: "agent-1",
		prompt: "x",
		projectId: "pa",
	};

	test("POST 透传 inheritContext/contextEpoch；缺省分别为 false/1，显式 true 才继承", async () => {
		await withServer(async (base) => {
			// 显式传 inheritContext:false + contextEpoch:2 → 原样落盘
			const { body: created } = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({
					...baseTask,
					name: "不继承",
					inheritContext: false,
					contextEpoch: 2,
				}),
			});
			// 创建响应本身也带两字段（与 GET 回读一致，前端存后无需再猜）
			expect(created.task.inheritContext).toBe(false);
			expect(created.task.contextEpoch).toBe(2);
			const off = await readTask(base, created.task.id);
			expect(off?.inheritContext).toBe(false);
			expect(off?.contextEpoch).toBe(2);

			// 不传 → 缺省 false / 1（默认不继承）
			const { body: plain } = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({ ...baseTask, name: "默认不继承" }),
			});
			expect(plain.task.inheritContext).toBe(false);
			expect(plain.task.contextEpoch).toBe(1);
			const on = await readTask(base, plain.task.id);
			expect(on?.inheritContext).toBe(false);
			expect(on?.contextEpoch).toBe(1);

			// 显式传 true → 回读 true（只有显式打开才继承）
			const { body: explicit } = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({ ...baseTask, name: "显式继承", inheritContext: true }),
			});
			expect(explicit.task.inheritContext).toBe(true);
			const explicitBack = await readTask(base, explicit.task.id);
			expect(explicitBack?.inheritContext).toBe(true);
		});
	});

	test("PUT 只传 enabled 时不清掉 inheritContext/contextEpoch", async () => {
		await withServer(async (base) => {
			const { body: created } = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({
					...baseTask,
					name: "只改开关",
					inheritContext: false,
					contextEpoch: 2,
				}),
			});
			const { status, body: updated } = await json(
				base,
				`/api/scheduled-tasks/${encodeURIComponent(created.task.id)}`,
				{ method: "PUT", body: JSON.stringify({ enabled: false }) },
			);
			expect(status).toBe(200);
			expect(updated.task.enabled).toBe(false);
			expect(updated.task.inheritContext).toBe(false);
			expect(updated.task.contextEpoch).toBe(2);

			// 落盘也未被复位（回读确认）
			const back = await readTask(base, created.task.id);
			expect(back?.inheritContext).toBe(false);
			expect(back?.contextEpoch).toBe(2);
		});
	});

	test("PUT 继承开关 关→开：抬升 contextEpoch 一代防止复活旧上下文；已是开则不动", async () => {
		await withServer(async (base) => {
			const { body: created } = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({
					...baseTask,
					name: "关转开",
					inheritContext: false,
				}),
			});
			const id = created.task.id;
			expect(created.task.contextEpoch).toBe(1);

			// 关 → 开：epoch 1→2（旧 sched-{id}-1 会话即使残留也不会被续接）
			const { status, body: turnedOn } = await json(
				base,
				`/api/scheduled-tasks/${encodeURIComponent(id)}`,
				{ method: "PUT", body: JSON.stringify({ inheritContext: true }) },
			);
			expect(status).toBe(200);
			expect(turnedOn.task.inheritContext).toBe(true);
			expect(turnedOn.task.contextEpoch).toBe(2);
			const back = await readTask(base, id);
			expect(back?.contextEpoch).toBe(2);

			// 已是开 → 再 PUT inheritContext:true 保持 epoch=2 不变
			const { body: again } = await json(
				base,
				`/api/scheduled-tasks/${encodeURIComponent(id)}`,
				{ method: "PUT", body: JSON.stringify({ inheritContext: true }) },
			);
			expect(again.task.contextEpoch).toBe(2);
		});
	});

	test("PUT 继承开关 缺省（未设置）→关：代际不抬升；缺省→开：抬升一代，不接上旧的 sched-{id}-1 会话", async () => {
		await withServer(async (base) => {
			// 创建时不传 inheritContext（解析为 false = 默认关）
			const { body: created } = await json(base, "/api/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify({ ...baseTask, name: "缺省转开" }),
			});
			const id = created.task.id;
			expect(created.task.inheritContext).toBe(false);
			expect(created.task.contextEpoch).toBe(1);

			// 缺省 → 关：值不变，代际不抬升
			const same = await json(
				base,
				`/api/scheduled-tasks/${encodeURIComponent(id)}`,
				{ method: "PUT", body: JSON.stringify({ inheritContext: false }) },
			);
			expect(same.body.task.inheritContext).toBe(false);
			expect(same.body.task.contextEpoch).toBe(1);

			// 缺省 → 开：抬升一代（功能初版按默认开跑出的旧会话不会被续接）
			const { status, body: turnedOn } = await json(
				base,
				`/api/scheduled-tasks/${encodeURIComponent(id)}`,
				{ method: "PUT", body: JSON.stringify({ inheritContext: true }) },
			);
			expect(status).toBe(200);
			expect(turnedOn.task.inheritContext).toBe(true);
			expect(turnedOn.task.contextEpoch).toBe(2);
		});
	});

	test("PUT 修复坏文件时保留继承字段（inheritContext/contextEpoch 原样落盘）", async () => {
		mkdirSync(tasksDirOf(), { recursive: true });
		writeFileSync(join(tasksDirOf(), "坏任务.md"), "没有 frontmatter");
		await withServer(async (base) => {
			// 坏文件 + 完整合法 body（含两字段）→ upsert 覆盖写，字段按 body 落盘
			const { status, body } = await json(
				base,
				`/api/scheduled-tasks/${encodeURIComponent("坏任务")}`,
				{
					method: "PUT",
					body: JSON.stringify({
						name: "坏任务",
						schedule: { type: "daily", time: "09:30" },
						agentId: "agent-1",
						prompt: "修复后的指令",
						inheritContext: false,
						contextEpoch: 2,
					}),
				},
			);
			expect(status).toBe(200);
			expect(body.task.inheritContext).toBe(false);
			expect(body.task.contextEpoch).toBe(2);

			// 回读确认落盘值（坏文件已被覆盖修复，errors 清空）
			const back = await readTask(base, "坏任务");
			expect(back?.inheritContext).toBe(false);
			expect(back?.contextEpoch).toBe(2);
		});
	});
});

// POST /:id/reset-context — 清空上下文：路由委托注入的 onResetContext，成功回显 { task }
test("POST /:id/reset-context 调用注入的 onResetContext 并回显 { task }", async () => {
	writeTaskFile("每日站会");
	const resetCalls: string[] = [];
	await withServer(
		async (base) => {
			const { status, body } = await json(
				base,
				`/api/scheduled-tasks/${encodeURIComponent("每日站会")}/reset-context`,
				{ method: "POST" },
			);
			expect(status).toBe(200);
			// 注入的回调收到任务 id
			expect(resetCalls).toEqual(["每日站会"]);
			// 响应回显回调返回的任务（新代际）
			expect(body.task.id).toBe("每日站会");
			expect(body.task.contextEpoch).toBe(2);
		},
		{
			onResetContext: async (id) => {
				resetCalls.push(id);
				return {
					id,
					name: id,
					schedule: { type: "daily", time: "09:00" },
					agentId: "agent-1",
					prompt: "x",
					projectId: "pa",
					enabled: true,
					createdAt: 1,
					updatedAt: 2,
					inheritContext: true,
					contextEpoch: 2,
				};
			},
		},
	);
});

// 注入回调抛 scheduler.taskNotFound → 404（沿用 run 路由的 404 语义）
test("POST /:id/reset-context 任务不存在 → 404 scheduler.taskNotFound", async () => {
	await withServer(
		async (base) => {
			const res = await fetch(
				`${base}/api/scheduled-tasks/${encodeURIComponent("missing")}/reset-context`,
				{ method: "POST" },
			);
			expect(res.status).toBe(404);
			expect((await res.json()).failure?.code).toBe("scheduler.taskNotFound");
		},
		{
			onResetContext: async (id) => {
				throw new KernelError("scheduler.taskNotFound", { taskId: id });
			},
		},
	);
});

// DELETE 路由必须 await onTaskDeleted：删除响应回来时清理已完成
// （否则删后立刻重建同名任务会接上旧历史会话）
test("DELETE 路由等待 onTaskDeleted 完成后才响应", async () => {
	writeTaskFile("待删除任务");
	let cleaned = false;
	await withServer(
		async (base) => {
			const res = await fetch(
				`${base}/api/scheduled-tasks/${encodeURIComponent("待删除任务")}`,
				{ method: "DELETE" },
			);
			expect(res.status).toBe(200);
			// 响应到达时回调的 Promise 已 resolve
			expect(cleaned).toBe(true);
		},
		{
			onTaskDeleted: async () => {
				await sleep(30);
				cleaned = true;
			},
		},
	);
});
