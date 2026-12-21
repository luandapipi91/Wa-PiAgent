/**
 * 定时任务热加载：fs.watch 全局 tasks 目录（~/.pi/agent/scheduled-tasks/tasks），
 * 外部改动（CLI/agent 直接改文件）防抖 300ms 后重新扫描并回调 applyTasks，
 * 同时把与上次扫描相比消失的任务 id（removedIds）一并传出。
 *
 * 全局化后只 watch 一个目录（不再每项目一个），任务归属由 frontmatter 的 projectId 决定。
 *
 * 防自写循环：kernel 自身经 store 写入的文件记录了内容哈希，事件触发时比对，
 * 哈希一致说明是自己写的（REST 已同步调度），跳过重载。
 */
import { watch, type FSWatcher } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ScheduledTask, TaskFileError } from "@wa-pi/shared";
import {
	tasksDirOf,
	taskContentHash,
	type FolderTaskStore,
} from "./scheduler-task-store";

const DEBOUNCE_MS = 300;
/** 轮询兜底间隔：fs.watch 丢事件时由此自愈 */
const POLL_MS = 5000;

export class TaskFolderWatcher {
	private deps: {
		store: FolderTaskStore;
		applyTasks: (
			tasks: ScheduledTask[],
			errors: TaskFileError[],
			removedIds: string[],
		) => void;
	};
	private watcher: FSWatcher | null = null;
	/** 上次扫描到的任务 id 集合（用于识别外部删除；null 表示尚未完成首次扫描） */
	private lastTaskIds: Set<string> | null = null;
	/** reload 互斥：防抖 timer 与 5s 轮询重叠时避免旧快照回滚 lastTaskIds */
	private reloading = false;
	private timer: ReturnType<typeof setTimeout> | null = null;
	/** 轮询兜底：fs.watch 在部分平台/高负载下会彻底丢事件（实测 bun 1.4.2 偶发 30s 零事件），
	 *  定时重扫自愈；内容未变时 reload 被 allWritesAreSelf 短路，无副作用 */
	private poll: ReturnType<typeof setInterval> | null = null;
	private stopped = false;

	constructor(deps: TaskFolderWatcher["deps"]) {
		this.deps = deps;
	}

	/** 启动：对全局 tasks 目录建 watch（目录不存在由调用方/ensure 确保） */
	async start(): Promise<void> {
		if (this.stopped) return;
		const dir = tasksDirOf();
		try {
			this.watcher = watch(dir, () => this.scheduleReload());
			// FSWatcher 是 EventEmitter：目录被外部删除等会异步 emit 'error'，
			// 无 listener 会进程级崩溃。捕获后关闭，避免持续崩溃。
			this.watcher.on("error", (err) => {
				console.warn(`[scheduler] watch 出错 ${dir}:`, err);
				this.watcher?.close();
				this.watcher = null;
			});
		} catch (err) {
			console.warn(`[scheduler] watch 失败 ${dir}:`, err);
		}
		this.poll = setInterval(() => this.scheduleReload(), POLL_MS);
	}

	private scheduleReload(): void {
		if (this.stopped) return;
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => void this.reload(), DEBOUNCE_MS);
	}

	private async reload(): Promise<void> {
		if (this.stopped) return;
		if (this.reloading) return;
		this.reloading = true;
		try {
			const { tasks, errors } = await this.deps.store.listAll();
			// 目录不可访问（瞬时不可读/被删）时放弃本轮：listAll 读目录失败会静默返回空集，
			// 若不拦截会被误判为「全部任务消失」而批量清空会话历史。
			// 不更新 lastTaskIds、不调 applyTasks，下轮再对账。
			try {
				await access(tasksDirOf());
			} catch {
				return;
			}
			// 解析失败的 id 仍算「存在」：否则文件改坏那次扫描就会从 lastTaskIds 消失，
			// 之后删除坏文件时不再报 removedIds → 清理永不执行 → 同名重建继承旧上下文。
			const nowIds = new Set([
				...tasks.map((t) => t.id),
				...errors.map((e) => e.taskId),
			]);
			// 与上次扫描相比消失的 id（外部删除任务文件，如 CLI delete / 手动删）。
			// 首次扫描（lastTaskIds 为 null）只记录、不报消失。
			const candidates = this.lastTaskIds
				? [...this.lastTaskIds].filter((id) => !nowIds.has(id))
				: [];
			// 只认「任务文件确实不存在（ENOENT）」为删除：解析/校验失败（文件还在）
			// 或 stat 报其它错误（EACCES/EBUSY 等）都不能当成删除，否则会不可逆地清掉会话历史
			const removedIds = await this.confirmRemoved(candidates);
			this.lastTaskIds = nowIds;
			// 防自写：若所有变更文件的当前内容哈希都等于 store 自写哈希，则跳过。
			// 简化判定：逐任务文件比对太细，这里用「任务集合指纹」——
			// 重新扫描结果与自写内容一致时，applyTasks 本身幂等（调度器重复注册同 cron 无害），
			// 因此只对「全部文件均为自写」的常见场景短路：
			// 有任务消失时不得短路：全自写短路只防「自写触发重复 apply」，删文件不会产生自写写入
			const allSelf =
				removedIds.length === 0 &&
				(await this.allWritesAreSelf(tasks, errors));
			if (allSelf) return;
			this.deps.applyTasks(tasks, errors, removedIds);
		} catch (err) {
			// 兜底：listAll 抛错不能成为 unhandled rejection，
			// 本次变更丢失，下一次文件事件会再次触发重扫
			console.warn("[scheduler] 热加载重扫失败:", err);
		} finally {
			this.reloading = false;
		}
	}

	/** 对候选消失 id 逐个确认任务文件确实不存在（ENOENT）；文件仍在或其它错误一律不算删除 */
	private async confirmRemoved(candidates: string[]): Promise<string[]> {
		const removed: string[] = [];
		for (const id of candidates) {
			try {
				await stat(join(tasksDirOf(), `${id}.md`));
				// stat 成功：文件还在，只是解析/校验失败
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code === "ENOENT") removed.push(id);
				// 其它错误（EACCES/EBUSY 等）保守不报
			}
		}
		return removed;
	}

	/** 当前任务文件内容是否全部来自 store 自写（无外部改动） */
	private async allWritesAreSelf(
		tasks: ScheduledTask[],
		errors: TaskFileError[],
	): Promise<boolean> {
		// 存在解析/校验失败文件时不得短路：即便全是自写有效任务，也要 applyTasks 把 error 广播出去（无效文件不静默跳过）
		if (errors.length > 0) return false;
		let sawAny = false;
		for (const t of tasks) {
			const file = join(tasksDirOf(), `${t.id}.md`);
			const selfHash = this.deps.store.lastWrittenHash(file);
			if (!selfHash) return false; // 存在非自写文件 → 不短路
			sawAny = true;
			try {
				const content = await readFile(file, "utf8");
				if (taskContentHash(content) !== selfHash) return false; // 自写后又被外部改过
			} catch {
				return false;
			}
		}
		return sawAny;
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		if (this.poll) clearInterval(this.poll);
		this.poll = null;
		this.watcher?.close();
		this.watcher = null;
	}
}
