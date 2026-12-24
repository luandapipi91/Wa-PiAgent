// 内置记忆整理任务服务（MemoryCurationService）单测。
// 2026-12-24 方案：窗口内零散条目按 scope/project_id 分组 → 每组一次模型调用产出摘要文本 → 落 memory_docs。
// 全注入 fake（fake model runner / 真实 ProjectStore 临时文件），不碰真实模型与网络。
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_SQL } from "../src/memory/schema";
import { CurationStore } from "../src/memory/curation/store";
import { MemoryCurationService } from "../src/memory/curation/service";
import { ProjectStore } from "../src/project-store";
import { CurationModelCallError, type CurationModelRequest } from "../src/memory/curation/model";
import { SUMMARY_PROMPT } from "../src/memory/curation/prompts";

const HOUR = 60 * 60 * 1000;
const DAY = 86_400_000;
/** 固定基准时刻（不取 Date.now()，避免与本机时钟耦合） */
const BASE_NOW = 1_800_000_000_000;

type ResponseItem = string | Error | ((req: CurationModelRequest) => string | Error);

/** 可编程 fake runner：按队列回响应（函数可按请求内容决定）；默认回「新摘要正文」 */
function makeFakeRunner() {
	const calls: CurationModelRequest[] = [];
	let concurrent = 0;
	const state = {
		calls,
		responses: [] as ResponseItem[],
		maxConcurrent: 0,
		async run(req: CurationModelRequest): Promise<{ text: string; tokensIn: number; tokensOut: number }> {
			calls.push(req);
			concurrent++;
			state.maxConcurrent = Math.max(state.maxConcurrent, concurrent);
			try {
				const item: ResponseItem = state.responses.length > 0 ? state.responses.shift()! : "新摘要正文";
				const resolved = typeof item === "function" ? item(req) : item;
				if (resolved instanceof Error) throw resolved;
				return { text: resolved, tokensIn: 100, tokensOut: 50 };
			} finally {
				concurrent--;
			}
		},
	};
	return state;
}

type ProviderFixture = {
	id: string;
	name: string;
	baseUrl: string;
	apiKey: string;
	api: string;
	models: Array<{ id: string; contextWindow: number; maxTokens: number }>;
};

const DEFAULT_PROVIDER: ProviderFixture = {
	id: "p1",
	name: "Prov",
	baseUrl: "https://x/v1",
	apiKey: "k",
	api: "openai-completions",
	models: [{ id: "m1", contextWindow: 128000, maxTokens: 4096 }],
};

/** 测试夹具：内存库 + 临时 projects.json + fake runner + 可推进时钟 + 可调窗口/模型上下文 */
async function makeHarness(opts?: { providers?: ProviderFixture[]; contextWindow?: number; windowDays?: number }) {
	const dir = mkdtempSync(join(tmpdir(), "wa-pi-curation-svc-"));
	const db = new Database(":memory:");
	db.run(SCHEMA_SQL);
	const store = new CurationStore(db);
	const projectStore = new ProjectStore(join(dir, "projects.json"));
	const fake = makeFakeRunner();
	let now = BASE_NOW;
	let windowDays = opts?.windowDays ?? 14;
	let providers: ProviderFixture[] = opts?.providers ?? [
		{ ...DEFAULT_PROVIDER, models: [{ id: "m1", contextWindow: opts?.contextWindow ?? 128000, maxTokens: 4096 }] },
	];
	const svc = new MemoryCurationService({
		db,
		projectStore,
		modelRunner: fake,
		loadProviders: async () => providers as never[],
		getSummaryWindowDays: async () => windowDays,
		now: () => now,
		scanIntervalMs: HOUR,
		startupDelayMs: 1000,
	});
	return {
		dir,
		db,
		store,
		svc,
		fake,
		projectStore,
		advance: (ms: number) => {
			now += ms;
		},
		nowRef: () => now,
		setWindowDays: (n: number) => {
			windowDays = n;
		},
		setContextWindow: (cw: number) => {
			providers = [{ ...DEFAULT_PROVIDER, models: [{ id: "m1", contextWindow: cw, maxTokens: 4096 }] }];
		},
	};
}

type Harness = Awaited<ReturnType<typeof makeHarness>>;

/** 直接 INSERT 一条零散条目（archived=0、invalidated_at NULL、origin=auto、locked=0） */
function seedEntry(
	h: Harness,
	e: {
		id: string;
		kind: "profile" | "knowledge" | "execution";
		scope: "global" | "project";
		projectId?: string | null;
		content: string;
		createdAt: number;
		title?: string;
		archived?: number;
		invalidatedAt?: number | null;
		updatedAt?: number;
	},
): void {
	const target = e.scope === "global" ? "user" : "memory";
	h.db.run(
		`INSERT INTO memories (id, kind, target, scope, project_id, content, title, tags, source, created_at, updated_at, archived, origin, locked, invalidated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, '[]', 'agent', ?, ?, ?, 'auto', 0, ?)`,
		[
			e.id,
			e.kind,
			target,
			e.scope,
			e.scope === "project" ? (e.projectId ?? null) : null,
			e.content,
			e.title ?? e.id,
			e.createdAt,
			e.updatedAt ?? e.createdAt,
			e.archived ?? 0,
			e.invalidatedAt ?? null,
		],
	);
}

/** 在 memory_projects 登记项目名（分组 label 用） */
function seedProject(h: Harness, id: string, label: string): void {
	h.db.run(
		"INSERT INTO memory_projects (id, path, label, created_at, last_seen_at) VALUES (?, NULL, ?, ?, ?)",
		[id, label, BASE_NOW, BASE_NOW],
	);
}

/** 写 projects.json 夹具（notes 等按 cwd 解析项目用） */
function seedProjectStore(h: Harness): void {
	writeFileSync(
		join(h.dir, "projects.json"),
		JSON.stringify({ projects: [{ id: "proj-1", name: "项目一", cwd: h.dir, createdAt: BASE_NOW }], sessions: [] }),
	);
}

async function registryIdOf(h: Harness): Promise<string> {
	const { resolveProjectKey } = await import("../src/memory/projects");
	return resolveProjectKey(h.db, h.dir, { defaultWorkspaceDir: h.dir })!;
}

function doc(h: Harness, key: string, content: string): void {
	h.store.upsertDoc({ docKey: key, scope: key.startsWith("project:") ? "project" : "global", projectId: key.startsWith("project:") ? key.split(":")[1] : null, content, model: null, promptVersion: null });
}

// ---- 1. 默认开启 + 只读提示词 ----

test("默认开启：新库 paused=false，getStatus 暴露冻结只读摘要提示词；存量空模型固化为首个 provider 首模型", async () => {
	const h = await makeHarness();
	const st = await h.svc.getStatus();
	expect(st.paused).toBe(false);
	expect(st.prompts.version).toBe("2026-12-24.5");
	expect(st.prompts.summary).toBe(SUMMARY_PROMPT);
	expect(Object.keys(st.prompts).sort()).toEqual(["summary", "version"]);
	expect(st.model).toBe("Prov/m1");
	expect(st.resolvedModel).toBe("Prov/m1");
	expect(h.store.getTaskState().curationModel).toBe("Prov/m1");
	expect(st.lastScanAt).toBeNull();
	expect(st.consecutiveFailures).toBe(0);
});

// ---- 2. 暂停跳过 / manual 可跑 / 恢复补跑 ----

test("暂停后 timer 返回 skipped 且不调用模型；manual 在暂停时仍可跑；恢复后 timer 补跑新条目", async () => {
	const h = await makeHarness();
	seedEntry(h, { id: "e1", kind: "profile", scope: "global", content: "偏好中文", createdAt: BASE_NOW - 1000 });
	await h.svc.setPaused(true);

	const skipped = await h.svc.runNow("timer");
	expect(skipped.status).toBe("skipped");
	expect(h.fake.calls.length).toBe(0);

	const manual = await h.svc.runNow("manual");
	expect(manual.status).toBe("ok");
	expect(h.store.getDoc("global:profile")?.content).toBe("新摘要正文");

	seedEntry(h, { id: "e2", kind: "profile", scope: "global", content: "偏好简洁回复", createdAt: BASE_NOW + 500 });
	await h.svc.setPaused(false);
	h.advance(HOUR);
	h.fake.responses.push("第二次摘要");
	const timer = await h.svc.runNow("timer");
	expect(timer.status).toBe("ok");
	expect(h.fake.calls.length).toBe(2);
	expect(h.fake.calls[1]!.user).toContain("偏好简洁回复");
});

// ---- 3. 模型配置 ----

test("setModel：指定模型生效；传 null / 空串拒绝（memory.curation.modelRequired）且原配置不变；无 provider 时 model 为 null", async () => {
	const h = await makeHarness();
	await h.svc.setModel("p/m");
	const st = await h.svc.getStatus();
	expect(st.model).toBe("p/m");
	expect(st.resolvedModel).toBe("p/m");
	await expect(h.svc.setModel(null)).rejects.toThrow("memory.curation.modelRequired");
	await expect(h.svc.setModel("")).rejects.toThrow("memory.curation.modelRequired");
	expect(h.store.getTaskState().curationModel).toBe("p/m");

	const h3 = await makeHarness({ providers: [] });
	const st3 = await h3.svc.getStatus();
	expect(st3.model).toBeNull();
	expect(st3.resolvedModel).toBeNull();
});

// ---- 4. 连续失败自动暂停 ----

test("连续 3 次运行失败：自动 paused=true、lastError 非空；无悬挂 running 残留", async () => {
	const h = await makeHarness();
	seedEntry(h, { id: "e1", kind: "profile", scope: "global", content: "x", createdAt: BASE_NOW - 1000 });

	h.fake.responses.push(new Error("boom-1"));
	const r1 = await h.svc.runNow("manual");
	expect(r1.status).toBe("failed");
	expect(r1.error).toContain("boom-1");

	h.advance(1000);
	h.fake.responses.push(new Error("boom-2"));
	const r2 = await h.svc.runNow("manual");
	expect(r2.status).toBe("failed");

	h.advance(1000);
	h.fake.responses.push(new Error("boom-3"));
	const r3 = await h.svc.runNow("manual");
	expect(r3.status).toBe("failed");

	const st = await h.svc.getStatus();
	expect(st.paused).toBe(true);
	expect(st.consecutiveFailures).toBe(3);
	expect(st.lastError).toContain("boom-3");
	const running = h.db.query("SELECT COUNT(*) AS n FROM memory_runs WHERE status = 'running'").get() as { n: number };
	expect(running.n).toBe(0);
	// 全部失败 → 不写修订、不落摘要
	expect(h.store.listRevisions()).toHaveLength(0);
	expect(h.store.getDoc("global:profile")).toBeNull();
});

// ---- 5. 单飞 ----

test("并发两次 runNow：第二次 skipped，模型调用不重入（单飞）", async () => {
	const h = await makeHarness();
	seedEntry(h, { id: "e1", kind: "profile", scope: "global", content: "x", createdAt: BASE_NOW - 1000 });
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const orig = h.fake.run.bind(h.fake);
	let inFlight = 0;
	let peak = 0;
	h.fake.run = async (req) => {
		inFlight++;
		peak = Math.max(peak, inFlight);
		try {
			await gate;
			return await orig(req);
		} finally {
			inFlight--;
		}
	};
	const p1 = h.svc.runNow("manual");
	await new Promise((r) => setTimeout(r, 20));
	const p2 = await h.svc.runNow("manual");
	expect(p2.status).toBe("skipped");
	release();
	const r1 = await p1;
	expect(r1.status).toBe("ok");
	expect(peak).toBe(1);
});

// ---- 6. 成功运行记录 ----

test("成功运行：memory_runs 一条 ok、lastSuccessAt/nextScanAt 更新、revision 产生", async () => {
	const h = await makeHarness();
	seedEntry(h, { id: "e1", kind: "profile", scope: "global", content: "x", createdAt: BASE_NOW - 1000 });
	const before = await h.svc.getStatus();
	expect(before.lastSuccessAt).toBeNull();

	const r = await h.svc.runNow("manual");
	expect(r.status).toBe("ok");
	expect(r.revisionId).toBeTruthy();
	expect(r.model).toBeTruthy();
	expect(r.promptVersion).toBe("2026-12-24.5");
	expect(r.tokensIn).toBeGreaterThan(0);

	const run = h.db.query("SELECT * FROM memory_runs WHERE id = ?").get(r.id) as any;
	expect(run.status).toBe("ok");
	expect(run.model).toBeTruthy();
	expect(run.prompt_version).toBeTruthy();
	expect(run.sessions_processed).toBe(1);
	expect(run.tokens_in).toBeGreaterThan(0);
	expect(run.revision_id).toBe(r.revisionId);

	const st = await h.svc.getStatus();
	expect(st.lastSuccessAt).toBe(h.nowRef());
	expect(st.consecutiveFailures).toBe(0);
	expect(st.lastError).toBeNull();
	expect(st.lastScanAt).toBe(h.nowRef());
	expect(st.nextScanAt).toBe(h.nowRef() + HOUR);
});

// ---- 7. start/stop 幂等 ----

test("start/stop 可重复调用且 stop 后清理定时器", async () => {
	const h = await makeHarness();
	h.svc.start();
	h.svc.start();
	h.svc.stop();
	h.svc.stop();
});

// ---- 8. getStatus 模型固化 / 解析缓存 ----

function makeCacheHarness(loadProviders: () => Promise<unknown[]>, nowRef: () => number) {
	const dir = mkdtempSync(join(tmpdir(), "wa-pi-curation-svc-cache-"));
	const db = new Database(":memory:");
	db.run(SCHEMA_SQL);
	const svc = new MemoryCurationService({
		db,
		projectStore: new ProjectStore(join(dir, "projects.json")),
		modelRunner: makeFakeRunner(),
		loadProviders: loadProviders as never,
		getSummaryWindowDays: async () => 7,
		now: nowRef,
	});
	return { dir, svc };
}

test("getStatus：存量空模型首次读取即固化并落库，之后不再读 providers；无 provider 时解析结果按 TTL 缓存", async () => {
	let now = BASE_NOW;
	const PROVIDER = {
		id: "p1",
		name: "Prov",
		baseUrl: "https://x/v1",
		apiKey: "k",
		api: "openai-completions",
		models: [{ id: "m1", contextWindow: 128000, maxTokens: 4096 }],
	};
	let providerLoads = 0;
	const h1 = makeCacheHarness(async () => {
		providerLoads++;
		return [PROVIDER];
	}, () => now);
	const st1 = await h1.svc.getStatus();
	expect(st1.model).toBe("Prov/m1");
	expect(providerLoads).toBe(1);
	now += 31 * 1000;
	expect((await h1.svc.getStatus()).model).toBe("Prov/m1");
	expect(providerLoads).toBe(1);
	await h1.svc.setModel("p1/m2");
	const st2 = await h1.svc.getStatus();
	expect(providerLoads).toBe(1);
	expect(st2.model).toBe("p1/m2");
	expect(st2.resolvedModel).toBe("p1/m2");
	rmSync(h1.dir, { recursive: true, force: true });

	let loads2 = 0;
	const h2 = makeCacheHarness(async () => {
		loads2++;
		return [];
	}, () => now);
	await h2.svc.getStatus();
	await h2.svc.getStatus();
	await h2.svc.getStatus();
	expect(loads2).toBe(1);
	now += 31 * 1000;
	const st3 = await h2.svc.getStatus();
	expect(loads2).toBe(2);
	expect(st3.model).toBeNull();
	expect(st3.resolvedModel).toBeNull();
	rmSync(h2.dir, { recursive: true, force: true });
});

test("模型调用失败但带用量：运行记录仍统计已消耗 token", async () => {
	const h = await makeHarness();
	try {
		seedEntry(h, { id: "e1", kind: "profile", scope: "global", content: "x", createdAt: BASE_NOW - 1000 });
		h.fake.responses.push(new CurationModelCallError("整理模型返回空输出（模型只返回了思考内容）", 321, 45));
		const run = await h.svc.runNow("manual");
		expect(run.status).toBe("failed");
		expect(run.tokensIn).toBe(321);
		expect(run.tokensOut).toBe(45);
		const row = h.db.query("SELECT tokens_in, tokens_out FROM memory_runs WHERE id=?").get(run.id) as any;
		expect(row.tokens_in).toBe(321);
		expect(row.tokens_out).toBe(45);
	} finally {
		h.db.close();
		rmSync(h.dir, { recursive: true, force: true });
	}
});

// ---- 用户备注字数上限 ----

test("setNotes：超过 800 字符拒绝（memory.notes.tooLong）且不落库；恰好 800 正常；全局与项目各自独立计算", async () => {
	const h = await makeHarness();
	seedProjectStore(h);
	const rid = await registryIdOf(h);
	await expect(h.svc.setNotes("global", undefined, "字".repeat(801))).rejects.toMatchObject({ code: "memory.notes.tooLong" });
	expect(h.store.getDoc("global:notes")).toBeNull();
	await h.svc.setNotes("global", undefined, "字".repeat(800));
	expect(h.store.getDoc("global:notes")!.content).toHaveLength(800);
	await expect(h.svc.setNotes("project", "proj-1", "字".repeat(801))).rejects.toMatchObject({ code: "memory.notes.tooLong" });
	await h.svc.setNotes("project", "proj-1", "项目".repeat(400));
	expect(h.store.getDoc(`project:${rid}:notes`)!.content).toHaveLength(800);
});

// ---- status 暴露 running ----

test("getStatus 暴露 running：运行中为 true（含定时触发的后台运行），结束后为 false", async () => {
	const h = await makeHarness();
	seedEntry(h, { id: "e1", kind: "profile", scope: "global", content: "x", createdAt: BASE_NOW - 1000 });
	expect((await h.svc.getStatus()).running).toBe(false);
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const orig = h.fake.run.bind(h.fake);
	h.fake.run = async (req) => {
		await gate;
		return orig(req);
	};
	const p = h.svc.runNow("timer");
	await new Promise((r) => setTimeout(r, 20));
	expect((await h.svc.getStatus()).running).toBe(true);
	release();
	await p;
	expect((await h.svc.getStatus()).running).toBe(false);
});

// ---- 2026-12-24 二次摘要方案：分组 / 失败 / 窗口空 / 明细 / 预算 ----

test("按项目分组：全局 3 条 profile + 项目 A 2 条 knowledge/execution + 项目 B 1 条 → 三组各自只含自己的条目", async () => {
	const h = await makeHarness();
	seedProject(h, "pa000001", "项目 A");
	seedProject(h, "pb000002", "项目 B");
	seedEntry(h, { id: "g1", kind: "profile", scope: "global", content: "g1", createdAt: BASE_NOW - 50 });
	seedEntry(h, { id: "g2", kind: "profile", scope: "global", content: "g2", createdAt: BASE_NOW - 40 });
	seedEntry(h, { id: "g3", kind: "profile", scope: "global", content: "g3", createdAt: BASE_NOW - 30 });
	seedEntry(h, { id: "a1", kind: "knowledge", scope: "project", projectId: "pa000001", content: "a1", createdAt: BASE_NOW - 20 });
	seedEntry(h, { id: "a2", kind: "execution", scope: "project", projectId: "pa000001", content: "a2", createdAt: BASE_NOW - 10 });
	seedEntry(h, { id: "b1", kind: "knowledge", scope: "project", projectId: "pb000002", content: "b1", createdAt: BASE_NOW - 5 });
	const { groups } = await (h.svc as any).collectSummaryGroups(BASE_NOW);
	expect(groups).toHaveLength(3);
	const g = groups.find((x: any) => x.docKey === "global:profile");
	expect(g.scope).toBe("global");
	expect(g.label).toBe("全局");
	expect(g.entries.map((e: any) => e.id).sort()).toEqual(["g1", "g2", "g3"]);
	expect(g.entries.every((e: any) => e.kind === "profile")).toBe(true);
	const a = groups.find((x: any) => x.docKey === "project:pa000001:summary");
	expect(a.label).toBe("项目 A");
	expect(a.entries.map((e: any) => e.id).sort()).toEqual(["a1", "a2"]);
	const b = groups.find((x: any) => x.docKey === "project:pb000002:summary");
	expect(b.label).toBe("项目 B");
	expect(b.entries.map((e: any) => e.id).sort()).toEqual(["b1"]);
});

test("窗口过滤（默认 14 天）：13 天前的条目进组、15 天前的不进组；归档/失效的条目不进组", async () => {
	const h = await makeHarness();
	seedEntry(h, { id: "in-window", kind: "profile", scope: "global", content: "x", createdAt: BASE_NOW - 13 * DAY });
	seedEntry(h, { id: "too-old", kind: "profile", scope: "global", content: "x", createdAt: BASE_NOW - 15 * DAY });
	seedEntry(h, { id: "archived", kind: "profile", scope: "global", content: "x", createdAt: BASE_NOW - DAY, archived: 1 });
	seedEntry(h, { id: "invalid", kind: "profile", scope: "global", content: "x", createdAt: BASE_NOW - DAY, invalidatedAt: BASE_NOW - 100 });
	const { groups } = await (h.svc as any).collectSummaryGroups(BASE_NOW);
	const ids = groups.flatMap((g: any) => g.entries.map((e: any) => e.id));
	expect(ids).toEqual(["in-window"]);
});

test("运行：两组 ok 落库、一组模型失败 → run ok，失败组不落库且记 failed；全局/项目摘要正文 = 模型输出", async () => {
	const h = await makeHarness();
	seedProject(h, "pa000001", "项目 A");
	seedProject(h, "pb000002", "项目 B");
	seedEntry(h, { id: "g1", kind: "profile", scope: "global", content: "全局条目", createdAt: BASE_NOW - 100 });
	seedEntry(h, { id: "a1", kind: "knowledge", scope: "project", projectId: "pa000001", content: "A 条目", createdAt: BASE_NOW - 90 });
	seedEntry(h, { id: "b1", kind: "knowledge", scope: "project", projectId: "pb000002", content: "B 条目", createdAt: BASE_NOW - 80 });
	const responder = (req: CurationModelRequest) => {
		if (req.user.includes("摘要对象：项目 B")) return new Error("boom-B");
		if (req.user.includes("摘要对象：项目 A")) return "项目 A 的新摘要";
		return "全局新摘要";
	};
	h.fake.responses.push(responder, responder, responder);
	const r = await h.svc.runNow("manual");
	expect(r.status).toBe("ok");
	expect(h.store.getDoc("global:profile")?.content).toBe("全局新摘要");
	expect(h.store.getDoc("project:pa000001:summary")?.content).toBe("项目 A 的新摘要");
	expect(h.store.getDoc("project:pb000002:summary")).toBeNull();
	expect(r.detail!.summaries).toHaveLength(2);
	expect(r.detail!.failed).toHaveLength(1);
	expect(r.detail!.failed[0]!.docKey).toBe("project:pb000002:summary");
	expect(r.detail!.failed[0]!.error).toContain("boom-B");
	expect(h.store.listRevisions()).toHaveLength(1);
});

test("指定生成组：group=global 只调模型生成全局摘要，项目组不动", async () => {
	const h = await makeHarness();
	seedProjectStore(h);
	const rid = await registryIdOf(h);
	seedProject(h, "pb000002", "项目 B");
	seedEntry(h, { id: "g1", kind: "profile", scope: "global", content: "全局条目", createdAt: BASE_NOW - 100 });
	seedEntry(h, { id: "a1", kind: "knowledge", scope: "project", projectId: rid, content: "项目一 A", createdAt: BASE_NOW - 90 });
	seedEntry(h, { id: "b1", kind: "knowledge", scope: "project", projectId: "pb000002", content: "项目 B 条目", createdAt: BASE_NOW - 80 });
	h.fake.responses.push("全局新摘要");
	const r = await h.svc.runNow("manual", { group: "global" });
	expect(r.status).toBe("ok");
	expect(h.fake.calls).toHaveLength(1);
	expect(h.fake.calls[0]!.user).toContain("摘要对象：全局");
	expect(h.store.getDoc("global:profile")?.content).toBe("全局新摘要");
	expect(h.store.getDoc(`project:${rid}:summary`)).toBeNull();
	expect(h.store.getDoc("project:pb000002:summary")).toBeNull();
	expect(r.detail!.summaries.map((s) => s.docKey)).toEqual(["global:profile"]);
});

test("指定生成组：group=project + projectId 只生成该项目摘要（projectId 为 UI 项目 id，经登记映射）", async () => {
	const h = await makeHarness();
	seedProjectStore(h);
	const rid = await registryIdOf(h);
	seedProject(h, "pb000002", "项目 B");
	seedEntry(h, { id: "g1", kind: "profile", scope: "global", content: "全局条目", createdAt: BASE_NOW - 100 });
	seedEntry(h, { id: "a1", kind: "knowledge", scope: "project", projectId: rid, content: "项目一 A", createdAt: BASE_NOW - 90 });
	seedEntry(h, { id: "b1", kind: "knowledge", scope: "project", projectId: "pb000002", content: "项目 B 条目", createdAt: BASE_NOW - 80 });
	h.store.upsertDoc({ docKey: "project:pb000002:summary", scope: "project", projectId: "pb000002", content: "项目 B 旧摘要", model: null, promptVersion: null });
	h.fake.responses.push("项目一新摘要");
	const r = await h.svc.runNow("manual", { group: "project", projectId: "proj-1" });
	expect(r.status).toBe("ok");
	expect(h.fake.calls).toHaveLength(1);
	expect(h.fake.calls[0]!.user).toContain("摘要对象：项目一");
	expect(h.store.getDoc(`project:${rid}:summary`)?.content).toBe("项目一新摘要");
	expect(h.store.getDoc("global:profile")).toBeNull();
	expect(h.store.getDoc("project:pb000002:summary")?.content).toBe("项目 B 旧摘要");
	// windowEmpty 也只按所选组过滤（未选中的项目 B 不列入本次明细）
	expect(r.detail!.summaries.map((s) => s.docKey)).toEqual([`project:${rid}:summary`]);
	expect(r.detail!.windowEmpty).toEqual([]);
});

test("指定生成组：项目不存在 → project.notFound，不产生运行记录", async () => {
	const h = await makeHarness();
	seedProjectStore(h);
	await expect(h.svc.runNow("manual", { group: "project", projectId: "ghost" })).rejects.toMatchObject({ code: "project.notFound" });
	expect(h.fake.calls).toHaveLength(0);
	expect((h.db.query("SELECT COUNT(*) AS n FROM memory_runs").get() as { n: number }).n).toBe(0);
});

test("全部组失败 → run failed，consecutiveFailures+1；成功组为零时不写修订", async () => {
	const h = await makeHarness();
	seedEntry(h, { id: "g1", kind: "profile", scope: "global", content: "x", createdAt: BASE_NOW - 100 });
	h.fake.responses.push(new Error("all-boom"));
	const r = await h.svc.runNow("manual");
	expect(r.status).toBe("failed");
	expect(r.error).toContain("all-boom");
	expect(r.detail!.summaries).toHaveLength(0);
	expect(r.detail!.failed).toHaveLength(1);
	expect(h.store.listRevisions()).toHaveLength(0);
	expect(h.store.getTaskState().consecutiveFailures).toBe(1);
	const raw = h.db.query("SELECT detail FROM memory_runs WHERE id=?").get(r.id) as { detail: string };
	expect(JSON.parse(raw.detail).failed[0].docKey).toBe("global:profile");
});

test("窗口内无条目：有旧摘要的项目 B 不动、不调模型，detail.windowEmpty 含其 docKey", async () => {
	const h = await makeHarness();
	seedProject(h, "pa000001", "项目 A");
	seedProject(h, "pb000002", "项目 B");
	seedEntry(h, { id: "a1", kind: "knowledge", scope: "project", projectId: "pa000001", content: "A 条目", createdAt: BASE_NOW - 100 });
	doc(h, "project:pb000002:summary", "项目 B 旧摘要");
	const r = await h.svc.runNow("manual");
	expect(r.status).toBe("ok");
	expect(h.fake.calls).toHaveLength(1);
	expect(h.store.getDoc("project:pb000002:summary")?.content).toBe("项目 B 旧摘要");
	expect(r.detail!.windowEmpty).toContain("project:pb000002:summary");
	expect(r.detail!.summaries).toHaveLength(1);
});

test("一次运行只记一版 consolidation 修订，快照为改前 docs；updateTaskState 推进 lastSuccessAt/游标", async () => {
	const h = await makeHarness();
	seedEntry(h, { id: "g1", kind: "profile", scope: "global", content: "x", createdAt: BASE_NOW - 100 });
	seedEntry(h, { id: "p1", kind: "knowledge", scope: "project", projectId: "pa000001", content: "y", createdAt: BASE_NOW - 90 });
	doc(h, "global:profile", "改前画像");
	h.fake.responses.push("新画像", "新项目摘要");
	const r = await h.svc.runNow("manual");
	expect(r.status).toBe("ok");
	const revs = h.store.listRevisions();
	expect(revs).toHaveLength(1);
	expect(revs[0]!.kind).toBe("consolidation");
	const snap = h.store.readRevisionSnapshot(revs[0]!.id);
	expect(snap.docs.find((d) => d.doc_key === "global:profile")?.content).toBe("改前画像");
	const st = h.store.getTaskState();
	expect(st.lastSuccessAt).toBe(h.nowRef());
	expect(st.consolidationCursor).toBe(String(BASE_NOW));
});

test("产出明细 summaries[].before/after 与库一致，clipped / droppedCount 透传", async () => {
	const h = await makeHarness();
	seedEntry(h, { id: "old", kind: "profile", scope: "global", content: "旧".repeat(30_000), createdAt: BASE_NOW - 200 });
	seedEntry(h, { id: "new", kind: "profile", scope: "global", content: "新".repeat(30_000), createdAt: BASE_NOW - 100 });
	doc(h, "global:profile", "原摘要");
	const longReply = Array.from({ length: 13 }, (_, i) => `第${i + 1}段` + "啊".repeat(100 - `第${i + 1}段`.length - 1) + "。").join("");
	h.fake.responses.push(longReply);
	const r = await h.svc.runNow("manual");
	expect(r.status).toBe("ok");
	const s = r.detail!.summaries[0]!;
	expect(s.docKey).toBe("global:profile");
	expect(s.scope).toBe("global");
	expect(s.projectId).toBeNull();
	expect(s.label).toBe("全局");
	expect(s.entryCount).toBe(2);
	expect(s.before).toBe("原摘要");
	expect(s.after).toBe(h.store.getDoc("global:profile")!.content);
	expect(s.after.endsWith("…")).toBe(true);
	expect(s.clipped).toBe(true);
	expect(s.droppedCount).toBe(1);
});

test("预算随模型上下文：模型 contextWindow 32 000 → 预算 8 000 不含最旧条目；128 000 → 含", async () => {
	const h = await makeHarness({ contextWindow: 128_000 });
	seedEntry(h, { id: "e1", kind: "profile", scope: "global", content: "e1标记" + "a".repeat(4990), createdAt: BASE_NOW - 300 });
	seedEntry(h, { id: "e2", kind: "profile", scope: "global", content: "e2标记" + "b".repeat(4990), createdAt: BASE_NOW - 200 });
	seedEntry(h, { id: "e3", kind: "profile", scope: "global", content: "e3标记" + "c".repeat(4990), createdAt: BASE_NOW - 100 });
	h.fake.responses.push("摘要一", "摘要二");
	h.setContextWindow(32_000);
	await h.svc.runNow("manual");
	expect(h.fake.calls[0]!.user).not.toContain("e1标记");
	expect(h.fake.calls[0]!.user).toContain("e3标记");
	h.setContextWindow(128_000);
	// 原料指纹未变会被跳过：改一条更新时间让指纹变化，触发第二次重生成
	h.db.run("UPDATE memories SET updated_at = updated_at + 1 WHERE id = 'e1'");
	await h.svc.runNow("manual");
	expect(h.fake.calls[1]!.user).toContain("e1标记");
});

test("窗口范围 1–30 天、默认 14 天：设 1 只留最近 1 天；设 30 含 30 天内、排除 31 天前；非法 0 回落 14 天", async () => {
	const h = await makeHarness();
	seedEntry(h, { id: "recent1", kind: "profile", scope: "global", content: "12 小时前", createdAt: BASE_NOW - 12 * 3_600_000 });
	seedEntry(h, { id: "old2", kind: "profile", scope: "global", content: "2 天前", createdAt: BASE_NOW - 2 * DAY });
	seedEntry(h, { id: "old30", kind: "profile", scope: "global", content: "30 天前", createdAt: BASE_NOW - 30 * DAY });
	seedEntry(h, { id: "old31", kind: "profile", scope: "global", content: "31 天前", createdAt: BASE_NOW - 31 * DAY });
	const idsOf = async (days: number) => {
		h.setWindowDays(days);
		const { groups } = await (h.svc as any).collectSummaryGroups(BASE_NOW);
		return groups.flatMap((g: any) => g.entries.map((e: any) => e.id)).sort();
	};
	expect(await idsOf(1)).toEqual(["recent1"]);
	expect(await idsOf(14)).toEqual(["old2", "recent1"]);
	expect(await idsOf(30)).toEqual(["old2", "old30", "recent1"]);
	// 0 不再是「不限」：非法值回落默认 14 天
	expect(await idsOf(0)).toEqual(["old2", "recent1"]);
});

test("getRevisionDiff 不再有 knowledgeChanges；docsChanged 仍正确", async () => {
	const h = await makeHarness();
	doc(h, "global:profile", "A");
	const r1 = h.store.createRevision("consolidation");
	doc(h, "global:profile", "B");
	const r2 = h.store.createRevision("consolidation");
	const d1 = await h.svc.getRevisionDiff(r1);
	expect(d1.before.docs.find((x) => x.docKey === "global:profile")!.content).toBe("A");
	expect(d1.after.docs.find((x) => x.docKey === "global:profile")!.content).toBe("B");
	expect(d1.docsChanged).toEqual(["global:profile"]);
	expect("knowledgeChanges" in d1).toBe(false);
	expect("knowledge" in d1.before).toBe(false);
	expect("knowledge" in d1.after).toBe(false);
	const d2 = await h.svc.getRevisionDiff(r2);
	expect(d2.docsChanged).toEqual([]);
	expect(d2.after.docs.find((x) => x.docKey === "global:profile")!.content).toBe("B");
	await expect(h.svc.getRevisionDiff("nope")).rejects.toThrow("修订不存在");
});

test("getRevisionDiff 项目摘要文档带项目名 label（区分多个项目变更）", async () => {
	const h = await makeHarness();
	seedProjectStore(h);
	const rid = await registryIdOf(h);
	doc(h, `project:${rid}:summary`, "项目一摘要前");
	doc(h, "global:profile", "画像前");
	const r1 = h.store.createRevision("consolidation");
	doc(h, `project:${rid}:summary`, "项目一摘要后");
	doc(h, "global:profile", "画像后");
	const r2 = h.store.createRevision("consolidation");
	const d1 = await h.svc.getRevisionDiff(r1);
	const b = d1.before.docs.find((x) => x.docKey === `project:${rid}:summary`)!;
	const a = d1.after.docs.find((x) => x.docKey === `project:${rid}:summary`)!;
	expect(b.label).toBe("项目一");
	expect(a.label).toBe("项目一");
	expect(b.content).toBe("项目一摘要前");
	expect(a.content).toBe("项目一摘要后");
	// 全局文档不带项目 label
	expect(d1.before.docs.find((x) => x.docKey === "global:profile")!.label).toBeUndefined();
	// 最新修订 vs 当前库同样带 label
	const d2 = await h.svc.getRevisionDiff(r2);
	expect(d2.after.docs.find((x) => x.docKey === `project:${rid}:summary`)!.label).toBe("项目一");
});

// ---- resetDoc（删除摘要并重新生成；任务 8 收尾移除 regenerateDocs 标记） ----

test("resetDoc：删除画像文档 → 行消失、合并游标清空、记一版 manual 修订；notes 不可删；零散条目不动", async () => {
	const h = await makeHarness();
	doc(h, "global:profile", "旧摘要");
	doc(h, "global:notes", "我的补充");
	seedEntry(h, { id: "keep-me", kind: "profile", scope: "global", content: "agent 写的零散条目", createdAt: BASE_NOW - 1000 });
	h.store.updateTaskState({ consolidationCursor: "999" });

	await h.svc.resetDoc("global:profile");
	expect(h.store.getDoc("global:profile")).toBeNull();
	expect(h.store.getDoc("global:notes")?.content).toBe("我的补充");
	expect(h.store.getTaskState().consolidationCursor).toBeNull();
	const revs = h.store.listRevisions();
	expect(revs).toHaveLength(1);
	expect(revs[0].kind).toBe("manual");
	h.store.restoreRevision(revs[0].id);
	expect(h.store.getDoc("global:profile")?.content).toBe("旧摘要");
	const kept = h.db.query("SELECT content FROM memories WHERE id = 'keep-me'").get() as { content: string } | null;
	expect(kept?.content).toBe("agent 写的零散条目");

	expect(() => h.svc.resetDoc("global:notes")).toThrow();
	expect(() => h.svc.resetDoc("project:x:notes")).toThrow();
	expect(() => h.svc.resetDoc("memory:whatever")).toThrow();
});

test("resetDoc 只删除、本身不调模型触发重建；后续整理运行照常按窗口生成被删摘要", async () => {
	const h = await makeHarness();
	seedEntry(h, { id: "g1", kind: "profile", scope: "global", content: "全局条目", createdAt: BASE_NOW - 100 });
	doc(h, "global:profile", "旧画像");
	await h.svc.resetDoc("global:profile");
	expect(h.store.getDoc("global:profile")).toBeNull();
	expect(h.fake.calls).toHaveLength(0); // 删除本身不触发模型重建
	h.fake.responses.push("重新生成的画像");
	const r = await h.svc.runNow("manual");
	expect(r.status).toBe("ok");
	expect(h.store.getDoc("global:profile")?.content).toBe("重新生成的画像");
});

test("删除摘要后回滚到删前修订：文档恢复，零散条目不受影响", async () => {
	const h = await makeHarness();
	doc(h, "global:profile", "删前画像");
	seedEntry(h, { id: "keep2", kind: "profile", scope: "global", content: "零散条目二", createdAt: BASE_NOW - 1000 });
	h.store.updateTaskState({ consolidationCursor: "123" });
	await h.svc.resetDoc("global:profile");
	const revId = h.store.listRevisions()[0].id;
	h.svc.rollback(revId);
	expect(h.store.getDoc("global:profile")?.content).toBe("删前画像");
	const kept = h.db.query("SELECT content FROM memories WHERE id = 'keep2'").get() as { content: string } | null;
	expect(kept?.content).toBe("零散条目二");
});

// ---- 2026-12-24 计划 v2：记忆无变动（原料指纹一致）跳过生成 ----

test("无变动跳过：摘要已存在且原料指纹一致 → 不调模型、摘要不动、不记修订；detail.skipped 列出全局与项目", async () => {
  const h = await makeHarness();
  seedProject(h, "pa000001", "项目 A");
  seedEntry(h, { id: "g1", kind: "profile", scope: "global", content: "全局条目", createdAt: BASE_NOW - 100 });
  seedEntry(h, { id: "a1", kind: "knowledge", scope: "project", projectId: "pa000001", content: "A 条目", createdAt: BASE_NOW - 90 });
  const responder = (req: CurationModelRequest) => (req.user.includes("摘要对象：全局") ? "全局摘要一" : "项目 A 摘要一");
  h.fake.responses.push(responder, responder);
  const first = await h.svc.runNow("timer");
  expect(first.status).toBe("ok");
  expect(h.fake.calls).toHaveLength(2);
  expect(h.store.getDoc("global:profile")?.sourceFingerprint).toBeTruthy();
  const revs1 = h.store.listRevisions().length;
  h.advance(HOUR);
  const second = await h.svc.runNow("timer");
  expect(second.status).toBe("ok");
  expect(h.fake.calls).toHaveLength(2);
  expect(second.tokensIn).toBe(0);
  expect(second.revisionId).toBeNull();
  expect(h.store.listRevisions()).toHaveLength(revs1);
  expect(second.detail!.summaries).toEqual([]);
  expect(second.detail!.skipped.map((s) => s.docKey).sort()).toEqual(["global:profile", "project:pa000001:summary"]);
  expect(second.detail!.skipped.find((s) => s.docKey === "project:pa000001:summary")!.label).toBe("项目 A");
  expect(h.store.getDoc("global:profile")!.content).toBe("全局摘要一");
  expect(h.store.getDoc("project:pa000001:summary")!.content).toBe("项目 A 摘要一");
});

test("原料新增 / 修改 / 归档 / 删除任一都改变指纹触发重生成；未变动的组仍跳过", async () => {
  const h = await makeHarness();
  seedProject(h, "pa000001", "项目 A");
  seedEntry(h, { id: "g1", kind: "profile", scope: "global", content: "全局条目", createdAt: BASE_NOW - 100 });
  seedEntry(h, { id: "a1", kind: "knowledge", scope: "project", projectId: "pa000001", content: "A 条目", createdAt: BASE_NOW - 90 });
  seedEntry(h, { id: "a2", kind: "knowledge", scope: "project", projectId: "pa000001", content: "A 备用条目", createdAt: BASE_NOW - 80 });
  const responder = (req: CurationModelRequest) => (req.user.includes("摘要对象：全局") ? "全局摘要" : "项目 A 摘要");
  h.fake.responses.push(responder, responder);
  await h.svc.runNow("manual");
  expect(h.fake.calls).toHaveLength(2);
  // 新增（项目 A）
  seedEntry(h, { id: "a3", kind: "knowledge", scope: "project", projectId: "pa000001", content: "A 新条目", createdAt: BASE_NOW - 10 });
  h.fake.responses.push(responder);
  let r = await h.svc.runNow("timer");
  expect(h.fake.calls).toHaveLength(3);
  expect(r.detail!.summaries.map((s) => s.docKey)).toEqual(["project:pa000001:summary"]);
  expect(r.detail!.skipped.map((s) => s.docKey)).toEqual(["global:profile"]);
  // 修改（内容 + updated_at）
  h.db.run("UPDATE memories SET content = ?, updated_at = ? WHERE id = ?", ["A 条目改", BASE_NOW + 1000, "a1"]);
  h.fake.responses.push(responder);
  r = await h.svc.runNow("timer");
  expect(h.fake.calls).toHaveLength(4);
  expect(r.detail!.summaries.map((s) => s.docKey)).toEqual(["project:pa000001:summary"]);
  // 归档
  h.db.run("UPDATE memories SET archived = 1, archived_at = ? WHERE id = ?", [BASE_NOW + 2000, "a2"]);
  h.fake.responses.push(responder);
  r = await h.svc.runNow("timer");
  expect(h.fake.calls).toHaveLength(5);
  expect(r.detail!.summaries.map((s) => s.docKey)).toEqual(["project:pa000001:summary"]);
  // 删除
  h.db.run("DELETE FROM memories WHERE id = ?", ["a3"]);
  h.fake.responses.push(responder);
  r = await h.svc.runNow("timer");
  expect(h.fake.calls).toHaveLength(6);
  expect(r.detail!.summaries.map((s) => s.docKey)).toEqual(["project:pa000001:summary"]);
});

test("窗口自然滑出不算变动：最旧条目过期出窗口但指纹集合未变 → 跳过不调模型", async () => {
  const h = await makeHarness();
  seedEntry(h, { id: "old", kind: "profile", scope: "global", content: "13.5 天前", createdAt: BASE_NOW - 13.5 * DAY });
  seedEntry(h, { id: "new", kind: "profile", scope: "global", content: "最新", createdAt: BASE_NOW - HOUR });
  h.fake.responses.push("摘要一");
  expect((await h.svc.runNow("timer")).status).toBe("ok");
  h.advance(DAY);
  const second = await h.svc.runNow("timer");
  expect(second.status).toBe("ok");
  expect(h.fake.calls).toHaveLength(1);
  expect(second.detail!.skipped.map((s) => s.docKey)).toEqual(["global:profile"]);
});

test("提示词版本落后 → 视为变动重新生成并写回当前版本；旧摘要无指纹 → 首次运行重生成一次建立指纹", async () => {
  const h = await makeHarness();
  seedEntry(h, { id: "g1", kind: "profile", scope: "global", content: "全局条目", createdAt: BASE_NOW - 100 });
  doc(h, "global:profile", "旧画像");
  h.fake.responses.push("新画像一");
  const r1 = await h.svc.runNow("timer");
  expect(h.fake.calls).toHaveLength(1);
  expect(r1.detail!.summaries).toHaveLength(1);
  expect(h.store.getDoc("global:profile")!.sourceFingerprint).toBeTruthy();
  expect(h.store.getDoc("global:profile")!.promptVersion).toBe("2026-12-24.5");
  h.advance(HOUR);
  expect((await h.svc.runNow("timer")).detail!.skipped.map((s) => s.docKey)).toEqual(["global:profile"]);
  h.db.run("UPDATE memory_docs SET prompt_version = ? WHERE doc_key = ?", ["2020-01-01.1", "global:profile"]);
  h.fake.responses.push("新画像二");
  const r3 = await h.svc.runNow("timer");
  expect(h.fake.calls).toHaveLength(2);
  expect(h.store.getDoc("global:profile")!.content).toBe("新画像二");
  expect(h.store.getDoc("global:profile")!.promptVersion).toBe("2026-12-24.5");
  expect(r3.detail!.summaries).toHaveLength(1);
});

test("手动运行同样跳过无变动组；指定生成组时 skipped 明细只含所选组", async () => {
  const h = await makeHarness();
  seedProject(h, "pa000001", "项目 A");
  seedEntry(h, { id: "g1", kind: "profile", scope: "global", content: "全局条目", createdAt: BASE_NOW - 100 });
  seedEntry(h, { id: "a1", kind: "knowledge", scope: "project", projectId: "pa000001", content: "A 条目", createdAt: BASE_NOW - 90 });
  const responder = (req: CurationModelRequest) => (req.user.includes("摘要对象：全局") ? "全局摘要" : "项目 A 摘要");
  h.fake.responses.push(responder, responder);
  await h.svc.runNow("manual");
  expect(h.fake.calls).toHaveLength(2);
  h.advance(HOUR);
  const all = await h.svc.runNow("manual");
  expect(h.fake.calls).toHaveLength(2);
  expect(all.detail!.skipped.map((s) => s.docKey).sort()).toEqual(["global:profile", "project:pa000001:summary"]);
  const onlyGlobal = await h.svc.runNow("manual", { group: "global" });
  expect(onlyGlobal.detail!.skipped.map((s) => s.docKey)).toEqual(["global:profile"]);
  expect(onlyGlobal.detail!.windowEmpty).toEqual([]);
});

test("getDocs：返回全局画像 / 项目摘要的创建与更新时间（未生成时 null）；写备注不动画像时间", async () => {
  const h = await makeHarness();
  seedProjectStore(h);
  const rid = await registryIdOf(h);
  const before = await h.svc.getDocs("proj-1");
  expect(before.global.profileCreatedAt).toBeNull();
  expect(before.global.profileUpdatedAt).toBeNull();
  expect(before.project!.summaryCreatedAt).toBeNull();
  expect(before.project!.summaryUpdatedAt).toBeNull();
  seedEntry(h, { id: "g1", kind: "profile", scope: "global", content: "画像条目", createdAt: BASE_NOW - 100 });
  seedEntry(h, { id: "a1", kind: "knowledge", scope: "project", projectId: rid, content: "项目条目", createdAt: BASE_NOW - 90 });
  const responder = (req: CurationModelRequest) => (req.user.includes("摘要对象：全局") ? "全局摘要" : "项目摘要");
  h.fake.responses.push(responder, responder);
  await h.svc.runNow("manual");
  const after = await h.svc.getDocs("proj-1");
  expect(after.global.profile).toBe("全局摘要");
  expect(after.global.profileCreatedAt).toBeGreaterThan(0);
  expect(after.global.profileUpdatedAt).toBe(after.global.profileCreatedAt);
  expect(after.project!.summary).toBe("项目摘要");
  expect(after.project!.summaryCreatedAt).toBeGreaterThan(0);
  expect(after.project!.summaryUpdatedAt).toBe(after.project!.summaryCreatedAt);
  await h.svc.setNotes("global", undefined, "备注");
  const notes = await h.svc.getDocs("proj-1");
  expect(notes.global.notes).toBe("备注");
  expect(notes.global.profileUpdatedAt).toBe(after.global.profileUpdatedAt);
});

test("并发写入不丢条目：分组快照之后写入的新条目，下次运行必须重生成并纳入摘要", async () => {
  const h = await makeHarness();
  seedEntry(h, { id: "g1", kind: "profile", scope: "global", content: "旧条目", createdAt: BASE_NOW - 100 });
  const orig = (h.svc as any).collectSummaryGroups.bind(h.svc);
  let injected = false;
  (h.svc as any).collectSummaryGroups = async (n: number) => {
    const out = await orig(n);
    if (!injected) {
      injected = true;
      // 模拟：整理读到分组快照之后、计算指纹之前，并发写入了一条新条目
      seedEntry(h, { id: "race", kind: "profile", scope: "global", content: "并发写入的新条目", createdAt: BASE_NOW - 5 });
    }
    return out;
  };
  h.fake.responses.push("摘要一", "摘要二");
  const r1 = await h.svc.runNow("timer");
  expect(r1.status).toBe("ok");
  expect(h.fake.calls).toHaveLength(1);
  h.advance(HOUR);
  const r2 = await h.svc.runNow("timer");
  // 新条目在快照之后写入：r2 必须检测到原料变化重生成（旧实现会把含 race 的指纹写进摘要 → r2 误判无变动跳过，race 永远进不了摘要）
  expect(h.fake.calls).toHaveLength(2);
  expect(h.fake.calls[1]!.user).toContain("并发写入的新条目");
  expect(r2.detail!.summaries).toHaveLength(1);
});
