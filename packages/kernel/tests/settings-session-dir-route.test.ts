import { describe, it, expect, mock, beforeEach, afterEach } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { HttpRouter } from "../src/http-router";
import { loadSessionDir } from "../src/settings-store";
import { registerSettingsRoutes } from "../src/routes/settings";

// session-dir 路由 GET/PUT /api/settings/session-dir；ctx.settingsFile 注入 tmpdir 隔离
// 文件。该设置只影响新建会话的落盘目录（不迁移已有会话、不改变运行中进程行为），
// 保存不标脏重建 pi 进程（markAllDirty 不得被调用）。

let dir: string;
let file: string;
let mcpFile: string;
let router: HttpRouter;
let markAllDirty: ReturnType<typeof mock>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "wa-pi-settings-session-dir-route-"));
	file = join(dir, "settings.json");
	mcpFile = join(dir, "mcp.json");
	markAllDirty = mock(() => {});
	router = new HttpRouter();
	registerSettingsRoutes(router, mock(async () => Response.json({})), {
		projectStore: {} as any,
		settingsFile: file,
		mcpFile,
		markAllDirty,
	});
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("GET /api/settings/session-dir", () => {
	it("未配置时返回 { sessionDir: '' }", async () => {
		const res = await router.handle(
			new Request("http://localhost/api/settings/session-dir", { method: "GET" }),
		);
		expect(res?.status).toBe(200);
		expect(await res?.json()).toEqual({ sessionDir: "" });
	});
});

describe("PUT /api/settings/session-dir", () => {
	it("写入 /tmp/abc 后回显并落盘，且不调用 markAllDirty", async () => {
		const res = await router.handle(
			new Request("http://localhost/api/settings/session-dir", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ sessionDir: "/tmp/abc" }),
			}),
		);
		expect(res?.status).toBe(200);
		expect(await res?.json()).toEqual({ sessionDir: "/tmp/abc" });
		expect(await loadSessionDir(file)).toBe("/tmp/abc");
		expect(markAllDirty).not.toHaveBeenCalled();
	});

	it("相对路径返回 400 且 errors[0].field === 'sessionDir'，不落盘不标脏", async () => {
		const res = await router.handle(
			new Request("http://localhost/api/settings/session-dir", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ sessionDir: "rel/dir" }),
			}),
		);
		expect(res?.status).toBe(400);
		const body = (await res?.json()) as {
			errors: Array<{ field: string; message: string }>;
		};
		expect(body.errors[0].field).toBe("sessionDir");
		// 校验失败不得写入任何值
		expect(await loadSessionDir(file)).toBe("");
		expect(markAllDirty).not.toHaveBeenCalled();
	});
});
