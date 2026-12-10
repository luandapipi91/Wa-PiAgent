// POST /api/fs/search 的送达语义：
// 前端 searchFilesStream 只监听 SSE 上的 fs:search（不读 HTTP 响应体），
// 所以路由必须把终局帧也广播出去（responseTypes 收窄为 ["error"]）。
// 这里直接走 HttpRouter，才能真正覆盖路由注册处传的 opts。
import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WSServer } from "../src/ws-server";

let root: string;
let server: any;
let frames: any[];

function makeServer() {
	const s = new WSServer({
		projectStore: { load: async () => ({ projects: [], sessions: [] }) },
		agentManager: {},
	} as any);
	frames = [];
	// 替换实例方法：收集广播帧，避免真起 SSE 连接
	s.broadcast = (e: any) => {
		frames.push(e);
	};
	return s;
}

function postSearch(body: unknown) {
	return server.router.handle(
		new Request("http://localhost/api/fs/search", {
			method: "POST",
			body: JSON.stringify(body),
		}),
	);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "wa-pi-fs-route-"));
	server = makeServer();
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

test("POST /api/fs/search：终局帧 fs:search 经 SSE 广播，HTTP 响应体为 {ok:true}", async () => {
	writeFileSync(join(root, "needle.txt"), "x");

	const res = await postSearch({ query: "needle", root, requestId: "r1" });

	expect(res).not.toBeNull();
	// 终局帧在 SSE 帧里，带 requestId 与匹配结果
	expect(
		frames.some(
			(f) =>
				f.type === "fs:search" &&
				f.requestId === "r1" &&
				f.matches.some((m: any) => m.name === "needle.txt"),
		),
	).toBe(true);
	// 终局帧不再留在响应体
	expect(await res!.json()).toEqual({ ok: true });
});

test("进度帧仍经 SSE 广播（回归）", async () => {
	// 超过 50 条的刷帧阈值 → 搜索过程中至少刷出一帧 progress
	for (let i = 0; i < 60; i++) {
		writeFileSync(join(root, `needle-${i}.txt`), "x");
	}

	const res = await postSearch({ query: "needle", root, requestId: "r2" });

	expect(res).not.toBeNull();
	expect(
		frames.some(
			(f) => f.type === "fs:search:progress" && f.requestId === "r2",
		),
	).toBe(true);
});
