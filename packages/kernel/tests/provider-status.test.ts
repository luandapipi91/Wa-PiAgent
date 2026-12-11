import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { computeAuthStatus, loadAuthStatuses, readOAuthAccess } from "../src/provider-status";

function tmpAuth(content?: string): string {
	const dir = mkdtempSync(join(tmpdir(), "wapi-status-"));
	const path = join(dir, "auth.json");
	if (content !== undefined) writeFileSync(path, content);
	return path;
}

describe("computeAuthStatus", () => {
	test("oauth 未过期 → configured", () => {
		const status = computeAuthStatus("radius", {
			type: "oauth",
			access: "a",
			refresh: "r",
			expires: Date.now() + 3_600_000,
		});
		expect(status).toMatchObject({ provider: "radius", kind: "oauth", configured: true });
		expect(status.expiresAt).toBeGreaterThan(Date.now());
	});

	test("oauth 已过期但有 refresh → 仍 configured（刷新交给 pi）", () => {
		const status = computeAuthStatus("radius", {
			type: "oauth",
			access: "a",
			refresh: "r",
			expires: Date.now() - 1_000,
		});
		expect(status).toMatchObject({ kind: "oauth", configured: true });
	});

	test("oauth 缺 refresh 但有 access → 仍算已登录（openrouter 永久 key）", () => {
		const status = computeAuthStatus("openrouter", {
			type: "oauth",
			access: "sk-or-permanent",
			refresh: "",
			expires: Number.MAX_SAFE_INTEGER,
		});
		expect(status.configured).toBe(true);
	});

	test("oauth access 与 refresh 都为空 → 不可用", () => {
		const status = computeAuthStatus("radius", {
			type: "oauth",
			access: "",
			refresh: "",
			expires: Date.now() + 1_000,
		});
		expect(status.configured).toBe(false);
	});

	test("api_key 有值 → configured", () => {
		expect(computeAuthStatus("deepseek", { type: "api_key", key: "sk-x" })).toMatchObject({
			kind: "api-key",
			configured: true,
		});
	});

	test("api_key 空串 → 不可用（防止空 key 劫持鉴权）", () => {
		expect(computeAuthStatus("deepseek", { type: "api_key", key: "" })).toMatchObject({
			kind: "api-key",
			configured: false,
		});
	});

	test("无凭证 → kind none", () => {
		expect(computeAuthStatus("x", undefined)).toMatchObject({ kind: "none", configured: false });
	});
});

describe("loadAuthStatuses", () => {
	test("文件不存在 → 空对象", async () => {
		expect(await loadAuthStatuses(tmpAuth())).toEqual({});
	});

	test("多 provider 混合凭证全部计算", async () => {
		const path = tmpAuth(
			JSON.stringify({
				radius: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 1000 },
				deepseek: { type: "api_key", key: "sk-x" },
				empty: { type: "api_key", key: "" },
			}),
		);
		const statuses = await loadAuthStatuses(path);
		expect(statuses.radius.kind).toBe("oauth");
		expect(statuses.deepseek.kind).toBe("api-key");
		expect(statuses.empty.configured).toBe(false);
	});

	test("文件损坏 → 空对象（不阻塞列表接口）", async () => {
		const path = tmpAuth("{ broken");
		expect(await loadAuthStatuses(path)).toEqual({});
	});
});

// ===== 测试连接用的凭证解析（oauth 供应商没有 apiKey）=====

test("readOAuthAccess 返回 oauth 的 access（供测试连接探测）", async () => {
	const path = tmpAuth(
		JSON.stringify({
			radius: { type: "oauth", access: "access-token-123", refresh: "r", expires: Date.now() + 1_000 },
		}),
	);
	expect(await readOAuthAccess("radius", path)).toBe("access-token-123");
});

test("readOAuthAccess：api_key 条目返回 undefined（应继续用用户填的 key）", async () => {
	const path = tmpAuth(JSON.stringify({ deepseek: { type: "api_key", key: "sk-x" } }));
	expect(await readOAuthAccess("deepseek", path)).toBeUndefined();
});

test("readOAuthAccess：没有该 provider / 文件损坏 / 文件不存在 → undefined", async () => {
	expect(await readOAuthAccess("radius", tmpAuth(JSON.stringify({})))).toBeUndefined();
	expect(await readOAuthAccess("radius", tmpAuth("{ broken"))).toBeUndefined();
	expect(await readOAuthAccess("radius", tmpAuth())).toBeUndefined();
});
