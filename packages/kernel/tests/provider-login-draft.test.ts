import { describe, expect, test } from "bun:test";
import { LoginManager } from "../src/provider-login";

const cred = {
	type: "oauth",
	access: "access-1",
	refresh: "refresh-1",
	expires: Date.now() + 3_600_000,
};

/** 真实凭证存储（内存模拟 auth.json），记录所有落盘写入 */
function makeRealStore() {
	const data = new Map<string, any>();
	return {
		data,
		store: {
			async read(id: string) {
				return data.get(id);
			},
			async list() {
				return [...data].map(([providerId, c]) => ({
					providerId,
					type: c.type,
				})) as any;
			},
			async modify(id: string, fn: any) {
				const next = await fn(data.get(id));
				// 与 pi 契约一致：undefined = 不改动
				if (next === undefined) return data.get(id);
				data.set(id, next);
				return next;
			},
			async delete(id: string) {
				data.delete(id);
			},
		},
	};
}

/** fake models：像 pi 一样在 login 成功时把凭证写进注入的 store */
function makeManager(
	store: any,
	opts: { draftTtlMs?: number; authStatus?: (slug: string) => any } = {},
) {
	const events: any[] = [];
	const manager = new LoginManager({
		emit: (e) => events.push(e),
		store,
		modelsFactory: async (injectedStore: any) =>
			({
				async login(providerId: string) {
					await injectedStore.modify(providerId, async () => cred);
					return cred;
				},
				async logout() {},
			}) as any,
		authStatus:
			opts.authStatus ??
			(async (slug: string) => ({
				provider: slug,
				kind: "oauth" as const,
				configured: true,
			})),
		draftTtlMs: opts.draftTtlMs,
	});
	return { manager, events };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("waitFor 超时");
		await new Promise((r) => setTimeout(r, 5));
	}
}

describe("草稿登录（新建供应商时未保存）", () => {
	test("凭证只进隔离内存：真实存储不写，ok 带 draftId，takeDraft 可取回", async () => {
		const real = makeRealStore();
		const { manager, events } = makeManager(real.store);
		const { loginId } = await manager.start("radius", { draft: true });
		await waitFor(() => events.some((e) => e.phase === "ok"));

		// 真实 auth.json 完全没被写过
		expect(real.data.size).toBe(0);

		const ok = events.find((e) => e.phase === "ok")!;
		expect(ok.draftId).toBe(loginId);

		const draft = manager.takeDraft(loginId);
		expect(draft?.slug).toBe("radius");
		expect(draft?.credential).toMatchObject({ access: "access-1" });
	});

	test("takeDraft 取走即删除（幂等）", async () => {
		const real = makeRealStore();
		const { manager, events } = makeManager(real.store);
		const { loginId } = await manager.start("radius", { draft: true });
		await waitFor(() => events.some((e) => e.phase === "ok"));

		expect(manager.takeDraft(loginId)).toBeDefined();
		expect(manager.takeDraft(loginId)).toBeUndefined();
	});

	test("dropDraft 丢弃草稿后取不到", async () => {
		const real = makeRealStore();
		const { manager, events } = makeManager(real.store);
		const { loginId } = await manager.start("radius", { draft: true });
		await waitFor(() => events.some((e) => e.phase === "ok"));

		expect(manager.dropDraft(loginId)).toBe(true);
		expect(manager.takeDraft(loginId)).toBeUndefined();
	});

	test("草稿成功后 authStatus 来自内存凭证（不读 auth.json）", async () => {
		const real = makeRealStore();
		// auth.json 里没有凭证 → 非草稿路径会得到 configured:false
		const { manager, events } = makeManager(real.store, {
			authStatus: async (slug: string) => ({
				provider: slug,
				kind: "none" as const,
				configured: false,
			}),
		});
		await manager.start("radius", { draft: true });
		await waitFor(() => events.some((e) => e.phase === "ok"));

		const ok = events.find((e) => e.phase === "ok")!;
		expect(ok.authStatus).toMatchObject({ provider: "radius", configured: true });
	});

	test("非草稿登录：照旧写真实存储，不带 draftId", async () => {
		const real = makeRealStore();
		const { manager, events } = makeManager(real.store);
		const { loginId } = await manager.start("radius");
		await waitFor(() => events.some((e) => e.phase === "ok"));

		expect(real.data.get("radius")).toMatchObject({ access: "access-1" });
		const ok = events.find((e) => e.phase === "ok")!;
		expect(ok.draftId).toBeUndefined();
		expect(manager.takeDraft(loginId)).toBeUndefined();
	});

	test("草稿 TTL 过期后取不到", async () => {
		const real = makeRealStore();
		const { manager, events } = makeManager(real.store, { draftTtlMs: 30 });
		const { loginId } = await manager.start("radius", { draft: true });
		await waitFor(() => events.some((e) => e.phase === "ok"));

		await new Promise((r) => setTimeout(r, 50));
		expect(manager.takeDraft(loginId)).toBeUndefined();
	});
});
