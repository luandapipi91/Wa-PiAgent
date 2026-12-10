// session:search 的 HTTP 语义（经 callApi）：正常 / 缺参 400 / 服务缺席 501。
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WSServer } from "../src/ws-server";
import {
	closeAllSessionSearchDbs,
	openSessionSearchDb,
} from "../src/session-search/db";
import { createSessionSearchService } from "../src/session-search/service";
import { bigram } from "../src/memory/bigram";

function makeServer(opts: { sessionSearch?: any } = {}): WSServer {
	return new WSServer({
		projectStore: {
			load: async () => ({ projects: [], sessions: [] }),
			loadActive: async () => ({ projects: [], sessions: [] }),
		},
		agentManager: {},
		...(opts.sessionSearch ? { sessionSearch: opts.sessionSearch } : {}),
	} as any);
}

test("session:search 返回 200 与 { ready, results }，q 透传给服务", async () => {
	const calls: string[] = [];
	const server = makeServer({
		sessionSearch: {
			search: async (q: string) => {
				calls.push(q);
				return {
					ready: true,
					results: [
						{ sessionId: "b", entryId: "b1", snippet: "…打包…", ts: 1 },
					],
				};
			},
		},
	});

	const res = await server.callApi({ type: "session:search", q: "打包" } as any);
	expect(res.status).toBe(200);
	const body = (await res.json()) as any;
	expect(body.ready).toBe(true);
	expect(body.results).toEqual([
		{ sessionId: "b", entryId: "b1", snippet: "…打包…", ts: 1 },
	]);
	expect(calls).toEqual(["打包"]);
});

test("session:search 缺少 q 或 q 为空白 → 400", async () => {
	const server = makeServer();
	const missing = await server.callApi({ type: "session:search" } as any);
	expect(missing.status).toBe(400);
	expect(((await missing.json()) as any).failure.code).toBe(
		"common.missingParam",
	);

	const blank = await server.callApi({ type: "session:search", q: "  " } as any);
	expect(blank.status).toBe(400);
});

test("没有注入 sessionSearch 服务时返回 501", async () => {
	const server = makeServer();
	const res = await server.callApi({ type: "session:search", q: "打包" } as any);
	expect(res.status).toBe(501);
});

// ===== service 层：排序与 ready 语义（API 层只验证响应透传）=====

function sessionEntity(id: string, lastActivity: number) {
	return {
		id,
		projectId: "p1",
		primaryAgent: "dev",
		title: id,
		createdAt: 1,
		lastActivity,
		piSessionFile: "",
	};
}

test("service.search：结果按会话 lastActivity 倒序，且排除 im- 会话", async () => {
	const dir = mkdtempSync(join(tmpdir(), "session-search-svc-"));
	try {
		const db = openSessionSearchDb(dir);
		for (const [sid, entry, ts] of [
			["s-a", "a1", 10],
			["s-b", "b1", 20],
			["im-x", "x1", 30],
		] as const) {
			db.run(
				"INSERT INTO session_messages (session_id, entry_id, role, ts, text) VALUES (?, ?, 'user', ?, '打包 内容')",
				[sid, entry, ts],
			);
			db.run(
				"INSERT INTO session_messages_fts (body, session_id, entry_id) VALUES (?, ?, ?)",
				[bigram("打包 内容"), sid, entry],
			);
		}
		const service = createSessionSearchService({
			waPiDir: dir,
			projectStore: {
				loadActive: async () => ({
					projects: [],
					sessions: [
						sessionEntity("s-a", 2),
						sessionEntity("s-b", 3),
						sessionEntity("im-x", 99),
					],
				}),
			} as any,
		});
		const r = await service.search("打包");
		expect(r.results.map((h) => h.sessionId)).toEqual(["s-b", "s-a"]);
	} finally {
		closeAllSessionSearchDbs();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("service：backfill 前 ready=false，完成后 ready=true", async () => {
	const dir = mkdtempSync(join(tmpdir(), "session-search-svc-"));
	try {
		const service = createSessionSearchService({
			waPiDir: dir,
			projectStore: {
				loadActive: async () => ({ projects: [], sessions: [] }),
				load: async () => ({ projects: [], sessions: [] }),
			} as any,
		});
		expect(service.isReady()).toBe(false);
		await service.backfill();
		expect(service.isReady()).toBe(true);
		const r = await service.search("打包");
		expect(r.ready).toBe(true);
	} finally {
		closeAllSessionSearchDbs();
		rmSync(dir, { recursive: true, force: true });
	}
});
