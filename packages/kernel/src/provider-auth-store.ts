// provider-auth-store.ts — 带文件锁的凭证存储（auth.json）
//
// 为什么自己实现而不直接用 pi-coding-agent 的 AuthStorage：
// kernel 运行时不 import pi-coding-agent（既有边界，见 pi-catalog.ts 开头）。
// 但 auth.json 是 pi 与 wa-pi 共用的凭证真源，多进程（pi 子进程刷新 token）
// 会并发读改写，因此锁协议必须与 pi 的实现对齐：
//   - 同一锁文件：proper-lockfile 默认的 `<auth.json>.lock` 目录
//   - stale 30s、Windows 上的重试退避
//   - 写入用同目录临时文件 + rename 原子替换
//
// 类型来源说明：pi-ai 的 package.json 没有导出 ./auth/*，所以这里通过公开的
// CreateModelsOptions["credentials"] 反推 CredentialStore / Credential 的形状，
// 避免深链未导出的子路径（升级 pi 时编译期就会暴露不兼容，而不是运行期）。
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { CreateModelsOptions } from "@earendil-works/pi-ai/models";
import { WA_PI_DIR } from "@wa-pi/shared";
import lockfile from "proper-lockfile";

type CredentialStoreLike = NonNullable<CreateModelsOptions["credentials"]>;
type CredentialLike = NonNullable<Awaited<ReturnType<CredentialStoreLike["read"]>>>;
type CredentialInfoLike = Awaited<ReturnType<CredentialStoreLike["list"]>>[number];

/** 与 pi 的 FileAuthStorageBackend 对齐的锁参数 */
const LOCK_STALE_MS = 30_000;
const LOCK_RETRIES = { retries: 12, minTimeout: 20, maxTimeout: 200 };

/**
 * `auth.json` 的读写封装。结构：`{ "<providerId>": Credential }`。
 *
 * 只有 `modify` 会写文件（串行化的读-改-写），与 pi 的「每次变更都是
 * 锁内 read-modify-write」语义一致，避免并发刷新互相覆盖。
 */
export class FileCredentialStore implements CredentialStoreLike {
	constructor(private readonly authPath: string = join(WA_PI_DIR, "auth.json")) {}

	async read(providerId: string): Promise<CredentialLike | undefined> {
		return this.readAll()[providerId];
	}

	async list(): Promise<readonly CredentialInfoLike[]> {
		const data = this.readAll();
		return Object.entries(data).map(([providerId, cred]) => ({
			providerId,
			type: (cred as { type: CredentialInfoLike["type"] }).type,
		})) as readonly CredentialInfoLike[];
	}

	async modify(
		providerId: string,
		fn: (current: CredentialLike | undefined) => Promise<CredentialLike | undefined>,
	): Promise<CredentialLike | undefined> {
		return this.withLock(async () => {
			const data = this.readAll();
			const current = data[providerId];
			const next = await fn(current);
			// pi 的 CredentialStore 契约：回调返回 undefined = **不改动**（不是删除）。
			// 刷新路径最常见的分支（「另一个进程已经刷过了」）就返回 undefined，
			// 当成删除会把整条 oauth 凭证（含 refresh token）静默抹掉。
			// 删除语义只走 delete()。
			if (next === undefined) return current;
			data[providerId] = next;
			this.writeAll(data);
			return next;
		});
	}

	async delete(providerId: string): Promise<void> {
		await this.withLock(async () => {
			const data = this.readAll();
			if (!(providerId in data)) return;
			delete data[providerId];
			this.writeAll(data);
		});
	}

	/** 锁内执行；文件不存在先落地一个空对象（proper-lockfile 要求目标存在） */
	private async withLock<T>(fn: () => Promise<T> | T): Promise<T> {
		mkdirSync(dirname(this.authPath), { recursive: true });
		if (!existsSync(this.authPath)) {
			writeFileSync(this.authPath, "{}", { encoding: "utf8", mode: 0o600 });
		}
		const release = await lockfile.lock(this.authPath, {
			realpath: false,
			stale: LOCK_STALE_MS,
			retries: LOCK_RETRIES,
		});
		try {
			return await fn();
		} finally {
			await release().catch(() => {
				/* 释放失败不改变本次操作结果 */
			});
		}
	}

	/**
	 * 读全部凭证。文件不存在 → 空；JSON 损坏 → 抛错（与 pi 一致，不静默清空，
	 * 否则一次读写就把用户全部登录态抹掉）。
	 */
	private readAll(): Record<string, CredentialLike> {
		let raw: string;
		try {
			raw = readFileSync(this.authPath, "utf8");
		} catch (e) {
			if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return {};
			throw e;
		}
		if (!raw.trim()) return {};
		try {
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new Error("auth.json 顶层必须是对象");
			}
			return parsed as Record<string, CredentialLike>;
		} catch (e) {
			throw new Error(
				`读取凭证文件失败（${this.authPath}）：${e instanceof Error ? e.message : String(e)}`,
			);
		}
	}

	/** 原子写：同目录临时文件 → rename 覆盖。避免半写文件被并发读到 */
	private writeAll(data: Record<string, CredentialLike>): void {
		const tmp = `${this.authPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
		writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
		try {
			chmodSync(tmp, 0o600);
		} catch {
			/* Windows 上 chmod 可能不生效，不影响正确性 */
		}
		renameSync(tmp, this.authPath);
	}
}
