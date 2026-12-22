// 后台任务 REST 接口集成测试（第三层：真实 HTTP，进程内隔离内核）
//
// 覆盖 /api/sessions/:sessionId/background-tasks 全部端点的成功与错误路径：
//   GET 列表 / POST cancel / DELETE 单删 / POST clear-finished，
// 以及 manager + projectStore 组合的会话删除级联语义（软删保留目录、永久删除清目录）。
// ws-server 事件层钩子（session:delete / trash:delete / trash:empty）由 E2E 覆盖，
// 这里直接调 kernel.backgroundTasks.cancelSession/purgeSession 模拟级联后的效果。
//
// WA_PI_DIR 不在本文件里设置：bunfig [test].preload（tests/setup.ts）已把它隔离到
// 临时目录，且 @wa-pi/shared 常量与 manager 的 tasksRoot()（动态读 env）指向同一目录，
// 文件系统断言用 shared 的 WA_PI_DIR 即可。
import { test, expect, afterAll } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";

// preload 已隔离 WA_PI_DIR，但 startKernel 仍会改 PI_CODING_AGENT_DIR/PI_EXPERIMENTAL；
// bun test --isolate 不隔离 process.env，不恢复会污染同一 worker 后续测试文件。
const ORIG_ENV = {
	WA_PI_DIR: process.env.WA_PI_DIR,
	HTTP_PROXY: process.env.HTTP_PROXY,
	HTTPS_PROXY: process.env.HTTPS_PROXY,
	http_proxy: process.env.http_proxy,
	https_proxy: process.env.https_proxy,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
	PI_EXPERIMENTAL: process.env.PI_EXPERIMENTAL,
};

const { WA_PI_DIR: KERNEL_DATA_DIR, BACKGROUND_ERROR_CODES } =
	await import("@wa-pi/shared");
const { startKernel } = await import("../src/index");
const { ProjectStore } = await import("../src/project-store");

/** 任务记录目录：<WA_PI_DIR>/background-tasks/<sessionId>（与 src/background-tasks.ts 同布局） */
function sessionTaskDir(sessionId: string): string {
	return join(KERNEL_DATA_DIR, "background-tasks", sessionId);
}

// 与 preview-route.integration.test.ts 同款：临时空闲端口，避免撞正在运行的 wa-pi
function getFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const s = createServer();
		s.unref();
		s.on("error", reject);
		s.listen(0, () => {
			const addr = s.address();
			if (addr && typeof addr === "object") {
				const p = addr.port;
				s.close(() => resolve(p));
			} else {
				s.close();
				reject(new Error("无法获取空闲端口"));
			}
		});
	});
}

/** 轮询直到条件成立，上限 15s（等待真实子进程收尾等异步落盘；发版门禁的托管 macOS runner 全量并行时 5s 偶发不够，run 50964698695） */
async function until(
	cond: () => Promise<boolean>,
	timeoutMs = 15000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await cond()) return;
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`等待条件超时（${timeoutMs}ms）`);
}

let kernel: Awaited<ReturnType<typeof startKernel>> | null = null;
let base = "";
let store = new ProjectStore();
let project: Awaited<ReturnType<typeof store.createProject>> | null = null;
/** 主会话：用例 1/2（列表与 cancel）复用；其余用例各建独立会话互不污染 */
let mainSessionId = "";

afterAll(async () => {
	// 先终止全部运行中任务再停内核（避免孤儿 shell；stop 本身不清 reapTimer 等句柄）
	try {
		await kernel?.backgroundTasks.cancelAll();
	} catch {
		/* 兜底清理，失败不阻塞 */
	}
	try {
		await kernel?.stop();
	} catch {
		/* 忽略关闭失败 */
	}
	// 恢复被污染的 env（Bun 的代理变量 delete 清不掉，统一赋回原值或空串）
	process.env.WA_PI_DIR = ORIG_ENV.WA_PI_DIR ?? "";
	process.env.HTTP_PROXY = ORIG_ENV.HTTP_PROXY ?? "";
	process.env.HTTPS_PROXY = ORIG_ENV.HTTPS_PROXY ?? "";
	process.env.http_proxy = ORIG_ENV.http_proxy ?? "";
	process.env.https_proxy = ORIG_ENV.https_proxy ?? "";
	process.env.PI_CODING_AGENT_DIR = ORIG_ENV.PI_CODING_AGENT_DIR ?? "";
	process.env.PI_EXPERIMENTAL = ORIG_ENV.PI_EXPERIMENTAL ?? "";
});

test("GET 列表：initially empty", async () => {
	const port = await getFreePort();
	kernel = await startKernel({ port });
	base = `http://127.0.0.1:${kernel.port}`;

	// 项目 cwd 必须真实存在（后台任务的 spawn cwd），放到隔离目录内，随 preload 清理
	const projectCwd = join(KERNEL_DATA_DIR, "workdir-bg-it");
	await mkdir(projectCwd, { recursive: true });
	store = new ProjectStore(); // 默认 PROJECTS_FILE（shared 常量已固化为隔离目录），与 kernel 内部实例同文件
	project = await store.createProject({ name: "bg-it", cwd: projectCwd });
	mainSessionId = (
		await store.createSession({
			projectId: project.id,
			primaryAgent: "general-purpose",
			title: "bg-it 主会话",
		})
	).id;

	const res = await fetch(`${base}/api/sessions/${mainSessionId}/background-tasks`);
	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({ tasks: [] });
});

test("start 后 GET 列表含运行中任务；POST cancel → 200 cancelled(user)；再 POST → 409", async () => {
	const rec = await kernel!.backgroundTasks.start({
		sessionId: mainSessionId,
		projectId: project!.id,
		cwd: project!.cwd,
		command: "sleep 30",
	});
	expect(rec.status).toBe("running");

	const list = await (
		await fetch(`${base}/api/sessions/${mainSessionId}/background-tasks`)
	).json();
	expect(
		list.tasks.some((t: any) => t.id === rec.id && t.status === "running"),
	).toBe(true);

	// 取消：body 缺省 by=user → 200 cancelled(user)
	const c1 = await fetch(
		`${base}/api/sessions/${mainSessionId}/background-tasks/${rec.id}/cancel`,
		{ method: "POST" },
	);
	expect(c1.status).toBe(200);
	const c1body = await c1.json();
	expect(c1body.task.status).toBe("cancelled");
	expect(c1body.task.cancelledBy).toBe("user");

	// 已终态再取消 → 409 background.notRunning
	const c2 = await fetch(
		`${base}/api/sessions/${mainSessionId}/background-tasks/${rec.id}/cancel`,
		{ method: "POST" },
	);
	expect(c2.status).toBe(409);
	expect((await c2.json()).failure.code).toBe(BACKGROUND_ERROR_CODES.notRunning);
});

// 回归（Windows）：日志 fd 曾用追加模式打开 → Git Bash 内建/coreutils 写入 EBADF，输出丢失且假失败。
// 真实 spawn + 真实 HTTP：三种写入方（bun / echo / tail）的输出都要经 GET 列表可见。
test("真实任务结束：bash 内建 / coreutils / 原生 exe 输出经 GET 列表可见，状态 success", async () => {
	const sessionId = (
		await store.createSession({
			projectId: project!.id,
			primaryAgent: "general-purpose",
			title: "bg-it 输出用例",
		})
	).id;
	const rec = await kernel!.backgroundTasks.start({
		sessionId,
		projectId: project!.id,
		cwd: project!.cwd,
		command: `bun -e "console.log('native-out')" > inner.log 2>&1; echo "full exit=$?"; tail -n 1 inner.log`,
	});
	let settled: any;
	await until(async () => {
		const list = await (
			await fetch(`${base}/api/sessions/${sessionId}/background-tasks`)
		).json();
		settled = list.tasks.find((t: any) => t.id === rec.id);
		return settled && settled.status !== "running";
	}, 15000);
	expect(settled.status).toBe("success");
	expect(settled.exitCode).toBe(0);
	expect(settled.outputTail).toEqual(["full exit=0", "native-out"]);
	expect(settled.outputFileExists).toBe(true);
	expect(await readFile(settled.outputFilePath, "utf8")).toBe("full exit=0\nnative-out\n");
});

test("DELETE 运行中 → 409 background.running；终态后 → 200 且 .json 与 .log 均删", async () => {
	// 独立会话，避免受主会话遗留记录影响
	const sessionId = (
		await store.createSession({
			projectId: project!.id,
			primaryAgent: "general-purpose",
			title: "bg-it 删除用例",
		})
	).id;
	const rec = await kernel!.backgroundTasks.start({
		sessionId,
		projectId: project!.id,
		cwd: project!.cwd,
		command: "sleep 30",
	});

	// 运行中删除 → 409 background.running
	const d1 = await fetch(
		`${base}/api/sessions/${sessionId}/background-tasks/${rec.id}`,
		{ method: "DELETE" },
	);
	expect(d1.status).toBe(409);
	expect((await d1.json()).failure.code).toBe(BACKGROUND_ERROR_CODES.running);

	// cancel 置终态；DELETE 会先 409（manager 内存条目要等子进程 close 收尾后才移除），
	// 轮询重试直到 200（上限 5s）
	await kernel!.backgroundTasks.cancel(rec.id, "user");
	let removedRes: Response | null = null;
	await until(async () => {
		removedRes = await fetch(
			`${base}/api/sessions/${sessionId}/background-tasks/${rec.id}`,
			{ method: "DELETE" },
		);
		return removedRes!.status === 200;
	});
	expect(removedRes!.status).toBe(200);
	expect(await removedRes!.json()).toEqual({ removed: true });

	// 记录与日志均被删除
	expect(existsSync(join(sessionTaskDir(sessionId), `${rec.id}.json`))).toBe(false);
	expect(existsSync(join(sessionTaskDir(sessionId), `${rec.id}.log`))).toBe(false);
});

test("clear-finished 只删终态", async () => {
	const sessionId = (
		await store.createSession({
			projectId: project!.id,
			primaryAgent: "general-purpose",
			title: "bg-it 清理用例",
		})
	).id;
	// 一个保持运行、一个快速完成
	const rRunning = await kernel!.backgroundTasks.start({
		sessionId,
		projectId: project!.id,
		cwd: project!.cwd,
		command: "sleep 30",
	});
	const rDone = await kernel!.backgroundTasks.start({
		sessionId,
		projectId: project!.id,
		cwd: project!.cwd,
		command: "echo ok",
	});
	await until(
		async () => (await kernel!.backgroundTasks.get(rDone.id))?.status !== "running",
	);

	const res = await fetch(
		`${base}/api/sessions/${sessionId}/background-tasks/clear-finished`,
		{ method: "POST" },
	);
	expect(res.status).toBe(200);
	// 仅快速完成的任务被清（运行中的 rRunning 跳过）
	expect(await res.json()).toEqual({ removed: 1 });

	const list = await (
		await fetch(`${base}/api/sessions/${sessionId}/background-tasks`)
	).json();
	expect(list.tasks.map((t: any) => t.id)).toEqual([rRunning.id]);

	// 收尾：结束运行中任务，不留给 afterAll
	await kernel!.backgroundTasks.cancel(rRunning.id, "user");
});

test("未知任务 → 404 failure.code background.taskNotFound", async () => {
	const ghost = "bg-nope-0000";
	const del = await fetch(
		`${base}/api/sessions/${mainSessionId}/background-tasks/${ghost}`,
		{ method: "DELETE" },
	);
	expect(del.status).toBe(404);
	expect((await del.json()).failure.code).toBe(BACKGROUND_ERROR_CODES.taskNotFound);

	const cancel = await fetch(
		`${base}/api/sessions/${mainSessionId}/background-tasks/${ghost}/cancel`,
		{ method: "POST" },
	);
	expect(cancel.status).toBe(404);
	expect((await cancel.json()).failure.code).toBe(BACKGROUND_ERROR_CODES.taskNotFound);
});

test("软删会话 → 任务变 cancelled(session-delete)、目录保留；永久删除 → 目录被删", async () => {
	// 不触发 ws-server 事件：projectStore 方法 + manager 级联方法模拟删除链路最终效果
	const sessionId = (
		await store.createSession({
			projectId: project!.id,
			primaryAgent: "general-purpose",
			title: "bg-it 级联用例",
		})
	).id;
	const rec = await kernel!.backgroundTasks.start({
		sessionId,
		projectId: project!.id,
		cwd: project!.cwd,
		command: "sleep 30",
	});
	const dir = sessionTaskDir(sessionId);
	expect(existsSync(join(dir, `${rec.id}.json`))).toBe(true);

	// 软删（标 deletedAt）→ 级联取消（ws-server 的 session:delete 钩子行为）→ 目录保留
	await store.deleteSession(sessionId);
	expect(
		await kernel!.backgroundTasks.cancelSession(sessionId, "session-delete"),
	).toBe(1);
	const afterSoft = await kernel!.backgroundTasks.get(rec.id);
	expect(afterSoft?.status).toBe("cancelled");
	expect(afterSoft?.cancelledBy).toBe("session-delete");
	expect(existsSync(join(dir, `${rec.id}.json`))).toBe(true);

	// 永久删除 → 级联清目录（trash:delete/empty 钩子的 purgeSession 行为）
	await store.permanentlyDeleteSessions([sessionId]);
	expect(await kernel!.backgroundTasks.purgeSession(sessionId)).toBe(true);
	expect(existsSync(dir)).toBe(false);
});
