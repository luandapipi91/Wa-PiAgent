// packages/kernel/src/background-tasks.ts
// 后台任务管理器：注册表、spawn、settle、cancel、记录落盘与并发闸。
//
// 布局：
//   <WA_PI_DIR>/background-tasks/<sessionId>/<taskId>.json ← 任务记录（atomicWrite）
//   <WA_PI_DIR>/background-tasks/<sessionId>/<taskId>.log  ← 进程 stdout+stderr（文件 fd 直写）
//
// 生命周期：start（并发闸 → shell → id → 目录 → running 记录 → spawn）
//   → close → settle（终态落盘 + 广播 + onSettled）。
// cancel：先杀进程树、立即置终态并落盘广播；随后 close 触发的 settle 只做
//   资源清理不改状态（保证只 settle 一次）。
// 输出尾部：stdio 用 fd 直写时父进程侧 child.stdout 为 null（收不到数据流），
//   settle 时从 .log 尾部读窗口再裁剪——64KB 窗口远大于 tail 预算（3KB），
//   tailOf 只保留"从末尾往前直到预算耗尽"的行，结果与全量计算等价，
//   且整份输出从不常驻内存。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, closeSync, openSync, statSync } from "node:fs";
import { open, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
	WA_PI_DIR,
	BACKGROUND_MAX_CONCURRENT,
	BACKGROUND_MAX_PER_SESSION,
	OUTPUT_TAIL_MAX_LINES,
	OUTPUT_TAIL_MAX_BYTES,
	BACKGROUND_ERROR_CODES,
	type WSServerEvent,
	type BackgroundTaskRecord,
	type BackgroundTaskCancelBy,
} from "@wa-pi/shared";
import { KernelError } from "./kernel-error";
import {
	detectBash,
	resolveCommandTransport,
	WINDOWS_BASH_COMMAND_RUNNER,
	WINDOWS_BASH_COMMAND_ENV_VAR,
} from "./shell-detect";
import { atomicWrite } from "./scheduler-assets";

/** 会话记录目录：<WA_PI_DIR>/background-tasks/<sessionId> */
function tasksRoot(): string {
	return join(process.env.WA_PI_DIR || WA_PI_DIR, "background-tasks");
}

/** 返回给界面的记录附上派生字段 outputFileExists（不落盘；运行中的日志在启动时已创建） */
function withOutputExists(rec: BackgroundTaskRecord): BackgroundTaskRecord {
	return {
		...rec,
		outputFileExists: !!rec.outputFilePath && existsSync(rec.outputFilePath),
	};
}

function taskJsonPath(rec: Pick<BackgroundTaskRecord, "sessionId" | "id">): string {
	return join(tasksRoot(), rec.sessionId, `${rec.id}.json`);
}

function newTaskId(): string {
	return `bg-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
}

function changedEvent(rec: BackgroundTaskRecord): WSServerEvent {
	return { type: "background-task:changed", sessionId: rec.sessionId, task: rec };
}

/** 后台任务的 shell 启动计划：env 传输把命令放进环境变量、args 只留引导脚本（见 shell-detect.ts） */
export function shellSpawnPlan(
	shell: string,
	command: string,
	platform: string = process.platform,
): { args: string[]; commandEnv?: Record<string, string> } {
	if (resolveCommandTransport(shell, platform) === "env")
		return { args: ["-c", WINDOWS_BASH_COMMAND_RUNNER], commandEnv: { [WINDOWS_BASH_COMMAND_ENV_VAR]: command } };
	return { args: ["-c", command] };
}

/** 裁出一行末尾 ≤maxBytes 的 UTF-8 片段（截点落在多字节字符内时产生替换符，字节数不超预算） */
function utf8TailBytes(line: string, maxBytes: number): string {
	const buf = Buffer.from(line, "utf8");
	if (buf.length <= maxBytes) return line;
	let take = maxBytes;
	let out = buf.subarray(buf.length - take).toString("utf8");
	while (Buffer.byteLength(out, "utf8") > maxBytes && take > 0) {
		take -= 1;
		out = buf.subarray(buf.length - take).toString("utf8");
	}
	return out;
}

/**
 * 输出末尾行：最多保留最后 OUTPUT_TAIL_MAX_LINES 行，
 * 总字节超过 OUTPUT_TAIL_MAX_BYTES 时从最旧行开始丢弃；
 * 单行就超预算时截取该行末尾 ≤OUTPUT_TAIL_MAX_BYTES 字节。
 */
export function tailOf(text: string): string[] {
	const lines = text.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	const kept =
		lines.length > OUTPUT_TAIL_MAX_LINES
			? lines.slice(-OUTPUT_TAIL_MAX_LINES)
			: lines;
	const total = kept.reduce((n, l) => n + Buffer.byteLength(l, "utf8"), 0);
	if (total <= OUTPUT_TAIL_MAX_BYTES) return kept;
	const result: string[] = [];
	let budget = OUTPUT_TAIL_MAX_BYTES;
	for (let i = kept.length - 1; i >= 0; i--) {
		const size = Buffer.byteLength(kept[i], "utf8");
		if (size > budget) break;
		budget -= size;
		result.unshift(kept[i]);
	}
	// 所有行都放不下（单行超预算）：保留末尾 ≤预算 的片段
	if (result.length === 0)
		return [utf8TailBytes(kept[kept.length - 1] ?? "", OUTPUT_TAIL_MAX_BYTES)];
	return result;
}

// 杀进程树：win32 用 taskkill /T /F；POSIX 杀进程组/单杀。实现在 process-tree.ts（供
// rpc-client / mcp-probe / mcp-admin 等共用），此处 re-export 保持既有导出面。
import { killProcessTree } from "./process-tree";
export { killProcessTree };

/** settle 时从 .log 尾部读的窗口大小（≥ tail 预算的 20 倍，保证裁剪结果与全量一致） */
const TAIL_WINDOW_BYTES = 65536;

async function readTailWindow(path: string): Promise<string> {
	let fh;
	try {
		fh = await open(path, "r");
	} catch {
		return ""; // log 不存在（进程未产生输出即失败等）
	}
	try {
		const size = (await fh.stat()).size;
		const start = Math.max(0, size - TAIL_WINDOW_BYTES);
		const len = size - start;
		const buf = Buffer.alloc(len);
		const { bytesRead } = await fh.read(buf, 0, len, start);
		return buf.subarray(0, bytesRead).toString("utf8");
	} finally {
		await fh.close();
	}
}

interface RunningEntry {
	record: BackgroundTaskRecord;
	child: ChildProcess;
	fd: number;
	/** 启动后回写 pid 的首次落盘 Promise：settle 等它完成后再写终态，避免互相覆盖 */
	ready: Promise<void>;
	timer?: ReturnType<typeof setTimeout>;
	/** 超时触发标记：settle 时据此置 timeout 状态（timeout 不能直接改 status，否则 settle 会误判为已终态） */
	timedOut?: boolean;
}

export interface BackgroundTaskManagerDeps {
	broadcast: (event: WSServerEvent) => void;
	/** 全局并发运行上限，缺省 BACKGROUND_MAX_CONCURRENT */
	maxConcurrent?: number;
	/** 缺省 detectBash；测试可注入 */
	resolveShell?: () => string | null;
	/** 缺省 Date.now */
	now?: () => number;
}

export class BackgroundTaskManager {
	private readonly broadcast: (event: WSServerEvent) => void;
	private readonly maxConcurrent: number;
	private readonly resolveShell: () => string | null;
	private readonly now: () => number;
	/** taskId → 运行中条目（含刚 cancel 未 close 的终态条目，等 close 清理 fd） */
	private readonly running = new Map<string, RunningEntry>();
	/** 回写暂存（定制消息通道）：sessionId → FIFO 待注入文本队列（take 原子消费） */
	private readonly held = new Map<string, Array<{ taskId: string; text: string }>>();
	private onSettled?: (task: BackgroundTaskRecord) => Promise<void>;

	constructor(deps: BackgroundTaskManagerDeps) {
		this.broadcast = deps.broadcast;
		this.maxConcurrent = deps.maxConcurrent ?? BACKGROUND_MAX_CONCURRENT;
		this.resolveShell = deps.resolveShell ?? detectBash;
		this.now = deps.now ?? Date.now;
	}

	setOnSettled(fn: (task: BackgroundTaskRecord) => Promise<void>): void {
		this.onSettled = fn;
	}

	async start(input: {
		sessionId: string;
		projectId: string;
		cwd: string;
		command: string;
		timeoutSec?: number;
		toolCallId?: string;
	}): Promise<BackgroundTaskRecord> {
		// 并发闸：全局计数（BACKGROUND_MAX_CONCURRENT 是全局并发上限，不限单会话）
		let active = 0;
		for (const e of this.running.values()) if (e.record.status === "running") active++;
		if (active >= this.maxConcurrent)
			throw new KernelError(BACKGROUND_ERROR_CODES.concurrencyLimit);
		// 单会话上限：同一会话同时最多 BACKGROUND_MAX_PER_SESSION 个运行中（防 agent 循环派发挤占单会话）
		let sessionActive = 0;
		for (const e of this.running.values())
			if (e.record.status === "running" && e.record.sessionId === input.sessionId) sessionActive++;
		if (sessionActive >= BACKGROUND_MAX_PER_SESSION)
			throw new KernelError(BACKGROUND_ERROR_CODES.sessionConcurrencyLimit, {
				sessionId: input.sessionId,
			});

		const shell = this.resolveShell();
		if (!shell)
			throw new KernelError(BACKGROUND_ERROR_CODES.spawnFailed, undefined, "未找到 bash");

		// cwd 存在性预检：无效 cwd 时 spawn 不同步抛（Node/平台差异下走 error 事件），
		// 会在写完 running 记录后触发失败回写链路；提前拦截保证「零子进程、零产物」。
		if (!existsSync(input.cwd))
			throw new KernelError(
				BACKGROUND_ERROR_CODES.spawnFailed,
				undefined,
				"工作目录不存在",
			);

		const id = newTaskId();
		const dir = join(tasksRoot(), input.sessionId);
		await mkdir(dir, { recursive: true });
		const logPath = join(dir, `${id}.log`);
		const record: BackgroundTaskRecord = {
			id,
			sessionId: input.sessionId,
			projectId: input.projectId,
			kind: "shell",
			command: input.command,
			cwd: input.cwd,
			timeoutSec: input.timeoutSec,
			status: "running",
			startedAt: new Date(this.now()).toISOString(),
			outputFilePath: logPath,
			toolCallId: input.toolCallId,
		};
		// 先落 running 记录再 spawn：spawn 失败时才有记录可清（不留悬空 running）
		await atomicWrite(taskJsonPath(record), JSON.stringify(record));

		// env 守卫：子进程不继承 kernel 的桥接身份
		const env = { ...process.env };
		delete env.WA_PI_BRIDGE_TOKEN;
		delete env.WA_PI_SESSION_ID;
		delete env.WA_PI_BRIDGE_URL;

		let fd = -1;
		let child: ChildProcess;
		try {
			// 用 "w" 不用 "a"：Bun 在 Windows 上以追加模式拿到的句柄，Git Bash（MSYS2）
			// 写入时 write() 报 EBADF——bash 内建（echo）与 coreutils（tail/grep）全部退出码 1、
			// 日志 0 字节，只有原生 exe（bun/cmd）写得出（实测 bun 1.4.5）。日志按任务 id 新建，
			// 截断语义无副作用。
			fd = openSync(logPath, "w");
			// Windows bash.exe 走 env 传输（镜像 pi 1.8.0 #12340）：命令放环境变量，避免 Cygwin 运行时截断 >8KB 引用参数
			const plan = shellSpawnPlan(shell, input.command);
			child = spawn(shell, plan.args, {
				cwd: input.cwd,
				detached: process.platform !== "win32",
				windowsHide: true,
				env: plan.commandEnv ? { ...env, ...plan.commandEnv } : env,
				stdio: ["ignore", fd, fd],
			});
			if (!child.pid) {
				// Bun/Node：可执行文件不可用时 pid 为 undefined，随后补发 error 事件，吞掉避免 unhandled
				child.on("error", () => {});
				throw new Error(`shell 不可执行：${shell}`);
			}
		} catch (e) {
			if (fd >= 0) {
				try {
					closeSync(fd);
				} catch {
					/* 已关闭 */
				}
			}
			// 删掉刚写的 running 记录与空 .log（openSync 已建文件），目录空则一并删
			await rm(taskJsonPath(record), { force: true }).catch(() => {});
			await rm(logPath, { force: true }).catch(() => {});
			await this.removeDirIfEmpty(dir);
			throw new KernelError(
				BACKGROUND_ERROR_CODES.spawnFailed,
				undefined,
				`spawn 失败：${(e as Error)?.message ?? e}`,
			);
		}

		record.pid = child.pid;
		// 先登记并同步挂好 close/error 监听，再 await 回写 pid：快命令（echo hi / exit 1）
		// 可能在回写 await 期间就已退出，等回写完成才挂监听会丢掉 close 事件 → 任务永远
		// 停在 running（mac 全量测试批上表现为后台任务用例 15s 超时）。
		// 回写失败时进程仍在跟踪中（后续 settle 正常），只告警不抛。
		let resolveReady!: () => void;
		const ready = new Promise<void>((resolve) => {
			resolveReady = resolve;
		});
		const entry: RunningEntry = { record, child, fd, ready };
		this.running.set(id, entry);

		child.on("error", (err) => {
			if (!record.pid) {
				// 进程确未启动（如 pid 回写前即失败）：不留悬空 running 记录
				console.warn(`[background-tasks] 进程未启动，清理记录 ${id}:`, err);
				this.cleanupEntry(entry);
				void rm(taskJsonPath(record), { force: true }).catch(() => {});
				void this.removeDirIfEmpty(dir);
				return;
			}
			// 进程已在跟踪中：不删记录，走正常 settle → failed（落盘 + 广播 + onSettled）
			console.warn(`[background-tasks] 进程异常 ${id}:`, err);
			void this.settle(id, null, null, `进程启动异常：${(err as Error)?.message ?? err}`);
		});
		// 用 close 而非 exit：close 在 stdio 结束后触发，settle 读 .log 尾部时字节已全部落盘
		child.on("close", (code, signal) => void this.settle(id, code, signal));

		try {
			await atomicWrite(taskJsonPath(record), JSON.stringify(record)); // 回写 pid
		} catch (err) {
			console.warn(`[background-tasks] 回写 pid 失败（任务仍被跟踪）${id}:`, err);
		} finally {
			resolveReady();
		}

		if (input.timeoutSec && input.timeoutSec > 0) {
			const timer = setTimeout(() => {
				entry.timedOut = true;
				if (child.pid) killProcessTree(child.pid);
			}, input.timeoutSec * 1000);
			timer.unref?.();
			entry.timer = timer;
		}

		this.broadcast(changedEvent(record));
		return record;
	}

	async get(taskId: string): Promise<BackgroundTaskRecord | undefined> {
		const entry = this.running.get(taskId);
		if (entry) return withOutputExists({ ...entry.record });
		const disk = await this.readDiskRecord(taskId);
		return disk ? withOutputExists(disk.record) : undefined;
	}

	/** 该会话全部记录：盘上 + 内存运行中覆盖（同 id），startedAt 新→旧 */
	async list(sessionId: string): Promise<BackgroundTaskRecord[]> {
		const dir = join(tasksRoot(), sessionId);
		let files: string[];
		try {
			files = await readdir(dir);
		} catch {
			files = [];
		}
		const records = new Map<string, BackgroundTaskRecord>();
		for (const f of files) {
			if (!f.endsWith(".json")) continue;
			try {
				const rec = JSON.parse(await readFile(join(dir, f), "utf8")) as BackgroundTaskRecord;
				if (rec?.id) records.set(rec.id, rec);
			} catch {
				// 损坏文件跳过
			}
		}
		for (const e of this.running.values()) {
			if (e.record.sessionId === sessionId) records.set(e.record.id, { ...e.record });
		}
		// 派生 outputFileExists：日志可能被定期清理或外部删除，界面按实际是否存在决定「查看输出」
		return [...records.values()]
			.map(withOutputExists)
			.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
	}

	async cancel(taskId: string, by: BackgroundTaskCancelBy): Promise<BackgroundTaskRecord> {
		const entry = this.running.get(taskId);
		if (!entry) {
			// 内存没有：查盘上区分未知 vs 已终态（重启后）
			const disk = await this.readDiskRecord(taskId);
			if (!disk) throw new KernelError(BACKGROUND_ERROR_CODES.taskNotFound);
			throw new KernelError(BACKGROUND_ERROR_CODES.notRunning);
		}
		if (entry.record.status !== "running")
			throw new KernelError(BACKGROUND_ERROR_CODES.notRunning);
		return this.terminateEntry(entry, { status: "cancelled", by });
	}

	async cancelSession(sessionId: string, by: BackgroundTaskCancelBy): Promise<number> {
		return this.cancelMatching((e) => e.record.sessionId === sessionId, { status: "cancelled", by });
	}

	async cancelProject(projectId: string, by: BackgroundTaskCancelBy): Promise<number> {
		return this.cancelMatching((e) => e.record.projectId === projectId, { status: "cancelled", by });
	}

	/** 全部运行中 → interrupted, error "kernel_exit"（kernel 退出/重启时调用） */
	async cancelAll(): Promise<number> {
		return this.cancelMatching(() => true, { status: "interrupted" });
	}

	/** 有运行中任务 → false 且不删；否则删整个会话目录，返回 true */
	async purgeSession(sessionId: string): Promise<boolean> {
		for (const e of this.running.values()) {
			if (e.record.sessionId === sessionId && e.record.status === "running") return false;
		}
		await rm(join(tasksRoot(), sessionId), { recursive: true, force: true }).catch(() => {});
		return true;
	}

	/**
	 * 启动对账（内存此时为空，只处理盘上记录）：
	 * running → interrupted(error kernel_exit)；writeBack pending → failed(reason kernel_exit)；
	 * 传 knownSessionIds 时额外删除不在列表里的会话目录。
	 */
	async reconcile(opts?: { knownSessionIds?: string[] }): Promise<void> {
		if (opts?.knownSessionIds) {
			const known = new Set(opts.knownSessionIds);
			const dirs = await this.sessionDirs();
			for (const d of dirs) {
				if (!known.has(d.name))
					await rm(join(tasksRoot(), d.name), { recursive: true, force: true }).catch(() => {});
			}
		}
		for (const d of await this.sessionDirs()) {
			const dir = join(tasksRoot(), d.name);
			for (const f of await readdir(dir)) {
				if (!f.endsWith(".json")) continue;
				const path = join(dir, f);
				let rec: BackgroundTaskRecord;
				try {
					rec = JSON.parse(await readFile(path, "utf8")) as BackgroundTaskRecord;
				} catch {
					continue;
				}
				if (!rec?.id) continue;
				let changed = false;
				if (rec.status === "running") {
					rec.status = "interrupted";
					rec.error = "kernel_exit";
					rec.finishedAt = new Date(this.now()).toISOString();
					changed = true;
				}
				if (rec.writeBack?.status === "pending") {
					rec.writeBack = { status: "failed", at: new Date(this.now()).toISOString(), reason: "kernel_exit" };
					changed = true;
				}
				if (!changed) continue;
				await atomicWrite(path, JSON.stringify(rec)).catch(() => {});
				this.broadcast(changedEvent(rec));
			}
		}
	}

	/** 更新记录的 writeBack 字段：落盘 + 广播（内存运行中同步更新内存记录） */
	async updateWriteBack(
		taskId: string,
		writeBack: NonNullable<BackgroundTaskRecord["writeBack"]>,
	): Promise<void> {
		const entry = this.running.get(taskId);
		if (entry) {
			entry.record.writeBack = writeBack;
			await atomicWrite(taskJsonPath(entry.record), JSON.stringify(entry.record)).catch(
				(e) =>
					console.warn(`[background-tasks] 回写状态落盘失败（内存已更新）${taskId}:`, e),
			);
			this.broadcast(changedEvent(entry.record));
			return;
		}
		const disk = await this.readDiskRecord(taskId);
		if (!disk) throw new KernelError(BACKGROUND_ERROR_CODES.taskNotFound);
		disk.record.writeBack = writeBack;
		await atomicWrite(disk.path, JSON.stringify(disk.record));
		this.broadcast(changedEvent(disk.record));
	}

	// ---- 回写暂存（定制消息通道）----
	// 会话运行中时结果不直接 steer（避免挤占引导槽/排队列表），先暂存在内存；
	// 桥接扩展在轮次间隙经 /bridge/background-results 端点调 takeDeliveries 原子消费。

	/** 暂存一条回写文本（会话运行中，等轮次间隙注入）；同时把任务 writeBack 置 pending+等待轮次间隙（落盘+广播） */
	async holdDelivery(task: BackgroundTaskRecord, text: string): Promise<void> {
		let list = this.held.get(task.sessionId);
		if (!list) {
			list = [];
			this.held.set(task.sessionId, list);
		}
		list.push({ taskId: task.id, text });
		await this.updateWriteBack(task.id, {
			status: "pending",
			at: new Date(this.now()).toISOString(),
			reason: "等待轮次间隙",
		});
	}

	/** 该会话是否有待注入的暂存回写 */
	hasHeldDeliveries(sessionId: string): boolean {
		return (this.held.get(sessionId)?.length ?? 0) > 0;
	}

	/**
	 * 原子取出全部暂存文本（FIFO）并清空；每个对应任务 writeBack 置 sent（落盘+广播）。
	 * 单个任务置 sent 失败只告警：文本已交给钩子消费，不回滚、不重试。
	 */
	async takeDeliveries(sessionId: string): Promise<string[]> {
		const list = this.held.get(sessionId);
		if (!list || list.length === 0) return [];
		this.held.delete(sessionId);
		for (const { taskId } of list) {
			await this.updateWriteBack(taskId, {
				status: "sent",
				at: new Date(this.now()).toISOString(),
			}).catch((e) =>
				console.warn(`[background-tasks] 暂存消费置 sent 失败 ${taskId}:`, e),
			);
		}
		return list.map((e) => e.text);
	}

	/** 暂存中的任务 id（FIFO 顺序；测试与回退路径用） */
	heldTaskIds(sessionId: string): string[] {
		return (this.held.get(sessionId) ?? []).map((e) => e.taskId);
	}

	/** 删除单条记录与 .log；任务运行中 → false 且不删；未知 → taskNotFound */
	async removeTask(taskId: string): Promise<boolean> {
		if (this.running.has(taskId)) return false; // 尚未收尾（含刚 cancel 未 close）不删
		const disk = await this.readDiskRecord(taskId);
		if (!disk) throw new KernelError(BACKGROUND_ERROR_CODES.taskNotFound);
		if (disk.record.status === "running") return false;
		await rm(disk.path, { force: true }).catch(() => {});
		await rm(join(tasksRoot(), disk.sessionId, `${taskId}.log`), { force: true }).catch(() => {});
		await this.removeDirIfEmpty(join(tasksRoot(), disk.sessionId));
		return true;
	}

	/** 删除该会话全部终态记录与 .log，返回删除数（运行中的跳过） */
	async clearFinished(sessionId: string): Promise<number> {
		const dir = join(tasksRoot(), sessionId);
		let files: string[];
		try {
			files = await readdir(dir);
		} catch {
			return 0;
		}
		let removed = 0;
		for (const f of files) {
			if (!f.endsWith(".json")) continue;
			let rec: BackgroundTaskRecord;
			try {
				rec = JSON.parse(await readFile(join(dir, f), "utf8")) as BackgroundTaskRecord;
			} catch {
				continue;
			}
			if (!rec?.id || rec.status === "running") continue;
			await rm(join(dir, f), { force: true }).catch(() => {});
			await rm(join(dir, `${rec.id}.log`), { force: true }).catch(() => {});
			removed++;
		}
		return removed;
	}

	/**
	 * 定期清理（kernel 启动后每小时一次）：删除 retentionMs 之前结束的终态任务的 .log，
	 * 记录（JSON）保留并标 outputPrunedAt（界面据此隐藏「查看输出」）；运行中的不动；
	 * 记录已被删、只剩旧 .log 的孤儿文件按 mtime 一并清理；清空的会话目录删掉。
	 */
	async pruneLogs(
		retentionMs: number,
		now = Date.now(),
	): Promise<{ scanned: number; prunedLogs: number; removedDirs: number }> {
		const result = { scanned: 0, prunedLogs: 0, removedDirs: 0 };
		const cutoff = now - retentionMs;
		let sessionDirs: string[];
		try {
			sessionDirs = await readdir(tasksRoot());
		} catch {
			return result;
		}
		for (const sid of sessionDirs) {
			const dir = join(tasksRoot(), sid);
			let files: string[];
			try {
				files = await readdir(dir);
			} catch {
				continue;
			}
			let changed = false;
			const recordIds = new Set<string>();
			for (const f of files) {
				if (!f.endsWith(".json")) continue;
				const path = join(dir, f);
				let rec: BackgroundTaskRecord;
				try {
					rec = JSON.parse(await readFile(path, "utf8")) as BackgroundTaskRecord;
				} catch {
					continue;
				}
				if (!rec?.id) continue;
				result.scanned++;
				recordIds.add(rec.id);
				if (rec.status === "running" || rec.outputPrunedAt) continue;
				const finishedAt = rec.finishedAt ? Date.parse(rec.finishedAt) : NaN;
				if (!Number.isFinite(finishedAt) || finishedAt >= cutoff) continue;
				await rm(join(dir, `${rec.id}.log`), { force: true }).catch(() => {});
				rec.outputPrunedAt = new Date(now).toISOString();
				await atomicWrite(path, JSON.stringify(rec)).catch(() => {});
				result.prunedLogs++;
				changed = true;
				this.broadcast(changedEvent(rec));
			}
			// 孤儿日志：没有对应记录、且 mtime 早于 cutoff
			for (const f of files) {
				if (!f.endsWith(".log")) continue;
				const id = f.slice(0, -".log".length);
				if (recordIds.has(id)) continue;
				const logPath = join(dir, f);
				let mtimeMs: number;
				try {
					mtimeMs = (await stat(logPath)).mtimeMs;
				} catch {
					continue;
				}
				if (mtimeMs >= cutoff) continue;
				await rm(logPath, { force: true }).catch(() => {});
				result.prunedLogs++;
				changed = true;
			}
			if (changed) {
				try {
					if ((await readdir(dir)).length === 0) {
						await rm(dir, { recursive: true, force: true }).catch(() => {});
						result.removedDirs++;
					}
				} catch {
					/* 目录已不存在 */
				}
			}
		}
		return result;
	}

	// ============ 内部 ============

	/** 终止单个运行中条目：杀进程树 → 置终态 → 落盘广播（close 后续 settle 只清理） */
	private async terminateEntry(
		entry: RunningEntry,
		opts: { status: "cancelled" | "interrupted"; by?: BackgroundTaskCancelBy },
	): Promise<BackgroundTaskRecord> {
		const rec = entry.record;
		if (rec.pid) killProcessTree(rec.pid);
		rec.status = opts.status;
		if (opts.by) rec.cancelledBy = opts.by;
		if (opts.status === "interrupted") rec.error = "kernel_exit";
		rec.finishedAt = new Date(this.now()).toISOString();
		if (entry.timer) {
			clearTimeout(entry.timer);
			entry.timer = undefined;
		}
		// 等启动期 pid 回写完成后才写终态，避免首次写盘晚一步把终态覆盖回 running
		await entry.ready;
		await atomicWrite(taskJsonPath(rec), JSON.stringify(rec)).catch(() => {});
		this.broadcast(changedEvent(rec));
		return rec;
	}

	private async cancelMatching(
		match: (entry: RunningEntry) => boolean,
		opts: { status: "cancelled" | "interrupted"; by?: BackgroundTaskCancelBy },
	): Promise<number> {
		let n = 0;
		for (const entry of [...this.running.values()]) {
			if (entry.record.status !== "running" || !match(entry)) continue;
			await this.terminateEntry(entry, opts);
			n++;
		}
		return n;
	}

	/**
	 * 进程退出后的唯一收口。
	 * 记录已非 running（cancel/cancelAll 抢先置终态）→ 只做资源清理，不改状态；
	 * 否则完整 settle：关 fd、算 outputBytes/outputTail、写终态记录、广播、onSettled。
	 */
	private async settle(
		taskId: string,
		code: number | null,
		signal: string | null,
		errorDetail?: string, // child error 事件兜底（进程未正常退出，无 code/signal）
	): Promise<void> {
		const entry = this.running.get(taskId);
		if (!entry) return;
		// 快命令可能在 pid 回写 await 期间就 close：先等首次落盘完成再改终态，
		// 否则首次写盘可能晚一步把终态覆盖回 running（快慢磁盘竞态）。
		await entry.ready;
		const rec = entry.record;
		this.cleanupEntry(entry); // clearTimeout + 关 fd + 从内存移除
		if (rec.status !== "running") return; // 只 settle 一次

		let outputBytes: number | undefined;
		try {
			outputBytes = statSync(rec.outputFilePath).size;
		} catch {
			// log 不存在
		}
		rec.outputBytes = outputBytes;
		rec.outputTail = tailOf(await readTailWindow(rec.outputFilePath));
		rec.finishedAt = new Date(this.now()).toISOString();

		if (entry.timedOut) {
			rec.status = "timeout";
			rec.timedOut = true;
		} else if (code === 0) {
			rec.status = "success";
			rec.exitCode = 0;
		} else if (typeof code === "number") {
			rec.status = "failed";
			rec.exitCode = code;
		} else {
			// 外部信号终止，或 child error 事件兑底
			rec.status = "failed";
			rec.error = errorDetail ?? `进程被信号终止：${signal ?? "unknown"}`;
		}

		await atomicWrite(taskJsonPath(rec), JSON.stringify(rec)).catch(() => {});
		this.broadcast(changedEvent(rec));
		try {
			await this.onSettled?.(rec);
		} catch (err) {
			console.warn("[background-tasks] onSettled 回调失败（不影响终态）:", err);
		}
	}

	/** 释放条目持有的资源（fd / 定时器 / 内存注册） */
	private cleanupEntry(entry: RunningEntry): void {
		if (entry.timer) {
			clearTimeout(entry.timer);
			entry.timer = undefined;
		}
		try {
			closeSync(entry.fd);
		} catch {
			/* 已关闭 */
		}
		this.running.delete(entry.record.id);
	}

	/** 扫描盘上所有会话目录（找不到根时返回空） */
	private async sessionDirs(): Promise<Dirent[]> {
		try {
			const entries = await readdir(tasksRoot(), { withFileTypes: true });
			return entries.filter((e) => e.isDirectory());
		} catch {
			return [];
		}
	}

	/** 扫盘找 taskId（taskId 不含 sessionId，只能遍历会话目录） */
	private async readDiskRecord(
		taskId: string,
	): Promise<{ record: BackgroundTaskRecord; path: string; sessionId: string } | undefined> {
		for (const d of await this.sessionDirs()) {
			const path = join(tasksRoot(), d.name, `${taskId}.json`);
			try {
				const rec = JSON.parse(await readFile(path, "utf8")) as BackgroundTaskRecord;
				if (rec && rec.id === taskId) return { record: rec, path, sessionId: d.name };
			} catch {
				// 读不了就跳过
			}
		}
		return undefined;
	}

	/** 目录为空时删除（spawn 失败/removeTask 清理用） */
	private async removeDirIfEmpty(dir: string): Promise<void> {
		try {
			const rest = await readdir(dir);
			if (rest.length === 0) await rm(dir, { recursive: true });
		} catch {
			// 目录不存在等，忽略
		}
	}
}
