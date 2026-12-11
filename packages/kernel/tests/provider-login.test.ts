import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LoginManager } from "../src/provider-login";
import type { ProviderLoginEvent } from "@wa-pi/shared";

/** 假 models：可控制 login 的行为，不触网 */
function fakeModels(behavior: {
	prompts?: any[];
	notifies?: any[];
	result?: any;
	error?: Error;
	hang?: boolean;
}) {
	const calls: { login: any[]; logout: any[] } = { login: [], logout: [] };
	return {
		calls,
		models: {
			async login(providerId: string, type: string, interaction: any, options: any) {
				calls.login.push({ providerId, type, options });
				for (const n of behavior.notifies ?? []) interaction.notify(n);
				for (const p of behavior.prompts ?? []) {
					await interaction.prompt(p);
				}
				if (behavior.hang) {
					// 模拟等待用户操作：直到 abort
					await new Promise((_resolve, reject) => {
						interaction.signal.addEventListener("abort", () => reject(new Error("Login cancelled")));
					});
				}
				if (behavior.error) throw behavior.error;
				return behavior.result ?? { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 1000 };
			},
			async logout(providerId: string) {
				calls.logout.push(providerId);
			},
			async getAuth() {
				return { apiKey: "a", source: "oauth" };
			},
		},
	};
}

function collector() {
	const events: ProviderLoginEvent[] = [];
	return { events, emit: (e: ProviderLoginEvent) => events.push(e) };
}

const store = {
	async read() {
		return undefined;
	},
	async list() {
		return [] as any;
	},
	async modify(_id: string, fn: any) {
		return fn(undefined);
	},
	async delete() {},
};

function makeManager(
	behavior: Parameters<typeof fakeModels>[0],
	opts: { importTimeoutMs?: number; failFactory?: boolean; sessionTtlMs?: number } = {},
) {
	const { events, emit } = collector();
	const fake = fakeModels(behavior);
	const manager = new LoginManager({
		emit,
		store: store as any,
		modelsFactory: async () => {
			if (opts.failFactory) throw new Error("boom");
			return fake.models as any;
		},
		importTimeoutMs: opts.importTimeoutMs,
		sessionTtlMs: opts.sessionTtlMs,
		deviceId: () => "device-fixed",
		authStatus: async (slug) => ({ provider: slug, kind: "oauth", configured: true }),
	});
	return { manager, events, fake };
}

/** 等到事件出现（避免固定 sleep） */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("waitFor 超时");
		await new Promise((r) => setTimeout(r, 5));
	}
}

describe("LoginManager", () => {
	test("prompt 事件带 promptId，answer 回传后继续", async () => {
		const { manager, events } = makeManager({
			prompts: [{ type: "select", message: "Sign in to Radius:", options: [{ id: "browser", label: "浏览器" }, { id: "device-code", label: "设备码" }] }],
		});
		const { loginId } = await manager.start("radius");
		await waitFor(() => events.some((e) => e.phase === "prompt"));
		const promptEvent = events.find((e) => e.phase === "prompt")!;
		expect(promptEvent.prompt?.kind).toBe("select");
		expect(promptEvent.prompt?.options?.length).toBe(2);
		expect(await manager.answer(loginId, promptEvent.prompt!.promptId, "device-code")).toBe(true);
		await waitFor(() => events.some((e) => e.phase === "ok"));
	});

	test("answer 未知 promptId 返回 false（幂等）", async () => {
		const { manager } = makeManager({ prompts: [] });
		const { loginId } = await manager.start("radius");
		expect(await manager.answer(loginId, "nope", "x")).toBe(false);
		expect(await manager.answer("bad-login", "nope", "x")).toBe(false);
	});

	test("notify：device_code / auth_url / progress 原样转事件", async () => {
		const { manager, events } = makeManager({
			notifies: [
				{ type: "device_code", userCode: "U5TL-2BEA", verificationUri: "https://radius.earendil.com/pair", expiresInSeconds: 300 },
				{ type: "auth_url", url: "https://example.com/auth" },
				{ type: "progress", message: "等待授权…" },
			],
		});
		await manager.start("radius");
		await waitFor(() => events.some((e) => e.phase === "ok"));
		expect(events.find((e) => e.phase === "device_code")?.device?.userCode).toBe("U5TL-2BEA");
		expect(events.find((e) => e.phase === "auth_url")?.url).toBe("https://example.com/auth");
		expect(events.find((e) => e.phase === "progress")?.message).toBe("等待授权…");
	});

	test("取消：abort 后发 error（cancelled），会话被清理", async () => {
		const { manager, events } = makeManager({ hang: true });
		const { loginId } = await manager.start("radius");
		await new Promise((r) => setTimeout(r, 30));
		await manager.cancel(loginId);
		await waitFor(() => events.some((e) => e.phase === "error"));
		const err = events.find((e) => e.phase === "error")!;
		expect(err.message).toContain("取消");
		// 会话已删：再次 cancel 是幂等的，answer 也拿不到
		await manager.cancel(loginId);
		expect(await manager.answer(loginId, "x", "y")).toBe(false);
	});

	test("login 抛错 → phase error 且附原文", async () => {
		const { manager, events } = makeManager({ error: new Error("network down") });
		await manager.start("radius");
		await waitFor(() => events.some((e) => e.phase === "error"));
		expect(events.find((e) => e.phase === "error")?.message).toContain("network down");
	});

	test("模块加载失败 → phase error 带可操作提示", async () => {
		const { manager, events } = makeManager({}, { failFactory: true });
		await manager.start("radius");
		await waitFor(() => events.some((e) => e.phase === "error"));
		expect(events.find((e) => e.phase === "error")?.message).toContain("登录模块");
	});

	test("成功时发 ok 并带上 authStatus", async () => {
		const { manager, events } = makeManager({});
		await manager.start("radius");
		await waitFor(() => events.some((e) => e.phase === "ok"));
		const ok = events.find((e) => e.phase === "ok")!;
		expect(ok.authStatus).toMatchObject({ provider: "radius", kind: "oauth", configured: true });
	});

	test("logout 委托给 models.logout", async () => {
		const { manager, fake } = makeManager({});
		await manager.logout("radius");
		expect(fake.calls.logout).toEqual(["radius"]);
	});

	test("start 返回的 loginId 唯一", async () => {
		const { manager } = makeManager({});
		const a = await manager.start("radius");
		const b = await manager.start("radius");
		expect(a.loginId).not.toBe(b.loginId);
	});
});

// ===== 会话生命周期（审查遗留）=====

test("同 slug 再次 start：旧会话被 abort（固定端口 provider 不会互相占端口）", async () => {
	const { manager, events } = makeManager({ hang: true });
	const a = await manager.start("radius");
	await new Promise((r) => setTimeout(r, 20));
	const b = await manager.start("radius");
	await waitFor(() => events.some((e) => e.loginId === a.loginId && e.phase === "error"));
	// 新会话仍可用
	expect(await manager.answer(b.loginId, "x", "y")).toBe(false);
});

test("cancelBySlug：没有 loginId 也能取消该 provider 的会话", async () => {
	const { manager, events } = makeManager({ hang: true });
	await manager.start("radius");
	await new Promise((r) => setTimeout(r, 20));
	await manager.cancelBySlug("radius");
	await waitFor(() => events.some((e) => e.phase === "error"));
});

test("cancel 校验 slug 归属：slug 不匹配时不取消", async () => {
	const { manager, events } = makeManager({ hang: true });
	const { loginId } = await manager.start("radius");
	await new Promise((r) => setTimeout(r, 20));
	await manager.cancel(loginId, "anthropic");
	// 仍在等待，没有 error
	expect(events.some((e) => e.phase === "error")).toBe(false);
	await manager.cancel(loginId, "radius");
	await waitFor(() => events.some((e) => e.phase === "error"));
});

test("会话 TTL 到期自动 abort 并清理", async () => {
	const { manager, events } = makeManager({ hang: true }, { sessionTtlMs: 60 });
	await manager.start("radius");
	await waitFor(() => events.some((e) => e.phase === "error"), 2000);
	expect(events.find((e) => e.phase === "error")?.message).toContain("超时");
});

// ===== 改用浏览器登录（prefer 短路首个 select）=====

test("start(prefer=browser)：首个 select 由内核自动选 browser，不推给前端", async () => {
	const { manager, events, fake } = makeManager({
		prompts: [
			{
				type: "select",
				message: "Sign in to Radius:",
				options: [
					{ id: "browser", label: "browser" },
					{ id: "device-code", label: "device code" },
				],
			},
		],
	});
	await manager.start("radius", { prefer: "browser" });
	await waitFor(() => events.some((e) => e.phase === "ok"));
	// 没有 prompt 事件推给前端
	expect(events.some((e) => e.phase === "prompt")).toBe(false);
	// pi 侧收到的是 browser
	expect(fake.calls.login.length).toBe(1);
});
