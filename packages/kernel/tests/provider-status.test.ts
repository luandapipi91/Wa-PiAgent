import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { computeAuthStatus, loadAuthStatuses } from "../src/provider-status";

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

	test("oauth 缺 refresh → 不可用", () => {
		const status = computeAuthStatus("radius", {
			type: "oauth",
			access: "a",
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
