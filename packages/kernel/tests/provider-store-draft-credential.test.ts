// 草稿登录凭证提交：新建供应商保存时，把登录成功暂存在内核内存的凭证写入 auth.json。
// 用户要求「未保存之前不写 pi 配置」，所以登录阶段不落盘，保存时这里才提交。
import { test, expect, beforeEach, afterEach } from "bun:test";
import {
	mkdtempSync,
	rmSync,
	readFileSync,
	existsSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderStore } from "../src/provider-store";
import type { ModelProvider } from "@wa-pi/shared";

const cred = {
	type: "oauth",
	access: "access-1",
	refresh: "refresh-1",
	expires: Date.now() + 3_600_000,
};

function makeProvider(overrides: Partial<ModelProvider> = {}): ModelProvider {
	return {
		id: "p1",
		name: "Radius",
		baseUrl: "https://radius.pi.dev/v1",
		apiKey: "",
		api: "pi-messages",
		auth: "oauth",
		models: [{ id: "deepseek-v4.1-flash", contextWindow: 1_000_000, maxTokens: 131_072 }],
		slug: "radius",
		...overrides,
	};
}

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "prov-draft-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function store(): ProviderStore {
	return new ProviderStore(join(dir, "providers.json"));
}

function readAuth(): Record<string, Record<string, unknown>> {
	const p = join(dir, "auth.json");
	return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
}

test("保存后提交草稿凭证：按最终 slug 写入 auth.json", async () => {
	const s = store();
	await s.save(makeProvider());
	expect(readAuth()).toEqual({});

	const ok = await s.commitDraftCredential("p1", { slug: "radius", credential: cred });
	expect(ok).toBe(true);
	expect(readAuth()["radius"]).toMatchObject({
		type: "oauth",
		access: "access-1",
		refresh: "refresh-1",
	});
});

test("草稿 slug 与最终注册 slug 不一致 → 拒绝提交（不覆盖同名供应商的凭证）", async () => {
	const s = store();
	// 已有一个 Radius（slug=radius）
	await s.save(makeProvider({ id: "p0" }));
	// 新建第二个 Radius，最终 slug 会变成 radius-2
	await s.save(makeProvider({ id: "p2" }));

	const ok = await s.commitDraftCredential("p2", { slug: "radius", credential: cred });
	expect(ok).toBe(false);
	// 第一个供应商的凭证不受影响（此时本来也没有）
	expect(readAuth()).toEqual({});
});

test("提交时覆盖同 slug 的旧 api_key 条目（用户显式改成账号登录）", async () => {
	writeFileSync(
		join(dir, "auth.json"),
		JSON.stringify({ radius: { type: "api_key", key: "sk-old" } }),
	);
	const s = store();
	await s.save(makeProvider());

	const ok = await s.commitDraftCredential("p1", { slug: "radius", credential: cred });
	expect(ok).toBe(true);
	expect(readAuth()["radius"]).toMatchObject({ type: "oauth", access: "access-1" });
});

test("provider 未保存 → 拒绝提交", async () => {
	const s = store();
	const ok = await s.commitDraftCredential("nope", {
		slug: "radius",
		credential: cred,
	});
	expect(ok).toBe(false);
	expect(readAuth()).toEqual({});
});
