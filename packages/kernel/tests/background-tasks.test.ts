// background-tasks.test.ts —— BackgroundTaskManager 行为测试（真实进程）。
//
// 布局：<WA_PI_DIR>/background-tasks/<sessionId>/<taskId>.json|.log
// WA_PI_DIR 已由 tests/setup.ts 隔离到临时目录；每例新建 manager，
// afterAll 统一 cancelAll（杀掉残留的 sleep 30 进程组）再清理临时 cwd。
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, mkdtemp, writeFile, utimes } from "node:fs/promises";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWrite } from "../src/scheduler-assets";
import { KernelError } from "../src/kernel-error";
import {
	BackgroundTaskManager,
	shellSpawnPlan,
	tailOf,
	type BackgroundTaskManagerDeps,
} from "../src/background-tasks";
import { WINDOWS_BASH_COMMAND_RUNNER } from "../src/shell-detect";
import type { BackgroundTaskRecord, WSServerEvent } from "@wa-pi/shared";
import { errorCodeOf } from "./helpers/kernel-error-code";

const bgRoot = () => join(process.env.WA_PI_DIR!, "background-tasks");
const taskJson = (sessionId: string, taskId: string) =>
	join(bgRoot(), sessionId, `${taskId}.json`);

let tmpDir = "";

const managers: BackgroundTaskManager[] = [];

function newManager(over: Partial<BackgroundTaskManagerDeps> = {}) {
	const events: WSServerEvent[] = [];
	const m = new BackgroundTaskManager({
		broadcast: (e) => events.push(e),
		...over,
	});
	managers.push(m);
	return { m, events };
}

/** 轮询 m.get 直到任务非 running，返回终态记录。
 *  上限 15s：任务是真实 shell 子进程（echo/sleep），Windows 并行全量批 + Defender 扫描新进程时
 *  spawn 可达数秒，5s 曾在全量批里间歇性超时；断言只看终态，放宽上限不削弱它 */
async function waitForSettled(
	m: BackgroundTaskManager,
	taskId: string,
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

/** 造一条满足 BackgroundTaskRecord 必填字段的记录（预置盘上用） */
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
		outputFilePath: join(bgRoot(), over.sessionId, `${over.id}.log`),
		...over,
	};
}

async function presetOnDisk(rec: BackgroundTaskRecord): Promise<void> {
	const dir = join(bgRoot(), rec.sessionId);
	await mkdir(dir, { recursive: true });
	await atomicWrite(join(dir, `${rec.id}.json`), JSON.stringify(rec));
}

beforeAll(async () => {
	tmpDir = await mkdtemp(join(tmpdir(), "bg-tasks-test-"));
});

afterAll(async () => {
	// 杀掉所有残留的运行中进程（detached 子进程不会随测试进程退出）
	for (const m of managers) await m.cancelAll().catch(() => {});
	// 等进程组真正退出，再删临时 cwd（避免 Windows EBUSY；POSIX 无害）
	await new Promise((res) => setTimeout(res, 500));
	await rm(tmpDir, { recursive: true, force: true, maxRetries: 3 }).catch(
		() => {},
	);
});

describe("BackgroundTaskManager", () => {
	test("start 写 running 记录并在进程结束后 settle 为 success", async () => {
		const { m, events } = newManager();
		const t = await m.start({
			sessionId: "s1",
			projectId: "p1",
			cwd: tmpDir,
			command: "sleep 0.2 && echo done",
			toolCallId: "tc1",
		});
		expect(t.status).toBe("running");
		expect(t.id.startsWith("bg-")).toBe(true);
		const onDisk = JSON.parse(
			await readFile(taskJson("s1", t.id), "utf8"),
		) as BackgroundTaskRecord;
		expect(onDisk.status).toBe("running");

		const final = await waitForSettled(m, t.id);
		expect(final.status).toBe("success");
		expect(final.exitCode).toBe(0);
		expect(final.outputTail).toEqual(["done"]);
		expect(final.toolCallId).toBe("tc1");
		expect(await readFile(final.outputFilePath, "utf8")).toBe("done\n");
		expect(
			events.filter((e) => e.type === "background-task:changed").length,
		).toBeGreaterThanOrEqual(2);
	});

	test("非零退出码 → failed 且带 exitCode", async () => {
		const { m } = newManager();
		const t = await m.start({
			sessionId: "s2",
			projectId: "p1",
			cwd: tmpDir,
			command: "exit 3",
		});
		const final = await waitForSettled(m, t.id);
		expect(final.status).toBe("failed");
		expect(final.exitCode).toBe(3);
	});

	// 回归（Windows）：日志 fd 曾用追加模式打开，Git Bash（MSYS2）对这种句柄 write() 报 EBADF——
	// bash 内建 / coreutils 一写即退出码 1、日志 0 字节，只有原生 exe 写得出；表现为
	// 「xxx | tail」型命令一律假失败且查不到输出。此用例把三种写入方放进同一条命令。
	test("bash 内建 / coreutils / 原生 exe 混合输出都进日志且顺序正确", async () => {
		const { m } = newManager();
		const t = await m.start({
			sessionId: "s-msys",
			projectId: "p1",
			cwd: tmpDir,
			command: `bun -e "console.log('native-out')" > inner.log 2>&1; echo "full exit=$?"; tail -n 1 inner.log | cut -c1-20`,
		});
		const final = await waitForSettled(m, t.id, 15000);
		expect(final.status).toBe("success");
		expect(final.exitCode).toBe(0);
		expect(final.outputTail).toEqual(["full exit=0", "native-out"]);
		expect(final.outputBytes).toBeGreaterThan(0);
	});

	test("timeout 到点杀进程 → timeout 且进程已退出", async () => {
		const { m } = newManager();
		const t = await m.start({
			sessionId: "s3",
			projectId: "p1",
			cwd: tmpDir,
			command: "sleep 30",
			timeoutSec: 1,
		});
		expect(t.pid).toBeDefined();
		const final = await waitForSettled(m, t.id);
		expect(final.status).toBe("timeout");
		expect(final.timedOut).toBe(true);
		expect(
			Date.parse(final.finishedAt!) - Date.parse(final.startedAt),
		).toBeLessThan(5000);
		expect(() => process.kill(t.pid!, 0)).toThrow();
	});

	test("cancel 杀进程树 → cancelled，子进程一并退出", async () => {
		const { m } = newManager();
		const t = await m.start({
			sessionId: "s4",
			projectId: "p1",
			cwd: tmpDir,
			command: "sleep 30 & sleep 30 & wait",
		});
		const cancelled = await m.cancel(t.id, "user");
		expect(cancelled.status).toBe("cancelled");
		expect(cancelled.cancelledBy).toBe("user");
		if (process.platform !== "win32") {
			// 进程组被杀：轮询到 pgrep 找不到 sleep 30 为止（最多 5s；原来固定等 1s，
			// CI 负载下信号送达/进程退出可能晚于 1s 而误报，0.14.6 发版 attempt 2 即为此）；
			// -fx 精确匹配整条命令行，避免误伤机器上无关的 sleep 300 等进程
			const deadline = Date.now() + 5000;
			let pg = spawnSync("pgrep", ["-fx", "sleep 30"]);
			while (pg.status === 0 && Date.now() < deadline) {
				await new Promise((res) => setTimeout(res, 100));
				pg = spawnSync("pgrep", ["-fx", "sleep 30"]);
			}
			expect(pg.status).not.toBe(0);
		}
	});

	test("第 maxConcurrent+1 个被拒 concurrencyLimit 且不落记录", async () => {
		const { m } = newManager({ maxConcurrent: 2 });
		await m.start({ sessionId: "s5", projectId: "p1", cwd: tmpDir, command: "sleep 30" });
		await m.start({ sessionId: "s5", projectId: "p1", cwd: tmpDir, command: "sleep 30" });
		const code = await errorCodeOf(
			m.start({ sessionId: "s5", projectId: "p1", cwd: tmpDir, command: "echo x" }),
		);
		expect(code).toBe("background.concurrencyLimit");
		const files = await readdir(join(bgRoot(), "s5"));
		expect(files.filter((f) => f.endsWith(".json")).length).toBe(2);
	});

	test("cancelSession / cancelProject / cancelAll 只动匹配的", async () => {
		const { m } = newManager();
		const t1 = await m.start({ sessionId: "s6a", projectId: "p1", cwd: tmpDir, command: "sleep 30" });
		const t2 = await m.start({ sessionId: "s6b", projectId: "p1", cwd: tmpDir, command: "sleep 30" });
		const t3 = await m.start({ sessionId: "s6c", projectId: "p2", cwd: tmpDir, command: "sleep 30" });

		expect(await m.cancelSession("s6a", "stop")).toBe(1);
		expect((await m.get(t1.id))!.status).toBe("cancelled");
		expect((await m.get(t2.id))!.status).toBe("running");

		expect(await m.cancelProject("p1", "agent")).toBe(1);
		expect((await m.get(t2.id))!.status).toBe("cancelled");
		expect((await m.get(t3.id))!.status).toBe("running");

		expect(await m.cancelAll()).toBe(1);
		expect((await m.get(t3.id))!.status).toBe("interrupted");
		expect((await m.get(t3.id))!.error).toBe("kernel_exit");
	});

	test("cancel 对未知 id 抛 taskNotFound，对已终态抛 notRunning", async () => {
		const { m } = newManager();
		const t = await m.start({ sessionId: "s7", projectId: "p1", cwd: tmpDir, command: "echo ok" });
		await waitForSettled(m, t.id);
		expect(await errorCodeOf(m.cancel("bg-nonexistent", "user"))).toBe(
			"background.taskNotFound",
		);
		expect(await errorCodeOf(m.cancel(t.id, "user"))).toBe(
			"background.notRunning",
		);
	});

	test("list 合并盘上终态与内存运行中，新→旧", async () => {
		const { m } = newManager();
		await presetOnDisk(
			presetRecord({
				id: "bg-old-disk",
				sessionId: "s8",
				startedAt: "2026-01-01T00:00:00.000Z",
			}),
		);
		const running = await m.start({ sessionId: "s8", projectId: "p1", cwd: tmpDir, command: "sleep 30" });
		const list = await m.list("s8");
		expect(list.length).toBe(2);
		expect(list[0].id).toBe(running.id);
		expect(list[0].status).toBe("running");
		expect(list[1].id).toBe("bg-old-disk");
		await m.cancel(running.id, "user");
	});

	test("pruneLogs：3 天前已结束的任务删 .log 并标 outputPrunedAt（目录空则删）；最近与运行中的不动", async () => {
		const { m, events } = newManager();
		const now = Date.parse("2026-12-03T12:00:00.000Z");
		const day = 86_400_000;
		const iso = (ms: number) => new Date(ms).toISOString();
		// 旧成功任务（4 天前结束）→ 清日志，记录保留
		await presetOnDisk(
			presetRecord({ id: "bg-old", sessionId: "s-prune-old", status: "success", startedAt: iso(now - 4 * day - 60_000), finishedAt: iso(now - 4 * day) }),
		);
		await writeFile(join(bgRoot(), "s-prune-old", "bg-old.log"), "x");
		// 同目录：5 天前取消的（清）+ 1 天前成功的（不动）→ 只删旧日志，目录保留
		await presetOnDisk(presetRecord({ id: "bg-old-cancel", sessionId: "s-prune-mix", status: "cancelled", finishedAt: iso(now - 5 * day), outputTail: ["last line"] }));
		await writeFile(join(bgRoot(), "s-prune-mix", "bg-old-cancel.log"), "x");
		await presetOnDisk(presetRecord({ id: "bg-new", sessionId: "s-prune-mix", status: "success", finishedAt: iso(now - 1 * day) }));
		await writeFile(join(bgRoot(), "s-prune-mix", "bg-new.log"), "x");
		// 运行中（10 天前开始）→ 不动
		await presetOnDisk(presetRecord({ id: "bg-run", sessionId: "s-prune-run", status: "running", startedAt: iso(now - 10 * day) }));
		await writeFile(join(bgRoot(), "s-prune-run", "bg-run.log"), "x");
		// 孤儿日志：记录已被删、只剩 4 天前的 .log（按 mtime）→ 删，空目录一并删
		await mkdir(join(bgRoot(), "s-prune-orphan"), { recursive: true });
		const orphanLog = join(bgRoot(), "s-prune-orphan", "ghost.log");
		await writeFile(orphanLog, "x");
		await utimes(orphanLog, new Date(now - 4 * day), new Date(now - 4 * day));

		const r = await m.pruneLogs(3 * day, now);

		// scanned 含前面用例留在同一目录的记录，不写死
		expect(r.prunedLogs).toBe(3);
		expect(r.removedDirs).toBe(1);
		expect(r.scanned).toBeGreaterThanOrEqual(4);
		// 记录（JSON）保留，只清日志
		expect(existsSync(join(bgRoot(), "s-prune-old", "bg-old.json"))).toBe(true);
		expect(existsSync(join(bgRoot(), "s-prune-old", "bg-old.log"))).toBe(false);
		expect(existsSync(join(bgRoot(), "s-prune-orphan"))).toBe(false);
		expect(existsSync(join(bgRoot(), "s-prune-mix", "bg-old-cancel.log"))).toBe(false);
		const oldCancel = JSON.parse(await readFile(taskJson("s-prune-mix", "bg-old-cancel"), "utf8"));
		expect(oldCancel.outputPrunedAt).toBe(iso(now));
		expect(oldCancel.outputTail).toEqual(["last line"]); // 尾部摘要保留
		expect(existsSync(join(bgRoot(), "s-prune-mix", "bg-new.log"))).toBe(true);
		expect(existsSync(join(bgRoot(), "s-prune-run", "bg-run.log"))).toBe(true);
		// 两条被清理的记录各广播一次
		expect(events.filter((e) => e.type === "background-task:changed").length).toBe(2);
	});

	test("pruneLogs 幂等：已标 outputPrunedAt 的记录再扫不重复计数与广播", async () => {
		const { m, events } = newManager();
		const now = Date.parse("2026-12-03T12:00:00.000Z");
		const day = 86_400_000;
		await presetOnDisk(presetRecord({ id: "bg-old", sessionId: "s-prune-2", status: "success", finishedAt: new Date(now - 4 * day).toISOString() }));
		await m.pruneLogs(3 * day, now);
		events.length = 0;
		const r = await m.pruneLogs(3 * day, now);
		// 同一测试目录里还有其他用例的文件，scanned 不写死；只断言不重复清理与广播
		expect(r.prunedLogs).toBe(0);
		expect(r.removedDirs).toBe(0);
		expect(events.filter((e) => e.type === "background-task:changed").length).toBe(0);
	});

	test("list/get 返回派生字段 outputFileExists：日志文件不存在 → false，存在 → true（记录本身不改）", async () => {
		const { m } = newManager();
		// 盘上终态记录，日志文件不存在
		await presetOnDisk(presetRecord({ id: "bg-noexist", sessionId: "s-exists", status: "success" }));
		// 盘上终态记录，日志文件存在
		await presetOnDisk(presetRecord({ id: "bg-exist", sessionId: "s-exists", status: "success" }));
		await writeFile(join(bgRoot(), "s-exists", "bg-exist.log"), "x");
		const list = await m.list("s-exists");
		const noexist = list.find((r) => r.id === "bg-noexist")!;
		const exist = list.find((r) => r.id === "bg-exist")!;
		expect(noexist.outputFileExists).toBe(false);
		expect(exist.outputFileExists).toBe(true);
		expect((await m.get("bg-noexist"))!.outputFileExists).toBe(false);
		// 派生字段不写回盘上记录
		const raw = JSON.parse(await readFile(taskJson("s-exists", "bg-noexist"), "utf8"));
		expect(raw.outputFileExists).toBeUndefined();
		// 运行中的任务：日志在启动时创建 → true
		const t = await m.start({ sessionId: "s-exists", projectId: "p1", cwd: tmpDir, command: "sleep 30" });
		const running = (await m.list("s-exists")).find((r) => r.id === t.id)!;
		expect(running.outputFileExists).toBe(true);
	});

	test("reconcile：盘上 running → interrupted，writeBack pending → failed(kernel_exit)，孤儿目录删除", async () => {
		const { m, events } = newManager();
		await presetOnDisk(presetRecord({ id: "bg-rc-run", sessionId: "s9", status: "running" }));
		await presetOnDisk(
			presetRecord({
				id: "bg-rc-wb",
				sessionId: "s9",
				writeBack: { status: "pending", at: "2026-01-01T00:00:00.000Z" },
			}),
		);
		// 不在 knownSessionIds 里的孤儿会话目录
		const orphanDir = join(bgRoot(), "s-orphan");
		await mkdir(orphanDir, { recursive: true });
		await atomicWrite(
			join(orphanDir, "bg-orphan.json"),
			JSON.stringify(presetRecord({ id: "bg-orphan", sessionId: "s-orphan" })),
		);

		await m.reconcile({ knownSessionIds: ["s9"] });

		const runRec = JSON.parse(await readFile(taskJson("s9", "bg-rc-run"), "utf8"));
		expect(runRec.status).toBe("interrupted");
		expect(runRec.error).toBe("kernel_exit");
		const wbRec = JSON.parse(await readFile(taskJson("s9", "bg-rc-wb"), "utf8"));
		expect(wbRec.writeBack!.status).toBe("failed");
		expect(wbRec.writeBack!.reason).toBe("kernel_exit");
		expect(existsSync(orphanDir)).toBe(false);
		// 两条被对账的记录各广播一次
		expect(events.filter((e) => e.type === "background-task:changed").length).toBe(2);
	});

	test("purgeSession 有运行中任务时返回 false 且不删；终态后返回 true 并删目录与 .log", async () => {
		const { m } = newManager();
		const t = await m.start({ sessionId: "s10", projectId: "p1", cwd: tmpDir, command: "sleep 30" });
		expect(await m.purgeSession("s10")).toBe(false);
		expect(existsSync(join(bgRoot(), "s10"))).toBe(true);
		await m.cancel(t.id, "user");
		expect(await m.purgeSession("s10")).toBe(true);
		expect(existsSync(join(bgRoot(), "s10"))).toBe(false);
	});

	test("单会话运行中上限 3：第 4 个被拒 sessionConcurrencyLimit，其他会话仍可启动", async () => {
		const { m } = newManager();
		for (let i = 0; i < 3; i++) {
			await m.start({ sessionId: "s-ps", projectId: "p1", cwd: tmpDir, command: "sleep 31" });
		}
		const code = await errorCodeOf(
			m.start({ sessionId: "s-ps", projectId: "p1", cwd: tmpDir, command: "echo x" }),
		);
		expect(code).toBe("background.sessionConcurrencyLimit");
		// 其他会话不受这个会话的计数影响
		const other = await m.start({ sessionId: "s-ps-other", projectId: "p1", cwd: tmpDir, command: "sleep 31" });
		expect(other.status).toBe("running");
	});

	test("并发上限全局生效：跨会话计数，第 maxConcurrent+1 个被拒", async () => {
		const { m } = newManager({ maxConcurrent: 2 });
		await m.start({ sessionId: "s-cc-1", projectId: "p1", cwd: tmpDir, command: "sleep 30" });
		await m.start({ sessionId: "s-cc-2", projectId: "p1", cwd: tmpDir, command: "sleep 30" });
		const code = await errorCodeOf(
			m.start({ sessionId: "s-cc-3", projectId: "p1", cwd: tmpDir, command: "echo x" }),
		);
		expect(code).toBe("background.concurrencyLimit");
		// 三个会话目录下总共只有 2 个 json（第三个会话无任何记录）
		let jsonCount = 0;
		for (const sid of ["s-cc-1", "s-cc-2", "s-cc-3"]) {
			try {
				const files = await readdir(join(bgRoot(), sid));
				jsonCount += files.filter((f) => f.endsWith(".json")).length;
			} catch {
				// 目录不存在（如 s-cc-3）
			}
		}
		expect(jsonCount).toBe(2);
	});

	test("start throws spawnFailed and leaves no record when shell unavailable", async () => {
		const { m } = newManager({ resolveShell: () => null });
		expect(
			await errorCodeOf(
				m.start({ sessionId: "s11", projectId: "p1", cwd: tmpDir, command: "echo x" }),
			),
		).toBe("background.spawnFailed");
		expect(existsSync(join(bgRoot(), "s11"))).toBe(false);
	});

	test("spawn 失败（shell 不可执行）不留任何文件：json/log 均删、目录不存在", async () => {
		const { m } = newManager({ resolveShell: () => "/nonexistent/shell" });
		expect(
			await errorCodeOf(
				m.start({ sessionId: "s17", projectId: "p1", cwd: tmpDir, command: "echo x" }),
			),
		).toBe("background.spawnFailed");
		expect(existsSync(join(bgRoot(), "s17"))).toBe(false);
	});

	test("start 预检：cwd 不存在 → 抳 spawnFailed，无记录无目录（零产物）", async () => {
		const { m, events } = newManager({ resolveShell: () => "/bin/sh" });
		const badCwd = join(tmpdir(), "bg-tasks-no-such-cwd-" + Date.now());
		expect(existsSync(badCwd)).toBe(false);
		expect(
			await errorCodeOf(
				m.start({ sessionId: "s-cwd", projectId: "p1", cwd: badCwd, command: "echo x" }),
			),
		).toBe("background.spawnFailed");
		// 零产物：无目录、无广播
		expect(existsSync(join(bgRoot(), "s-cwd"))).toBe(false);
		expect(events.length).toBe(0);
	});

	test("tail is capped at 3KB for a single huge line", async () => {
		const { m } = newManager();
		const t = await m.start({
			sessionId: "s12",
			projectId: "p1",
			cwd: tmpDir,
			command: "head -c 5000000 /dev/zero | tr '\\0' 'x'",
		});
		const final = await waitForSettled(m, t.id, 15000);
		const bytes = (final.outputTail ?? []).reduce(
			(n, l) => n + Buffer.byteLength(l, "utf8"),
			0,
		);
		expect(bytes).toBeLessThanOrEqual(3072 + 64);
		const logStat = await stat(final.outputFilePath);
		expect(logStat.size).toBeGreaterThan(1000000);
	});

	test("settle 只发生一次：对已 settle 的任务再次触发 exit 回调不改状态", async () => {
		const { m } = newManager();
		const t = await m.start({ sessionId: "s13", projectId: "p1", cwd: tmpDir, command: "sleep 30" });
		await m.cancel(t.id, "agent");
		// 等 close（settle 的清理路径）真正触发
		await new Promise((res) => setTimeout(res, 1200));
		const r = await m.get(t.id);
		expect(r!.status).toBe("cancelled");
		expect(r!.cancelledBy).toBe("agent");
	});
});

describe("BackgroundTaskManager 写回与记录管理", () => {
	test("updateWriteBack 更新记录落盘并广播；未知 id 抛 taskNotFound", async () => {
		const { m, events } = newManager();
		const t = await m.start({ sessionId: "s14", projectId: "p1", cwd: tmpDir, command: "echo ok" });
		await waitForSettled(m, t.id);
		await m.updateWriteBack(t.id, { status: "sent", at: new Date().toISOString() });
		expect((await m.get(t.id))!.writeBack!.status).toBe("sent");
		const disk = JSON.parse(await readFile(taskJson("s14", t.id), "utf8"));
		expect(disk.writeBack!.status).toBe("sent");
		// running 起始 + settle + writeBack ≥ 3 次
		expect(events.filter((e) => e.type === "background-task:changed").length).toBeGreaterThanOrEqual(3);
		expect(
			await errorCodeOf(m.updateWriteBack("bg-nope", { status: "sent", at: "x" })),
		).toBe("background.taskNotFound");
	});

	test("removeTask：运行中 false 不删；终态 true 删 .json 与 .log；未知抛 taskNotFound", async () => {
		const { m } = newManager();
		const run = await m.start({ sessionId: "s15", projectId: "p1", cwd: tmpDir, command: "sleep 30" });
		expect(await m.removeTask(run.id)).toBe(false);
		expect(existsSync(taskJson("s15", run.id))).toBe(true);

		const done = await m.start({ sessionId: "s15", projectId: "p1", cwd: tmpDir, command: "echo hi" });
		const fin = await waitForSettled(m, done.id);
		expect(await m.removeTask(fin.id)).toBe(true);
		expect(existsSync(taskJson("s15", fin.id))).toBe(false);
		expect(existsSync(fin.outputFilePath)).toBe(false);

		expect(await errorCodeOf(m.removeTask("bg-nope"))).toBe("background.taskNotFound");
	});

	test("clearFinished 只删终态并返回数量，运行中保留", async () => {
		const { m } = newManager();
		const done = await m.start({ sessionId: "s16", projectId: "p1", cwd: tmpDir, command: "echo hi" });
		await waitForSettled(m, done.id);
		const run = await m.start({ sessionId: "s16", projectId: "p1", cwd: tmpDir, command: "sleep 30" });
		expect(await m.clearFinished("s16")).toBe(1);
		expect(existsSync(taskJson("s16", done.id))).toBe(false);
		expect(existsSync(done.outputFilePath)).toBe(false);
		expect(existsSync(taskJson("s16", run.id))).toBe(true);
	});

	// ---- 回写暂存（定制消息通道）：hold → 钩子/端点 take 原子消费 ----

	/** 盘上造一条终态记录（不在 running 内存里，updateWriteBack 走盘上路径） */
	async function presetFinished(sessionId: string, id: string) {
		const rec = presetRecord({ id, sessionId, finishedAt: new Date().toISOString() });
		await presetOnDisk(rec);
		return rec;
	}

	test("holdDelivery：入暂存（has true、heldTaskIds 有序）、writeBack 置 pending+等待轮次间隙并落盘广播", async () => {
		const { m, events } = newManager();
		const rec = await presetFinished("s20", "bg-hold-a");
		const eventsBefore = events.length;

		expect(m.hasHeldDeliveries("s20")).toBe(false);
		await m.holdDelivery(rec, "[后台任务结束] bg-hold-a\n全文");

		expect(m.hasHeldDeliveries("s20")).toBe(true);
		expect(m.heldTaskIds("s20")).toEqual(["bg-hold-a"]);
		// writeBack 状态迁移：pending（reason=等待轮次间隙）落盘 + 广播
		const disk = JSON.parse(await readFile(taskJson("s20", "bg-hold-a"), "utf8"));
		expect(disk.writeBack).toMatchObject({ status: "pending", reason: "等待轮次间隙" });
		expect(events.length).toBe(eventsBefore + 1);
		expect(events[events.length - 1]).toMatchObject({
			type: "background-task:changed",
			sessionId: "s20",
		});
	});

	test("takeDeliveries：FIFO 返回全部文本、清空暂存、每个任务 writeBack 置 sent 并广播", async () => {
		const { m, events } = newManager();
		const a = await presetFinished("s21", "bg-take-a");
		const b = await presetFinished("s21", "bg-take-b");
		const eventsBefore = events.length;
		await m.holdDelivery(a, "文本A");
		await m.holdDelivery(b, "文本B");
		const beforeTake = events.length;

		const texts = await m.takeDeliveries("s21");
		expect(texts).toEqual(["文本A", "文本B"]); // FIFO：先 hold 先出
		expect(m.hasHeldDeliveries("s21")).toBe(false); // 原子取出即清空
		expect(m.heldTaskIds("s21")).toEqual([]);
		// writeBack 变 sent（落盘 + 广播，两条）
		for (const id of ["bg-take-a", "bg-take-b"]) {
			const disk = JSON.parse(await readFile(taskJson("s21", id), "utf8"));
			expect(disk.writeBack).toMatchObject({ status: "sent" });
		}
		expect(events.length).toBe(beforeTake + 2);

		// 再 take → 空数组
		expect(await m.takeDeliveries("s21")).toEqual([]);
	});

	test("takeDeliveries 按会话隔离：只取本会话暂存", async () => {
		const { m } = newManager();
		const a = await presetFinished("s22", "bg-iso-a");
		const b = await presetFinished("s23", "bg-iso-b");
		await m.holdDelivery(a, "s22 的文本");
		await m.holdDelivery(b, "s23 的文本");
		expect(await m.takeDeliveries("s22")).toEqual(["s22 的文本"]);
		expect(m.hasHeldDeliveries("s22")).toBe(false);
		expect(m.hasHeldDeliveries("s23")).toBe(true);
	});
});

describe("tailOf", () => {
	test("超 20 行取尾部；单行超 3KB 截尾；空串返回空数组", () => {
		const many = Array.from({ length: 30 }, (_, i) => `line-${i}`).join("\n");
		expect(tailOf(many)).toEqual(
			Array.from({ length: 20 }, (_, i) => `line-${i + 10}`),
		);
		const tail = tailOf("y".repeat(10000));
		expect(tail.length).toBe(1);
		expect(Buffer.byteLength(tail[0], "utf8")).toBeLessThanOrEqual(3072);
		expect(tailOf("")).toEqual([]);
	});
});

test("shellSpawnPlan：env 传输时命令进环境变量、args 只剩引导脚本；argv 传输保持 bash -c <命令>", () => {
	const envPlan = shellSpawnPlan("C:\\Program Files\\Git\\bin\\bash.exe", "echo hi", "win32");
	expect(envPlan.args).toEqual(["-c", WINDOWS_BASH_COMMAND_RUNNER]);
	expect(envPlan.commandEnv).toEqual({ PI_BASH_COMMAND: "echo hi" });
	const argvPlan = shellSpawnPlan("bash", "echo hi", "linux");
	expect(argvPlan.args).toEqual(["-c", "echo hi"]);
	expect(argvPlan.commandEnv).toBeUndefined();
});
test("shellSpawnPlan：以 - 开头、含 cmd.exe 特殊字符的命令在 env 传输下逐字到达", () => {
	const cmd = "-x echo %PATH% !v! ^& \"q\"";
	expect(shellSpawnPlan("C:\\Git\\bin\\bash.exe", cmd, "win32").commandEnv?.PI_BASH_COMMAND).toBe(cmd);
});
