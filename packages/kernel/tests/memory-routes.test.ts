// 记忆 / 检索路由测试（任务 11）
//
// 分两层，都不启动完整 kernel（不调 startKernel，也不快照 WA_PI_DIR 到模块常量，
// 故无需进 scripts/test.ts 的 INTEGRATION_TESTS 串行组——与 bridge.test.ts 同款做法）：
// 1. 路由注册层：HttpRouter + 记录型 callApi，断言 HTTP 查询参数到 WS 事件的映射
// 2. 真实 WSServer（进程内，port 0）：HTTP → callApi → handle 分发 → MemoryStore → DAO
//    覆盖「空串参数归一为 undefined」与「UI projectId 解析为项目名」两条链路
import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WSClientEvent } from "@wa-pi/shared";
import { HttpRouter } from "../src/http-router";
import { registerMemoryRoutes } from "../src/routes/memory";
import { MemoryStore } from "../src/memory-store";
import { closeAllMemoryDbs, openMemoryDb } from "../src/memory/db";
import { CurationStore } from "../src/memory/curation/store";
import { listMemoryProjects } from "../src/memory/projects";
import { ConfigStore } from "../src/config-store";
import { ProjectStore } from "../src/project-store";
import { ProviderStore } from "../src/provider-store";
import { SkillManager } from "../src/skill-manager";
import { ExtensionManager } from "../src/extension-manager";
import { WSServer, type WSServerOpts } from "../src/ws-server";

const PROJECT_CWD = "/repos/my-app";
let tmpDir: string;

beforeEach(() => {
	tmpDir = mkdtempSync(join(tmpdir(), "memory-routes-"));
});

afterEach(() => {
	closeAllMemoryDbs();
	rmSync(tmpDir, { recursive: true, force: true });
});

/** 记录型 callApi：只记录事件、固定回 200 */
function makeRecordingRouter() {
	const seen: WSClientEvent[] = [];
	const r = new HttpRouter();
	registerMemoryRoutes(
		r,
		async (e) => {
			seen.push(e);
			return Response.json({ ok: true });
		},
		{ projectStore: {} as any },
	);
	return { r, seen };
}

// ===== 路由注册层：query → 事件映射 =====

test("GET /api/memories/search 全量参数映射为 memory:search 事件", async () => {
	const { r, seen } = makeRecordingRouter();
	const res = await r.handle(
		new Request(
			"http://x/api/memories/search?q=sqlite&scope=global&kind=knowledge&projectId=p1&limit=3&includeArchived=true",
		),
	);
	expect(res!.status).toBe(200);
	expect(seen).toEqual([
		{
			type: "memory:search",
			query: "sqlite",
			scope: "global",
			kind: "knowledge",
			projectId: "p1",
			limit: 3,
			includeArchived: true,
			archivedOnly: false,
		},
	]);
});

test("GET /api/memories/search 缺参 → 空串 + limit 10 + includeArchived false", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(new Request("http://x/api/memories/search"));
	expect(seen).toEqual([
		{
			type: "memory:search",
			query: "",
			scope: "",
			kind: "",
			projectId: "",
			limit: 10,
			includeArchived: false,
			archivedOnly: false,
		},
	]);
});

test("GET /api/memories/search 非法 limit 回落到默认 10", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(new Request("http://x/api/memories/search?q=a&limit=abc"));
	expect((seen[0] as any).limit).toBe(10);

	seen.length = 0;
	await r.handle(new Request("http://x/api/memories/search?q=a&limit=0"));
	expect((seen[0] as any).limit).toBe(10);
});

test("GET /api/memories/search 的 archivedOnly 参数映射为事件字段", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(
		new Request("http://x/api/memories/search?q=sqlite&archivedOnly=true"),
	);
	expect((seen[0] as any).archivedOnly).toBe(true);
	// 未传该参数时恒为 false（与 includeArchived 同风格）
	seen.length = 0;
	await r.handle(new Request("http://x/api/memories/search?q=sqlite"));
	expect((seen[0] as any).archivedOnly).toBe(false);
});

// ===== 分页分支（任务 5）：带正整数 limit 即 memory:list:page =====

test("GET /api/memories?limit=50 走 memory:list:page 且参数透传", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(
		new Request(
			"http://x/api/memories?limit=50&scope=project&projectId=p1&tab=archived&kind=knowledge&since=1000&until=2000&offset=50",
		),
	);
	expect(seen).toEqual([
		{
			type: "memory:list:page",
			scope: "project",
			projectId: "p1",
			tab: "archived",
			kind: "knowledge",
			since: 1000,
			until: 2000,
			offset: 50,
			limit: 50,
		},
	]);
});

test("GET /api/memories 无 limit 保持旧 memory:list 行为", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(new Request("http://x/api/memories?projectId=abc"));
	expect(seen).toEqual([{ type: "memory:list", projectId: "abc" }]);
});

test("GET /api/memories limit 非法（0/负/非整数/abc）回落旧 memory:list", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(new Request("http://x/api/memories?limit=0"));
	await r.handle(new Request("http://x/api/memories?limit=-2"));
	await r.handle(new Request("http://x/api/memories?limit=2.5"));
	await r.handle(new Request("http://x/api/memories?limit=abc"));
	expect(seen.map((e) => (e as any).type)).toEqual([
		"memory:list",
		"memory:list",
		"memory:list",
		"memory:list",
	]);
});

test("GET /api/memories 分页参数非法值回落（since=abc → undefined）", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(
		new Request("http://x/api/memories?limit=50&since=abc&offset=-3"),
	);
	// 非法 since/offset 不进事件（undefined → 分发/store 层视为未设）；tab/scope 缺省
	expect((seen[0] as any).since).toBeUndefined();
	expect((seen[0] as any).offset).toBeUndefined();
	expect((seen[0] as any).tab).toBe("active");
	expect((seen[0] as any).scope).toBe("global");
});

test("GET /api/memories/search 透传 since/until/offset", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(
		new Request(
			"http://x/api/memories/search?q=hi&since=100&until=200&offset=10&limit=5",
		),
	);
	expect((seen[0] as any).since).toBe(100);
	expect((seen[0] as any).until).toBe(200);
	expect((seen[0] as any).offset).toBe(10);
	// 非法值回落 undefined：不污染时间窗与偏移
	seen.length = 0;
	await r.handle(
		new Request(
			"http://x/api/memories/search?q=hi&since=abc&until=-5&offset=1.5",
		),
	);
	expect((seen[0] as any).since).toBeUndefined();
	expect((seen[0] as any).until).toBeUndefined();
	expect((seen[0] as any).offset).toBeUndefined();
});

test("PUT /api/memories/config 白名单透传 semanticEnabled / policyEnabled", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(
		new Request("http://x/api/memories/config", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				reviewEnabled: false,
				memoryPolicyStyle: "compact",
				semanticEnabled: false,
				policyEnabled: false,
			}),
		}),
	);
	expect(seen).toEqual([
		{
			type: "memory:config:set",
			reviewEnabled: false,
			memoryPolicyStyle: "compact",
			semanticEnabled: false,
			policyEnabled: false,
		},
	]);
});

test("PUT /api/memories/config 透传 summaryWindowDays", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(
		new Request("http://x/api/memories/config", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ summaryWindowDays: 14 }),
		}),
	);
	expect(seen).toHaveLength(1);
	expect((seen[0] as any).summaryWindowDays).toBe(14);
});

test("既有记忆路由未被改动：list / purge 仍映射原事件", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(new Request("http://x/api/memories?projectId=p1"));
	await r.handle(
		new Request("http://x/api/memories/abc?projectId=p1", { method: "DELETE" }),
	);
	expect(seen).toEqual([
		{ type: "memory:list", projectId: "p1" },
		{ type: "memory:purge", projectId: "p1", entryId: "abc" },
	]);
});

// ===== 真实 WSServer：分发层 =====

/** 起最小 WSServer（内存记忆库落在 tmpDir），返回端口与停止函数；curationService 可注入 fake */
async function startTestServer(curationService?: WSServerOpts["curationService"]) {
	const projectFile = join(tmpDir, "projects.json");
	writeFileSync(
		projectFile,
		JSON.stringify({
			projects: [
				{ id: "p1", name: "test", cwd: PROJECT_CWD, createdAt: Date.now() },
			],
			sessions: [],
		}),
		"utf8",
	);
	const dataDir = join(tmpDir, "data");
	mkdirSync(dataDir, { recursive: true });
	const opts: WSServerOpts = {
		configStore: new ConfigStore(join(tmpDir, "config")),
		projectStore: new ProjectStore(projectFile),
		providerStore: new ProviderStore(join(tmpDir, "providers.json")),
		skillManager: new SkillManager(join(tmpDir, "skills")),
		extensionManager: new ExtensionManager(dataDir),
		memoryStore: new MemoryStore({
			waPiDir: tmpDir,
			projectStore: new ProjectStore(projectFile),
		}),
		dataDir,
		agentManager: { disposeAll: async () => {}, markAllDirty: () => {} } as any,
		channelManager: null,
		...(curationService ? { curationService } : {}),
		port: 0,
	};
	const server = new WSServer(opts);
	await server.start();
	return { server, port: server.actualPort };
}

async function seedViaApi(port: number, body: Record<string, unknown>) {
	const res = await fetch(`http://127.0.0.1:${port}/api/memories`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(200);
}

test("GET /api/memories/search：空串 scope 归一为 undefined，跨作用域命中", async () => {
	const { server, port } = await startTestServer();
	try {
		await seedViaApi(port, { scope: "global", text: "sqlite 全局索引优化" });
		await seedViaApi(port, {
			scope: "project",
			projectId: "p1",
			text: "sqlite 项目索引优化",
		});

		// scope 显式传空串：若原样下传，DAO 会按 scope='' 过滤 → 0 结果
		const res = await fetch(
			`http://127.0.0.1:${port}/api/memories/search?q=sqlite&scope=&kind=&projectId=&limit=&includeArchived=`,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as any;
		expect(body.type).toBe("memory:search");
		expect(body.results.map((r: any) => r.title).sort()).toEqual(
			["sqlite 全局索引优化", "sqlite 项目索引优化"].sort(),
		);
		expect(body.results.every((r: any) => typeof r.score === "number")).toBe(
			true,
		);
		const scopes = body.results.map((r: any) => r.scope).sort();
		expect(scopes).toEqual(["global", "project"]);
		// 归档标记与 updatedAt 均为 UI 可直接渲染的值
		expect(body.results.every((r: any) => r.archived === false)).toBe(true);
		expect(body.results.every((r: any) => r.updatedAt.includes("T"))).toBe(true);
	} finally {
		await server.stop();
	}
});

test("GET /api/memories/search：archivedOnly=true 只返回归档条目", async () => {
	const { server, port } = await startTestServer();
	try {
		await seedViaApi(port, { scope: "global", text: "zebraarch 未归档" });
		await seedViaApi(port, { scope: "global", text: "zebraarch 已归档" });

		const listed = (await (
			await fetch(`http://127.0.0.1:${port}/api/memories`)
		).json()) as any;
		const target = listed.memories.find((m: any) =>
			m.text.includes("已归档"),
		);
		const archiveRes = await fetch(
			`http://127.0.0.1:${port}/api/memories/archive`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ projectId: "", entryId: target.id }),
			},
		);
		expect(archiveRes.status).toBe(200);

		const res = await fetch(
			`http://127.0.0.1:${port}/api/memories/search?q=zebraarch&archivedOnly=true`,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as any;
		expect(body.type).toBe("memory:search");
		expect(body.results).toHaveLength(1);
		expect(body.results[0].title).toContain("已归档");
		expect(body.results[0].archived).toBe(true);
		expect(body.totalMatched).toBe(1);
	} finally {
		await server.stop();
	}
});

test("GET /api/memories/search：会话摘要参与命中并带 sourceType（统一混合检索）", async () => {
	const { server, port } = await startTestServer();
	try {
		await seedViaApi(port, { scope: "global", text: "sqlite 全局索引优化" });
		// 直接往同一记忆库种一条全局会话摘要（HTTP 链路外无会话写入入口）
		const mdb = openMemoryDb(tmpDir);
		mdb.run(
			`INSERT INTO memory_sessions (session_id, source_type, source_ref, project_id, status, raw_memory, session_summary, keywords, usage_count, created_at, updated_at)
			 VALUES ('sess-routes', 'session', '', NULL, 'extracted', '', 'sqlite 会话纪要', '', 0, ?, ?)`,
			[Date.now(), Date.now()],
		);

		const res = await fetch(`http://127.0.0.1:${port}/api/memories/search?q=sqlite`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as any;
		expect(body.type).toBe("memory:search");
		expect(body.results.map((r: any) => r.sourceType).sort()).toEqual([
			"knowledge",
			"session",
		]);
		expect(
			body.results.find((r: any) => r.sourceType === "session").kind,
		).toBe("execution");
		expect(body.totalMatched).toBe(2);
	} finally {
		await server.stop();
	}
});

test("GET /api/memories/search：UI projectId 解析为项目名后过滤", async () => {
	const { server, port } = await startTestServer();
	try {
		await seedViaApi(port, { scope: "global", text: "sqlite 全局索引优化" });
		await seedViaApi(port, {
			scope: "project",
			projectId: "p1",
			text: "sqlite 项目索引优化",
		});

		const res = await fetch(
			`http://127.0.0.1:${port}/api/memories/search?q=sqlite&scope=project&projectId=p1`,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as any;
		expect(body.results).toHaveLength(1);
		expect(body.results[0].scope).toBe("project");
		// v2：返回的是项目登记 id（不是 cwd basename），登记项的 label 才是项目名
		const project = listMemoryProjects(openMemoryDb(tmpDir)).find(
			(p) => p.id === body.results[0].projectId,
		);
		expect(project?.label).toBe("my-app");
	} finally {
		await server.stop();
	}
});

test("GET /api/memories/search：project 作用域下无法解析 projectId → 400 + 错误码", async () => {
	const { server, port } = await startTestServer();
	try {
		const res = await fetch(
			`http://127.0.0.1:${port}/api/memories/search?q=sqlite&scope=project&projectId=nope`,
		);
		expect(res.status).toBe(400);
		const body = (await res.json()) as any;
		expect(body.error).toBeTruthy();
		expect(body.code).toBe("project.notFound");
	} finally {
		await server.stop();
	}
});

test("GET /api/memories/search：totalMatched 是未截断的真实命中总数（与 results.length 不同）", async () => {
	const { server, port } = await startTestServer();
	try {
		for (const s of ["一", "二", "三"]) {
			await seedViaApi(port, { scope: "global", text: `pagination 样本 ${s}` });
		}

		const res = await fetch(
			`http://127.0.0.1:${port}/api/memories/search?q=pagination&limit=1`,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as any;
		expect(body.type).toBe("memory:search");
		expect(body.results).toHaveLength(1);
		expect(body.totalMatched).toBe(3);
	} finally {
		await server.stop();
	}
});

test("GET /api/memories/search：未传 scope 不再限定项目（给了 projectId 也仍是跨域）", async () => {
	const { server, port } = await startTestServer();
	try {
		await seedViaApi(port, { scope: "global", text: "sqlite 全局索引优化" });
		await seedViaApi(port, {
			scope: "project",
			projectId: "p1",
			text: "sqlite 项目索引优化",
		});

		// 不传 scope + 传了可解析的 projectId：仍是跨域检索（spec §5），全局条目不得被排除
		const res = await fetch(
			`http://127.0.0.1:${port}/api/memories/search?q=sqlite&projectId=p1`,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as any;
		expect(body.results.map((r: any) => r.scope).sort()).toEqual([
			"global",
			"project",
		]);
		expect(body.totalMatched).toBe(2);
	} finally {
		await server.stop();
	}
});

test("GET /api/memories/search：未传 scope 但 projectId 解析不到 → 400 + project.notFound", async () => {
	const { server, port } = await startTestServer();
	try {
		await seedViaApi(port, { scope: "global", text: "sqlite 全局索引优化" });

		const res = await fetch(
			`http://127.0.0.1:${port}/api/memories/search?q=sqlite&projectId=nope`,
		);
		expect(res.status).toBe(400);
		const body = (await res.json()) as any;
		expect(body.code).toBe("project.notFound");
	} finally {
		await server.stop();
	}
});

test("GET /api/memories?limit=2：走 memory:list:page 全链路，返回 entries/hasMore/counts", async () => {
	const { server, port } = await startTestServer();
	try {
		for (const s of ["一", "二", "三"]) {
			await seedViaApi(port, { scope: "global", text: `分页样本 ${s}` });
		}

		const res = await fetch(`http://127.0.0.1:${port}/api/memories?limit=2`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as any;
		expect(body.type).toBe("memory:list:page");
		expect(body.entries).toHaveLength(2);
		// limit=2 < 总数 3：还有下一页
		expect(body.hasMore).toBe(true);
		// 徽标口径计数：不带 kind/时间窗的全量总数（active 与 archived 各自）
		expect(body.counts).toEqual({ active: 3, archived: 0 });
	} finally {
		await server.stop();
	}
});

test("PUT /api/memories/config：semanticEnabled 经分发层落盘，GET 读回", async () => {
	const { server, port } = await startTestServer();
	try {
		const put = await fetch(`http://127.0.0.1:${port}/api/memories/config`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ semanticEnabled: false }),
		});
		expect(put.status).toBe(200);

		const res = await fetch(`http://127.0.0.1:${port}/api/memories/config`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as any;
		expect(body.type).toBe("memory:config");
		// 真实落盘到 hermes-memory-config.json；未提及的字段用默认值补齐
		expect(body.config.semanticEnabled).toBe(false);
		expect(body.config.reviewEnabled).toBe(true);
	} finally {
		await server.stop();
	}
});

// ===== 记忆整理（内置任务）路由（任务 9）：HTTP → 事件映射 =====

test("GET /api/memories/docs 映射 memory:docs:get（projectId 空串归一 undefined）", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(new Request("http://x/api/memories/docs?projectId=p1"));
	expect(seen).toEqual([{ type: "memory:docs:get", projectId: "p1" }]);
	seen.length = 0;
	await r.handle(new Request("http://x/api/memories/docs"));
	expect(seen).toEqual([{ type: "memory:docs:get" }]);
	expect((seen[0] as any).projectId).toBeUndefined();
});

test("PUT /api/memories/docs/notes 映射 memory:notes:set（scope/projectId/content）", async () => {
	const { r, seen } = makeRecordingRouter();
	const res = await r.handle(
		new Request("http://x/api/memories/docs/notes", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ scope: "project", projectId: "p1", content: "用户备注" }),
		}),
	);
	expect(res!.status).toBe(200);
	expect(seen).toEqual([
		{ type: "memory:notes:set", scope: "project", projectId: "p1", content: "用户备注" },
	]);
});

test("GET /api/memories/timeline 映射 memory:timeline:list（limit/offset 非法回落 undefined）", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(
		new Request("http://x/api/memories/timeline?projectId=p1&limit=5&offset=10"),
	);
	expect(seen).toEqual([
		{ type: "memory:timeline:list", projectId: "p1", limit: 5, offset: 10 },
	]);
	seen.length = 0;
	await r.handle(
		new Request("http://x/api/memories/timeline?projectId=&limit=abc&offset=-1"),
	);
	expect(seen).toEqual([{ type: "memory:timeline:list" }]);
	expect((seen[0] as any).projectId).toBeUndefined();
});

test("GET /api/memories/curation/status 映射 memory:curation:status:get", async () => {
	const { r, seen } = makeRecordingRouter();
	const res = await r.handle(
		new Request("http://x/api/memories/curation/status"),
	);
	expect(res!.status).toBe(200);
	expect(seen).toEqual([{ type: "memory:curation:status:get" }]);
});

test("POST /api/memories/curation/pause 映射 memory:curation:pause（body.paused 白名单透传）", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(
		new Request("http://x/api/memories/curation/pause", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ paused: true }),
		}),
	);
	expect(seen).toEqual([{ type: "memory:curation:pause", paused: true }]);
});

test("PUT /api/memories/curation/model 映射 memory:curation:model:set（model 可为 null）", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(
		new Request("http://x/api/memories/curation/model", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "prov/m1" }),
		}),
	);
	expect(seen).toEqual([{ type: "memory:curation:model:set", model: "prov/m1" }]);
	seen.length = 0;
	await r.handle(
		new Request("http://x/api/memories/curation/model", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: null }),
		}),
	);
	expect(seen).toEqual([{ type: "memory:curation:model:set", model: null }]);
});

test("POST /api/memories/curation/run 映射 memory:curation:run", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(
		new Request("http://x/api/memories/curation/run", { method: "POST" }),
	);
	expect(seen).toEqual([{ type: "memory:curation:run" }]);
});

test("POST /api/memories/curation/run 透传 group / projectId（指定生成组）", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(
		new Request("http://x/api/memories/curation/run", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ group: "global" }),
		}),
	);
	await r.handle(
		new Request("http://x/api/memories/curation/run", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ group: "project", projectId: "p1" }),
		}),
	);
	expect(seen).toEqual([
		{ type: "memory:curation:run", group: "global" },
		{ type: "memory:curation:run", group: "project", projectId: "p1" },
	]);
});

test("GET /api/memories/curation/runs 映射 memory:curation:runs:list（limit 非法回落 20）", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(new Request("http://x/api/memories/curation/runs?limit=3"));
	expect(seen).toEqual([{ type: "memory:curation:runs:list", limit: 3 }]);
	seen.length = 0;
	await r.handle(new Request("http://x/api/memories/curation/runs"));
	expect(seen).toEqual([{ type: "memory:curation:runs:list", limit: 20 }]);
});

test("GET /api/memories/curation/revisions 映射 memory:curation:revisions:list（分页：缺省 limit 20；offset 正整数透传）", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(new Request("http://x/api/memories/curation/revisions"));
	expect(seen).toEqual([{ type: "memory:curation:revisions:list", limit: 20 }]);
	seen.length = 0;
	await r.handle(new Request("http://x/api/memories/curation/revisions?offset=20&limit=5"));
	expect(seen).toEqual([{ type: "memory:curation:revisions:list", offset: 20, limit: 5 }]);
	seen.length = 0;
	// 非法值回落：limit 非正整数 → 20；offset 非正整数 → 不传（分发层按 0）
	await r.handle(new Request("http://x/api/memories/curation/revisions?offset=-1&limit=abc"));
	expect(seen).toEqual([{ type: "memory:curation:revisions:list", limit: 20 }]);
});

test("POST /api/memories/curation/revisions/:id/rollback 映射 memory:curation:revision:rollback", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(
		new Request("http://x/api/memories/curation/revisions/rev-1/rollback", {
			method: "POST",
		}),
	);
	expect(seen).toEqual([
		{ type: "memory:curation:revision:rollback", revisionId: "rev-1" },
	]);
});

test("DELETE /api/memories/curation → 405 builtinUndeletable（先于 /:id 匹配，不进 callApi）", async () => {
	const { r, seen } = makeRecordingRouter();
	const res = await r.handle(
		new Request("http://x/api/memories/curation", { method: "DELETE" }),
	);
	expect(res).toBeTruthy();
	expect(res!.status).toBe(405);
	const body = (await res!.json()) as any;
	expect(body.code).toBe("memory.curation.builtinUndeletable");
	// 内置任务删除入口直接在路由层拒绝：不产生任何 WS 事件（不会误触 memory:purge）
	expect(seen).toEqual([]);
});

test("DELETE /api/memories/curation/:child 子路径同样 405 拒绝", async () => {
	const { r, seen } = makeRecordingRouter();
	const res = await r.handle(
		new Request("http://x/api/memories/curation/runs", { method: "DELETE" }),
	);
	expect(res!.status).toBe(405);
	expect(seen).toEqual([]);
});

test("GET /api/memories：列表仍返回全局 + 当前项目（DB 后端）", async () => {
	const { server, port } = await startTestServer();
	try {
		await seedViaApi(port, { scope: "global", text: "全局记忆" });
		await seedViaApi(port, {
			scope: "project",
			projectId: "p1",
			text: "项目记忆",
		});

		const res = await fetch(`http://127.0.0.1:${port}/api/memories?projectId=p1`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as any;
		expect(body.type).toBe("memory:list");
		expect(body.memories.map((m: any) => m.text).sort()).toEqual([
			"全局记忆",
			"项目记忆",
		]);
		expect(body.memories.every((m: any) => /^[0-9a-f-]{36}$/.test(m.id))).toBe(
			true,
		);
		expect(body.archived).toEqual([]);
	} finally {
		await server.stop();
	}
});

test("未注入 curationService：curation 接口降级 501（记忆库未注册场景）", async () => {
	const { server, port } = await startTestServer();
	try {
		const res = await fetch(
			`http://127.0.0.1:${port}/api/memories/curation/status`,
		);
		expect(res.status).toBe(501);
	} finally {
		await server.stop();
	}
});

test("注入 fake curationService：REST 全端点分发到 service 方法并回传结果", async () => {
	const calls: string[] = [];
	const fake = {
		id: "memory-curation",
		getStatus: async () => {
			calls.push("getStatus");
			return {
				paused: false,
				model: null,
				resolvedModel: null,
				lastScanAt: null,
				nextScanAt: null,
				lastSuccessAt: null,
				consecutiveFailures: 0,
				lastError: null,
				prompts: { version: "v1", extraction: "e", consolidation: "c" },
			};
		},
		setPaused: async (p: boolean) => {
			calls.push(`setPaused:${p}`);
		},
		setModel: async (m: string | null) => {
			calls.push(`setModel:${m}`);
		},
		runNow: async (trigger: string) => {
			calls.push(`runNow:${trigger}`);
			return { id: "run-1", trigger, status: "skipped" };
		},
		listRuns: async (limit?: number) => {
			calls.push(`listRuns:${limit}`);
			return [];
		},
		listRevisionsPage: async (opts: { offset?: number; limit?: number }) => {
			calls.push("listRevisions");
			// 回传分发层归一后的分页参数，供用例断言透传
			return { revisions: [], total: 0, offset: opts.offset ?? 0, limit: opts.limit ?? 20 };
		},
		rollback: async (revisionId: string) => {
			calls.push(`rollback:${revisionId}`);
			return "new-rev-id";
		},
		getDocs: async (projectId?: string) => {
			calls.push(`getDocs:${projectId ?? ""}`);
			return {
				global: { profile: "", notes: "", profileCreatedAt: null, profileUpdatedAt: null },
				project: null,
			};
		},
		setNotes: async (
			scope: string,
			projectId: string | undefined,
			content: string,
		) => {
			calls.push(`setNotes:${scope}:${projectId ?? ""}:${content}`);
		},
		listTimeline: async (projectId?: string, limit?: number, offset?: number) => {
			calls.push(`listTimeline:${projectId ?? ""}:${limit}:${offset}`);
			return { items: [], hasMore: false };
		},
	};
	const { server, port } = await startTestServer(fake as any);
	const base = `http://127.0.0.1:${port}/api/memories`;
	try {
		const json = (r: Response) => r.json();
		const post = (path: string, body?: unknown) =>
			fetch(`${base}${path}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			});
		const put = (path: string, body: unknown) =>
			fetch(`${base}${path}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});

		let res = await fetch(`${base}/curation/status`);
		expect(res.status).toBe(200);
		let body: any = await json(res);
		expect(body.type).toBe("memory:curation:status:get");
		expect(body.status.paused).toBe(false);

		res = await post("/curation/pause", { paused: true });
		expect(res.status).toBe(200);
		body = await json(res);
		expect(body.type).toBe("memory:curation:pause");
		expect(body.paused).toBe(true);

		res = await put("/curation/model", { model: "prov/m1" });
		expect(res.status).toBe(200);
		body = await json(res);
		expect(body.type).toBe("memory:curation:model:set");
		expect(body.model).toBe("prov/m1");

		res = await post("/curation/run");
		expect(res.status).toBe(200);
		body = await json(res);
		expect(body.type).toBe("memory:curation:run");
		expect(body.run.id).toBe("run-1");

		res = await fetch(`${base}/curation/runs?limit=3`);
		expect(res.status).toBe(200);
		body = await json(res);
		expect(body.type).toBe("memory:curation:runs:list");
		expect(body.runs).toEqual([]);

		res = await fetch(`${base}/curation/revisions?offset=40&limit=5`);
		expect(res.status).toBe(200);
		body = await json(res);
		expect(body.type).toBe("memory:curation:revisions:list");
		expect(body.revisions).toEqual([]);
		expect(body.total).toBe(0);
		expect(body.offset).toBe(40);
		expect(body.limit).toBe(5);

		res = await post("/curation/revisions/rev-9/rollback");
		expect(res.status).toBe(200);
		body = await json(res);
		expect(body.type).toBe("memory:curation:revision:rollback");
		expect(body.revisionId).toBe("new-rev-id");

		res = await fetch(`${base}/docs?projectId=p1`);
		expect(res.status).toBe(200);
		body = await json(res);
		expect(body.type).toBe("memory:docs:get");
		expect(body.docs).toEqual({
			global: { profile: "", notes: "", profileCreatedAt: null, profileUpdatedAt: null },
			project: null,
		});

		res = await put("/docs/notes", { scope: "global", content: "备注甲" });
		expect(res.status).toBe(200);
		body = await json(res);
		expect(body.type).toBe("memory:notes:set");
		expect(body.ok).toBe(true);

		res = await fetch(`${base}/timeline?projectId=p1&limit=2&offset=4`);
		expect(res.status).toBe(200);
		body = await json(res);
		expect(body.type).toBe("memory:timeline:list");
		expect(body.items).toEqual([]);
		expect(body.hasMore).toBe(false);

		expect(calls).toEqual([
			"getStatus",
			"setPaused:true",
			"setModel:prov/m1",
			"runNow:manual",
			"listRuns:3",
			"listRevisions",
			"rollback:rev-9",
			"getDocs:p1",
			"setNotes:global::备注甲",
			"listTimeline:p1:2:4",
		]);
	} finally {
		await server.stop();
	}
});

test("GET /api/memories/curation/revisions/:id 映射 memory:curation:revision:get（先于 /:id 匹配）", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(new Request("http://x/api/memories/curation/revisions/rev-1"));
	expect(seen).toEqual([{ type: "memory:curation:revision:get", revisionId: "rev-1" }]);
});

test("POST /api/memories/docs/reset 映射 memory:docs:reset（scope / projectId 透传）", async () => {
	const { r, seen } = makeRecordingRouter();
	await r.handle(
		new Request("http://x/api/memories/docs/reset", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ scope: "project", projectId: "proj-1" }),
		}),
	);
	expect(seen).toEqual([{ type: "memory:docs:reset", scope: "project", projectId: "proj-1" }]);
});
