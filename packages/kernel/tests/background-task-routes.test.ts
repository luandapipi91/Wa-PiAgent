// background-task-routes.test.ts —— 后台任务 REST 路由测试（HttpRouter 直接调）。
//
// 覆盖四路由（GET 列表 / POST cancel / DELETE 单删 / POST clear-finished）
// 的状态码与 failure.code 契约，以及 /abort 路由的后台任务级联钩子
// （cancelSession(sid, "stop") 不阻塞、先于 callApi）。
// WA_PI_DIR 已由 tests/setup.ts 隔离到临时目录；运行中任务用真实 sleep 进程，
// afterAll 统一 cancelAll（杀掉残留的 sleep 30 进程组）再清理临时 cwd。
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpRouter } from "../src/http-router";
import { registerBackgroundTaskRoutes } from "../src/routes/background-tasks";
import { registerChatRoutes } from "../src/routes/chat";
import {
	BackgroundTaskManager,
	type BackgroundTaskManagerDeps,
} from "../src/background-tasks";
import { atomicWrite } from "../src/scheduler-assets";
import type { BackgroundTaskRecord, WSClientEvent } from "@wa-pi/shared";

const bgRoot = () => join(process.env.WA_PI_DIR!, "background-tasks");
const taskJson = (sessionId: string, taskId: string) =>
	join(bgRoot(), sessionId, `${taskId}.json`);
const taskLog = (sessionId: string, taskId: string) =>
	join(bgRoot(), sessionId, `${taskId}.log`);

let tmpDir = "";
const managers: BackgroundTaskManager[] = [];

function newManager(over: Partial<BackgroundTaskManagerDeps> = {}) {
	const m = new BackgroundTaskManager({ broadcast: () => {}, ...over });
	managers.push(m);
	return m;
}

/** 组装只含 background 路由的 HttpRouter（callApi 传入即视为误用的哨兵） */
function makeRouter(tasks: BackgroundTaskManager): HttpRouter {
	const r = new HttpRouter();
	registerBackgroundTaskRoutes({ tasks })(
		r,
		(async () => {
			throw new Error("callApi 不应被调用");
		}) as any,
		{ projectStore: undefined as any, backgroundTasks: tasks },
	);
	return r;
}

const call = (r: HttpRouter, method: string, url: string) =>
	r.handle(new Request(`http://x${url}`, { method }));

/** 造一条满足 BackgroundTaskRecord 必填字段的终态记录（预置盘上用） */
function presetRecord(
	over: Partial<BackgroundTaskRecord> & { id: string; sessionId: string },
): BackgroundTaskRecord {
	return {
		projectId: "p1",
		kind: "shell",
		command: "echo hi",
		cwd: tmpDir,
		status: "success",
		startedAt: new Date().toISOString(),
		outputFilePath: taskLog(over.sessionId, over.id),
		...over,
	};
}

async function presetOnDisk(rec: BackgroundTaskRecord): Promise<void> {
	const { mkdir } = await import("node:fs/promises");
	await mkdir(join(bgRoot(), rec.sessionId), { recursive: true });
	await atomicWrite(taskJson(rec.sessionId, rec.id), JSON.stringify(rec));
}

/** 轮询 m.get 直到任务非 running（上限 5s） */
async function waitForSettled(
	m: BackgroundTaskManager,
	taskId: string,
	// 默认 15s：全量套件并行跑时 Windows 上 spawn→close 可能超过 5s（实测 taskkill/进程树收尾慢），
	// 正常用例 <1s 即 settle，抬上限只影响负载下的天花板
	timeoutMs = 15000,
): Promise<BackgroundTaskRecord> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const r = await m.get(taskId);
		if (r && r.status !== "running") return r;
		await new Promise((res) => setTimeout(res, 50));
	}
	throw new Error(`任务 ${taskId} 未在 ${timeoutMs}ms 内 settle`);
}

beforeAll(async () => {
	tmpDir = await mkdtemp(join(tmpdir(), "bg-routes-test-"));
});

afterAll(async () => {
	// 杀掉所有残留的运行中进程（detached 子进程不会随测试进程退出）
	for (const m of managers) await m.cancelAll().catch(() => {});
	await new Promise((res) => setTimeout(res, 300));
	await rm(tmpDir, { recursive: true, force: true, maxRetries: 3 }).catch(
		() => {},
	);
});

describe("后台任务 REST 路由", () => {
	test("GET 列表返回新→旧", async () => {
		const m = newManager();
		const t1 = await m.start({
			sessionId: "rt-list",
			projectId: "p1",
			cwd: tmpDir,
			command: "sleep 30",
		});
		const t2 = await m.start({
			sessionId: "rt-list",
			projectId: "p1",
			cwd: tmpDir,
			command: "sleep 30",
		});
		const res = await call(makeRouter(m), "GET", "/api/sessions/rt-list/background-tasks");
		expect(res?.status).toBe(200);
		const body = await res!.json();
		expect(body.tasks.length).toBe(2);
		expect(body.tasks[0].id).toBe(t2.id);
		expect(body.tasks[1].id).toBe(t1.id);
		expect(Date.parse(body.tasks[0].startedAt)).toBeGreaterThanOrEqual(
			Date.parse(body.tasks[1].startedAt),
		);
	});

	test("POST cancel 运行中 → 200 且 status cancelled(cancelledBy user)", async () => {
		const m = newManager();
		const t = await m.start({
			sessionId: "rt-cancel",
			projectId: "p1",
			cwd: tmpDir,
			command: "sleep 30",
		});
		const res = await call(
			makeRouter(m),
			"POST",
			`/api/sessions/rt-cancel/background-tasks/${t.id}/cancel`,
		);
		expect(res?.status).toBe(200);
		const body = await res!.json();
		expect(body.task.status).toBe("cancelled");
		expect(body.task.cancelledBy).toBe("user");
	});

	test("POST cancel 已终态 → 409 failure.code background.notRunning", async () => {
		const m = newManager();
		await presetOnDisk(
			presetRecord({ id: "bg-done", sessionId: "rt-cancel-done", status: "success" }),
		);
		const res = await call(
			makeRouter(m),
			"POST",
			"/api/sessions/rt-cancel-done/background-tasks/bg-done/cancel",
		);
		expect(res?.status).toBe(409);
		const body = await res!.json();
		// error 是中文文案（前端 toast 直接展示），failure.code 是机器码（字典渲染）
		expect(body.error).toBe("任务不在运行中");
		expect(body.failure.code).toBe("background.notRunning");
	});

	test("POST cancel 未知 → 404 background.taskNotFound", async () => {
		const m = newManager();
		const res = await call(
			makeRouter(m),
			"POST",
			"/api/sessions/rt-none/background-tasks/bg-missing/cancel",
		);
		expect(res?.status).toBe(404);
		const body = await res!.json();
		expect(body.error).toBe("任务不存在");
		expect(body.failure.code).toBe("background.taskNotFound");
	});

	test("POST cancel 跨会话（URL 的 sessionId 与记录不符）→ 404 且不取消", async () => {
		const m = newManager();
		const t = await m.start({
			sessionId: "rt-xcancel-a",
			projectId: "p1",
			cwd: tmpDir,
			command: "sleep 30",
		});
		// 用会话 B 的 URL 取消会话 A 的任务
		const res = await call(
			makeRouter(m),
			"POST",
			`/api/sessions/rt-xcancel-b/background-tasks/${t.id}/cancel`,
		);
		expect(res?.status).toBe(404);
		const body = await res!.json();
		expect(body.failure.code).toBe("background.taskNotFound");
		// 未被取消：仍是 running
		const rec = await m.get(t.id);
		expect(rec?.status).toBe("running");
	});

	test("DELETE 跨会话（URL 的 sessionId 与记录不符）→ 404 且文件仍在", async () => {
		const m = newManager();
		const t = await m.start({
			sessionId: "rt-xdel-a",
			projectId: "p1",
			cwd: tmpDir,
			command: "echo done",
		});
		await waitForSettled(m, t.id);
		// 用会话 B 的 URL 删除会话 A 的任务
		const res = await call(
			makeRouter(m),
			"DELETE",
			`/api/sessions/rt-xdel-b/background-tasks/${t.id}`,
		);
		expect(res?.status).toBe(404);
		const body = await res!.json();
		expect(body.failure.code).toBe("background.taskNotFound");
		expect(existsSync(taskJson("rt-xdel-a", t.id))).toBe(true);
	});

	test("DELETE returns 409 while running", async () => {
		const m = newManager();
		const t = await m.start({
			sessionId: "rt-del",
			projectId: "p1",
			cwd: tmpDir,
			command: "sleep 30",
		});
		const res = await call(
			makeRouter(m),
			"DELETE",
			`/api/sessions/rt-del/background-tasks/${t.id}`,
		);
		expect(res?.status).toBe(409);
		const body = await res!.json();
		expect(body.failure.code).toBe("background.running");
		// 运行中拒删：记录文件仍在
		expect(existsSync(taskJson("rt-del", t.id))).toBe(true);
	});

	test("DELETE removes record and log when settled", async () => {
		const m = newManager();
		const t = await m.start({
			sessionId: "rt-del2",
			projectId: "p1",
			cwd: tmpDir,
			command: "echo done",
		});
		await waitForSettled(m, t.id);
		const res = await call(
			makeRouter(m),
			"DELETE",
			`/api/sessions/rt-del2/background-tasks/${t.id}`,
		);
		expect(res?.status).toBe(200);
		expect(await res!.json()).toEqual({ removed: true });
		expect(existsSync(taskJson("rt-del2", t.id))).toBe(false);
		expect(existsSync(taskLog("rt-del2", t.id))).toBe(false);
	});

	test("clear-finished 只删终态", async () => {
		const m = newManager();
		await presetOnDisk(
			presetRecord({ id: "bg-old", sessionId: "rt-clear", status: "failed" }),
		);
		const running = await m.start({
			sessionId: "rt-clear",
			projectId: "p1",
			cwd: tmpDir,
			command: "sleep 30",
		});
		const res = await call(
			makeRouter(m),
			"POST",
			"/api/sessions/rt-clear/background-tasks/clear-finished",
		);
		expect(res?.status).toBe(200);
		const body = await res!.json();
		expect(body.removed).toBe(1);
		// 终态已删、运行中仍在
		expect(existsSync(taskJson("rt-clear", "bg-old"))).toBe(false);
		expect(existsSync(taskJson("rt-clear", running.id))).toBe(true);
	});
});

describe("/abort 路由后台任务级联", () => {
	test("/abort 路由调用 ctx.backgroundTasks.cancelSession(sessionId, 'stop') 后再 callApi", async () => {
		const r = new HttpRouter();
		const order: string[] = [];
		const events: WSClientEvent[] = [];
		const ctx = {
			projectStore: undefined as any,
			backgroundTasks: {
				cancelSession: (sessionId: string, by: string) => {
					order.push(`cancel:${sessionId}:${by}`);
					return Promise.resolve(0);
				},
			} as any,
		};
		registerChatRoutes(
			r,
			async (e) => {
				order.push("callApi");
				events.push(e);
				return Response.json({ ok: true });
			},
			ctx,
		);
		const res = await r.handle(
			new Request("http://x/api/agents/p1/s9/abort", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ agentName: "dev" }),
			}),
		);
		expect(res?.status).toBe(200);
		// 级联先于 callApi，且参数正确（不阻塞：Promise 同步发起即返回）
		expect(order).toEqual(["cancel:s9:stop", "callApi"]);
		expect(events.map((e) => e.type)).toContain("agent:abort");
	});
});
