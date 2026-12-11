import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FileCredentialStore } from "../src/provider-auth-store";

function tmpAuth(): string {
	const dir = mkdtempSync(join(tmpdir(), "wapi-auth-"));
	return join(dir, "auth.json");
}

function readJson(path: string): Record<string, any> {
	return JSON.parse(readFileSync(path, "utf8"));
}

describe("FileCredentialStore", () => {
	test("文件不存在时 read 返回 undefined 且不创建文件", async () => {
		const path = tmpAuth();
		const store = new FileCredentialStore(path);
		expect(await store.read("radius")).toBeUndefined();
		expect(existsSync(path)).toBe(false);
	});

	test("modify 写入后 read 能读回", async () => {
		const path = tmpAuth();
		const store = new FileCredentialStore(path);
		const written = await store.modify("radius", async () => ({
			type: "oauth",
			access: "a",
			refresh: "r",
			expires: 123,
		}));
		expect(written).toMatchObject({ type: "oauth", access: "a" });
		expect(await store.read("radius")).toMatchObject({ type: "oauth", refresh: "r" });
		expect(readJson(path).radius.type).toBe("oauth");
	});

	test("modify 保留其它 provider 条目", async () => {
		const path = tmpAuth();
		const store = new FileCredentialStore(path);
		await store.modify("p1", async () => ({ type: "api_key", key: "k1" }));
		await store.modify("p2", async () => ({ type: "api_key", key: "k2" }));
		const data = readJson(path);
		expect(Object.keys(data).sort()).toEqual(["p1", "p2"]);
		expect(data.p1.key).toBe("k1");
	});

	test("modify 返回 undefined = 不改动（pi 契约，非删除）", async () => {
		const path = tmpAuth();
		const store = new FileCredentialStore(path);
		await store.modify("p1", async () => ({ type: "api_key", key: "k1" }));
		const ret = await store.modify("p1", async () => undefined);
		// 凭证仍在，且返回值是当前值（pi 的 InMemoryCredentialStore 同款语义）
		expect(ret).toEqual({ type: "api_key", key: "k1" });
		expect(await store.read("p1")).toEqual({ type: "api_key", key: "k1" });
	});

	test("modify 返回 undefined 时不写盘（文件内容零变化）", async () => {
		const path = tmpAuth();
		const store = new FileCredentialStore(path);
		await store.modify("p1", async () => ({ type: "api_key", key: "k1" }));
		const before = readFileSync(path, "utf8");
		await store.modify("p1", async () => undefined);
		expect(readFileSync(path, "utf8")).toBe(before);
	});

	test("跨实例并发刷新（一个刷、一个不改）不丢凭证", async () => {
		const path = tmpAuth();
		const a = new FileCredentialStore(path);
		const b = new FileCredentialStore(path);
		await a.modify("radius", async () => ({
			type: "oauth",
			access: "old",
			refresh: "r",
			expires: 1,
		}));
		await Promise.all([
			a.modify("radius", async () => ({ type: "oauth", access: "new", refresh: "r2", expires: 2 })),
			b.modify("radius", async (cur) => {
				// 模拟 pi 的「另一个进程已经刷过了」分支
				const c = cur as any;
				return c?.access === "new" ? undefined : c;
			}),
		]);
		const after = await a.read("radius");
		expect((after as any).access).toBe("new");
		expect((after as any).refresh).toBe("r2");
	});

	test("跨实例并发 modify 不丢条目", async () => {
		const path = tmpAuth();
		const a = new FileCredentialStore(path);
		const b = new FileCredentialStore(path);
		await Promise.all([
			a.modify("p1", async () => ({ type: "api_key", key: "k1" })),
			b.modify("p2", async () => ({ type: "api_key", key: "k2" })),
		]);
		const data = readJson(path);
		expect(Object.keys(data).sort()).toEqual(["p1", "p2"]);
	});

	test("同一实例并发 modify 同一 provider 串行，最终值确定", async () => {
		const path = tmpAuth();
		const store = new FileCredentialStore(path);
		await Promise.all(
			Array.from({ length: 8 }, (_, i) =>
				store.modify("p1", async (cur) => ({
					type: "api_key",
					key: `${(cur as any)?.key ?? ""}${i}`,
				})),
			),
		);
		// 串行执行时每个回调都能看到前一次写入；并发丢更新时长度会小于 8
		expect(String(readJson(path).p1.key).length).toBe(8);
	});

	test("delete 只删目标 provider", async () => {
		const path = tmpAuth();
		const store = new FileCredentialStore(path);
		await store.modify("p1", async () => ({ type: "api_key", key: "k1" }));
		await store.modify("p2", async () => ({ type: "api_key", key: "k2" }));
		await store.delete("p1");
		const data = readJson(path);
		expect(data.p1).toBeUndefined();
		expect(data.p2.key).toBe("k2");
	});

	test("文件损坏时抛错，不静默清空", async () => {
		const path = tmpAuth();
		writeFileSync(path, "{ not json");
		const store = new FileCredentialStore(path);
		await expect(store.read("p1")).rejects.toThrow();
		// 原文件内容保持原样
		expect(readFileSync(path, "utf8")).toBe("{ not json");
	});

	test("写完后不留锁残留", async () => {
		const path = tmpAuth();
		const store = new FileCredentialStore(path);
		await store.modify("p1", async () => ({ type: "api_key", key: "k1" }));
		expect(existsSync(`${path}.lock`)).toBe(false);
	});

	test("list 返回全部 provider 的凭证元信息", async () => {
		const path = tmpAuth();
		const store = new FileCredentialStore(path);
		await store.modify("p1", async () => ({ type: "api_key", key: "k1" }));
		await store.modify("p2", async () => ({ type: "oauth", access: "a", refresh: "r", expires: 1 }));
		const list = await store.list();
		expect(list.map((c) => (c as any).providerId ?? (c as any).provider).sort()).toEqual(["p1", "p2"]);
	});
});
