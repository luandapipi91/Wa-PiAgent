// provider-login.ts — provider 账号登录（OAuth）会话管理
//
// 为什么在 kernel 里直接跑 pi-ai 的登录流程：
// pi 已经实现了 9 家 provider 的 OAuth（PKCE、回调服务器、设备码、token 刷新），
// 入口是 models.login(providerId, "oauth", interaction)。这里只负责把它的
// prompt()/notify() 两个回调桥接成「HTTP 受理 + SSE 相位事件 + 回答回传」，
// 不重复实现任何一家的协议。
//
// 为什么动态 import：pi 内置 provider 模块在打包产物里曾有加载挂住的历史
// （见 pi-catalog.ts 顶部注释），因此登录相关模块只在点登录时加载，并加超时兜底。
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CreateModelsOptions } from "@earendil-works/pi-ai/models";
import { WA_PI_DIR, type ProviderAuthStatus, type ProviderLoginEvent } from "@wa-pi/shared";

type CredentialStoreLike = NonNullable<CreateModelsOptions["credentials"]>;
type ModelsLike = {
	login(providerId: string, type: "oauth", interaction: any, options?: any): Promise<any>;
	logout(providerId: string): Promise<void>;
};

const DEFAULT_IMPORT_TIMEOUT_MS = 15_000;
/** 登录会话默认上限：与设备码/回调的等待时长同量级，且不无限占端口 */
const DEFAULT_SESSION_TTL_MS = 10 * 60 * 1000;
/** 草稿凭证默认保留时长：用户新建供应商后没点保存，内存里的登录不能无限留着 */
const DEFAULT_DRAFT_TTL_MS = 30 * 60 * 1000;

/**
 * 草稿登录用的隔离凭证存储：读穿透真实存储，写只进内存。
 * pi 的 login 成功后会把凭证写进注入的 credentials，新建供应商还没保存时
 * 不能落 auth.json（用户明确要求），所以这里拦下写操作，等保存时再提交。
 */
function createDraftCredentialStore(real: CredentialStoreLike) {
	const entries = new Map<string, { present: boolean; credential?: any }>();

	const read = async (providerId: string): Promise<any> => {
		const entry = entries.get(providerId);
		if (entry) return entry.present ? entry.credential : undefined;
		return real.read(providerId);
	};

	const store: CredentialStoreLike = {
		read,
		async list() {
			const merged = new Map<string, any>();
			for (const info of await real.list()) merged.set(info.providerId, info);
			for (const [providerId, entry] of entries) {
				if (entry.present) {
					merged.set(providerId, {
						providerId,
						type: entry.credential?.type,
					});
				} else {
					merged.delete(providerId);
				}
			}
			return [...merged.values()] as any;
		},
		async modify(providerId, fn) {
			const current = await read(providerId);
			const next = await fn(current);
			// 与 pi 契约一致：回调返回 undefined = 不改动
			if (next === undefined) return current;
			entries.set(providerId, { present: true, credential: next });
			return next;
		},
		async delete(providerId) {
			entries.set(providerId, { present: false });
		},
	};

	return {
		store,
		credentialOf: (providerId: string): any => {
			const entry = entries.get(providerId);
			return entry?.present ? entry.credential : undefined;
		},
	};
}

interface DraftCredential {
	slug: string;
	credential: any;
	expiresAt: number;
}

/** 把「加载 pi 登录模块」限制在超时内；挂住时给用户可操作的提示 */
function withTimeout<T>(task: Promise<T>, ms: number, message: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), ms);
		task.then(
			(v) => {
				clearTimeout(timer);
				resolve(v);
			},
			(e) => {
				clearTimeout(timer);
				reject(e);
			},
		);
	});
}

interface LoginSession {
	slug: string;
	loginId: string;
	controller: AbortController;
	/** promptId → resolve */
	pending: Map<string, (value: string) => void>;
	/** 会话 TTL 定时器（到时自动 abort） */
	timer?: ReturnType<typeof setTimeout>;
	/** 超时导致的 abort（用于区分用户取消） */
	timedOut?: boolean;
	/** 首选登录方式：命中首个 select 时由内核直接回答（用户点「改用浏览器」用） */
	prefer?: "browser" | "device-code";
	/** 是否已用掉 prefer（只作用于首个 select） */
	preferUsed?: boolean;
	/** 草稿登录：凭证只进隔离存储，不写 auth.json */
	draft?: boolean;
}

export interface LoginManagerOptions {
	/** 事件出口（生产接 SSE 广播） */
	emit: (event: ProviderLoginEvent) => void;
	/** 凭证存储（生产是 FileCredentialStore） */
	store: CredentialStoreLike;
	/** 测试注入；生产默认为「动态 import pi-ai + 超时」。参数是该次登录使用的凭证存储（草稿模式会传隔离存储） */
	modelsFactory?: (store: CredentialStoreLike) => Promise<ModelsLike>;
	importTimeoutMs?: number;
	/** 草稿凭证保留时长（默认 30 分钟） */
	draftTtlMs?: number;
	/** 稳定的设备标识（OpenAI 的登录流程需要）；默认持久化到 WA_PI_DIR */
	deviceId?: () => string;
	/** 登录成功后回填鉴权状态；默认返回 oauth/configured */
	authStatus?: (slug: string) => Promise<ProviderAuthStatus>;
	/** 会话空闲上限（默认 10 分钟）：防止关窗/断网留下占端口的悬挂会话 */
	sessionTtlMs?: number;
}

export class LoginManager {
	private readonly sessions = new Map<string, LoginSession>();
	private modelsPromise: Promise<ModelsLike> | undefined;
	/** 草稿登录成功后暂存的凭证（draftId → 凭证），保存供应商时取走写 auth.json */
	private readonly drafts = new Map<string, DraftCredential>();

	constructor(private readonly opts: LoginManagerOptions) {}

	/** 发起一次登录，立即返回 loginId（流程在后台跑，事件经 emit 推送） */
	async start(
		slug: string,
		options?: { prefer?: "browser" | "device-code"; draft?: boolean },
	): Promise<{ loginId: string }> {
		// 同 slug 的旧会话先结束：固定端口的 provider（openai 1455 / radius 1456）
		// 第二个会话会直接报端口占用，界面上看不到真正原因。
		for (const existing of this.sessions.values()) {
			if (existing.slug === slug) existing.controller.abort();
		}
		const loginId = randomUUID();
		const session: LoginSession = {
			slug,
			loginId,
			controller: new AbortController(),
			pending: new Map(),
			...(options?.prefer ? { prefer: options.prefer } : {}),
			...(options?.draft ? { draft: true } : {}),
		};
		this.sessions.set(loginId, session);
		const ttl = this.opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
		session.timer = setTimeout(() => {
			if (!this.sessions.has(loginId)) return;
			session.timedOut = true;
			session.controller.abort();
		}, ttl);
		// 不让定时器拖住进程退出
		(session.timer as { unref?: () => void }).unref?.();
		void this.run(session);
		return { loginId };
	}

	/** 回传用户输入。未知 loginId / promptId 返回 false（幂等，重复提交不报错） */
	async answer(loginId: string, promptId: string, value: string): Promise<boolean> {
		const session = this.sessions.get(loginId);
		const resolve = session?.pending.get(promptId);
		if (!session || !resolve) return false;
		session.pending.delete(promptId);
		resolve(value);
		return true;
	}

	/**
	 * 取消登录（幂等）。传入 slug 时校验归属：多客户端下避免用别人的 loginId
	 * 取消错会话。abort 后由 run() 统一发 error 并清理会话。
	 */
	async cancel(loginId: string, slug?: string): Promise<boolean> {
		const session = this.sessions.get(loginId);
		if (!session) return false;
		if (slug && session.slug !== slug) return false;
		session.controller.abort();
		return true;
	}

	/** 按 slug 取消（前端还没拿到 loginId 时用，例如刚点登录就关窗） */
	async cancelBySlug(slug: string): Promise<number> {
		let cancelled = 0;
		for (const session of this.sessions.values()) {
			if (session.slug === slug) {
				session.controller.abort();
				cancelled++;
			}
		}
		return cancelled;
	}

	/**
	 * 取走一份草稿凭证（一次性）：保存供应商时调用，取走后写 auth.json。
	 * 不存在或已过期返回 undefined。
	 */
	takeDraft(draftId: string): { slug: string; credential: any } | undefined {
		this.pruneDrafts();
		const draft = this.drafts.get(draftId);
		if (!draft) return undefined;
		this.drafts.delete(draftId);
		return { slug: draft.slug, credential: draft.credential };
	}

	/** 丢弃草稿（用户取消/关闭新建表单时调用）。返回是否真的丢弃了 */
	dropDraft(draftId: string): boolean {
		this.pruneDrafts();
		return this.drafts.delete(draftId);
	}

	/** 清理过期草稿 */
	private pruneDrafts(): void {
		const now = Date.now();
		for (const [id, draft] of this.drafts) {
			if (draft.expiresAt <= now) this.drafts.delete(id);
		}
	}

	/** 登出：删除该 provider 在 auth.json 的凭证（含用户在 pi CLI 建立的那份） */
	async logout(slug: string): Promise<void> {
		const models = await this.getModels();
		await models.logout(slug);
	}

	/** 进程退出/热重载时清理悬挂会话 */
	dispose(): void {
		for (const session of this.sessions.values()) session.controller.abort();
		this.sessions.clear();
		this.drafts.clear();
	}

	private async run(session: LoginSession): Promise<void> {
		try {
			const draftStore = session.draft
				? createDraftCredentialStore(this.opts.store)
				: undefined;
			const models = await this.getModels(draftStore?.store);
			await models.login(
				session.slug,
				"oauth",
				{
					signal: session.controller.signal,
					prompt: (prompt: any) => this.ask(session, prompt),
					notify: (event: any) => this.notify(session, event),
				},
				{ getDeviceId: () => (this.opts.deviceId ?? defaultDeviceId)() },
			);
			if (draftStore) {
				const credential = draftStore.credentialOf(session.slug);
				if (!credential) throw new Error("登录未返回凭证");
				this.drafts.set(session.loginId, {
					slug: session.slug,
					credential,
					expiresAt: Date.now() + (this.opts.draftTtlMs ?? DEFAULT_DRAFT_TTL_MS),
				});
				this.pruneDrafts();
				this.emit(session, "ok", {
					authStatus: {
						provider: session.slug,
						kind: "oauth",
						configured: true,
						expiresAt:
							typeof credential.expires === "number" ? credential.expires : undefined,
					},
					draftId: session.loginId,
				});
				return;
			}
			const authStatus = this.opts.authStatus
				? await this.opts.authStatus(session.slug)
				: { provider: session.slug, kind: "oauth" as const, configured: true };
			this.emit(session, "ok", { authStatus });
		} catch (e) {
			if (session.controller.signal.aborted) {
				this.emit(session, "error", {
					message: session.timedOut
						? "登录会话超时，请重新发起登录"
						: "登录已取消",
				});
			} else {
				this.emit(session, "error", {
					message: e instanceof Error ? e.message : String(e),
				});
			}
		} finally {
			if (session.timer) clearTimeout(session.timer);
			this.sessions.delete(session.loginId);
		}
	}

	/** pi 的 prompt() → SSE prompt 事件；用户回答经 answer() 回传 */
	private ask(session: LoginSession, prompt: any): Promise<string> {
		// 首个 select 若已带 prefer（用户点「改用浏览器」），直接作答，不打扰前端
		if (
			!session.preferUsed &&
			session.prefer &&
			prompt?.type === "select" &&
			Array.isArray(prompt.options)
		) {
			const hit = prompt.options.find((o: any) => o.id === session.prefer);
			if (hit) {
				session.preferUsed = true;
				return Promise.resolve(hit.id);
			}
		}
		const promptId = randomUUID();
		return new Promise<string>((resolve, reject) => {
			if (session.controller.signal.aborted) {
				reject(new Error("登录已取消"));
				return;
			}
			session.pending.set(promptId, resolve);
			session.controller.signal.addEventListener(
				"abort",
				() => {
					if (session.pending.delete(promptId)) reject(new Error("登录已取消"));
				},
				{ once: true },
			);
			this.emit(session, "prompt", {
				prompt: {
					promptId,
					kind: prompt?.type ?? "text",
					message: prompt?.message ?? "",
					placeholder: prompt?.placeholder,
					options: prompt?.options?.map((o: any) => ({
						id: o.id,
						label: o.label,
						description: o.description,
					})),
				},
			});
		});
	}

	/** pi 的 notify() → SSE 事件 */
	private notify(session: LoginSession, event: any): void {
		switch (event?.type) {
			case "auth_url":
				this.emit(session, "auth_url", { url: event.url, message: event.instructions });
				break;
			case "device_code":
				this.emit(session, "device_code", {
					device: {
						userCode: event.userCode,
						verificationUri: event.verificationUri,
						intervalSeconds: event.intervalSeconds,
						expiresInSeconds: event.expiresInSeconds,
					},
				});
				break;
			case "progress":
				this.emit(session, "progress", { message: event.message });
				break;
			case "info":
				this.emit(session, "info", { message: event.message });
				break;
			default:
				break;
		}
	}

	private emit(
		session: LoginSession,
		phase: ProviderLoginEvent["phase"],
		extra: Partial<ProviderLoginEvent> = {},
	): void {
		this.opts.emit({
			type: "provider:login",
			slug: session.slug,
			loginId: session.loginId,
			phase,
			...extra,
		});
	}

	private getModels(store: CredentialStoreLike = this.opts.store): Promise<ModelsLike> {
		// 草稿登录需要独立的 models 实例（隔离凭证存储），不参与默认缓存
		if (store !== this.opts.store) {
			const task = this.opts.modelsFactory
				? this.opts.modelsFactory(store)
				: this.buildPiModels(store);
			return task.catch((e) => {
				const reason = e instanceof Error ? e.message : String(e);
				throw new Error(
					`登录模块加载失败：${reason}。请重试；若持续失败，请使用开发版登录。`,
				);
			});
		}
		if (!this.modelsPromise) {
			const task = this.opts.modelsFactory
				? this.opts.modelsFactory(store)
				: this.buildPiModels(store);
			this.modelsPromise = task.catch((e) => {
				// 失败后丢弃缓存，允许用户重试
				this.modelsPromise = undefined;
				const reason = e instanceof Error ? e.message : String(e);
				throw new Error(
					`登录模块加载失败：${reason}。请重试；若持续失败，请使用开发版登录。`,
				);
			});
		}
		return this.modelsPromise;
	}

	/**
	 * 动态加载 pi 的登录实现。
	 * 不用静态 import：这批模块曾在打包产物里挂住启动路径（pi-catalog.ts 记录的事故）。
	 */
	private modulesPromise:
		| Promise<{ modelsMod: any; allMod: any }>
		| undefined;

	/** 只加载一次 pi 登录模块；每次登录按自己的凭证存储新建 models 实例 */
	private loadPiModules(): Promise<{ modelsMod: any; allMod: any }> {
		if (!this.modulesPromise) {
			const timeoutMs = this.opts.importTimeoutMs ?? DEFAULT_IMPORT_TIMEOUT_MS;
			this.modulesPromise = withTimeout(
				Promise.all([
					import("@earendil-works/pi-ai/models"),
					import("@earendil-works/pi-ai/providers/all"),
					// 打包产物（bun --compile）里 pi 用变量说明符动态 import 各家 OAuth 流程，
					// 虚拟文件系统上没有这些文件 → 点登录立刻 "Cannot find module 'B:\\~BUN\\root\\radius.ts'"
					// （源码形态不复现）。bun-oauth 是 pi 为单文件二进制提供的静态注册入口；
					// 源码形态下调用它只是换成同一份静态 import，无副作用。
					import("@earendil-works/pi-ai/bun-oauth").then((m) => m.registerBunOAuthFlows()),
				]),
				timeoutMs,
				`登录模块加载超时（${Math.round(timeoutMs / 1000)}s）`,
			)
				.then(([modelsMod, allMod]) => ({ modelsMod, allMod }))
				.catch((e) => {
					// 失败后丢弃缓存，允许用户重试
					this.modulesPromise = undefined;
					throw e;
				});
		}
		return this.modulesPromise;
	}

	private async buildPiModels(store: CredentialStoreLike): Promise<ModelsLike> {
		try {
			const { modelsMod, allMod } = await this.loadPiModules();
			const models = modelsMod.createModels({ credentials: store });
			for (const provider of allMod.builtinProviders()) models.setProvider(provider);
			return models as unknown as ModelsLike;
		} catch (e) {
			// 超时/加载失败的原始原因向上抛，由 getModels 统一包装成用户可读文案
			throw e instanceof Error ? e : new Error(String(e));
		}
	}
}

/** 稳定的设备标识：首次生成后持久化，供 OpenAI 的登录流程识别同一安装 */
export function defaultDeviceId(dir: string = WA_PI_DIR): string {
	const file = join(dir, ".wa-pi-device-id");
	try {
		if (existsSync(file)) {
			const value = readFileSync(file, "utf8").trim();
			if (value) return value;
		}
	} catch {
		/* 读失败则重新生成 */
	}
	const id = randomUUID();
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, id, { encoding: "utf8", mode: 0o600 });
	} catch {
		/* 写失败不阻塞登录，本次会话内仍可用 */
	}
	return id;
}
